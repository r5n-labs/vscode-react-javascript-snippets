import {
  commands,
  Disposable,
  env,
  extensions,
  Uri,
  window,
  workspace,
  type ExtensionContext,
  type LogOutputChannel,
} from 'vscode';

import {
  describeBinary,
  findBinary,
  installedFiles,
  installGuide,
  platformSupport,
  type BinaryLookup,
  type BloodBinary,
  type PlatformSupport,
  type RejectedBinary,
} from './binary';
import { CONFIGURATION_SECTION, readSettings, type Settings } from './config';
import { registerDebugCheck, registerDebugging } from './debugging';
import {
  linkCodes,
  loadErrorReference,
  registerDocs,
  type ErrorReference,
} from './errorReference';
import { registerLanguageHelp, type LanguageHelp } from './language';
import { registerLint } from './lint';
import {
  createOfficialPackages,
  registerManifestLanguage,
} from './manifestCompletion';
import { registerManifestFixes, type ManifestFixes } from './manifestFixes';
import { registerNewFiles } from './newFiles';
import { registerNewProject } from './newProject';
import { registerReachingTests } from './reachingTests';
import { registerRunButton } from './runButton';
import { registerServers, type ServerRegistration } from './server';
import { improveDiagnostics } from './serverDiagnostics';
import type { ServerOffers, ServerPlaced } from './serverHooks';
import {
  databaseFolder,
  describeRejected,
  describeState,
} from './serverMessages';
import { createSession } from './session';
import { createStatusItem, type StatusItem } from './statusItem';
import { readEntry, registerTasks, resolveTask } from './tasks';
import { runInTerminal } from './terminal';
import { createWatches, registerTesting, type Watches } from './testing';

const MISSING_BINARY_MUTED = 'missingBinaryMuted';
const REPORTED_CONFLICTS = 'reportedConflicts';
/** A path that is being typed names no file until it is complete. */
const PATH_TYPED_MS = 1000;

/** Extensions that provide language features for the same `.blood` files. */
const OVERLAPPING_EXTENSIONS = [
  'anomalyco.blood',
  'bloodier.bloodier',
  'conikeec.blood',
  'jaypatel1227.blood-syntax',
  'legacycodehq.blood',
  'sharifhsn.blood-analyzer',
] as const;

type Feature = { readonly dispose: () => unknown };

type FeatureName =
  | 'tasks'
  | 'run'
  | 'debugging'
  | 'help'
  | 'packages'
  | 'servers'
  | 'testing'
  | 'lint';

const ALL_FEATURES: readonly FeatureName[] = [
  'tasks',
  'run',
  'debugging',
  'help',
  'packages',
  'servers',
  'testing',
  'lint',
];

/**
 * What starts again when a setting changes. The rest goes on, so that a run in
 * the Test Explorer does not end because of inlay hints.
 */
const FEATURE_SETTINGS: Readonly<Record<string, FeatureName>> = {
  'server.enabled': 'servers',
  'types.enabled': 'help',
  'inlayHints.enabled': 'help',
  'testing.enabled': 'testing',
  'lint.onSave': 'lint',
};

type FeatureSet = {
  readonly restart: (names: readonly FeatureName[]) => Promise<void>;
  readonly stop: () => Promise<void>;
  /** Whether a project does not work with this compiler. */
  readonly hasFailed: () => boolean;
};

type UnavailableBinary = Exclude<BinaryLookup, { _tag: 'Found' }>;

const openSettings = (setting: string): Thenable<unknown> =>
  commands.executeCommand('workbench.action.openSettings', setting);

const openInstallGuide = (): Thenable<unknown> =>
  env.openExternal(Uri.parse(installGuide()));

const MISSING: Readonly<Record<PlatformSupport, string>> = {
  Supported:
    'Blood is not installed or could not be found. Highlighting and snippets work without it; diagnostics, tests and tasks do not.',
  Experimental:
    'Blood is not installed or could not be found. Highlighting and snippets work without it. The release of Blood for Windows is experimental, and Blood Lang Tools is not tested with it yet.',
  None: 'Blood has no ready-made release for this computer, so only highlighting and snippets are available.',
};

const reportMissing = async (
  { globalState }: ExtensionContext,
  isAsked: boolean,
): Promise<void> => {
  if (!isAsked && globalState.get<boolean>(MISSING_BINARY_MUTED)) return;

  const action = await window.showWarningMessage(
    MISSING[platformSupport()],
    'Installation Guide',
    'Set Path',
    "Don't Show Again",
  );
  if (action === 'Installation Guide') {
    await openInstallGuide();
  } else if (action === 'Set Path') {
    await openSettings(`${CONFIGURATION_SECTION}.path`);
  } else if (action === "Don't Show Again") {
    await globalState.update(MISSING_BINARY_MUTED, true);
  }
};

