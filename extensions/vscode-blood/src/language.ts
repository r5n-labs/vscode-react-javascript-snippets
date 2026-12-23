import { Disposable, languages, type ExtensionContext } from 'vscode';

import type { Settings } from './config';
import { registerLocalTypes } from './localTypes';
import { registerNames } from './names';
import { registerQuickFixes } from './quickFixes';
import type { ServerHooks, ServerOffers, ServerPlaced } from './serverHooks';
import type { BloodSession } from './session';
import { createTypeProbe } from './typeProbe';

const OWN_FILES = { language: 'blood', scheme: 'file' };

export type LanguageHelp = {
  readonly hover: ServerHooks['hover'];
  readonly definition: ServerHooks['definition'];
  readonly dispose: () => Promise<void>;
};

const askNothing = (): Promise<undefined> => Promise.resolve(undefined);

/**
 * Types, names and quick fixes. They ask `blood check`, `show` and `map`, so
 * they work without `blood lsp`. Where a server runs, its answers to a hover
 * and to go to definition come first and these only add to them.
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
  const hover: ServerHooks['hover'] = async (...request) =>
    (await types?.hover(...request)) ?? names.hover(...request);

  const subscriptions = Disposable.from(
    registerQuickFixes(offers),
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
    // The next start uses the same folders, so the copies must be gone first.
    dispose: async () => {
      subscriptions.dispose();
      types?.dispose();
      await Promise.all([names.dispose(), probe?.dispose()]);
    },
  };
};
