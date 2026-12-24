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
  const settle = settleByRenaming(target, declared, words, () => source);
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
      settle((texts) => Promise.resolve(check(texts.get(FILE) ?? '')), limit),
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

test('a short label in a `catch` is a use, reported at its arm', async () => {
  const text = `namespace app

struct Big { limit: u64, why: str }

fn a(k: u64) -> u64 {
    checked(k) catch { Big { limit, .. } => limit }
}

fn checked(k: u64) -> u64 fails { Big } { fail Big { limit: k, why: "" } }
`;
  const { check, texts } = reportInTurn([
    [
      {
        headline:
          '[check] rejected unknown_field: no `limit` field on this type (app.a)',
        after: '.. } => ',
        at: 'limit }',
      },
      {
        headline: '[check] rejected extra_struct_field: limit (app.checked)',
        after: 'fail Big { limit: ',
        at: 'k,',
      },
    ],
  ]);
  const { words, settle } = searchIn(text, 'app.Big#limit');
  await settle(check);
  expect(texts.at(-1)).toContain(
    'Big { blood_tools_renamed: limit, .. } => limit',
  );
  expect(words.open.size).toBe(0);
  expect(words.used.size).toBe(2);
});

type Failure = {
  /** The headline of blood 0.0.20, up to the place. */
  readonly headline: string;
  /** The text at the place, and what stands before it. */
  readonly at: string;
  readonly after?: string;
};

/** Gives the reports one after another, and at the end no errors. */
const reportInTurn = (reports: readonly (readonly Failure[])[]) => {
  const texts: string[] = [];
  const check = (text: string): string => {
    texts.push(text);
    const failures = reports[texts.length - 1] ?? [];
    const diagnostics = failures.map(({ headline, at, after = '' }) => {
      const from = text.indexOf(after);
      const offset = text.indexOf(at, from + after.length);
      if (from < 0 || offset < 0) throw new Error(`No ${at} in: ${text}`);
      const lines = text.slice(0, offset).split('\n');
      const column = (lines.at(-1)?.length ?? 0) + 1;
      const place = `${FILE}:${lines.length}:${column}`;
      return `${headline} at ${place} (expr 1)\n --> ${place}\n  |`;
    });
    const ok = diagnostics.length === 0;
    return JSON.stringify({ stage: 'check', ok, diagnostics });
  };
  return { check, texts };
};

test('an item that a refused impl can hide is not settled by silence', async () => {
  const { words, show, settle } = searchIn(
    `namespace app

struct Line { n: u64 }
struct Row { n: u64 }

fn Line.total(l: Line) -> u64 { l.n }

trait Sum { fn sum(x: Self) -> u64 }

impl Sum for Row { }

fn hidden(l: Line, r: Row) -> u64 { l.total() + r.sum() }

fn seen(l: Line) -> u64 { l.total() }
`,
    'app.Line.total',
  );
  const refused = {
    headline:
      '[contract] rejected type_mismatch: impl is missing required method `sum` of trait `app.Sum` (Sum_for_Row)',
    at: 'impl Sum',
  };
  const { check } = reportInTurn([
    [
      {
        headline:
          '[check] rejected dot_call: no method `.total` on `app.Line` (app.seen)',
        at: 'l.total',
        after: 'fn seen',
      },
      refused,
    ],
    [refused],
  ]);
  expect(await settle(check)).toBe(true);
  expect(show(words.used)).toEqual(['fn seen(l: Line) -> u64 { l.']);
  expect(show(words.open)).toEqual(['fn hidden(l: Line, r: Row) -> u64 { l.']);
});

const TWO_TOTALS = `namespace app

struct Line { n: u64 }
struct Row { n: u64 }

fn Line.total(l: Line) -> u64 { l.n }
fn Row.total(r: Row) -> u64 { r.n }

`;

test('a guess behind another error is no use', async () => {
  const { words, show, settle } = searchIn(
    `${TWO_TOTALS}fn f(ls: Vec<Line>, rs: Vec<Row>) -> u64 {
    let a = ls.map { x => x.total() }
    let b: u64 = "oops"
    let c = rs.map { x => x.total() }
    a.len() + b + c.len()
}
`,
    'app.Line.total',
  );
  const { check } = reportInTurn([
    [
      {
        headline:
          '[check] rejected dot_call: no method `.total` on `app.Line` (app.f)',
        at: 'x.total',
      },
    ],
    ...Array.from({ length: 5 }, () => [
      {
        headline:
          '[check] rejected type_mismatch: expected `u64`, found `str` (app.f)',
        at: '"oops"',
      },
    ]),
  ]);
  expect(await settle(check)).toBe(true);
  // The compiler had reported this one, and then came to the next error.
  expect(show(words.used)).toEqual(['let a = ls.map { x => x.']);
  expect(show(words.open)).toEqual(['let c = rs.map { x => x.']);
});

