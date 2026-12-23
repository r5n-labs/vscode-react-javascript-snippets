import { describe, expect, test } from 'bun:test';

import {
  askAboutCursor,
  askAboutExpression,
  askAboutName,
  findBinders,
  findTypes,
  matchBinders,
  readHole,
  readSource,
  readValue,
  typeNamesFor,
  type Question,
} from '../src/typedHoles';

/** `|` marks the place that a question is about. */
const at = (marked: string): { text: string; offset: number } => ({
  text: marked.replace('|', ''),
  offset: marked.indexOf('|'),
});

/** The changed line of a question, without the names of types. */
const show = (question: Question | undefined, line: number): string =>
  (question?.textWith([]) ?? '')
    .replaceAll(/let blood_tools_types: .*? = \.None; /g, '')
    .split('\n')
    [line - 1]?.trim() ?? '';

const nameQuestions = (marked: string, name: string): Question[] => {
  const { text, offset } = at(marked);
  return askAboutName(readSource(text), offset, name);
};

describe('a question about a name', () => {
  test('goes before the statement that uses it', () => {
    const [question] = nameQuestions(
      'namespace app\nfn f(xs: Vec<u64>) -> u64 {\n    let n = xs.len()\n    |n + 1\n}\n',
      'n',
    );
    expect(show(question, 4)).toBe('$blood_tools_hole; n + 1');
    expect(question?.symbol).toBe('app.f');
  });

  test('goes after the statement that declares it', () => {
    const [question] = nameQuestions(
      'fn f(x: u64) {\n    let |x = "a"\n    use(x)\n}\n',
      'x',
    );
    expect(show(question, 3)).toBe('$blood_tools_hole; use(x)');
  });

  test('goes into the closure, loop or match arm that binds it', () => {
    const closure = 'fn f() {\n    run(1, { |n => n + 1 })\n}\n';
    expect(show(nameQuestions(closure, 'n')[0], 2)).toBe(
      'run(1, { n => $blood_tools_hole; n + 1 })',
    );
    const loop = 'fn f() {\n    for |n in xs {\n        n\n    }\n}\n';
    expect(show(nameQuestions(loop, 'n')[0], 3)).toBe('$blood_tools_hole; n');
    const arm = 'fn f() {\n    match o {\n        .Some(v) => |v,\n    }\n}\n';
    expect(show(nameQuestions(arm, 'v')[0], 3)).toBe(
      '.Some(v) => { $blood_tools_hole; v },',
    );
  });

  test('takes the place of a name that the same statement binds', () => {
    const [question] = nameQuestions(
      'fn f(v: str) {\n    if o is .Some(v) && |v > 1 { v }\n}\n',
      'v',
    );
    expect(show(question, 2)).toBe(
      'if o is .Some(v) && ({ $blood_tools_hole; v }) > 1 { v }',
    );
  });

  test('is not asked about the label of a field or an argument', () => {
    expect(nameQuestions('fn f(at: u64) {\n    g(|at: 1)\n}\n', 'at')).toEqual(
      [],
    );
  });
});

describe('a question about unfinished code', () => {
  test('replaces the statement and what follows in its block', () => {
    const { text, offset } = at(
      'fn f(xs: Vec<u64>) -> u64 {\n    let n = xs.first()?|.\n    n\n}\n',
    );
    const [question] = askAboutExpression(readSource(text), offset);
    expect(show(question, 2)).toBe(
      'let blood_tools_value = xs.first()?; $blood_tools_hole',
    );
    expect(show(question, 3)).toBe('}');
  });

  test('closes what the code left open and keeps the next item', () => {
    const { text, offset } = at(
      'fn f() -> u64 {\n    for x in xs {\n        g(x|.\n}\n\nfn g(n: u64) {}\n',
    );
    const cut = askAboutExpression(readSource(text), offset).at(-1);
    const lines = cut?.textWith([]).split('\n') ?? [];
    expect(lines.filter((line) => line.startsWith('$'))).toHaveLength(1);
    expect(lines).toContain('fn g(n: u64) {}');
  });

  test('is asked in an empty block too', () => {
    const { text, offset } = at('fn f(n: u64) {\n    |\n}\n');
    expect(show(askAboutCursor(readSource(text), offset)[0], 2)).toBe(
      '$blood_tools_hole',
    );
  });
});

