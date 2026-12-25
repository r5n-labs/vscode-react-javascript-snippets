/**
 * When the tests are listed again depends on the order of events, and a real
 * editor does not repeat that order. So this file stands in for the few parts
 * of VS Code and blood that take part in it.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import type { ProcessResult } from '../src/process';
import type { BloodSession } from '../src/session';

type Item = {
  readonly id: string;
  readonly children: Items;
  parent?: Item | undefined;
};
type Items = ReturnType<typeof createItems>;
type RunHandler = (request: object, token: object) => Promise<void>;
type Request = { readonly include?: readonly Item[]; continuous?: boolean };

const nothing = () => undefined;

const createItems = (parent: () => Item | undefined = nothing) => {
  const items = new Map<string, Item>();
  return {
    get: (id: string) => items.get(id),
    replace: (next: readonly Item[]) => {
      items.clear();
      for (const item of next) {
        item.parent = parent();
        items.set(item.id, item);
      }
    },
    [Symbol.iterator]: () => items[Symbol.iterator](),
  };
};

const disposable = { dispose: nothing };
const uriOf = (fsPath: string) => ({ scheme: 'file', fsPath });

let base = '';
let tree = createItems();
let run: RunHandler | undefined;
let debug: RunHandler | undefined;
/** The names of the debug sessions, and the messages for the user. */
const debugged: string[] = [];
const messages: string[] = [];
/** The profiles that VS Code offers for tests on save. */
const continuous: string[] = [];
const started: Request[] = [];
const documents: object[] = [];
const events = new Map<string, (value: unknown) => void>();
const on = (event: string) => (listener: (value: unknown) => void) => {
  events.set(event, listener);
  return disposable;
};

void mock.module('vscode', () => ({
  commands: { registerCommand: () => disposable },
  debug: {
    registerDebugAdapterTrackerFactory: () => disposable,
    onDidTerminateDebugSession: () => disposable,
    startDebugging: (_folder: object, { name }: { name: string }) => {
      debugged.push(name);
      return Promise.resolve(false);
    },
  },
  // The last one ends everything that `registerTesting` has started.
  Disposable: { from: (...all: unknown[]) => all.at(-1) },
  env: {},
  Location: Object,
  Position: Object,
  Range: Object,
  TestMessage: Object,
  TestRunProfileKind: {},
  TestRunRequest: class {
    readonly continuous: boolean;
    constructor(
      readonly include: readonly Item[],
      readonly exclude: undefined,
      readonly profile: object,
      isContinuous: boolean,
    ) {
      this.continuous = isContinuous;
    }
  },
  TestTag: Object,
  Uri: {
    file: uriOf,
    joinPath: (uri: { fsPath: string }, name: string) =>
      uriOf(join(uri.fsPath, name)),
  },
  window: { showInformationMessage: (text: string) => messages.push(text) },
  tests: {
    createTestController: () => ({
      items: tree,
      createTestItem: (id: string, label: string, uri: object): Item => {
        const item: Item = { id, children: createItems(() => item) };
        return Object.assign(item, { label, uri, tags: [] });
      },
      createRunProfile: (
        label: string,
        _kind: unknown,
        handler: RunHandler,
        _isDefault: boolean,
        _tag: unknown,
        isContinuous: boolean,
      ) => {
        if (label === 'Run') run = handler;
        if (label === 'Debug') debug = handler;
        if (isContinuous) continuous.push(label);
      },
      createTestRun: (request: Request) => ({
        ...(started.push(request) && {}),
        token: { onCancellationRequested: () => disposable },
        appendOutput: nothing,
        enqueued: nothing,
        started: nothing,
        skipped: nothing,
        errored: nothing,
        passed: nothing,
        end: nothing,
      }),
      dispose: nothing,
    }),
  },
  workspace: {
    textDocuments: documents,
    getWorkspaceFolder: () => ({ uri: uriOf(base), name: 'folder' }),
    findFiles: () => Promise.resolve([uriOf(join(base, 'package.blood'))]),
    getConfiguration: () => ({ get: (_: string, value: unknown) => value }),
    createFileSystemWatcher: (pattern: string) => ({
      onDidCreate: on(`create ${pattern}`),
      onDidChange: on(`change ${pattern}`),
      onDidDelete: on(`delete ${pattern}`),
      dispose: nothing,
    }),
    onDidSaveTextDocument: on('save'),
    onDidOpenTextDocument: on('open'),
    onDidChangeTextDocument: on('type'),
    onDidChangeWorkspaceFolders: on('folders'),
  },
}));