const reportRejected = async (rejected: RejectedBinary): Promise<void> => {
  const message = describeBinary(rejected);
  if (rejected._tag === 'Unusable') {
    const action = await window.showErrorMessage(
      `${message}.`,
      'Open Settings',
    );
    if (action) await openSettings(`${CONFIGURATION_SECTION}.path`);
    return;
  }
  const action = await window.showErrorMessage(
    `${message}. Only highlighting and snippets work until you update it with "blood update".`,
    'Update Blood',
    'Installation Guide',
  );
  if (action === 'Installation Guide') await openInstallGuide();
  if (action !== 'Update Blood') return;
  await runInTerminal(rejected.path, ['update'], 'Update Blood');
  await commands.executeCommand('bloodTools.restart');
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
    `${present.join(' and ')} also supports Blood, so results can appear twice. Disable one of the extensions, or turn off what you do not need in the settings of Blood Lang Tools.`,
    'Show Extensions',
    'Open Settings',
  );
  if (action === 'Show Extensions') {
    await commands.executeCommand(
      'workbench.extensions.search',
      '@enabled blood',
    );
  } else if (action === 'Open Settings') {
    await openSettings(CONFIGURATION_SECTION);
  }
};

/** Everything that works with one compiler. Each feature can start alone. */
const createFeatures = (
  binary: BloodBinary,
  reference: ErrorReference,
  context: ExtensionContext,
  output: LogOutputChannel,
  status: StatusItem,
  watches: Watches,
): FeatureSet => {
  const session = createSession(binary, output);
  const storage = context.storageUri ?? context.globalStorageUri;
  const running = new Map<FeatureName, Feature>();
  let servers: ServerRegistration | undefined;
  let help: LanguageHelp | undefined;
  let packages: ManifestFixes | undefined;
  const offers: ServerOffers = (document, capability) =>
    servers?.offers(document, capability) ?? false;

  const placed: ServerPlaced = async (document) => servers?.placed(document);

  const startServers = (): ServerRegistration =>
    registerServers(session, storage, {
      hover: async (...request) => help?.hover(...request),
      definition: async (...request) => help?.definition(...request),
      diagnostics: (...report) =>
        linkCodes(reference, improveDiagnostics(...report)),
      warning: (...problem) => packages?.offerRepair(...problem),
    });

  const startPackages = (): Feature => {
    const official = createOfficialPackages(session);
    packages = registerManifestFixes(session, official, () => {
      void commands.executeCommand('bloodTools.restart');
    });
    return Disposable.from(
      packages,
      registerManifestLanguage(session, official, offers),
    );
  };

  const startTesting = (): Feature => {
    const testing = registerTesting(session, watches);
    return Disposable.from(
      testing,
      registerReachingTests(session, testing.runByName),
    );
  };

  const start = (
    name: FeatureName,
    settings: Settings,
  ): Feature | undefined => {
    switch (name) {
      case 'tasks':
        return registerTasks(session);
      case 'run':
        return registerRunButton(session, {
          databaseFor: (root) => databaseFolder(storage.fsPath, root, 'run'),
          readEntry,
          resolveTask: (task) => resolveTask(session, task),
        });
      case 'debugging':
        return registerDebugging(session, storage, context.globalState);
      case 'help':
        help = registerLanguageHelp(session, context, settings, {
          offers,
          placed,
        });
        return help;
      // Not a part of `help`, whose settings must not end a download.
      case 'packages':
        return startPackages();
      case 'servers':
        if (settings.serverEnabled) {
          status.hide();
          servers = startServers();
        } else {
          status.show(describeState(binary.version, { _tag: 'TurnedOff' }));
        }
        return servers;
      case 'testing':
        return settings.testingEnabled ? startTesting() : undefined;
      case 'lint':
        return settings.lintOnSave
          ? registerLint(session, storage, reference)
          : undefined;
    }
  };

  const stop = async (names: readonly FeatureName[]): Promise<void> => {
    if (names.includes('servers')) servers = undefined;
    if (names.includes('help')) help = undefined;
    if (names.includes('packages')) packages = undefined;
    const stopping = names.map((name) => running.get(name));
    for (const name of names) running.delete(name);
    await Promise.all(stopping.map((feature) => feature?.dispose()));
  };

  return {
    stop: () => stop(ALL_FEATURES),
    restart: async (names) => {
      await stop(names);
      const settings = readSettings();
      for (const name of names) {
        const feature = start(name, settings);
        if (feature) running.set(name, feature);
      }
    },
    hasFailed: () => servers?.hasFailed() ?? false,
  };
};

const findCompiler = (): Promise<BinaryLookup> =>
  findBinary(readSettings().binaryPath);

let stopFeatures: () => Promise<void> = () => Promise.resolve();

