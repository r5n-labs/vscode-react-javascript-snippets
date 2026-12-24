import { beforeAll, expect, mock, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
/** The real one also takes four numbers. */
const rangeOf = function range(
  ...[from, to, line, character]: [
    FakePosition | number,
    FakePosition | number,
    number?,
    number?,
  ]
): FakeRange {
  return typeof from === 'number' || typeof to === 'number'
    ? new FakeRange(
        new FakePosition(Number(from), Number(to)),
        new FakePosition(line ?? 0, character ?? 0),
      )
    : new FakeRange(from, to);
};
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
/** The errors that the editor shows, by file. */
const shown = new Map<string, readonly Diagnostic[]>();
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
      createDiagnosticCollection: () => ({
        ...disposable,
        set: ({ fsPath }: Uri, found: readonly Diagnostic[]) =>
          shown.set(fsPath, found),
      }),
      getDiagnostics: () => [],
      onDidChangeDiagnostics: ignore,
      registerCodeActionsProvider: ignore,
    },
    Location: Object,
    Position: FakePosition,
    ProcessExecution: Object,
    Range: rangeOf,
    ShellExecution: Object,
    Task: Object,
    TaskGroup: {},
    tasks: { onDidEndTaskProcess: ignore },
    TaskScope: {},
    Uri: { file: fileUri, from: ({ path }: { path: string }) => path },
    TabInputText: Boolean,
    TabInputTextDiff: Boolean,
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
  registerLint(session, fileUri('/storage'), new Map());

  onOpen(documentOf('/app/.blood/pkgs/greet-1/greet.blood', 1));
  onOpen(documentOf(FILE, 1));
  expect(asked).toEqual([FILE]);
});

test('an error of a lint has a link and a place for quick fixes', async () => {
  const { registerLint } = await import('../src/lint');
  const { originalRange } = await import('../src/serverDiagnostics');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-lint-')));
  const file = join(root, 'main.blood');
  await writeFile(file, TEXT);
  const message =
    '`app.g` raises `app.Oops`, which is not handled here (app.f) at main.blood:1:17 (expr 0)';
  const answer = {
    ok: false,
    stage: 'check',
    diagnostics: [
      `[check] rejected unhandled_failure: ${message}\n  --> main.blood:1:17`,
    ],
  };
  const session = {
    output: { info: ignore, warn: ignore, error: ignore },
    rootFor: () => Promise.resolve(root),
    run: () =>
      Promise.resolve({
        _tag: 'Exited',
        code: 1,
        stdout: JSON.stringify(answer),
        stderr: '',
      }),
  } as unknown as BloodSession;
  openDocuments.length = 0;
  const other = documentOf(join(root, 'other.blood'), 1);
  const feature = registerLint(
    session,
    fileUri('/storage'),
    new Map([['unhandled_failure', { raisedWhen: 'a', fix: 'b' }]]),
  );
  // Another file of the project starts the run, so this one is still closed.
  onOpen(other);
  while (!shown.get(file)?.length) {
    // oxlint-disable-next-line no-await-in-loop
    await Bun.sleep(20);
  }
  const document = documentOf(file, 3);
  const [closed] = shown.get(file) ?? [];
  expect(closed?.code).toMatchObject({ value: 'unhandled_failure' });
  expect(closed && originalRange(closed, document)).toBeUndefined();

  openDocuments.push(document);
  onOpen(document);
  const [error] = shown.get(file) ?? [];
  expect(error?.code).toMatchObject({ value: 'unhandled_failure' });
  const range = error && originalRange(error, document);
  expect([range?.start.character, range?.end.character]).toEqual([16, 19]);
  feature.dispose();
  await rm(root, { recursive: true, force: true });
});
