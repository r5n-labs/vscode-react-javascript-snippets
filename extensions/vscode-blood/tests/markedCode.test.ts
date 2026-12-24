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
  expect(member('p.lefft + p.lefft')).toBe('p.lefft');
  expect(member('p.lefft.size().lefft')).toBeUndefined();
});

test('a wrong member is never one of another value in brackets', () => {
  const message = 'no `lefft` field on app.P: did you mean `left`?';
  const member = (text: string): string | undefined =>
    markedIn(text, 'p', 'unknown_field', message);

  for (const chain of [
    'p.wth(z.lefft,\n    2).lefft',
    'p.each { k => k + z.lefft +\n    1 }.lefft',
    'p\n    .lefft',
  ]) {
    expect(member(`${chain} + z.lefft`)).toBe(chain);
  }
  expect(member('p.wth(z.lefft,\n    2')).toBeUndefined();
});

test('only a whole value can be cloned or passed with `mut`', () => {
  expect(markedIn('grow(v)', 'v', 'convention_mismatch')).toBe('v');
  expect(markedIn('grow(v.top())', 'v', 'convention_mismatch')).toBeUndefined();
  expect(markedIn('grow(s[0].v)', 's', 'convention_mismatch')).toBe('s[0].v');
  expect(markedIn('[q]', 'q', 'moved_read_param')).toBe('q');
  // `q.clone()` would copy the whole value for one field.
  expect(markedIn('{ q\n  .name }', 'q', 'moved_read_param')).toBe(
    'q\n  .name',
  );
});

test('a number keeps its sign and its fraction', () => {
  expect(markedIn('let x = -1.5', '-', 'untyped_literal')).toBe('-1.5');
  expect(markedIn('let x = 1e+5', '1', 'untyped_literal')).toBe('1e+5');
  expect(markedIn('let x = 0x1e+5', '0', 'untyped_literal')).toBe('0x1e');
});
