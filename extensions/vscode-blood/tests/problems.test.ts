import { describe, expect, test } from 'bun:test';

import {
  addDerive,
  allowRule,
  fixesForError,
  fixesForLint,
  type FixEdit,
} from '../src/fixes';
import {
  explain,
  focusLint,
  narrow,
  parseCheckErrors,
  parseManifestError,
} from '../src/problems';
import { findDeclarations } from '../src/symbols';
import { readSource } from '../src/typedHoles';

/** `«...»` marks what blood 0.0.20 reported for the code. */
const marked = (
  code: string,
): { text: string; range: { start: number; end: number } } => ({
  text: code.replace(/[«»]/g, ''),
  range: { start: code.indexOf('«'), end: code.indexOf('»') - 1 },
});

const apply = (text: string, edits: readonly FixEdit[]): string =>
  edits
    .toSorted((a, b) => b.start - a.start)
    .reduce(
      (result, { start, end, text: added }) =>
        result.slice(0, start) + added + result.slice(end),
      text,
    );

describe('the text of an error', () => {
  test('is shown once, without its code', () => {
    const text = 'no `yy` field on p1.P: it has `x`';
    expect(
      explain(
        'unknown_field',
        `rejected unknown_field: ${text}\nhint: ${text}`,
      ),
    ).toEqual({ message: text, notes: [] });
  });

  test('keeps a hint that says more', () => {
    expect(
      explain(
        'trait_impl',
        'rejected trait_impl: no impl of `std.Show` for `p1.P`\nhint: add `@derive(std.Show)` on `p1.P`',
      ).message,
    ).toBe(
      'no impl of `std.Show` for `p1.P`\nhint: add `@derive(std.Show)` on `p1.P`',
    );
  });

  test('is explained where blood gives only a name or nothing', () => {
    expect(explain('provider_cycle', 'rejected provider_cycle').message).toBe(
      'These providers need each other: remove the cycle.',
    );
    expect(
      explain('missing_struct_field', 'rejected missing_struct_field: y')
        .message,
    ).toContain('`y` is missing');
    expect(
      explain(
        'literal_out_of_range',
        "rejected literal_out_of_range\nhint: the literal is outside its type's range",
      ).message,
    ).toBe("the literal is outside its type's range");
    expect(
      explain(
        'service_wiring',
        'rejected service_wiring: a\nhint: add `needs { std.sys.Clock }`',
      ).message,
    ).toBe(
      '`a` uses a service that it does not hold.\nhint: add `needs { std.sys.Clock }`',
    );
    expect(
      explain('sealed_field_read', 'rejected sealed_field_read: left').message,
    ).toBe(
      'The field `left` is private in another package: read it with a public function of its type.',
    );
    expect(
      explain('privacy_violation', 'rejected privacy_violation: Ring').message,
    ).toContain('can build or match `Ring`');
    expect(
      explain(
        'privacy_violation',
        'rejected privacy_violation: priv struct literal',
      ).message,
    ).toContain('has a private field');
    expect(
      explain('invalid_operator', 'rejected invalid_operator: found `s.P`')
        .message,
    ).toContain('`@derive(Ord)`');
    expect(
      explain('invalid_operator', 'rejected invalid_operator: found `str`')
        .message,
    ).not.toContain('@derive');
  });

  test('gives its notes as places', () => {
    const { message, notes } = explain(
      'use_after_move',
      'rejected use_after_move: use of moved value `s`\nnote: `s` moved here: at lib/main.blood:6:22 (expr 5)',
    );
    expect(message).toBe('use of moved value `s`');
    expect(notes).toEqual([
      { text: '`s` moved here', file: 'lib/main.blood', line: 5, column: 21 },
    ]);
  });
});

