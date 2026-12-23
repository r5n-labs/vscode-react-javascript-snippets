import { describe, expect, test } from 'bun:test';

import { createCompilerQuestions, newBudget } from '../src/askCompiler';
import { createHintCache } from '../src/hintCache';
import { askInCopies } from '../src/holeCopies';
import { hasAnswer } from '../src/repairs';
import { maskLiterals } from '../src/scan';
import {
  askAboutCursor,
  readHole,
  readSource,
  type Question,
  type Source,
} from '../src/typedHoles';
import { bindsName } from '../src/typeText';

type Texts = ReadonlyMap<string, string>;

const placeOf = (text: string, offset: number): string => {
  const lines = text.slice(0, offset).split('\n');
  return `${lines.length}:${(lines.at(-1)?.length ?? 0) + 1}`;
};

const openBracket = (code: string): number | undefined => {
  const open: number[] = [];
  for (const [offset, character] of [...code].entries()) {
    if ('([{'.includes(character)) open.push(offset);
    if (')]}'.includes(character)) open.pop();
  }
  return open.at(-1);
};

/** Why blood 0.0.20 cannot read a file: places with what it says there. */
const readingErrors = (text: string): [number, string][] => {
  // A string can have several lines, so an open one ends at the next quote.
  const quotes = [...text.matchAll(/"/g)];
  const last = quotes.at(-1)?.index;
  if (quotes.length % 2 === 1 && last !== undefined) {
    return [[last, 'unterminated_string: unterminated string']];
  }
  const open = openBracket(maskLiterals(text));
  if (open !== undefined) return [[open, 'unclosed_delimiter: unclosed']];
  // It goes on reading after half a declaration, up to a word of the next one.
  const next = /(?<=^pub fn\s+(?:pub )?)fn\b/m.exec(text)?.index;
  if (next !== undefined) return [[next, 'syntax_error: expected `(`']];
  // The same after `let k =`.
  const below = /(?<==\n\s*)let\b/.exec(text)?.index;
  if (below === undefined) return [];
  return [[below, 'syntax_error: `let` cannot start here']];
};

const loadErrors = (texts: Texts): string[] => {
  const codes = [...texts.values()].map(maskLiterals);
  const isDeclared = (name: string): boolean =>
    codes.some((code) => code.includes(`fn ${name}(`));
  return [...texts].flatMap(([file, text]) => {
    const unknown = [...text.matchAll(/\b(?:nothing|Nope)\b/g)];
    const calls = [...text.matchAll(/(?<== )(helper|below)\(/g)].filter(
      ([, name = '']) => !isDeclared(name),
    );
    const unreadable = readingErrors(text);
    const errors =
      unreadable.length > 0
        ? unreadable
        : [...unknown, ...calls].map(
            ({ index, 0: name }) => [index, `unbound_name: ${name}`] as const,
          );
    return errors.map(
      ([offset, error]) =>
        `[load] rejected ${error} (${file}) at ${file}:${placeOf(text, offset)}\n`,
    );
  });
};

/** The first error of a function, or the answer to its first hole. */
const checkUnits = (file: string, { text, units }: Source): string[] =>
  units.flatMap(({ start, end, body }) => {
    const code = text.slice(start, end);
    const hole = code.search(/\$blood_tools_(?!rest)/);
    const report = (at: number, error: string): string =>
      `[check] rejected ${error} (demo.f) at ${file}:${placeOf(text, start + at)} (expr 1)`;
    const needsClause = !/fails/.test(text.slice(start, body.start));
    const failing = needsClause ? code.indexOf('.get(0)?') : -1;
    const wrong = code.indexOf('wrong()');
    const errors = [
      {
        at: failing,
        error:
          "unhandled_failure: `std.NotFound` is not handled here — add `std.NotFound` to this function's `fails` clause",
      },
      { at: wrong, error: 'type_mismatch: expected `u64`, found `str`' },
    ].filter(({ at }) => at >= 0 && (hole < 0 || at < hole));
    const [first] = errors.toSorted((a, b) => a.at - b.at);
    if (first) return [report(first.at, first.error)];
    if (hole < 0) return [];
    const name = /\w+/.exec(code.slice(hole))?.[0];
    const locals = Array.from(
      code.slice(0, hole).matchAll(/\blet (\w+) = (std\.sys\.IpFamily)?/g),
      ([, local, type]) => `\n  move ${local} : ${type ?? `type_of.${local}`}`,
    ).join('');
    return [report(hole, `typed_hole: $${name} : ?0${locals}`)];
  });

/** Behaves like `blood check --json` for the few things that tests need. */
const fakeCheck = (texts: Texts, errorsAtOnce = 10): string => {
  const refused = loadErrors(texts).slice(0, errorsAtOnce);
  if (refused.length > 0) {
    return JSON.stringify({ stage: 'load', diagnostics: refused });
  }
  const diagnostics = [...texts].flatMap(([file, text]) =>
    checkUnits(file, readSource(text)),
  );
  return JSON.stringify({ stage: 'check', diagnostics });
};

const ASKED = 'a.blood';
const ASKED_TEXT = `namespace demo.a

fn before(x: u64) -> u64 {
    x
}

fn good(xs: Vec<u64>) -> u64 {
    let first = helper("a")
    let last = below("b")
    |last
}

fn after(x: u64) -> u64 {
    x
}
`;
const OTHER = `namespace demo.b

pub struct Item { size: u64 }

pub fn helper(s: str) -> u64 {
    let k = s.len()
    k
}

pub fn below(s: str) -> str { "c" }
`;

/**
 * Asks for the variables at `|`; `saved` is what the disk has. Another call can
 * have other texts, as when somebody goes on writing.
 */
const askAt = (
  firstMarked: string,
  firstOther: string,
  saved: string = firstOther,
  errorsAtOnce = 10,
): {
  readonly ask: (
    marked?: string,
    other?: string,
  ) => Promise<string | undefined>;
  readonly runs: () => number;
  /** The text of the other file in the last run. */
  readonly lastOther: () => string | undefined;
} => {
  const disk = new Map([
    ['b.blood', saved],
    [ASKED, firstMarked.replace('|', '')],
  ]);
  const questions = createCompilerQuestions(async (path) => disk.get(path));
  let runs = 0;
  let lastOther: string | undefined;
  return {
    runs: () => runs,
    lastOther: () => lastOther,
    ask: async (marked = firstMarked, other = firstOther) => {
      const text = marked.replace('|', '');
      const [question] = askAboutCursor(readSource(text), marked.indexOf('|'));
      if (!question) throw new Error('no question');
      return questions.ask(
        {
          path: ASKED,
          question,
          typeNames: [[]],
          openTexts: new Map([
            [ASKED, text],
            ['b.blood', other],
          ]),
          savedTexts: new Map(),
          check: async (texts) => {
            runs += 1;
            lastOther = texts.get('b.blood') ?? saved;
            return fakeCheck(new Map([...disk, ...texts]), errorsAtOnce);
          },
        },
        newBudget(),
      );
    },
  };
};

const namesIn = (report: string | undefined): string[] =>
  (readHole(report ?? '') ?? [])
    .filter(({ type }) => !type.includes('?'))
    .map(({ name }) => name);

type Sample = readonly [asked: string, other: string, saved: string];

const inAsked = (from: string, to: string): Sample => [
  ASKED_TEXT.replace(from, to),
  OTHER,
  OTHER,
];
/** Also on the disk, so that no better text of the file is left. */
const inOther = (from: string, to: string): Sample => {
  const text = OTHER.replace(from, to);
  return [ASKED_TEXT, text, text];
};
const inUnsaved = (from: string, to: string): Sample => [
  ASKED_TEXT,
  OTHER.replace(from, to),
  OTHER,
];
const FIRST = '    let first';
const above = (line: string): Sample => inAsked(FIRST, `    ${line}\n${FIRST}`);

describe('unfinished code does not hide an answer', () => {
  const BOTH = ['first', 'last'];
  test.each([
    ['nowhere', inOther('', ''), BOTH],
    ['an unknown name in another file', inOther('s.len()', 'nothing'), BOTH],
    ['an open bracket in another file', inOther('s.len()', 's.get('), BOTH],
    ['an open block in another file', inOther('    k\n', '    if k {\n'), BOTH],
    ['an open string in another file', inOther('s.len()', '"abc'), BOTH],
    ['an unknown type in a signature', inUnsaved('s: str', 's: Nope'), BOTH],
    ['an unknown type in a struct', inUnsaved('u64 }', 'Nope }'), BOTH],
    [
      'half a function',
      inOther('pub fn below', 'pub fn\n\npub fn below'),
      BOTH,
    ],
    ['half a function above', inAsked('fn good', 'pub fn\n\nfn good'), BOTH],
    ['an unknown type on the disk', inOther('u64 }', 'Nope }'), BOTH],
    ['an unknown name in the function above', inAsked('x\n', 'nothing'), BOTH],
    ['an open bracket in the function above', inAsked('x\n', 'x.f('), BOTH],
    ['an unknown name above', above('nothing'), BOTH],
    ['an unfinished line above', above('let k ='), BOTH],
    // What blood refused has no type, not that of a repair.
    ['a wrong value above', above('let k = wrong()'), BOTH],
    ['a missing clause', above('let k = xs.get(0)?'), ['k', ...BOTH]],
  ] as const)('%s', async (_name, [asked, other, saved], names) => {
    expect(namesIn(await askAt(asked, other, saved).ask())).toEqual([...names]);
  });

  test('the next question costs no further run', async () => {
    const asked = askAt(ASKED_TEXT, OTHER.replace('s.len()', 'nothing'));
    await asked.ask();
    const runs = asked.runs();
    expect(hasAnswer((await asked.ask()) ?? '')).toBe(true);
    expect(asked.runs()).toBe(runs + 1);
  });

  // Finished code begins with the same text as it had while it was open.
  test.each([
    ['a function', 'fn zz() -> u64 {\n', '    let k = 1\n    k\n}\n'],
    ['a function at the margin', 'fn zz() -> u64 {\n', 'let k = 1\nk\n}\n'],
    [
      'a string',
      'fn zz() -> u64 {\n    f("a\n',
      '    d")\n    let k = 1\n    k\n}\n',
    ],
  ])('%s that is finished after a repair', async (_name, start, rest) => {
    const inOne = askAt(`${ASKED_TEXT}\n${start}`, OTHER);
    expect(namesIn(await inOne.ask())).toEqual(BOTH);
    const last = `${ASKED_TEXT.replace('|', '')}\n${start}${rest}`;
    const at = last.lastIndexOf('}');
    const runs = inOne.runs();
    const answer = await inOne.ask(`${last.slice(0, at)}|${last.slice(at)}`);
    expect(namesIn(answer)).toEqual(['k']);
    expect(inOne.runs()).toBe(runs + 1);

    const inTwo = askAt(ASKED_TEXT, `${OTHER}\n${start}`);
    await inTwo.ask();
    const finished = `${OTHER}\n${start}${rest}`;
    expect(namesIn(await inTwo.ask(ASKED_TEXT, finished))).toEqual(BOTH);
    expect(inTwo.lastOther()).toBe(finished);
  });

  test('a refused declaration does not bring back others', async () => {
    const changed = OTHER.replace(
      's: str) -> str { "c" }',
      's: str) -> u8 { 3 }',
    );
    for (const struct of ['{ size: Nope }', '{ size: ']) {
      const text = changed.replace('{ size: u64 }', struct);
      const asked = askAt(ASKED_TEXT, text, OTHER);
      expect(namesIn(await asked.ask())).toEqual(BOTH);
      expect(asked.lastOther()).toContain('Item { size: u64 }');
      expect(asked.lastOther()).toContain('-> u8 { 3 }');
    }
  });

  test('a type from a repair is hidden, the same type of a user is not', async () => {
    const line = 'let ip = std.sys.IpFamily.V4';
    const right = askAt(above(line)[0], OTHER);
    expect(namesIn(await right.ask())).toEqual(['ip', ...BOTH]);
    const wrong = askAt(above(`${line}\n    let k = wrong()`)[0], OTHER);
    expect(namesIn(await wrong.ask())).toEqual(BOTH);
  });

  test('many errors need more than one question', async () => {
    const broken = Array.from(
      { length: 10 },
      (_, index) => `fn f${index}() -> u64 {\n    nothing\n}\n`,
    ).join('\n');
    // A syntax error hides those below it.
    const asked = askAt(ASKED_TEXT, `${OTHER}\n${broken}`, '', 1);
    expect(hasAnswer((await asked.ask()) ?? '')).toBe(false);
    expect(asked.runs()).toBe(newBudget().runs);
    expect(hasAnswer((await asked.ask()) ?? '')).toBe(true);
  });

  test('code that cannot be repaired ends the question', async () => {
    const asked = askAt(ASKED_TEXT.replace('demo.a', 'nothing'), OTHER);
    expect(hasAnswer((await asked.ask()) ?? '')).toBe(false);
    expect(asked.runs()).toBeLessThan(newBudget().runs);
  });
});

test('a type name that blood refuses costs only its list', async () => {
  const text = ASKED_TEXT.replace('|', '');
  const [question] = askAboutCursor(readSource(text), ASKED_TEXT.indexOf('|'));
  const questions = createCompilerQuestions(async () => undefined);
  const used: string[] = [];
  const ask = (): Promise<string | undefined> =>
    questions.ask(
      {
        path: ASKED,
        question: question as Question,
        typeNames: [['demo.a.Row', 'Nope'], ['demo.a.Row'], []],
        openTexts: new Map([
          [ASKED, text],
          ['b.blood', OTHER],
        ]),
        savedTexts: new Map(),
        check: async (texts) => {
          used.push(/<\((.*)\)>/.exec(texts.get(ASKED) ?? '')?.[1] ?? '');
          return fakeCheck(texts);
        },
      },
      newBudget(),
    );
  expect(hasAnswer((await ask()) ?? '')).toBe(true);
  expect(hasAnswer((await ask()) ?? '')).toBe(true);
  expect(used.map((names) => names.includes('Nope'))).toEqual([
    true,
    false,
    false,
  ]);
  expect(used.at(-1)).toContain('demo.a.Row');
});

const askAll = async (
  text: string,
  check: (texts: Texts, run: number) => string | undefined = (texts) =>
    fakeCheck(texts),
): Promise<{ readonly runs: number; readonly units: unknown[] }> => {
  const source = readSource(text);
  let runs = 0;
  const answers = await askInCopies(source, source.units, 16, async (q) => {
    runs += 1;
    return check(new Map([[ASKED, q.textWith([])]]), runs);
  });
  const units = source.units.map((unit) => {
    const found = answers.get(unit);
    if (!found) return undefined;
    const names = [...found.types]
      .toSorted(([a], [b]) => a - b)
      .map(([offset, type]) => {
        const name = /^\w+/.exec(text.slice(offset))?.[0];
        return type === `type_of.${name}` ? name : `${name}: ${type}`;
      });
    return [names.join(' '), found.isComplete];
  });
  return { runs, units };
};

describe('types of all variables', () => {
  const NESTED = `namespace demo.a

@export("f")
pub fn f(xs: Vec<u64>) -> u64 {
    let a = 1
    if a > 0 {
        let b = 2
        if b > 0 {
            let c = 3
            c
        }
    }
    a
}

test "sum" {
    let d = 4
    if d > 0 {
        let e = 5
        e
    }
}
`;
  const MEMBERS = `namespace demo.a

impl Shape for Square {
    fn area(s: Self) -> u64 {
        let a = 1
        if a > 0 {
            let b = 2
            b
        }
        a
    }
}
`;

  test('come from one run', async () => {
    expect(await askAll(NESTED)).toEqual({
      runs: 1,
      units: [
        ['a b c', true],
        ['d e', true],
      ],
    });
  });

  test('need more runs in an impl, which cannot have a member twice', async () => {
    expect(await askAll(MEMBERS)).toEqual({ runs: 2, units: [['a b', true]] });
  });

  test('of finished functions survive an interruption', async () => {
    const answers = await askAll(
      `${NESTED}\n${MEMBERS.slice(17)}`,
      (texts, run) => (run === 1 ? fakeCheck(texts) : undefined),
    );
    expect(answers.units).toEqual([['a b c', true], ['d e', true], undefined]);
  });

  test('are not asked for again when blood cannot read the project', async () => {
    const answers = await askAll(MEMBERS.replace('Self', 'Nope'));
    expect(answers).toEqual({ runs: 1, units: [['', false]] });
  });
});

const twoTests = (first: string, second: string): string =>
  `namespace demo.a\n\ntest "first" {\n    let result = ${first}\n}\n\ntest "second" {\n    let result = ${second}\n}\n`;

const members = (a: string, b: string): Source =>
  readSource(
    ['One', 'Two']
      .map(
        (name, index) =>
          `impl Shape for ${name} {\n    fn area(s: Self) -> u64 {\n        let result = ${[a, b][index]}\n    }\n}\n`,
      )
      .join('\n'),
  );

describe('hints', () => {
  const FILE = 'file:///a.blood';
  /** Stores an answer for the functions that have a type. */
  const store = (
    cache: ReturnType<typeof createHintCache>,
    source: Source,
    types: readonly (string | undefined)[],
  ): void => {
    cache.store(
      FILE,
      source,
      new Map(
        source.units.map((unit, index) => {
          const type = types[index];
          const offset = source.code.indexOf('result', unit.start);
          return [
            unit,
            {
              types: new Map(type === undefined ? [] : [[offset, type]]),
              isComplete: type !== undefined,
            },
          ];
        }),
      ),
    );
  };
  const shown = (
    cache: ReturnType<typeof createHintCache>,
    source: Source,
  ): (string | undefined)[] =>
    source.units.map((unit) => cache.typesOf(FILE, source, unit)[0]?.type);

  test('of one test never show in another', () => {
    const cache = createHintCache();
    store(cache, readSource(twoTests('1', 'wrong()')), ['u64', undefined]);
    expect(shown(cache, readSource(twoTests('1', 'wrong()')))).toEqual([
      'u64',
      undefined,
    ]);
    store(cache, readSource(twoTests('1', 'make()')), ['u64', 'Pair']);
    expect(shown(cache, readSource(twoTests('1 + 1', 'make()')))).toEqual([
      'u64',
      'Pair',
    ]);
    const third = readSource(
      `${twoTests('1', 'make()')}\ntest "third" {\n    let result = 5\n}\n`,
    );
    expect(shown(cache, third)).toEqual(['u64', 'Pair', undefined]);
  });

  test('of members with the same heading stay apart', () => {
    const cache = createHintCache();
    store(cache, members('1', '"a"'), ['u64', 'str']);
    expect(shown(cache, members('2', '"b"'))).toEqual(['u64', 'str']);
  });

  test('that blood refused are asked for again after a change', () => {
    const cache = createHintCache();
    const source = readSource(twoTests('1', 'make()'));
    const missing = (): number =>
      cache.missing(FILE, source, source.units).length;
    expect(missing()).toBe(2);
    store(cache, source, ['u64', undefined]);
    // Not before something changes, or the compiler would run all the time.
    expect(missing()).toBe(0);
    expect(cache.retryRefused()).toBe(true);
    expect(missing()).toBe(1);
    expect(cache.retryRefused()).toBe(false);
  });

  test('stay visible until the new ones are there', () => {
    const cache = createHintCache();
    const source = readSource(twoTests('1', 'make()'));
    store(cache, source, ['u64', 'Pair']);
    cache.forget();
    expect(cache.missing(FILE, source, source.units)).toHaveLength(2);
    expect(shown(cache, source)).toEqual(['u64', 'Pair']);
  });
});

describe('a name that can be a variable', () => {
  test.each([
    ['fn f(count: u64) {}', 'count'],
    ['let count = 1', 'count'],
    ['let count: u64 = 1', 'count'],
    ['let (a, count) = pair', 'count'],
    ['let Point { x, count } = p', 'count'],
    ['for count in xs {}', 'count'],
    ['for (i, count) in xs {}', 'count'],
    ['loop (count = 0u64) {}', 'count'],
    ['xs.map { count => 1 }', 'count'],
    ['match x { .Some(count) => 1 }', 'count'],
    ['match x { .Some(mut count) => 1 }', 'count'],
    ['match x {\n  count if true => 1\n}', 'count'],
    // Words with a meaning of their own that blood accepts as names.
    ['let from = 1', 'from'],
    ['let (view, scope) = pair', 'scope'],
    ['let assert = 1', 'assert'],
    ['fn f(str: u64) {}', 'str'],
    ['let (u8, b) = pair', 'u8'],
    ['match x { .Some(bool) => 1 }', 'bool'],
  ])('%s', (code, name) => {
    expect(bindsName(code, name)).toBe(true);
  });

  test.each([
    ['let y: u64 = x', 'u64'],
    ['fn f(y: u64, z: str) {}', 'u64'],
    ['fn f(y: Map<str, u64>) {}', 'str'],
    ['if true { 1 }', 'true'],
    ['match x { .Some(return) => 1 }', 'return'],
    ['let n = helper(1)', 'helper'],
    ['if count == 1 { 1 }', 'count'],
    ['let n = cart.size', 'size'],
  ])('not in %s', (code, name) => {
    expect(bindsName(code, name)).toBe(false);
  });
});
