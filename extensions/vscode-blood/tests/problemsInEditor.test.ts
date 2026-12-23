import { beforeAll, expect, mock, test } from 'bun:test';
import type { Diagnostic, TextDocument, Uri } from 'vscode';

import type { BloodSession } from '../src/session';

class FakePosition {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
class FakeRange {
  constructor(
    readonly start: FakePosition,
    readonly end: FakePosition,
  ) {}
}
class FakeDiagnostic {
  constructor(
    readonly range: FakeRange,
    readonly message: string,
    readonly severity: number,
  ) {}
}

const disposable = { dispose: (): void => undefined };
const ignore = (): typeof disposable => disposable;
const fileUri = (fsPath: string): Uri =>
  ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` }) as Uri;

const TEXT = 'fn f() -> u64 { g() }';
const FILE = '/app/main.blood';
/** A document with one line. */
const documentOf = (fsPath: string, version: number): TextDocument =>
  ({
    getText: () => TEXT,
    languageId: 'blood',
    offsetAt: ({ character }: FakePosition) => character,
    positionAt: (offset: number) => new FakePosition(0, offset),
    uri: fileUri(fsPath),
    version,
  }) as unknown as TextDocument;

const openDocuments: TextDocument[] = [];
let onOpen: (document: TextDocument) => void = ignore;

beforeAll(async () => {
  await mock.module('vscode', () => ({
    CodeAction: Object,
    CodeActionKind: { QuickFix: {}, SourceFixAll: { append: () => ({}) } },
    commands: { registerCommand: ignore },
    Diagnostic: FakeDiagnostic,
    DiagnosticRelatedInformation: Object,
    DiagnosticSeverity: {},
    DiagnosticTag: {},
    Disposable: class {
      static from = ignore;
      dispose = disposable.dispose;
    },
    EventEmitter: Object,
    languages: {
      createDiagnosticCollection: ignore,
      onDidChangeDiagnostics: ignore,
      registerCodeActionsProvider: ignore,
    },
    Location: Object,
    Position: FakePosition,
    ProcessExecution: Object,
    Range: FakeRange,
    ShellExecution: Object,
    Task: Object,
    TaskGroup: {},
    tasks: { onDidEndTaskProcess: ignore },
    TaskScope: {},
    Uri: { file: fileUri },
    TabInputText: class {},
    TabInputTextDiff: class {},
    window: {
      tabGroups: { all: [], onDidChangeTabs: ignore },
      visibleTextEditors: [],
    },
    workspace: {
      createFileSystemWatcher: () => ({
        ...disposable,
        onDidChange: ignore,
        onDidCreate: ignore,
        onDidDelete: ignore,
      }),
      getConfiguration: () => ({ get: (_: string, value: unknown) => value }),
      onDidChangeConfiguration: ignore,
      onDidChangeWorkspaceFolders: ignore,
      onDidCloseTextDocument: ignore,
      onDidDeleteFiles: ignore,
      onDidOpenTextDocument: (listener: typeof onOpen) => {
        onOpen = listener;
        return disposable;
      },
      onDidRenameFiles: ignore,
      onDidSaveTextDocument: ignore,
      textDocuments: openDocuments,
    },
  }));
});

test('an error of an older text has no exact place for a quick fix', async () => {
  const { improveDiagnostics, originalRange } =
    await import('../src/serverDiagnostics');
  const now = documentOf(FILE, 7);
  openDocuments.splice(0, openDocuments.length, now);
  const range = new FakeRange(new FakePosition(0, 16), new FakePosition(0, 19));
  const error = new FakeDiagnostic(range, 'rejected x: y', 0) as Diagnostic;

  const rangeFor = (version?: number): unknown => {
    const [improved] = improveDiagnostics('/app', now.uri, [error], version);
    return improved && originalRange(improved, now);
  };
  expect(rangeFor(7)).toBe(range);
  expect(rangeFor(3)).toBeUndefined();
  expect(rangeFor()).toBeUndefined();
});

test('a file of a fetched package does not start a lint run', async () => {
  const { registerLint } = await import('../src/lint');
  const asked: string[] = [];
  const session = {
    rootFor: ({ fsPath }: Uri) => {
      asked.push(fsPath);
      return Promise.resolve(undefined);
    },
  } as unknown as BloodSession;
  openDocuments.length = 0;
  registerLint(session, fileUri('/storage'));

  onOpen(documentOf('/app/.blood/pkgs/greet-1/greet.blood', 1));
  onOpen(documentOf(FILE, 1));
  expect(asked).toEqual([FILE]);
});
