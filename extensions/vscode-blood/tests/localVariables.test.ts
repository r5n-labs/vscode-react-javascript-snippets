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
      'a parameter with the name of its type',
      'fn f(‹str›: str) -> str {\n  let copy: str = ‹str›\n  let l = Line { text: ‹str› }\n  g(|a: u8, b: str| b.len(), ‹str›)\n}',
    ],
    [
      'a parameter with the name of a type in a list',
      'fn f(‹bool›: bool) -> bool {\n  let x: Vec<bool> = [‹bool›]\n  ‹bool› && x[0]\n}',
    ],
    [
      'a parameter with the name of a keyword',
      'fn f(r#‹if›: u64) -> u64 {\n  if r#‹if› > 0 { r#‹if› } else { 0 }\n}',
    ],
    [
      'a loop variable with the name of a keyword',
      'fn f(xs: Vec<u64>) -> u64 {\n  let n = 0u64\n  for r#‹in› in xs { n += r#‹in› }\n  n\n}',
    ],
    [
      'a variable of an arm that goes on after its block',
      'fn f(o: Option<u64>, v: u64) -> u64 {\n  match o { .Some(‹v›) => { ‹v› + 1 } + 2, .None => v }\n}',
    ],
    [
      'a parameter `r` beside one with `r#`',
      'fn f(‹r›: u64, r#type: u64) -> u64 { ‹r› + r#type }',
    ],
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
      'a closure parameter without braces after it',
      'fn f(xs: Vec<u64>, x: u64) -> Vec<u64> { let ys = xs.map(|‹x›| ‹x› + 1); ys.push(x); ys }',
    ],
    [
      'a parameter beside a closure without braces',
      'fn f(xs: Vec<u64>, ‹x›: u64) -> Vec<u64> { let ys = xs.map(|x| x + 1); ys.push(‹x›); ys }',
    ],
    [
      'a parameter of the second of two closures on lines of their own',
      'fn f(n: u64) -> u64 {\n  both(\n    |n| n + 1\n    |a, ‹n›| a\n      + ‹n›\n  ) + n\n}',
    ],
    [
      'a closure parameter on a line of its own',
      'fn f(n: u64) -> u64 {\n  both(|n| n, |\n    a: u64\n    ‹n›: u64\n  | { a + ‹n› }) + n\n}',
    ],
    [
      'a parameter of a closure after a call',
      'fn f(n: u64) -> u64 {\n  let r = twice() |‹n›: u64| ‹n› + 1\n  r + n\n}',
    ],
    [
      'a parameter of a closure with a comma in its result',
      'fn f(n: u64) -> u64 { run(|‹n›: u64| -> Result<u64, str> { .Ok(‹n› * 4) }) + n }',
    ],
    [
      'a parameter of a closure with a result on several lines',
      'fn f(n: u64) -> u64 {\n  run(|‹n›: u64| -> Result<\n    u64,\n    str,\n  > { .Ok(‹n› * 4) }) + n\n}',
    ],
    [
      'a parameter of a closure after a complete `if`',
      'fn f(n: u64) -> u64 { let r = if n > 1 { 1 } else { 2 } + last(n) |‹n›: u64| { ‹n› + 1 }; r + n }',
    ],
    [
      'a variable in a closure after a complete `match`',
      'fn f(n: u64) -> u64 { let r = match n { 1 => 1, _ => 2 } + last(n) |x: u64| -> u64 { let ‹n› = x; ‹n› + x }; r + n }',
    ],
    [
      'a parameter of a closure without bars after a complete `if`',
      'fn f(n: u64) -> u64 { let r = if n > 1 { 1 } else { 2 } + last(n) { ‹n› => ‹n› + 1 }; r + n }',
    ],
    [
      'a parameter of a closure with a loop',
      'fn f(n: u64) -> u64 { let s: u64 = 0; unit(|‹n›| for i in 0..‹n› { s += i + ‹n› }); s + n }',
    ],
    [
      'a variable in a bitwise or',
      'fn f(‹n›: u64, m: u64) -> u64 { twice(|x| x | ‹n›) + (‹n› | m | ‹n›) }',
    ],
    [
      'the variable of an arm and its condition',
      'fn f(o: Option<u64>, v: u64) -> u64 { match o { .Some(‹v›) if ‹v› > 2 => ‹v›, .Some(v) => { v + 1 }, .None => v } }',
    ],
    [
      'the variable of an arm with its condition on the next line',
      'fn f(o: Option<u64>, n: u64) -> u64 {\n  match o {\n    .Some(‹n›)\n      if ‹n› > 2 => ‹n›\n    _ => n\n  }\n}',
    ],
    [
      'the variable of an arm with an `if` at the end of a line',
      'fn f(o: Option<u64>, n: u64) -> u64 {\n  match o {\n    .Some(‹n›) if\n      ‹n› > 2 => ‹n›\n    _ => n\n  }\n}',
    ],
    [
      'the variable of an arm in a condition that goes on',
      'fn f(o: Option<u64>, v: u64) -> bool { match o { .Some(‹v›) => ‹v› > 1, _ => false } && v > 2 }',
    ],
    [
      'the variable of an arm after a `catch`',
      'fn f(v: u64) -> u64 { match try { g(v)? } catch { _ => Option<u64>.None } { .Some(‹v›) => ‹v›, _ => v } }',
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
      'the variable of a condition after a call with two types',
      'fn f(move o: Option<u64>, v: u64) -> bool { (first<u64, str>(move o, "a") is .Some(‹v›)) && ‹v› > 1 || v == 3 }',
    ],
    [
      'the variable of a condition before a call with two types',
      'fn f(move o: Option<u64>, p: Option<u64>, v: u64) -> u64 { if p is .Some(‹v›) && first<u64, str>(move o, "a") is .Some(_) { ‹v› } else { v } }',
    ],
    [
      'the variable of a condition with a block',
      'fn f(o: Option<u64>, v: u64) -> u64 { if o is .Some(‹v›) && { let k = ‹v›; k > 1 } { ‹v› } else { v } }',
    ],
    [
      'the variable of a condition in brackets after a complete `if`',
      'fn f(o: Option<u64>, a: bool, v: u64) -> bool { (if a { v > 3 } else { v > 4 } && o is .Some(‹v›) && ‹v› > 1) && ‹v› < 9 || v == 7 }',
    ],
    [
      'the variable of a pattern before a body on its own line',
      'fn f(s: Shape, x: u64) -> u64 {\n  if x > 3\n    && s is .Cut { ‹x› }\n  {\n    return ‹x›\n  }\n  x\n}',
    ],
    [
      'the variable of a condition with two patterns before a body on its own line',
      'fn f(s: Shape, o: Option<u64>, x: u64) -> u64 {\n  if o is .Some(‹x›) && s is .Cut { x: 1 } | .Dot { .. }\n  {\n    return ‹x›\n  }\n  x\n}',
    ],
    [
      'a variable after `||`',
      'fn f(o: Option<u64>, ‹v›: u64) -> bool { let ok = (o is .Some(v) && v > 1) || ‹v› == 3; ok }',
    ],
    [
      'the variable of a condition after `!(..) ||`',
      'fn f(o: Option<u64>, v: u64) -> u64 { if !(o is .Some(‹v›)) || ‹v› == 0 && ‹v› < 9 || ‹v› == 2 { v } else { v } }',
    ],
    [
      'a variable after `!(.. && ..) ||`',
      'fn f(o: Option<u64>, ‹v›: u64) -> bool { !(o is .Some(v) && v > 1) || ‹v› == 0 }',
    ],
    [
      'the variable of a condition beside `==`',
      'fn f(o: Option<u64>, v: u64) -> bool { o is .Some(‹v›) && 3 == ‹v› && ‹v› != 7 }',
    ],
    [
      'a variable after a condition that is compared',
      'fn f(o: Option<u64>, ‹v›: u64) -> bool { (o is .Some(v) && v > 1) == (‹v› > 2) && ‹v› > 3 }',
    ],
    [
      'a variable after a condition and a comma',
      'fn f(o: Option<u64>, ‹v›: u64) -> (bool, u64) { (o is .Some(v) && v > 1, ‹v›) }',
    ],
    [
      'a variable after a comma between comparisons without spaces',
      'fn f(o: Option<u64>, ‹v›: u64, w: u64) -> bool { small(o is .Some(v) && v<w, ‹v›>w) }',
    ],
    [
      'a variable on the line after a condition',
      'fn f(o: Option<u64>, ‹v›: u64) -> Flag {\n  Flag {\n    on: o is .Some(v) && v > 1\n    n: ‹v›\n  }\n}',
    ],
    [
      'a variable in the body after `a || b is ..`',
      'fn f(a: bool, o: Option<u64>, ‹v›: u64) -> u64 { if a || o is .Some(v) && v > 1 { ‹v› } else { ‹v› } }',
    ],
    [
      'a variable in an arm after a condition with `is`',
      'fn f(o: Option<u64>, n: u64, ‹v›: u64) -> u64 { match n { 1 if o is .Some(v) && v > 1 => ‹v›, _ => ‹v› } }',
    ],
    [
      'a variable in the arms of a condition',
      'fn f(o: Option<u64>, ‹v›: u64) -> u64 { match o is .Some(v) && v > 1 { true => ‹v›, _ => ‹v› + 1 } }',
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
      'the variable of a condition in a list',
      'fn f(os: Vec<Option<u64>>, v: u64) -> u64 { let xs = [‹v› + 1 for o in os if o is .Some(‹v›)]; xs.len() + v }',
    ],
    [
      'the inner one of two variables in a list',
      'fn f(vs: Vec<Option<u64>>) -> Vec<u64> { [‹v› for v in vs if v is .Some(‹v›)] }',
    ],
    [
      'the variable of a pattern with braces in a list',
      'fn f(ss: Vec<Shape>, x: u64) -> u64 { let xs = [‹x› for s in ss if s is .Cut { ‹x› }]; xs.len() + x }',
    ],
    [
      'the variable of a pattern with braces in a list on several lines',
      'fn f(ss: Vec<Shape>, k: u64, x: u64) -> Vec<u64> {\n  [\n    ‹x› + 1\n    for s in ss\n    if k > 1 && s is .Dot { ‹x›, .. }\n  ]\n}',
    ],
    [
      'a closure parameter in the condition of a list',
      'fn f(ns: Vec<u64>, k: u64) -> Vec<u64> { [n + k for n in ns if check { ‹k› => ‹k› > 1 }] }',
    ],
    [
      'a variable in the values of a list',
      'fn f(‹n›: u64) -> Vec<u64> { [n + 1 for n in upto(‹n›) { k => k + ‹n› }] }',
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
      'the result in a contract between pipes',
      'fn f(x: u64, n: u64) -> u64 ensures |‹n›| ‹n› >= 1 { x + n }',
    ],
    [
      'the result in a contract between pipes and in braces',
      'fn f(n: u64) -> u64 ensures |‹n›| { ‹n› > 0 } { n }',
    ],
    [
      'the variable of a condition in a contract',
      'fn f(o: Option<u64>, v: u64) -> u64 requires o is .Some(‹v›) && ‹v› > 0 { v }',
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
  ['a type between pipes', 'fn f() { let g: (|‹u64›| -> u64) = h }', 'u64'],
  [
    'a type between pipes before one with a comma',
    'fn f() { let g: (|‹u64›| -> Result<u64, str>) = h }',
    'u64',
  ],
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