// Reports of blood 0.0.19 for a function `checkout` of the package `shop`.
const REPORT = JSON.stringify({
  stage: 'check',
  ok: false,
  diagnostics: [
    '[check] rejected type_mismatch: expected `str`, found `u64` (shop.other) at src/app.blood:9:5 (expr 1)',
    [
      '[check] rejected typed_hole: $blood_tools_hole : ?0',
      '  borrow keep : u64 -> bool',
      '  move pair : (u64, str)',
      '  move items : std.Vec<shop.model.Line>',
      '  move blood_tools_types : std.Option<(std.Vec<u8>, u8)>',
      '  move blood_tools_value : shop.model.Pair<u64, str> (shop.checkout) at src/app.blood:68:5 (expr 30)',
      '  --> src/app.blood:68:5',
    ].join('\n'),
  ],
});

describe('an answer', () => {
  test('lists the variables without the place of the hole', () => {
    expect(readHole(REPORT)).toEqual([
      { mode: 'borrow', name: 'keep', type: 'u64 -> bool' },
      { mode: 'move', name: 'pair', type: '(u64, str)' },
      { mode: 'move', name: 'items', type: 'std.Vec<shop.model.Line>' },
      {
        mode: 'move',
        name: 'blood_tools_value',
        type: 'shop.model.Pair<u64, str>',
      },
    ]);
    expect(readValue(readHole(REPORT) ?? [])).toBe('shop.model.Pair<u64, str>');
  });

  test('is missing when another error hides the hole', () => {
    expect(readHole('{"diagnostics":["[load] rejected syntax_error"]}')).toBe(
      undefined,
    );
    expect(readHole('error: not a report')).toBe(undefined);
  });

  test('gives each of two variables with one name its own type', () => {
    const binders = [
      { name: 'x', offset: 1 },
      { name: 'x', offset: 9 },
    ];
    const local = (type: string) =>
      ({ mode: 'move', name: 'x', type }) as const;
    expect(
      matchBinders(binders, [local('bool'), local('u64'), local('str')]),
    ).toEqual(['u64', 'str']);
  });
});

test('only variables without a written type get a hint', () => {
  const { code, units } = readSource(
    [
      'fn f(p: Pair) {',
      '    let a = 1',
      '    let b: u64 = 2',
      '    let Pair { left: c, right } = p',
      '    for (i, x) in xs { run { y => y } }',
      '    order.sort_by({ (m: u64, n: u64) -> std.Ordering => m.cmp(n) })',
      '}',
    ].join('\n'),
  );
  const names = units.flatMap((unit) =>
    findBinders(code, unit).flatMap(({ binders }) =>
      binders.map(({ name }) => name),
    ),
  );
  expect(names.toSorted()).toEqual(['a', 'c', 'i', 'right', 'x', 'y']);
});

test('a question names only the types that its file can use', () => {
  const model = readSource(
    'namespace shop.model\npub struct Line { n: u64 }\npriv struct Secret {}\nstruct Pair<A, B> { a: A, b: B }\nstruct Sorted<T: std.Ord> { t: T }\n',
  );
  const app = readSource('namespace shop\nfn main() {}\n');
  expect(typeNamesFor(app, findTypes(model))).toEqual([
    'shop.model.Line',
    'shop.model.Pair<u8, u8>',
  ]);
  expect(typeNamesFor(model, findTypes(model))).toEqual([
    'Line',
    'Secret',
    'Pair<u8, u8>',
  ]);
});
