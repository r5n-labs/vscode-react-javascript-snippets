import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ProcessResult } from '../src/process';
import { testModes } from '../src/testReplay';
import {
  isProjectSource,
  locateTests,
  mergeRetry,
  namesToRetry,
  argumentLimit,
  planTestCommands,
  readTestListing,
  readTestReport,
  retriesAfter,
  testSignature,
  toUtf16Column,
  type RetryReason,
  type TestOutcome,
} from '../src/testResults';

/** The fixtures are real output of blood; only the layout differs. */
const exited = (fixture: string, code: number): ProcessResult => ({
  _tag: 'Exited',
  code,
  stdout: readFileSync(
    join(import.meta.dir, 'fixtures', 'testing', fixture),
    'utf8',
  ),
  stderr: '',
});

const outcomeOf = (fixture: string, name: string): TestOutcome => {
  const outcome = readTestReport(exited(fixture, 1), [name]).outcomes.get(name);
  if (!outcome) throw new Error(`no outcome for ${name}`);
  return outcome;
};

describe('readTestListing', () => {
  test('reads names and files', () => {
    const listing = readTestListing(exited('listing.json', 0));

    expect(listing).toMatchObject({ _tag: 'Listed' });
    expect(listing._tag === 'Listed' && listing.tests).toContainEqual({
      name: 'edge.says "hi"\tthere',
      file: 'main.blood',
    });
  });

  test('leaves out names that VS Code refuses', () => {
    const rows = ['a.rejects \0', 'a.works'].map((name) => ({
      kind: 'test',
      name,
      file: 'a.blood',
    }));

    expect(
      readTestListing({
        _tag: 'Exited',
        code: 0,
        stdout: JSON.stringify(rows),
        stderr: '',
      }),
    ).toEqual({
      _tag: 'Listed',
      tests: [{ name: 'a.works', file: 'a.blood' }],
    });
  });

  test('reports a project that does not load instead of an empty list', () => {
    expect(readTestListing(exited('listing-error.json', 1))).toEqual({
      _tag: 'Refused',
      reason: expect.stringContaining('at loose.blood:30:12'),
    });
  });

  test('does not take the summary of a long listing for a list', () => {
    expect(readTestListing(exited('listing-summary.json', 0))._tag).toBe(
      'Refused',
    );
  });

  test('explains a failure that is only on stderr', () => {
    const stderr =
      'blood: toolchain 0.0.18 is not installed; run `blood toolchain install 0.0.18` (or set BLOOD_TOOLCHAIN=local)\n';

    expect(
      readTestListing({ _tag: 'Exited', code: 2, stdout: '', stderr }),
    ).toEqual({
      _tag: 'Refused',
      reason: expect.stringContaining('toolchain 0.0.18 is not installed'),
    });
  });
});

