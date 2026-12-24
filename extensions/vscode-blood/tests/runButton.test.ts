import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';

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
/** The tasks that still run. Each one ends as soon as it has to. */
const executions: { readonly task: FakeTask; terminate: () => void }[] = [];
let onEnd: (event: { readonly execution: unknown }) => void = () => undefined;
const messages: string[] = [];
const texts = new Map<string, string>();
const registered = new Map<string, (...args: unknown[]) => Promise<void>>();
const visible: unknown[] = [];
let announce: (files: unknown) => void = () => undefined;
let workspaceFolder = '';
let picked: string | undefined;
let functions: { readonly name: string; readonly file: string }[] = [];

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
    executeTask: (task: FakeTask) => {
      const execution = {
        task,
        terminate: () => {
          executions.splice(executions.indexOf(execution), 1);
          onEnd({ execution });
        },
      };
      executions.push(execution);
      return Promise.resolve(started.push(task));
    },
    taskExecutions: executions,
    onDidEndTask: (listener: typeof onEnd) => {
      onEnd = listener;
      return nothing;
    },
  },
  window: {
    visibleTextEditors: visible,
    onDidChangeVisibleTextEditors: listen,
    showInformationMessage: (text: string) => messages.push(text),
    showQuickPick: () => Promise.resolve(picked),
  },
  workspace: {
    getWorkspaceFolder: ({ fsPath }: FakeUri) =>
      fsPath.startsWith(`${workspaceFolder}${sep}`)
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
let version = '0.0.21';
/** The commands that the button gives to blood. */
const asked: (readonly string[])[] = [];
const run = async (file: string, ...rest: unknown[]): Promise<void> =>
  registered.get('bloodTools.run')?.(
    { scheme: 'file', fsPath: join(base, file) },
    ...rest,
  );

const register = (): void => {
  registerRunButton(
    {
      get binary() {
        return { path: 'blood', version };
      },
      rootFor: ({ fsPath }: FakeUri) => findProjectRoot(dirname(fsPath)),
      run: (_root: string, args: readonly string[]) =>
        Promise.resolve(asked.push(args)).then(() => ({
          _tag: 'Exited',
          code: 0,
          stdout: JSON.stringify(
            functions.map((row) => ({ ...row, kind: 'fn' })),
          ),
          stderr: '',
        })),
    } as unknown as BloodSession,
    {
      databaseFor: (root) => join(root, 'own'),
      readEntry: (folder) =>
        Promise.resolve(basename(folder) === 'one' ? 'one.main' : undefined),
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
    'ws/apps/one/one_tests.blood': 'namespace one.tests;\nfn main() {}\n',
    'ws/apps/one/tool.blood':
      'namespace one.tool;\nfn main() needs { std.sys.Stdio } {}\n',
    'ws/apps/one/plain.blood': 'namespace one.plain;\nfn main() {}\n',
    'ws/apps/one/script.blood': 'fn main() needs { std.sys.Stdio } {}\n',
    'ws/apps/two/scripts/hello.blood':
      '#!/usr/bin/env -S blood run\nfn main() {}\n',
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
  functions = [];
  workspaceFolder = join(base, 'ws');
  version = '0.0.21';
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
  expect(names('namespace a.r#loop\nfn main() {}\n')).toEqual(['a.loop.main']);
  expect(scriptName('namespace r#test.b\nfn main() {}\n')).toBe('test.b.main');
});

test('a main of a type or with another result is no program', () => {
  expect(
    names(`namespace a;
pub struct Tool { x: u64 }
pub fn Tool.main() {}
namespace b;
fn main() -> str { "x" }
namespace c;
fn main() -> std.Result<(), str> { .Ok(()) }
namespace d;
fn main() -> () {}
namespace e;
fn e.main() needs { std.sys.Fs } fails { std.sys.IoError } {}
namespace f;
fn main() -> u64 { 0 }
`),
  ).toEqual(['d.main', 'e.main']);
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

test('a main that blood refuses gives way to the entry of the package', async () => {
  await run('ws/apps/one/one_tests.blood');
  // The entry of this package is another program, and this one has `needs`.
  await run('ws/apps/one/tool.blood');
  await run('ws/apps/one/plain.blood');

  expect(started.map(({ definition }) => definition['args'])).toEqual([
    undefined,
    undefined,
    ['one.plain.main'],
  ]);
});

test('since Blood 0.0.22 every main can use services', async () => {
  const file = 'ws/apps/one/tool.blood';
  version = '0.0.22';
  await run(file);
  // The version that the project asks for is the one that runs.
  const manifest = join(base, 'ws/workspace.blood');
  const text = await readFile(manifest, 'utf8');
  await writeFile(manifest, text.replace(' }', ', toolchain: "0.0.21" }'));
  await run(file);
  await writeFile(manifest, text);

  expect(started.map(({ definition }) => definition['args'])).toEqual([
    ['one.tool.main'],
    undefined,
  ]);
});

test('a main without a namespace runs as a file if its name is not enough', async () => {
  const hello = 'ws/apps/two/scripts/hello.blood';
  const own = { name: 'main', file: 'apps/two/scripts/hello.blood' };
  functions = [own, { name: 'two.t.main', file: 'apps/two/t_tests.blood' }];
  await run(hello);
  functions = [own, { name: 'two.deep.main', file: 'apps/two/deep.blood' }];
  await run(hello, 'main');
  await run('ws/apps/one/script.blood');

  expect(started.map(({ definition }) => definition)).toMatchObject([
    { args: ['main'], root: 'apps/two' },
    { args: ['scripts/hello.blood'], root: 'apps/two' },
    { args: ['script.blood'], root: 'apps/one' },
  ]);
});

test('a second click does not start a program twice', async () => {
  const hello = 'ws/apps/two/scripts/hello.blood';
  functions = [{ name: 'main', file: 'apps/two/scripts/hello.blood' }];
  asked.length = 0;
  await Promise.all([run(hello), run(hello)]);

  expect(started).toHaveLength(1);
  // In the store of the project it would wait for a running test.
  expect(asked.map((args) => args.slice(-2))).toEqual([
    ['--db', join(base, 'ws/own')],
  ]);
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

test('Run again ends the same program first, and no other one', async () => {
  executions.length = 0;
  await run('loose/hello.blood');
  await run('ws/apps/one/plain.blood');
  const [hello, plain] = [...executions];
  await run('loose/hello.blood');

  expect(executions).toHaveLength(2);
  expect(executions).toContain(plain as (typeof executions)[number]);
  expect(executions).not.toContain(hello as (typeof executions)[number]);
});
