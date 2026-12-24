import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';

import {
  createMirror,
  projectPath,
  removeOldCopies,
  withoutFolder,
} from '../src/mirror';

let base = '';
let root = '';
let folder = '';

const put = async (file: string, text: string): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
};

const list = async (top: string): Promise<string[]> => {
  const entries = await readdir(top, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => projectPath(top, join(entry.parentPath, entry.name)))
    .toSorted();
};

const copyOf = (path: string): Promise<string> =>
  readFile(join(folder, path), 'utf8');

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'blood-mirror-'));
  root = join(base, 'project');
  folder = join(base, 'storage', 'copy');
  await put(join(root, 'package.blood'), 'Package { name: "demo" }');
  await put(join(root, 'src/main.blood'), 'main');
});

afterEach(() => rm(base, { force: true, recursive: true }));

const READ_BY_BLOOD = [
  '.blood/pkgs/3c64/.gitignore',
  '.blood/pkgs/3c64/README.md',
  '.blood/pkgs/3c64/greet.blood',
  'node_modules/lib/lib.blood',
  'package.blood',
  'package.lock',
  'src/main.blood',
  'src/target/x86.blood',
];

test('the copy has only what blood reads', async () => {
  for (const path of [
    ...READ_BY_BLOOD,
    '.blood/k2/journal',
    '.local-settings',
    '.venv/lib/draft.blood',
    'data/rows.json',
    'deploy/credentials.json',
    'src/.draft.blood',
    'src/package.lock',
  ]) {
    await put(join(root, path), path);
  }
  const files = await createMirror(root, folder).update(new Map());
  expect(await list(folder)).toEqual(READ_BY_BLOOD);
  expect([...(files?.keys() ?? [])].toSorted()).toEqual(READ_BY_BLOOD);
});

test('an open document that blood does not read stays out of the copy', async () => {
  const texts = new Map([
    ['.venv/lib/draft.blood', 'draft'],
    ['notes.txt', 'notes'],
    ['src/new.blood', 'new'],
  ]);
  await createMirror(root, folder).update(texts);
  expect(await list(folder)).toEqual([
    'package.blood',
    'src/main.blood',
    'src/new.blood',
  ]);
});

test('texts replace files until the next call', async () => {
  const mirror = createMirror(root, folder);
  await mirror.update(new Map([['src/main.blood', 'unsaved']]));
  expect(await copyOf('src/main.blood')).toBe('unsaved');

  await mirror.write(new Map([['src/new.blood', 'new']]));
  expect(await copyOf('src/main.blood')).toBe('main');
  expect(await copyOf('src/new.blood')).toBe('new');

  await mirror.write(new Map());
  expect(await list(folder)).toEqual(['package.blood', 'src/main.blood']);
});

test('the copy follows changes on disk', async () => {
  const mirror = createMirror(root, folder);
  await mirror.update(new Map());
  await put(join(root, 'src/main.blood'), 'longer text');
  await put(join(root, 'src/other.blood'), 'other');
  await rm(join(root, 'package.blood'));
  await mirror.update(new Map());
  expect(await list(folder)).toEqual(['src/main.blood', 'src/other.blood']);
  expect(await copyOf('src/main.blood')).toBe('longer text');
});

test('each update gives its own list, so that two can be compared', async () => {
  const mirror = createMirror(root, folder);
  const before = await mirror.update(new Map([['src/main.blood', 'unsaved']]));
  const same = await mirror.update(new Map([['src/main.blood', 'unsaved']]));
  const after = await mirror.update(new Map());
  expect(before?.get('src/main.blood')).toBe('unsaved');
  expect(same).toEqual(before);
  expect(same?.get('package.blood')).toBe(before?.get('package.blood'));
  expect(after?.get('src/main.blood')).toMatchObject({ size: 4 });
});

test('a read-only file can be replaced', async () => {
  await chmod(join(root, 'src/main.blood'), 0o444);
  const mirror = createMirror(root, folder);
  await mirror.update(new Map());
  await mirror.write(new Map([['src/main.blood', 'question']]));
  expect(await copyOf('src/main.blood')).toBe('question');
});

test('a project that was too big counts again when it is smaller', async () => {
  await put(join(root, 'data/rows.json'), 'x'.repeat(200));
  await put(join(root, 'src/big.blood'), 'x'.repeat(200));
  const inBytes = createMirror(root, folder, { files: 10, bytes: 100 });
  const inFiles = createMirror(root, folder, { files: 3, bytes: 1000 });
  expect(await inBytes.update(new Map())).toBeUndefined();
  expect(await inFiles.update(new Map())).toBeUndefined();

  await rm(join(root, 'src/big.blood'));
  // Files that blood does not read never count.
  expect(await inBytes.update(new Map())).toBeDefined();
  expect(await inFiles.update(new Map())).toBeDefined();
});

test('a copy that another window removed is made again', async () => {
  const mirror = createMirror(root, folder);
  await mirror.update(new Map());
  await createMirror(root, folder).remove();
  await mirror.update(new Map());
  expect(await list(folder)).toEqual(['package.blood', 'src/main.blood']);
});

test('only copies of an older version are removed', async () => {
  const storage = join(base, 'types');
  const hash = '0123456789abcdef';
  const kept = [`${hash}/copy/a`, `${hash}/store/a`, 'other/project/a'];
  for (const path of [`${hash}/project/.local-settings`, ...kept]) {
    await put(join(storage, path), 'x');
  }
  await removeOldCopies(storage);
  await removeOldCopies(join(base, 'missing'));
  expect(await list(storage)).toEqual(kept);
  expect((await stat(root)).isDirectory()).toBe(true);
});

test('files have the names that blood gives them, on Windows too', () => {
  const file = String.raw`c:\Work\app\src\main.blood`;
  expect(projectPath(String.raw`C:\work\app`, file, win32)).toBe(
    'src/main.blood',
  );
  // Elsewhere a file can have a backslash in its name.
  expect(projectPath('/work/app', '/work/app/a\\b.blood', posix)).toBe(
    'a\\b.blood',
  );
});

test('the folder of the copy does not appear in answers', () => {
  expect(withoutFolder('at /s/copy/a.blood:1:2', '/s/copy', '/')).toBe(
    'at a.blood:1:2',
  );
  const copy = String.raw`c:\Users\a.b (c)\copy`;
  for (const written of [
    String.raw`C:\Users\a.b (c)\copy\a.blood`,
    'C:/Users/a.b (c)/copy/a.blood',
    JSON.stringify(String.raw`${copy}\a.blood`).slice(1, -1),
  ]) {
    expect(withoutFolder(`in ${written}:1:2`, copy, '\\')).toBe(
      'in a.blood:1:2',
    );
  }
  expect(withoutFolder('c:/Users/axb (c)/copy/a', copy, '\\')).toContain('axb');
});