test.each([
  [
    'type_mismatch',
    'expected `str`',
    'fn f() -> str {\n    «let n: u64 = 3\n    n\n»}',
    'n',
  ],
  ['unknown_field', 'no `yy` field on P', 'fn f(p: P) -> u64 { «p.yy» }', 'yy'],
  [
    'extra_struct_field',
    'no field `zz`',
    'fn f() -> P { P { zz: «1» } }',
    'zz',
  ],
  [
    'provider_cycle',
    '',
    'fn f() { «provide { LA, LB } { g() }» }',
    'provide { LA, LB }',
  ],
  [
    'unreachable_match_arm',
    '',
    'fn f() { match m { .A => 1, .A => «3» } }',
    '.A => 3',
  ],
  ['linear_not_consumed', 'linear value `h`', 'fn f() { let h = «mk()» }', 'h'],
  [
    'invalid_copy',
    'field `x` holds text',
    '«»@derive(Copy)\nstruct P { x: str }',
    'x',
  ],
  ['unterminated_string', '', 'fn f() -> str { «»"abc }\n', '"abc }'],
  [
    'refutable_let',
    '',
    'fn f() { «let .Some(x) = o; x » }',
    'let .Some(x) = o',
  ],
  ['dot_call', '', 'fn f() { «s.nope()» }', 's.nope()'],
])('%s underlines what it is about', (code, message, source, expected) => {
  const { text, range } = marked(source);
  const { start, end } = narrow(code, message, readSource(text), range);
  expect(text.slice(start, end)).toBe(expected);
});

// The compiler accepted the result of each of these fixes.
test.each([
  [
    'unbound_name',
    'Note is not bound; did you mean std.tape.Note?',
    'fn f(x: «Note») {}',
    'fn f(x: std.tape.Note) {}',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'fn f() -> u64 { «g()» }',
    'fn f() -> u64 fails { E } { g()? }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'fn f() -> u64 fails { D } { «g()» }',
    'fn f() -> u64 fails { D, E } { g()? }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'test "a" { «g()» }',
    'test "a" { g()? }',
  ],
  [
    'service_wiring',
    'hint: add `needs { std.sys.Clock }` after the return type',
    'fn f() -> u64 fails { E } { «g()» }',
    'fn f() -> u64 needs { std.sys.Clock } fails { E } { g() }',
  ],
  [
    'trait_impl',
    'hint: add `@derive(std.Show)` on `p.P`',
    '@derive(Copy)\nstruct P { x: u64 }\nfn f(p: P) { «show(p)» }',
    '@derive(Copy, std.Show)\nstruct P { x: u64 }\nfn f(p: P) { show(p) }',
  ],
  [
    'derive_attr',
    'remove Clone; types implement Clone',
    '@derive(«Clone»)\nstruct P { x: str }',
    'struct P { x: str }',
  ],
  [
    'derive_attr',
    'remove Clone; types implement Clone',
    '@derive(Copy, «Clone»)\nstruct P { x: u64 }',
    '@derive(Copy)\nstruct P { x: u64 }',
  ],
  [
    'convention_mismatch',
    'the callee writes it: write `mut` at the call',
    'fn f() { g(«v») }',
    'fn f() { g(mut v) }',
  ],
  [
    'syntax_error',
    'Blood has no `as` cast operator; use `.to_u32()` instead',
    'fn f(x: u64) -> u32 { x «as» u32 }',
    'fn f(x: u64) -> u32 { x.to_u32() }',
  ],
  [
    'unbound_name',
    'aera is not bound; did you mean p.area?',
    'fn f() -> u64 { «aera(3, 4)» }',
    'fn f() -> u64 { p.area(3, 4) }',
  ],
  [
    'unbound_name',
    'LIMTI is not bound; did you mean p.LIMIT?',
    'fn f() -> str { "to «$LIMTI» rows" }',
    'fn f() -> str { "to ${p.LIMIT} rows" }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'fn f() -> u64 {\n    «g(\n        1,\n    )»\n}',
    'fn f() -> u64 fails { E } {\n    g(\n        1,\n    )?\n}',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'fn f() -> u64 fails { p.E } { «g()» }',
    'fn f() -> u64 fails { p.E } { g()? }',
  ],
  [
    'unhandled_failure',
    '`std.Map.get` raises `std.NotFound`, which is not handled here',
    'fn f(m: Map<u64, u64>) -> u64 fails { NotFound } { «m.get(1)» }',
    'fn f(m: Map<u64, u64>) -> u64 fails { NotFound } { m.get(1)? }',
  ],
  // The entry in the list is the type of this file.
  [
    'unhandled_failure',
    '`std.Map.get` raises `std.NotFound`, which is not handled here',
    'struct NotFound {}\nfn f(m: Map<u64, u64>) -> u64 fails { NotFound } { «m.get(1)» }',
    'struct NotFound {}\nfn f(m: Map<u64, u64>) -> u64 fails { NotFound, std.NotFound } { m.get(1)? }',
  ],
  // Blood says that it is not listed, so `NotFound` comes from another file.
  [
    'unhandled_failure',
    '`std.NotFound` is not handled here',
    'fn f(m: Map<u64, u64>) -> u64 fails { NotFound } { «m.get(1)?» }',
    'fn f(m: Map<u64, u64>) -> u64 fails { NotFound, std.NotFound } { m.get(1)? }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, `p.G`, which is not handled here',
    'fn f() -> u64\n    fails {\n        D, // rare\n    }\n{\n    «g()»\n}',
    'fn f() -> u64\n    fails {\n        D, // rare\n        E, G,\n    }\n{\n    g()?\n}',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here — `try { ... }` only catches what `?` hands on',
    'fn f() -> u64 { try { «g()» } catch { E { .. } => 3 } }',
    'fn f() -> u64 { try { g()? } catch { E { .. } => 3 } }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'prop "a" (x: u64) { assert «g()» == x }',
    'prop "a" (x: u64) { assert g()? == x }',
  ],
  [
    'service_wiring',
    'hint: add `needs { std.sys.Clock }` after the return type',
    'layer L: A needs { std.sys.Fs, } {\n    fn a() -> u64 { «now()» }\n}',
    'layer L: A needs { std.sys.Fs, std.sys.Clock } {\n    fn a() -> u64 { now() }\n}',
  ],
  [
    'trait_impl',
    'hint: add `@derive(std.Show)` on `p.P`',
    '@derive(Copy,) struct P { x: u64 }\nfn f(p: P) { «show(p)» }',
    '@derive(Copy, std.Show) struct P { x: u64 }\nfn f(p: P) { show(p) }',
  ],
  [
    'convention_mismatch',
    'the callee writes it: write `mut` at the call',
    'fn f(mut v: V) { g(«move v») }',
    'fn f(mut v: V) { g(mut v) }',
  ],
  [
    'moved_read_param',
    'a read parameter cannot be moved',
    'fn f(s: str) -> P { P { «s» } }',
    'fn f(s: str) -> P { P { s: s.clone() } }',
  ],
])('%s has a fix: %s', (code, message, source, expected) => {
  const { text, range } = marked(`namespace p\n${source}`);
  const [fix] = fixesForError(readSource(text), {
    code,
    message,
    range,
    namespace: 'p',
    related: [],
  });
  expect(apply(text, fix?.edits ?? [])).toBe(`namespace p\n${expected}`);
});

