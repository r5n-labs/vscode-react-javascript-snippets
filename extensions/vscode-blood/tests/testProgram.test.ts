import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runProcess } from '../src/process';
import {
  copiedTestFile,
  decodeTest,
  encodeTest,
  explainRefusal,
  missingFailures,
  readListedTest,
  rejectsInput,
  withoutMarks,
  withRealColumns,
  withRealNames,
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
test "below" // why {
{
    assert 1u64 == 2
}
test "layers" provide { std.sys.MemFs } { assert 1u64 == 2 }
test "empty"() { assert 1u64 == 2 }
prop "always"(seed: u64) { assert seed == 8 }
prop "guarded"(seed: u64) where seed > 3 { assert seed > 3 }
test "named"(seed: u64, r#type: u64) { assert seed == 0 }
`;
const FILE = 'cart_tests.blood';

const write = (
  name: string,
  failures: readonly string[] = [],
  seed = '7',
  draws: readonly string[] = [],
) => writeTestProgram(TESTS, { file: FILE, name, seed, draws }, failures);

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
    // A search finds other values than those of the seed.
    expect(
      programOf('app.cart_tests.tape', [], '0', ['7', '14']).text,
    ).toContain('std.Tape.replaying([7, 14]); blood_tools_test(0, mut');
  });

  test.each(['below', 'layers', 'empty', 'checks'])(
    'moves no line of the test %s',
    (name) => {
      const { text, lines } = programOf(`app.cart_tests.${name}`);
      const before = TESTS.split('\n');
      const changed = text
        .split('\n')
        .slice(0, before.length)
        .flatMap((line, index) => (line === before[index] ? [] : [index + 1]));

      // Only the attributes, the head and the last line can differ.
      expect(changed).toEqual([lines.first]);
      expect(lines.end).toBe(before.length);
    },
  );

  test('tells how far the code behind the head has moved', () => {
    const name = 'app.cart_tests.empty';
    const { text, lines } = programOf(name);
    const { line, columns } = lines.shift;

    expect(line).toBe(lines.first);
    expect((text.split('\n')[line - 1] ?? '').indexOf('assert') - columns).toBe(
      (TESTS.split('\n')[line - 1] ?? '').indexOf('assert'),
    );
  });

  test('is refused when its input would be another one', () => {
    expect(write('app.cart_tests.drawn')).toMatchObject({
      _tag: 'NoTestProgram',
      reason: expect.stringContaining('cannot repeat'),
    });
    expect(write('app.cart_tests.gone')).toMatchObject({
      _tag: 'NoTestProgram',
      reason: expect.stringContaining('was not found in'),
    });
    for (const name of ['named', 'always', 'guarded']) {
      expect(write(`app.cart_tests.${name}`)._tag).toBe('NoTestProgram');
    }
  });

  test('loses its attributes also when it is public', () => {
    const text = 'namespace app\n\n@tag("slow") pub test "open" { f() }\n';
    const open = { file: FILE, name: 'app.open', seed: '0', draws: [] };
    const program = writeTestProgram(text, open, []);

    expect(program._tag === 'TestProgram' && program.text).toMatch(
      /^namespace app\n\n +fn blood_tools_test\(\)/,
    );
  });

  test('is refused above the first namespace, where it cannot be called', () => {
    const above = `test "bare" { assert 1u64 == 1 }\n\nnamespace app.other\n`;
    const bare = { file: FILE, name: 'bare', seed: '0', draws: [] };

    expect(writeTestProgram(above, bare, [])).toMatchObject({
      reason: expect.stringContaining('above the first `namespace`'),
    });
  });
});

test('a build loads the copy of each file that blood takes for tests', () => {
  for (const [file, directory, copied] of [
    ['a_tests.blood', '', 'a_tests_debugged.blood'],
    ['src/a_spec.blood', '', 'src/a_spec_debugged.blood'],
    ['a_test.blood', '', 'a_test_debugged.blood'],
    ['tests.blood', '', 'tests_debugged.blood'],
    ['tests/deep/a.blood', '', 'tests_debugged/deep/a.blood'],
    // The manifest of a package has to stay where it is.
    [
      'tests/app/a_tests.blood',
      'tests/app',
      'tests/app/a_tests_debugged.blood',
    ],
    ['main.blood', '', 'main.blood'],
    ['contests.blood', '', 'contests.blood'],
  ] as const) {
    expect(copiedTestFile(file, directory)).toBe(copied);
    expect(withRealNames(`${copied}:5:1`, 'x')).toBe(`${file}:5:1`);
  }
});

test('the output names the test, not the function that runs it', () => {
  expect(
    withRealNames(
      `assert failed in shop:shop.cart_tests.blood_tools_test#3decb8cb#5e67b8 (cart_tests_debugged.blood:5)
shop_shop.cart_tests.blood_tools_test_3decb8 + 12
blood$shop_shop.cart_tests.blood_tools_test_3decb8$0123456789abcdef0123456789abcdef:`,
      'shop.cart_tests.costs $& more',
    ),
  )
    .toBe(`assert failed in shop:shop.cart_tests.costs $& more (cart_tests.blood:5)
shop.cart_tests.costs $& more + 12
shop.cart_tests.costs $& more:`);
});

test('the output has no marks that only `blood test` reads', () => {
  const failure = String.raw`"\x1eBLOOD_FAIL_MSG_V1\x1fdouble of "2"\x1e" != ""`;
  const snapshot =
    '\x1eBLOOD_EXPECT_BEGIN\x1e\na.blood:4: \x1eBLOOD_EXPECT_V1\x1f2\x1f6162\x1e\n';

  expect(withoutMarks(`failed\n${failure}\n`)).toBe('failed\ndouble of "2"\n');
  expect(withoutMarks(`${snapshot}"ab" != "cd"\n`)).toBe('"ab" != "cd"\n');
});

test('an error of a build names the column of the real line', () => {
  const shift = { line: 5, from: 30, columns: 29 };
  const text = 'at src/a_tests.blood:5:61, a_tests.blood:5:7, b.blood:5:61';

  expect(withRealColumns(text, 'src/a_tests.blood', shift)).toBe(
    'at src/a_tests.blood:5:32, a_tests.blood:5:7, b.blood:5:61',
  );
});

test('only a test that provides a service is told that it does', () => {
  const output =
    '[check] rejected service_wiring: this call needs `app.Native`, which the enclosing definition does not hold';

  expect(
    explainRefusal(output, 'test "c" { provide { app.Native } { f() } }'),
  ).toContain('it provides Native');
  expect(explainRefusal(output, 'test "c" { f() }')).toBeUndefined();
});

test('blood says that a test has rejected its input', () => {
  const refusals = [{ name: 'app.a', why: 'all 1 case(s) were rejected' }];

  expect(rejectsInput(JSON.stringify({ refusals }), 'app.a')).toBeTrue();
  expect(rejectsInput(JSON.stringify({ refusals }), 'app.b')).toBeFalse();
  expect(rejectsInput('', 'app.a')).toBeFalse();
});

test('a test on the clock of the virtual machine is recognised', () => {
  const listing = JSON.stringify({
    choices: [
      { name: 'app.race', fibers: true },
      { name: 'app.plain', fibers: false },
    ],
  });

  expect(readListedTest(listing, 'app.race').isOnFibers).toBeTrue();
  expect(readListedTest(listing, 'app.plain').isOnFibers).toBeFalse();
  for (const unreadable of ['error: no project', 'null', '1', '']) {
    expect(readListedTest(unreadable, 'app.race')).toEqual({
      isOnFibers: false,
      refusal: undefined,
    });
  }
});

const refusalOf = (choices: readonly object[]) =>
  readListedTest(
    JSON.stringify({ choices, refusals: [{ why: 'a mistake\n | code' }] }),
    'app.race',
  ).refusal;

test('a list without the test gives the reason of blood', () => {
  expect(refusalOf([])).toBe('a mistake');
  expect(refusalOf([{ name: 'app.race', fibers: false }])).toBeUndefined();
});

test('a launch configuration shows VS Code no variables of a title', () => {
  const debugged = {
    root: '/work/app',
    file: 'src/a_tests.blood',
    name: 'app.runs ${command:workbench.action.quit}',
    seed: '0',
    draws: ['7'],
  };

  expect(encodeTest(debugged)).not.toContain('$');
  expect(decodeTest(encodeTest(debugged))).toEqual(debugged);
  for (const wrong of [
    { ...debugged, file: '../other/a.blood' },
    { ...debugged, seed: '0); evil(' },
    { ...debugged, draws: ['7]); evil('] },
    { ...debugged, draws: undefined },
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
  const runTest = async (
    name: string,
    draws: readonly string[] = [],
  ): Promise<string> => {
    const root = join(
      folder,
      [name, ...draws].join('_').replaceAll(/\W/g, '_'),
    );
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
      const { entry, text } = programOf(
        `app.cart_tests.${name}`,
        failures,
        '7',
        draws,
      );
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
    // Blood before 0.0.23 prints the fields of the error, not its name.
    ['fails', /^1 blood failure: (?:\{ count: 1 \}|app\.cart\.TooFew)$/],
    ['seeded', /^0$/],
    // What `blood test --seed 7` draws too.
    ['tape', /^1 .*cart_tests_debugged\.blood:17\)\n\d+ != 0/],
    ['tape', /^1 .*cart_tests_debugged\.blood:17\)\n14 != 0/, ['14']],
    ['tape', /^0$/, ['0']],
    ['below', /^1 .*cart_tests_debugged\.blood:22\)/],
    ['layers', /^1 .*cart_tests_debugged\.blood:24\)/],
    ['empty', /^1 .*cart_tests_debugged\.blood:25\)/],
  ] as [string, RegExp, string[]?][])(
    'builds and runs the test %s %s %p',
    async (name, expected, draws = []) => {
      expect(await runTest(name, draws)).toMatch(expected);
    },
    60_000,
  );
});
