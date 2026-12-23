import {
  commands,
  env,
  extensions,
  Uri,
  window,
  workspace,
  type ExtensionContext,
  type LogOutputChannel,
} from 'vscode';

import { findBinary, isSupportedPlatform, type BinaryLookup } from './binary';
import { CONFIGURATION_SECTION, readSettings, type Settings } from './config';
import { registerLint } from './lint';
import { registerLocalTypes } from './localTypes';
import { registerNames } from './names';
import { registerQuickFixes } from './quickFixes';
import { registerServers, type ServerRegistration } from './server';
import { improveDiagnostics } from './serverDiagnostics';
import type { ServerOffers } from './serverHooks';
import { createSession, type BloodSession } from './session';
import { registerTasks } from './tasks';
import { registerTesting } from './testing';
import { createTypeProbe } from './typeProbe';

const INSTALL_GUIDE = 'https://github.com/anomalyco/blood#get-started';
const MISSING_BINARY_MUTED = 'missingBinaryMuted';
const REPORTED_CONFLICTS = 'reportedConflicts';

/** Extensions that provide language features for the same `.blood` files. */
const OVERLAPPING_EXTENSIONS = [
  'anomalyco.blood',
  'bloodier.bloodier',
  'conikeec.blood',
  'legacycodehq.blood',
] as const;

const RESTART_SETTINGS = [
  'path',
  'server.enabled',
  'lint.onSave',
  'testing.enabled',
  'types.enabled',
  'inlayHints.enabled',
].map((name) => `${CONFIGURATION_SECTION}.${name}`);

type Feature = { readonly dispose: () => unknown };

const openSettings = (setting: string): Thenable<unknown> =>
  commands.executeCommand('workbench.action.openSettings', setting);

const reportUnavailableBinary = async (
  lookup: Exclude<BinaryLookup, { _tag: 'Found' }>,
  context: ExtensionContext,
  output: LogOutputChannel,
): Promise<void> => {
  if (lookup._tag === 'Unusable') {
    output.error(`Cannot use ${lookup.path}: ${lookup.reason}`);
    const action = await window.showErrorMessage(
      `Blood Lang Tools cannot use ${lookup.path}: ${lookup.reason}.`,
      'Open Settings',
    );
    if (action) await openSettings(`${CONFIGURATION_SECTION}.path`);
    return;
  }

  output.warn(`blood was not found. Searched: ${lookup.searched.join(', ')}`);
  if (context.globalState.get<boolean>(MISSING_BINARY_MUTED)) return;

  const action = await window.showWarningMessage(
    isSupportedPlatform()
      ? 'Blood is not installed or could not be found. Highlighting and snippets work without it; diagnostics, tests and tasks do not.'
      : 'Blood has no ready-made release for this computer, so only highlighting and snippets are available.',
    'Installation Guide',
    'Set Path',
    "Don't Show Again",
  );
  if (action === 'Installation Guide') {
    await env.openExternal(Uri.parse(INSTALL_GUIDE));
  } else if (action === 'Set Path') {
    await openSettings(`${CONFIGURATION_SECTION}.path`);
  } else if (action === "Don't Show Again") {
    await context.globalState.update(MISSING_BINARY_MUTED, true);
  }
};

const reportOverlappingExtensions = async (
  context: ExtensionContext,
  output: LogOutputChannel,
): Promise<void> => {
  const reported = context.globalState.get<string[]>(REPORTED_CONFLICTS, []);
  const present = OVERLAPPING_EXTENSIONS.filter((id) =>
    extensions.getExtension(id),
  );
  if (present.length === 0) return;

  output.warn(`Other Blood extensions are enabled: ${present.join(', ')}`);
  if (present.every((id) => reported.includes(id))) return;
  await context.globalState.update(REPORTED_CONFLICTS, [
    ...new Set([...reported, ...present]),
  ]);
  const action = await window.showWarningMessage(
    `${present.join(' and ')} also provides Blood language features, so results can appear twice. Disable one of the extensions, or turn off the Blood Lang Tools language server.`,
    'Open Settings',
  );
  if (action) await openSettings(`${CONFIGURATION_SECTION}.server.enabled`);
};

/** The language server together with everything that adds to its answers. */
const registerLanguage = (
  session: BloodSession,
  context: ExtensionContext,
  settings: Settings,
): Feature[] => {
  const storage = context.storageUri ?? context.globalStorageUri;
  let servers: ServerRegistration | undefined;
  const offers: ServerOffers = (document, capability) =>
    servers?.offers(document, capability) ?? false;

  const probe = settings.typesEnabled
    ? createTypeProbe(session, storage)
    : undefined;
  const types =
    probe &&
    registerLocalTypes(session, probe, offers, {
      inlayHints: settings.inlayHintsEnabled,
    });
  const names = registerNames(
    session,
    { shared: context.globalStorageUri, own: storage },
    probe,
    offers,
  );
  servers = registerServers(session, storage, {
    hover: async (...request) =>
      (await types?.hover(...request)) ?? names.hover(...request),
    definition: names.definition,
    diagnostics: improveDiagnostics,
  });
  return [
    servers,
    names,
    registerQuickFixes(session, offers),
    ...(types ? [types] : []),
    ...(probe ? [probe] : []),
  ];
};

let stopFeatures: () => Promise<void> = () => Promise.resolve();

export const activate = async (context: ExtensionContext): Promise<void> => {
  const output = window.createOutputChannel('Blood Lang Tools', { log: true });
  let features: readonly Feature[] = [];
  let lifecycle: Promise<void> = Promise.resolve();

  const stop = async (): Promise<void> => {
    const stopping = features;
    features = [];
    await Promise.all(stopping.map((feature) => feature.dispose()));
  };

  const start = async (): Promise<void> => {
    if (!workspace.isTrusted) {
      output.info('The workspace is not trusted, so blood is not started.');
      return;
    }
    const settings = readSettings();
    const lookup = await findBinary(settings.binaryPath);
    if (lookup._tag !== 'Found') {
      // Waiting for the answer would block a later restart.
      void reportUnavailableBinary(lookup, context, output);
      return;
    }

    const { binary } = lookup;
    output.info(`Using blood ${binary.version} at ${binary.path}`);
    const session = createSession(binary, output);
    const storage = context.storageUri ?? context.globalStorageUri;
    features = [
      registerTasks(session),
      ...(settings.serverEnabled
        ? registerLanguage(session, context, settings)
        : []),
      ...(settings.testingEnabled ? [registerTesting(session)] : []),
      ...(settings.lintOnSave ? [registerLint(session, storage)] : []),
    ];
  };

  const enqueue = (step: () => Promise<void>): Promise<void> => {
    lifecycle = lifecycle.then(step).catch((error: unknown) => {
      output.error(error instanceof Error ? error : String(error));
    });
    return lifecycle;
  };
  const restart = (): Promise<void> =>
    enqueue(async () => {
      await stop();
      await start();
    });

  stopFeatures = () => enqueue(stop);
  context.subscriptions.push(
    output,
    commands.registerCommand('bloodTools.restart', restart),
    commands.registerCommand('bloodTools.showOutput', () => output.show()),
    workspace.onDidGrantWorkspaceTrust(restart),
    workspace.onDidChangeConfiguration((event) => {
      if (RESTART_SETTINGS.some((name) => event.affectsConfiguration(name))) {
        void restart();
      }
    }),
  );

  void reportOverlappingExtensions(context, output);
  await enqueue(start);
};

export const deactivate = (): Promise<void> => stopFeatures();