describe('readTestReport', () => {
  test('separates failed comparisons into a diff at the assertion', () => {
    expect(outcomeOf('generated.json', 'starts')).toMatchObject({
      _tag: 'Failed',
      failure: {
        message: 'assert failed: 1 != 2',
        location: { file: 'loose.blood', line: 2, column: undefined },
        comparison: { actual: '1', expected: '2' },
      },
    });
  });

  test.each([
    ['failures.json', 'shop.text differs', 'a value contains the separator'],
    ['failures.json', 'shop.is not empty', 'the operator is not equality'],
    ['long-values.json', 'long text', 'the values are shortened'],
    ['failures.json', 'shop.fails with a message', 'it is a label'],
  ])('offers no diff in %s for %s because %s', (fixture, name) => {
    const outcome = outcomeOf(fixture, name);

    expect(outcome._tag).toBe('Failed');
    expect('failure' in outcome && outcome.failure.comparison).toBeUndefined();
  });

  test('keeps the output of a test out of its failure message', () => {
    expect(outcomeOf('failures.json', 'shop.prints and fails')).toMatchObject({
      _tag: 'Failed',
      failure: {
        message: 'assert failed: 1 != 2',
        location: { file: 'lib/cart_tests.blood', line: 44 },
      },
      output: expect.stringContaining('first\na warning\n'),
    });
  });

  test('points a trap at the code that trapped, without the backtrace', () => {
    expect(outcomeOf('failures.json', 'shop.overflows')).toMatchObject({
      _tag: 'Failed',
      failure: {
        message:
          'blood trap: integer_overflow in shop:shop.total at main.blood:7',
        location: { file: 'main.blood', line: 6 },
      },
    });
  });

  test('shows the label of a helper and not the line inside std', () => {
    const outcome = outcomeOf('failures.json', 'shop.uses the helper');

    expect('failure' in outcome && outcome.failure).toMatchObject({
      message: 'cart total',
    });
    expect('failure' in outcome && outcome.failure.location).toBeUndefined();
  });

  test('tells how to replay a generated case', () => {
    expect(outcomeOf('generated.json', 'sums stay small')).toMatchObject({
      _tag: 'Failed',
      failure: {
        message: 'assert failed: 535 >= 5',
        replay: {
          token: 'bt1_15_sums stay small_0_535',
          smallest: 'bt1_15_sums stay small_0_5',
          command:
            "blood test --replay 'bt1_15_sums stay small_0_535' --engine vm",
        },
        // The virtual machine reports no position.
        unplaced: '535 >= 5',
      },
    });
  });

  test.each([
    ['generated.json', 'spins', 'Failed', 'case timed out after 1000 ms'],
    ['failures.json', 'shop.recurses for ever', 'Failed', 'signal 4'],
    ['vm.json', 'shop.recurses for ever', 'Errored', 'without a verdict'],
    ['drift.json', 'sums stay small', 'Errored', 'witness holds 4 draws'],
  ])('reads %s, %s as %s', (fixture, name, tag, text) => {
    expect(outcomeOf(fixture, name)).toMatchObject({
      _tag: tag,
      failure: { message: expect.stringContaining(text) },
    });
  });

  test.each([
    [
      'stuck on big',
      'case timed out after 2000 ms',
      "blood test --replay 'bt1_18_vst.m.stuck on big_0_175' --engine native --timeout='vst.m.stuck on big=4'",
    ],
    [
      'overflows the stack',
      'signal 11',
      "blood test --replay 'bt1_25_vst.m.overflows the stack_0_175' --engine native",
    ],
  ])(
    'tells how to replay the case for which a test %s',
    (title, text, command) => {
      expect(outcomeOf('stopped.json', `vst.m.${title}`)).toMatchObject({
        _tag: 'Failed',
        failure: {
          message: expect.stringContaining(text),
          replay: { command },
        },
      });
    },
  );

  test('reads passed, cached and skipped tests', () => {
    expect(outcomeOf('generated.json', 'edge.GET /')._tag).toBe('Passed');
    expect(outcomeOf('unknown-name.json', 'edge.starts')._tag).toBe('Passed');
    expect(outcomeOf('generated.json', 'skipped')).toEqual({
      _tag: 'Skipped',
      output: 'Skipped: not today',
    });
  });

  test('blames a compile error on the test that needs the code', () => {
    const name = 'app.zażółć "🩸"';
    const { outcomes, problems } = readTestReport(exited('unicode.json', 2), [
      'app.own',
      name,
    ]);

    expect(outcomes.get('app.own')?._tag).toBe('Passed');
    expect(outcomes.get(name)).toMatchObject({
      _tag: 'Errored',
      failure: { location: { file: 'main.blood', line: 6, column: 49 } },
    });
    expect(problems).toEqual([]);
  });

  test('puts a project that does not load on every requested test', () => {
    const { outcomes, problems } = readTestReport(
      exited('load-error.json', 2),
      ['starts', 'sub'],
    );
    const location = { file: 'loose.blood', line: 15, column: 0 };

    expect(problems).toMatchObject([{ location }]);
    expect([...outcomes]).toMatchObject([
      ['starts', { _tag: 'Errored', failure: { location } }],
      ['sub', { _tag: 'Errored', failure: { location } }],
    ]);
  });

  test('ignores a compile error of a test that was not requested', () => {
    const { outcomes, problems } = readTestReport(exited('failures.json', 1), [
      'shop.adds prices',
    ]);

    expect([...outcomes.keys()]).toEqual(['shop.adds prices']);
    expect(problems).toEqual([]);
  });

  test.each<[string, ProcessResult, TestOutcome['_tag']]>([
    ['is missing from the answer', exited('unknown-name.json', 0), 'Errored'],
    ['matches nothing', exited('no-match.json', 2), 'Errored'],
    [
      'gets broken JSON',
      { _tag: 'Exited', code: 139, stdout: '{"choices":[', stderr: '' },
      'Errored',
    ],
    ['cannot start', { _tag: 'SpawnFailed', message: 'ENOENT' }, 'Errored'],
    ['is cancelled', { _tag: 'Cancelled' }, 'Skipped'],
  ])('settles a test that %s', (_, result, tag) => {
    expect(
      readTestReport(result, ['edge.gone']).outcomes.get('edge.gone')?._tag,
    ).toBe(tag);
  });
});

