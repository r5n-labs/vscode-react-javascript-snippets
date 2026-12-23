import { maskLiterals } from './scan';
import { openBrackets, splitStatements, type OpenBracket } from './statements';
import { readSource, type Source } from './typedHoles';

/** What the source around a cursor allows, without a question to the compiler. */

/** Whether code can be written at an offset: not in a comment or a literal. */
export const isCodeAt = (text: string, offset: number): boolean =>
  // A letter there stays only if it would be code, also in `${...}` and `$name`.
  maskLiterals(`${text.slice(0, offset)}x${text.slice(offset)}`)[offset] ===
  'x';

export type Place = {
  /** The keyword of the declaration around the offset, such as `fn`. */
  readonly kind: string | undefined;
  /** The brackets that are open there, the innermost first. */
  readonly open: readonly OpenBracket[];
  /** Whether a declaration can start there, after a line end or a `;`. */
  readonly isStart: boolean;
  /** Whether a value or a type is written there, as after `=` and `:`. */
  readonly isValue: boolean;
};

const DECLARATION =
  /^[ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern)[ \t]+)*(fn|struct|enum|trait|type|const|service|layer|bundle|impl|test|prop|namespace)\b/gm;
const DECLARATION_START =
  /(?:^|;)[ \t]*(?:@[\w.]+(?:\([^()]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern)[ \t]+)*$/;

const unitAt = (
  { units }: Source,
  offset: number,
): Source['units'][number] | undefined =>
  units.find(({ start, end }) => start <= offset && offset < end);

/** How many more brackets a piece of code opens than it closes. */
const depthOf = (code: string): number =>
  code.replaceAll(/[^([{]/g, '').length -
  code.replaceAll(/[^)\]}]/g, '').length;

/** The last declaration before an offset that is no member of another one. */
const declarationBefore = (
  code: string,
  offset: number,
): RegExpExecArray | undefined => {
  let found: RegExpExecArray | undefined;
  let depth = 0;
  let counted = 0;
  for (const match of code.slice(0, offset).matchAll(DECLARATION)) {
    // The first column starts anew, also after brackets that do not match.
    const isIndented = /^[ \t]/.test(match[0]);
    depth = isIndented ? depth + depthOf(code.slice(counted, match.index)) : 0;
    counted = match.index;
    if (depth <= 0) found = match;
  }
  return found;
};

const VALUE_START = /[=:]|->|\b(?:where|requires|ensures)\b/;

const withoutBrackets = (code: string): string => {
  const shorter = code.replaceAll(/[([{][^()[\]{}]*[)\]}]/g, '_');
  return shorter === code ? code : withoutBrackets(shorter);
};

/** Whether the member or declaration that ends `code` has come to a value. */
const endsInValue = (code: string): boolean => {
  // A letter at the end belongs to the same member as the cursor.
  const written = `${withoutBrackets(code)}x`;
  const range = { start: 0, end: written.length };
  const member = splitStatements(written, range, ',;').at(-1);
  return VALUE_START.test(written.slice(member?.start));
};

/** Also works in a function whose brackets do not match yet. */
export const placeAt = ({ code }: Source, offset: number): Place => {
  const line = code.slice(code.lastIndexOf('\n', offset - 1) + 1, offset);
  const item = declarationBefore(code, offset);
  const start = item?.index ?? 0;
  const open = openBrackets(code, start, offset);
  const [inner] = open;
  return {
    kind: item?.[1],
    open,
    isStart: DECLARATION_START.test(line),
    isValue: endsInValue(code.slice(inner ? inner.offset + 1 : start, offset)),
  };
};

const CLOSERS: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
};
const NEXT_DECLARATION = /^[a-z@]/gm;

/**
 * The source with an end for the brackets that are still open at an offset, so
 * that an unfinished function is a unit like all others.
 */
export const closeAt = (source: Source, offset: number): Source => {
  if (unitAt(source, offset)) return source;
  const { open } = placeAt(source, offset);
  if (open.length === 0) return source;
  const { code, text } = source;
  NEXT_DECLARATION.lastIndex = offset;
  const next = NEXT_DECLARATION.exec(code)?.index ?? code.length;
  const closers = open.map(({ bracket }) => CLOSERS[bracket] ?? '').join('');
  return readSource(`${text.slice(0, offset)}${closers}\n${text.slice(next)}`);
};

const words = (list: string): readonly string[] => list.split(' ');

/** What can start a declaration or a member, and what can follow its name. */
type Level = {
  readonly starts: readonly string[];
  readonly clauses: readonly string[];
};
const TOP_LEVEL: Level = {
  starts: words(
    'bundle const enum extern fn impl layer linear namespace priv prop pub service shareable struct test trait type',
  ),
  clauses: words('default fails for from needs provide requires self where'),
};
const FIELDS: Level = { starts: words('priv pub'), clauses: [] };
const OPERATIONS: Level = {
  starts: words('fn priv pub'),
  clauses: words('fails from needs'),
};
const MEMBERS: Readonly<Record<string, Level>> = {
  struct: FIELDS,
  enum: FIELDS,
  trait: OPERATIONS,
  impl: OPERATIONS,
  service: OPERATIONS,
  layer: { ...OPERATIONS, starts: words('defer fn let priv pub') },
};
/** The words in values and types, also where no statements can stand. */
const VALUES = words(
  'catch else false fn if is loop match provide true try view',
);
const IN_CODE = words(
  'all assert break catch continue defer else errdefer fail fails false fn for fork from if in is let loop match move mut needs provide quote race race_ok return scope true try view while with_timeout',
);

/** Undefined where code stands. */
const levelAt = ({ kind = '', open }: Place): Level | undefined => {
  const [inner] = open;
  if (!inner) return TOP_LEVEL;
  // A variant can have fields in braces too.
  const isBody = open.length === 1 || kind === 'enum';
  return isBody && inner.bracket === '{' ? MEMBERS[kind] : undefined;
};

/** The attributes that Blood knows outside its own library. */
export const ATTRIBUTES = words(
  'align budget cold derive export inline overflow repr seed skip tag target timeout trials',
);

/** The words of the language that fit a place. */
export const keywordsAt = (place: Place): string[] => {
  const { kind, open, isStart, isValue } = place;
  const self = kind === 'trait' || kind === 'impl' ? ['Self'] : [];
  const level = levelAt(place);
  if (!level) return [...IN_CODE, ...self];
  // A value can go on in the next line, but a member can start there too.
  const canStart = isStart || (open.length > 0 && !isValue);
  return [
    ...(isValue ? VALUES : []),
    ...(canStart ? level.starts : []),
    ...level.clauses,
    ...self,
  ];
};

/** Declarations with statements inside, where variables can be visible. */
const WITH_CODE = new Set(words('fn impl layer prop service test trait'));

export const canHaveVariables = ({ kind, open }: Place): boolean =>
  open.length > 0 && kind !== undefined && WITH_CODE.has(kind);
