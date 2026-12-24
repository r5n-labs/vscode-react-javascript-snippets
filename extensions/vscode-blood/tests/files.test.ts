import { expect, test } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { folderToRunIn, moveFolder } from '../src/files';

const failWith = (code: string): Error =>
  Object.assign(new Error(code), { code });

test('a folder that another program has open moves a little later', async () => {
  const errors = [failWith('EPERM'), failWith('EBUSY')];
  const moved: string[] = [];
  await moveFolder('a', 'b', 3, async (from, to) => {
    const error = errors.shift();
    if (error) throw error;
    moved.push(`${from} ${to}`);
  });

  expect(moved).toEqual(['a b']);
});

test('a folder that cannot move is reported', async () => {
  for (const [code, attempts, expected] of [
    ['EPERM', 2, 2],
    ['ENOENT', 5, 1],
  ] as const) {
    let calls = 0;
    const moving = moveFolder('a', 'b', attempts, () => {
      calls += 1;
      return Promise.reject(failWith(code));
    });
    await expect(moving).rejects.toThrow(code);
    expect(calls).toBe(expected);
  }
});

test('only on Windows does a lasting program stay out of the project', async () => {
  const base = await mkdtemp(join(tmpdir(), 'blood-files-'));
  const neutral = join(base, 'storage', 'lsp');
  try {
    expect(await folderToRunIn('/app', neutral, false, false)).toBe('/app');
    expect(await folderToRunIn('/app', neutral, true, true)).toBe('/app');
    expect(await folderToRunIn('/app', neutral, false, true)).toBe(neutral);
    expect((await stat(neutral)).isDirectory()).toBe(true);

    // Without a storage the server still starts.
    await writeFile(join(base, 'file'), '');
    const impossible = join(base, 'file', 'lsp');
    expect(await folderToRunIn('/app', impossible, false, true)).toBe('/app');
  } finally {
    await rm(base, { recursive: true });
  }
});
