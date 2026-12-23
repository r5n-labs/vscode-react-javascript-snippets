import { describe, expect, test } from 'bun:test';

import {
  canBeLocal,
  labelPlace,
  matchedValue,
  pathStart,
  variantEnd,
} from '../src/nameText';
import { readSource } from '../src/typedHoles';

/** The text without the mark `‸`, and the offset of the mark. */
const marked = (text: string) => {
  const offset = text.indexOf('‸');
  if (offset < 0) throw new Error(`No mark in: ${text}`);
  return { source: readSource(text.replace('‸', '')), offset };
};

const inFunction = (line: string): string =>
  `namespace app\n\nfn f(n: u64, line: Line) -> u64 {\n    ${line}\n}\n`;

describe('a name', () => {
  test.each([
    ['a function passed as a value', 'apply(4, ‸half)'],
    [
      'a function before a variable of its name',
      'let a = ‸half(n)\n    let half = a',
    ],
    ['a label', 'Line { half: 1 }.x + ‸half(n)'],
    ['a call in another call', 'sum(half(n), ‸half(n))'],
    ['a member', 'line.half + ‸half(n)'],
  ])('cannot be a variable: %s', (_, line) => {
    const { source, offset } = marked(inFunction(line));
    expect(canBeLocal(source, offset, 'half')).toBe(false);
  });

  test.each([
    ['let', 'let half = n\n    ‸half'],
    ['let of a pattern', 'let Line { count, half } = line\n    ‸half'],
    ['for', 'for half in items { ‸half }'],
    ['loop', 'loop (half = 0) { ‸half }'],
    ['is', 'if x is .Some(half) { ‸half }'],
    ['a match arm', 'match x {\n        .Some(half) => ‸half\n    }'],
    ['a lambda', 'items.map((a, half) => ‸half)'],
    ['a comprehension', '[‸half for half in items]'],
  ])('can be a variable after %s', (_, line) => {
    const { source, offset } = marked(inFunction(line));
    expect(canBeLocal(source, offset, 'half')).toBe(true);
  });

  test('can be a parameter', () => {
    const { source, offset } = marked(
      'namespace app\n\nfn f(mut half: u64) -> u64 { ‸half }\n',
    );
    expect(canBeLocal(source, offset, 'half')).toBe(true);
  });
});

/** The word before the end of the matched value. */
const valueOf = (line: string): string | undefined => {
  const { source, offset } = marked(inFunction(line));
  const value = matchedValue(source, offset);
  return value && 'end' in value
    ? source.code.slice(0, value.end).split(/\s/).at(-1)
    : undefined;
};

test('an arm on its own line needs no comma before it', () => {
  expect(valueOf('match mood {\n        .Calm => 1\n        ‸.\n    }')).toBe(
    'mood',
  );
  expect(valueOf('match mood {\n        .Calm => 1,\n        ‸.\n    }')).toBe(
    'mood',
  );
  // A variant can stand without its dot, and on a deeper line.
  expect(
    valueOf('match mood {\n        Calm => 1\n        ‸Angry\n    }'),
  ).toBe('mood');
  expect(
    valueOf('match mood {\n        .Calm => 1\n            ‸.Angry\n    }'),
  ).toBe('mood');
  // Here the dot continues the value of the arm.
  expect(
    valueOf('match mood {\n        .Calm => l.next()\n            ‸.\n    }'),
  ).toBe(undefined);
  expect(valueOf('match mood {\n        .Calm => n ‸.\n    }')).toBe(undefined);
});

test.each([
  ['let a: Token = ‸.Num(n) + 1', '.Num(n)'],
  ['let a: Token = ‸.Span { from: n, to: 2 }', '.Span { from: n, to: 2 }'],
  ['let a: Token = ‸.End', '.End'],
  ['if a == ‸.Num(3) { 1 } else { 2 }', '.Num(3)'],
  ['if a == ‸.End { 1 } else { 2 }', '.End'],
])('a variant ends after its values: %s', (line, value) => {
  const { source, offset } = marked(inFunction(line));
  const name =
    offset + (/^\.\w+/.exec(source.code.slice(offset))?.[0].length ?? 0);
  expect(source.code.slice(offset, variantEnd(source.code, offset, name))).toBe(
    value,
  );
});

const ownerIn = (text: string): string | undefined => {
  const { source, offset } = marked(text);
  const place = labelPlace(source, offset);
  if (place?._tag === 'Type') return place.path;
  return place?._tag === 'Variant'
    ? source.code.slice(place.dot, place.end)
    : place?._tag;
};

test.each([
  ['item.r#type', 'type', 'item.r#type'],
  ['app.half', 'half', 'app.half'],
  ['r#type', 'type', 'r#type'],
])('a path has its raw names: %s', (code, name, path) => {
  const start = code.length - name.length;
  expect(code.slice(pathStart(code, start))).toBe(path);
});

describe('the owner of the names before a colon', () => {
  test.each([
    ['a literal', inFunction('app.Line { ‸count: 1 }'), 'app.Line'],
    [
      'a constant',
      'namespace app\n\nconst A: Line = Line { ‸count: 1 }\n',
      'Line',
    ],
    ['a variant', inFunction('let a: Shape = .Rect { ‸w: 1 }'), '.Rect'],
    ['a type with arguments', inFunction('Pair<u64, str> { ‸a: 1 }'), 'Pair'],
    [
      'a type with nested arguments',
      inFunction('Pair<Vec<u64>> { ‸a: 1 }'),
      'Pair',
    ],
    ['a literal without a type', inFunction('take(.{ ‸a: 1 })'), '.'],
    ['named arguments', inFunction('open(1, ‸mode: 2)'), 'Call'],
  ])('is known in %s', (_, text, owner) => {
    expect(ownerIn(text)).toBe(owner);
  });

  // The braces after these are the body of the function.
  test.each([
    [
      'a variable',
      'namespace app\n\nfn f(n: u64) -> Line {\n    let ‸low: u64 = n\n}\n',
    ],
    ['a parameter', 'namespace app\n\nfn f(‸low: u64) -> Line { g(low) }\n'],
  ])('is no type for %s', (_, text) => {
    expect(ownerIn(text)).toBe(undefined);
  });
});
