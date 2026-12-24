import { expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import {
  binaryCandidates,
  findBinary,
  installedFiles,
  installGuide,
  MINIMUM_VERSION,
  parseVersion,
  platformSupport,
  refusePath,
  type SearchPlaces,
} from '../src/binary';

const inFolder = async (
  check: (folder: string) => Promise<void>,
): Promise<void> => {
  const folder = await mkdtemp(join(tmpdir(), 'blood-binary-'));
  const path = process.env['PATH'];
  try {
    await check(folder);
  } finally {
    process.env['PATH'] = path;
    await rm(folder, { force: true, recursive: true });
  }
};

/** A program with the name of the compiler that runs a line of shell. */
const install = async (folder: string, line: string): Promise<string> => {
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'blood');
  await writeFile(`${path}.new`, `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  await rename(`${path}.new`, path);
  return path;
};
const prints = (version: string): string =>
  `echo "blood ${version} (#9858feae, store vintage #c0ae8ad1)"`;

const UNIX: SearchPlaces = {
  platform: 'linux',
  path: '/usr/bin:.:bin',
  home: '/home/me',
  localAppData: '',
};
const WINDOWS: SearchPlaces = {
  platform: 'win32',
  path: String.raw`C:\Tools;.;bin;"D:\My Tools"`,
  home: String.raw`C:\Users\me`,
  localAppData: String.raw`C:\Users\me\AppData\Local`,
};

test('a configured path is the only candidate', () => {
  expect(binaryCandidates('/opt/blood', UNIX)).toEqual(['/opt/blood']);
});

test('PATH comes before the installer folder and relative entries are skipped', () => {
  expect(binaryCandidates('', UNIX)).toEqual([
    '/usr/bin/blood',
    '/home/me/.blood/bin/blood',
  ]);
});

test('on Windows, blood.exe is searched where its installer puts it', () => {
  expect(binaryCandidates('', WINDOWS)).toEqual([
    String.raw`C:\Tools\blood.exe`,
    String.raw`D:\My Tools\blood.exe`,
    String.raw`C:\Users\me\AppData\Local\Programs\Blood\bin\blood.exe`,
  ]);
  expect(binaryCandidates('', { ...WINDOWS, localAppData: '' })).toHaveLength(
    2,
  );
});

test('a configured path must be absolute, and on Windows a program', () => {
  expect(refusePath('/opt/blood', 'linux')).toBeUndefined();
  expect(refusePath('bin/blood', 'linux')).toContain('absolute');
  expect(refusePath(String.raw`C:\b\Blood.EXE`, 'win32')).toBeUndefined();
  expect(refusePath(String.raw`b\blood.exe`, 'win32')).toContain('absolute');
  expect(refusePath(String.raw`C:\b\blood.cmd`, 'win32')).toContain(
    'blood.exe',
  );
});

test('a configured path without a program is reported with the path', () =>
  inFolder(async (folder) => {
    await mkdir(join(folder, 'blood'));
    for (const path of [join(folder, 'missing'), join(folder, 'blood')]) {
      expect(await findBinary(path)).toMatchObject({ _tag: 'Unusable', path });
    }
  }));

test.skipIf(process.platform === 'win32')(
  'a compiler that does not work does not hide a later one',
  () =>
    inFolder(async (folder) => {
      const folders = ['shims', 'old', 'new'].map((name) => join(folder, name));
      const [shims = '', old = '', current = ''] = folders;
      const shim = await install(shims, 'echo "no version set" >&2; exit 126');
      const outdated = await install(old, prints('0.0.19'));
      const path = await install(current, prints(MINIMUM_VERSION));
      process.env['PATH'] = folders.join(delimiter);

      expect(await findBinary('')).toMatchObject({
        _tag: 'Found',
        binary: { path, version: MINIMUM_VERSION },
        rejected: [{ path: shim }, { path: outdated }],
      });
    }),
);

test.skipIf(process.platform === 'win32')(
  'a compiler is supported from the minimum version on',
  () =>
    inFolder(async (folder) => {
      for (const [version, tag] of [
        ['0.0.9', 'Outdated'],
        ['0.0.19', 'Outdated'],
        ['0.0.20', 'Found'],
        ['0.0.100', 'Found'],
        ['0.1.0-dev', 'Found'],
      ] as const) {
        const path = await install(folder, prints(version));
        expect([version, (await findBinary(path))._tag]).toEqual([
          version,
          tag,
        ]);
      }
    }),
);

test.skipIf(process.platform === 'win32')(
  'an update behind the same link changes what is installed',
  () =>
    inFolder(async (folder) => {
      const link = join(folder, 'blood');
      const states = [await installedFiles(link)];
      for (const version of ['0.0.20', '0.0.21']) {
        const target = await install(join(folder, version), prints(version));
        await rm(link, { force: true });
        await symlink(target, link);
        states.push(await installedFiles(link));
      }

      expect(new Set(states).size).toBe(3);
      expect(await installedFiles(link)).toBe(states.at(-1) ?? '');
    }),
);

test('reads the version that blood prints', () => {
  expect(
    parseVersion('blood 0.0.20 (#9858feae, store vintage #c0ae8ad1)\n'),
  ).toBe('0.0.20');
  expect(parseVersion('command not found')).toBeUndefined();
});

test('knows the platforms with release archives', () => {
  expect(platformSupport('darwin', 'arm64')).toBe('Supported');
  expect(platformSupport('darwin', 'x64')).toBe('None');
  expect(platformSupport('linux', 'x64')).toBe('Supported');
  expect(platformSupport('win32', 'x64')).toBe('Experimental');
  expect(platformSupport('win32', 'arm64')).toBe('None');
  expect(installGuide('win32')).toContain('windows');
  expect(installGuide('linux')).toContain('#get-started');
});