const { createWatches, registerTesting } = await import('../src/testing');

/** blood reads the files at the start and answers when `answer` resolves. */
let answer = Promise.resolve();
let listings = 0;
/** How often blood was asked which tests a change can reach. */
let looks = 0;
/** What blood says about the tests, and the commands that ran them. */
let cones: Record<string, string> = {};
const commands: (readonly string[])[] = [];
/** Whether a syntax error keeps blood from listing the tests. */
let isBroken = false;
let stop: { dispose: () => void } = disposable;
let watches = createWatches();
let restart = (): void => undefined;

const list = async (): Promise<ProcessResult> => {
  listings += 1;
  const rows: object[] = [];
  for await (const path of new Bun.Glob('**/*.blood').scan(base)) {
    // blood writes `/` on every system.
    const file = path.split(sep).join('/');
    // No package has this folder.
    if (file.startsWith('loose/')) continue;
    const source = await Bun.file(join(base, file)).text();
    for (const [, name] of source.matchAll(/^test "(\w+)"/gm)) {
      rows.push({ kind: 'test', name: `p.${name}`, file });
    }
  }
  await answer;
  if (isBroken) return { _tag: 'Exited', code: 1, stdout: '', stderr: 'error' };
  return { _tag: 'Exited', code: 0, stdout: JSON.stringify(rows), stderr: '' };
};

const namesInTree = (): string[] =>
  [...tree]
    .flatMap(([, { children }]) => [...children].map(([name]) => name))
    .toSorted();

const open = async (file: string, name: string): Promise<void> => {
  const path = join(base, file);
  const text = `namespace p\n\ntest "${name}" { assert true }\n`;
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
  documents.push({
    uri: uriOf(path),
    languageId: 'blood',
    isDirty: false,
    getText: () => text,
  });
};

const runAll = async (signal?: AbortSignal, handler = run): Promise<void> =>
  handler?.(
    {},
    {
      onCancellationRequested: (cancel: () => void) => {
        signal?.addEventListener('abort', cancel);
        return disposable;
      },
    },
  );

const waitFor = async (isDone: () => boolean): Promise<void> => {
  while (!isDone()) await Bun.sleep(5);
};

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'blood-testing-')));
  await writeFile(join(base, 'package.blood'), 'Package { name: "p" }\n');
  tree = createItems();
  answer = Promise.resolve();
  listings = 0;
  looks = 0;
  isBroken = false;
  cones = {};
  for (const log of [commands, continuous, started, debugged, messages]) {
    log.length = 0;
  }
  await open('m.blood', 'one');
  const session = {
    output: { info: nothing, error: nothing },
    rootFor: () => Promise.resolve(base),
    run: (_root: string, args: readonly string[]) => {
      if (args[0] === 'map') return list();
      if (!args.includes('--list')) {
        commands.push(args);
        return Promise.resolve({ _tag: 'Cancelled' } as const);
      }
      looks += 1;
      const choices = Object.entries(cones).map(([name, cone]) => ({
        name,
        cone,
      }));
      const stdout = JSON.stringify({ choices });
      return Promise.resolve({ _tag: 'Exited', code: 0, stdout, stderr: '' });
    },
  };
  watches = createWatches();
  restart = () => {
    stop.dispose();
    tree = createItems();
    stop = registerTesting(session as unknown as BloodSession, watches);
  };
  restart();
  await waitFor(() => namesInTree().length > 0);
});