test('an error that a new name does not repair makes nothing else a use', async () => {
  const { words, show, settle } = searchIn(
    `${TWO_TOTALS}struct Foo { n: u64 }

fn f(q: Foo, r: Row, l: Line) -> u64 { q.total() + r.total() + l.total() }
`,
    'app.Line.total',
  );
  await settle((text) => {
    const name = /q\.(\w+)/.exec(text)?.[1] ?? '';
    return reportInTurn([
      [
        {
          headline: `[check] rejected dot_call: no method \`.${name}\` on \`app.Foo\` (app.f)`,
          at: 'q.',
          after: 'fn f',
        },
      ],
    ]).check(text);
  });
  expect(words.used.size).toBe(0);
  expect(show(words.open)).toHaveLength(3);
});

test('a variant without its dot is found in patterns', async () => {
  const { words, show, settle } = searchIn(
    `namespace app

struct Paid { n: u64 }

enum Status { Open, Paid(Paid) }

fn a(s: Status) -> u64 {
    match s {
        Paid(p) => p.n
        Open => 0
    }
}

fn b(s: Status) -> bool { s is Open | Paid(_) }

fn c(p: Paid) -> Status { .Paid(p) }
`,
    'app.Status#Paid',
  );
  const pattern =
    '[check] rejected unsupported_pattern: a bare `Paid` is no variant of the matched type; a lowercase name binds, or `_` matches anything';
  const { check, texts } = reportInTurn([
    [
      { headline: `${pattern} (app.a)`, at: 'match' },
      { headline: `${pattern} (app.b)`, at: 's is' },
      {
        headline:
          '[check] rejected unknown_field: no variant `Paid` on app.Status: it has `Open`, `BloodToolsRenamed` (app.c)',
        at: '.Paid',
        after: 'fn c',
      },
    ],
  ]);
  await settle(check);
  expect(texts.at(-1)).toContain('  BloodToolsRenamed(p) =>');
  expect(texts.at(-1)).toContain('Open | BloodToolsRenamed(_)');
  expect(show(words.used)).toEqual([
    '',
    'fn b(s: Status) -> bool { s is Open |',
    'fn c(p: Paid) -> Status { .',
  ]);
});

test('a pattern can mean a variant with the name of a type', () => {
  const { words, show } = searchIn(
    `namespace app

struct Paid { n: u64 }

enum Status { Open, Paid(Paid) }

fn a(s: Status) -> u64 { if s is Paid(p) { p.n } else { 0 } }

fn b(p: Paid) -> Status { .Paid(Paid { n: p.n }) }

fn c(n: u64) -> u64 { if n is Paid.LIMIT { 1 } else { 0 } }
`,
    'app.Paid',
  );
  expect(show(words.used)).toEqual([
    'enum Status { Open, Paid(',
    'fn b(p:',
    'fn b(p: Paid) -> Status { .Paid(',
    'fn c(n: u64) -> u64 { if n is',
  ]);
  expect(show(words.open)).toEqual(['fn a(s: Status) -> u64 { if s is']);
});

test('labels are found in all forms of a literal', async () => {
  const { words, show, settle } = searchIn(
    `namespace app

struct Pair<T> { r#type: T, other: u64 }

fn a() -> Pair<Vec<u64>> { Pair<Vec<u64>> { r#type: [], other: 1 } }

fn b() -> u64 { take(.{ r#type: 1, other: 2 }) }

fn c(r#type: u64) -> u64 { take(.{ r#type, other: 2 }) }

fn d(r#type: u64) -> Pair<u64> {
    Pair {
        r#type
        other: 2
    }
}

fn e(p: Pair<u64>) -> u64 { p.r#type }
`,
    'app.Pair#type',
  );
  const extra = '[check] rejected extra_struct_field: type';
  const { check, texts } = reportInTurn([
    [
      { headline: `${extra} (app.a)`, at: '[]' },
      { headline: `${extra} (app.b)`, at: '1, other', after: 'fn b' },
      { headline: `${extra} (app.c)`, at: 'r#type, other' },
      { headline: `${extra} (app.d)`, at: 'r#type\n' },
      {
        headline:
          '[check] rejected unknown_field: no `type` field on app.Pair: it has `blood_tools_renamed`, `other` (app.e)',
        at: 'p.r#type',
      },
    ],
  ]);
  await settle(check);
  expect(words.used.size).toBe(5);
  expect(words.open.size).toBe(0);
  const changed = texts.at(-1) ?? '';
  expect(changed).toContain('struct Pair<T> { blood_tools_renamed: T,');
  expect(changed).toContain('{ blood_tools_renamed: [], other');
  expect(changed).toContain('.{ blood_tools_renamed: r#type, other');
  expect(changed).toContain('        blood_tools_renamed: r#type\n');
  expect(changed).toContain('p.blood_tools_renamed }');
  expect(show(words.used)).toContain('fn e(p: Pair<u64>) -> u64 { p.r#');
});

test('an error with the old name at an unknown form is not kept back', async () => {
  const { words, settle } = searchIn(
    `namespace app

struct Line { count: u64 }

fn f(count: u64) -> u64 { count }
`,
    'app.Line#count',
  );
  const { check } = reportInTurn(
    Array.from({ length: 9 }, () => [
      {
        headline: '[check] rejected unknown_field: no `count` field (app.f)',
        at: 'fn f',
      },
    ]),
  );
  await settle(check);
  expect(words.used.size).toBe(0);
  expect(words.open.size).toBe(1);
});
