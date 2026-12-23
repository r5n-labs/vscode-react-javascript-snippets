import { expect, test } from 'bun:test';

import { scanSymbols } from '../src/projectSymbols';
import {
  createSymbolTable,
  findDeclaration,
  findMembers,
} from '../src/symbols';
import { readSource } from '../src/typedHoles';
import { readWords, settleByRenaming, type Word } from '../src/uses';

const FILE = 'app.blood';

/** The uses of a name such as `app.Line.total` or `app.Line#count`. */
const searchIn = (text: string, name: string) => {
  const source = readSource(text);
  const table = createSymbolTable(scanSymbols(source, FILE));
  const [owner = '', memberName] = name.split('#');
  const symbol = table.get(owner);
  const declaration = findDeclaration(source, owner);
  if (!symbol || !declaration) throw new Error(`${owner} is not declared`);
  const member = findMembers(source, declaration).find(
    (item) => item.name === memberName,
  );
  const target = { symbol, member };
  const declared = { file: FILE, end: (member?.at ?? declaration.name).end };
  const words = readWords(
    target,
    declared,
    new Map([[FILE, { source, table }]]),
  );
  /** The text before each word, from the start of its line. */
  const show = (found: Iterable<Word>): string[] =>
    [...found]
      .toSorted((a, b) => a.start - b.start)
      .map(({ start }) =>
        text.slice(text.lastIndexOf('\n', start) + 1, start).trim(),
      );
  return {
    words,
    show,
    settle: (
      check: (text: string) => string | undefined,
      limit = Number.POSITIVE_INFINITY,
    ): Promise<boolean> =>
      settleByRenaming(
        target,
        declared,
        words,
        () => source,
        (texts) => Promise.resolve(check(texts.get(FILE) ?? '')),
        limit,
      ),
  };
};

test('the text alone settles functions, types and full names', () => {
  const text = `namespace app

pub struct Line { count: u64 }

fn half(n: u64) -> u64 { n / 2 }

fn apply(n: u64, f: u64 -> u64) -> u64 { f(n) }

fn value(line: Line) -> u64 { apply(4, half) + app.half(line.count) }

fn shade(n: u64) -> u64 {
    let half = half(n)
    half
}

fn own(half: u64) -> u64 { half }

struct Part { half: u64, app: u64 }

trait Split {
    fn half(x: Self) -> u64
}

impl Split for Line {
    fn half(x: Line) -> u64 { x.half + Part { half: 2 }.half }
}

const FIRST: Line = Line { count: 1 }

enum Shape { Dot, Line(u64) }

const ROW: Shape = .Line(1)
`;
  const half = searchIn(text, 'app.half');
  expect(half.show(half.words.used)).toEqual([
    'fn value(line: Line) -> u64 { apply(4,',
    'fn value(line: Line) -> u64 { apply(4, half) + app.',
  ]);
  // Here it can also be the variable of the same name.
  expect(half.show(half.words.open)).toEqual([
    'let',
    'let half =',
    '',
    'fn own(half: u64) -> u64 {',
  ]);

  const line = searchIn(text, 'app.Line');
  expect(line.words.used.size).toBe(5);
  expect(line.words.open.size).toBe(0);
});

const METHODS = `namespace app

struct Line { n: u64 }
struct Row { n: u64 }

fn Line.total(line: Line) -> u64 { line.n }
fn Row.total(row: Row) -> u64 { row.n }

fn one(a: Line, b: Row) -> u64 { b.total() + a.total() + a.total() }

fn two(a: Line, b: Row) -> u64 {
    "𝒳".len() + a.total() + b.total() + a.total()
}

fn hidden(a: Line, b: Row) -> u64 {
    let first = a.total()
    let a: Row = b
    a.total() + first
}

fn three(b: Row) -> u64 { b.total() }
`;

/**
 * As much of the compiler as the search needs: `a` and `b` have the last type
 * that the text gives them, only `Line` has the new name, and each function
 * gets one error, in the form of blood 0.0.20.
 */
