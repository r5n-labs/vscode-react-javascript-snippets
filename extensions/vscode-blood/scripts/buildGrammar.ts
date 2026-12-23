/**
 * Builds `syntaxes/blood.tmLanguage.json` from the unmodified upstream grammar
 * in `vendor/` and the corrections below. Run with `--check` to verify that the
 * committed output is current.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

export type Rule = { readonly [key: string]: Json };

export type Grammar = {
  readonly [key: string]: Json;
  readonly repository: Readonly<Record<string, Rule>>;
};

export type GrammarResult =
  | { readonly _tag: 'Built'; readonly grammar: Grammar }
  | {
      readonly _tag: 'UpstreamChanged';
      readonly correction: string;
      readonly rule: string;
      readonly reason: string;
    };

type RuleEdit =
  | { readonly _tag: 'Edited'; readonly rule: Rule }
  | { readonly _tag: 'Mismatch'; readonly reason: string };

type Correction = {
  readonly name: string;
  readonly edits: Readonly<Record<string, (rule?: Rule) => RuleEdit>>;
};

const edited = (rule: Rule): RuleEdit => ({ _tag: 'Edited', rule });

const mismatch = (reason: string): RuleEdit => ({ _tag: 'Mismatch', reason });

const addRule =
  (added: Rule) =>
  (rule?: Rule): RuleEdit =>
    rule === undefined
      ? edited(added)
      : mismatch('upstream now defines a rule with this name');

const replaceRule =
  (expected: Rule, replacement: Rule) =>
  (rule?: Rule): RuleEdit =>
    isDeepStrictEqual(rule, expected)
      ? edited(replacement)
      : mismatch(`expected ${JSON.stringify(expected)}`);

const includeBefore =
  (anchor: string, added: string) =>
  (rule?: Rule): RuleEdit => {
    const patterns = rule?.['patterns'];
    if (!Array.isArray(patterns)) return mismatch('expected a patterns list');
    const index = patterns.findIndex((pattern) =>
      isDeepStrictEqual(pattern, { include: anchor }),
    );
    if (index < 0) return mismatch(`expected an include of ${anchor}`);
    return edited({
      ...rule,
      patterns: patterns.toSpliced(index, 0, { include: added }),
    });
  };

const includeLast =
  (added: string) =>
  (rule?: Rule): RuleEdit => {
    const patterns = rule?.['patterns'];
    return Array.isArray(patterns)
      ? edited({ ...rule, patterns: [...patterns, { include: added }] })
      : mismatch('expected a patterns list');
  };

/** Names the delimiters of a rule that has none yet. */
const nameDelimiters =
  (begin: string, end: string, name: string) =>
  (rule?: Rule): RuleEdit =>
    rule?.['begin'] === begin && rule['end'] === end && !rule['captures']
      ? edited({ ...rule, captures: { '0': { name } } })
      : mismatch(`expected unnamed delimiters ${begin} and ${end}`);

/** The arguments of an attribute have a shorter list of rules of their own. */
const punctuateArguments = (rule?: Rule): RuleEdit => {
  const [args, ...others] = Array.isArray(rule?.['patterns'])
    ? (rule['patterns'] as readonly Rule[])
    : [];
  const patterns = args?.['patterns'];
  if (!Array.isArray(patterns) || others.length > 0 || args?.['captures']) {
    return mismatch('expected one rule for the arguments');
  }
  return edited({
    ...rule,
    patterns: [
      {
        ...args,
        captures: { '0': { name: 'punctuation.brackets.round.blood' } },
        patterns: [
          ...patterns,
          { include: '#operator' },
          { include: '#punctuation' },
        ],
      },
    ],
  });
};

const WORD_LIST = /^\\b\(([a-z_]+(?:\|[a-z_]+)*)\)\\b$/;

const readWords = (rule?: Rule): readonly string[] | undefined => {
  const match = rule?.['match'];
  if (typeof match !== 'string') return undefined;
  return WORD_LIST.exec(match)?.[1]?.split('|');
};

