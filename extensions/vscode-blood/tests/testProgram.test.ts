import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runProcess } from '../src/process';
import {
  copiedTestFile,
  decodeTest,
  encodeTest,
  missingFailures,
  writeTestProgram,
} from '../src/testProgram';

const TESTS = `namespace app.other

test "same" { assert 1u64 == 2 }

namespace app.cart_tests

@tag("slow") // { not a bracket
@timeout(secs: 5)
test "same" {
    let few = app.cart.few(3)?
    assert few + app.cart.many(3)? == 6
}

test "checks" { std.test.assert_eq("few", app.cart.few(3)?, 4) }
test "fails" { assert app.cart.few(1)? == 1 }
test "seeded" (seed: u64) { assert seed == 7 }
test "tape"(seed: u64, mut t: std.Tape) { assert t.draw<u64>() == 0 }
test "drawn"(seed: u64, count: u8) { assert count == 0 }
test "with \\"quotes\\" and $$5" { assert 1u64 == 1 }
`;
const FILE = 'cart_tests.blood';

const write = (name: string, failures: readonly string[] = [], seed = '7') =>
  writeTestProgram(TESTS, { file: FILE, name, seed }, failures);

const programOf = (...values: Parameters<typeof write>) => {
  const program = write(...values);
  if (program._tag === 'NoTestProgram') throw new Error(program.reason);
  return program;
};

describe('a test as a function', () => {
  test('stays on its lines, in its namespace and without attributes', () => {
    const { text, entry } = programOf('app.cart_tests.same', [
      'app.cart.TooFew',
    ]);
    const lines = text.split('\n');

    expect(entry).toBe('app.cart_tests.blood_tools_start');
    expect(lines[2]).toBe('test "same" { assert 1u64 == 2 }');
    expect(lines.slice(6, 8).map((line) => line.trim())).toEqual(['', '']);
    expect(lines[8]).toBe(
      'fn blood_tools_test() needs { std.r#test.Asserts } fails { app.cart.TooFew } {',
    );
    expect(lines[9]).toBe(TESTS.split('\n')[9] ?? '');
    expect(text).toContain(
      '\nnamespace app.cart_tests\n\nfn blood_tools_start()',
    );
  });

  test('gets the seed of the failure', () => {
    expect(programOf('app.cart_tests.seeded', [], '42').text).toContain(
      'blood_tools_test(42)',
    );
    expect(programOf('app.cart_tests.tape', [], '42').text).toContain(
      'std.tape.fresh(42); blood_tools_test(42, mut blood_tools_tape)',
    );
  });

  test('is refused when its input would be another one', () => {
    expect(write('app.cart_tests.drawn')).toMatchObject({
      _tag: 'NoTestProgram',
      reason: expect.stringContaining('cannot repeat'),
    });
    expect(write('app.cart_tests.gone')).toMatchObject({
      _tag: 'NoTestProgram',
      reason: expect.stringContaining('no longer has the test'),
    });
  });
});

test('a launch configuration shows VS Code no variables of a title', () => {
  const debugged = {
    root: '/work/app',
    file: 'src/a_tests.blood',
    name: 'app.runs ${command:workbench.action.quit}',
    seed: '0',
  };

  expect(encodeTest(debugged)).not.toContain('$');
  expect(decodeTest(encodeTest(debugged))).toEqual(debugged);
  for (const wrong of [
    { ...debugged, file: '../other/a.blood' },
    { ...debugged, seed: '0); evil(' },
    { ...debugged, name: 1 },
  ]) {
    expect(decodeTest(encodeTest(wrong as typeof debugged))).toBeUndefined();
  }
  expect(decodeTest('%')).toBeUndefined();
  expect(decodeTest(undefined)).toBeUndefined();
});

const blood = Bun.which('blood');

describe.skipIf(!blood)('the compiler', () => {
  let folder = '';
  beforeAll(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), 'blood-test-')));
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  /** Builds until blood misses no error, as a debug session does. */
  const runTest = async (name: string): Promise<string> => {
    const root = join(folder, name.replaceAll(/\W/g, '_'));
    await mkdir(root);
    await writeFile(
      join(root, 'package.blood'),
      'Package {\n    name: "app"\n    version: "0.1.0"\n}\n',
    );
    await writeFile(
      join(root, 'cart.blood'),
      `namespace app.cart

pub struct TooFew { count: u64 }
pub struct TooMany { count: u64 }
pub fn few(n: u64) -> u64 fails { TooFew } { if n < 2 { fail TooFew { count: n } }; n }
pub fn many(n: u64) -> u64 fails { TooMany } { if n > 9 { fail TooMany { count: n } }; n }
`,
    );
    await writeFile(join(root, FILE), '');
    const failures: string[] = [];
    for (;;) {
      const { entry, text } = programOf(`app.cart_tests.${name}`, failures);
      await writeFile(join(root, copiedTestFile(FILE)), text);
      const built = await runProcess(
        blood ?? '',
        ['build', entry, '--dev', '--symbols', '-o', join(root, 'program')],
        { cwd: root },
      );
      if (built._tag !== 'Exited') throw new Error(built._tag);
      if (built.code === 0) break;
      const missing = missingFailures(built.stderr);
      if (missing.length === 0 || failures.includes(missing[0] ?? '')) {
        throw new Error(built.stderr);
      }
      failures.push(...missing);
    }
    const result = await runProcess(join(root, 'program'), [], { cwd: root });
    return result._tag === 'Exited'
      ? `${result.code} ${result.stderr}`.trim()
      : result._tag;
  };

  test.concurrent.each([
    ['same', /^0$/],
    ['with "quotes" and $5', /^0$/],
    ['checks', /^1 .*assert failed in std\.test\./],
    ['fails', /^1 .*count: 1/],
    ['seeded', /^0$/],
    // What `blood test --seed 7` draws too.
    ['tape', /^1 .*cart_tests_debugged\.blood:17\)\n\d+ != 0/],
  ])(
    'builds and runs the test %s',
    async (name, expected) => {
      expect(await runTest(name)).toMatch(expected);
    },
    60_000,
  );
});
