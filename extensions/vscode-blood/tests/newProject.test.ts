import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { LogOutputChannel, Memento } from 'vscode';

type FakeUri = { readonly fsPath: string; readonly scheme: string };

const fileUri = (fsPath: string): FakeUri => ({ fsPath, scheme: 'file' });

/** What the user does in each dialog, and what the extension did. */
const user = {
  kind: 'Package',
  place: '',
  parent: '',
  inputs: [] as string[],
  button: undefined as string | undefined,
};
let done: string[] = [];
let shown = '';
let openFolders: string[] = [];
let command: () => Promise<void> = () => Promise.resolve();

const ask = (kind: string) => (message: string) => {
  done.push(`${kind}: ${message}`);
  return Promise.resolve(user.button);
};

await mock.module('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  Disposable: { from: () => undefined },
  Uri: {
    file: fileUri,
    from: ({ scheme, path }: { scheme: string; path: string }) => ({
      toString: () => `${scheme}:${path}`,
    }),
  },
  commands: {
    registerCommand: (_id: string, run: typeof command) => {
      command = run;
    },
    executeCommand: (id: string, uri: FakeUri) => {
      done.push(`${id} ${basename(uri.fsPath)}`);
      return Promise.resolve();
    },
  },
  window: {
    showQuickPick: (items: readonly { readonly label: string }[]) =>
      Promise.resolve(
        items.find(({ label }) => label === user.kind || label === user.place),
      ),
    showOpenDialog: () => Promise.resolve([fileUri(user.parent)]),
    showInputBox: ({ prompt, value }: { prompt: string; value?: string }) => {
      if (value !== undefined) done.push(`name? ${value}: ${prompt}`);
      return Promise.resolve(user.inputs.shift());
    },
    showWarningMessage: ask('warning'),
    showErrorMessage: ask('error'),
    showInformationMessage: ask('info'),
    showTextDocument: ({ fsPath }: FakeUri) => {
      shown = fsPath;
      done.push(`show ${basename(fsPath)}`);
      return Promise.resolve();
    },
    withProgress: (_options: object, run: () => Promise<unknown>) => run(),
  },
  workspace: {
    isTrusted: true,
    get workspaceFolders() {
      return openFolders.map((folder) => ({ uri: fileUri(folder) }));
    },
    getWorkspaceFolder: ({ fsPath }: FakeUri) =>
      openFolders.find((folder) => `${fsPath}/`.startsWith(`${folder}/`)),
  },
}));

const { findMissingMember, parseNewProject, registerNewProject } =
  await import('../src/newProject');
const { codeOf, linkCodes, loadErrorReference, parseErrorReference } =
  await import('../src/errorReference');

const base = await realpath(await mkdtemp(join(tmpdir(), 'blood-new-')));
const calls = join(base, 'calls');
const compiler = join(base, 'blood');
let memory = new Map<string, unknown>();

afterAll(() => rm(base, { recursive: true, force: true }));

/** Like blood, it refuses names with spaces unless `--name` gives another. */
const FAKE_COMPILER = `#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in
  *--name=*\\ *|*My\\ App) echo '{"ok":false,"error":"bad_package_name","message":"invalid name (pass --name PKG to choose a valid identifier)"}'; exit 2;;
  *--name=con|*my.con|*/con) echo "{\\"ok\\":false,\\"error\\":\\"reserved_name\\",\\"message\\":\\"'con' is reserved; pick another name or pass --name PKG\\"}"; exit 2;;
esac
if [ -L "$3" ]; then echo '{"ok":false,"error":"not_a_dir","message":"not a directory"}'; exit 2; fi
mkdir -p "$3"
echo 'Package {}' > "$3/package.blood"
echo "{\\"ok\\":true,\\"files\\":[\\"$3/package.blood\\",\\"$3/main.blood\\"]}"
`;

beforeEach(async () => {
  user.parent = await mkdtemp(join(base, 'parent-'));
  user.kind = 'Package';
  user.place = '';
  user.inputs = [];
  user.button = undefined;
  done = [];
  openFolders = [];
  memory = new Map();
  await writeFile(compiler, FAKE_COMPILER);
  await chmod(compiler, 0o755);
  await writeFile(calls, '');
});

/** The fake compiler is a script, which Windows does not start. */
const testWithShell = test.skipIf(process.platform === 'win32');

const register = (): void => {
  registerNewProject({
    findCompiler: () =>
      Promise.resolve({
        _tag: 'Found',
        rejected: [],
        binary: { path: compiler, version: '0.0.20' },
      }),
    memory: {
      get: (key: string) => memory.get(key),
      update: (key: string, value: unknown) =>
        Promise.resolve(void memory.set(key, value)),
    } as unknown as Memento,
    output: { info: () => {}, error: () => {} } as unknown as LogOutputChannel,
  });
};

const runCommand = async (): Promise<string[]> => {
  register();
  await command();
  return (await readFile(calls, 'utf8')).split('\n').filter(Boolean);
};

testWithShell(
  'opens a new project and shows its code after the restart',
  async () => {
    user.inputs = ['app'];
    const folder = join(user.parent, 'app');
    expect(await runCommand()).toEqual([`--json new ${folder}`]);
    expect(done).toEqual(['vscode.openFolder app']);

    // The extension of another window must leave the file to the new one.
    register();
    await Bun.sleep(1);
    expect(done).toHaveLength(1);
    openFolders = [folder];
    register();
    await Bun.sleep(1);
    register();
    await Bun.sleep(1);
    expect(done.slice(1)).toEqual(['show main.blood']);
  },
);

