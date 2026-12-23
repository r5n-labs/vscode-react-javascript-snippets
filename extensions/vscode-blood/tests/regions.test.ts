import { expect, test } from 'bun:test';

import { findRegions } from '../src/regions';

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
