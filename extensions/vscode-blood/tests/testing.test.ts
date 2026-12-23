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
import { join } from 'node:path';

import type { ProcessResult } from '../src/process';
import type { BloodSession } from '../src/session';

type Item = {
  readonly id: string;
  readonly children: Items;
  parent?: Item | undefined;
};
type Items = ReturnType<typeof createItems>;
type RunHandler = (request: object, token: object) => Promise<void>;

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
const documents: object[] = [];
const events = new Map<string, (value: unknown) => void>();
const on = (event: string) => (listener: (value: unknown) => void) => {
  events.set(event, listener);
  return disposable;
};

void mock.module('vscode', () => ({
  commands: { registerCommand: () => disposable },
  // The last one ends everything that `registerTesting` has started.
  Disposable: { from: (...all: unknown[]) => all.at(-1) },
  env: {},
  Location: Object,
  Position: Object,
  Range: Object,
  TestMessage: Object,
  TestRunProfileKind: {},
  TestRunRequest: Object,
  TestTag: Object,
  Uri: {
    file: uriOf,
    joinPath: (uri: { fsPath: string }, name: string) =>
      uriOf(join(uri.fsPath, name)),
  },
  window: {},
  tests: {
    createTestController: () => ({
      items: tree,
      createTestItem: (id: string, label: string, uri: object): Item => {
        const item: Item = { id, children: createItems(() => item) };
        return Object.assign(item, { label, uri, tags: [] });
      },
      createRunProfile: (label: string, _kind: unknown, handler: RunHandler) =>
        label === 'Run' && (run = handler),
      createTestRun: () => ({
        token: { onCancellationRequested: () => disposable },
        appendOutput: nothing,
        enqueued: nothing,
        started: nothing,
        skipped: nothing,
        errored: nothing,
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

const { registerTesting } = await import('../src/testing');

/** blood reads the files at the start and answers when `answer` resolves. */
let answer = Promise.resolve();
let listings = 0;
let stop: { dispose: () => void } = disposable;

const list = async (): Promise<ProcessResult> => {
  listings += 1;
  const rows: object[] = [];
  for await (const file of new Bun.Glob('**/*.blood').scan(base)) {
    // No package has this folder.
    if (file.startsWith('loose/')) continue;
    const source = await Bun.file(join(base, file)).text();
    for (const [, name] of source.matchAll(/^test "(\w+)"/gm)) {
      rows.push({ kind: 'test', name: `p.${name}`, file });
    }
  }
  await answer;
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

const runAll = async (signal?: AbortSignal): Promise<void> =>
  run?.(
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
  await open('m.blood', 'one');
  const session = {
    output: { info: nothing, error: nothing },
    rootFor: () => Promise.resolve(base),
    run: (_root: string, [command]: readonly string[]) =>
      command === 'map'
        ? list()
        : Promise.resolve({ _tag: 'Cancelled' } as const),
  };
  stop = registerTesting(session as unknown as BloodSession);
  await waitFor(() => namesInTree().length > 0);
});

afterEach(async () => {
  stop.dispose();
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