const checkMethods = (text: string): string => {
  const failed = new Set<string>();
  const diagnostics = Array.from(
    text.matchAll(/\b([ab])\.(total|blood_tools_renamed)\(/g),
  ).flatMap(({ 1: variable, 2: method, index }) => {
    const before = text.slice(0, index);
    const type = [
      ...before.matchAll(new RegExp(`\\b${variable}: (\\w+)`, 'g')),
    ].at(-1)?.[1];
    const caller = [...before.matchAll(/^fn (\w+)/gm)].at(-1)?.[1] ?? '';
    const isRight = (type === 'Line') === (method === 'blood_tools_renamed');
    if (isRight || failed.has(caller)) return [];
    failed.add(caller);
    const lines = before.split('\n');
    const column = Array.from(lines.at(-1) ?? '').length + 1;
    const place = `${FILE}:${lines.length}:${column}`;
    return [
      `[check] rejected dot_call: no method \`.${method}\` on \`app.${type}\` (app.${caller}) at ${place} (expr 3)\n --> ${place}\n  |`,
    ];
  });
  return JSON.stringify({
    stage: 'check',
    ok: diagnostics.length === 0,
    diagnostics,
  });
};

const LINE_TOTALS = [
  'fn one(a: Line, b: Row) -> u64 { b.total() + a.',
  'fn one(a: Line, b: Row) -> u64 { b.total() + a.total() + a.',
  '"𝒳".len() + a.',
  '"𝒳".len() + a.total() + b.total() + a.',
  'let first = a.',
];

test('the errors of the compiler tell the methods of a type', async () => {
  const { words, show, settle } = searchIn(METHODS, 'app.Line.total');
  expect(words.used.size).toBe(0);
  let runs = 0;
  const isFinished = await settle((text) => {
    runs += 1;
    return checkMethods(text);
  });
  expect(isFinished).toBe(true);
  expect(show(words.used)).toEqual(LINE_TOTALS);
  expect(words.open.size).toBe(0);
  // Equal calls in a function are settled together: not a run for each.
  expect(runs).toBe(3);
});

test('a search that stopped at the limit can go on', async () => {
  const { words, show, settle } = searchIn(METHODS, 'app.Line.total');
  expect(await settle(checkMethods, 1)).toBe(false);
  expect(words.open.size).toBeGreaterThan(0);
  expect(await settle(checkMethods)).toBe(true);
  expect(show(words.used)).toEqual(LINE_TOTALS);
  expect(words.open.size).toBe(0);
});

test('places near another error stay open, and only those', async () => {
  const { words, show, settle } = searchIn(METHODS, 'app.Line.total');
  await settle((text) => {
    const report = JSON.parse(checkMethods(text)) as { diagnostics: string[] };
    const line = text.split('\n').findIndex((row) => row.startsWith('fn one'));
    const place = `${FILE}:${line + 1}:34`;
    const others = report.diagnostics.filter((row) => !row.includes('app.one'));
    return JSON.stringify({
      stage: 'check',
      ok: false,
      diagnostics: [
        `[check] rejected type_mismatch: expected \`u64\`, found \`str\` (app.one) at ${place} (expr 1)\n --> ${place}\n  |`,
        ...others,
      ],
    });
  });
  expect(show(words.used)).toEqual(LINE_TOTALS.slice(2));
  expect(show(words.open)).toEqual([
    'fn one(a: Line, b: Row) -> u64 { b.',
    'fn one(a: Line, b: Row) -> u64 { b.total() + a.',
    'fn one(a: Line, b: Row) -> u64 { b.total() + a.total() + a.',
  ]);
});

test('nothing is settled when blood cannot read the project', async () => {
  const { words, settle } = searchIn(METHODS, 'app.Line.total');
  const all = words.open.size;
  await settle(() =>
    JSON.stringify({
      stage: 'load',
      ok: false,
      diagnostics: [
        '[load] rejected syntax_error: expected a newline (b.blood) at b.blood:1:1\n --> b.blood:1:1\n  |',
      ],
    }),
  );
  expect(words.open.size).toBe(all);
  await settle(() => undefined);
  expect(words.open.size).toBe(all);
});

test('a short label and a pattern get the new name in the right place', async () => {
  const text = `namespace app

struct Line { count: u64 }

fn of(count: u64) -> Line { Line { count } }

fn read(line: Line) -> u64 {
    let Line { count } = line
    count
}

fn other(count: u64, done: bool) -> u64 { if done { count } else { 0 } }
`;
  // The reports of blood 0.0.20, one for each run.
  const reports = [
    [
      '[check] rejected extra_struct_field: count (app.of) at app.blood:5:36 (expr 0)\n --> app.blood:5:36\n  |',
      "[check] rejected unknown_field: no `count` field on this type: use one of the type's fields, and `show` the type to list them (app.read) at app.blood:8:5 (expr 1)\n --> app.blood:8:5\n  |",
    ],
    [],
  ];
  const texts: string[] = [];
  const { words, show, settle } = searchIn(text, 'app.Line#count');
  await settle((changed) => {
    texts.push(changed);
    const diagnostics = reports[texts.length - 1] ?? [];
    return JSON.stringify({
      stage: 'check',
      ok: diagnostics.length === 0,
      diagnostics,
    });
  });
  expect(texts.at(-1)).toContain('Line { blood_tools_renamed: count } }');
  expect(texts.at(-1)).toContain('let Line { blood_tools_renamed: count } =');
  expect(show(words.used)).toEqual([
    'fn of(count: u64) -> Line { Line {',
    'let Line {',
  ]);
  expect(words.open.size).toBe(0);
});
