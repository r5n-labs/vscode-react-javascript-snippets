import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import {
  commands,
  Diagnostic,
  DiagnosticSeverity,
  Disposable,
  env,
  EventEmitter,
  FoldingRange,
  FoldingRangeKind,
  languages,
  LogLevel,
  Position,
  Range,
  Uri,
  window,
  workspace,
  type CancellationToken,
  type Hover,
  type LogOutputChannel,
  type TextDocument,
} from 'vscode';
import {
  CloseAction,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  DidSaveTextDocumentNotification,
  ErrorAction,
  FoldingRangeRequest,
  HoverRequest,
  LanguageClient,
  Message,
  PublishDiagnosticsNotification,
  RevealOutputChannelOn,
  State,
  type ErrorHandler,
  type MessageSignature,
  type Middleware,
  type PublishDiagnosticsParams,
} from 'vscode-languageclient/node';

import { installGuide } from './binary';
import { createChangeQueue, type ChangeQueue } from './changeQueue';
import { CONFIGURATION_SECTION } from './config';
import { hasEditor } from './editors';
import { folderToRunIn } from './files';
import { bloodEnvironment } from './process';
import { addRegions } from './regions';
import { findToolchainPin, readToolchainPin, rootManifest } from './roots';
import { ERROR_SOURCE } from './serverDiagnostics';
import type {
  ServerCapability,
  ServerHooks,
  ServerOffers,
  ServerPlaced,
} from './serverHooks';
import {
  createRestartBudget,
  databaseFolder,
  describeFailure,
  describeState,
  hoverSubject,
  explainExit,
  isManifest,
  isProjectSource,
  isSourceFolder,
  MANIFESTS,
  messageDocument,
  parsePinNotice,
  parseServerWarning,
  type PinMismatch,
  type ServerExit,
  type ServerFailure,
  type ServerState,
} from './serverMessages';
import type { BloodSession } from './session';
import { createSourceFolders, isOwnSource, listBloodFiles } from './sources';
import { createStatusItem } from './statusItem';
import { runInTerminal } from './terminal';

const LANGUAGE = 'blood';
const TRACE_SETTING = `${CONFIGURATION_SECTION}.trace.server`;
const RESTART_LIMIT = 3;
const RESTART_WINDOW_MS = 3 * 60_000;
const MAX_CONNECTION_ERRORS = 3;
const STDERR_LINES_KEPT = 20;
// VS Code gives an extension about five seconds to shut down.
const SHUTDOWN_TIMEOUT_MS = 1500;
const EXIT_GRACE_MS = 1000;
const DISK_CHANGE_DELAY_MS = 300;
/** The pause in typing after which the server checks the text. */
const TYPING_PAUSE_MS = 250;
const CHANGE_PIN_TIMEOUT_MS = 30_000;
// One server takes hundreds of megabytes, so it does not outlive its documents
// for long.
const UNUSED_SERVER_DELAY_MS = 60_000;

export type ServerRegistration = {
  readonly offers: ServerOffers;
  readonly placed: ServerPlaced;
  /**
   * Whether the last server of a project failed, or runs in another version
   * than the project asks for.
   */
  readonly hasFailed: () => boolean;
  /** Resolves when every server process has ended. It never rejects. */
  readonly dispose: () => Promise<void>;
};

type ServerProcess = {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<ServerExit>;
};

/** What a project server needs to know about the rest of the window. */
type ServerHost = {
  readonly session: BloodSession;
  readonly database: string;
  readonly traceChannel: LogOutputChannel;
  readonly hooks: ServerHooks;
  /** Whether this server is the one for the document. */
  readonly owns: (uri: string) => boolean;
  /** Settles when it is known which server the document belongs to. */
  readonly placed: (uri: string) => Promise<void> | undefined;
  readonly onStateChange: () => void;
  readonly onFailure: (failure: ServerFailure) => void;
  /** The server runs, but every other command refuses the project. */
  readonly onMismatch: (mismatch: PinMismatch) => void;
};

