import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  createOnigScanner,
  createOnigString,
  loadWASM,
} from 'vscode-oniguruma';
import { INITIAL, parseRawGrammar, Registry } from 'vscode-textmate';

import { correctGrammar, type Grammar } from '../scripts/buildGrammar';

const FIXTURES = fileURLToPath(new URL('fixtures/grammar/', import.meta.url));

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const upstream = JSON.parse(read('vendor/blood.tmLanguage.json')) as Grammar;

const loadGrammar = async () => {
  const wasm = await readFile(
    fileURLToPath(import.meta.resolve('vscode-oniguruma/release/onig.wasm')),
  );
  await loadWASM(wasm);
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner, createOnigString }),
    loadGrammar: async () =>
      parseRawGrammar(read('syntaxes/blood.tmLanguage.json'), 'blood.json'),
  });
  const grammar = await registry.loadGrammar('source.blood');
  if (grammar === null) throw new Error('The Blood grammar did not load');
  return grammar;
};

const grammar = await loadGrammar();

type ScopedToken = {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly scopes: readonly string[];
};

const EXPECTATION = /^\s*\/\/ *(\^+) +(\S.*)$/;

const inScope = ({ scopes }: ScopedToken, wanted: string): boolean =>
  scopes.some((scope) => scope === wanted || scope.startsWith(`${wanted}.`));

/** Checks the caret comments of a fixture; names.blood describes them. */
const checkFixture = (
  source: string,
): { readonly checked: number; readonly failures: readonly string[] } => {
  const failures: string[] = [];
  let checked = 0;
  let state = INITIAL;
  let line = '';
  let tokens: readonly ScopedToken[] = [];

  source.split('\n').forEach((text, index) => {
    const [, carets, expected] = EXPECTATION.exec(text) ?? [];
    if (carets === undefined || expected === undefined) {
      const result = grammar.tokenizeLine(text, state);
      state = result.ruleStack;
      line = text;
      tokens = result.tokens;
      return;
    }
    const start = text.indexOf(carets);
    const end = start + carets.length;
    const covered = tokens.filter(
      (token) => token.startIndex < end && token.endIndex > start,
    );
    for (const word of expected.split(/\s+/)) {
      checked += 1;
      const unwanted = word.startsWith('!');
      const scope = unwanted ? word.slice(1) : word;
      if (covered.every((token) => inScope(token, scope) !== unwanted)) {
        continue;
      }
      const found = covered.map(({ scopes }) => scopes.join(' ')).join(' | ');
      failures.push(
        `${index + 1}: "${line.slice(start, end)}" ${word}, got ${found}`,
      );
    }
  });
  return { checked, failures };
};

test.each(readdirSync(FIXTURES))('scopes in %s', (name) => {
  const { checked, failures } = checkFixture(
    readFileSync(`${FIXTURES}${name}`, 'utf8'),
  );

  expect(failures).toEqual([]);
  expect(checked).toBeGreaterThan(0);
});

test('a long line of unclosed angle brackets does not stall highlighting', () => {
  const { stoppedEarly } = grammar.tokenizeLine(
    'a<'.repeat(2_000),
    INITIAL,
    1_000,
  );

  expect(stoppedEarly).toBe(false);
});

const withRule = (
  name: string,
  rule: Grammar['repository'][string],
): Grammar => ({
  ...upstream,
  repository: { ...upstream.repository, [name]: rule },
});

const failure = (grammarSource: Grammar): string => {
  const result = correctGrammar(grammarSource);
  return result._tag === 'Built' ? 'built' : `${result.rule}: ${result.reason}`;
};

test('an upstream change stops the build instead of dropping a correction', () => {
  expect(failure(upstream)).toBe('built');
  expect(
    failure(withRule('keyword-other', { match: '\\b(let|unless)\\b' })),
  ).toBe('keyword-other: no word group contains: unless');
  expect(
    failure(withRule('storage-type', { match: '\\b(?:fn|struct)\\b' })),
  ).toStartWith('storage-type: expected a plain word list');
  expect(
    failure(withRule('keyword-control', { match: '\\b(if|region)\\b' })),
  ).toStartWith('keyword-control: upstream now lists');
  expect(
    failure(withRule('type-name', { match: '\\b[A-Z]\\w*\\b' })),
  ).toStartWith('type-name: expected');
  expect(
    failure(withRule('function-declaration', { match: 'fn' })),
  ).toStartWith('function-declaration: upstream now defines');
  expect(failure(withRule('common-leading', { patterns: [] }))).toStartWith(
    'common-leading: expected an include',
  );
});
