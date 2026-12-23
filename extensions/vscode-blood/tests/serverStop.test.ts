import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LogOutputChannel, TextDocument, Uri } from 'vscode';

import type { ServerRegistration } from '../src/server';
import type { ServerHooks } from '../src/serverHooks';

const nothing = { dispose: (): void => undefined };
const listen = (): typeof nothing => nothing;
const fileUri = (fsPath: string): Uri =>
  ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` }) as Uri;

const documents: TextDocument[] = [];
const client = { isStarted: false, isStopped: false };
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
  LanguageClient: function LanguageClient() {
    return {
      dispose: async () => {
        client.isStopped = true;
      },
      getFeature: () => ({ getProvider: () => undefined }),
      isRunning: () => true,
      onDidChangeState: listen,
      start: async () => {
        client.isStarted = true;
      },
    };
  },
  RevealOutputChannelOn: {},
  State: {},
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
