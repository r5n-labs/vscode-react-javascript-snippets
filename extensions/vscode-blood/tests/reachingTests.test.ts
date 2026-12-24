import { expect, mock, test } from 'bun:test';

import type { BloodSession } from '../src/session';
import { readSource } from '../src/typedHoles';

type Answer = Readonly<Record<string, unknown>>;

const nothing = { dispose: () => undefined };
const shown: string[] = [];
const say = (text: string): Promise<undefined> => {
  shown.push(text);
  return Promise.resolve(undefined);
};
const editor = {
  document: {
    languageId: 'blood',
    uri: { scheme: 'file', fsPath: '/work/lib/a.blood' },
    getText: (): string => SOURCE,
    offsetAt: (offset: number): number => offset,
  },
  selection: { active: 0 },
};
let command: () => Promise<void> = () => Promise.resolve();

await mock.module('vscode', () => ({
  Disposable: { from: () => nothing },
  ProgressLocation: { Notification: 15 },
  commands: {
    executeCommand: () => Promise.resolve(),
    registerCommand: (_: string, act: () => Promise<void>) => {
      command = act;
      return nothing;
    },
  },
  window: {
    activeTextEditor: editor,
    showInformationMessage: say,
    showWarningMessage: say,
    withProgress: (
      _: unknown,
      act: (progress: unknown, token: unknown) => unknown,
    ) => act(undefined, { onCancellationRequested: () => nothing }),
  },
  workspace: {
    getConfiguration: () => ({ get: () => true }),
    saveAll: () => Promise.resolve(true),
  },
}));

const { definitionAt, findImplName, readReachingTests, registerReachingTests } =
  await import('../src/reachingTests');

const SOURCE = `namespace lib;

pub fn twice(n: u64) -> u64 {
    add(n, n)
}

pub struct Point { x: u64 }

pub fn Point.sum(p: Point) -> u64 { p.x }

impl std.Show for Point {
    fn show(x: Point, mut s: str) { s.push("point") }
}

test "adds" { assert twice(1) == 2 }
`;

const at = (text: string, code = SOURCE): ReturnType<typeof definitionAt> =>
  definitionAt(readSource(code), code.indexOf(text));

const exited = (answer: unknown, code = 0) =>
  ({
    _tag: 'Exited',
    code,
    stdout: JSON.stringify(answer),
    stderr: '',
  }) as const;

const refuse = (name: string, why: string) =>
  exited({ choices: [], exclusions: [], refusals: [{ name, why }] }, 2);

const choose = (...names: string[]) => names.map((name) => ({ name }));

const impl = (name: string, sig: string) => ({
  name,
  kind: 'impl',
  file: 'lib/a.blood',
  sig,
});

/** Runs the command at a text and returns what it asked and started. */
const runAt = async (
  text: string,
  answers: Readonly<Record<string, Answer | readonly Answer[]>>,
  unknown: readonly string[] = [],
) => {
  shown.length = 0;
  editor.selection.active = SOURCE.indexOf(text);
  const asked: string[] = [];
  const started: (readonly string[])[] = [];
  registerReachingTests(
    {
      output: { warn: () => undefined },
      rootFor: () => Promise.resolve('/work'),
      run: (_: string, args: readonly string[]) => {
        const line = args.join(' ');
        asked.push(line);
        return Promise.resolve(exited(answers[line] ?? {}));
      },
    } as unknown as BloodSession,
    (_, names) => {
      started.push(names);
      return Promise.resolve(unknown);
    },
  );
  await command();
  return { asked, started };
};

test('finds the definition around the cursor', () => {
  expect(at('add(n, n)')).toEqual({ _tag: 'Named', name: 'lib.twice' });
  expect(at('p.x')).toEqual({ _tag: 'Named', name: 'lib.Point.sum' });
  expect(at('x: u64 }')).toEqual({ _tag: 'Named', name: 'lib.Point' });
  expect(at('s.push')).toEqual({
    _tag: 'Impl',
    header: 'impl std.Show for Point',
  });
});

test('a test and the space between definitions are no definition', () => {
  expect(at('assert')).toBeUndefined();
  expect(at('\npub struct')).toBeUndefined();
});

test('documentation and attributes belong to the definition below', () => {
  const code = `namespace a;

/// Doc of Point.
@derive(Eq, Show)
pub struct Point { x: u64 }

/// Doc of f.
@inline
@skip("a (b)") pub fn f() { g() }

/// Doc of a test.
test "t" { f() }
`;
  const point = { _tag: 'Named', name: 'a.Point' } as const;
  const f = { _tag: 'Named', name: 'a.f' } as const;

  expect(at('Doc of Point', code)).toEqual(point);
  expect(at('Eq, Show', code)).toEqual(point);
  expect(at('Doc of f', code)).toEqual(f);
  expect(at('inline', code)).toEqual(f);
  expect(at('Doc of a test', code)).toBeUndefined();
});

test('a constant ends with the last line of its value', () => {
  const code = `namespace a;
pub const LIMITS: [u64; 2] = [
    1,
    2,
]

pub const SUM: u64 =
    1 + 3

fn f() {}
`;
  const limits = { _tag: 'Named', name: 'a.LIMITS' } as const;

  expect(at('2,\n', code)).toEqual(limits);
  expect(at(']\n\n', code)).toEqual(limits);
  expect(at('\npub const SUM', code)).toBeUndefined();
  expect(at('3\n', code)).toEqual({ _tag: 'Named', name: 'a.SUM' });
  expect(at('f()', code)).toEqual({ _tag: 'Named', name: 'a.f' });
});