const addWords =
  (...added: readonly string[]) =>
  (rule?: Rule): RuleEdit => {
    const words = readWords(rule);
    if (words === undefined) return mismatch('expected a plain word list');
    if (added.some((word) => words.includes(word))) {
      return mismatch(`upstream now lists one of: ${added.join(', ')}`);
    }
    return edited({
      ...rule,
      match: `\\b(${[...words, ...added].join('|')})\\b`,
    });
  };

/** Keywords in every position except after a dot. */
const RESERVED_WORDS = new Set(
  (
    'break const continue else ensures enum fn for if let loop match move mut ' +
    'namespace priv recur region requires return struct test while'
  ).split(' '),
);

/** Contextual words that open a clause or a declaration. */
const CLAUSE_WORDS = new Set(
  (
    'bundle default extern fails from layer linear needs prop pub quote ' +
    'service shareable trait type'
  ).split(' '),
);

/** Contextual words that take an operand, which may start with punctuation. */
const OPERAND_WORDS = new Set(
  'assert catch defer dyn errdefer fail impl in is provide try view where'.split(
    ' ',
  ),
);

/** A keyword may follow a range operator, as in `bytes[0..if short { 4 } else { 8 }]`. */
const NOT_A_MEMBER = '(?:(?<!\\.)|(?<=\\.\\.))';

const CLAUSE_FOLLOWS = '(?=\\s*(?:[A-Za-z_"{@$]|//|$))';

const OPERAND_FOLLOWS = '(?!\\s*[:,;=)\\]}]|\\.[A-Za-z_])';

const ignoreNames = (rule?: Rule): RuleEdit => {
  const words = readWords(rule);
  if (words === undefined) return mismatch('expected a plain word list');

  const groups = [
    { known: RESERVED_WORDS, follows: '' },
    { known: CLAUSE_WORDS, follows: CLAUSE_FOLLOWS },
    { known: OPERAND_WORDS, follows: OPERAND_FOLLOWS },
  ];
  const unknown = words.filter(
    (word) => !groups.some(({ known }) => known.has(word)),
  );
  if (unknown.length > 0) {
    return mismatch(`no word group contains: ${unknown.join(', ')}`);
  }
  const alternatives = groups.flatMap(({ known, follows }) => {
    const members = words.filter((word) => known.has(word));
    return members.length === 0
      ? []
      : [`(?:${members.join('|')})\\b${follows}`];
  });
  return edited({
    ...rule,
    match: `${NOT_A_MEMBER}\\b(?:${alternatives.join('|')})`,
  });
};

const IDENTIFIER = '[A-Za-z_][A-Za-z0-9_]*';

/**
 * Balanced type arguments. The group calls itself, so the pattern that uses it
 * must have exactly one capture group in front of it.
 */
const TYPE_ARGUMENTS = '(<(?:[\\w\\s.,:;|?$#()\\[\\]]|->|=>|\\g<2>)+>)';

const FUNCTION_NAME = '\\b([a-z_][A-Za-z0-9_]*)';

const GENERIC_CALL: Rule = {
  comment: 'Type arguments touch the name, so `a < b` stays a comparison.',
  match: `${FUNCTION_NAME}(?=\\s*\\(|(?:::)?${TYPE_ARGUMENTS}\\()`,
  captures: { '1': { name: 'entity.name.function.blood' } },
};

const TYPE_NAME: Rule = {
  match: '\\b[A-Z][A-Za-z0-9_]*\\b',
  name: 'entity.name.type.blood',
};

const OPERATOR: Rule = {
  match:
    '->|=>|==|!=|<=|>=|<<=|>>=|<<|>>|&&|\\|\\||\\?\\?|\\.\\.=|\\.\\.\\.|\\.\\.|[+\\-*/%&|^]=|[+\\-*/%&|^!~=<>.?]',
  name: 'keyword.operator.blood',
};

