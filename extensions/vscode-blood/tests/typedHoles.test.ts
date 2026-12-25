import { describe, expect, test } from 'bun:test';

import { expressionStart, findUnits, splitStatements } from '../src/statements';
import {
  askAboutBinders,
  askAboutCursor,
  askAboutExpected,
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
    .at(line - 1)
    ?.trim() ?? '';

const nameQuestions = (marked: string, name: string): Question[] => {
  const { text, offset } = at(marked);
  return askAboutName(readSource(text), offset, name);
};

/** A whole question in one line, without what every question has. */
const flat = (question: Question | undefined): string =>
  (question?.textWith([]) ?? '')
    .replaceAll(/let blood_tools_types: .*? = \.None; /g, '')
    .replaceAll(/ let blood_tools_open = 0; /g, ' ')
    .replaceAll(/if true \{ blood_tools_open \} else \{ \S+ \}; /g, '')
    .replaceAll(/\$blood_tools_hole_\w+/g, '$rest')
    .replaceAll('blood_tools_', '')
    .replaceAll(/\s+/g, ' ')
    .trim();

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
    const pattern =
      'fn f(at: u64) {\n    match o { .Paid { |at: day } => day }\n}\n';
    expect(nameQuestions(pattern, 'at')).toEqual([]);
  });

  test.each([
    [
      'a match on a value with its own keyword',
      'match (try g()) { .Ok(v) => |v, .Err(_) => 0 }',
      'match (try g()) { .Ok(v) => { $hole; v }, .Err(_) => 0 }',
    ],
    [
      'a match with arguments on several lines',
      'match pick(\n1,\n2\n) { .Some(v) => |v, .None => 0 }',
      'match pick( 1, 2 ) { .Some(v) => { $hole; v }, .None => 0 }',
    ],
    [
      'a condition on several lines',
      'let v = 1\nif a &&\nb {\nlet |v = 2\nuse(v)\n}',
      'let v = 1 if a && b { let v = 2 $hole; use(v) }',
    ],
    [
      'a list of providers on several lines',
      'provide {\nA,\nB\n} {\nlet |v = 2\nuse(v)\n}',
      'provide { A, B } { let v = 2 $hole; use(v) }',
    ],
    [
      'a call with types before its body',
      'if g<A, B>(a) is .Less {\nlet |v = 2\nuse(v)\n}',
      'if g<A, B>(a) is .Less { let v = 2 $hole; use(v) }',
    ],
    [
      'the state of a loop',
      'let r = loop (|v = 0) {\nbreak v\n}',
      'let r = loop (v = 0) { $hole; break v }',
    ],
    [
      'a loop over a call with a closure',
      'for |v in xs.filter({ y => y > 1 }) {\nuse(v)\n}',
      'for v in xs.filter({ y => y > 1 }) { $hole; use(v) }',
    ],
    [
      'a loop over a pattern',
      'for Point { |v, y } in ps {\nuse(v)\n}',
      'for Point { v, y } in ps { $hole; use(v) }',
    ],
    [
      'a list with a loop',
      'let ys = [v + 1 for |v in xs]',
      'let ys = [({ $hole; v + 1 }) for v in xs]',
    ],
    [
      'a list with a loop, as its target',
      '|v = [x for x in xs].len()',
      '$hole; v = [x for x in xs].len()',
    ],
    [
      'a pattern in a value',
      'let done = o is .Some(|v) && v > 1',
      'let done = o is .Some(v) && ({ $hole; v }) > 1',
    ],
  ])('finds the place that sees the name: %s', (_, body, expected) => {
    const [question] = nameQuestions(`fn f() {\n${body}\n}`, 'v');
    expect(flat(question)).toBe(`fn f() { ${expected} }`);
  });

  test('goes into a closure that writes the type of its value', () => {
    const text =
      'fn f() {\ng(1, |y: A| -> Map<[u8; 4], B> {\nlet v = y\nv\n})\n}';
    const source = readSource(text);
    const [question] = askAboutName(source, text.indexOf('v ='), 'v');
    expect(flat(question)).toBe(
      'fn f() { g(1, |y: A| -> Map<[u8; 4], B> { let v = y $hole; v }) }',
    );
  });
});

test.each([
  ['fn total', 'shop.total'],
  ['fn Cup.fill', 'shop.Cup.fill'],
  ['fn str.shout', 'str.shout'],
  ['fn other.Cup.fill', 'other.Cup.fill'],
  ['fn low.fill', 'shop.low.fill'],
  [String.raw`test "says \"hi\" for $$5."`, 'shop.says "hi" for $5.'],
])('the compiler gets the name of `%s`', (heading, symbol) => {
  const source = readSource(
    `namespace shop\nstruct low { n: u64 }\nstruct other.Lid { n: u64 }\n${heading} {}\n`,
  );
  expect(source.units.map((unit) => unit.symbol)).toEqual([symbol]);
});