type ProjectServer = {
  readonly state: () => ServerState;
  /** Whether the server answers a question that was asked at some time. */
  readonly offers: (
    uri: string,
    capability: ServerCapability,
    askedAt: number,
  ) => boolean;
  readonly open: (document: TextDocument) => Promise<void>;
  readonly close: (document: TextDocument) => Promise<void>;
  /** Makes the server read the project from disk again. */
  readonly refresh: () => void;
  /** Whether the project now asks for another compiler version. */
  readonly isOutdated: () => Promise<boolean>;
  readonly stop: () => Promise<void>;
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Without a better answer the server describes the declaration around the
 * position, for example the whole function for one of its parameters.
 */
const describesWord = (
  document: TextDocument,
  position: Position,
  hover: Hover,
): boolean => {
  const range = document.getWordRangeAtPosition(position);
  if (!range) return true;
  const word = document.getText(range);
  const text = hover.contents
    .map((part) => (typeof part === 'string' ? part : part.value))
    .join('\n');
  return hoverSubject(text)?.split('.').includes(word) ?? true;
};

const canBeFolder = (uri: Uri): boolean =>
  isSourceFolder(workspace.asRelativePath(uri, false));

const isBlood = (document: TextDocument): boolean =>
  !document.isClosed && document.languageId === LANGUAGE;

const positionIn = (text: string, offset: number): Position => {
  const lines = text.slice(0, offset).split('\n');
  return new Position(lines.length - 1, lines.at(-1)?.length ?? 0);
};

const traceLevel = (): LogLevel =>
  workspace
    .getConfiguration(CONFIGURATION_SECTION)
    .get<string>('trace.server', 'off') === 'off'
    ? LogLevel.Info
    : LogLevel.Trace;

/**
 * The language client traces only while its channel has log level Trace, and
 * reads `bloodTools.trace.server` just to choose the format. This channel
 * derives its level from the setting, so the setting alone is enough.
 */
const createTraceChannel = (
  output: LogOutputChannel,
): { readonly channel: LogOutputChannel; readonly dispose: () => void } => {
  const levelChanged = new EventEmitter<LogLevel>();
  const listener = workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration(TRACE_SETTING)) return;
    levelChanged.fire(traceLevel());
  });
  const channel: LogOutputChannel = Object.create(output, {
    logLevel: { get: traceLevel },
    onDidChangeLogLevel: { value: levelChanged.event },
    trace: { value: (message: string) => output.info(message) },
  });
  return {
    channel,
    dispose: () => {
      listener.dispose();
      levelChanged.dispose();
    },
  };
};

/** Ends a server process. Without a reply it is killed after a short wait. */
const endProcess = async ({
  child,
  exited,
}: ServerProcess): Promise<ServerExit> => {
  // At the end of its input the server exits by itself and removes its
  // temporary store. A killed server leaves that store behind.
  child.stdin.end();
  const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS);
  const exit = await exited;
  clearTimeout(timer);
  return exit;
};

