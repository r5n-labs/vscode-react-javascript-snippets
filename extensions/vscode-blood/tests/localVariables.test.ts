import { describe, expect, test } from 'bun:test';

import { findVariable, isShortField } from '../src/localVariables';
import { createSymbolTable } from '../src/symbols';
import { readSource } from '../src/typedHoles';

/** `‹x›` marks the places of one variable. The compiler has accepted each. */
const readMarked = (marked: string) => {
  const places: number[] = [];
  let text = '';
  for (const part of marked.split(/(?=[‹›])/)) {
    if (part.startsWith('‹')) places.push(text.length);
    text += part.replace(/^[‹›]/, '');
  }
  return { source: readSource(text), places };
};

const expectPlaces = (marked: string): void => {
  const { source, places } = readMarked(marked);
  for (const place of places) {
    const name = /^\w+/.exec(source.text.slice(place))?.[0] ?? '';
    expect(findVariable(source, place, name)?.places).toEqual(places);
  }
};

describe('finds the places of', () => {
  test.each([
    [
      'a parameter, up to the variable that hides it',
      'fn f(‹x›: u64) -> u64 {\n  let x = ‹x› + 1\n  x\n}',
    ],
    [
      'the variable that hides a parameter',
      'fn f(x: u64) -> u64 {\n  let ‹x› = x + 1\n  let y = if ‹x› > 2 { let x = 5; x } else { ‹x› }\n  ‹x› + y\n}',
    ],
    [
      'a variable in an inner block',
      'fn f(x: u64) -> u64 { let y = if x > 2 { let ‹x› = 5; ‹x› } else { x }; x + y }',
    ],
    [
      'a variable in text',
      'fn f(‹n›: u64) -> str { "n $‹n› ${‹n› + 1} $$n" } // n',
    ],
    ['a parameter with `r#`', 'fn f(r#‹type›: u64) -> str { "${r#‹type›}" }'],
    [
      'a closure parameter',
      'fn f(xs: Vec<u64>, x: u64) -> u64 { xs.filter { ‹x› => ‹x› > 2 }; x }',
    ],
    [
      'a variable that a closure uses',
      'fn f(xs: Vec<u64>, ‹n›: u64) -> u64 { xs.filter { x => x > ‹n› }; ‹n› }',
    ],
    [
      'a typed closure parameter',
      'fn f(b: u64) -> u64 { xs.sort { (a: b.T, ‹b›: T) -> Ordering => ‹b›.cmp(a) }; b }',
    ],
    [
      'a closure parameter between pipes',
      'fn f(b: u64) -> u64 { xs.sort_by(|a: str, ‹b›: str| -> std.Ordering { a.cmp(‹b›) }); b }',
    ],
    [
      'the variable of an arm and its condition',
      'fn f(o: Option<u64>, v: u64) -> u64 { match o { .Some(‹v›) if ‹v› > 2 => ‹v›, .Some(v) => { v + 1 }, .None => v } }',
    ],
    [
      'the one variable of two patterns',
      'fn f(t: W) -> u64 { match t { .A { ‹x› } | .B { ‹x› } => ‹x›, .C => 0 } }',
    ],
    [
      'a variable with a label in a pattern',
      'fn f(t: W) -> u64 { match t { .A { x: ‹z› } => ‹z›, .B { z: q } => q } }',
    ],
    [
      'the variable of a condition',
      'fn f(o: Option<u64>, v: u64) -> u64 { if o is .Some(‹v›) && ‹v› > 2 { ‹v› } else { v } }',
    ],
    [
      'a variable beside a condition',
      'fn f(o: Option<u64>, ‹v›: u64) -> u64 { if o is .Some(v) && v > 2 { v } else { ‹v› } }',
    ],
    [
      'the variable of a condition in brackets',
      'fn f(o: Option<u64>, v: u64) -> u64 { if (o is .Some(‹v›)) && ‹v› > 2 { return ‹v› }; v }',
    ],
    [
      'a variable after `||`',
      'fn f(o: Option<u64>, ‹v›: u64) -> bool { let ok = (o is .Some(v) && v > 1) || ‹v› == 3; ok }',
    ],
    [
      'a variable that `else` does not see',
      'fn f(o: Option<u64>, v: u64) -> u64 {\n  let .Some(‹v›) = o else { return v }\n  ‹v›\n}',
    ],
    [
      'the variable of a loop',
      'fn f(xs: Vec<u64>, x: u64) -> u64 { for ‹x› in xs.of(x) { sum += ‹x› }; x }',
    ],
    [
      'one of the variables of a loop',
      'fn f(i: u64) -> u64 { loop (‹i›: u64 = i, acc = 0) { if ‹i› == 3 { break acc }; continue(‹i› + 1, acc) } }',
    ],
    [
      'the variable of a list',
      'fn f(x: Vec<u64>) -> Vec<u64> { [‹x› + 1 for ‹x› in x if ‹x› > 1] }',
    ],
    [
      'one of two in a `let`',
      'fn f() -> u64 { let (‹a›, b) = g(a: 1); ‹a› + b }',
    ],
    [
      'a parameter in a contract',
      'fn f(‹w›: u64) -> u64\n  requires ‹w› > 0\n  ensures { r => r >= ‹w› }\n{ ‹w› }',
    ],
    [
      'the result in a contract',
      'fn f() -> u64 ensures { ‹r› => ‹r› > 1 } { 2 }',
    ],
    [
      'a parameter in its own type',
      'fn f<T>(x: T, ‹g›: T -> T from { ‹g› }) -> T { ‹g›(‹g›(x)) }',
    ],
    ['the seed of a test', 'test "x" (‹seed›: u64) { assert ‹seed› == 1 }'],
    [
      'a parameter in an `impl`',
      'impl A for B { fn a(x: B) -> u64 { x.n }\n fn b(‹x›: B) -> u64 { ‹x›.n } }',
    ],
    [
      'a parameter beside members, labels and types with its name',
      'fn f(‹shop›: u64) -> T { shop.Line { shop: ‹shop›, n: y.shop } }',
    ],
  ])('%s', (_, marked) => expectPlaces(marked));
});