testWithShell('asks for a package name until blood accepts it', async () => {
  user.inputs = ['My App', 'still wrong', 'my_app'];
  const folder = join(user.parent, 'My App');
  expect(await runCommand()).toEqual([
    `--json new ${folder}`,
    `--json new ${folder} --name=still wrong`,
    `--json new ${folder} --name=my_app`,
  ]);
  expect(done.slice(0, 2)).toEqual([
    'name? my_app: invalid name',
    'name? still wrong: invalid name',
  ]);
});

testWithShell(
  'asks for another name if only the package name is reserved',
  async () => {
    user.inputs = ['my.con', 'con', 'my_app'];
    const folder = join(user.parent, 'my.con');
    expect(await runCommand()).toEqual([
      `--json new ${folder}`,
      `--json new ${folder} --name=con`,
      `--json new ${folder} --name=my_app`,
    ]);
    expect(done.slice(0, 2)).toEqual([
      "name? my_con: 'con' is reserved; pick another name",
      "name? con: 'con' is reserved; pick another name",
    ]);

    done = [];
    user.inputs = ['con', 'my_app'];
    await runCommand();
    expect(done).toEqual([
      "error: The project was not created: 'con' is reserved; pick another name",
    ]);
  },
);

testWithShell(
  'creates a project in an open folder that is a link',
  async () => {
    const real = join(user.parent, 'real');
    const link = join(user.parent, 'link');
    await mkdir(real);
    await symlink(real, link);
    openFolders = [link];
    user.place = 'Use "link"';
    expect(await runCommand()).toEqual([`--json new ${real}`]);
    expect(done).toEqual(['show main.blood']);
    expect(shown).toBe(join(link, 'main.blood'));
  },
);

testWithShell('does not touch a folder with files without a yes', async () => {
  await mkdir(join(user.parent, 'app'));
  await writeFile(join(user.parent, 'app', 'notes.txt'), 'mine');
  user.inputs = ['app'];
  expect(await runCommand()).toEqual([]);
  expect(done).toEqual([
    'warning: "app" is not empty. Create the project in it?',
  ]);
  user.inputs = ['app'];
  user.button = 'Create Project';
  expect(await runCommand()).toHaveLength(1);
});

test('names the workspace that does not list a new package', async () => {
  const root = user.parent;
  for (const path of ['libs/a', 'apps/b']) {
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, 'package.blood'), 'Package {}');
  }
  await writeFile(
    join(root, 'workspace.blood'),
    'Workspace { members: ["libs/*"] }',
  );
  expect(await findMissingMember(join(root, 'libs/a'))).toBeUndefined();
  expect(await findMissingMember(join(root, 'apps/b'))).toEqual({
    manifest: join(root, 'workspace.blood'),
    member: 'apps/b',
  });
});

test('leaves out advice for the terminal and unknown answers', () => {
  const message = "'con' is reserved; pick another name";
  expect(
    parseNewProject(
      JSON.stringify({
        ok: false,
        error: 'reserved_name',
        message: `${message} or pass --name PKG`,
      }),
    ),
  ).toEqual({ _tag: 'Refused', reason: 'reserved_name', message });
  expect(parseNewProject('error: broken')).toBeUndefined();
  expect(parseNewProject('{"ok":true}')).toBeUndefined();
});

const TABLE = `# Checker diagnostics

| Code | Raised when | Fix |
|---|---|---|
| \`dot_call\` | a \`.method()\` nothing provides | write \`a \\| b\` |
| \`broken\` | one | two | three |

| \`outside\` | another | table |
`;

test('reads only complete rows of the error reference', () => {
  expect([...parseErrorReference(TABLE)]).toEqual([
    [
      'dot_call',
      { raisedWhen: 'a `.method()` nothing provides', fix: 'write `a | b`' },
    ],
  ]);
  expect(parseErrorReference(TABLE.replace('Fix |', 'Since |')).size).toBe(0);
});

test('finds the reference in the archives for all systems', async () => {
  for (const [program, reference] of [
    ['unix/blood', 'unix/share/skill/references/errors.md'],
    ['win/bin/blood.exe', 'win/share/blood/skill/references/errors.md'],
  ] as const) {
    for (const [path, text] of [
      [program, ''],
      [reference, TABLE],
    ] as const) {
      await mkdir(dirname(join(base, path)), { recursive: true });
      await writeFile(join(base, path), text);
    }
    const found = await loadErrorReference({ path: join(base, program) });
    expect([...found.keys()]).toEqual(['dot_call']);
  }
  const missing = await loadErrorReference({ path: join(base, 'none/blood') });
  expect(missing.size).toBe(0);
});

test('links explained codes and still tells the code', () => {
  // The hover does not open a link to a command.
  type Diagnostics = Parameters<typeof linkCodes>[1];
  const [known, unknown] = linkCodes(parseErrorReference(TABLE), [
    { code: 'dot_call' },
    { code: 'new_code' },
  ] as Diagnostics);
  expect(String(Object(known?.code).target)).toBe(
    'blood-docs:/errors/dot_call.md',
  );
  expect(known && codeOf(known)).toBe('dot_call');
  expect(unknown?.code).toBe('new_code');
  expect(codeOf({})).toBe('');
});
