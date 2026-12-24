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

const afterBrackets = (code: string, from: number, bracket = ''): number => {
  const open = bracket === '' ? from : code.indexOf(bracket, from);
  return (closingBracket(code, open) ?? code.length) + 1;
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
  const canHaveBraces = !isMatched(code, start);
  let offset = start;
  while (offset < code.length) {
    const nameEnd = endOf(NAME, code, offset) ?? offset;
    const name = code.slice(offset, nameEnd).replace('r#', '');
    offset = endOf(TYPES, code, nameEnd) ?? nameEnd;
    const hasList = code[offset] === '(';
    if (hasList) offset = afterBrackets(code, offset);
    const hasClosure =
      canHaveBraces && endOf(CLOSURE, code, offset) !== undefined;
    if (hasClosure) offset = afterBrackets(code, offset, '{');
    const isCall = hasList || hasClosure;
    const isWanted = isCall && name === wanted && code[offset] !== '?';
    if (isWanted && !isRuledOut(offset)) return offset;
    const hasFields =
      canHaveBraces &&
      !isCall &&
      name !== '' &&
      endOf(FIELDS, code, offset) !== undefined;
    if (hasFields) offset = afterBrackets(code, offset, '{');
    while (/[[(?]/.test(code[offset] ?? '')) {
      offset = code[offset] === '?' ? offset + 1 : afterBrackets(code, offset);
    }
    const next = endOf(DOT, code, offset);
    if (next === undefined) return undefined;
    offset = next;
  }
  return undefined;
};
