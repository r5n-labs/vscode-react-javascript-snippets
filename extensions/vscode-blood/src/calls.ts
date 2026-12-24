import { closingBracket } from './statements';

const NAME = /(?:r#)?\w+/y;
const TYPES = /<[\w\s.,<>()[\]#]*>(?=\()/y;
/** The next call of a chain can stand on a line of its own. */
const DOT = /\s*\.(?!\.)\s*/y;
/** The closure of a call, such as `each(n) { x => ... }`. */
const CLOSURE = /\s*\{\s*(?:\([^(){}]*\)|[\w\s,]*)=>/y;
/** A value with fields, such as `Point { x: 1 }`. */
const FIELDS = /\s*\{/y;

/** The end of a match that starts exactly at an offset. */
const endOf = (
  pattern: RegExp,
  code: string,
  offset: number,
): number | undefined => {
  pattern.lastIndex = offset;
  return pattern.test(code) ? pattern.lastIndex : undefined;
};

/** Behind the bracket that closes the one at an offset, if there is one. */
const afterBrackets = (code: string, open: number): number | undefined => {
  const close = closingBracket(code, open);
  return close === undefined ? undefined : close + 1;
};

/**
 * Whether an expression is what a `match` takes apart. Blood reads the next `{`
 * there as the start of the arms, never as a closure or a value with fields.
 */
const isMatched = (code: string, start: number): boolean => {
  let depth = 0;
  for (let at = start - 1; at >= 0; at -= 1) {
    const character = code[at] ?? '';
    if (')]'.includes(character)) depth += 1;
    if ('(['.includes(character)) depth -= 1;
    if (depth < 0) return false;
    if (depth > 0) continue;
    if ('{};'.includes(character)) return false;
    if (/(?<![\w.#])match$/.test(code.slice(Math.max(0, at - 5), at + 1))) {
      return !/\w/.test(code[at + 1] ?? '');
    }
  }
  return false;
};

/** One part of a chain such as `cart.first(1)?.items[0]`. */
export type ChainPart = {
  /** Without `r#`; empty for brackets, as in `(a + b).total`. */
  readonly name: string;
  readonly nameEnd: number;
  readonly isCall: boolean;
  /** Behind the arguments, but before a `?` and an index. */
  readonly callEnd: number;
  /** Behind everything that belongs to the part. */
  readonly end: number;
};

/**
 * The parts of the chain that starts at an offset, without looking into any
 * brackets. Undefined if a bracket is not closed.
 */
export const chainAt = (
  code: string,
  start: number,
): readonly ChainPart[] | undefined => {
  const canHaveBraces = !isMatched(code, start);
  const parts: ChainPart[] = [];
  let next: number | undefined = start;
  while (next !== undefined && next < code.length) {
    const nameEnd: number = endOf(NAME, code, next) ?? next;
    const name = code.slice(next, nameEnd).replace('r#', '');
    let end: number | undefined = endOf(TYPES, code, nameEnd) ?? nameEnd;
    const hasList = code[end] === '(';
    if (hasList) end = afterBrackets(code, end);
    if (end === undefined) return undefined;
    const hasClosure = canHaveBraces && endOf(CLOSURE, code, end) !== undefined;
    if (hasClosure) end = afterBrackets(code, code.indexOf('{', end));
    if (end === undefined) return undefined;
    const isCall = hasList || hasClosure;
    const callEnd = end;
    const hasFields =
      canHaveBraces &&
      !isCall &&
      name !== '' &&
      endOf(FIELDS, code, end) !== undefined;
    if (hasFields) end = afterBrackets(code, code.indexOf('{', end));
    while (end !== undefined && /[[(?]/.test(code[end] ?? '')) {
      end = code[end] === '?' ? end + 1 : afterBrackets(code, end);
    }
    if (end === undefined) return undefined;
    parts.push({ name, nameEnd, isCall, callEnd, end });
    next = endOf(DOT, code, end);
  }
  return parts;
};

/**
 * Where the first call of a function without a `?` ends. Blood marks only the
 * start of the whole expression, such as `cart` in `cart.first().price()`.
 * Another type can have a method of the same name, so a call can be ruled out.
 */
export const callEnd = (
  code: string,
  start: number,
  callee: string,
  isRuledOut: (end: number) => boolean = () => false,
): number | undefined => {
  const wanted = callee.slice(callee.lastIndexOf('.') + 1);
  return chainAt(code, start)?.find(
    (part) =>
      part.isCall &&
      part.name === wanted &&
      code[part.callEnd] !== '?' &&
      !isRuledOut(part.callEnd),
  )?.callEnd;
};
