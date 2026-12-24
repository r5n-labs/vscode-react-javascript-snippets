import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { projectPath } from '../src/mirror';
import {
  createSourceFolders,
  isOwnSource,
  isReadByBlood,
  isSearchedByMatchers,
  listBloodFiles,
} from '../src/sources';

let base = '';
const at = (path: string): string => join('/work/app', path);

const list = async (
  filter: Parameters<typeof listBloodFiles>[1],
): Promise<string[]> =>
  (await listBloodFiles(base, filter))
    .map((file) => projectPath(base, file))
    .toSorted();

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'blood-sources-')));
  for (const path of [
    'main.blood',
    'notes.txt',
    '.git/a.blood',
    'target/b.blood',
    'node_modules/c.blood',
    'api/lib.blood',
    'api/.draft.blood',
    'api/target/d.blood',
    'api/node_modules/e.blood',
  ]) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), '');
  }
  // Bun and pnpm link packages to each other, here in a circle.
  await symlink(base, join(base, 'api', 'linked'));
  await symlink(join(base, 'main.blood'), join(base, 'link.blood'));
});

afterAll(() => rm(base, { force: true, recursive: true }));

test('blood reads everything that is not hidden or linked', async () => {
  expect(await list(isReadByBlood)).toEqual([
    'api/lib.blood',
    'api/node_modules/e.blood',
    'api/target/d.blood',
    'main.blood',
    'node_modules/c.blood',
    'target/b.blood',
  ]);
});

test('matchers search hidden files and a target below the top', async () => {
  expect(await list(isSearchedByMatchers)).toEqual([
    'api/.draft.blood',
    'api/lib.blood',
    'api/target/d.blood',
    'main.blood',
  ]);
});

test('a moved folder counts only with the sources of the user', async () => {
  expect(await list(isOwnSource)).toEqual(['api/lib.blood', 'main.blood']);
});

test('a file or a missing folder has no sources', async () => {
  expect(await listBloodFiles(join(base, 'notes.txt'), isOwnSource)).toEqual(
    [],
  );
  expect(await listBloodFiles(join(base, 'gone'), isOwnSource)).toEqual([]);
});

test('tells a deleted folder with sources from a deleted file', () => {
  const folders = createSourceFolders();
  folders.add([at('main.blood'), at('geo.v2/shape/area.blood')]);

  expect(folders.remove(at('notes.txt'))).toBe(false);
  expect(folders.remove(at('geo.v2'))).toBe(true);
  // Its folders went with it, but the project is still there.
  expect(folders.remove(at('geo.v2/shape'))).toBe(false);
  folders.add([at('geo.v2/area.blood')]);
  expect(folders.remove(at('geo.v2'))).toBe(true);
  expect(folders.remove(at(''))).toBe(true);
});