test.each([
  ['a field', 'fn f(p: P) -> u64 { p.‹left› }', 'left'],
  ['a type in a `let`', 'fn f() { let a: Vec<‹str›> = [] }', 'str'],
  ['a function', 'fn f() -> u64 { ‹g›() }', 'g'],
  ['a keyword', 'fn f() { g({ ‹mut› w => w }) }', 'mut'],
  ['a variant without a dot', 'fn f(s: S) { match s { ‹Open› => 1 } }', 'Open'],
  ['a word in text', 'fn f(n: u64) -> str { "‹n›" }', 'n'],
  ['a label', 'fn f(n: u64) -> P { P { ‹n›: n } }', 'n'],
])('takes %s for no variable', (_, marked, name) => {
  const { source, places } = readMarked(marked);
  expect(findVariable(source, places[0] ?? 0, name)).toBeUndefined();
});

test('knows a parameter from a variable in the body', () => {
  const { source, places } = readMarked(
    'fn f(‹x›: u64) -> u64 { let ‹x› = ‹x›; ‹x› }',
  );
  const found = places.map(
    (place) => findVariable(source, place, 'x')?.isParameter,
  );
  expect(found).toEqual([true, false, true, false]);
});

test.each([
  ['fn f(‹n›: u64) -> P { P { ‹n› } }', [false, true]],
  [
    'fn f(o: O, ‹n›: u64) -> u64 { if o is .Open { ‹n› } else { ‹n› } }',
    [false, false, false],
  ],
  ['fn f(p: P) -> u64 { match p { .A { ‹n›, .. } => ‹n› } }', [true, false]],
])('knows a short label from a body in %s', (marked, expected) => {
  const { source, places } = readMarked(marked);
  const table = createSymbolTable([]);
  expect(places.map((place) => isShortField(source, place, table))).toEqual(
    expected,
  );
});