// Each fix that comes to mind here is refused by blood, or changes the result.
test.each([
  [
    'unbound_name',
    'cout is not bound; did you mean std.Flags.count?',
    'fn f(count: u64) -> u64 { «cout» }',
  ],
  [
    'unhandled_failure',
    '`p.g` raises `p.E`, which is not handled here',
    'impl A for P {\n    fn a(p: P) -> u64 { «g()» }\n}',
  ],
  [
    'service_wiring',
    'hint: add `needs { std.sys.Clock }` after the return type',
    'impl A for P {\n    fn a(p: P) -> u64 { «now()» }\n}',
  ],
  [
    'convention_mismatch',
    'the callee writes it: write `mut` at the call',
    'fn f() { g(«make()») }',
  ],
  [
    'syntax_error',
    'Blood has no `as` cast operator; use `.to_i32()` instead',
    'fn f(x: i64) -> i32 { -x «as» i32 }',
  ],
])('%s has no fix where it would be wrong: %s', (code, message, source) => {
  const { text, range } = marked(`namespace p\n${source}`);
  expect(
    fixesForError(readSource(text), {
      code,
      message,
      range,
      namespace: 'p',
      related: [],
    }),
  ).toEqual([]);
});

test.each([
  [
    's',
    'let n = eat(move «s»); n + s.len()',
    'let n = eat(move s.clone()); n + s.len()',
  ],
  ['s', 'let u = P { «s» }; s.len()', 'let u = P { s: s.clone() }; s.len()'],
  ['s', 'let u = P { a: «s» }; s.len()', 'let u = P { a: s.clone() }; s.len()'],
  [
    'u`: its field `name',
    'let n = eat(«u.name»); u.name.len()',
    'let n = eat(u.name.clone()); u.name.len()',
  ],
])('the moved value `%s` is cloned in %s', (name, source, expected) => {
  const { text, range } = marked(`fn f() { ${source} }`);
  const message = `use of moved value \`${name}\`${name.includes(' ') ? ' was moved' : ' (moved at expr 5)'}`;
  const start = text.lastIndexOf('len') - 2;
  const [fix] = fixesForError(readSource(text), {
    code: 'use_after_move',
    message,
    range: { start, end: start + 1 },
    namespace: undefined,
    related: [range.start],
  });
  expect(apply(text, fix?.edits ?? [])).toBe(`fn f() { ${expected} }`);
});

