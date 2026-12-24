/**
 * Fixes that write code: missing arms, operations and fields, types for
 * numbers, and new forms of replaced syntax. Blood names what is wrong; what
 * to write comes from the declarations. A value that only the user can know
 * becomes a typed hole such as `$todo1`, for which blood reports the type.
 */

import type { CancellationToken, TextDocument } from 'vscode';

import { addDerive, type ErrorContext, type Fix, type FixEdit } from './fixes';
import type { NameLookup } from './nameLookup';
import {
  canName,
  isAtHome,
  isLinear,
  isSealed,
  type Declared,
  type Viewer,
} from './privacy';
import {
  bodyAfter,
  closingBracket,
  splitStatements,
  type Range,
} from './statements';
import {
  findMembers,
  ownersOf,
  parametersOf,
  resolvePath,
  type BloodSymbol,
  type DeclarationSite,
  type Member,
  type SymbolTable,
} from './symbols';
import type { Source } from './typedHoles';
import { namespaceAt } from './typeText';

/** What has to be known about the names that a file can use. */
export type KnownNames = {
  readonly table: SymbolTable;
  readonly viewer: Viewer;
  readonly open: (symbol: BloodSymbol) => Promise<Declared | undefined>;
  /** The type that the arms of a `match` cover, by the offset after its `{`. */
  readonly matchedType: (arms: number) => Promise<string | undefined>;
};

const insert = (offset: number, text: string): FixEdit => ({
  start: offset,
  end: offset,
  text,
});

/** Every hole in a function needs a name of its own. */
const createHoles = ({ text }: Source): (() => string) => {
  let last = Math.max(
    0,
    ...Array.from(text.matchAll(/\$todo(\d+)/g), ([, count]) => Number(count)),
  );
  return () => {
    last += 1;
    return `$todo${last}`;
  };
};

const holesTitle = (what: string, names: readonly string[]): string =>
  names.length === 1
    ? `Add the ${what} \`${names[0]}\` with a \`$todo\` hole to fill in`
    : `Add ${names.length} ${what}s with \`$todo\` holes to fill in`;

const indentAt = (text: string, offset: number): string =>
  /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', offset - 1) + 1))?.[0] ?? '';

/** Writes entries before a closing brace, laid out like those before them. */
const addEntries = (
  { text, code }: Source,
  { start, end }: Range,
  entries: readonly string[],
  separator: ',' | '',
): FixEdit[] => {
  const present = splitStatements(code, { start, end }, separator || ';');
  const last = present.at(-1);
  const isOpen =
    separator !== '' &&
    last !== undefined &&
    !code.slice(last.end, end).includes(separator);

  const line = text.lastIndexOf('\n', end - 1) + 1;
  const outer = indentAt(text, start);
  const first = present[0]?.start ?? start;
  const isOnOwnLine =
    text.slice(text.lastIndexOf('\n', first - 1) + 1, first).trim() === '';
  const indent = isOnOwnLine ? indentAt(text, first) : `${outer}    `;
  const lines = entries.map((entry) => `${indent}${entry}${separator}\n`);
  if (line > start && text.slice(line, end).trim() === '') {
    return [
      ...(isOpen ? [insert(last.end, separator)] : []),
      insert(line, lines.join('')),
    ];
  }

  const gap = end - (/\s*$/.exec(text.slice(start, end))?.[0].length ?? 0);
  return [
    {
      start: gap,
      end,
      text:
        separator === ''
          ? `\n${lines.join('')}${outer}`
          : `${isOpen ? separator : ''} ${entries.join(`${separator} `)} `,
    },
  ];
};

type Field = { readonly name: string; readonly hasDefault: boolean };

