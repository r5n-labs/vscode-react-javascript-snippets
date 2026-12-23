import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  createOnigScanner,
  createOnigString,
  loadWASM,
} from 'vscode-oniguruma';
import {
  INITIAL,
  parseRawGrammar,
  Registry,
  type IRawTheme,
} from 'vscode-textmate';

type TokenRule = IRawTheme['settings'][number];

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const theme = JSON.parse(read('themes/blood-dark.json')) as {
  readonly colors: Readonly<Record<string, string>>;
  readonly tokenColors: readonly TokenRule[];
};

/** The settings that the README offers to users who keep their own theme. */
const readmeRules = (): readonly TokenRule[] => {
  const block = read('README.md')
    .split('```json\n')
    .map((part) => part.split('```')[0] ?? '')
    .find((part) => part.includes('editor.tokenColorCustomizations'));
  const settings = JSON.parse(block ?? '{}') as {
    readonly 'editor.tokenColorCustomizations': {
      readonly textMateRules: readonly TokenRule[];
    };
  };
  return settings['editor.tokenColorCustomizations'].textMateRules;
};

/** Rules as specific as those of the themes that come with VS Code. */
const OTHER_THEME: readonly TokenRule[] = [
  'comment',
  'keyword.control',
  'keyword.operator',
  'storage.type',
  'storage.modifier',
  'constant.numeric',
  'constant.language',
  'constant.character.escape',
  'string.quoted.double',
  'entity.name.function',
  'entity.name.type',
  'support.type',
  'variable.language',
  'variable.other.constant',
  'variable.other.enummember',
  'punctuation.section.embedded.begin',
  'punctuation.definition',
].map((scope) => ({ scope, settings: { foreground: '#00ff00' } }));

const wasm = await readFile(
  fileURLToPath(import.meta.resolve('vscode-oniguruma/release/onig.wasm')),
);
await loadWASM(wasm).catch(() => undefined);

/** The colour of every visible character, line by line. */
const paint = async (
  source: string,
  rules: readonly TokenRule[],
): Promise<readonly string[][]> => {
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner, createOnigString }),
    theme: {
      settings: [
        { settings: { foreground: theme.colors['editor.foreground'] } },
        ...rules,
      ],
    },
    loadGrammar: async () =>
      parseRawGrammar(read('syntaxes/blood.tmLanguage.json'), 'blood.json'),
  });
  const grammar = await registry.loadGrammar('source.blood');
  if (!grammar) throw new Error('The Blood grammar did not load');
  const colours = registry.getColorMap();
  let state = INITIAL;
  return source.split('\n').map((line) => {
    const { tokens, ruleStack } = grammar.tokenizeLine2(line, state);
    state = ruleStack;
    return Array.from(line, (character, index) => {
      let token = 0;
      while ((tokens[token + 2] ?? Infinity) <= index) token += 2;
      // The colour index takes nine bits of the metadata.
      const colour = colours[((tokens[token + 1] ?? 0) >>> 15) & 0x1ff];
      return character === ' ' ? ' ' : (colour ?? '').toLowerCase();
    });
  });
};

const SAMPLE = `/// Saves a note.
@derive(Eq)
pub struct Note { size: u64, on: bool }

pub fn save(path: str, body: [u8]) -> u64 fails { std.sys.IoError } {
    let mut count = MAX_SIZE + 0x1f // later
    std.sys.Fs.write_atomic(path, body)?
    match count {
        1 | 2 => "one \${count} \\n $path",
        _ => .Empty,
    }
    if self.on && true { return b"raw" } else { r"C:\\" }
    'x'
}`;

const colourOf = async (line: number, text: string): Promise<string> => {
  const [source, painted] = [SAMPLE, await paint(SAMPLE, theme.tokenColors)];
  const start = source.split('\n')[line]?.indexOf(text) ?? -1;
  const found = new Set(painted[line]?.slice(start, start + text.length));
  if (start < 0 || found.size !== 1) throw new Error(`${text}: ${[...found]}`);
  return [...found].join('');
};

test('Blood Dark uses the colours of blood-lang.org', async () => {
  expect(theme.colors['editor.background']).toBe('#0a0a0a');
  for (const [line, text, colour] of [
    [2, 'struct', '#dc1f3a'],
    [2, 'Note', '#a8a195'],
    [2, 'u64', '#a8a195'],
    [1, '@derive', '#ffffff'],
    [4, 'save', '#ffffff'],
    [4, 'path', '#e3e1dd'],
    [4, '->', '#686868'],
    [4, '{', '#686868'],
    [5, 'mut', '#dc1f3a'],
    [5, '0x1f', '#d1bc8c'],
    [6, '?', '#e3e1dd'],
    [8, '"one', '#d1bc8c'],
  ] as const) {
    expect([text, await colourOf(line, text)]).toEqual([text, colour]);
  }
});

test('the settings in the README give Blood files the same colours', async () => {
  expect(await paint(SAMPLE, [...OTHER_THEME, ...readmeRules()])).toEqual(
    await paint(SAMPLE, theme.tokenColors),
  );
});