test.each([
  ['fn f() { let v = make(); if x { g(«v») } }', true],
  ['fn f(mut v: V) { g(«v») }', true],
  ['fn f(v: V) { if x { let v = make(); v.len() }; g(«v») }', false],
  ['fn f(vs: W) { let v = make(); for v in vs { g(«v») } }', false],
  ['fn f(o: O) { let v = make(); match o { .Some(v) => g(«v») } }', false],
  ['fn f(p: V) { let v = p; g(«v») }', false],
])(
  '`mut` is preferred only for a variable of its own: %s',
  (code, expected) => {
    const { text, range } = marked(code);
    const [fix] = fixesForError(readSource(text), {
      code: 'convention_mismatch',
      message: 'the callee writes it: write `mut` at the call',
      range,
      namespace: undefined,
      related: [],
    });
    expect(fix?.isPreferred).toBe(expected);
  },
);

const fixed = (
  rule: string,
  message: string,
  source: string,
  isWhole = false,
): string | undefined => {
  const { text, range } = marked(source);
  const finding = {
    rule,
    message,
    severity: 'warning',
    definition: 'p.f',
    isFixable: true,
    span: isWhole
      ? undefined
      : { file: '', line: 1, codePointColumn: 1, byteLength: 1 },
  } as const;
  const code = readSource(text);
  const focused = focusLint(finding, code, range);
  const [fix] = fixesForLint(code, finding, range, focused);
  return fix && apply(text, fix.edits);
};

