import { maskLiterals } from './scan';
import { openBrackets, type OpenBracket } from './statements';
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
  /** Whether a declaration can start there. */
  readonly isLineStart: boolean;
};

const DECLARATION =
  /^(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern)[ \t]+)*(fn|struct|enum|trait|type|const|service|layer|bundle|impl|test|prop|namespace)\b/gm;
const LINE_START =
  /^[ \t]*(?:@[\w.]+(?:\([^()]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern)[ \t]+)*$/;

const unitAt = (
  { units }: Source,
  offset: number,
): Source['units'][number] | undefined =>
  units.find(({ start, end }) => start <= offset && offset < end);

/** Also works in a function whose brackets do not match yet. */
export const placeAt = (source: Source, offset: number): Place => {
  const { code } = source;
  const line = code.slice(code.lastIndexOf('\n', offset - 1) + 1, offset);
  const isLineStart = LINE_START.test(line);
  const item = [...code.slice(0, offset).matchAll(DECLARATION)].at(-1);
  const open = openBrackets(code, item?.index ?? 0, offset);
  if (open.length > 0) return { kind: item?.[1], open, isLineStart };
  // An indented test is no line that `DECLARATION` finds.
  const unit = unitAt(source, offset);
  return unit
    ? { kind: 'fn', open: openBrackets(code, unit.start, offset), isLineStart }
    : { kind: item?.[1], open, isLineStart };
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

const DECLARATIONS = words(
  'bundle const enum extern fn impl layer linear namespace priv prop pub service shareable struct test trait type',
);
/** What follows the name or the parameters of a declaration. */
const CLAUSES = words(
  'default fails for from needs provide requires self view where',
);
const IN_CODE = words(
  'all assert break catch continue defer else errdefer fail fails false for fork from if in is let loop match move mut needs provide race race_ok return scope true try view while with_timeout',
);
const FIELDS = words('priv pub view');
const OPERATIONS = words('fails fn from needs priv pub view');
const MEMBERS: Readonly<Record<string, readonly string[]>> = {
  struct: FIELDS,
  enum: FIELDS,
  trait: OPERATIONS,
  impl: OPERATIONS,
  service: OPERATIONS,
  layer: [...OPERATIONS, 'let'],
};

/** The attributes that Blood knows outside its own library. */
export const ATTRIBUTES = words(
  'align budget cold derive export inline overflow repr seed skip tag target timeout trials',
);

/** The words of the language that fit a place. */
export const keywordsAt = ({ kind, open, isLineStart }: Place): string[] => {
  const members = kind === undefined ? undefined : MEMBERS[kind];
  const self = kind === 'trait' || kind === 'impl' ? ['Self'] : [];
  if (open.length === 0) {
    return [...(isLineStart ? DECLARATIONS : []), ...CLAUSES, ...self];
  }
  return [...((open.length === 1 && members) || IN_CODE), ...self];
};

/** Declarations with statements inside, where variables can be visible. */
const WITH_CODE = new Set(words('fn impl layer prop service test trait'));

export const canHaveVariables = ({ kind, open }: Place): boolean =>
  open.length > 0 && kind !== undefined && WITH_CODE.has(kind);
