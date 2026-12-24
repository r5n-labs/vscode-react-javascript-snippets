import { expect, test } from 'bun:test';

import { markedCode } from '../src/markedCode';
import { readSource } from '../src/typedHoles';

/** What an error at `at` is about, as text. */
const markedIn = (
  text: string,
  at: string,
  code: string,
  message = '',
): string | undefined => {
  const source = readSource(text);
  const found = markedCode(source, { code, message }, text.indexOf(at));
  return found && text.slice(found.start, found.end);
};

test('a call that can fail ends behind its arguments', () => {
  const raises = '`app.risky` raises `app.Oops`, which is not handled here';
  const failure = (text: string): string | undefined =>
    markedIn(text, 'risky', 'unhandled_failure', raises);

  expect(failure('let x = risky(one(2), 3) + 1')).toBe('risky(one(2), 3)');
  // Either of them can be the one.
  expect(failure('risky(1).risky(2)')).toBeUndefined();
});

test('a wrong member is found behind the value where the error starts', () => {
  const message = 'no `lefft` field on app.P: did you mean `left`?';
  const member = (text: string): string | undefined =>
    markedIn(text, 'p', 'unknown_field', message);

  expect(member('p.first(1).lefft + 1')).toBe('p.first(1).lefft');
  expect(member('p.lefft.size().lefft')).toBeUndefined();
});

test('only a whole value can be cloned or passed with `mut`', () => {
  expect(markedIn('grow(v)', 'v', 'convention_mismatch')).toBe('v');
  expect(markedIn('grow(v.top())', 'v', 'convention_mismatch')).toBeUndefined();
});

test('a number keeps its sign and its fraction', () => {
  expect(markedIn('let x = -1.5', '-', 'untyped_literal')).toBe('-1.5');
});