describe('a lint finding', () => {
  // Since 0.0.23 blood leaves this to the user and calls it not fixable.
  test.each([true, false])('about a copy, fixable: %p', (isFixable) => {
    const { text, range } = marked('pub struct «P» { x: u64 }');
    const code = readSource(text);
    const finding = {
      rule: 'unmarked_copy',
      message: '',
      severity: 'advice',
      definition: 'p.P',
      isFixable,
    } as const;
    const fixes = fixesForLint(code, finding, range, range);
    expect(fixes.map(({ title, isPreferred }) => [title, isPreferred])).toEqual(
      [['Add `@derive(Copy)`', isFixable]],
    );
    expect(apply(text, fixes[0]?.edits ?? [])).toBe(
      '@derive(Copy)\npub struct P { x: u64 }',
    );
  });

  test.each([
    [
      'needless_clone',
      'copy at its last use',
      'fn f() { let b = «a.clone()» }',
      'fn f() { let b = a }',
    ],
    [
      'needless_get_cloned',
      '',
      'fn f() { «m.get_cloned(k)» }',
      'fn f() { m.get_view(k) }',
    ],
    [
      'dead_provide_arena',
      '',
      'fn f() { «provide { std.mem.Arena } { x + 1 }» }',
      'fn f() { x + 1 }',
    ],
    [
      'dead_provide_arena',
      '',
      'fn f(x: u64) -> u64 { 10 - «provide { Arena } { x + 1 }» }',
      'fn f(x: u64) -> u64 { 10 - (x + 1) }',
    ],
    [
      'dead_provide_arena',
      '',
      'fn f(x: u64) -> u64 {\n    «provide { Arena } { let x = 5; g(x) }»\n    x\n}',
      'fn f(x: u64) -> u64 {\n    { let x = 5; g(x) }\n    x\n}',
    ],
    [
      'dead_provide_arena',
      '',
      'fn f(mut v: V) {\n    «provide { Arena } { defer v.push(2) }»\n    v.push(1)\n}',
      'fn f(mut v: V) {\n    { defer v.push(2) }\n    v.push(1)\n}',
    ],
    [
      'irrefutable_let_assert',
      '',
      'fn f() { «let assert W { v } = w; v » }',
      'fn f() { let W { v } = w; v  }',
    ],
    [
      'unused_closure_param',
      'closure parameter `b` is never read',
      'fn f() { g(«{ a, b => a }») }',
      'fn f() { g({ a, _b => a }) }',
    ],
    [
      'unused_local',
      'local binding `dead` is never read',
      'fn f() {\n    «let dead = 1\n    x\n»}',
      'fn f() {\n    let _dead = 1\n    x\n}',
    ],
  ])('%s has a fix', (rule, message, source, expected) => {
    expect(fixed(rule, message, source)).toBe(expected);
  });

  test('about a list in the header removes the entry', () => {
    const message = '`needs { std.sys.Fs }` is never used';
    expect(
      fixed(
        'unused_needs',
        message,
        'fn «f»() needs { std.sys.Fs } { 1 }',
        true,
      ),
    ).toBe('fn f() { 1 }');
    expect(
      fixed(
        'unused_needs',
        message,
        'fn «f»() needs { A, std.sys.Fs } { 1 }',
        true,
      ),
    ).toBe('fn f() needs { A } { 1 }');
  });

  test.each([
    [
      'unused_local',
      'local binding `a` is never read',
      'fn f() {\n    «let a = 0\n    a = 5\n»}',
    ],
    // The new name would hide what `_n` means here.
    [
      'unused_local',
      'local binding `n` is never read',
      'fn f(_n: u64) -> u64 { «let n = 7; _n» }',
    ],
    [
      'unused_local',
      'local binding `n` is never read',
      'fn f(_n: u64) -> str { «let n = 7; "$_n"» }',
    ],
    [
      'unused_closure_param',
      'closure parameter `k` is never read',
      'fn f(v: V, _k: u64) { v.map(«{ k => _k }») }',
    ],
    // The callee would write into `n` itself.
    ['needless_clone', '', 'fn f(mut n: V) { bump(mut «n.clone()») }'],
    // The other service can still be of use.
    [
      'dead_provide_arena',
      '',
      'fn f() -> u64 { «provide { Arena, L } { g() }» }',
    ],
    ['unused_pure_result', '', 'fn f(a: A) { match a { .B => «g()», } }'],
  ])('about %s has no fix where it would be wrong', (rule, message, source) => {
    expect(fixed(rule, message, source)).toBeUndefined();
  });

  test('leaves a failure in the header that another file may handle', () => {
    const message = '`fails { p.E }` is never raised';
    const source = 'fn «f»() -> u64 fails { E } { 1 }';
    expect(fixed('unused_fails', message, source, true)).toBeUndefined();
  });

  test('can be turned off in the settings', () => {
    expect(allowRule(undefined, 'x')).toBe(
      '{\n  "allow": [\n    "x"\n  ]\n}\n',
    );
    expect(
      JSON.parse(allowRule('{"lexicon":true,"allow":["a"]}', 'x') ?? ''),
    ).toEqual({ lexicon: true, allow: ['a', 'x'] });
    expect(allowRule('{"allow":["x"]}', 'x')).toBeUndefined();
    expect(allowRule('{ broken', 'x')).toBeUndefined();
  });
});

const add = (text: string): string => {
  const source = readSource(text);
  const [declaration] = findDeclarations(source);
  return declaration
    ? apply(text, [addDerive(source, declaration, 'Copy')])
    : '';
};

test('a derive joins the one that is there', () => {
  expect(add('/// Doc.\nstruct P {}')).toBe(
    '/// Doc.\n@derive(Copy)\nstruct P {}',
  );
  expect(add('@derive(Hash)\n@repr(C)\nstruct P {}')).toBe(
    '@derive(Hash, Copy)\n@repr(C)\nstruct P {}',
  );
});