test('a test with providers has its own body', () => {
  const code = 'test "a" provide { Clock(7) } { use(1) }';
  const [unit] = findUnits(code);
  expect(code.slice(unit?.body.start, unit?.body.end)).toBe(' use(1) ');
});

const bodies = (code: string): string[] =>
  findUnits(code).map(({ body }) => code.slice(body.start, body.end).trim());

test('a function without a body leaves the next body alone', () => {
  expect(bodies('pub fn make()\npub fn good() { 1 }')).toEqual(['1']);
  expect(
    bodies('fn swap(a: u64) = @intrinsic("swap")\nfn next() { 2 }'),
  ).toEqual(['2']);
  expect(
    bodies('fn cut(n: u64, from: u64)\n  requires n <= from { 3 }'),
  ).toEqual(['3']);
  expect(bodies('fn put(s: str) from { s } { 4 }')).toEqual(['4']);
  expect(bodies('fn make() -> u64\n  requires 1 == 1\n{ 5 }')).toEqual(['5']);
});

test('a type at the end of a line ends a field, and its comma does not', () => {
  const code =
    'lines: Vec<Line>\nnote: str\nseen: Map<[u8; 4], u64>, count: u64';
  const fields = splitStatements(code, { start: 0, end: code.length }, ',;');
  expect(fields.map(({ start, end }) => code.slice(start, end))).toEqual([
    'lines: Vec<Line>',
    'note: str',
    'seen: Map<[u8; 4], u64>',
    'count: u64',
  ]);
});

test('parameters on lines of their own need no comma', () => {
  const code = 'a: u64\nmove b: Vec<u64>\nc: str';
  const parameters = splitStatements(code, { start: 0, end: code.length }, ',');
  expect(parameters).toHaveLength(3);
});

describe('the value before a dot', () => {
  test.each([
    ['let a = pair.1|.', 'pair.1'],
    ['let a = "a, b"|.', '"a, b"'],
    ['let a = g("x ${"y".len()} z"|.', '"x ${"y".len()} z"'],
    ['let a = "a".trim()|.', '"a".trim()'],
    [
      'let a = "x" + "${b + "y"} ${c("p", "q")}"|.',
      '"${b + "y"} ${c("p", "q")}"',
    ],
    ['let a = Map.new<[u8; 4], u64>()|.', 'Map.new<[u8; 4], u64>()'],
    ['let a = xs\n    |.', 'xs'],
    ['let a = xs\n    .map { x => x }\n    |.le', 'xs\n    .map { x => x }'],
    ['let a = xs // why\n    |.', 'xs'],
    ['match o {\n    .None => xs\n        |.\n}', 'xs'],
    ['match o {\n    .None => a\n    |.\n}', undefined],
    ['let a = xs\n    |.Some', undefined],
    ['let a = 1 +\n    |.', undefined],
  ])('%j', (marked, expected) => {
    const { text, offset } = at(marked);
    const { code } = readSource(text);
    const start = expressionStart(code, offset);
    const value =
      start === undefined
        ? undefined
        : text.slice(start, offset).replace(/\s*(?:\/\/.*)?\s*$/, '');
    expect(value).toBe(expected);
  });
});

const valueQuestions = (body: string): Question[] => {
  const { text, offset } = at(`fn f() {\n${body}\n}\nfn g() {}\n`);
  return askAboutExpression(readSource(text), offset);
};

const cursorQuestion = (body: string): string => {
  const { text, offset } = at(`fn f() {\n${body}\n}`);
  return flat(askAboutCursor(readSource(text), offset)[0]);
};