afterEach(async () => {
  stop.dispose();
  stop = disposable;
  documents.length = 0;
  await rm(base, { recursive: true });
});

test('a run lists the tests again only after a change', async () => {
  await runAll();
  expect(listings).toBe(1);

  await open('n.blood', 'two');
  await runAll();
  expect(namesInTree()).toEqual(['p.one', 'p.two']);
  expect(listings).toBe(2);
});

test('an open file outside every package is compared once', async () => {
  await open('loose/m.blood', 'out');
  await runAll();
  await runAll();
  await runAll();
  expect(namesInTree()).toEqual(['p.one']);
  expect(listings).toBe(2);
});

test('a cancelled run does not wait for the listing', async () => {
  const listed = Promise.withResolvers<void>();
  answer = listed.promise;
  await open('n.blood', 'two');
  const cancellation = new AbortController();
  const running = runAll(cancellation.signal);
  await waitFor(() => listings === 2);
  cancellation.abort();
  await running;
  expect(namesInTree()).toEqual(['p.one']);

  listed.resolve();
  await waitFor(() => namesInTree().includes('p.two'));
});

test('the only test is debugged without a choice', async () => {
  await runAll(undefined, debug);

  expect(debugged).toEqual(['Debug p.one']);
  expect(messages).toEqual([]);
});

test('of several tests one has to be chosen for the debugger', async () => {
  await open('n.blood', 'two');
  await runAll(undefined, debug);

  expect(debugged).toEqual([]);
  expect(messages).toEqual([expect.stringContaining('one test at a time')]);
});

test('a debugger does not start after its run was cancelled', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  answer = promise;
  await open('m.blood', 'three');
  const cancellation = new AbortController();
  const debugging = runAll(cancellation.signal, debug);
  await waitFor(() => listings === 2);
  cancellation.abort();
  // The listing goes on without the run.
  await debugging;
  resolve();
  await waitFor(() => namesInTree().includes('p.three'));

  expect(debugged).toEqual([]);
  expect(messages).toEqual([]);
});

test('files that are moved here during a listing are found', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'blood-old-')));
  const old = join(outside, 'k.blood');
  await writeFile(old, 'namespace p\n\ntest "moved" { assert true }\n');
  await utimes(old, 1_700_000_000, 1_700_000_000);

  const listed = Promise.withResolvers<void>();
  answer = listed.promise;
  await open('n.blood', 'two');
  const running = runAll();
  await waitFor(() => listings === 2);
  await Bun.sleep(20);
  await rename(outside, join(base, 'sub'));
  events.get('create **')?.(uriOf(join(base, 'sub')));
  await Bun.sleep(20);
  listed.resolve();
  await running;
  await waitFor(() => namesInTree().includes('p.moved'));
});

/** Turns on tests on save for some tests, or for all. */
const watch = async (include?: readonly Item[]) => {
  const ending = Promise.withResolvers<void>();
  const before = looks;
  await run?.(
    { include, continuous: true },
    {
      isCancellationRequested: false,
      onCancellationRequested: (cancel: () => void) => {
        void ending.promise.then(cancel);
        return disposable;
      },
    },
  );
  // Blood looks at the tests once before the first save.
  await waitFor(() => looks > before);
  await Bun.sleep(20);
  return ending.resolve;
};

const save = async (index = 0): Promise<void> => {
  events.get('save')?.(documents[index]);
  await Bun.sleep(350);
};

/** After a restart, tests on save wait until blood has listed the tests. */
const untilResumed = async (): Promise<void> => {
  await waitFor(() => watches.size === 0);
  await Bun.sleep(50);
};