test('errors of closed files come from the answer that refused a lint', () => {
  expect(
    parseCheckErrors([
      '[load] rejected syntax_error: expected `)` (a.blood) at a.blood:1:1\n --> a.blood:1:1',
      '[check] rejected type_mismatch: expected `str`, found `u64` (m1.c2) at lib/c.blood:4:22 (expr 0)\n --> lib/c.blood:4:22',
      '[contract] rejected invalid_copy: field `x` holds text (P) (in at/two (p) at/c.blood:16:1)',
      "[check] rejected literal_out_of_range (b.f) at v(1)/b.blood:3:20 (expr 0)\n --> v(1)/b.blood:3:20\n  |\n3 | pub fn f() -> u8 { 300 }\n  hint: the literal is outside its type's range",
      '[check] unsupported closure: a closure is second-class (such as `{ x => my_fn(x) }`) (r.g) at r.blood:4:45 (expr 1)\n --> r.blood:4:45',
    ]),
  ).toEqual([
    {
      code: 'type_mismatch',
      message: 'expected `str`, found `u64`',
      file: 'lib/c.blood',
      line: 3,
      column: 21,
    },
    {
      code: 'invalid_copy',
      message: 'field `x` holds text',
      file: 'at/two (p) at/c.blood',
      line: 15,
      column: 0,
    },
    {
      code: 'literal_out_of_range',
      message: "the literal is outside its type's range",
      file: 'v(1)/b.blood',
      line: 2,
      column: 19,
    },
    {
      code: 'unsupported:closure',
      message: 'a closure is second-class (such as `{ x => my_fn(x) }`)',
      file: 'r.blood',
      line: 3,
      column: 44,
    },
  ]);
});

test('errors in a manifest and in the lint settings get a place', () => {
  expect(
    parseManifestError("/w/package.blood: 1:28: no field 'nme'", () => ''),
  ).toMatchObject({ file: '/w/package.blood', line: 0, column: 27 });
  expect(
    parseManifestError(
      'unknown lint rule nope in /w/blood-lint.json',
      () => '{\n  "allow": ["a", "nope"]\n}',
    ),
  ).toMatchObject({ file: '/w/blood-lint.json', line: 1, column: 17 });
  expect(parseManifestError('manifest missing', () => '')).toBeUndefined();
});

test.each(['C:/w w/', 'C:\\w w\\'])('%s is a full path too', (folder) => {
  expect(
    parseManifestError(`${folder}package.blood: 1:28: no field`, () => ''),
  ).toMatchObject({ file: `${folder}package.blood`, line: 0, column: 27 });
  expect(
    parseManifestError(
      `unknown lint rule nope in ${folder}blood-lint.json`,
      () => '"nope"',
    ),
  ).toMatchObject({ file: `${folder}blood-lint.json`, line: 0, column: 0 });
});

const MANIFEST =
  '// greet\nPackage {\n    name: "app"\n    deps: [\n        Dep { name: "greet" }\n    ]\n}\n';

test.each<[string, object, 'lock' | 'fetch' | undefined]>([
  [
    'package.lock: external dependency needs blood pkg lock',
    { file: 'package.blood', line: 3, column: 4 },
    'lock',
  ],
  [
    'package.lock: `greet` exceeds its package.blood edge: the ref pin',
    { file: 'package.blood', line: 4, column: 20 },
    'lock',
  ],
  [
    'package.lock: greet (blake3:5b54): missing package provenance; run blood pkg fetch',
    { file: 'package.blood', line: 4, column: 20 },
    'fetch',
  ],
  // Another lock would name the same version.
  [
    'package.lock: `greet` exceeds its package.blood edge: the version floor',
    { file: 'package.blood', line: 4, column: 20 },
    undefined,
  ],
  // `blood pkg lock` cannot read such a file either.
  [
    'package.lock: 1:1: expected a constructor',
    { file: 'package.lock', line: 0, column: 0 },
    undefined,
  ],
  [
    "package.blood: dependency 'greet' is not a workspace member; add it to workspace.blood",
    { file: 'package.blood', line: 4, column: 20 },
    undefined,
  ],
])('%s has a place and names its command', (message, place, command) => {
  const error = parseManifestError(message, (file) =>
    file === 'package.blood' ? MANIFEST : undefined,
  );
  expect(error).toMatchObject(place);
  // The quick fix reads the command from the message.
  expect(/`blood pkg (\w+)`/.exec(error?.message ?? '')?.[1]).toBe(command);
});
