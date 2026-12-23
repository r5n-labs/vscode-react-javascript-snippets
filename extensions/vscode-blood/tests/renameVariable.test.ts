import { expect, test } from 'bun:test';

import { findVariable } from '../src/localVariables';
import { parseCheck } from '../src/renameAnswers';
import { applyEdits, type Checked, type Definition } from '../src/renameParts';
import { renameVariable } from '../src/renameVariable';
import { createSymbolTable } from '../src/symbols';
import { readSource } from '../src/typedHoles';

const passed: Checked = { _tag: 'Passed' };
const refused = (diagnostic: string): Checked =>
  parseCheck(JSON.stringify({ ok: false, diagnostics: [diagnostic] }), '');
const definitions = (hash: string, file = 'a.blood'): Definition[] => [
  { name: 'app.f', file, hash },
];

/** Renames the first `name` after `before`, with these words of the compiler. */
const rename = async (
  text: string,
  before: string,
  newName: string,
  {
    checks = [passed, passed],
    meanings = ['same', 'same'],
    loaded = 'a.blood',
    places,
  }: {
    checks?: readonly Checked[];
    meanings?: readonly string[];
    loaded?: string;
    /** In place of those that the text shows. */
    places?: (found: readonly number[]) => readonly number[];
  } = {},
) => {
  const source = readSource(text);
  const selected = text.indexOf(before) + before.length;
  const name = /^\w+/.exec(text.slice(selected))?.[0] ?? '';
  const variable = findVariable(source, selected, name);
  if (!variable) throw new Error(`No variable after ${before}`);
  const checked: string[] = [];
  const hashes = [...meanings];
  const result = await renameVariable(
    { ...variable, places: places?.(variable.places) ?? variable.places },
    newName,
    {
      file: 'a.blood',
      selected,
      sources: new Map([['a.blood', source]]),
      table: createSymbolTable([]),
      changedOutput: [],
      compiler: {
        check: (texts) => {
          const answer = checks[checked.length];
          if (!answer) throw new Error('One check too many');
          checked.push(texts.get('a.blood') ?? '');
          return Promise.resolve(answer);
        },
        definitions: () =>
          Promise.resolve({
            _tag: 'Known',
            definitions: definitions(hashes.shift() ?? 'none', loaded),
          }),
      },
    },
  );
  const renamed =
    result._tag === 'Renamed'
      ? applyEdits(text, result.edits.get('a.blood') ?? [])
      : undefined;
  const reason = result._tag === 'Refused' ? result.reason : undefined;
  return { result, renamed, reason, checked };
};

const LINE = 'fn f(count: u64) -> Line { Line { count, price: count } }';

test('offers what the compiler has checked, with the label of a field', async () => {
  const { renamed, checked } = await rename(LINE, 'f(', 'amount');
  expect(renamed).toBe(
    'fn f(amount: u64) -> Line { Line { count: amount, price: amount } }',
  );
  expect(checked).toEqual([LINE, renamed ?? '']);
});

test('replaces the `r#` too', async () => {
  const { renamed } = await rename(
    'fn f(r#type: u64) -> str { "${r#type}" }',
    'f(r#',
    'kind',
  );
  expect(renamed).toBe('fn f(kind: u64) -> str { "${kind}" }');
});

test('refuses a name that another variable has', async () => {
  const text = 'fn f(n: u64) -> u64 { let k = 1; n + k }';
  // With the new name the hash is another one, with a fresh name it is not.
  const { reason, checked } = await rename(text, 'f(', 'k', {
    checks: [passed, passed, passed],
    meanings: ['same', 'other', 'same'],
  });
  expect(reason).toBe(
    '`k` has another meaning in this function, so the code would do something else.',
  );
  expect(checked[2]).toContain('zq1renamed + k');
});

test('refuses a name that does not compile, in the words of Blood', async () => {
  const { reason } = await rename(LINE, 'f(', 'while', {
    checks: [
      passed,
      refused(
        '[load] rejected syntax_error: `while` is a keyword; use `r#while` to name it (a.blood) at a.blood:1:6',
      ),
      passed,
    ],
  });
  expect(reason).toBe(
    '`while` does not work here. syntax_error: `while` is a keyword; use `r#while` to name it at a.blood:1:6',
  );
});

test('refuses when the compiler finds another meaning with every name', async () => {
  const { reason } = await rename(LINE, 'f(', 'amount', {
    checks: [passed, passed, passed],
    meanings: ['same', 'other', 'other'],
  });
  expect(reason).toContain('Blood does not confirm which places');
});

test('adds a place that the text did not show', async () => {
  const text = 'fn f(n: u64) -> u64 { n + n }';
  const missing = refused(
    '[load] rejected unbound_name: n is not bound; did you mean std.f64.E? (a.blood) at a.blood:1:32',
  );
  const { renamed } = await rename(text, 'f(', 'count', {
    places: ([first = 0, second = 0]) => [first, second],
    checks: [passed, missing, missing, passed, passed],
    meanings: ['same', 'same', 'same'],
  });
  expect(renamed).toBe('fn f(count: u64) -> u64 { count + count }');
});

test('gives up a place that is something else', async () => {
  const text = 'fn f(n: u64) -> u64 { n + n }';
  const { renamed } = await rename(text, 'f(', 'count', {
    checks: [
      passed,
      refused('[load] rejected unbound_name: count (a.blood) at a.blood:1:35'),
      refused(
        '[load] rejected unbound_name: zq1renamed (a.blood) at a.blood:1:45',
      ),
      passed,
      passed,
    ],
    meanings: ['same', 'same', 'same'],
  });
  expect(renamed).toBe('fn f(count: u64) -> u64 { count + n }');
});

test('never gives up the declaration or goes on without progress', async () => {
  const error = refused(
    '[check] rejected type_mismatch: expected u64 (app.f) at a.blood:1:6',
  );
  const { reason, checked } = await rename(LINE, 'f(', 'amount', {
    checks: [passed, error, error],
  });
  expect(reason).toEndWith(
    'It says: type_mismatch: expected u64 at a.blood:1:6',
  );
  expect(checked).toHaveLength(3);
});

test.each([
  ['2nd', 'is not a name'],
  ['_', 'is not a name'],
  // No error and no hash tells a variable from a variant in a pattern.
  ['Open', 'small letter'],
  ['count', 'already the name'],
])('refuses %s without asking the compiler', async (newName, words) => {
  const { reason, checked } = await rename(LINE, 'f(', newName);
  expect(reason).toContain(words);
  expect(checked).toEqual([]);
});

test('refuses in a file that Blood does not load', async () => {
  const { reason, checked } = await rename(LINE, 'f(', 'amount', {
    loaded: 'b.blood',
  });
  expect(reason).toContain('does not load a.blood');
  expect(checked).toHaveLength(1);
});

test('refuses in a project with errors', async () => {
  const { reason } = await rename(LINE, 'f(', 'amount', {
    checks: [
      refused('[load] rejected syntax_error: x (b.blood) at b.blood:1:1'),
    ],
  });
  expect(reason).toContain('a project without errors. syntax_error: x');
});

test('a cancelled check offers nothing', async () => {
  const { result } = await rename(LINE, 'f(', 'amount', {
    checks: [passed, { _tag: 'Cancelled' }],
  });
  expect(result).toEqual({ _tag: 'Cancelled' });
});