/** Saves a file and waits for the run, which comes late on a busy computer. */
const saveAndRun = async (index = 0): Promise<void> => {
  const before = commands.length;
  await save(index);
  await waitFor(() => started.length > 0 && commands.length > before);
};

test('only a plain run can go on after each save', () => {
  expect(continuous).toEqual(['Run']);
});

test('a save runs the tests that it can change, and stopping ends that', async () => {
  await open('n.blood', 'two');
  cones = { 'p.one': 'a', 'p.two': 'b' };
  const end = await watch();
  expect(started).toEqual([]);

  cones['p.two'] = 'c';
  await saveAndRun();
  expect(started).toMatchObject([
    { include: [{ id: 'p.two' }], continuous: true },
  ]);
  expect(commands).toEqual([['test', '--json', '--exact', '-k=p.two']]);

  end();
  await Bun.sleep(5);
  cones['p.two'] = 'd';
  await save();
  expect(started).toHaveLength(1);
});

test('a save runs all of the chosen tests when blood cannot tell', async () => {
  await open('n.blood', 'two');
  await runAll();
  started.length = 0;
  const file = [...tree].find(([id]) => id === 'n.blood')?.[1];
  const end = await watch(file && [file]);
  await saveAndRun();
  expect(started).toMatchObject([{ include: [{ id: 'p.two' }] }]);
  end();
});

test('a save neither runs nor saves while another file is unsaved', async () => {
  await open('n.blood', 'two');
  cones = { 'p.one': 'a', 'p.two': 'b' };
  const end = await watch();
  let saves = 0;
  const other = Object.assign(documents[1] ?? {}, {
    isDirty: true,
    save: () => Promise.resolve((saves += 1) > 0),
  });
  cones['p.one'] = 'c';
  await save();
  expect(started).toEqual([]);
  expect(saves).toBe(0);

  other.isDirty = false;
  await saveAndRun(1);
  expect(started).toMatchObject([{ include: [{ id: 'p.one' }] }]);
  end();
});

test('a test that gets another name stays chosen', async () => {
  const file = [...tree][0]?.[1];
  const chosen = file?.children.get('p.one');
  const end = await watch(chosen && [chosen]);
  documents.length = 0;
  await open('m.blood', 'uno');
  await saveAndRun();
  expect(started).toMatchObject([{ include: [{ id: 'p.uno' }] }]);
  end();
});

test('tests on save go on after a restart, until they are stopped', async () => {
  await open('n.blood', 'two');
  await runAll();
  started.length = 0;
  cones = { 'p.one': 'a', 'p.two': 'b' };
  const end = await watch(
    [...tree].filter(([id]) => id === 'n.blood').map(([, item]) => item),
  );
  const before = looks;
  restart();
  // A second restart comes while the first one still lists the tests.
  restart();
  await waitFor(() => namesInTree().length === 2 && looks > before);
  await untilResumed();

  cones = { 'p.one': 'c', 'p.two': 'd' };
  await saveAndRun(1);
  expect(started).toMatchObject([{ include: [{ id: 'p.two' }] }]);

  end();
  await Bun.sleep(5);
  restart();
  await waitFor(() => namesInTree().length === 2);
  cones['p.two'] = 'e';
  await save(1);
  expect(started).toHaveLength(1);
  expect(watches.size).toBe(0);
});

test('a restart during a syntax error keeps the choice of tests', async () => {
  await open('n.blood', 'two');
  await open('o.blood', 'three');
  await runAll();
  started.length = 0;
  const chosen = [...tree]
    .filter(([id]) => id === 'n.blood')
    .map(([, item]) => item);
  const end = await watch(chosen);

  isBroken = true;
  restart();
  await untilResumed();
  await save(1);
  expect(started).toEqual([]);
  // Another restart must not make the project the choice.
  restart();
  await untilResumed();

  isBroken = false;
  await saveAndRun(1);
  expect(started).toMatchObject([{ include: [{ id: 'p.two' }] }]);
  end();
});
