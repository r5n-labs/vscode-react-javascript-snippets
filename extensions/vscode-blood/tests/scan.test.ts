import { describe, expect, test } from 'bun:test';

import { matchesQualifiedName, scanDeclarations } from '../src/scan';

const names = (source: string): string[] =>
  scanDeclarations(source).map(({ kind, name }) => `${kind} ${name}`);

describe('scanDeclarations', () => {
  test('finds declarations with their exact position', () => {
    const source =
      'namespace demo\n\npub fn add(a: u64) -> u64 { a }\n\n  test "adds" { assert add(1) == 1 }\n';

    expect(scanDeclarations(source)).toEqual([
      { kind: 'fn', name: 'add', line: 2, startColumn: 7, endColumn: 10 },
      { kind: 'test', name: 'adds', line: 4, startColumn: 8, endColumn: 12 },
    ]);
  });

  test('ignores source text inside comments and strings', () => {
    const source = [
      '// test "commented" {}',
      'const A: str = """',
      'test "in a block string" {}',
      '"""',
      'const B: str = r#"',
      'test "in a raw string" {}',
      '"#',
      'const C: str = "',
      'test \\"in a string\\" {}"',
      'test "real" {}',
    ].join('\n');

    expect(names(source)).toEqual([
      'const A',
      'const B',
      'const C',
      'test real',
    ]);
  });

  test('ignores nested declarations and brace characters in literals', () => {
    const source = [
      "fn open() -> char { '{' }",
      'fn text() -> str { "}}{" }',
      'trait Shape {',
      '    fn area() -> u64',
      '}',
      'test "after" {}',
    ].join('\n');

    expect(names(source)).toEqual([
      'fn open',
      'fn text',
      'trait Shape',
      'test after',
    ]);
  });

  test('follows strings inside interpolation', () => {
    const source = [
      'test "first" {',
      '    let token = "${encode("{\\"alg\\":\\"none\\"")}.${body}."',
      '}',
      'test "second" {}',
    ].join('\n');

    expect(names(source)).toEqual(['test first', 'test second']);
  });

  test('finds declarations that follow an attribute on the same line', () => {
    expect(
      names('@repr(C) pub struct Point { x: u64 }\n@serial test "slow" {}'),
    ).toEqual(['struct Point', 'test slow']);
  });

  test('resolves escapes in test names', () => {
    expect(names(String.raw`test "says \"hi\" \u{41} $$5" {}`)).toEqual([
      'test says "hi" A $5',
    ]);
  });
});

test('matchesQualifiedName accepts the bare and the qualified form', () => {
  expect(matchesQualifiedName('adds', 'adds')).toBe(true);
  expect(matchesQualifiedName('demo.math.adds', 'adds')).toBe(true);
  expect(matchesQualifiedName('demo.adds', 'dds')).toBe(false);
});
