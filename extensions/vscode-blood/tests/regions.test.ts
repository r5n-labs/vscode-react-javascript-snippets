import { expect, test } from 'bun:test';

import { addRegions, findRegions } from '../src/regions';

test('regions reach from a marker to the end marker that closes it', () => {
  const nested = [
    '// region Outer',
    'fn a() {}',
    '    //#region Inner',
    '    // endregion',
    '// endregion',
  ];

  expect(findRegions(nested.join('\r\n'))).toEqual([
    { start: 2, end: 3 },
    { start: 0, end: 4 },
  ]);
});

test('a marker without its counterpart folds nothing', () => {
  expect(findRegions('// endregion\n// region Open\nfn a() {}')).toEqual([]);
  expect(findRegions('// region Open\n// region A\n// endregion')).toEqual([
    { start: 1, end: 2 },
  ]);
});

test('a region replaces the comment range that starts at its marker', () => {
  const text = [
    '// region Prices',
    '/// One.',
    'fn one() -> u64 {',
    '    1',
    '}',
    '// endregion',
    '// Two',
    '// lines.',
  ].join('\n');
  // What `blood lsp` answers for this text.
  const ranges = [
    { start: 0, end: 1, kind: 'comment' },
    { start: 2, end: 4, kind: undefined },
    { start: 5, end: 7, kind: 'comment' },
  ];

  expect(
    addRegions(text, ranges, (region) => ({ ...region, kind: 'region' })),
  ).toEqual([
    { start: 2, end: 4, kind: undefined },
    { start: 5, end: 7, kind: 'comment' },
    { start: 0, end: 5, kind: 'region' },
  ]);
});