const answer = (receipt: object): ProcessResult => ({
  _tag: 'Exited',
  code: 1,
  stdout: JSON.stringify(receipt),
  stderr: '',
});

const gap = (engine: string, detail: string): ProcessResult =>
  answer({
    choices: [{ name: 'a', observation: { stop: 'Gap', engine, detail } }],
  });

const refused = (why: string): ProcessResult =>
  answer({
    choices: [{ name: 'a', observation: null }],
    refusals: [
      { name: 'selection', why },
      { name: 'a', why },
    ],
  });

describe('another run', () => {
  test.each<[string, ProcessResult, RetryReason | undefined]>([
    [
      'the virtual machine ran out of memory',
      gap('vm', 'VM byte cap spent (67108864)'),
      'VmLimit',
    ],
    [
      'the test rejected all inputs',
      gap('vm', 'all 4 case(s) were rejected'),
      undefined,
    ],
    [
      'another command stopped the run',
      refused('superseded before execution'),
      'Superseded',
    ],
    [
      'another command stopped the selection',
      refused('superseded K2 test selection'),
      'Superseded',
    ],
    ['the code is wrong', refused('[check] rejected x'), undefined],
  ])('is wanted or not when %s', (_, result, reason) => {
    const outcome = readTestReport(result, ['a']).outcomes.get('a');

    expect(outcome?._tag).toBe('Errored');
    expect(outcome && 'failure' in outcome && outcome.failure.retry).toBe(
      reason,
    );
  });

  test('is wanted for shortened values, also after a common start', () => {
    const names = ['long text', 'opaque'];
    const report = readTestReport(exited('long-values.json', 1), names);

    expect(namesToRetry(report, 'Cut')).toEqual(['long text']);
  });

  test('compiles the tests that the virtual machine gave up', () => {
    const seeds = testModes({ testSeeds: 9, fuzzSeconds: 1 }).find(
      ({ environment }) => environment,
    );
    if (!seeds) throw new Error('no mode for the virtual machine');
    const retry = retriesAfter(seeds).find(
      ({ reason }) => reason === 'VmLimit',
    );

    expect(retry).toMatchObject({ args: ['--seeds', '9'] });
    expect(retry?.environment).toBeUndefined();
  });

  test('replaces the first answer, but a failure only by a failure', () => {
    const first = readTestReport(refused('superseded before execution'), ['a']);
    const passed = readTestReport(
      answer({ choices: [{ name: 'a', observation: { stop: 'Complete' } }] }),
      ['a'],
    );
    const failed = readTestReport(exited('long-values.json', 1), ['long text']);
    const unread = readTestReport({ _tag: 'Cancelled' }, ['long text']);

    expect(mergeRetry(first, passed, 'Superseded')).toEqual({
      outcomes: passed.outcomes,
      problems: [],
    });
    expect(mergeRetry(failed, unread, 'Cut')).toEqual(failed);
  });
});

