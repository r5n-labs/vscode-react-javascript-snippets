import { Placeholders, SnippetMapping } from '../../types';
import { TEST_FILES } from '../tests';

type VitestMapping = {
  vitestEach: 'vieach';
  vitestFakeTimers: 'vitimers';
  vitestFunction: 'vifn';
  vitestImport: 'viimp';
  vitestMock: 'vimock';
  vitestSpy: 'vispy';
};

export type VitestSnippet = SnippetMapping<VitestMapping>;

const vitestImport: VitestSnippet = {
  key: 'vitestImport',
  prefix: 'viimp',
  body: ["import { describe, expect, test, vi } from 'vitest';"],
  description: 'Vitest: import',
  include: TEST_FILES,
};

const mock: VitestSnippet = {
  key: 'vitestMock',
  prefix: 'vimock',
  body: [
    `vi.mock(import('${Placeholders.FirstTab}'), async (importOriginal) => ({`,
    '  ...(await importOriginal()),',
    `  ${Placeholders.SecondTab}: vi.fn(),`,
    '}));',
  ],
  description: 'Vitest: mock part of a module',
  include: TEST_FILES,
};

const mockFunction: VitestSnippet = {
  key: 'vitestFunction',
  prefix: 'vifn',
  body: [`const ${Placeholders.FirstTab} = vi.fn(${Placeholders.SecondTab});`],
  description: 'Vitest: mock function',
  include: TEST_FILES,
};

const spy: VitestSnippet = {
  key: 'vitestSpy',
  prefix: 'vispy',
  body: [
    `const ${Placeholders.ThirdTab} = vi.spyOn(${Placeholders.FirstTab}, '${Placeholders.SecondTab}');`,
  ],
  description: 'Vitest: spy on a method',
  include: TEST_FILES,
};

const fakeTimers: VitestSnippet = {
  key: 'vitestFakeTimers',
  prefix: 'vitimers',
  body: [
    'beforeEach(() => {',
    '  vi.useFakeTimers();',
    '});',
    '',
    'afterEach(() => {',
    '  vi.useRealTimers();',
    '});',
  ],
  description: 'Vitest: fake timers in every test',
  include: TEST_FILES,
};

const each: VitestSnippet = {
  key: 'vitestEach',
  prefix: 'vieach',
  body: [
    'test.each([',
    `  { input: ${Placeholders.SecondTab}, expected: ${Placeholders.ThirdTab} },`,
    `])('${Placeholders.FirstTab} \\$input', ({ input, expected }) => {`,
    '  expect(input).toBe(expected);',
    '});',
  ],
  description: 'Vitest: one test for many inputs',
  include: TEST_FILES,
};

export default {
  shared: [each, fakeTimers, mock, mockFunction, spy, vitestImport],
  typescript: [],
};
