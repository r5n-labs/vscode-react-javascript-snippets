import {
  closingBracket,
  expressionStart,
  openBrackets,
  openingBracket,
  type Range,
} from './statements';
import type { Source } from './typedHoles';

/** What the text alone tells about names. Nothing here needs the editor. */

const WORD = /[A-Za-z_]\w*/;

export const wordAt = (code: string, offset: number): Range | undefined => {
  const before = /[A-Za-z_]?\w*$/.exec(code.slice(0, offset).slice(-200));
  const start = offset - (before?.[0].length ?? 0);
  const word = WORD.exec(code.slice(start, start + 200));
  if (word?.index !== 0) return undefined;
  return { start, end: start + word[0].length };
};

/** Where the word at `start` begins with its `r#`, as in `r#type`. */
export const nameStart = (code: string, start: number): number =>
  /(?:^|\W)r#$/.test(code.slice(Math.max(0, start - 3), start))
    ? start - 2
    : start;

/** The names and dots that end with the word at `start`. */
export const pathStart = (code: string, start: number): number => {
  const from = nameStart(code, start);
  const path = /(?:(?:r#)?[A-Za-z_]\w*\.)*$/.exec(
    code.slice(0, from).slice(-300),
  );
  return from - (path?.[0].length ?? 0);
};

/**
 * The line where the declaration around an offset starts. The compiler reports
 * at most one error for each of them.
 */
export const itemStart = (code: string, offset: number): number =>
  [...code.slice(0, offset + 1).matchAll(/^[A-Za-z@]/gm)].at(-1)?.index ?? 0;

/** The text before `=>` that can bind names: a pattern or parameters. */
const headerBefore = (code: string, arrow: number): string => {
  const end = code.slice(0, arrow).trimEnd().length;
  const open = /[)}]/.test(code[end - 1] ?? '')
    ? openingBracket(code, end - 1)
    : undefined;
  const line = code.lastIndexOf('\n', (open ?? end) - 1) + 1;
  return code.slice(line, end);
};

