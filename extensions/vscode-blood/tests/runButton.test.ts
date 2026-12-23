import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Task } from 'vscode';

import { findProjectRoot } from '../src/roots';
import type { BloodSession } from '../src/session';
import { readSource } from '../src/typedHoles';

type FakeUri = { readonly scheme: string; readonly fsPath: string };
type FakeTask = {
  readonly definition: Readonly<Record<string, unknown>>;
  readonly name: string;
};

const nothing = { dispose: () => undefined };
const listen = () => nothing;
const started: FakeTask[] = [];
const messages: string[] = [];
const texts = new Map<string, string>();
const registered = new Map<string, (...args: unknown[]) => Promise<void>>();
const visible: unknown[] = [];
let announce: (files: unknown) => void = () => undefined;
let workspaceFolder = '';
let picked: string | undefined;

const documentOf = (uri: FakeUri) => ({
  uri,
  languageId: 'blood',
  getText: (): string => texts.get(uri.fsPath) ?? '',
});

await mock.module('vscode', () => ({
  CodeLens: Object,
  Range: Object,
  Disposable: { from: () => nothing },
  TaskScope: { Workspace: 2 },
  Task: class {
    constructor(
      readonly definition: FakeTask['definition'],
      readonly scope: unknown,
      readonly name: string,
    ) {}
  },
  commands: {
    executeCommand: (_: string, key: string, value: unknown) => {
      if (key === 'bloodTools.runnableFiles') announce(value);
      return Promise.resolve();
    },
    registerCommand: (name: string, act: () => Promise<void>) => {
      registered.set(name, act);
      return nothing;
    },
  },
  languages: { registerCodeLensProvider: listen },
  tasks: {
    executeTask: (task: FakeTask) => Promise.resolve(started.push(task)),
  },
  window: {
    visibleTextEditors: visible,
    onDidChangeVisibleTextEditors: listen,
    showInformationMessage: (text: string) => messages.push(text),
    showQuickPick: () => Promise.resolve(picked),
  },
  workspace: {
    getWorkspaceFolder: ({ fsPath }: FakeUri) =>
      fsPath.startsWith(`${workspaceFolder}/`)
        ? { uri: { fsPath: workspaceFolder } }
        : undefined,
    onDidChangeTextDocument: listen,
    onDidSaveTextDocument: listen,
    openTextDocument: (uri: FakeUri) => Promise.resolve(documentOf(uri)),
  },
}));

const { findPrograms, findScriptProgram, registerRunButton } =
  await import('../src/runButton');

const names = (text: string): string[] =>
  findPrograms(readSource(text)).map(({ name }) => name);

const scriptName = (text: string): string | undefined =>
  findScriptProgram(readSource(text))?.name;

let base = '';
const run = async (file: string, ...rest: unknown[]): Promise<void> =>
  registered.get('bloodTools.run')?.(
    { scheme: 'file', fsPath: join(base, file) },
    ...rest,
  );

const register = (): void => {
  registerRunButton(
    {
      rootFor: ({ fsPath }: FakeUri) => findProjectRoot(dirname(fsPath)),
    } as unknown as BloodSession,
    {
      hasEntry: (folder) => Promise.resolve(folder.endsWith('/one')),
      resolveTask: (task: Task) => Promise.resolve(task),
    },
  );
};

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'blood-run-')));
  const files = {
    'ws/workspace.blood': 'Workspace { members: ["apps/*"] }',
    'ws/apps/one/package.blood': 'Package { name: "one", entry: "one.main" }',
    'ws/apps/one/lib.blood': 'namespace one.lib;\nfn helper() {}\n',
    'ws/apps/two/package.blood': 'Package { name: "two" }',
    'ws/apps/two/src/deep.blood': 'namespace two.deep;\nfn main() {}\n',
    'ws/apps/two/both.blood':
      'namespace two.a;\nfn main() {}\nnamespace two.b;\nfn main() {}\n',
    'ws/apps/two/lib.blood': 'namespace two.lib;\nfn helper() {}\n',
    'loose/hello.blood': '#!/usr/bin/env -S blood run\nfn main() {}\n',
  };
  for (const [file, text] of Object.entries(files)) {
    const path = join(base, file);
    texts.set(path, text);
    // oxlint-disable-next-line no-await-in-loop
    await mkdir(dirname(path), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(path, text);
  }
  register();
});