describe('planTestCommands', () => {
  test('selects names that look like flags or paths literally', () => {
    expect(planTestCommands(['--json', 'edge.GET /'], false)).toEqual([
      {
        args: ['test', '--json', '--exact', '-k=--json', '-k=edge.GET /'],
        names: ['--json', 'edge.GET /'],
      },
    ]);
  });

  test('splits a long selection without losing a name', () => {
    const names = Array.from(
      { length: 5000 },
      (_, index) => `project.module.${'ż'.repeat(60)} ${index}`,
    );
    for (const [platform, limit] of [
      ['linux', 256 * 1024],
      // Windows counts the quotes around each argument too.
      ['win32', 32_767 - 5000],
    ] as const) {
      const commands = planTestCommands(
        names,
        false,
        [],
        argumentLimit(platform),
      );
      const longest = Math.max(
        ...commands.map(({ args }) => Buffer.byteLength(args.join('" "'))),
      );

      expect(commands.flatMap((command) => command.names)).toEqual(names);
      expect(longest).toBeLessThan(limit);
    }
  });

  test('passes no names for a whole project', () => {
    expect(planTestCommands(['a', 'b'], true)).toEqual([
      { args: ['test', '--json'], names: ['a', 'b'] },
    ]);
  });
});

test('locateTests prefers the longest title that fits', () => {
  const source = 'test "c" {}\ntest "b.c" {}\n';
  const located = locateTests(source, ['app.c', 'app.b.c', 'app.gone']);

  expect([...located].map(([name, { line }]) => [name, line])).toEqual([
    ['app.c', 0],
    ['app.b.c', 1],
  ]);
});

test('equal titles in one file belong to their own namespace', () => {
  const source =
    'namespace a.first\ntest "same" {}\nnamespace a.second\ntest "same" {}\n';
  const located = locateTests(source, ['a.first.same', 'a.second.same']);

  expect([...located].map(([name, { line }]) => [name, line])).toEqual([
    ['a.first.same', 1],
    ['a.second.same', 3],
  ]);
  expect(testSignature(source.replace('second', 'third'))).not.toBe(
    testSignature(source),
  );
});

test('testSignature changes only with the listed tests', () => {
  const source = 'namespace demo\n\ntest "adds" { assert 1 == 1 }\n';
  const signature = testSignature(source);

  expect(testSignature(source.replace('1 == 1', '2 == 2'))).toBe(signature);
  expect(testSignature(source.replace('adds', 'sums'))).not.toBe(signature);
  expect(testSignature(source.replace('demo', 'other'))).not.toBe(signature);
  // A new file without tests must not cause a listing.
  expect(testSignature('namespace demo\n\nfn main() {}\n')).toBe('');
});

test('isProjectSource leaves out generated and hidden folders', () => {
  expect(isProjectSource('src/app/main.blood')).toBe(true);
  // blood creates this folder, and its name matches `*.blood`.
  expect(isProjectSource('app/.blood')).toBe(false);
  expect(isProjectSource('target/out.blood')).toBe(false);
  expect(isProjectSource('web\\node_modules\\x\\a.blood')).toBe(false);
});

test('toUtf16Column counts characters outside the BMP twice', () => {
  const line = 'let s = "🩸"; s == 1';

  expect(line.slice(toUtf16Column(line, 13))).toBe('s == 1');
  expect(toUtf16Column('ab', 10)).toBe(2);
});

test('locateTests takes no namespace from the text of a string', () => {
  const source = `namespace a.first
test "same" {}
namespace a.second
const code: str = """
namespace a.fake
"""
test "same" {}
`;
  const located = locateTests(source, ['a.first.same', 'a.second.same']);

  expect(located.get('a.first.same')?.line).toBe(1);
  expect(located.get('a.second.same')?.line).toBe(6);
});