/** What follows these can bind names, up to the end of the match. */
const BINDINGS =
  /\blet\s[^=;]*|\bfor\s[^{};]*?\sin\b|\bloop\s*\([^{]*|\bis\s[^\n]*/g;

/**
 * Whether the code seems to bind a variable with this name before the end of
 * the line at `offset`. It can be wrong only by saying yes.
 */
export const canBeLocal = (
  { code, units }: Source,
  offset: number,
  name: string,
): boolean => {
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  const start = unit?.start ?? itemStart(code, offset);
  const lineEnd = code.indexOf('\n', offset);
  // `[line.total() for line in lines]` uses a name before it is bound.
  const text = code.slice(start, lineEnd < 0 ? undefined : lineEnd);
  const places = [
    ...Array.from(text.matchAll(BINDINGS), ([place]) => place),
    ...Array.from(text.matchAll(/=>/g), ({ index }) =>
      headerBefore(code, start + index),
    ),
  ];
  const [signature = ''] = /^[^{]*/.exec(text) ?? [];
  const isParameter = new RegExp(`(?<![\\w.])${name}\\s*:`).test(signature);
  const isBound = new RegExp(`(?<![\\w.])${name}(?!\\w|\\s*[({.])`);
  return isParameter || places.some((place) => isBound.test(place));
};

/** Whether `is` binds a name earlier on the line, as in `x is .Some(y) && y`. */
export const isBoundInLine = (
  code: string,
  offset: number,
  name: string,
): boolean => {
  const line = code.slice(code.lastIndexOf('\n', offset - 1) + 1, offset);
  return new RegExp(`\\bis\\s.*(?<![\\w.])${name}(?!\\w|\\s*[({.])`).test(line);
};

/**
 * Whether an arm can start here without a comma before it. A name with a
 * capital always starts one. Before that is typed, a dot that is deeper than
 * the first arm continues the value of the last one.
 */
const startsArm = (code: string, open: number, start: number): boolean => {
  const columnOf = (offset: number): number =>
    offset - (code.lastIndexOf('\n', offset - 1) + 1);
  if (/^\.?[A-Z]/.test(code.slice(start, start + 2))) return true;
  const first = open + 1 + code.slice(open + 1).search(/\S/);
  return columnOf(start) <= columnOf(first);
};

/**
 * Where the value ends that the pattern at `start` is compared with, or the
 * type itself where the code already tells it. The dot before the name of a
 * variant can be left out.
 */
export const matchedValue = (
  { code, units }: Source,
  start: number,
): { readonly end: number } | { readonly type: string } | undefined => {
  const before = code.slice(0, start).trimEnd();
  const asked = /\s+is(?:\s+\.?[^&{};]*\|)?$/.exec(before.slice(-300));
  if (asked) return { end: before.length - asked[0].length };

  if (/\blet$/.test(before)) {
    const [, value = ''] =
      /^\.?[^=]*=\s*([\s\S]*?)\s*\belse\s*\{/.exec(
        code.slice(start, start + 2000),
      ) ?? [];
    if (/^try\b/.test(value)) return { type: 'std.Result' };
    const from = value === '' ? -1 : code.indexOf(value, start);
    return from < 0 ? undefined : { end: from + value.length };
  }

  const unit = units.find((item) => item.start <= start && start < item.end);
  const [inner] = unit ? openBrackets(code, unit.start, start) : [];
  if (inner?.bracket !== '{') return undefined;
  const isNewLine = /\n[ \t]*$/.test(code.slice(0, start));
  const isArm =
    /[{,|]$/.test(before) ||
    (isNewLine ? startsArm(code, inner.offset, start) : before.endsWith('}'));
  if (!isArm) return undefined;
  const head = code.slice(0, inner.offset).trimEnd();
  const value = /\bmatch\s+([^{};\n]*)$/.exec(head)?.[1];
  if (value === undefined) return undefined;
  return /^try\b/.test(value) ? { type: 'std.Result' } : { end: head.length };
};

/** Where a value such as `.Some(x)` or `.Rect { w: 1 }` ends. */
export const variantEnd = (code: string, dot: number, end: number): number => {
  const line = code.slice(code.lastIndexOf('\n', dot - 1) + 1, dot);
  // Braces after `if x == .Dot` start a block.
  const isHeader = /\b(?:if|while|for|match)\b[^{}]*$/.test(line);
  const payload = (isHeader ? /^\(/ : /^(?:\(|[ \t]*\{)/).exec(code.slice(end));
  if (!payload) return end;
  const close = closingBracket(code, end + payload[0].length - 1);
  return close === undefined ? end : close + 1;
};

/** The text without the types at its end, as in `Pair<Vec<u64>>`. */
const withoutTypes = (code: string): string => {
  const last = code.length - 1;
  if (!/[^-=]>$/.test(code)) return code;
  let depth = 0;
  for (let offset = last; offset > last - 300; offset -= 1) {
    const character = code[offset];
    if (character === '>' && code[offset - 1] !== '-') depth += 1;
    if (character === '<') depth -= 1;
    if (depth === 0) return code.slice(0, offset);
  }
  return code;
};

/** What the names before a colon belong to, as in `Line { count: 1 }`. */
export type LabelPlace =
  | { readonly _tag: 'Type'; readonly path: string }
  /** `.Rect { w: 1 }` or `.{ w: 1 }`: only the compiler knows the type. */
  | { readonly _tag: 'Variant'; readonly dot: number; readonly end: number }
  | { readonly _tag: 'Call'; readonly bracket: number };

export const labelPlace = (
  { code, units }: Source,
  offset: number,
): LabelPlace | undefined => {
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  // Parameters have a colon too.
  if (unit && offset < unit.body.start) return undefined;
  const start = unit?.start ?? itemStart(code, offset);
  const [inner] = openBrackets(code, start, offset);
  if (inner?.bracket === '(') return { _tag: 'Call', bracket: inner.offset };
  if (inner?.bracket !== '{') return undefined;
  const head = code.slice(0, inner.offset).trimEnd();
  // The type before the body of a function is what it returns.
  const isBody = unit
    ? inner.offset === unit.body.start - 1
    : /->[^{}()]*$/.test(head);
  if (isBody) return undefined;
  if (/(?:^|[^\w.)\]?])\s*\.$/.test(head.slice(-200))) {
    return { _tag: 'Variant', dot: head.length - 1, end: head.length };
  }
  const named = withoutTypes(head);
  const path = /[A-Za-z_][\w.]*$/.exec(named)?.[0];
  if (path === undefined) return undefined;
  const dot = named.length - path.length - 1;
  if (code[dot] !== '.') return { _tag: 'Type', path };
  return expressionStart(code, dot) === undefined
    ? { _tag: 'Variant', dot, end: head.length }
    : undefined;
};
