import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  CancellationToken,
  Definition,
  LogOutputChannel,
  Position,
  TextDocument,
  Uri,
} from 'vscode';
import type { Middleware } from 'vscode-languageclient/node';

import type { ServerRegistration } from '../src/server';
import type { ServerHooks } from '../src/serverHooks';

const nothing = { dispose: (): void => undefined };
const listen = (): typeof nothing => nothing;
const fileUri = (fsPath: string): Uri =>
  ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` }) as Uri;

const documents: TextDocument[] = [];
const client = { isStarted: false, isStopped: false };
/** What the extension gives to the client library. */
let announceState: (event: { newState: string }) => void = () => undefined;
let middleware: Middleware = {};
let roundTrip = (): Promise<string[]> => Promise.resolve([]);
const errors: string[] = [];

/** Like the one of VS Code, which refuses every use once it is disposed. */
const createStrictCollection = (): object => {
  let isDisposed = false;
  const use = (): void => {
    if (isDisposed) throw new Error('illegal state - object is disposed');
  };
  return {
    set: use,
    delete: use,
    dispose: () => {
      isDisposed = true;
    },
  };
};

const fakeVsCode = {
  commands: { registerCommand: listen },
  Diagnostic: Object,
  DiagnosticRelatedInformation: Object,
  DiagnosticSeverity: {},
  DiagnosticTag: {},
  Disposable: {
    from: (...items: readonly (typeof nothing)[]) => ({
      dispose: () => {
        for (const item of items) item.dispose();
      },
    }),
  },
  EventEmitter: function EventEmitter() {
    return { event: listen, ...nothing };
  },
  languages: {
    createDiagnosticCollection: createStrictCollection,
    createLanguageStatusItem: () => ({ ...nothing }),
    getLanguages: () => roundTrip(),
  },
  LanguageStatusSeverity: {},
  Location: Object,
  LogLevel: {},
  Position: Object,
  ProcessExecution: Object,
  Range: Object,
  TabInputText: Object,
  TabInputTextDiff: Object,
  Task: Object,
  TaskRevealKind: {},
  tasks: {},
  TaskScope: {},
  Uri: { file: fileUri },
  window: {
    onDidChangeActiveTextEditor: listen,
    onDidChangeVisibleTextEditors: listen,
    tabGroups: { all: [], onDidChangeTabs: listen },
    get visibleTextEditors() {
      return documents.map((document) => ({ document }));
    },
  },
  workspace: {
    createFileSystemWatcher: () => ({
      onDidChange: listen,
      onDidCreate: listen,
      onDidDelete: listen,
      ...nothing,
    }),
    onDidChangeConfiguration: listen,
    onDidCloseTextDocument: listen,
    onDidOpenTextDocument: listen,
    textDocuments: documents,
  },
};

const fakeClient = {
  CloseAction: {},
  DidChangeTextDocumentNotification: {},
  DidCloseTextDocumentNotification: {},
  DidOpenTextDocumentNotification: {},
  DidSaveTextDocumentNotification: {},
  ErrorAction: {},
  FoldingRangeRequest: {},
  HoverRequest: {},
  LanguageClient: function LanguageClient(
    _id: string,
    _name: string,
    _spawn: unknown,
    options: { readonly middleware: Middleware },
  ) {
    ({ middleware } = options);
    return {
      initializeResult: { capabilities: { definitionProvider: true } },
      dispose: async () => {
        client.isStopped = true;
      },
      getFeature: () => ({ getProvider: () => undefined }),
      isRunning: () => true,
      onDidChangeState: (listener: typeof announceState) => {
        announceState = listener;
        return nothing;
      },
      start: async () => {
        client.isStarted = true;
      },
    };
  },
  RevealOutputChannelOn: {},
  State: { Running: 'running' },
};

let root = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'blood-stop-'));
  await writeFile(join(root, 'package.blood'), 'Package { name: "demo" }\n');
  documents.push({
    fileName: join(root, 'a.blood'),
    isClosed: false,
    languageId: 'blood',
    uri: fileUri(join(root, 'a.blood')),
  } as TextDocument);
  await mock.module('vscode', () => fakeVsCode);
  await mock.module('vscode-languageclient/node', () => fakeClient);
});

afterAll(() => rm(root, { force: true, recursive: true }));

const startServers = async (): Promise<ServerRegistration> => {
  const { registerServers } = await import('../src/server');
  const { createSession } = await import('../src/session');
  const output = {
    error: (message: string) => errors.push(message),
    info: () => undefined,
  } as unknown as LogOutputChannel;
  const session = createSession({ path: 'blood', version: '0.0.20' }, output);
  return registerServers(session, fileUri(root), {} as ServerHooks);
};

test('disposing the registration stops the server of an open project', async () => {
  const servers = await startServers();
  while (!client.isStarted && errors.length === 0) await Bun.sleep(5);
  expect(errors).toEqual([]);

  await servers.dispose();
  expect(client.isStopped).toBe(true);
});

test('either the server or the extension answers a question', async () => {
  const [document] = documents;
  if (!document) throw new Error('No document is open');
  client.isStarted = false;
  const reply = Promise.withResolvers<string[]>();
  roundTrip = () => reply.promise;
  const servers = await startServers();
  while (!client.isStarted) await Bun.sleep(5);

  const position = {} as Position;
  const token = {} as CancellationToken;
  const definition = {} as Definition;
  const doesServerAnswer = async (): Promise<boolean> =>
    (await middleware.provideDefinition?.(
      document,
      position,
      token,
      () => definition,
    )) === definition;

  // VS Code can have chosen who to ask before it knew the server.
  announceState({ newState: 'running' });
  await middleware.didOpen?.(document, () => Promise.resolve());
  const early = performance.now();
  expect(servers.offers(document, 'definitionProvider', early)).toBe(false);
  expect(await doesServerAnswer()).toBe(false);

  reply.resolve([]);
  while (!servers.offers(document, 'definitionProvider')) await Bun.sleep(1);
  expect(await doesServerAnswer()).toBe(true);
  expect(servers.offers(document, 'definitionProvider', early)).toBe(false);
  expect(servers.offers(document, 'renameProvider')).toBe(false);
  await servers.dispose();
});
