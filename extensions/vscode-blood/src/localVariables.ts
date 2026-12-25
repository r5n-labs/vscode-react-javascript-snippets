/**
 * Finds the places of a variable in its function, by the text alone. The
 * result is a proposal: only the compiler knows whether it is right.
 */

import { nameStart } from './nameText';
import {
  bracketAround,
  closingBracket,
  codeAfter,
  codeBefore,
  findBlocks,
  headingAt,
  isFinished,
  openingBracket,
  otherAngle,
  startsStatement,
  typeEnd,
  type Block,
  type CodeUnit,
  type Range,
} from './statements';
import type { SymbolTable } from './symbols';
import { assignmentIn, type Source } from './typedHoles';
import { findWords, isLabel } from './uses';

export type LocalVariable = {
  readonly name: string;
  /**
   * Where it gets its value. An arm such as `.A { x } | .B { x } =>` has two
   * places for one variable.
   */
  readonly declared: readonly number[];
  /** All of its places, the declaration too, in the order of the text. */
  readonly places: readonly number[];
  readonly isParameter: boolean;
};

type Scope = {
  readonly declared: readonly number[];
  /** Where the name means this variable, unless an inner scope has it too. */
  readonly visible: readonly Range[];
};

const contains = ({ start, end }: Range, offset: number): boolean =>
  start <= offset && offset < end;

const isAfterDot = (code: string, start: number): boolean =>
  /(?<!\.)\.\s*$/.test(code.slice(0, nameStart(code, start)).slice(-80));

const after = (code: string, start: number, name: string): string =>
  code.slice(start + name.length, start + name.length + 200);

/** Whether a statement, or an argument without a comma, ends with this line. */
const isLineEnd = (code: string, at: number): boolean =>
  code[at] === '\n' && isFinished(code, { start: at, end: at + 1 });

/** Without `r#` these cannot name a variable. Words such as `from` can. */
const KEYWORDS = new Set(
  'break const continue else ensures false fn for if let loop match move mut namespace provide region requires return self struct test true try while'.split(
    ' ',
  ),
);

const isKeyword = (code: string, start: number, name: string): boolean =>
  KEYWORDS.has(name) && nameStart(code, start) === start;

const wordsIn = (code: string, { start, end }: Range, name: string): number[] =>
  findWords(code.slice(start, end), name)
    .map((at) => start + at)
    .filter((at) => !isKeyword(code, at, name));

/**
 * The types in `(a: Vec<u8>, b: u8) -> bool`. In braces a colon stands between
 * a label and a pattern.
 */
const typesIn = (code: string, { start, end }: Range): Range[] => {
  const types: Range[] = [];
  for (let at = start; at < end; at += 1) {
    const isResult = code.startsWith('->', at);
    if (code[at] !== ':' && !isResult) continue;
    const around = bracketAround(code, start, at);
    if (around !== undefined && code[around] === '{') continue;
    let depth = 0;
    let last = at + 1;
    while (last < end && (depth > 0 || !/[,)\]}]/.test(code[last] ?? ''))) {
      const character = code[last] ?? '';
      if (depth === 0 && isLineEnd(code, last)) break;
      if ('([{<'.includes(character)) depth += 1;
      const isArrow = character === '>' && /[-=]/.test(code[last - 1] ?? '');
      if (')]}>'.includes(character) && !isArrow) depth -= 1;
      last += 1;
    }
    types.push({ start: at, end: last });
    at = last;
  }
  return types;
};