export const activate = async (context: ExtensionContext): Promise<void> => {
  const output = window.createOutputChannel('Blood Lang Tools', { log: true });
  const status = createStatusItem('bloodTools.compiler');
  const watches = createWatches();
  let features: FeatureSet | undefined;
  /** What was installed at the last start. */
  let installed: string | undefined;
  let lifecycle: Promise<void> = Promise.resolve();
  let pathTimer: NodeJS.Timeout | undefined;

  const stop = async (): Promise<void> => {
    const stopping = features;
    features = undefined;
    await stopping?.stop();
  };

  const start = async (isAsked: boolean): Promise<void> => {
    if (!workspace.isTrusted) {
      output.info('The workspace is not trusted, so blood is not started.');
      return;
    }
    const { binaryPath } = readSettings();
    installed = await installedFiles(binaryPath);
    const lookup = await findBinary(binaryPath);
    // Completes the first step of the walkthrough.
    void commands.executeCommand(
      'setContext',
      'bloodTools.compilerFound',
      lookup._tag === 'Found',
    );
    if (lookup._tag !== 'Found') {
      reportUnavailable(lookup, isAsked);
      return;
    }
    for (const rejected of lookup.rejected) {
      output.warn(`${describeBinary(rejected)}. A terminal may still use it.`);
    }
    const { binary } = lookup;
    output.info(`Using blood ${binary.version} at ${binary.path}`);
    if (platformSupport() === 'Experimental') {
      output.warn(
        'Blood for Windows is experimental, and Blood Lang Tools is not tested with it yet.',
      );
    }
    const reference = await loadErrorReference(binary);
    features = createFeatures(
      binary,
      reference,
      context,
      output,
      status,
      watches,
    );
    await features.restart(ALL_FEATURES);
  };

  // Waiting for the answer to a message would block a later restart.
  const reportUnavailable = (
    lookup: UnavailableBinary,
    isAsked: boolean,
  ): void => {
    status.show(describeRejected(lookup));
    if (lookup._tag === 'NotFound') {
      output.warn(
        `blood was not found. Searched: ${lookup.searched.join(', ')}`,
      );
      void reportMissing(context, isAsked);
      return;
    }
    output.error(describeBinary(lookup));
    void reportRejected(lookup);
  };

  const enqueue = (step: () => Promise<void>): Promise<void> => {
    lifecycle = lifecycle.then(step).catch((error: unknown) => {
      output.error(error instanceof Error ? error : String(error));
    });
    return lifecycle;
  };
  const restartAll = async (isAsked: boolean): Promise<void> => {
    await stop();
    await start(isAsked);
  };
  const isReplaced = async (): Promise<boolean> =>
    workspace.isTrusted &&
    (await installedFiles(readSettings().binaryPath)) !== installed;

  const lookAgain = (): Promise<void> =>
    enqueue(async () => {
      if (!(await isReplaced())) return;
      output.info('The installed Blood has changed.');
      await restartAll(false);
    });
  const restartServers = (): Promise<void> =>
    enqueue(async () => {
      const isBroken = !features || features.hasFailed();
      if (isBroken || (await isReplaced())) await restartAll(true);
      // A test run has nothing to do with the language server.
      else await features?.restart(['help', 'servers']);
    });

  stopFeatures = () => enqueue(stop);
  context.subscriptions.push(
    output,
    status,
    commands.registerCommand('bloodTools.restart', restartServers),
    commands.registerCommand('bloodTools.showOutput', () => output.show()),
    // These are there without a compiler too, and say what is missing.
    registerNewProject({ findCompiler, memory: context.globalState, output }),
    registerDocs(findCompiler),
    registerDebugCheck(() => features !== undefined, findCompiler),
    registerNewFiles(),
    workspace.onDidGrantWorkspaceTrust(() => enqueue(() => restartAll(false))),
    // Blood is installed and updated outside of the editor or in its terminal.
    window.onDidChangeWindowState(({ focused }) => {
      if (focused) void lookAgain();
    }),
    window.onDidEndTerminalShellExecution(lookAgain),
    workspace.onDidChangeConfiguration((event) => {
      const affects = (name: string): boolean =>
        event.affectsConfiguration(`${CONFIGURATION_SECTION}.${name}`);
      if (affects('path')) {
        clearTimeout(pathTimer);
        pathTimer = setTimeout(
          () => void enqueue(() => restartAll(false)),
          PATH_TYPED_MS,
        );
      }
      const names = Object.entries(FEATURE_SETTINGS).flatMap(
        ([name, feature]) => (affects(name) ? [feature] : []),
      );
      if (names.length === 0) return;
      void enqueue(async () => features?.restart([...new Set(names)]));
    }),
    { dispose: () => clearTimeout(pathTimer) },
  );

  void reportOverlappingExtensions(context, output);
  await enqueue(() => start(false));
};

export const deactivate = (): Promise<void> => stopFeatures();
