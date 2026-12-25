import { beforeAll, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  Diagnostic,
  Task,
  TaskProcessEndEvent,
  TextDocument,
  Uri,
} from 'vscode';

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

class FakeProcess {
  constructor(
    readonly process: string,
    readonly args: readonly string[],
    readonly options: { readonly cwd: string },
  ) {}
}
class FakeTask {
  constructor(
    readonly definition: Task['definition'],
    readonly scope: unknown,
    readonly name: string,
    readonly source: string,
    readonly execution: FakeProcess | undefined,
    readonly problemMatchers: readonly string[],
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
let onTaskEnd: (event: TaskProcessEndEvent) => void = ignore;
const settings = new Map<string, unknown>();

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
    ProcessExecution: FakeProcess,
    Range: rangeOf,
    ShellExecution: Object,
    Task: FakeTask,
    TaskGroup: {},
    tasks: {
      onDidEndTaskProcess: (listener: typeof onTaskEnd) => {
        onTaskEnd = listener;
        return disposable;
      },
    },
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
      getConfiguration: () => ({
        get: (name: string, value: unknown) => settings.get(name) ?? value,
      }),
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

const createProjects = async (names: readonly string[]): Promise<string> => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'blood-tasks-')));
  for (const name of names) {
    // oxlint-disable-next-line no-await-in-loop
    await mkdir(join(folder, name));
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(join(folder, name, 'package.blood'), 'Package {}');
  }
  return folder;
};

test('a task that repairs files does not report what it found before', async () => {
  const { resolveTask } = await import('../src/tasks');
  const folder = await createProjects(['app']);
  const session = { binary: { path: 'blood' } } as unknown as BloodSession;
  const matchersOf = async (...args: string[]): Promise<unknown> => {
    const definition = { type: 'blood', command: 'lint', args };
    const scope = { uri: fileUri(join(folder, 'app')) };
    const task = new FakeTask(definition, scope, 'a', 'blood', undefined, []);
    return (await resolveTask(session, task as unknown as Task))
      ?.problemMatchers;
  };
  settings.set('lint.onSave', false);
  try {
    expect(await matchersOf('--fix')).toEqual(['$blood']);
    const all = ['$blood', '$blood-lint'];
    expect(await matchersOf()).toEqual(all);
    // These change nothing, so all places stay right.
    expect(await matchersOf('--fix', '--dry-run')).toEqual(all);
  } finally {
    settings.clear();
    await rm(folder, { recursive: true, force: true });
  }
});

test('a lint shows the errors of a task that VS Code can lose', async () => {
  const { registerLint } = await import('../src/lint');
  const names = ['good', 'near', 'around', 'far', 'last'];
  const folder = await createProjects(names);
  const linted: string[] = [];
  const session = {
    output: { info: ignore, warn: ignore, error: ignore },
    run: (root: string) => {
      linted.push(root.slice(folder.length + 1));
      const diagnostics = [
        '[check] rejected type_mismatch: expected `str`, found `u64` (a.b) at main.blood:1:1 (expr 0)\n --> main.blood:1:1',
      ];
      return Promise.resolve({
        _tag: 'Exited',
        code: 1,
        stdout: JSON.stringify({ ok: false, stage: 'check', diagnostics }),
        stderr: '',
      });
    },
  } as unknown as BloodSession;
  openDocuments.length = 0;
  const feature = registerLint(session, fileUri('/storage'), new Map());
  const end = (name: string, exitCode: number, opened = folder): void => {
    const process = new FakeProcess('blood', [], { cwd: join(folder, name) });
    const definition = { type: 'blood', command: 'test' };
    const scope = { uri: fileUri(opened) };
    const task = new FakeTask(definition, scope, name, 'blood', process, []);
    onTaskEnd({ execution: { task }, exitCode } as never);
  };
  const errorsIn = async (name: string): Promise<readonly Diagnostic[]> => {
    const file = join(folder, name, 'main.blood');
    while (!shown.get(file)?.length) {
      // oxlint-disable-next-line no-await-in-loop
      await Bun.sleep(20);
    }
    return shown.get(file) ?? [];
  };

  end('good', 0);
  // VS Code does not search for files if the project is the opened folder.
  end('near', 1, join(folder, 'near'));
  // Nobody would report a repair outside of the opened folder.
  end('around', 1, join(folder, 'around', 'src'));
  end('far', 2);
  expect(await errorsIn('far')).toHaveLength(1);
  expect(linted).toEqual(['far']);

  // From now on a lint follows each change of this project anyway.
  end('far', 2);
  end('last', 1);
  await errorsIn('last');
  expect(linted).toEqual(['far', 'last']);
  feature.dispose();
  await rm(folder, { recursive: true, force: true });
});
