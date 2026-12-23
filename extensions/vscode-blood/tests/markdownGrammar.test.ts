import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  createOnigScanner,
  createOnigString,
  loadWASM,
} from 'vscode-oniguruma';
import { INITIAL, parseRawGrammar, Registry } from 'vscode-textmate';

const INJECTION = 'markdown.blood.codeblock';

/** The part of the Markdown grammar of VS Code that blocks depend on. */
const MARKDOWN = {
  scopeName: 'text.html.markdown',
  patterns: [
    {
      name: 'markup.fenced_code.block.markdown',
      begin: '(^|\\G)(\\s*)(`{3,}|~{3,})\\s*(?=([^`]*)?$)',
      end: '(^|\\G)(\\2|\\s{0,3})(\\3)\\s*$',
    },
    { match: '[^\\n]+', name: 'meta.paragraph.markdown' },
  ],
};

const read = (path: string): string =>
  readFileSync(new URL(`../syntaxes/${path}`, import.meta.url), 'utf8');

const sources: Readonly<Record<string, string>> = {
  'text.html.markdown': JSON.stringify(MARKDOWN),
  'source.blood': read('blood.tmLanguage.json'),
  [INJECTION]: read('blood-markdown.json'),
};

await loadWASM(
  await readFile(
    fileURLToPath(import.meta.resolve('vscode-oniguruma/release/onig.wasm')),
  ),
);
const registry = new Registry({
  onigLib: Promise.resolve({ createOnigScanner, createOnigString }),
  loadGrammar: async (scope) =>
    parseRawGrammar(sources[scope] ?? '{}', `${scope}.json`),
  getInjections: (scope) =>
    scope === 'text.html.markdown' ? [INJECTION] : undefined,
});
const grammar = await registry.loadGrammar('text.html.markdown');

/** Whether each line has the scopes of Blood code. */
const isBlood = (markdown: string): boolean[] => {
  let state = INITIAL;
  return markdown.split('\n').map((line) => {
    const result = grammar?.tokenizeLine(line, state);
    state = result?.ruleStack ?? INITIAL;
    return (result?.tokens ?? []).some(({ scopes }) =>
      scopes.some((scope) => scope.endsWith('.blood')),
    );
  });
};

test('colours Blood blocks and nothing after them', () => {
  expect(isBlood('```blood\npub fn a() {}\n```\npub fn b() {}')).toEqual([
    false,
    true,
    false,
    false,
  ]);
  expect(isBlood('~~~ blood title=x\nfn a() {}\n~~~\nfn b() {}')).toEqual([
    false,
    true,
    false,
    false,
  ]);
  // An open string must not swallow the end of the block.
  expect(isBlood('```blood\nlet a = "open\n```\nfn b() {}')).toEqual([
    false,
    true,
    false,
    false,
  ]);
});

test('leaves other blocks alone, also those that show a Blood block', () => {
  expect(isBlood('```bloody\nfn a() {}\n```')).not.toContain(true);
  expect(isBlood('````md\n```blood\nfn a() {}\n```\n````')).not.toContain(true);
});
