import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  findProjectRoot,
  findToolchainPin,
  isWorkspaceMember,
  parseEntry,
  parsePackageName,
  parseWorkspaceMembers,
} from '../src/roots';

let base = '';

const write = async (path: string, content: string): Promise<void> => {
  await mkdir(dirname(join(base, path)), { recursive: true });
  await writeFile(join(base, path), content);
};

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'blood-roots-')));
  await Promise.all([
    write(
      'ws/workspace.blood',
      'Workspace {\n  members: ["app", "libs/*"]\n}\n',
    ),
    write('ws/app/package.blood', ''),
    write('ws/app/src/main.blood', ''),
    write('ws/libs/one/package.blood', ''),
    write('ws/other/package.blood', ''),
    write('ws/notes/readme.blood', ''),
    write('loose/script.blood', ''),
    write('broken/workspace.blood', 'Workspace {\n  members: ["app"'),
    write('broken/app/package.blood', ''),
  ]);
});

afterAll(() => rm(base, { force: true, recursive: true }));

test('a member package resolves to its workspace', async () => {
  expect(await findProjectRoot(join(base, 'ws/app/src'))).toBe(
    join(base, 'ws'),
  );
  expect(await findProjectRoot(join(base, 'ws/libs/one'))).toBe(
    join(base, 'ws'),
  );
});

test('a package the workspace does not list stays its own root', async () => {
  expect(await findProjectRoot(join(base, 'ws/other'))).toBe(
    join(base, 'ws/other'),
  );
});

test('a folder without a package resolves to the workspace above it', async () => {
  expect(await findProjectRoot(join(base, 'ws/notes'))).toBe(join(base, 'ws'));
});

test('a workspace that is broken keeps its packages', async () => {
  expect(await findProjectRoot(join(base, 'broken/app'))).toBe(
    join(base, 'broken'),
  );
});

test('a loose script has no root', async () => {
  expect(await findProjectRoot(join(base, 'loose'))).toBeUndefined();
});

test('member patterns follow the compiler', () => {
  expect(isWorkspaceMember(['libs/*'], 'libs/a')).toBe(true);
  expect(isWorkspaceMember(['libs/*'], 'libs/a/b')).toBe(false);
  expect(isWorkspaceMember(['libs/**'], 'libs/a/b')).toBe(true);
  expect(isWorkspaceMember(['libs/*'], 'libs')).toBe(false);
  expect(isWorkspaceMember(['**'], 'anything/here')).toBe(true);
  expect(isWorkspaceMember(['./app', 'tools/'], 'app')).toBe(true);
  expect(isWorkspaceMember(['./app', 'tools/'], 'tools')).toBe(true);
  expect(isWorkspaceMember(['./libs/*'], 'libs/a')).toBe(true);
  expect(isWorkspaceMember(['./*'], 'app')).toBe(true);
  expect(isWorkspaceMember(['*'], 'app')).toBe(false);
  expect(isWorkspaceMember(['libs//a'], 'libs/a')).toBe(false);
  expect(isWorkspaceMember(['**'], 'libs/.hidden')).toBe(false);
});

test('commented members are ignored', () => {
  expect(
    parseWorkspaceMembers(
      'Workspace {\n  members: [\n    "a",\n    // "b",\n  ]\n}',
    ),
  ).toEqual(['a']);
  expect(
    parseWorkspaceMembers(
      'members: [\n  "a", // helpers [internal], was "x"\n  "b",\n]',
    ),
  ).toEqual(['a', 'b']);
  expect(parseWorkspaceMembers('Workspace {}')).toBeUndefined();
});

test('finds the pinned compiler version and its place', () => {
  const manifest =
    'Package {\n  name: "a" // toolchain: "0.0.18"\n  toolchain: "0.0.20"\n}';
  const pin = findToolchainPin(manifest);
  expect(pin?.version).toBe('0.0.20');
  expect(manifest.slice(pin?.start, pin?.end)).toBe('"0.0.20"');
  expect(
    findToolchainPin(
      'Package {\n  homepage: "https://x.y" // toolchain: "0.0.20"\n}',
    ),
  ).toBeUndefined();
});

test('reads the entry of a manifest, but not one in a comment', () => {
  expect(
    parseEntry(`Package {
      // entry: "app.old"
      name: "app" // entry: "app.older"
      home: "https://example.org"
      entry: "app.main"
    }`),
  ).toBe('app.main');
  expect(parseEntry('Package { name: "lib" }')).toBeUndefined();
  expect(
    parsePackageName(`Package {
  // name: "old"
  deps: [Dep { name: "csv", source: .Blood }]
  name: "app"
}`),
  ).toBe('app');
});
