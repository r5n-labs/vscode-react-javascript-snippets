import { dirname } from 'node:path';

import { commands, Disposable, languages, type ExtensionContext } from 'vscode';

import type { Settings } from './config';
import { registerLocalTypes } from './localTypes';
import {
  createOfficialPackages,
  registerManifestLanguage,
} from './manifestCompletion';
import { registerManifestFixes } from './manifestFixes';
import { removeOldCopies } from './mirror';
import { registerNames } from './names';
import { registerPropagation } from './propagate';
import { registerQuickFixes } from './quickFixes';
import type { ServerHooks, ServerOffers, ServerPlaced } from './serverHooks';
import { databaseFolder, isManifest } from './serverMessages';
import type { BloodSession } from './session';
import { createTypeProbe } from './typeProbe';

const OWN_FILES = { language: 'blood', scheme: 'file' };

export type LanguageHelp = {
  readonly hover: ServerHooks['hover'];
  readonly definition: ServerHooks['definition'];
  readonly warning: ServerHooks['warning'];
  readonly dispose: () => Promise<void>;
};

const askNothing = (): Promise<undefined> => Promise.resolve(undefined);

/**
 * Types, names, packages and quick fixes. They ask `blood check`, `show`, `map`
 * and `pkg`, so they work without `blood lsp`. Where a server runs, its answers
 * to a hover and to go to definition come first and these only add to them.
 */
export const registerLanguageHelp = (
  session: BloodSession,
  { storageUri, globalStorageUri }: ExtensionContext,
  { typesEnabled, inlayHintsEnabled }: Settings,
  {
    offers,
    placed,
  }: { readonly offers: ServerOffers; readonly placed: ServerPlaced },
): LanguageHelp => {
  const storage = storageUri ?? globalStorageUri;
  // Also with types turned off: version 0.2.0 copied every file of a project.
  removeOldCopies(dirname(databaseFolder(storage.fsPath, '', 'types'))).catch(
    (error: unknown) =>
      session.output.warn(
        `Cannot remove old copies of projects: ${String(error)}`,
      ),
  );
  const probe = typesEnabled ? createTypeProbe(session, storage) : undefined;
  const types =
    probe &&
    registerLocalTypes(session, probe, offers, {
      inlayHints: inlayHintsEnabled,
    });
  const names = registerNames(
    session,
    { shared: globalStorageUri, own: storage },
    probe,
    offers,
  );
  const official = createOfficialPackages(session);
  const packages = registerManifestFixes(session, official, () => {
    // Ends this feature too, so nothing in it can wait for the restart.
    void commands.executeCommand('bloodTools.restart');
  });
  const propagation = registerPropagation(session, (root) =>
    databaseFolder(storage.fsPath, root, 'propagate'),
  );
  const hover: ServerHooks['hover'] = async (...request) => {
    // A manifest has its own hover.
    if (isManifest(request[0].uri.fsPath)) return undefined;
    return (await types?.hover(...request)) ?? names.hover(...request);
  };

  const subscriptions = Disposable.from(
    registerQuickFixes(offers, names.lookup),
    packages,
    registerManifestLanguage(session, official, offers),
    languages.registerHoverProvider(OWN_FILES, {
      provideHover: async (document, position, token) => {
        await placed(document);
        return offers(document, 'hoverProvider')
          ? undefined
          : hover(document, position, undefined, token);
      },
    }),
    languages.registerDefinitionProvider(OWN_FILES, {
      provideDefinition: async (document, position, token) => {
        await placed(document);
        return offers(document, 'definitionProvider')
          ? undefined
          : names.definition(document, position, askNothing, token);
      },
    }),
  );

  return {
    hover,
    definition: names.definition,
    warning: packages.offerRepair,
    // The next start uses the same folders, so the copies must be gone first.
    dispose: async () => {
      subscriptions.dispose();
      types?.dispose();
      await Promise.all([
        names.dispose(),
        propagation.dispose(),
        probe?.dispose(),
      ]);
    },
  };
};