const CORRECTIONS: readonly Correction[] = [
  {
    name: 'highlight every reserved word',
    edits: { 'keyword-control': addWords('recur', 'region') },
  },
  {
    name: 'keywords used as names are names',
    edits: {
      'storage-type': ignoreNames,
      'storage-modifier': ignoreNames,
      'keyword-control': ignoreNames,
      'keyword-other': ignoreNames,
    },
  },
  {
    name: 'function declarations name a function',
    edits: {
      'function-declaration': addRule({
        comment:
          'The last segment is the name: `fn area`, `fn Shape.area<T>`, `fn std.text.concat`.',
        match: `${NOT_A_MEMBER}\\b(fn)\\s+((?:(?:r#)?${IDENTIFIER}\\.)*)((?:r#)?${IDENTIFIER})\\b(?!\\.)`,
        captures: {
          '1': { name: 'storage.type.blood' },
          '2': {
            patterns: [
              { include: '#raw-identifier' },
              { include: '#type-name' },
              { include: '#operator' },
            ],
          },
          '3': { name: 'entity.name.function.blood' },
        },
      }),
      'common-leading': includeBefore('#storage-type', '#function-declaration'),
    },
  },
  {
    name: 'generic calls name a function',
    edits: {
      'function-call': replaceRule(
        {
          match: `${FUNCTION_NAME}(?=\\s*\\()`,
          captures: { '1': { name: 'entity.name.function.blood' } },
        },
        GENERIC_CALL,
      ),
    },
  },
  {
    name: 'calls with a trailing closure name a function',
    edits: {
      'function-call': replaceRule(GENERIC_CALL, {
        patterns: [
          GENERIC_CALL,
          {
            match: `(?<=\\.)${FUNCTION_NAME}(?=${TYPE_ARGUMENTS}?\\s*\\{[^{}"]*=>)`,
            captures: { '1': { name: 'entity.name.function.blood' } },
          },
        ],
      }),
      'head-member': addRule({
        comment:
          'In `match shape.kind { k => ...` the brace opens the arms. A closure in a head needs parentheses.',
        match: '(?<=\\.)[a-z_][A-Za-z0-9_]*(?=\\s*\\{)',
      }),
      'condition-head': includeBefore('#common-trailing', '#head-member'),
    },
  },
  {
    name: 'capitalised constants are not types',
    edits: {
      'type-name': replaceRule(TYPE_NAME, {
        comment:
          '`T`, `K2` and `U256` stay types. The constant scope is one that common themes colour.',
        patterns: [
          {
            comment: 'Here only a type can follow, so `struct URL` is one.',
            match:
              '(?<=\\b(?:struct|enum|trait|service|layer|bundle|type|for)\\s|->\\s)[A-Z][A-Za-z0-9_]*\\b',
            name: 'entity.name.type.blood',
          },
          {
            match: '\\b[A-Z](?:[A-Z_]|[0-9]+[A-Z_])[A-Z0-9_]*\\b',
            name: 'variable.other.constant.blood',
          },
          TYPE_NAME,
        ],
      }),
    },
  },
  {
    name: 'brackets and separators have a scope',
    edits: {
      punctuation: addRule({
        comment: 'Upstream leaves these to the colour of plain text.',
        patterns: [
          { match: '[,;:]', name: 'punctuation.separator.blood' },
          { match: '[()]', name: 'punctuation.brackets.round.blood' },
          { match: '[\\[\\]]', name: 'punctuation.brackets.square.blood' },
          { match: '[{}]', name: 'punctuation.brackets.curly.blood' },
        ],
      }),
      'common-trailing': includeLast('#punctuation'),
      attribute: punctuateArguments,
      'paren-group': nameDelimiters(
        '\\(',
        '\\)',
        'punctuation.brackets.round.blood',
      ),
      'bracket-group': nameDelimiters(
        '\\[',
        '\\]',
        'punctuation.brackets.square.blood',
      ),
      'brace-group': nameDelimiters(
        '\\{',
        '\\}',
        'punctuation.brackets.curly.blood',
      ),
    },
  },
  {
    name: 'the operator that passes an error on has its own scope',
    edits: {
      operator: replaceRule(OPERATOR, {
        patterns: [
          {
            comment:
              'A `?` can end the function, so themes can let it stand out.',
            match: '(?<!\\?)\\?(?!\\?)',
            name: 'keyword.operator.propagation.blood',
          },
          OPERATOR,
        ],
      }),
    },
  },
  {
    name: 'the dot in front of an enum member is an operator',
    edits: {
      'variant-member': replaceRule(
        {
          match: '\\.[A-Z][A-Za-z0-9_]*',
          name: 'variable.other.enummember.blood',
        },
        {
          match: '(\\.)([A-Z][A-Za-z0-9_]*)',
          captures: {
            '1': { name: 'keyword.operator.blood' },
            '2': { name: 'variable.other.enummember.blood' },
          },
        },
      ),
    },
  },
  {
    name: 'a capitalised name in a module is not an enum member',
    edits: {
      'module-member': addRule({
        comment:
          'Modules are lower case, so `http.Answered` is a type and `os.EINTR` a constant. `Enum.Variant` and `.Variant` are left to #variant-member.',
        match: '\\b((?:r#)?[a-z_][A-Za-z0-9_]*)(\\.)([A-Z][A-Za-z0-9_]*)\\b',
        captures: {
          '1': {
            patterns: [
              { include: '#raw-identifier' },
              { include: '#scalar-type' },
            ],
          },
          '2': { name: 'keyword.operator.blood' },
          '3': { patterns: [{ include: '#type-name' }] },
        },
      }),
      'common-leading': includeBefore('#raw-identifier', '#module-member'),
    },
  },
];