beforeEach(() => {
  started.length = 0;
  messages.length = 0;
  picked = undefined;
  workspaceFolder = join(base, 'ws');
});

afterAll(() => rm(base, { recursive: true, force: true }));

test('offers only a main that blood can start', () => {
  expect(
    names(`namespace a;
pub fn main() -> u8 needs { std.sys.Stdio } { 0 }
namespace b;
priv fn main() {}
namespace c;
fn main(n: u64) {}
namespace d;
fn main<T>() {}
namespace e;
fn domain() {}
// fn main() {}
`),
  ).toEqual(['a.main']);
});

test('a script starts the main of its first namespace', () => {
  const second = 'namespace c;\nfn main() {}\n';

  expect(scriptName(`// Hi\nnamespace a.b;\nfn main() {}\n${second}`)).toBe(
    'a.b.main',
  );
  expect(scriptName('#!/usr/bin/env -S blood run\nfn main() {}\n')).toBe(
    'main',
  );
  expect(scriptName(`#!/usr/bin/blood run\n${second}`)).toBe('c.main');
  expect(scriptName(`namespace a;\nfn helper() {}\n${second}`)).toBeUndefined();
});

test('a program runs by name in the folder of its package', async () => {
  // The editor title passes an object about the editor group as well.
  await run('ws/apps/two/src/deep.blood', { groupId: 0 });

  expect(started.map(({ definition }) => definition)).toEqual([
    {
      type: 'blood',
      command: 'run',
      args: ['two.deep.main'],
      root: 'apps/two',
    },
  ]);
});

test('a file with several programs runs the chosen one', async () => {
  await run('ws/apps/two/both.blood', 'two.b.main');
  picked = 'two.a.main';
  await run('ws/apps/two/both.blood');
  picked = undefined;
  await run('ws/apps/two/both.blood');

  expect(started.map(({ definition }) => definition['args'])).toEqual([
    ['two.b.main'],
    ['two.a.main'],
  ]);
});

test('a library file runs the entry of its package, if there is one', async () => {
  await run('ws/apps/one/lib.blood');
  await run('ws/apps/two/lib.blood');

  expect(started).toMatchObject([
    {
      name: 'run (apps/one)',
      definition: { type: 'blood', command: 'run', root: 'apps/one' },
    },
  ]);
  expect(started[0]?.definition).not.toHaveProperty('args');
  expect(messages).toHaveLength(1);
});

test('a script runs as a file, also outside the workspace', async () => {
  await run('loose/hello.blood', 'main');
  workspaceFolder = base;
  await run('loose/hello.blood');

  expect(started.map(({ definition }) => definition)).toEqual([
    {
      type: 'blood',
      command: 'run',
      args: ['hello.blood'],
      root: join(base, 'loose'),
    },
    { type: 'blood', command: 'run', args: ['loose/hello.blood'] },
  ]);
});

test('the editor title shows the button only where something can run', async () => {
  const shown = (file: string): void => {
    const uri = { scheme: 'file', fsPath: join(base, file) };
    visible.push({ document: documentOf(uri) });
  };
  shown('ws/apps/one/lib.blood');
  shown('ws/apps/two/lib.blood');
  shown('ws/apps/two/src/deep.blood');
  shown('ws/workspace.blood');
  const listed = new Promise<unknown>((resolve) => {
    announce = resolve;
  });
  register();

  expect(await listed).toEqual([
    join(base, 'ws/apps/one/lib.blood'),
    join(base, 'ws/apps/two/src/deep.blood'),
  ]);
});
