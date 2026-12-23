import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  binaryCandidates,
  findBinary,
  isSupportedPlatform,
  parseVersion,
} from '../src/binary';

test('a configured path is the only candidate', () => {
  expect(binaryCandidates('/opt/blood', '/usr/bin', '/home/me')).toEqual([
    '/opt/blood',
  ]);
});

test('PATH comes before the installer folder and relative entries are skipped', () => {
  expect(binaryCandidates('', '/usr/bin:.:bin', '/home/me')).toEqual([
    '/usr/bin/blood',
    '/home/me/.blood/bin/blood',
  ]);
});

test('a configured path without a program is reported with the path', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'blood-binary-'));
  await mkdir(join(folder, 'blood'));
  try {
    for (const path of [join(folder, 'missing'), join(folder, 'blood')]) {
      expect(await findBinary(path)).toMatchObject({ _tag: 'Unusable', path });
    }
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
});

test('reads the version that blood prints', () => {
  expect(
    parseVersion('blood 0.0.19 (#54f5e63e, store vintage #c0ae8ad1)\n'),
  ).toBe('0.0.19');
  expect(parseVersion('command not found')).toBeUndefined();
});

test('knows the platforms with release archives', () => {
  expect(isSupportedPlatform('darwin', 'arm64')).toBe(true);
  expect(isSupportedPlatform('darwin', 'x64')).toBe(false);
  expect(isSupportedPlatform('linux', 'x64')).toBe(true);
  expect(isSupportedPlatform('win32', 'x64')).toBe(false);
});
