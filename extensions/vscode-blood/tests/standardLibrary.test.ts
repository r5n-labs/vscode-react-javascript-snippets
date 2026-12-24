import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findBinary } from '../src/binary';
import { runProcess } from '../src/process';
import type { BloodSession } from '../src/session';
import { createLibraries } from '../src/standardLibrary';
import { LIBRARY_NAMESPACES, parseSymbols } from '../src/symbols';

const MAP =
  '[{"name":"std.Vec","kind":"struct","file":"std/vec.blood","sig":"pub struct std.Vec<T>"}]';
const SHOW =
  '{"items":[{"name":"std.Vec","file":"std/vec.blood","text":"namespace std;\\npub struct std.Vec<T> {}"}]}';

let storage = '';
const folder = (name: string): string =>
  join(storage, 'standard-library', name);

/** A compiler that prints what `answer` gives for the name of a command. */
const sessionWith = (
  answer: (command: string) => string | Promise<string>,
): { session: BloodSession; warnings: string[]; commands: string[] } => {
  const warnings: string[] = [];
  const commands: string[] = [];
  const session = {
    binary: { path: 'blood', version: '0.0.20' },
    output: { warn: (text: string) => warnings.push(text) },
    run: async (_root: string, [command = '']: readonly string[]) => {
      commands.push(command);
      const stdout = await answer(command);
      return { _tag: 'Exited', code: 0, stdout, stderr: '' };
    },
  } as unknown as BloodSession;
  return { session, warnings, commands };
};

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'blood-library-'));
});
afterEach(async () => {
  setSystemTime();
  await rm(storage, { recursive: true, force: true });
});

test('a failed lookup is tried again, but not at once', async () => {
  let isInstalled = false;
  const { session, warnings, commands } = sessionWith((command) => {
    if (!isInstalled) return '';
    return command === 'map' ? MAP : SHOW;
  });
  const libraries = createLibraries(session, storage);
  expect(await libraries.get('0.0.20')).toBe(undefined);
  isInstalled = true;
  expect(await libraries.get('0.0.20')).toBe(undefined);
  expect(commands).toEqual(['map']);

  setSystemTime(new Date(Date.now() + 60_000));
  const library = await libraries.get('0.0.20');
  expect(library?.symbols.get('std.Vec')?.kind).toBe('struct');
  expect(await library?.read('std/vec.blood')).toContain('struct std.Vec<T>');
  expect(warnings).toHaveLength(1);
});

test('a restart waits until the last listing has left its folder', async () => {
  const events: string[] = [];
  const first = sessionWith(async () => {
    // Blood needs a moment to end, and works in the folder until then.
    await Bun.sleep(50);
    events.push('ended');
    return '';
  });
  const libraries = createLibraries(first.session, storage);
  const listing = libraries.get('0.0.20');
  while (first.commands.length === 0) await Bun.sleep(1);
  await libraries.dispose();
  events.push('disposed');
  expect(await listing).toBe(undefined);
  expect(events).toEqual(['ended', 'disposed']);
  expect(await readdir(join(storage, 'standard-library'))).toEqual([]);
});

test('the index of another window stays', async () => {
  const day = 24 * 60 * 60 * 1000;
  for (const [name, age] of [
    ['0.0.21-v1', 1],
    ['0.0.18-v1', 90],
  ] as const) {
    await mkdir(folder(name), { recursive: true });
    await writeFile(join(folder(name), 'index.json'), MAP);
    const used = new Date(Date.now() - age * day);
    await utimes(folder(name), used, used);
  }
  const { session } = sessionWith(async (command) => {
    if (command === 'map') return MAP;
    // The other window is faster with the same version.
    await mkdir(folder('0.0.20-v1'), { recursive: true });
    await writeFile(join(folder('0.0.20-v1'), 'index.json'), MAP);
    await writeFile(join(folder('0.0.20-v1'), 'theirs'), '');
    return SHOW;
  });
  const library = await createLibraries(session, storage).get('0.0.20');
  expect(library?.symbols.get('std.Vec')?.kind).toBe('struct');
  expect((await readdir(folder(''))).toSorted()).toEqual([
    '0.0.20-v1',
    '0.0.21-v1',
  ]);
  expect(await readdir(folder('0.0.20-v1'))).toContain('theirs');
});

const installed = await findBinary('');
const binary = installed._tag === 'Found' ? installed.binary : undefined;

// Names of a project count as certain before the library is listed, because
// the library has names only there.
test.skipIf(!binary)(
  'an installed blood has its library in the known namespaces',
  async () => {
    if (!binary) return;
    await writeFile(join(storage, 'package.blood'), 'Package { name: "a" }\n');
    await writeFile(join(storage, 'a.blood'), 'namespace a\n\nfn b() { }\n');
    const result = await runProcess(
      binary.path,
      ['map', '--json', '--all', '--limit', '1000000'],
      { cwd: storage, timeoutMs: 60_000 },
    );
    const symbols = parseSymbols(
      result._tag === 'Exited' ? result.stdout : '',
    )?.filter(({ file }) => file.startsWith('std/'));
    const heads = new Set(symbols?.map(({ name }) => name.split('.')[0]));
    expect([...heads].toSorted()).toEqual([...LIBRARY_NAMESPACES].toSorted());
  },
  70_000,
);
