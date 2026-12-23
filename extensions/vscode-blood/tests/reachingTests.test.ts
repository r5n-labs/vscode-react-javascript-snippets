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

const { definitionAt, readReachingTests, registerReachingTests } =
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
    trait: 'std.Show',
    type: 'Point',
  });
});

test('a test and the space between definitions are no definition', () => {
  expect(at('assert')).toBeUndefined();
  expect(at('\npub struct')).toBeUndefined();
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
