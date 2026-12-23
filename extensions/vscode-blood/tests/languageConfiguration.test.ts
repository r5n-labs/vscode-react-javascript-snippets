import { expect, test } from 'bun:test';

import configuration from '../language-configuration.json';

const words = (text: string): string[] =>
  text.match(new RegExp(configuration.wordPattern, 'g')) ?? [];

const { increaseIndentPattern, decreaseIndentPattern, indentNextLinePattern } =
  configuration.indentationRules;

type EnterRule = {
  readonly beforeText: string;
  readonly afterText?: string;
  readonly action: { readonly indent: string };
};

/** What the first matching rule does on Enter. VS Code tries them in order. */
const actionOnEnter = (before: string, after = ''): string | undefined => {
  const rules: readonly EnterRule[] = configuration.onEnterRules;
  return rules.find(
    ({ beforeText, afterText = '' }) =>
      new RegExp(beforeText).test(before) && new RegExp(afterText).test(after),
  )?.action.indent;
};

test('a word is a whole name, raw name or number', () => {
  expect(words('let r#type = $name + item.count')).toEqual([
    'let',
    'r#type',
    'name',
    'item',
    'count',
  ]);
  expect(words('"${user.name}: $total"')).toEqual(['user', 'name', 'total']);
  expect(words('r#"raw"# r"raw"')).toEqual(['r', 'raw', 'r', 'raw']);
  expect(words('// zażółć jaźń')).toEqual(['zażółć', 'jaźń']);
});

test('numbers stay in one piece and ranges do not', () => {
  const numbers = '1_000u64 0xff_u8 0b1010 1.5 1.5e-3f64 2e+10 1_f32';

  expect(words(numbers)).toEqual(numbers.split(' '));
  expect(words('0..10 0xe+1 a-1 pair.0 x1.y')).toEqual(
    '0 10 0xe 1 a 1 pair 0 x1 y'.split(' '),
  );
});

test.each([
  'fn main() {',
  'let total = sum(',
  'let items = [',
  'items.each({ mut item =>',
  'rows.fold(0) { (sum, row) =>',
  'items.sort_by({ (a: u64, b: u64) -> std.Ordering =>',
  'items.each { bytes: [u8] => // note',
  'if open == \'{\' { // the brace is "{"',
  'let url = "https://example.com" + join(  ',
])('indents after %s', (line) => {
  expect(line).toMatch(new RegExp(increaseIndentPattern));
});

test.each([
  '/// struct Point {',
  'let a = 1 // see fn main() {',
  'let open = "{"',
  "let open = '['",
  'let quote = "\\"{"',
  'fn unit() {}',
  '.Some(n) => n,',
  '.Some(n) =>',
  '',
])('does not indent after %s', (line) => {
  expect(line).not.toMatch(new RegExp(increaseIndentPattern));
});

test('a closing bracket at the start of a line outdents it', () => {
  const pattern = new RegExp(decreaseIndentPattern);

  for (const line of ['}', '  })', ')', '    ],', '} else {']) {
    expect(line).toMatch(pattern);
  }
  for (const line of ['f(x)', '// }', 'x }']) expect(line).not.toMatch(pattern);
});

test('only the line after the arrow of a match arm is indented', () => {
  const pattern = new RegExp(indentNextLinePattern);

  for (const line of ['.Some(n) =>', '"a => b" => // note', '_ if n > 1 =>']) {
    expect(line).toMatch(pattern);
  }
  for (const line of ['.Some(n) => n,', '// n =>', 'let arrow = "=>"']) {
    expect(line).not.toMatch(pattern);
  }
});

test('Enter continues doc comments only', () => {
  expect(actionOnEnter('/// Adds two')).toBe('none');
  expect(actionOnEnter('    ///')).toBe('none');
  expect(actionOnEnter('// note')).toBeUndefined();
  expect(actionOnEnter('//// section ////')).toBeUndefined();
  expect(actionOnEnter('let a = 1 /// note')).toBeUndefined();
});

test.each([
  ['let doubled = items.map { x =>', '}'],
  ['rows.fold(0) { (sum, row) =>', ' }'],
  ['items.sort_by({ (a: u64, b: u64) -> std.Ordering =>', '})'],
])('Enter opens an indented line in %s%s', (before, after) => {
  expect(actionOnEnter(before, after)).toBe('indentOutdent');
  expect(actionOnEnter(before)).toBeUndefined();
});

test('region markers do not match prose', () => {
  const { start, end } = configuration.folding.markers;
  const isStart = (line: string): boolean => new RegExp(start).test(line);
  const isEnd = (line: string): boolean => new RegExp(end).test(line);

  expect(isStart('  // region Parsing')).toBe(true);
  expect(isStart('//#region')).toBe(true);
  expect(isEnd('// endregion')).toBe(true);
  expect(isStart('// endregion')).toBe(false);
  expect(isStart('// regions overlap')).toBe(false);
  expect(isStart('/// region entered once')).toBe(false);
  expect(isStart('let region = 1 // region')).toBe(false);
});
