import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import {
  createRangeMover,
  indexDeclarations,
  parseLintReport,
  scanQualifiedDeclarations,
  spanRange,
  type LintFinding,
  type TextRange,
} from '../src/lintFindings';

/** Output of blood 0.0.20 for the project in fixtures/lint/project. */
const FIXTURES = join(import.meta.dir, 'fixtures', 'lint');
const SOURCES = ['main.blood', 'names.blood', 'sub/text.blood'] as const;

const read = (path: string): Promise<string> =>
  Bun.file(join(FIXTURES, path)).text();

const readFindings = async (): Promise<readonly LintFinding[]> => {
  const report = parseLintReport(await read('findings.json'));
  if (report._tag !== 'Linted') throw new Error(`unexpected ${report._tag}`);
  return report.findings;
};

const textAt = (text: string, range: TextRange): string => {
  const lines = text.split('\n').slice(range.startLine, range.endLine + 1);
  const last = lines.length - 1;
  lines[last] = (lines[last] ?? '').slice(0, range.endColumn);
  lines[0] = (lines[0] ?? '').slice(range.startColumn);
  return lines.join('\n');
};

const line = (startLine: number): TextRange => ({
  startLine,
  startColumn: 2,
  endLine: startLine,
  endColumn: 5,
});

describe('parseLintReport', () => {
  test('tells a project with errors from unusable output', async () => {
    expect(parseLintReport(await read('refused.json'))).toEqual({
      _tag: 'Refused',
      reason: 'errors at stage check',
      errors: [
        expect.stringContaining('rejected use_after_move'),
        expect.stringContaining('rejected type_mismatch'),
        expect.stringContaining('rejected unknown_field'),
      ],
    });
    expect(
      parseLintReport(
        '{"route":"query-v2","ok":false,"error":"workspace_refused","message":"/w/package.blood: 3:14: \'version\' wants a quoted string"}',
      ),
    ).toEqual({
      _tag: 'Refused',
      reason: "/w/package.blood: 3:14: 'version' wants a quoted string",
      errors: [],
    });
    expect(parseLintReport('')._tag).toBe('Unreadable');
    expect(parseLintReport('{"count":1}')._tag).toBe('Unreadable');
    expect(parseLintReport('{"findings":[{"rule":"x"}]}')._tag).toBe(
      'Unreadable',
    );
  });

  test('keeps severity, suggestion and rule of a finding', async () => {
    const [first] = await readFindings();
    expect(first).toEqual({
      rule: 'unmarked_copy',
      severity: 'advice',
      message:
        '`struct` holds only values that copy, and is not declared `@derive(Copy)`',
      suggestion:
        'add `@derive(Copy)` and its reads keep copying; left unmarked, a read will move it',
      definition: 'Pair',
      span: undefined,
      isFixable: true,
    });
  });
});

describe('spanRange', () => {
  test('covers the snippet blood reports, also after emoji and tabs', async () => {
    const text = await read('project/sub/text.blood');
    const spans = (await readFindings()).flatMap(({ span }) => span ?? []);

    expect(spans.map((span) => span.file)).toEqual(
      Array.from({ length: 5 }, () => 'sub/text.blood'),
    );
    expect(
      spans.map((span) => {
        const range = spanRange(text, span);
        return range && textAt(text, range);
      }),
    ).toEqual([
      'marker.clone()',
      '"🩸".clone()',
      '"abcd".clone()',
      'copy.clone()',
      '"x".clone()',
    ]);
  });

  test('follows a span over several lines', () => {
    const text = 'let ż = "🩸" + (\n  1\n)\n';
    const span = {
      file: 'a.blood',
      line: 1,
      codePointColumn: 9,
      byteLength: Buffer.byteLength('"🩸" + (\n  1\n)'),
    };
    const range = spanRange(text, span);
    expect(range && textAt(text, range)).toBe('"🩸" + (\n  1\n)');
  });

  test('gives up when the file became shorter', () => {
    const span = {
      file: 'a.blood',
      line: 1,
      codePointColumn: 1,
      byteLength: 40,
    };
    expect(spanRange('short\n', span)).toBeUndefined();
    expect(spanRange('short\n', { ...span, line: 9 })).toBeUndefined();
  });
});

describe('declarations', () => {
  test('locates every finding about a whole definition', async () => {
    const files = await Promise.all(
      SOURCES.map(async (file) => {
        const text = await read(`project/${file}`);
        return [file, scanQualifiedDeclarations(text)] as const;
      }),
    );
    const index = indexDeclarations(files);
    const placed = (await readFindings())
      .filter(({ span }) => !span)
      .map(({ definition }) => {
        const places = index.get(definition) ?? [];
        return [
          definition,
          ...places.map(({ file, range }) => `${file}:${range.startLine + 1}`),
        ];
      });

    expect(placed).toEqual([
      ['Pair', 'names.blood:2'],
      ['sample.left.Pair', 'names.blood:6'],
      ['sample.left.Pair.show', 'names.blood:8'],
      ['sample.right.Pair', 'names.blood:23'],
      ['sample.right.left.right "checks" nothing', 'names.blood:29'],
      ['sample.left.Hidden', 'names.blood:19'],
    ]);
  });

  test('marks the whole name of a method and keeps columns exact', () => {
    const text = '@inline  pub fn Pair.show(p: Pair) -> u64 { 1 }';
    const [method] = scanQualifiedDeclarations(text);
    expect(method?.name).toBe('Pair.show');
    expect(method && textAt(text, method.range)).toBe('Pair.show');
  });

  test('keeps both places when two packages share a private name', () => {
    const declared = scanQualifiedDeclarations('priv struct Pair { a: u64 }');
    const index = indexDeclarations([
      ['one/a.blood', declared],
      ['two/b.blood', declared],
    ]);
    expect(index.get('Pair')?.map(({ file }) => file)).toEqual([
      'one/a.blood',
      'two/b.blood',
    ]);
  });
});

describe('createRangeMover', () => {
  const saved = 'a\nb\nc\nd\n';

  test('moves a range below new lines and leaves one above them', () => {
    const move = createRangeMover(saved, 'a\nb\nnew\nnew\nc\nd\n');
    expect(move(line(3))).toEqual(line(5));
    expect(move(line(0))).toEqual(line(0));
  });

  test('drops a range on an edited or deleted line', () => {
    expect(createRangeMover(saved, 'a\nb!\nc\nd\n')(line(1))).toBeUndefined();
    const move = createRangeMover(saved, 'a\nc\nd\n');
    expect(move(line(1))).toBeUndefined();
    expect(move(line(2))).toEqual(line(1));
  });

  test('does not count repeated lines twice', () => {
    expect(createRangeMover('x\nx\nx\n', 'x\nx\n')(line(2))).toBeUndefined();
  });
});
