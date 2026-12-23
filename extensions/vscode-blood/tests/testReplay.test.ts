import { describe, expect, test } from 'bun:test';

import { scanDeclarations } from '../src/scan';
import {
  decodeToken,
  describeReplay,
  describeTrace,
  findAssertLine,
  readReplay,
  replayArgs,
  testInputsOf,
  type TestInputs,
  type TraceEvent,
} from '../src/testReplay';

const inputsOf = (source: string): TestInputs => {
  const [declaration] = scanDeclarations(source);
  if (!declaration) throw new Error('no test in the source');
  return testInputsOf(source)(declaration);
};

describe('the inputs of a test', () => {
  test('are its parameters after the seed', () => {
    expect(inputsOf('test "plain" { f(1) }')).toMatchObject({
      isSeeded: false,
      hasInputs: false,
    });
    expect(inputsOf('test "seeded" (seed: u64) {}')).toMatchObject({
      isSeeded: true,
      hasInputs: false,
    });
    expect(
      inputsOf('test "taped" (\n    seed: u64,\n    mut t: std.Tape,\n) {}'),
    ).toMatchObject({
      hasInputs: true,
      parameters: [
        { name: 'seed', type: 'u64' },
        { name: 't', type: 'std.Tape' },
      ],
    });
  });

  test('are found in a long list with comments', () => {
    const { parameters } = inputsOf(
      [
        'test "many" (',
        '    seed: u64, // picked (by blood)',
        ...['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `    ${name}: u8,`),
        ') {}',
      ].join('\n'),
    );
    expect(parameters.map(({ name, type }) => `${name}: ${type}`)).toEqual([
      'seed: u64',
      'a: u8',
      'b: u8',
      'c: u8',
      'd: u8',
      'e: u8',
      'f: u8',
    ]);
  });

  test.each([
    ['@tag("slow", "net")\n// why\n@tag("x")\ntest "a" {}', 'net slow x'],
    ['@tag("slow") test "a" {}', 'slow'],
    ['@tag(\n    "slow",\n)\n@timeout(5)\ntest "a" {}', 'slow'],
    [`@tag("slow")\n${'// a long comment\n'.repeat(50)}test "a" {}`, 'slow'],
    ['// @tag("off")\ntest "a" {}', ''],
    ['@tag("other") fn f() {}\ntest "a" {}', ''],
  ])('come with the tags in %j', (source, tags) => {
    const declaration = scanDeclarations(source).find(
      ({ kind }) => kind === 'test',
    );
    if (!declaration) throw new Error('no test in the source');
    expect(testInputsOf(source)(declaration).tags.toSorted().join(' ')).toBe(
      tags,
    );
  });
});

describe('a replay token', () => {
  test('counts the name in bytes, whatever is in it', () => {
    expect(decodeToken("bt1_23_odd.żółć 'quote' $x_0_35")).toEqual({
      test: "odd.żółć 'quote' $x",
      seed: '0',
      draws: ['35'],
    });
    // The number is above what a double can hold.
    expect(decodeToken('bt1_3_a_1_18446744073709551615')?.seed).toBe(
      '18446744073709551615',
    );
    expect(decodeToken('bt2_1_a_0')).toBeUndefined();
  });

  test('is explained with the names of the parameters', () => {
    const { parameters } = inputsOf(
      'test "scalar" (seed: u64, n: u8, flag: bool) {}',
    );
    const replay = {
      token: 'bt1_1_a_2_206_0',
      smallest: 'bt1_1_a_2_200_0',
      command: 'blood test --replay bt1_1_a_2_206_0',
    };
    expect(describeReplay(replay, parameters)).toBe(
      [
        'Seed 2, n = 206, flag = false',
        'Smallest failing input: n = 200, flag = false',
        'Replay: blood test --replay bt1_1_a_2_206_0',
      ].join('\n'),
    );
  });

  test('can be read from a message that VS Code kept', () => {
    const command = `blood test --replay 'bt1_7_it'\\''s ok_0_35' --engine vm`;
    const replay = {
      token: "bt1_7_it's ok_0_35",
      smallest: undefined,
      command,
    };
    const message = `assert failed\n\n${describeReplay(replay, [])}`;
    expect(readReplay(message)).toEqual(replay);
    expect(readReplay('assert failed: 1 != 2')).toBeUndefined();
  });

  test.each([
    ['--engine native --release --asan', ['--release', '--asan']],
    ['--engine native --guard=underflow', ['--guard=underflow']],
    ["--engine native --tsan --timeout='a=60'", ['--tsan']],
    ['--engine vm --trace', []],
  ])('keeps the build of the failing run, %s', (options, kept) => {
    const command = `blood test --replay 'bt1_8_a --asan_0' ${options}`;
    expect(replayArgs({ token: 'x', smallest: 'y', command }, 'y')).toEqual([
      '--replay',
      'y',
      ...kept,
    ]);
  });

  test('shows only the draws when they are not the values', () => {
    const { parameters } = inputsOf(
      'test "taped" (seed: u64, mut t: std.Tape) {}',
    );
    const token = {
      token: 'bt1_1_a_0_9_24',
      smallest: undefined,
      command: 'x',
    };
    expect(describeReplay(token, parameters)).toStartWith(
      'Seed 0, draws 9, 24\n',
    );
  });
});

test('a failed assertion is found only when no other can be meant', () => {
  const source = [
    'test "other" { assert a < b }',
    'test "pages" (seed: u64) {',
    '    // assert n >= 1',
    '    assert n >= 2',
    '    assert n != 7',
    '    assert is_ready(n)',
    '    assert n != 9',
    '}',
  ].join('\n');
  // blood prints `1 < 2` for a failed `n >= 2`.
  expect(findAssertLine(source, 1, '1 < 2')).toBe(3);
  expect(findAssertLine(source, 1, '')).toBe(5);
  expect(findAssertLine(source, 1, '7 == 7')).toBeUndefined();
  expect(findAssertLine(source, 1, '1 >= 2')).toBeUndefined();
});

const event = (kind: unknown, symbol: string): TraceEvent => ({
  kind,
  symbol,
});

test('a trace shows the calls of the project as a tree', () => {
  const history = [
    event('Step', 'entry.report'),
    event('Call', 'odd:odd.my test'),
    event({ Branch: { to_bb: 1 } }, 'odd:odd.my test'),
    event('Call', 'std.Vec.push#f03217'),
    event('Call', 'odd:odd.key#58ea7d'),
    event('Return', 'odd:odd.key#58ea7d'),
    event('Return', 'std.Vec.push#f03217'),
    event('Call', 'odd:odd.halve'),
    event('Return', 'odd:odd.halve'),
    event('Return', 'odd:odd.my test'),
  ];
  expect(describeTrace(history, 10)).toBe(
    'odd.my test\n  odd.key\n  odd.halve',
  );
  expect(describeTrace(history, 3000)).toStartWith(
    '(blood keeps the last 10 of 3000 steps)',
  );
  // The calls of a simulation with fibers are usually older than that.
  expect(describeTrace([event('Step', 'odd:odd.my test')], 3000)).toStartWith(
    'blood keeps only the last 1 of 3000 steps',
  );
});
