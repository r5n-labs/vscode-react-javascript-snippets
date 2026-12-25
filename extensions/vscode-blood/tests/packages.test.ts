import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  findPackageFolders,
  isInFetchedPackage,
  packageCache,
} from '../src/packages';
import { runProcess } from '../src/process';
import { createProjectReader } from '../src/projectSymbols';

const ONE = 'a'.repeat(64);
const TWO = 'b'.repeat(64);

let base = '';

const write = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(base, path)), { recursive: true });
  await writeFile(join(base, path), text);
};

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'blood-fetched-')));
});
afterAll(() => rm(base, { force: true, recursive: true }));

// The order is that of `CacheEnv.select` and `resolve_package_cache` in 0.0.23.
test.each([
  ['linux', {}, '/home/me/.cache/blood/v1/pkgs'],
  ['linux', { XDG_CACHE_HOME: '/big' }, '/big/blood/v1/pkgs'],
  ['linux', { XDG_CACHE_HOME: 'big' }, '/home/me/.cache/blood/v1/pkgs'],
  [
    'darwin',
    { BLOOD_CACHE_DIR: '/fast', XDG_CACHE_HOME: '/big' },
    '/fast/v1/pkgs',
  ],
  ['darwin', { BLOOD_PKG_CACHE: '/pkgs', BLOOD_CACHE_DIR: '/fast' }, '/pkgs'],
  // blood refuses a relative folder, so there are no packages to find.
  ['darwin', { BLOOD_PKG_CACHE: 'pkgs' }, undefined],
  ['darwin', { BLOOD_CACHE_DIR: 'fast' }, undefined],
] as const)(
  'finds the package cache on %s with %p',
  (platform, env, folder) => {
    expect(packageCache(env, platform, '/home/me')).toBe(folder);
  },
);

test('finds the package cache on Windows', () => {
  const home = String.raw`C:\Users\me`;
  const local = String.raw`C:\Users\me\AppData\Local`;
  expect(packageCache({ LOCALAPPDATA: local }, 'win32', home)).toBe(
    String.raw`C:\Users\me\AppData\Local\blood\cache\v1\pkgs`,
  );
  expect(packageCache({ XDG_CACHE_HOME: '/big' }, 'win32', home)).toBe(
    String.raw`C:\Users\me\.cache\blood\v1\pkgs`,
  );
});

test('knows the files of fetched packages in both places', () => {
  expect(
    isInFetchedPackage(`/home/me/.cache/blood/v1/pkgs/${ONE}/a.blood`),
  ).toBe(true);
  expect(
    isInFetchedPackage(`C:\\blood\\cache\\v1\\pkgs\\${ONE}\\a.blood`),
  ).toBe(true);
  expect(isInFetchedPackage('/work/pkgs/csv/a.blood')).toBe(false);
  expect(isInFetchedPackage(`/work/${ONE}0/a.blood`)).toBe(false);
});

test('only the locked packages count, inside the project or in the cache', async () => {
  const root = join(base, 'app');
  const cache = join(base, 'cache');
  await write(
    'app/package.lock',
    `Lock {\n  deps: [\n    LockedDep {\n      name: "one"\n      hash: "blake3:${ONE}"\n    }\n    LockedDep { name: "two", hash: "blake3:${TWO}" }\n  ]\n}\n`,
  );
  await write(`app/.blood/pkgs/${ONE}/one.blood`, 'namespace one\n');
  // Left behind by an older lock.
  await write(`app/.blood/pkgs/${'c'.repeat(64)}/old.blood`, 'namespace old\n');
  await write(`cache/${TWO}/two.blood`, 'namespace two\n');

  expect(await findPackageFolders(root, cache)).toEqual([
    { name: `.blood/pkgs/${ONE}`, path: join(root, '.blood', 'pkgs', ONE) },
    { name: `.blood/pkgs/${TWO}`, path: join(cache, TWO) },
  ]);
  expect(await findPackageFolders(join(base, 'none'), cache)).toEqual([]);
});

const blood = Bun.which('blood');
const git = Bun.which('git');

const run = async (
  program: string,
  args: readonly string[],
  cwd: string,
): Promise<string> => {
  const result = await runProcess(program, args, { cwd, timeoutMs: 60_000 });
  if (result._tag !== 'Exited' || result.code !== 0) {
    throw new Error(`${args.join(' ')}: ${JSON.stringify(result)}`);
  }
  return result.stdout.trim();
};

describe.skipIf(!blood || !git)('the compiler', () => {
  const known = process.env['BLOOD_CACHE_DIR'];
  beforeAll(() => {
    process.env['BLOOD_CACHE_DIR'] = join(base, 'compiler-cache');
  });
  afterAll(() => {
    if (known === undefined) delete process.env['BLOOD_CACHE_DIR'];
    else process.env['BLOOD_CACHE_DIR'] = known;
  });

  test('puts a fetched package where its names are read from', async () => {
    const library = join(base, 'tools');
    await write('tools/package.blood', 'Package { name: "tools" }\n');
    await write(
      'tools/tools.blood',
      'namespace tools\n\npub fn aid() -> u64 { 1 }\n',
    );
    const author = ['-c', 'user.name=a', '-c', 'user.email=a@example.com'];
    await run(git ?? '', ['init', '-q'], library);
    await run(git ?? '', ['add', '.'], library);
    await run(
      git ?? '',
      [...author, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'tools'],
      library,
    );
    const commit = await run(git ?? '', ['rev-parse', 'HEAD'], library);

    const root = join(base, 'user');
    const url = Bun.pathToFileURL(library).href;
    await write(
      'user/package.blood',
      `Package {\n    name: "user"\n    deps: [Dep { name: "tools", source: .Git { url: "${url}", rev: "${commit}" } }]\n}\n`,
    );
    await write('user/main.blood', 'namespace user\n\npub fn main() {}\n');
    await run(blood ?? '', ['pkg', 'lock'], root);

    const project = await createProjectReader(root, () => undefined)();
    const aid = project?.tableFor('main.blood').get('tools.aid');
    // The path that blood prints, whichever place the file really has.
    expect(aid?.file).toMatch(/^\.blood\/pkgs\/[\da-f]{64}\/tools\.blood$/);
    const path = project?.pathOf(aid?.file ?? '') ?? '';
    expect(await Bun.file(path).text()).toContain('pub fn aid()');
    expect(project?.packageOf(aid?.file ?? '')).toBe(dirname(aid?.file ?? ''));
    expect(project?.pathOf('main.blood')).toBe(join(root, 'main.blood'));
  }, 90_000);
});