const FIELD =
  /^(?:@[\w.]+(?:\([^()]*\))?\s*)*(?:(?:pub|priv)\s+)*((?:r#)?[A-Za-z_]\w*)\s*:(?!:)/;
const DEFAULT = /(?<![=<>!])=(?![=>])/;

const fieldsIn = (code: string, range: Range): Field[] => {
  const fields: Field[] = [];
  for (const { start, end } of splitStatements(code, range, ',;')) {
    const part = code.slice(start, end);
    const [whole = '', name] = FIELD.exec(part) ?? [];
    const hasDefault = DEFAULT.test(part.slice(whole.length));
    if (name !== undefined) {
      fields.push({ name, hasDefault });
      continue;
    }
    // The rest of a type such as `Map<str, u64>`, which has a comma too.
    const field = fields.pop();
    if (field) {
      fields.push({ ...field, hasDefault: field.hasDefault || hasDefault });
    }
  }
  return fields;
};

/** What stands in the brackets after the name of a variant. */
const payloadOf = (
  { code }: Source,
  { at }: Member,
): (Range & { readonly bracket: string }) | undefined => {
  const open = /^[ \t]*([({])/.exec(code.slice(at.end, at.end + 100));
  if (!open) return undefined;
  const start = at.end + open[0].length;
  const end = closingBracket(code, start - 1);
  return end === undefined ? undefined : { start, end, bracket: open[1] ?? '' };
};

const patternOf = (source: Source, variant: Member): string => {
  const payload = payloadOf(source, variant);
  if (!payload) return variant.name;
  const isNamed = payload.bracket === '{';
  const values = isNamed
    ? fieldsIn(source.code, payload).map(({ name }) => name)
    : parametersOf(`fn _(${source.code.slice(payload.start, payload.end)})`);
  if (values.length === 0) return variant.name;
  if (values.length === 1) return `${variant.name}(value)`;
  return isNamed
    ? `${variant.name} { ${values.join(', ')} }`
    : `${variant.name}(${values.map((_, index) => `value${index + 1}`).join(', ')})`;
};

/** The variants that the arms of a match name, and how they are written. */
const readArms = (
  code: string,
  body: Range,
): { readonly names: readonly string[]; readonly path: string } | undefined => {
  const patterns = splitStatements(code, body, ',').flatMap((arm) => {
    const [pattern, value] = code.slice(arm.start, arm.end).split('=>', 2);
    if (pattern === undefined || value === undefined) return [];
    let outer = pattern.replace(/\sif\s[\s\S]*$/, '');
    for (let inner = ''; inner !== outer;) {
      inner = outer;
      outer = outer.replaceAll(/\([^()]*\)|\{[^{}]*\}|\[[^[\]]*\]/g, '');
    }
    return outer.split('|');
  });
  if (patterns.length === 0) return undefined;
  const found = patterns.flatMap((pattern) => {
    const [, path = '', name] =
      /^\s*\.?((?:[A-Za-z_]\w*\.)*)([A-Z]\w*)/.exec(pattern) ?? [];
    return name === undefined ? [] : [{ path, name }];
  });
  return {
    names: found.map(({ name }) => name),
    path: found.find(({ path }) => path !== '')?.path ?? '',
  };
};

const variantsOf = ({ source, declaration }: Declared): Member[] =>
  findMembers(source, declaration).filter(({ kind }) => kind === 'variant');

/** The arm for variants that code outside their namespace cannot name. */
const ANY_OTHER = '_';

/** The patterns for variants, which can come from only one enum. */
const findPatterns = async (
  missing: readonly string[],
  arms: { readonly names: readonly string[]; readonly path: string },
  namespace: string | undefined,
  { table, viewer, open }: KnownNames,
  matchedType: () => Promise<string | undefined>,
): Promise<readonly string[] | undefined> => {
  const patternsIn = (
    { file }: BloodSymbol,
    declared: Declared,
  ): string[] | undefined => {
    const variants = variantsOf(declared).filter(({ name }) =>
      missing.includes(name),
    );
    if (variants.length !== missing.length) return undefined;
    const isHome = isAtHome(declared, file, namespace, viewer);
    // Even an arm for all others does not consume a linear value.
    if (!isHome && isLinear(declared)) return undefined;
    const usable = variants.filter(({ isPrivate }) => isHome || !isPrivate);
    return [
      ...usable.map((variant) => patternOf(declared.source, variant)),
      ...(usable.length < variants.length ? [ANY_OTHER] : []),
    ];
  };
  const patternsOf = async (
    symbol: BloodSymbol | undefined,
  ): Promise<string[] | undefined> => {
    const declared = symbol && (await open(symbol));
    return declared && patternsIn(symbol, declared);
  };

  if (arms.path !== '') {
    const owner = resolvePath(arms.path.slice(0, -1), namespace, table);
    return owner?._tag === 'Symbol' ? patternsOf(owner.symbol) : undefined;
  }

  // Each variant is either missing or in an arm, so an enum with other
  // variants is not the one. This needs no run of the compiler.
  const names = new Set([...missing, ...arms.names]);
  const found = new Map<string, string[]>();
  for (const symbol of table.ofKind('enum')) {
    if (!canName(symbol, namespace, viewer, table, 'short')) continue;
    const declared = await open(symbol);
    const variants = declared ? variantsOf(declared) : [];
    if (!declared || variants.length !== names.size) continue;
    if (variants.some(({ name }) => !names.has(name))) continue;
    const patterns = patternsIn(symbol, declared);
    if (patterns) found.set(patterns.join('\n'), patterns);
  }
  if (found.size === 1) return [...found.values()][0];

  const type = await matchedType();
  const [owner] = type === undefined ? [] : ownersOf(type);
  return owner === undefined ? undefined : patternsOf(table.get(owner));
};

const missingArms = async (
  source: Source,
  { message, range, namespace }: ErrorContext,
  names: KnownNames,
): Promise<Fix[]> => {
  const { code } = source;
  const [, list] = /no arm matches ((?:`\w+`(?:, )?)+)/.exec(message) ?? [];
  if (list === undefined || !/^match\b/.test(code.slice(range.start))) {
    return [];
  }
  const missing = Array.from(list.matchAll(/\w+/g), ([name]) => name);
  const body = bodyAfter(code, range.start);
  // Braces after the first ones mean that those belong to the matched value.
  if (!body || /^\s*\{/.test(code.slice(body.end + 1))) return [];
  const arms = readArms(code, body);
  if (!arms) return [];

  const isBool = missing.every((name) => name === 'true' || name === 'false');
  const found = isBool
    ? missing
    : await findPatterns(missing, arms, namespace, names, () =>
        names.matchedType(body.start),
      );
  if (!found) return [];
  const hole = createHoles(source);
  const start = isBool ? '' : arms.path || '.';
  const entries = found.map(
    (pattern) => `${pattern === ANY_OTHER ? '' : start}${pattern} => ${hole()}`,
  );
  const added = found.map((pattern) => /^\w+/.exec(pattern)?.[0] ?? pattern);
  return [
    {
      title: holesTitle('arm', added),
      edits: addEntries(source, body, entries, ','),
      isPreferred: true,
    },
  ];
};

type Operation = {
  readonly name: string;
  readonly signature: string;
  readonly hasBody: boolean;
};

const OPERATION =
  /^((?:@[\w.]+(?:\([^()]*\))?\s*)*(?:(?:pub|priv|default)\s+)*)((?:suspend\s+)?fn\s+(?:r#)?(\w+))/;

/** The operations of a trait or service, or those that a block implements. */
const operationsIn = (code: string, body: Range): Operation[] => {
  const parts = splitStatements(code, body, ';').map((range) => ({
    range,
    match: OPERATION.exec(code.slice(range.start, range.end)),
  }));
  return parts.flatMap(({ range, match }, index) => {
    if (!match) return [];
    const [whole, before = '', , name = ''] = match;
    // A clause such as `fails { E }` can stand on a line of its own.
    const next = parts.findIndex((part, at) => at > index && part.match);
    const end = parts.at(next < 0 ? -1 : next - 1)?.range.end ?? range.end;
    const block = bodyAfter(code, range.start + whole.length);
    return [
      {
        name,
        signature: code
          .slice(range.start + before.length, end)
          .replaceAll(/\s+/g, ' '),
        hasBody: block !== undefined && block.end < end,
      },
    ];
  });
};

/** Only the declaration can have default values. */
const withoutDefaults = (signature: string): string =>
  parametersOf(signature).reduce((result, parameter) => {
    const value = DEFAULT.exec(parameter);
    return value
      ? result.replace(parameter, () => parameter.slice(0, value.index).trim())
      : result;
  }, signature);

/** Blood refuses the `from { .. }` of a declaration in what implements it. */
const withoutFrom = (signature: string): string => {
  for (let offset = 0; offset < signature.length; offset += 1) {
    // The closure type of a parameter keeps its own `from`.
    if ('(['.includes(signature[offset] ?? '')) {
      offset = closingBracket(signature, offset) ?? signature.length;
      continue;
    }
    const clause = /^\sfrom\s*(?=\{)/.exec(signature.slice(offset));
    if (!clause) continue;
    const close = closingBracket(signature, offset + clause[0].length);
    if (close === undefined) return signature;
    return signature.slice(0, offset) + signature.slice(close + 1);
  }
  return signature;
};

/** The parts of a list such as `<T, Map<K, V>>`. */
const typeArguments = (
  code: string,
  open: number,
): { readonly items: readonly string[]; readonly end: number } => {
  const items: string[] = [];
  if (code[open] !== '<') return { items, end: open };
  let depth = 0;
  let start = open + 1;
  for (let offset = open; offset < code.length; offset += 1) {
    const character = code[offset] ?? '';
    const isArrow = character === '>' && code[offset - 1] === '-';
    if ('<([{'.includes(character)) depth += 1;
    if ('>)]}'.includes(character) && !isArrow) depth -= 1;
    if (depth > 1 || (depth === 1 && character !== ',')) continue;
    items.push(code.slice(start, offset).trim());
    start = offset + 1;
    if (depth === 0) return { items, end: start };
  }
  return { items: [], end: open };
};

/** What the type parameters of a trait stand for in an `impl`. */
const bindParameters = (
  { source: { code }, declaration }: Declared,
  implementation: string,
): ReadonlyMap<string, string> | undefined => {
  const own = typeArguments(implementation, 'impl'.length);
  const path = /^\s*[\w.]+/.exec(implementation.slice(own.end));
  if (!path) return undefined;
  const given = typeArguments(implementation, own.end + path[0].length).items;
  const parameters = typeArguments(code, declaration.name.end).items;
  if (given.length !== parameters.length) return undefined;
  return new Map(
    parameters.map((parameter, index) => [
      /^\w+/.exec(parameter)?.[0] ?? '',
      given[index] ?? '',
    ]),
  );
};

/** Writes the types of a signature so that another namespace knows them. */
const translate = (
  signature: string,
  parameters: ReadonlyMap<string, string>,
  from: string | undefined,
  to: string | undefined,
  table: SymbolTable,
): string => {
  const meaning = (
    path: string,
    namespace: string | undefined,
  ): string | undefined => {
    const target = resolvePath(path, namespace, table);
    return target?._tag === 'Symbol' ? target.symbol.name : undefined;
  };
  return signature.replaceAll(/(?<![\w.])[A-Za-z_][\w.]*/g, (path) => {
    const given = parameters.get(path);
    if (given !== undefined) return given;
    if (!/(?:^|\.)[A-Z]/.test(path) || path === 'Self') return path;
    const name = meaning(path, from);
    return name === undefined || meaning(path, to) === name ? path : name;
  });
};

const missingOperations = async (
  source: Source,
  { message, range, namespace }: ErrorContext,
  { table, open }: KnownNames,
): Promise<Fix[]> => {
  const { code } = source;
  const [, list = '', owner = ''] =
    /missing required (?:methods?|op) ((?:`\w+`(?:, )?)+) of (?:trait|service) `([\w.]+)`/.exec(
      message,
    ) ?? [];
  const named = Array.from(list.matchAll(/\w+/g), ([name]) => name);
  const body = bodyAfter(code, range.start);
  const symbol = table.get(owner);
  const declared = symbol && (await open(symbol));
  if (!body || !declared?.declaration.body) return [];
  // Operations after a final `..` would not parse.
  const isForwarding = splitStatements(code, body, ';').some(({ start }) =>
    code.startsWith('..', start),
  );
  if (isForwarding) return [];

  const header = code.slice(range.start, body.start - 1);
  const parameters = header.startsWith('impl')
    ? bindParameters(declared, header)
    : new Map<string, string>();
  if (!parameters) return [];
  const written = new Set(operationsIn(code, body).map(({ name }) => name));
  const missing = operationsIn(
    declared.source.code,
    declared.declaration.body,
  ).filter(({ name, hasBody }) => !hasBody && !written.has(name));
  if (named.some((name) => !missing.some((item) => item.name === name))) {
    return [];
  }
  const from = namespaceAt(declared.source.code, declared.declaration.start);
  const hole = createHoles(source);
  const entries = missing.map(({ signature }) => {
    const own = withoutFrom(withoutDefaults(signature));
    return `${translate(own, parameters, from, namespace, table)} { ${hole()} }`;
  });
  return [
    {
      title: holesTitle(
        'operation',
        missing.map(({ name }) => name),
      ),
      edits: addEntries(source, body, entries, ''),
      isPreferred: true,
    },
  ];
};

type Fields = {
  readonly fields: readonly Field[];
  /** Whether the code may build a value with these fields. */
  readonly isOpen: boolean;
};

const NO_FIELDS: Fields = { fields: [], isOpen: true };

/** The fields of a struct, or of a variant with named fields. */
const declaredFields = async (
  path: string,
  namespace: string | undefined,
  { table, viewer, open }: KnownNames,
): Promise<Fields> => {
  const target = resolvePath(path, namespace, table);
  if (!target) return NO_FIELDS;
  const isStruct = target._tag === 'Symbol';
  const symbol = isStruct ? target.symbol : target.owner;
  const declared = await open(symbol);
  if (!declared) return NO_FIELDS;
  const { source, declaration } = declared;
  const isHome = isAtHome(declared, symbol.file, namespace, viewer);
  if (isStruct) {
    return declaration.kind === 'struct' && declaration.body
      ? {
          fields: fieldsIn(source.code, declaration.body),
          isOpen: isHome || !isSealed(declared),
        }
      : NO_FIELDS;
  }
  const variant = variantsOf(declared).find(
    ({ name }) => name === target.member,
  );
  const payload = variant && payloadOf(source, variant);
  return payload?.bracket === '{'
    ? {
        fields: fieldsIn(source.code, payload),
        isOpen: isHome || !(variant?.isPrivate || isLinear(declared)),
      }
    : NO_FIELDS;
};

/**
 * Whether `.Rect { .. }` can be built here. Only blood knows its enum, so all
 * enums count that have such a variant with such a field.
 */
const canBuildVariant = async (
  name: string,
  field: string,
  namespace: string | undefined,
  names: KnownNames,
): Promise<boolean> => {
  const found = await Promise.all(
    names.table
      .ofKind('enum')
      .map((symbol) =>
        declaredFields(`${symbol.name}.${name}`, namespace, names),
      ),
  );
  const fitting = found.filter(({ fields }) =>
    fields.some((item) => item.name.replace('r#', '') === field),
  );
  return fitting.length === 0 || fitting.some(({ isOpen }) => isOpen);
};

const missingFields = async (
  source: Source,
  { message, range, namespace }: ErrorContext,
  names: KnownNames,
): Promise<Fix[]> => {
  const { code } = source;
  const [, quoted, bare] = /`(\w+)`|^(\w+)$/.exec(message) ?? [];
  const named = quoted ?? bare;
  const [, path] =
    /^(\.?[A-Za-z_][\w.]*)\s*(?:<[^{}]*>)?\s*\{/.exec(
      code.slice(range.start),
    ) ?? [];
  const body = bodyAfter(code, range.start);
  if (named === undefined || path === undefined || !body) return [];

  const present = new Set(
    splitStatements(code, body, ',').map(
      ({ start, end }) =>
        /^((?:r#)?\w+)\s*(?::|$)/.exec(code.slice(start, end))?.[1],
    ),
  );
  const { fields, isOpen } = await declaredFields(path, namespace, names);
  if (!isOpen) return [];
  const isBuilt =
    !path.startsWith('.') ||
    (await canBuildVariant(path.slice(1), named, namespace, names));
  if (!isBuilt) return [];
  const open = fields.filter(
    ({ name, hasDefault }) => !hasDefault && !present.has(name),
  );
  // Blood names only the first one. For `.Rect { .. }` that is all we know.
  const isKnown = open.some(({ name }) => name.replace('r#', '') === named);
  const missing = isKnown ? open.map(({ name }) => name) : [named];
  const hole = createHoles(source);
  const entries = missing.map((name) => `${name}: ${hole()}`);
  return [
    {
      title: holesTitle('field', missing),
      edits: addEntries(source, body, entries, ','),
      isPreferred: true,
    },
  ];
};

const NUMBER =
  /^\(*(-?(?:0x_*[\da-f][\da-f_]*|0o_*[0-7][0-7_]*|0b_*[01][01_]*|\d[\d_]*(\.\d[\d_]*)?(e[+-]?\d+)?))\)*$/i;
const MAX_I64 = 2n ** 63n - 1n;

/** The types that a number can have, without the rarely used ones. */
const typesOfNumber = (text: string): string[] => {
  const [, number = '', fraction, exponent] = NUMBER.exec(text.trim()) ?? [];
  if (number === '') return [];
  if (fraction !== undefined || exponent !== undefined) return ['f64'];
  const isNegative = number.startsWith('-');
  const value = BigInt(number.replace('-', '').replaceAll('_', ''));
  if (isNegative) return value <= MAX_I64 + 1n ? ['i64'] : [];
  if (value > MAX_I64) return value < 2n ** 64n ? ['u64'] : [];
  return ['u64', 'i64'];
};

const NEEDS_TYPE = 'needs a type: write ';

/** The number that blood knows no type for, and the types to choose from. */
const openNumber = (
  { code, units }: Source,
  {
    code: error,
    message,
    range,
  }: Pick<ErrorContext, 'code' | 'message' | 'range'>,
): { readonly at: Range; readonly types: readonly string[] } | undefined => {
  if (error !== 'untyped_literal' && error !== 'type_mismatch') {
    return undefined;
  }
  const marked = code.slice(range.start, range.end);
  const number = NUMBER.exec(marked)?.[1];
  if (number === undefined) return undefined;
  const start = range.start + marked.indexOf(number);
  const at = { start, end: start + number.length };
  const types = typesOfNumber(number);
  // Our own text has replaced the one of blood.
  if (message.includes(NEEDS_TYPE)) {
    return { at, types: types.filter((type) => message.includes(type)) };
  }
  if (error === 'untyped_literal') {
    const unit = units.find((item) => item.start <= start && start < item.end);
    // It is compared with another number, which can be a negative one.
    const isSigned =
      message.includes('fits every operand') &&
      /(?<![\w)\]]\s*)-\d/.test(code.slice(unit?.start, unit?.end));
    return {
      at,
      types: isSigned ? types.filter((type) => type !== 'u64') : types,
    };
  }
  if (!message.includes('type is still open')) return undefined;
  // The first number of a list gives all of them their type.
  const open = code.slice(0, range.start).trimEnd().length - 1;
  const close = code[open] === '[' ? closingBracket(code, open) : undefined;
  const items = code
    .slice(open + 1, close)
    .split(';', 1)[0]
    ?.replace(/,\s*$/, '')
    .split(',')
    .map(typesOfNumber);
  if (close === undefined || !items) return undefined;
  return {
    at,
    types: types.filter((type) => items.every((item) => item.includes(type))),
  };
};

/** A text for a number without a type, which blood explains in its own terms. */
export const explainNumber = (
  source: Source,
  error: Pick<ErrorContext, 'code' | 'message' | 'range'>,
): string | undefined => {
  const open = openNumber(source, error);
  if (!open || open.types.length === 0) return undefined;
  const number = source.code.slice(open.at.start, open.at.end);
  const choices = open.types.map((type) => `\`${number}${type}\``).join(' or ');
  return `The number \`${number}\` ${NEEDS_TYPE}${choices}, or give the variable or parameter a type.`;
};

const numberTypes = (source: Source, error: ErrorContext): Fix[] => {
  const open = openNumber(source, error);
  if (!open) return [];
  const number = source.code.slice(open.at.start, open.at.end);
  return open.types.map((type) => ({
    title: `Change to \`${number}${type}\``,
    edits: [insert(open.at.end, type)],
    // With more than one type the user has to choose.
    ...(open.types.length === 1 ? { isPreferred: true } : {}),
  }));
};

const LET_MUT = /\blet(?:\s+assert)?\s+(mut\s+)(?=[\w.([])/g;

const replacedSyntax = (
  source: Source,
  { message, range: { start } }: ErrorContext,
): Fix[] => {
  const { code } = source;
  const old = /^`([^`]+)` (?:was removed|is not valid syntax)/.exec(
    message,
  )?.[1];
  const replace = (pattern: RegExp, title: string, text: string): Fix[] => {
    const found = pattern.exec(code.slice(start));
    return found
      ? [
          {
            title,
            edits: [{ start, end: start + found[0].length, text }],
            isPreferred: true,
          },
        ]
      : [];
  };

  switch (old) {
    case 'let mut':
    case 'let assert mut': {
      const all = Array.from(code.matchAll(LET_MUT), (match) => {
        const end = match.index + match[0].length;
        return { start: end - (match[1]?.length ?? 0), end, text: '' };
      });
      const edit = all.find((item) => item.start === start);
      if (!edit) return [];
      return [
        { title: 'Remove `mut`', edits: [edit], isPreferred: true },
        // Blood reports only the first one in a file.
        ...(all.length > 1
          ? [
              {
                title: `Remove \`mut\` from all ${all.length} \`let\`s in this file`,
                edits: all,
              },
            ]
          : []),
      ];
    }
    case 'copy struct':
    case 'copy enum': {
      const line = code.lastIndexOf('\n', start - 1) + 1;
      const word = /^copy\s+/.exec(code.slice(start));
      if (!word || code.slice(line, start).includes('@')) return [];
      const site: DeclarationSite = {
        start: line,
        name: { start, end: start },
        body: undefined,
        fullName: '',
        kind: '',
      };
      const derive = addDerive(source, site, 'Copy');
      const end = start + word[0].length;
      return [
        {
          title: 'Change to `@derive(Copy)`',
          // Two edits at one place would have no certain order.
          edits:
            derive.start === start
              ? [{ start, end, text: derive.text }]
              : [derive, { start, end, text: '' }],
          isPreferred: true,
        },
      ];
    }
    case 'recur':
      return replace(/^recur(?=\()/, 'Change to `continue`', 'continue');
    case 'region { .. }':
      return replace(
        /^region(?=\s*\{)/,
        'Change to `provide { std.mem.Arena }`',
        'provide { std.mem.Arena }',
      );
    case 'assert let':
      return replace(/^assert\s+let\b/, 'Change to `let assert`', 'let assert');
    default:
      return [];
  }
};

/** Changes only the last name, unlike the fix for a path that is not bound. */
const misspeltMember = (
  { code }: Source,
  { message, range }: ErrorContext,
): Fix[] => {
  const name = /no (?:`(\w+)` field|method `(\w+)`) on /.exec(message);
  const wrong = name?.[1] ?? name?.[2];
  const right = /did you mean `(\w+)`\?/.exec(message)?.[1];
  if (wrong === undefined || right === undefined) return [];
  const word = `(?<!\\w)${wrong}(?!\\w)`;
  const marked = code.slice(range.start, range.end);
  const [found, ...others] = marked.matchAll(new RegExp(word, 'g'));
  const atEnd = new RegExp(`${word}$`).exec(marked);
  // Of a call on more than one line only the first line can be marked.
  const after = new RegExp(`^\\s*\\.\\s*(?=${wrong}(?!\\w))`).exec(
    code.slice(range.end),
  );
  const start = ((): number | undefined => {
    if (atEnd) return range.start + atEnd.index;
    if (found) return others.length > 0 ? undefined : range.start + found.index;
    return after ? range.end + after[0].length : undefined;
  })();
  return start === undefined
    ? []
    : [
        {
          title: `Change to \`${right}\``,
          edits: [{ start, end: start + wrong.length, text: right }],
          isPreferred: true,
        },
      ];
};

/** Lets a function change a parameter, as blood proposes. */
const mutableParameter = (
  { code, units }: Source,
  { message, range: { start } }: ErrorContext,
): Fix[] => {
  const name = /^\w+/.exec(code.slice(start))?.[0];
  const unit = units.find((item) => item.start <= start && start < item.end);
  // An operation must keep the signature of its trait or service.
  if (name === undefined || unit?.symbol === undefined) return [];
  if (!message.includes('declare it `mut` in the signature')) return [];
  const header = code.slice(unit.start, unit.body.start - 1);
  const parameter = new RegExp(`[(,]\\s*(?=${name}\\s*:)`).exec(header);
  return parameter
    ? [
        {
          title: `Take \`${name}\` with \`mut\``,
          edits: [
            insert(unit.start + parameter.index + parameter[0].length, 'mut '),
          ],
        },
      ]
    : [];
};

/** `askNames` is only called for errors that are about a declaration. */
export const generateFixes = async (
  source: Source,
  error: ErrorContext,
  askNames: () => Promise<KnownNames | undefined>,
): Promise<Fix[]> => {
  const withNames = async (fix: typeof missingArms): Promise<Fix[]> => {
    const names = await askNames();
    return names ? fix(source, error, names) : [];
  };
  switch (error.code) {
    case 'non_exhaustive_match':
      return error.message.includes('no arm matches')
        ? withNames(missingArms)
        : [];
    case 'layer_service_mismatch':
    case 'type_mismatch':
      return error.message.includes('missing required')
        ? withNames(missingOperations)
        : numberTypes(source, error);
    case 'missing_struct_field':
      return withNames(missingFields);
    case 'untyped_literal':
      return numberTypes(source, error);
    case 'old_syntax':
    case 'syntax_error':
      return replacedSyntax(source, error);
    case 'unknown_field':
    case 'dot_call':
      return misspeltMember(source, error);
    case 'cannot_mutate_immutable_borrow':
      return mutableParameter(source, error);
    default:
      return [];
  }
};

/**
 * A search for an enum opens all of them, on each move of the cursor in a
 * `match` with an error. A symbol is made anew when its file changes.
 */
const opened = new WeakMap<BloodSymbol, Declared>();

/** The names that a document can use, for `generateFixes`. */
export const knownNames = async (
  lookup: Pick<NameLookup, 'contextOf' | 'open' | 'typeBeforeDot'>,
  document: TextDocument,
  token: CancellationToken,
): Promise<KnownNames | undefined> => {
  const context = await lookup.contextOf(document);
  return (
    context && {
      table: context.table,
      viewer: context.viewer,
      open: async (symbol) => {
        const known = opened.get(symbol);
        if (known) return known;
        const found = await lookup.open(context, { _tag: 'Symbol', symbol });
        if (found) opened.set(symbol, found);
        return found;
      },
      matchedType: (arms) => lookup.typeBeforeDot(context, arms, arms, token),
    }
  );
};