const createProjectServer = (root: string, host: ServerHost): ProjectServer => {
  const { output, binary } = host.session;
  const label = basename(root);
  const mayRestart = createRestartBudget(RESTART_LIMIT, RESTART_WINDOW_MS);
  /** Documents the running process knows about. */
  const opened = new Map<string, TextDocument>();
  /** When the server got a text that has not been saved since. */
  const sentAt = new Map<string, number>();
  /** A question that is no work for the server: a folder has no text. */
  const askIfReady = { textDocument: { uri: Uri.file(root).toString() } };
  let state: ServerState = { _tag: 'Starting' };
  let running: ServerProcess | undefined;
  /** blood reads the pinned version only when it starts. */
  let pin: string | undefined;
  let mismatch: PinMismatch | undefined;
  let wasReady = false;
  let stopping = false;
  /**
   * Since when VS Code asks the server too. A question from before that is for
   * the extension alone, even when it arrives after the server is ready.
   */
  let answersSince = Number.POSITIVE_INFINITY;

  const setState = (next: ServerState): void => {
    if (stopping) return;
    state = next;
    host.onStateChange();
  };
  const setWarning = (warning: string | undefined): void => {
    if (state._tag !== 'Running' || state.warning === warning) return;
    setState({ ...state, warning });
  };
  const fail = (failure: ServerFailure): void => {
    if (stopping) return;
    output.error(`[${label}] ${describeFailure(failure)}`);
    setState({ _tag: 'Failed', failure });
    host.onFailure(failure);
  };

  const send = async (documents: readonly TextDocument[]): Promise<void> => {
    const [anyDocument] = opened.values();
    if (documents.length === 0 && anyDocument) {
      // blood ignores watched files but reads the whole project after a save.
      await client.sendNotification(
        DidSaveTextDocumentNotification.type,
        client.code2ProtocolConverter.asSaveTextDocumentParams(anyDocument),
      );
    }
    for (const document of documents) {
      const uri = document.uri.toString();
      if (!opened.has(uri)) continue;
      sentAt.set(uri, Date.now());
      await client.sendNotification(
        DidChangeTextDocumentNotification.type,
        client.code2ProtocolConverter.asChangeTextDocumentParams(document),
      );
    }
  };
  const createChanges = (): ChangeQueue<TextDocument> =>
    createChangeQueue({
      delayMs: TYPING_PAUSE_MS,
      send,
      // blood answers questions in order, so only after its check.
      caughtUp: () => client.sendRequest(FoldingRangeRequest.type, askIfReady),
    });
  let changes = createChanges();

  /** Forgets what belongs to a server process that has ended. */
  const forgetProcess = (): void => {
    answersSince = Number.POSITIVE_INFINITY;
    opened.clear();
    sentAt.clear();
    changes.dispose();
    changes = createChanges();
  };

  /**
   * Whether the server has checked a saved text already. It needs a save only
   * for what it reads from the disk: the manifests, and which files exist.
   */
  const isChecked = async (document: TextDocument): Promise<boolean> => {
    const uri = document.uri.toString();
    const sent = sentAt.get(uri);
    sentAt.delete(uri);
    const hasWarning = state._tag === 'Running' && state.warning !== undefined;
    if (sent === undefined || changes.has(uri)) return false;
    if (hasWarning || isManifest(document.fileName)) return false;
    const file = await stat(document.uri.fsPath).catch(() => undefined);
    // Some file systems do not know when a file was made and say 0.
    return (
      file !== undefined && file.birthtimeMs > 0 && file.birthtimeMs < sent
    );
  };

  const spawnServer = async (): Promise<ChildProcessWithoutNullStreams> => {
    pin = await readToolchainPin(root);
    // The client names the project. blood looks at the folder it runs in only
    // for a pin, to start the version that the project asks for.
    const cwd = await folderToRunIn(
      root,
      dirname(host.database),
      pin !== undefined && pin !== binary.version,
    );
    if (stopping) throw new Error('The language server is being stopped');
    wasReady = false;
    mismatch = undefined;
    output.info(`[${label}] Starting blood lsp in ${root}`);
    // `TransportKind.stdio` would add `--stdio`, which blood refuses.
    const child = spawn(binary.path, ['lsp', '--db', host.database], {
      cwd,
      env: bloodEnvironment(),
      windowsHide: true,
    });
    const stderr: string[] = [];
    createInterface({ input: child.stderr }).on('line', (line) => {
      stderr.push(line);
      if (stderr.length > STDERR_LINES_KEPT) stderr.shift();
      output.warn(`[${label}] ${line}`);
      const notice = parsePinNotice(line);
      if (notice && !stopping) {
        mismatch = notice;
        // The line can arrive before the first answer or after it.
        if (state._tag === 'Running') setState({ ...state, mismatch });
        host.onMismatch(notice);
      }
      const warning = parseServerWarning(line);
      if (warning === undefined || stopping) return;
      setWarning(warning);
      host.hooks.warning(root, warning);
    });
    // A write to a server that has just ended is reported by its exit.
    child.stdin.on('error', () => undefined);
    running = {
      child,
      exited: new Promise((resolve) => {
        child.once('error', () =>
          resolve({ code: null, signal: null, stderr }),
        );
        child.once('close', (code, signal) =>
          resolve({ code, signal, stderr }),
        );
      }),
    };
    try {
      await once(child, 'spawn');
    } catch (error) {
      const message = `Cannot start blood lsp: ${messageOf(error)}`;
      fail({ _tag: 'NotStarted', message });
      throw error;
    }
    return child;
  };

  const errorHandler: ErrorHandler = {
    error: (_error, _message, count = 0) => {
      // The end of the process leads to `closed`, the one place that decides
      // about a restart.
      if (count > MAX_CONNECTION_ERRORS) running?.child.kill();
      return { action: ErrorAction.Continue, handled: true };
    },
    closed: async () => {
      const doNotRestart = { action: CloseAction.DoNotRestart, handled: true };
      forgetProcess();
      if (stopping || running === undefined) return doNotRestart;
      const failure = explainExit(await endProcess(running), wasReady);
      // A server that never became ready would only fail in the same way again.
      if (stopping || !wasReady || !mayRestart(Date.now())) {
        fail(failure);
        return doNotRestart;
      }
      setState({ _tag: 'Starting' });
      return {
        action: CloseAction.Restart,
        handled: true,
        message: `[${label}] ${describeFailure(failure)}. Starting it again.`,
      };
    },
  };

  /**
   * Project roots can be nested, and then a document matches the selectors of
   * several clients. All traffic about a document passes these gates, so only
   * the client of its own root ever sends or answers anything about it.
   */
  /** Without this, the extension answers questions about a document itself. */
  const isOpened = async ({ uri }: TextDocument): Promise<boolean> => {
    await host.placed(uri.toString());
    return opened.has(uri.toString());
  };

  /**
   * The client registers its providers after it says that it runs. VS Code keeps
   * the order of messages, so an answer to a later one means that all questions
   * from before the registration have arrived.
   */
  const awaitProviders = async (): Promise<void> => {
    const current = running;
    await client.start();
    await languages.getLanguages();
    if (current === running && client.isRunning()) {
      answersSince = performance.now();
    }
  };

  /** By document. The client library drops the version of a report. */
  const checkedVersions = new Map<string, number | undefined>();

  const middleware: Middleware = {
    didOpen: async (document, next) => {
      const uri = document.uri.toString();
      if (!host.owns(uri) || opened.has(uri)) return;
      opened.set(uri, document);
      setWarning(undefined);
      await next(document);
    },
    willSave: async (event, next) => {
      if (opened.has(event.document.uri.toString())) await next(event);
    },
    // The queue sends the text itself, so the next two never call `next`.
    didChange: async ({ document }) => {
      const uri = document.uri.toString();
      if (!opened.has(uri)) return;
      setWarning(undefined);
      changes.add(uri, document);
    },
    didSave: async (document) => {
      if (!opened.has(document.uri.toString())) return;
      const isDone = await isChecked(document);
      setWarning(undefined);
      if (!isDone) changes.refresh();
    },
    didClose: async (document, next) => {
      const uri = document.uri.toString();
      changes.drop(uri);
      sentAt.delete(uri);
      if (opened.delete(uri)) await next(document);
    },
    sendRequest: async <P, R>(
      type: string | MessageSignature,
      params: P | undefined,
      token: CancellationToken | undefined,
      next: (
        type: string | MessageSignature,
        params?: P,
        token?: CancellationToken,
      ) => Promise<R>,
    ): Promise<R> => {
      if (params === askIfReady) return next(type, params, token);
      const uri = messageDocument(params);
      if (uri !== undefined) await host.placed(uri);
      const isOpen = (): boolean => uri === undefined || opened.has(uri);
      // The question is about the text on the screen, so that goes first.
      if (isOpen()) await changes.sent();
      return isOpen() && !token?.isCancellationRequested
        ? next(type, params, token)
        : // Every request of the protocol that gets here may have no answer.
          (null as R);
    },
    provideHover: async (document, position, token, next) => {
      if (performance.now() < answersSince) return undefined;
      const isOpen = await isOpened(document);
      const answer = (await next(document, position, token)) ?? undefined;
      if (!isOpen) return answer;
      const known =
        answer && describesWord(document, position, answer)
          ? answer
          : undefined;
      return (
        (await host.hooks.hover(document, position, known, token)) ?? answer
      );
    },
    provideDefinition: async (document, position, token, next) => {
      if (performance.now() < answersSince) return undefined;
      const isOpen = await isOpened(document);
      const answer = await next(document, position, token);
      const isKnown = Array.isArray(answer) ? answer.length > 0 : answer;
      if (isKnown || !isOpen) return answer;
      const askHover = async (): Promise<Hover | undefined> => {
        const hover = await client.sendRequest(
          HoverRequest.type,
          client.code2ProtocolConverter.asTextDocumentPositionParams(
            document,
            position,
          ),
          token,
        );
        return client.protocol2CodeConverter.asHover(hover);
      };
      return host.hooks.definition(document, position, askHover, token);
    },
    // With a server, VS Code no longer folds the regions by itself.
    provideFoldingRanges: async (document, context, token, next) => {
      const answer = await next(document, context, token);
      return (
        answer &&
        addRegions(
          document.getText(),
          answer,
          ({ start, end }) =>
            new FoldingRange(start, end, FoldingRangeKind.Region),
        )
      );
    },
    handleDiagnostics: (uri, diagnostics, next) => {
      const version = checkedVersions.get(uri.toString());
      next(uri, host.hooks.diagnostics(root, uri, diagnostics, version));
    },
  };

  // The settings `<id>.trace.server` belong to the first argument.
  const client = new LanguageClient(
    CONFIGURATION_SECTION,
    `Blood (${label})`,
    spawnServer,
    {
      documentSelector: [
        {
          scheme: 'file',
          language: LANGUAGE,
          // A plain glob would misread brackets in the folder name.
          pattern: { baseUri: Uri.file(root).toString(), pattern: '**/*' },
        },
      ],
      workspaceFolder: { uri: Uri.file(root), name: label, index: 0 },
      diagnosticCollectionName: `${CONFIGURATION_SECTION}.server:${root}`,
      outputChannel: output,
      traceOutputChannel: host.traceChannel,
      revealOutputChannelOn: RevealOutputChannelOn.Never,
      errorHandler,
      middleware,
      connectionOptions: {
        messageStrategy: {
          handleMessage: (message, next) => {
            const isReport =
              Message.isNotification(message) &&
              message.method === PublishDiagnosticsNotification.method;
            if (isReport) {
              const { uri, version } =
                message.params as unknown as PublishDiagnosticsParams;
              checkedVersions.set(Uri.parse(uri).toString(), version);
            }
            return next(message);
          },
        },
      },
      initializationFailedHandler: () => {
        // The library leaves the process of a failed start running.
        running?.child.kill();
        return false;
      },
      // `spawnServer` reads stderr itself, to explain an early exit.
      stdioOptions: { stdout: () => undefined, stderr: () => undefined },
    },
  );
  // The library shows its own pop-up for a failed start, even when the error
  // handler has dealt with it. Failures belong to the log and the status item.
  client.error = (message: string, data?: unknown): void => {
    const details = data === undefined ? '' : ` ${messageOf(data)}`;
    output.error(`[${label}] ${message}${details}`);
  };
  client.onDidChangeState(({ newState }) => {
    if (newState !== State.Running) return;
    wasReady = true;
    // A pinned project runs another compiler than the one that was found.
    setState({
      _tag: 'Running',
      version: client.initializeResult?.serverInfo?.version,
      mismatch,
    });
    // Without its providers the extension goes on to answer alone.
    awaitProviders().catch(() => undefined);
  });
  // `spawnServer` and the error handler report why a start failed.
  client.start().catch(() => undefined);

  return {
    state: () => state,
    offers: (uri, capability, askedAt) =>
      state._tag === 'Running' &&
      answersSince <= askedAt &&
      opened.has(uri) &&
      Boolean(client.initializeResult?.capabilities[capability]),
    // Before the server is ready there is no provider. The client then opens
    // the documents of this root itself, through the same gate.
    open: async (document) =>
      client
        .getFeature(DidOpenTextDocumentNotification.method)
        .getProvider(document)
        ?.send(document),
    close: async (document) => {
      const provider = client
        .getFeature(DidCloseTextDocumentNotification.method)
        .getProvider(document);
      if (provider) await provider.send(document);
      opened.delete(document.uri.toString());
    },
    refresh: () => changes.refresh(),
    isOutdated: async () => (await readToolchainPin(root)) !== pin,
    stop: async () => {
      stopping = true;
      // Questions that wait for a change get no answer from here on.
      opened.clear();
      changes.dispose();
      try {
        if (client.isRunning()) {
          // It runs before its providers are there, and they would stay.
          await client.start();
          await client.dispose(SHUTDOWN_TIMEOUT_MS);
        }
      } catch (error) {
        output.warn(`[${label}] ${messageOf(error)}`);
      }
      if (running) await endProcess(running);
      output.info(`[${label}] The language server has stopped`);
    },
  };
};

