/**
 * Finds the places of a variable in its function, by the text alone. The
 * result is a proposal: only the compiler knows whether it is right.
 */

import { nameStart } from './nameText';
import {
  bracketAround,
  closingBracket,
  findBlocks,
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

const wordsIn = (code: string, { start, end }: Range, name: string): number[] =>
  findWords(code.slice(start, end), name).map((at) => start + at);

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

const FOR = /(?<![\w.])for\b/g;
const IN = /(?<![\w.])in\b/g;
const IF = /(?<![\w.])if\b/g;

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

const PIPES = /\|([^|{}\n]*)\|\s*(?:->[^{}\n]*)?\{/g;

/** `|a: str, b: str| -> bool { a < b }` */
const pipeScopes = (code: string, { body }: CodeUnit, name: string): Scope[] =>
  Array.from(
    code.slice(body.start, body.end).matchAll(PIPES),
    ({ 0: head, 1: parameters = '', index }) => {
      const start = body.start + index + 1;
      const brace = body.start + index + head.length - 1;
      const pattern = { start, end: start + parameters.length };
      const end = closingBracket(code, brace) ?? body.end;
      return {
        declared: boundIn(code, pattern, name),
        visible: [{ start: brace, end }],
      };
    },
  );

/** `[x + 1 for x in xs if x > 2]`: the list `xs` does not see the variable. */
const listScopes = (
  code: string,
  { body }: CodeUnit,
  name: string,
): Scope[] => {
  const scopes: Scope[] = [];
  for (let open = body.start; open < body.end; open += 1) {
    if (code[open] !== '[') continue;
    const inside = { start: open + 1, end: closingBracket(code, open) ?? open };
    const start = wordOutside(code, inside, FOR);
    if (start === undefined) continue;
    const rest = { start, end: inside.end };
    const end = wordOutside(code, rest, IN) ?? start;
    const condition = wordOutside(code, rest, IF) ?? inside.end;
    scopes.push({
      declared: boundIn(code, { start: start + 'for'.length, end }, name),
      visible: [
        { start: inside.start, end: start },
        { start: condition, end: inside.end },
      ],
    });
  }
  return scopes;
};

/** Where the pattern after `is` ends: at the next part of the condition. */
const patternEnd = (
  code: string,
  start: number,
  end: number,
  bodies: ReadonlySet<number>,
): number => {
  for (let at = start; at < end; at += 1) {
    const character = code[at] ?? '';
    if ('([{'.includes(character)) {
      if (bodies.has(at + 1)) return at;
      at = closingBracket(code, at) ?? end;
      continue;
    }
    if (/^(?:&&|\|\||\?\?|[=!]=|=>|[)\]},;\n])/.test(code.slice(at, at + 2))) {
      return at;
    }
  }
  return end;
};

/** After `||` nothing is known about the pattern before it. */
const alternativeStart = (
  code: string,
  { start, end }: Range,
): number | undefined => {
  for (let at = start; at < end; at += 1) {
    if ('([{'.includes(code[at] ?? '')) at = closingBracket(code, at) ?? end;
    else if (code.startsWith('||', at)) return at;
  }
  return undefined;
};

/** The bracket around a condition, but not `(` in `(x is .Some(v)) && v > 1`. */
const conditionBracket = (
  code: string,
  body: Range,
  offset: number,
): number => {
  const open = bracketAround(code, body.start, offset);
  if (open === undefined) return body.start - 1;
  const isGroup =
    code[open] === '(' && /(?:^|[\s(])$/.test(code.slice(0, open));
  return isGroup ? conditionBracket(code, body, open) : open;
};

/** `if x is .Some(v) && v > 1 { v }` */
const conditionScopes = (
  code: string,
  { body }: CodeUnit,
  blocks: readonly Block[],
  name: string,
): Scope[] => {
  const bodies = new Set(blocks.map(({ start }) => start));
  const starts = Array.from(
    code.slice(body.start, body.end).matchAll(/(?<![\w.])is\b/g),
    ({ index }) => body.start + index + 'is'.length,
  );
  return starts.map((start) => {
    const open = conditionBracket(code, body, start);
    const close = closingBracket(code, open) ?? body.end;
    const conditional = blocks.find(
      ({ heading, start: bodyStart }) =>
        heading !== undefined &&
        /^(?:if|while)$/.test(heading.word) &&
        heading.offset > open &&
        heading.offset < start &&
        start < bodyStart &&
        bodyStart < close,
    );
    const arm = blocks.find(
      ({ header }) => header !== undefined && contains(header, start),
    );
    const statement = blocks
      .flatMap(({ statements }) => statements)
      .findLast((range) => contains(range, start));
    const last = conditional?.end ?? arm?.end ?? statement?.end ?? close;
    const pattern = {
      start,
      end: patternEnd(code, start, Math.min(close, last), bodies),
    };
    const condition = {
      start: pattern.end,
      end: conditional ? conditional.start - 1 : last,
    };
    const alternative = alternativeStart(code, condition) ?? last;
    const end = Math.min(close, last, alternative);
    const declared = boundIn(code, pattern, name);
    return { declared, visible: [{ start: pattern.end, end }] };
  });
};

/** Whether a word can stand for a variable at all. */
const isValue = (code: string, start: number, name: string): boolean => {
  if (isAfterDot(code, start)) return false;
  const next = after(code, start, name);
  // A label or the start of a type, as in `shop.Line { count: 1 }`.
  return !/^\s*:(?!:)|^\.[A-Z]/.test(next);
};

/** Without `r#` these cannot name a variable. Words such as `from` can. */
const KEYWORDS = new Set(
  'break const continue else ensures false fn for if let loop match move mut namespace provide region requires return self struct test true try while'.split(
    ' ',
  ),
);

/** The variable that the word at `offset` stands for. */
export const findVariable = (
  { code, units }: Source,
  offset: number,
  name: string,
): LocalVariable | undefined => {
  // What starts with a capital can be a variant, which no error tells apart.
  if (!/^[a-z_]/.test(name) || name === '_') return undefined;
  if (KEYWORDS.has(name) && nameStart(code, offset) === offset) {
    return undefined;
  }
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
    ...conditionScopes(code, unit, blocks, name),
  ].filter(({ declared }) => declared.length > 0);
  const all = new Set(scopes.flatMap(({ declared }) => declared));

  const scopeAt = (start: number): Scope | undefined => {
    let best: Scope | undefined;
    let from = -1;
    for (const scope of scopes) {
      if (scope.declared.includes(start)) return scope;
      const range = scope.visible.find((item) => contains(item, start));
      if (all.has(start) || !range || range.start <= from) continue;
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