describe('a question about unfinished code', () => {
  test('replaces the statement and what follows in its block', () => {
    const [question] = valueQuestions('let n = xs.first()?|.\nn');
    expect(flat(question)).toBe(
      'fn f() { let value = xs.first()?; $hole $rest } fn g() {}',
    );
  });

  // The compiler refuses a function for these reasons before it answers.
  test.each([
    [
      'brackets that are still open',
      'for x in xs {\ng(x|.',
      'for x in xs { let value = x; $hole $rest } $rest',
    ],
    [
      'a match without all of its cases',
      'match o {\n.Some(v) => v|.\n}',
      'match o { .Some(v) if true => { let value = v; $hole } other => $rest } $rest',
    ],
    [
      'arms above that leave nothing for another',
      'match o {\n.None => 0,\n.Some(v) => v|.\n}',
      'match o { .Some(v) if true => { let value = v; $hole } other => $rest } $rest',
    ],
    [
      'an arm that covers everything',
      'match o {\n(v, w) => {\nv|.\n}\n}',
      'match o { (v, w) if true => { let value = v; $hole $rest } other => $rest } $rest',
    ],
    [
      'an arm for one of two literals',
      'match o {\ntrue => v|.\n}',
      'match o { true if true => { let value = v; $hole } other => $rest } $rest',
    ],
    [
      'an arm with a condition',
      'match o {\n.Some(v) if v > 1 => v|.\n}',
      'match o { .Some(v) if v > 1 => { let value = v; $hole } other => $rest } $rest',
    ],
    [
      'a try before the call that fails',
      'let a = try {\nxs|.\n} catch { NotFound {} => 0 }',
      'let a = { let value = xs; $hole $rest } $rest',
    ],
    [
      'a try after one that catches its own failure',
      'let a = try {\nlet b = try { g()? } catch { NotFound {} => 0 }\nxs|.\n} catch { NotFound {} => 0 }',
      'let a = { let b = try { g()? } catch { NotFound {} => 0 } let value = xs; $hole $rest } $rest',
    ],
    [
      'a try after one that passes its failure on',
      'let a = try {\nlet b = try { g()? } catch { _ => ? }\nxs|.\n} catch { NotFound {} => 0 }',
      'let a = try { let b = try { g()? } catch { _ => ? } let value = xs; $hole () } $rest',
    ],
    [
      'a try after the call that fails',
      'let a = try {\ng()?\nxs|.\n} catch { NotFound {} => 0 }',
      'let a = try { g()? let value = xs; $hole () } $rest',
    ],
    [
      'a loop, which ends only with `break`',
      'let a = loop {\nxs|.\n}',
      'let a = loop { let value = xs; $hole break $rest } $rest',
    ],
    [
      'a value from an `if` without its `else`',
      'let a: u64 = if b {\nxs|.\n}',
      'let a: u64 = if b { let value = xs; $hole $rest } else { $rest } $rest',
    ],
  ])('is accepted in spite of %s', (_, body, expected) => {
    expect(flat(valueQuestions(body).at(-1))).toBe(
      `fn f() { ${expected} } fn g() {}`,
    );
  });

  test('shares the type of a literal, because others may stay open', () => {
    for (const question of valueQuestions('let out = Vec.new()\nout|.')) {
      const text = question.textWith([]);
      expect(text).toStartWith('fn f() { let blood_tools_open = 0; ');
      expect(text).toMatch(
        /\$blood_tools_hole\s+if true \{ blood_tools_open \} else \{ \$\w+ \};/,
      );
    }
  });

  test('sees the statement above the cursor only when it is finished', () => {
    expect(cursorQuestion('let n = g()\n|\nn')).toBe(
      'fn f() { let n = g() $hole $rest }',
    );
    expect(cursorQuestion('let n =\n|\nn')).toBe('fn f() { $hole $rest }');
    expect(cursorQuestion('let n = g(a|)\nn')).toBe('fn f() { $hole $rest }');
  });

  test('about an expected type gives the block below a value', () => {
    const { text, offset } = at('fn f() {\nlet a: Kind = |.\n}');
    const range = { start: offset, end: offset + 1 };
    const cut = askAboutExpected(readSource(text), range).at(-1);
    expect(flat(cut)).toBe('fn f() { let a: Kind = ({ $hole }) $rest }');
  });

  test('is asked in an empty block too', () => {
    const { text, offset } = at('fn f(n: u64) {\n    |\n}\n');
    expect(show(askAboutCursor(readSource(text), offset)[0], 2)).toBe(
      '$blood_tools_hole',
    );
  });
});

// Reports of blood 0.0.20 for a function `checkout` of the package `shop`.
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

const local = (type: string) => ({ mode: 'move', name: 'x', type }) as const;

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
    const locals = [local('bool'), local('u64'), local('str')];
    expect(matchBinders(binders, locals)).toEqual(['u64', 'str']);
  });

  test('gives no type to a variable that has it written', () => {
    const { code, units } = readSource(
      'fn f() {\n    let x = a.trim()\n    let x: u64 = x.len()\n    x\n}',
    );
    const binders = units.flatMap((unit) =>
      findBinders(code, unit).flatMap((group) => group.binders),
    );
    expect(matchBinders(binders, [local('str'), local('u64')])).toEqual([
      'str',
      undefined,
    ]);
  });
});

test('a hint question does not part a condition from its braces', () => {
  const source = readSource('fn f() {\nlet v = g()\nif v\n{\nuse(v)\n}\n}');
  const edits = source.units.flatMap((unit) =>
    findBinders(source.code, unit).flatMap((group) => group.edits('h_0')),
  );
  expect(flat(askAboutBinders(source, edits))).toBe(
    'fn f() { let v = g() $h_0; if v { use(v) } }',
  );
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
      binders.flatMap(({ name, isTyped }) => (isTyped ? [] : [name])),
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