/**
 * Runs one `blood lsp` for every project root with an open Blood document.
 * Create it only in a trusted workspace; dispose it to stop or restart.
 */
export const registerServers = (
  session: BloodSession,
  storage: Uri,
  hooks: ServerHooks,
): ServerRegistration => {
  const { output, binary } = session;
  const servers = new Map<string, ProjectServer>();
  /** The root of every open Blood document; undefined for a loose script. */
  const routes = new Map<string, string | undefined>();
  const placing = new Map<string, Promise<void>>();
  const stops = new Set<Promise<void>>();
  const offered = new Set<string>();
  const changedOnDisk = new Map<string, Uri>();
  const trace = createTraceChannel(output);
  const status = createStatusItem('bloodTools.server');
  const pinProblems = languages.createDiagnosticCollection(
    `${CONFIGURATION_SECTION}.pin`,
  );
  const folders = createSourceFolders();
  let disposed = false;
  let diskTimer: NodeJS.Timeout | undefined;
  let unusedTimer: NodeJS.Timeout | undefined;

  const updateStatus = (): void => {
    const document = window.activeTextEditor?.document;
    if (disposed || !document || !isBlood(document)) return;
    const uri = document.uri.toString();
    const root = routes.get(uri);
    const server = root === undefined ? undefined : servers.get(root);
    const state: ServerState =
      routes.has(uri) && root === undefined
        ? { _tag: 'NoProject' }
        : (server?.state() ?? { _tag: 'Starting' });
    status.show(describeState(binary.version, state));
  };

  const retire = (root: string, server: ProjectServer): void => {
    servers.delete(root);
    for (const manifest of MANIFESTS) {
      pinProblems.delete(Uri.file(join(root, manifest)));
    }
    const stop = server.stop().finally(() => stops.delete(stop));
    stops.add(stop);
  };

  const retireUnused = (): void => {
    const used = new Set(routes.values());
    for (const [root, server] of servers) {
      if (!used.has(root)) retire(root, server);
    }
  };
  const retireUnusedLater = (): void => {
    clearTimeout(unusedTimer);
    unusedTimer = setTimeout(retireUnused, UNUSED_SERVER_DELAY_MS);
  };

  /** What a project has to do without until blood can run its version. */
  const describeLoss = (isRunning: boolean): string =>
    isRunning
      ? `Blood ${binary.version} shows the errors for now, but tests, lint and other features stay off`
      : 'Language features, tests and lint stay off';

  const offerToolchain = async (
    version: string,
    isRunning: boolean,
  ): Promise<void> => {
    if (offered.has(version)) return;
    offered.add(version);
    if (process.platform === 'win32') {
      // blood refuses `toolchain install` there.
      const show = 'Installation Guide';
      const action = await window.showWarningMessage(
        `This project needs Blood ${version}, which is not installed. ${describeLoss(isRunning)} until it is. On Windows, Blood cannot install another version by itself.`,
        show,
      );
      if (action) await env.openExternal(Uri.parse(installGuide()));
      return;
    }
    const install = `Install Blood ${version}`;
    const choice = await window.showWarningMessage(
      `This project needs Blood ${version}, which is not installed. ${describeLoss(isRunning)} until it is. Installing it downloads over 100 MB.`,
      install,
    );
    if (choice !== install) return;
    const args = ['toolchain', 'install', version];
    if (await runInTerminal(binary.path, args, install)) {
      // Tests and lint could not run without it either.
      await commands.executeCommand('bloodTools.restart');
    }
  };

  /** Lets blood write its own version into the manifest of a project. */
  const changePin = async (root: string): Promise<void> => {
    const manifest = await rootManifest(root);
    const isDirty = workspace.textDocuments.some(
      (document) => document.isDirty && document.uri.fsPath === manifest,
    );
    if (isDirty) {
      void window.showWarningMessage(
        `Save ${basename(manifest)} first: blood writes the new version into it.`,
      );
      return;
    }
    const result = await session.run(
      root,
      ['toolchain', 'use', binary.version],
      { timeoutMs: CHANGE_PIN_TIMEOUT_MS },
    );
    if (result._tag !== 'Exited' || result.code !== 0) {
      const reason = result._tag === 'Exited' ? result.stderr : result._tag;
      void window.showErrorMessage(
        `Blood could not change the version in ${manifest}: ${reason.trim()}`,
      );
      return;
    }
    output.info(`${manifest} now asks for Blood ${binary.version}`);
    await replaceStale();
  };

  const showPinProblem = async (
    root: string,
    message: string,
    isCurrent: () => boolean,
  ): Promise<void> => {
    const manifest = await rootManifest(root);
    const text = await readFile(manifest, 'utf8').catch(() => '');
    const pin = findToolchainPin(text);
    if (!pin || !isCurrent()) return;
    const problem = new Diagnostic(
      new Range(positionIn(text, pin.start), positionIn(text, pin.end)),
      message,
      DiagnosticSeverity.Error,
    );
    problem.source = ERROR_SOURCE;
    pinProblems.set(Uri.file(manifest), [problem]);
  };

  const offerPin = async (
    root: string,
    message: string,
    isRunning: boolean,
  ): Promise<void> => {
    const key = `${root} ${message}`;
    if (offered.has(key)) return;
    offered.add(key);
    const use = `Use Blood ${binary.version} in This Project`;
    const choice = await window.showErrorMessage(
      `${message}. ${describeLoss(isRunning)} in ${basename(root)} until it names a newer version.`,
      use,
    );
    if (choice === use) await changePin(root);
  };

  const handleFailure = async (
    root: string,
    failure: ServerFailure,
    isRunning: boolean,
    isCurrent: () => boolean,
  ): Promise<void> => {
    switch (failure._tag) {
      case 'ToolchainMissing':
        return offerToolchain(failure.version, isRunning);
      case 'PinInvalid':
        return showPinProblem(root, failure.message, isCurrent);
      case 'PinTooOld':
        await showPinProblem(root, failure.message, isCurrent);
        return offerPin(root, failure.message, isRunning);
      default:
        return undefined;
    }
  };

  const serverFor = (root: string): ProjectServer => {
    const existing = servers.get(root);
    if (existing) return existing;
    const onProblem = (failure: ServerFailure, isRunning: boolean): void => {
      const isCurrent = (): boolean => servers.get(root) === server;
      handleFailure(root, failure, isRunning, isCurrent).catch(
        (error: unknown) =>
          output.error(`Cannot change the toolchain: ${messageOf(error)}`),
      );
    };
    const server: ProjectServer = createProjectServer(root, {
      session,
      database: databaseFolder(storage.fsPath, root, 'lsp'),
      traceChannel: trace.channel,
      hooks,
      owns: (uri) => routes.get(uri) === root,
      placed: (uri) => placing.get(uri),
      onStateChange: updateStatus,
      onFailure: (failure) => onProblem(failure, false),
      onMismatch: (mismatch) => onProblem(mismatch, true),
    });
    servers.set(root, server);
    void listBloodFiles(root, isOwnSource).then(folders.add);
    return server;
  };

  const route = async (document: TextDocument): Promise<void> => {
    const uri = document.uri.toString();
    const root = await session.rootFor(document.uri);
    if (disposed || !isBlood(document)) return;

    const previous = routes.get(uri);
    routes.set(uri, root);
    if (previous !== undefined && previous !== root) {
      retireUnusedLater();
      await servers.get(previous)?.close(document);
      if (disposed || routes.get(uri) !== root) return;
    }
    if (root !== undefined) await serverFor(root).open(document);
    updateStatus();
  };

  /** Hands a document to the server of its root. Safe to repeat. */
  const place = (document: TextDocument): Promise<void> => {
    const uri = document.uri.toString();
    const placed = (placing.get(uri) ?? Promise.resolve())
      .then(() => route(document))
      .catch((error: unknown) =>
        output.error(`Cannot open ${uri}: ${messageOf(error)}`),
      )
      .finally(() => {
        if (placing.get(uri) === placed) placing.delete(uri);
      });
    placing.set(uri, placed);
    return placed;
  };

  /**
   * Each document costs the server a check of the whole project, once when it
   * opens and once when it closes, so it only gets those with an editor.
   */
  const placeAll = async (): Promise<void> => {
    await Promise.all(
      workspace.textDocuments
        .filter((document) => isBlood(document) && hasEditor(document))
        .map(place),
    );
  };
  const placeNew = (): void => {
    for (const document of workspace.textDocuments) {
      const uri = document.uri.toString();
      if (!isBlood(document) || routes.has(uri) || placing.has(uri)) continue;
      if (hasEditor(document)) void place(document);
    }
  };

  const forget = async (document: TextDocument): Promise<void> => {
    const uri = document.uri.toString();
    const root = routes.get(uri);
    if (!routes.delete(uri) || root === undefined) return;
    retireUnusedLater();
    await servers.get(root)?.close(document);
  };

  const replaceStale = async (): Promise<void> => {
    await Promise.all(
      Array.from(servers, async ([root, server]) => {
        const isStale =
          server.state()._tag === 'Failed' || (await server.isOutdated());
        // It can have been retired in the meantime.
        if (isStale && servers.get(root) === server) retire(root, server);
      }),
    );
    if (!disposed) await placeAll();
  };

  const readDiskChanges = async (): Promise<void> => {
    const uris = [...changedOnDisk.values()];
    changedOnDisk.clear();
    // A manifest can move documents to another root and can change the pin.
    if (uris.some((uri) => isManifest(uri.fsPath))) await replaceStale();

    // The servers get changes of their documents from the editor. A checkout
    // can change thousands of files, so each folder is looked up once.
    const parents = new Map(
      uris
        .filter((uri) => !routes.has(uri.toString()))
        .map((uri) => [dirname(uri.fsPath), uri]),
    );
    const roots = await Promise.all(
      Array.from(parents.values(), (uri) => session.rootFor(uri)),
    );
    if (disposed) return;
    for (const root of new Set(roots)) {
      if (root !== undefined) servers.get(root)?.refresh();
    }
  };
  const onDiskChange = (uri: Uri): void => {
    if (disposed || !isProjectSource(uri.fsPath)) return;
    changedOnDisk.set(uri.toString(), uri);
    clearTimeout(diskTimer);
    diskTimer = setTimeout(() => {
      readDiskChanges().catch((error: unknown) =>
        output.error(`Cannot read changed files: ${messageOf(error)}`),
      );
    }, DISK_CHANGE_DELAY_MS);
  };

  const onFolderCreated = async (uri: Uri): Promise<void> => {
    if (!canBeFolder(uri)) return;
    const entry = await stat(uri.fsPath).catch(() => undefined);
    if (!entry?.isDirectory()) return;
    const sources = await listBloodFiles(uri.fsPath, isOwnSource);
    folders.add(sources);
    if (sources.length > 0) onDiskChange(uri);
  };
  const onFolderDeleted = (uri: Uri): void => {
    if (folders.remove(uri.fsPath)) onDiskChange(uri);
  };

  const watcher = workspace.createFileSystemWatcher('**/*.blood');
  // A deleted or moved folder is one event, without its files.
  const folderWatcher = workspace.createFileSystemWatcher('**', false, true);
  const subscriptions = Disposable.from(
    status,
    pinProblems,
    trace,
    commands.registerCommand('bloodTools.changePin', async () => {
      const uri = window.activeTextEditor?.document.uri.toString();
      const root = uri === undefined ? undefined : routes.get(uri);
      if (root !== undefined) await changePin(root);
    }),
    watcher,
    watcher.onDidCreate((uri) => {
      folders.add([uri.fsPath]);
      onDiskChange(uri);
    }),
    watcher.onDidChange(onDiskChange),
    watcher.onDidDelete(onDiskChange),
    folderWatcher,
    folderWatcher.onDidCreate((uri) => void onFolderCreated(uri)),
    folderWatcher.onDidDelete(onFolderDeleted),
    window.onDidChangeActiveTextEditor(updateStatus),
    // A document opens before its editor and tab do.
    workspace.onDidOpenTextDocument(placeNew),
    window.onDidChangeVisibleTextEditors(placeNew),
    window.tabGroups.onDidChangeTabs(placeNew),
    workspace.onDidCloseTextDocument((document) => {
      forget(document).catch((error: unknown) =>
        output.error(`Cannot close ${document.uri}: ${messageOf(error)}`),
      );
    }),
  );
  updateStatus();
  void placeAll();

  return {
    placed: async ({ uri }) => placing.get(uri.toString()),
    offers: (document, capability, askedAt = performance.now()) => {
      const uri = document.uri.toString();
      const root = routes.get(uri);
      if (root === undefined) return false;
      return servers.get(root)?.offers(uri, capability, askedAt) === true;
    },
    hasFailed: () =>
      [...servers.values()].some((server) => {
        const state = server.state();
        return (
          state._tag === 'Failed' ||
          (state._tag === 'Running' && state.mismatch !== undefined)
        );
      }),
    dispose: async () => {
      disposed = true;
      clearTimeout(diskTimer);
      clearTimeout(unusedTimer);
      // It clears the problems of a root, and VS Code throws on a disposed
      // collection, so the subscriptions go last.
      for (const [root, server] of servers) retire(root, server);
      subscriptions.dispose();
      await Promise.all(stops);
    },
  };
};