/** The places in a pattern that give the name a value. */
const boundIn = (code: string, pattern: Range, name: string): number[] => {
  const types = typesIn(code, pattern);
  return wordsIn(code, pattern, name).filter((at) => {
    if (types.some((type) => contains(type, at))) return false;
    // `.Some(` and `Line {` name what is taken apart.
    if (isAfterDot(code, at)) return false;
    const next = after(code, at, name);
    if (/^\s*[({.]/.test(next)) return false;
    const around = bracketAround(code, pattern.start, at);
    const isInBraces = around !== undefined && code[around] === '{';
    // In braces a label stands before the colon, elsewhere the variable.
    return !isInBraces || !/^\s*:/.test(next);
  });
};

/** The first match of a word outside all brackets of a range. */
const wordOutside = (
  code: string,
  { start, end }: Range,
  word: RegExp,
): number | undefined =>
  Array.from(
    code.slice(start, end).matchAll(word),
    ({ index }) => start + index,
  ).find((at) => bracketAround(code, start, at) === undefined);

const FOR = /(?<![\w.#])for\b/g;
const IN = /(?<![\w.#])in\b/g;
const IF = /(?<![\w.#])if\b/g;

const parameterScope = (
  code: string,
  unit: CodeUnit,
  name: string,
): Scope | undefined => {
  const head = code.slice(unit.start, unit.body.start);
  const word = /(?<![\w@.])(?:fn|test|prop)\b/.exec(head)?.index ?? 0;
  const open = code.indexOf('(', unit.start + word);
  if (open < 0 || open >= unit.body.start) return undefined;
  const close = closingBracket(code, open) ?? unit.body.start;
  const declared = wordsIn(code, { start: open, end: close }, name).filter(
    (at) =>
      bracketAround(code, open, at) === open &&
      /^\s*:/.test(after(code, at, name)),
  );
  // `f: T -> T from { f }` names a parameter in its own type.
  const origins = Array.from(
    code.slice(open, close).matchAll(/\bfrom\s*\{[^{}]*\}/g),
    ({ 0: origin, index }) => ({
      start: open + index,
      end: open + index + origin.length,
    }),
  );
  return { declared, visible: [...origins, { start: close, end: unit.end }] };
};

/** Closures in `ensures { r => r > 0 }`, which stand before the body. */
const contractScopes = (
  code: string,
  { start, body }: CodeUnit,
  name: string,
): Scope[] => {
  const scopes: Scope[] = [];
  for (let at = start; at < body.start - 1; at += 1) {
    if (code[at] !== '{') continue;
    const end = closingBracket(code, at) ?? body.start;
    const arrow = code.slice(at, end).indexOf('=>');
    if (arrow >= 0) {
      const pattern = { start: at + 1, end: at + arrow };
      const declared = boundIn(code, pattern, name);
      scopes.push({ declared, visible: [{ start: pattern.end, end }] });
    }
    at = end;
  }
  return scopes;
};

const blockScopes = (code: string, block: Block, name: string): Scope[] => {
  const { header, heading, statements, start, end } = block;
  const scopes: Scope[] = [];
  if (header) {
    // The condition of an arm sees what its pattern binds.
    const guard = wordOutside(code, header, IF) ?? header.end;
    const pattern = { start: header.start, end: guard };
    const declared = boundIn(code, pattern, name);
    scopes.push({ declared, visible: [{ start: guard, end }] });
  }
  if (heading?.word === 'for') {
    const from = heading.offset + heading.word.length;
    const range = { start: from, end: start - 1 };
    const pattern = { start: from, end: wordOutside(code, range, IN) ?? from };
    const declared = boundIn(code, pattern, name);
    scopes.push({ declared, visible: [{ start, end }] });
  }
  if (heading?.word === 'loop') {
    const open = code.indexOf('(', heading.offset);
    const range = { start: heading.offset, end: start - 1 };
    const declared = wordsIn(code, range, name).filter(
      (at) =>
        bracketAround(code, heading.offset, at) === open &&
        /[(,]\s*$/.test(code.slice(open, nameStart(code, at))) &&
        /^\s*(?::|=(?!=))/.test(after(code, at, name)),
    );
    scopes.push({ declared, visible: [{ start, end }] });
  }
  for (const statement of statements) {
    if (!/^let\b/.test(code.slice(statement.start, statement.end))) continue;
    const pattern = {
      start: statement.start + 'let'.length,
      end: assignmentIn(code, statement.start, statement.end),
    };
    const declared = boundIn(code, pattern, name);
    scopes.push({ declared, visible: [{ start: statement.end, end }] });
  }
  return scopes;
};

/** Words that end a value before them without a comma. */
const AFTER_VALUE = /^(?:ensures|for|requires)\b/;

/**
 * Where a value ends that goes on at `start`. Its statement or condition starts
 * before `from`, so the braces of an `if` from there are not a part of it.
 */
const valueEnd = (
  code: string,
  { body }: CodeUnit,
  from: number,
  start: number,
): number => {
  for (let at = start; at < body.end; at += 1) {
    const character = code[at] ?? '';
    if (character === '{') {
      const heading = headingAt(code, at);
      if (at + 1 === body.start || (heading && heading.offset < from)) {
        return at;
      }
    }
    if ('([{'.includes(character)) {
      at = closingBracket(code, at) ?? body.end;
      continue;
    }
    // The comma in `|x: u64| -> Result<u64, str> { .. }` ends nothing.
    if (character === '<') at = otherAngle(code, at) ?? at;
    if (/[,;)\]}]/.test(character) || code.startsWith('=>', at)) return at;
    if (
      isLineEnd(code, at) &&
      !/[)\]}]/.test(code[codeAfter(code, at)] ?? '')
    ) {
      return at;
    }
    if (!/[a-z]/.test(character) || /[\w.#]/.test(code[at - 1] ?? '')) continue;
    // `|n| for i in 0..n { .. }` starts with that word instead.
    const isAfterValue = /[\w)\]}"?]/.test(
      code[codeBefore(code, at) - 1] ?? '',
    );
    if (isAfterValue && AFTER_VALUE.test(code.slice(at, at + 9))) return at;
  }
  return body.end;
};

/**
 * Whether the parameters of a closure start at a bar. Blood takes a closure
 * only as an argument or after `ensures`; other bars are a bitwise or.
 */
const opensClosure = (code: string, bar: number): boolean => {
  const last = codeBefore(code, bar);
  const next = code.slice(bar, bar + 200);
  if (/(?:[(,]|\bensures)$/.test(code.slice(Math.max(0, last - 8), last))) {
    return true;
  }
  // `retry() |count: u64| { .. }`, where only the type makes the difference.
  if (/^\|[ \t]*(?:(?:mut|move)[ \t]+)?(?:r#)?\w+[ \t]*:(?!:)/.test(next)) {
    return true;
  }
  // An argument on a line of its own needs no comma before it.
  const isOnOwnLine = code.slice(last, bar).includes('\n');
  return isOnOwnLine && /^\|\w[^|\n]*\|(?!\|)/.test(next);
};

/** The bar after the parameters of a closure. */
const closingBar = (code: string, open: number): number | undefined => {
  for (let at = open + 1; at < code.length; at += 1) {
    const character = code[at] ?? '';
    if ('([{'.includes(character)) at = closingBracket(code, at) ?? code.length;
    if (/[;=)\]}]/.test(character)) return undefined;
    if (character !== '|') continue;
    // The type of a parameter can have bars too: `|f: |u64| -> u64| f(1)`.
    if (code[codeBefore(code, at) - 1] !== ':') return at;
    at = code.indexOf('|', at + 1);
    if (at < 0) return undefined;
  }
  return undefined;
};

/** Where the conditions of a function start, which can have closures too. */
const contractStart = (code: string, { start, body }: CodeUnit): number => {
  const word = /(?<![\w.])(?:ensures|requires)\b/.exec(
    code.slice(start, body.start),
  );
  return word ? start + word.index : body.start;
};

/** `|a: str, b: str| -> bool { a < b }` and `|x| x + 1` */
const pipeScopes = (code: string, unit: CodeUnit, name: string): Scope[] => {
  const scopes: Scope[] = [];
  for (let at = contractStart(code, unit); at < unit.body.end; at += 1) {
    if (code[at] !== '|') continue;
    if (/[|=]/.test(code[at + 1] ?? '')) {
      at += 1;
      continue;
    }
    const close = opensClosure(code, at) ? closingBar(code, at) : undefined;
    if (close === undefined) continue;
    const value = {
      start: close + 1,
      end: valueEnd(code, unit, at, close + 1),
    };
    // The type `(|u64| -> u64)` has nothing after its result.
    const first = codeAfter(code, value.start);
    const isType =
      code.startsWith('->', first) &&
      codeAfter(code, typeEnd(code, first + 2)) >= value.end;
    if (!isType) {
      const parameters = { start: at + 1, end: close };
      const declared = boundIn(code, parameters, name);
      scopes.push({ declared, visible: [value] });
    }
    at = close;
  }
  return scopes;
};

type List = {
  readonly item: Range;
  readonly pattern: Range;
  readonly condition: Range;
};

/** The parts of `[x + 1 for x in xs if x > 2]`. */
const listAt = (code: string, open: number): List | undefined => {
  const inside = { start: open + 1, end: closingBracket(code, open) ?? open };
  const start = wordOutside(code, inside, FOR);
  if (start === undefined) return undefined;
  const rest = { start, end: inside.end };
  const end = wordOutside(code, rest, IN) ?? start;
  return {
    item: { start: inside.start, end: start },
    pattern: { start: start + 'for'.length, end },
    condition: {
      start: wordOutside(code, rest, IF) ?? inside.end,
      end: inside.end,
    },
  };
};

/** The values of a list do not see the variable, only its item does. */
const listScopes = (
  code: string,
  { body }: CodeUnit,
  name: string,
): Scope[] => {
  const scopes: Scope[] = [];
  for (let open = body.start; open < body.end; open += 1) {
    const list = code[open] === '[' ? listAt(code, open) : undefined;
    if (!list) continue;
    scopes.push({
      declared: boundIn(code, list.pattern, name),
      visible: [list.item, list.condition],
    });
  }
  return scopes;
};

/** The first of some operators outside the brackets of a range. */
const operatorIn = (
  code: string,
  { start, end }: Range,
  operator: RegExp,
): number | undefined => {
  for (let at = start; at < end; at += 1) {
    if ('([{'.includes(code[at] ?? '')) at = closingBracket(code, at) ?? end;
    else if (operator.test(code.slice(at, at + 2))) return at;
  }
  return undefined;
};

type Before = {
  /** The bracket around the operand, if nothing else ends the way to it. */
  readonly open: number | undefined;
  readonly hasAnd: boolean;
  readonly hasOr: boolean;
};

/** What stands before an operand in its condition. */
const readBefore = (code: string, start: number, operand: number): Before => {
  let hasAnd = false;
  let hasOr = false;
  for (let at = operand - 1; at >= start; at -= 1) {
    const character = code[at] ?? '';
    if (')]}'.includes(character)) {
      const open = openingBracket(code, at) ?? start;
      // `if a { b } else { c } && d` starts with a whole `if`.
      const heading = character === '}' ? headingAt(code, open) : undefined;
      at = heading?.offset ?? open;
      continue;
    }
    if ('([{'.includes(character)) return { open: at, hasAnd, hasOr };
    if (character === '>') at = otherAngle(code, at) ?? at;
    const pair = code.slice(at - 1, at + 1);
    if (/[,;]/.test(character) || pair === '=>' || isLineEnd(code, at)) break;
    if (
      /(?<![\w.])(?:if|match|while)$/.test(
        code.slice(Math.max(0, at - 6), at + 1),
      )
    ) {
      break;
    }
    hasAnd ||= pair === '&&';
    hasOr ||= pair === '||';
  }
  return { open: undefined, hasAnd, hasOr };
};

/** What can stand before a condition, but not `==` or the name of a call. */
const BEFORE_CONDITION =
  /(?:[([{,;:|&]|=>|(?<![=!<>])=|(?<![\w.])(?:assert|break|ensures|if|in|match|requires|return|while))$/;

const startsCondition = (code: string, offset: number): boolean => {
  const last = codeBefore(code, offset);
  const isOnOwnLine = code.slice(last, offset).includes('\n');
  return (
    BEFORE_CONDITION.test(code.slice(Math.max(0, last - 12), last)) ||
    (isOnOwnLine && startsStatement(code, offset))
  );
};

/**
 * Where the pattern after an `is` is known to fit: up to the next `||`, and
 * out of brackets too, as in `(x is .Some(v)) && v > 1`. After `!(..) ||` it
 * fits as well, because the other side is only read when it does.
 */
const matchedRanges = (code: string, unit: CodeUnit, test: Range): Range[] => {
  let { start: first, end: last } = test;
  let isNegated = false;
  // Whether the operand is this one test, without `&&` beside it.
  let isAlone = true;
  let from: number | undefined = last;
  let until = last;
  const seen = (): Range[] =>
    from === undefined ? [] : [{ start: from, end: until }];

  for (;;) {
    const end = valueEnd(code, unit, test.start, last);
    const next = Math.min(codeAfter(code, last), end);
    const operator = next < end ? code.slice(next, next + 2) : undefined;
    const before = readBefore(code, unit.start, first);
    if (isNegated) {
      if (operator !== undefined && operator !== '||') return seen();
      if (code.startsWith('&&', codeBefore(code, first) - 2)) return seen();
      if (operator !== undefined) {
        from ??= next;
        until = end;
      }
    } else {
      if (operator !== undefined && !/^(?:&&|\|\|)$/.test(operator)) {
        return seen();
      }
      const or = operatorIn(code, { start: last, end }, /^\|\|/);
      until = or ?? end;
      if (or !== undefined || before.hasOr) return seen();
      isAlone &&= operator === undefined && !before.hasAnd;
    }

    const { open } = before;
    const isGroup =
      open !== undefined &&
      code[open] === '(' &&
      closingBracket(code, open) === end;
    if (!isGroup) {
      if (isNegated) return seen();
      const heading = code[end] === '{' ? headingAt(code, end) : undefined;
      if (/^(?:if|while)$/.test(heading?.word ?? '')) {
        until = closingBracket(code, end) ?? end;
      }
      const around = bracketAround(code, unit.start, first);
      const list =
        code[end] === ']' && around !== undefined
          ? listAt(code, around)
          : undefined;
      const isFilter = list !== undefined && contains(list.condition, first);
      return isFilter ? [...seen(), list.item] : seen();
    }
    const bang = codeBefore(code, open) - 1;
    const isNot = code[bang] === '!';
    if (!startsCondition(code, isNot ? bang : open)) return seen();
    if (isNot) {
      if (isNegated || !isAlone) return seen();
      isNegated = true;
      from = undefined;
    }
    first = isNot ? bang : open;
    last = end + 1;
  }
};

/** `if x is .Some(v) && v > 1 { v }` */
const conditionScopes = (
  code: string,
  unit: CodeUnit,
  name: string,
): Scope[] => {
  const start = contractStart(code, unit);
  return Array.from(
    code.slice(start, unit.body.end).matchAll(/(?<![\w.#])is\b/g),
    ({ index }) => {
      const word = start + index;
      const from = word + 'is'.length;
      const value = { start: from, end: valueEnd(code, unit, word, from) };
      const end =
        operatorIn(code, value, /^(?:&&|\|\||\?\?|[=!]=)/) ?? value.end;
      const declared = boundIn(code, { start: from, end }, name);
      const isBound = declared.length > 0;
      const test = { start: word, end };
      return {
        declared,
        visible: isBound ? matchedRanges(code, unit, test) : [],
      };
    },
  );
};

/** Types that start with a small letter, as a variable does. */
const SMALL_TYPE = /^(?:bool|char|str|[fiu]\d+)$/;

/** Whether `str` is the type in `text: str`, `-> str` or `Vec<str>`. */
const isSmallType = (code: string, start: number, name: string): boolean => {
  if (!SMALL_TYPE.test(name)) return false;
  const before = code.slice(Math.max(0, start - 1000), start);
  if (/->\s*$|\w<(?:[\w.<>\s]*,\s*)?$/.test(before)) return true;
  if (/\blet\s+(?:r#)?\w+\s*:\s*$/.test(before)) return true;
  if (/\|(?:[^|{}=]*,)?\s*(?:\w+\s+)?(?:r#)?\w+\s*:\s*$/.test(before)) {
    return true;
  }
  // In braces, `Line { text: str }` has the variable behind the colon.
  const open = bracketAround(before, 0, before.length);
  return (
    open !== undefined && before[open] === '(' && /\w\s*:\s*$/.test(before)
  );
};

/** Whether a word can stand for a variable at all. */
const isValue = (code: string, start: number, name: string): boolean => {
  if (isAfterDot(code, start) || isSmallType(code, start, name)) return false;
  const next = after(code, start, name);
  // A label or the start of a type, as in `shop.Line { count: 1 }`.
  return !/^\s*:(?!:)|^\.[A-Z]/.test(next);
};

/** The variable that the word at `offset` stands for. */
export const findVariable = (
  { code, units }: Source,
  offset: number,
  name: string,
): LocalVariable | undefined => {
  // What starts with a capital can be a variant, which no error tells apart.
  if (!/^[a-z_]/.test(name) || name === '_') return undefined;
  if (isKeyword(code, offset, name)) return undefined;
  const unit = units.find((candidate) => contains(candidate, offset));
  if (!unit) return undefined;
  const blocks = findBlocks(code, unit);
  const parameters = parameterScope(code, unit, name);
  const scopes = [
    ...(parameters ? [parameters] : []),
    ...contractScopes(code, unit, name),
    ...blocks.flatMap((block) => blockScopes(code, block, name)),
    ...pipeScopes(code, unit, name),
    ...listScopes(code, unit, name),
    ...conditionScopes(code, unit, name),
  ].filter(({ declared }) => declared.length > 0);
  const all = new Set(scopes.flatMap(({ declared }) => declared));

  const scopeAt = (start: number): Scope | undefined => {
    let best: Scope | undefined;
    let from = -1;
    for (const scope of scopes) {
      if (scope.declared.includes(start)) return scope;
      const range = scope.visible.find((item) => contains(item, start));
      // Of two with the same start, such as `[v for v in xs if v is .Some(v)]`,
      // the inner one comes later.
      if (all.has(start) || !range || range.start < from) continue;
      best = scope;
      from = range.start;
    }
    return isValue(code, start, name) ? best : undefined;
  };
  const words = wordsIn(code, unit, name);
  const scope = words.includes(offset) ? scopeAt(offset) : undefined;
  if (!scope) return undefined;
  return {
    name,
    declared: scope.declared,
    places: words.filter((start) => scopeAt(start) === scope),
    isParameter: scope === parameters,
  };
};

/**
 * Whether the word at `start` names a field and a variable at once, as in
 * `Line { count }`. In `if done { count }` it stands in a body.
 */
export const isShortField = (
  source: Source,
  start: number,
  table: SymbolTable,
): boolean => {
  const { code, units } = source;
  const unit = units.find((candidate) => contains(candidate, start));
  if (!unit || !isLabel(source, start, table)) return false;
  if (/^\w+\s*:(?!:)/.test(code.slice(start, start + 200))) return false;
  const open = bracketAround(code, unit.body.start, start);
  return (
    open !== undefined &&
    !findBlocks(code, unit).some((block) => block.start === open + 1)
  );
};
