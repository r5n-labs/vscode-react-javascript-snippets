import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import manifest from '../package.json';
import { isSearchReliable, parseLintReport } from '../src/lintFindings';

type Problem = {
  readonly place: string;
  readonly code: string | undefined;
  readonly severity: string | undefined;
  readonly message: string | undefined;
};

/** Text captured from blood, piped and in an 80 column terminal. */
const read = (path: string): Promise<string> =>
  Bun.file(join(import.meta.dir, 'fixtures', 'lint', path)).text();

/** Applies a contributed matcher to each line, as VS Code does. */
const match = (matcherName: string, output: string): Problem[] => {
  const { problemMatchers, problemPatterns } = manifest.contributes;
  const matcher = problemMatchers.find(({ name }) => name === matcherName);
  const pattern = problemPatterns.find(
    ({ name }) => `$${name}` === matcher?.pattern,
  );
  if (!matcher || !pattern) throw new Error(`no matcher ${matcherName}`);

  const expression = new RegExp(pattern.regexp);
  return output.split(/\r?\n/).flatMap((text) => {
    const groups = expression.exec(text);
    if (!groups) return [];
    return [
      {
        place: [pattern.file, pattern.line, pattern.column]
          .map((group) => groups[group])
          .join(':'),
        code: groups[pattern.code],
        severity: pattern.severity ? groups[pattern.severity] : undefined,
        message: groups[pattern.message],
      },
    ];
  });
};

describe('$blood', () => {
  test.each(['errors.terminal.txt', 'errors.piped.txt'])(
    'reads each error once from %s',
    async (file) => {
      const problems = match('blood', await read(file));
      expect(problems.map(({ place, code }) => [place, code])).toEqual([
        ['main.blood:7:57', 'use_after_move'],
        ['main.blood:5:23', 'type_mismatch'],
        ['main.blood:11:37', 'unknown_field'],
      ]);
      expect(problems[1]?.message).toBe(
        'expected `str`, found `u64` (app.two)',
      );
    },
  );

  test('reads an error about a whole definition', () => {
    const [problem] = match(
      'blood',
      '[contract] rejected invalid_copy: field `x` holds text, which never copies (P) (in c.blood:16:1)',
    );
    expect(problem).toMatchObject({
      place: 'c.blood:16:1',
      code: 'invalid_copy',
      message: 'field `x` holds text, which never copies (P)',
    });
  });

  test('uses the last location of a message that names several', async () => {
    const [problem, ...others] = match(
      'blood',
      await read('errors.duplicate.txt'),
    );
    expect(others).toEqual([]);
    expect(problem?.place).toBe('lib.blood:5:1');
    expect(problem?.message).toStartWith('lib.twice (first declared at');
  });

  test('reads the first error of a refused test run too', async () => {
    const problems = match('blood', await read('errors.test.txt'));
    expect(problems.map(({ place }) => place)).toEqual([
      'sub/deep/bad.blood:7:27',
      'sub/deep/bad.blood:9:24',
    ]);
  });

  test('reads the error of a test that does not compile', () => {
    const [problem] = match(
      'blood',
      'refused shop.adds: prices: [check] rejected type_mismatch: expected `str`, found `u64` (shop.adds) at lib.blood:7:40 (expr 1)',
    );
    expect(problem).toEqual({
      place: 'lib.blood:7:40',
      code: 'type_mismatch',
      severity: undefined,
      message: 'expected `str`, found `u64` (shop.adds)',
    });
  });

  test('ignores what the program itself prints', () => {
    expect(
      match(
        'blood',
        [
          '[info] server started at 12:30:45',
          '[info] connected to db at localhost:5432:1',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  test('reads other verdicts and trailing labels', () => {
    const [plain, labelled] = match(
      'blood',
      [
        '[lower] unsupported borrowed_view (app.main) at my app/a b.blood:2:3',
        '[check] rejected needs_row: missing (app.f) at a.blood:4:5 (expr 1): label: text',
        'error: [lower] rejected emit: program entry must return () or u8 (entry)',
        '[check] rejected cycle: no position (app.main)',
      ].join('\n'),
    );
    expect(plain?.place).toBe('my app/a b.blood:2:3');
    expect(plain?.message).toBe('unsupported borrowed_view (app.main)');
    expect(labelled?.place).toBe('a.blood:4:5');
  });
});

describe('$blood-lint', () => {
  test.each(['findings.terminal.txt', 'findings.piped.txt'])(
    'finds in %s exactly what the JSON gives a position',
    async (file) => {
      const report = parseLintReport(await read('findings.json'));
      if (report._tag !== 'Linted') throw new Error(report._tag);
      const expected = report.findings.flatMap(({ rule, severity, span }) =>
        span
          ? [
              [
                `${span.file}:${span.line}:${span.codePointColumn}`,
                rule,
                severity,
              ],
            ]
          : [],
      );

      const problems = match('blood-lint', await read(file));
      expect(
        problems.map(({ place, code, severity }) => [place, code, severity]),
      ).toEqual(expected);
      expect(problems[0]?.message).toStartWith('copy of `str` at its last use');
    },
  );

  test('ignores compiler errors', async () => {
    expect(match('blood-lint', await read('errors.terminal.txt'))).toEqual([]);
  });
});

test('a project above the opened folder has matchers for each depth', () => {
  const { problemMatchers } = manifest.contributes;
  for (const name of ['blood', 'blood-lint']) {
    expect(
      [1, 2, 3].map(
        (depth) =>
          problemMatchers.find((entry) => entry.name === `${name}-up${depth}`)
            ?.fileLocation,
      ),
    ).toEqual([
      ['relative', '${workspaceFolder}/..'],
      ['relative', '${workspaceFolder}/../..'],
      ['relative', '${workspaceFolder}/../../..'],
    ]);
  }
});

describe('isSearchReliable', () => {
  test('accepts a project that is alone in the folder', () => {
    const files = ['/w/app/main.blood', '/w/app/sub/text.blood'];
    expect(isSearchReliable('/w/app', files, files)).toBe(true);
  });

  test('refuses names that end like another file', () => {
    const app = ['/w/app/main.blood'];
    expect(
      isSearchReliable('/w/app', app, [...app, '/w/other/main.blood']),
    ).toBe(false);
    expect(
      isSearchReliable('/w/app', app, [...app, '/w/app/domain.blood']),
    ).toBe(false);
  });

  test('refuses files outside the folder, which a search never finds', () => {
    const inside = ['/w/one/main.blood'];
    const project = [...inside, '/w/two/main.blood'];
    expect(isSearchReliable('/w', project, inside)).toBe(false);
    // An error in /w/one/x.blood would open /w/one/deep/one/x.blood.
    expect(
      isSearchReliable('/w', ['/w/one/x.blood'], ['/w/one/deep/one/x.blood']),
    ).toBe(false);
  });
});