export const correctGrammar = (upstream: Grammar): GrammarResult => {
  const repository: Record<string, Rule> = { ...upstream.repository };
  for (const { name, edits } of CORRECTIONS) {
    for (const [ruleName, edit] of Object.entries(edits)) {
      const result = edit(repository[ruleName]);
      if (result._tag === 'Mismatch') {
        return {
          _tag: 'UpstreamChanged',
          correction: name,
          rule: ruleName,
          reason: result.reason,
        };
      }
      repository[ruleName] = result.rule;
    }
  }
  return { _tag: 'Built', grammar: { ...upstream, repository } };
};

const extensionPath = (path: string): string =>
  fileURLToPath(new URL(`../${path}`, import.meta.url));

const VENDORED = extensionPath('vendor/blood.tmLanguage.json');
const PROVENANCE = extensionPath('vendor/upstream.json');
const OUTPUT = extensionPath('syntaxes/blood.tmLanguage.json');

const buildOutput = async (): Promise<string> => {
  const source = await readFile(VENDORED, 'utf8');
  const { sha256 } = JSON.parse(await readFile(PROVENANCE, 'utf8')) as {
    readonly sha256: string;
  };
  const actual = createHash('sha256').update(source).digest('hex');
  if (actual !== sha256) {
    throw new Error(
      `${VENDORED} has sha256 ${actual}, but vendor/upstream.json records ${sha256}`,
    );
  }
  const result = correctGrammar(JSON.parse(source) as Grammar);
  if (result._tag === 'UpstreamChanged') {
    throw new Error(
      `Correction "${result.correction}" no longer fits the upstream rule ${result.rule}: ${result.reason}`,
    );
  }
  return `${JSON.stringify(result.grammar, null, 2)}\n`;
};

const main = async (): Promise<void> => {
  const output = await buildOutput();
  if (!process.argv.includes('--check')) {
    await writeFile(OUTPUT, output);
    return;
  }
  const current = await readFile(OUTPUT, 'utf8').catch(() => undefined);
  if (current !== output) {
    throw new Error(
      `${OUTPUT} is out of date; run bun run scripts/buildGrammar.ts`,
    );
  }
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Building the grammar failed: ${message}\n`);
    process.exitCode = 1;
  }
}