test('finds the name of an impl for any type', () => {
  const file = 'lib/a.blood';
  const symbols = [
    impl('a.slice', 'impl Area for [u8]'),
    impl('a.array', 'impl Area for [u8; 4]'),
    impl('a.points', 'impl Area for std.Vec<Point>'),
    impl('a.bytes', 'impl Area for std.Vec<u8>'),
    impl('a.two', 'impl<A, B> Area for r.a.Two< A, B, >'),
    impl('a.open', 'pub impl Area for a.Open'),
  ].map(({ sig, ...symbol }) => ({ ...symbol, signature: sig, doc: '' }));
  const nameOf = (header: string): string | undefined => {
    const definition = at('body', `namespace a;\n${header} { body }\n`);
    return definition?._tag === 'Impl'
      ? findImplName(symbols, file, definition.header)
      : undefined;
  };

  expect(nameOf('impl Area for [u8]')).toBe('a.slice');
  expect(nameOf('impl Area for [u8; 4]')).toBe('a.array');
  expect(nameOf('impl lib.Area for Vec<u8>')).toBe('a.bytes');
  expect(nameOf('impl<A, B> Area for Two<\n    A,\n    B,\n>')).toBe('a.two');
  expect(nameOf('pub impl Area for Open')).toBe('a.open');
  expect(nameOf('impl Area for [u64]')).toBeUndefined();
});

test('a type without braces does not claim the function after it', () => {
  const code = 'namespace a;\ntype Small = u8 where self < 9\nfn f() { g() }\n';

  expect(at('Small', code)).toEqual({ _tag: 'Named', name: 'a.Small' });
  expect(at('g()', code)).not.toEqual({ _tag: 'Named', name: 'a.Small' });
});

test('a skipped test reaches the definition as well', () => {
  expect(
    readReachingTests(
      exited({
        choices: choose('lib.a'),
        exclusions: [{ name: 'lib.later', why: 'not today' }],
        refusals: [],
      }),
    ),
  ).toEqual({ _tag: 'Found', names: ['lib.a', 'lib.later'], gap: undefined });
});

test('refuses the tests of a folder with the same name', () => {
  const answer = { scope: 'Local', choices: choose('lib.other'), refusals: [] };
  expect(readReachingTests(exited(answer))).toMatchObject({ _tag: 'Refused' });
  expect(
    readReachingTests(exited({ ...answer, scope: 'Reaching' })),
  ).toMatchObject({ _tag: 'Found' });
});

test('tells no tests apart from an error', () => {
  expect(readReachingTests(refuse('', 'no matching tests'))).toEqual({
    _tag: 'None',
  });
  expect(
    readReachingTests(refuse('request', '[load] rejected syntax_error')),
  ).toEqual({ _tag: 'Refused', reason: '[load] rejected syntax_error' });
  expect(
    readReachingTests({
      _tag: 'Exited',
      code: 2,
      stdout: '',
      stderr: 'error: broken store',
    }),
  ).toMatchObject({ _tag: 'Refused' });
});

test('runs the tests that blood lists and reports those that did not run', async () => {
  const { started } = await runAt(
    'add(n, n)',
    {
      'test --list --json lib.twice': {
        choices: choose('lib.adds', 'app.uses'),
        refusals: [],
      },
    },
    ['app.uses'],
  );

  expect(started).toEqual([['lib.adds', 'app.uses']]);
  expect(shown).toEqual([
    '1 of 2 tests that reach lib.twice did not run, because the Test Explorer does not know them.',
  ]);
});

test('says when errors in the project can hide tests', async () => {
  const { started } = await runAt('add(n, n)', {
    'test --list --json lib.twice': {
      choices: choose('lib.adds'),
      refusals: [{ name: 'lib.x', why: 'incomplete reach: [check] rejected' }],
    },
  });

  expect(started).toHaveLength(1);
  expect(shown[0]).toContain('The project has errors');
});

test('asks before it runs more than 500 tests', async () => {
  const names = Array.from({ length: 501 }, (_, index) => `lib.t${index}`);
  const { started } = await runAt('add(n, n)', {
    'test --list --json lib.twice': {
      choices: choose(...names),
      refusals: [
        { name: 'selection', why: 'over 500 tests; pass --all-reaching' },
      ],
    },
  });

  expect(started).toEqual([]);
  expect(shown).toEqual(['501 tests reach lib.twice.']);
});

test('asks blood for the name of an impl, and gives up when it is unclear', async () => {
  const list = 'map --kind impl --all --json lib/a.blood';
  const show = impl('lib.Show_for_Point', 'impl std.Show for lib.Point');

  expect(
    await runAt('s.push', {
      [list]: [impl('lib.Eq_for_Point', 'impl std.Eq for lib.Point'), show],
      'test --list --json lib.Show_for_Point': { choices: choose('lib.adds') },
    }),
  ).toEqual({
    asked: [list, 'test --list --json lib.Show_for_Point'],
    started: [['lib.adds']],
  });
  expect(
    await runAt('s.push', { [list]: [show, { ...show, name: 'other' }] }),
  ).toEqual({ asked: [list], started: [] });
});
