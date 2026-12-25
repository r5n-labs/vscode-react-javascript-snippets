/**
 * Finds places in Blood source where a question to the compiler can be put.
 * This is no parser: it knows brackets, line ends and a few keywords. A wrong
 * guess gives code that the compiler refuses, and then there is no answer.
 *
 * All offsets belong to text from `maskLiterals`.
 */

import { findNamespaces, unescapeName } from './scan';

export type Range = { readonly start: number; readonly end: number };

/** A function, test or operation. `body` starts after `{` and ends at `}`. */
export type CodeUnit = Range & {
  readonly body: Range;
  /** What `blood check` calls it; undefined where only the file is certain. */
  readonly symbol: string | undefined;
};

/** The word that decides what a block is, such as the `if` before its body. */
export type Heading = { readonly word: string; readonly offset: number };

export type Block = Range & {
  readonly heading: Heading | undefined;
  /** Parameters of a closure or the pattern of a match arm. */
  readonly header: Range | undefined;
  /** An arm such as `.Some(x) => x + 1`, which has no braces of its own. */
  readonly isBare: boolean;
  readonly statements: readonly Range[];
};

const OPENERS = '([{';
const CLOSERS = ')]}';

/** The offset of the bracket that closes the one at `open`. */
export const closingBracket = (
  code: string,
  open: number,
): number | undefined => {
  const expected: string[] = [];
  for (let offset = open; offset < code.length; offset += 1) {
    const character = code[offset] ?? '';
    const kind = OPENERS.indexOf(character);
    if (kind >= 0) expected.push(CLOSERS[kind] ?? '');
    if (!CLOSERS.includes(character)) continue;
    if (expected.pop() !== character) return undefined;
    if (expected.length === 0) return offset;
  }
  return undefined;
};

/** The offset of the bracket that opens the one at `close`. */
export const openingBracket = (
  code: string,
  close: number,
): number | undefined => {
  const expected: string[] = [];
  for (let offset = close; offset >= 0; offset -= 1) {
    const character = code[offset] ?? '';
    const kind = CLOSERS.indexOf(character);
    if (kind >= 0) expected.push(OPENERS[kind] ?? '');
    if (!OPENERS.includes(character)) continue;
    if (expected.pop() !== character) return undefined;
    if (expected.length === 0) return offset;
  }
  return undefined;
};

const UNIT =
  /^[ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|suspend|default)[ \t]+)*(fn[ \t]+(?:r#)?([A-Za-z_][\w.]*)|test\b|prop\b)/gm;
const TYPE = /\b(?:struct|enum|trait|service|type)[ \t]+(\w+)(?![\w.])/g;
const TEST_NAME = /[ \t]+"((?:\\.|[^"\\\n])*)"/y;
/**
 * Lists in a signature that have braces too. In `requires n <= from {` the last
 * word is a parameter. `ensures |r| { r > 0 }` is a closure.
 */
const CLAUSE =
  /(?:\b(?:needs|fails|requires|ensures|where|provide)|[\w)\]>]\s+from|\bensures\s*\|[^|{}]*\|(?:\s*->\s*[\w.]+)?)\s*$/;
const NEXT_DECLARATION =
  /\n[ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|suspend|default)[ \t]+)*(?:(?:fn|struct|enum|trait|service|type|const|impl|layer|namespace)[ \t]+[A-Za-z_]|(?:test|prop)[ \t]+")/y;

/**
 * What `blood check` calls the functions and tests of a file: each by its name
 * and the end of `fn name` or `test`. Undefined where only the file is certain.
 * A test needs the plain `text`, because its name is a string.
 */
export const symbolsIn = (
  code: string,
  text: string,
): ((name: string | undefined, end: number) => string | undefined) => {
  const namespaces = findNamespaces(code);
  const types = new Set(Array.from(code.matchAll(TYPE), ([, name]) => name));
  return (name, end) => {
    const namespace = namespaces.findLast(({ index }) => index < end)?.name;
    if (namespace === undefined) return undefined;
    if (name === undefined) {
      TEST_NAME.lastIndex = end;
      const test = TEST_NAME.exec(text)?.[1];
      return test?.trim() ? `${namespace}.${unescapeName(test)}` : undefined;
    }
    const [owner = '', ...members] = name.split('.');
    // `fn str.shout` belongs to the other type, not to this namespace.
    const isElsewhere =
      members.length > 0 && /^[a-z_]/.test(owner) && !types.has(owner);
    return isElsewhere ? name : `${namespace}.${name}`;
  };
};

export const bodyAfter = (code: string, start: number): Range | undefined => {
  for (let offset = start; offset < code.length; offset += 1) {
    const character = code[offset] ?? '';
    if (character === ';' || character === '}') return undefined;
    // `fn swap(..) = @intrinsic("swap")` has a value instead of a body.
    if (/^[^=<>!]=[^=>]/.test(code.slice(offset - 1, offset + 2))) {
      return undefined;
    }
    if (character === '\n') {
      NEXT_DECLARATION.lastIndex = offset;
      if (NEXT_DECLARATION.test(code)) return undefined;
    }
    if (!OPENERS.includes(character)) continue;
    const close = closingBracket(code, offset);
    if (close === undefined) return undefined;
    if (character === '{' && !CLAUSE.test(code.slice(start, offset))) {
      return { start: offset + 1, end: close };
    }
    offset = close;
  }
  return undefined;
};

/**
 * Every piece of code with a body of its own, in the order of the file. Tests
 * get their symbol only with the plain `text`.
 */
export const findUnits = (code: string, text = code): CodeUnit[] => {
  const symbol = symbolsIn(code, text);
  const units: CodeUnit[] = [];
  for (const match of code.matchAll(UNIT)) {
    const start = match.index + match[0].search(/\S/);
    const previous = units.at(-1);
    if (previous && start < previous.end) continue;
    const end = match.index + match[0].length;
    const body = bodyAfter(code, end);
    if (!body) continue;
    // Members of an `impl` or a `layer` are indented and have other names.
    const isTopLevel = !/^[ \t]/.test(match[0]);
    units.push({
      start,
      end: body.end + 1,
      body,
      symbol: isTopLevel ? symbol(match[2], end) : undefined,
    });
  }
  return units;
};

const CONTINUES_LINE =
  /^(?:\.(?![A-Z{.])|[,:?]|(?:[-+*/%&|^=<>!]|\?\?|&&|\|\|)=?\s|else\b|is\b|=>|->)/;
/** A `>` directly after a word closes a type: `lines: Vec<Line>`. */
const EXPECTS_MORE =
  /(?:[-+*/%&^|=<,:([{]|\s>{1,2}|[-=]>|\?\?|\b(?:else|if|in|is|return|let))$/;

/** Where the code before `offset` ends, without the space in between. */
export const codeBefore = (code: string, offset: number): number => {
  let end = offset;
  while (end > 0 && /\s/.test(code[end - 1] ?? '')) end -= 1;
  return end;
};

export const codeAfter = (code: string, offset: number): number => {
  let start = offset;
  while (/\s/.test(code[start] ?? '')) start += 1;
  return start;
};

/** Whether the code that ends at `end` is unfinished, as in `let sum = a +`. */
const expectsMore = (code: string, end: number): boolean =>
  EXPECTS_MORE.test(code.slice(Math.max(0, end - 12), end));

const isStatementEnd = (code: string, newline: number): boolean => {
  if (expectsMore(code, codeBefore(code, newline))) return false;
  const next = codeAfter(code, newline);
  if (code[next] === '{') return headingOf(code, next) === undefined;
  return !CONTINUES_LINE.test(code.slice(next, next + 12));
};

/** Whether a line end between two offsets ends the statement before it. */
export const isFinished = (code: string, { start, end }: Range): boolean => {
  const newline = code.indexOf('\n', start);
  return newline >= 0 && newline < end && isStatementEnd(code, newline);
};

/** Whether the code before an offset is finished, so that a statement starts. */
export const startsStatement = (code: string, offset: number): boolean =>
  !expectsMore(code, codeBefore(code, offset));

const TYPE_LIST = /[\w\s.,;<>()[\]?:&-]/;

/**
 * The other end of the types in `Map<str, u64>`, from one of the two angles.
 * A comparison has none: its angles have space around them, or a word directly
 * after them, as in `a<b, c>d`.
 */
export const otherAngle = (code: string, angle: number): number | undefined => {
  const step = code[angle] === '<' ? 1 : -1;
  let depth = 0;
  for (let at = angle; TYPE_LIST.test(code[at] ?? ''); at += step) {
    const character = code[at];
    const before = code[at - 1] ?? '';
    if (character !== '<' && (character !== '>' || before === '-')) continue;
    // Only a list of types can end with a comma: `<\n  A,\n  B,\n>`.
    const isAfterComma =
      character === '>' && code[codeBefore(code, at) - 1] === ',';
    if (/\s/.test(before) && !isAfterComma) return undefined;
    depth += character === '<' ? step : -step;
    if (depth !== 0) continue;
    const close = Math.max(at, angle);
    return /\w/.test(code[close + 1] ?? '') ? undefined : at;
  }
  return undefined;
};

/** Where the type after a `->` ends, such as `view str` or `Map<str, u64>`. */
export const typeEnd = (code: string, start: number): number => {
  const first = codeAfter(code, start);
  const name = /^(?:(?:view|dyn)\s+)*[\w.#]*/.exec(
    code.slice(first, first + 200),
  );
  const end = first + (name?.[0].length ?? 0);
  const close = /[([]/.test(code[end] ?? '')
    ? closingBracket(code, end)
    : code[end] === '<'
      ? otherAngle(code, end)
      : undefined;
  return close === undefined ? end : close + 1;
};

/** Whether the next line has the condition of an arm that starts at `start`. */
const isBeforeGuard = (
  code: string,
  start: number,
  newline: number,
): boolean => {
  const next = codeAfter(code, newline);
  return (
    /^if\b/.test(code.slice(next, next + 3)) &&
    !code.slice(start, newline).includes('=>')
  );
};

/** Splits at `;`, at line ends and, for match arms, at commas. */
export const splitStatements = (
  code: string,
  { start, end }: Range,
  separators: string,
): Range[] => {
  const statements: Range[] = [];
  let first = start;
  const push = (last: number): void => {
    const text = code.slice(first, last);
    if (text.trim() !== '') {
      statements.push({
        start: first + text.search(/\S/),
        end: first + text.trimEnd().length,
      });
    }
    first = last + 1;
  };
  for (let offset = start; offset < end; offset += 1) {
    const character = code[offset] ?? '';
    if (OPENERS.includes(character)) {
      offset = closingBracket(code, offset) ?? end;
      continue;
    }
    if (character === '<') offset = otherAngle(code, offset) ?? offset;
    if (separators.includes(character)) push(offset);
    if (character !== '\n' || code.slice(first, offset).trim() === '') continue;
    // Nothing else between commas can go on with an `if`.
    if (separators === ',' && isBeforeGuard(code, first, offset)) continue;
    if (isStatementEnd(code, offset)) push(offset);
  }
  push(end);
  return statements;
};

/** Words with a body of their own directly after them. */
const TAKES_BODY = /\b(?:else|try|catch|loop)$/;

/** `is .Item` and `is .Item { count: 1 } | .Line`, up to the next brace. */
const BEFORE_FIELDS =
  /(?<![\w.#])is\s(?:[\w.#\s]|\|(?!\|)|[({][^(){}]*[)}])*(?<!\w)[A-Z]\w*\s*$/;

/** Whether the braces at `open` can be the fields of a pattern. */
const canBePattern = (code: string, open: number): boolean =>
  BEFORE_FIELDS.test(code.slice(Math.max(0, open - 200), open));

/**
 * Whether braces after a name belong to a pattern or a value in a heading, as
 * in `if line is .Item { count } && count > 1 {`, and are not its body.
 */
const isInHeading = (code: string, open: number, close: number): boolean => {
  const last = codeBefore(code, open);
  const before = code.slice(Math.max(0, last - 12), last);
  if (!/[\w>]$/.test(before) || TAKES_BODY.test(before)) return false;
  const next = code.slice(close + 1, close + 200);
  if (/^(?:[ \t]*\{|\s*(?:&&|\|\|?|[=!]=|is\b|in\b))/.test(next)) return true;
  // The compiler takes them for a pattern even if the body is on the next line.
  return /^\s*\{/.test(next) && canBePattern(code, open);
};

/** Whether the braces have arms, or the parameters of a closure. */
const hasArrow = (code: string, open: number, close: number): boolean => {
  for (let at = open + 1; at < close; at += 1) {
    if (code.startsWith('=>', at)) return true;
    if (!OPENERS.includes(code[at] ?? '')) continue;
    at = closingBracket(code, at) ?? close;
  }
  return false;
};

/** Whether a `for` or an `if` belongs to a list: `[x for x in xs if x > 2]`. */
const isInList = (code: string, { word, offset }: Heading): boolean => {
  if (!startsStatement(code, offset)) return false;
  const around = bracketAround(code, 0, offset);
  if (around === undefined || code[around] !== '[') return false;
  const start = around + 1;
  return Array.from(
    code.slice(start, offset + word.length).matchAll(/(?<![\w.#])for\b/g),
    ({ index }) => start + index,
  ).some((at) => bracketAround(code, start, at) === undefined);
};

/**
 * The heading of the braces at `open`. It goes back over the whole statement,
 * because a condition or a list of arguments can have several lines.
 */
const headingOf = (code: string, open: number): Heading | undefined => {
  const last = codeBefore(code, open);
  const before = code.slice(Math.max(0, last - 12), last);
  // After an operator they are a value: `if a && { b } {` and `|x| { x }`.
  if (expectsMore(code, last) && !TAKES_BODY.test(before)) return undefined;
  let offset = last;
  let hasIn = false;
  // Words whose bodies are complete: `if a { 1 } else { 2 } + b { .. }`.
  const complete: string[] = [];
  while (offset > 0) {
    const character = code[offset - 1] ?? '';
    if (CLOSERS.includes(character)) {
      const start = openingBracket(code, offset - 1);
      if (start === undefined) return undefined;
      if (character === '}' && offset === last) {
        const provide = /\bprovide\s*$/.exec(
          code.slice(Math.max(0, start - 20), start),
        );
        if (provide) {
          return { word: 'provide', offset: start - provide[0].length };
        }
        // On a line of their own after a body they are a new block.
        const isOwnLine = code.slice(last, open).includes('\n');
        if (isOwnLine && !canBePattern(code, start)) return undefined;
      }
      const hasArms = character === '}' && hasArrow(code, start, offset - 1);
      // The arms in `match try { a } catch { _ => b } {` are not its own.
      const isCatch = /\bcatch\s*$/.test(
        code.slice(Math.max(0, start - 20), start),
      );
      if (hasArms && !isCatch) complete.push('match');
      offset = start;
      continue;
    }
    if (/[([{;,]/.test(character)) return undefined;
    if (character === '>' && code[offset - 2] === '=') return undefined;
    // The body of a closure: `|x: u64| -> u64 { x }`.
    const isResult = character === '>' && code[offset - 2] === '-';
    if (isResult && codeAfter(code, typeEnd(code, offset)) === open) {
      return undefined;
    }
    if (character === '>') offset = otherAngle(code, offset - 1) ?? offset;
    if (character === '\n' && isStatementEnd(code, offset - 1)) {
      return undefined;
    }
    const end = offset;
    offset -= 1;
    if (!/\w/.test(character)) continue;
    while (/\w/.test(code[offset - 1] ?? '')) offset -= 1;
    if (/[.#]/.test(code[offset - 1] ?? '')) continue;
    const word = code.slice(offset, end);
    if (word === 'in') hasIn = true;
    if (word === 'else' && end !== last) complete.push('if');
    const isHeading =
      end === last
        ? TAKES_BODY.test(word)
        : /^(?:if|while|match|loop)$/.test(word) || (word === 'for' && hasIn);
    if (!isHeading) continue;
    if (complete.at(-1) === word) {
      complete.pop();
      continue;
    }
    const heading = { word, offset };
    return isInList(code, heading) ? undefined : heading;
  }
  return undefined;
};

/** Where a value can start, `{` opens a block; after a name it lists fields. */
const STARTS_VALUE =
  /(?:^|[^\w\s.>"[]|=>|\s>{1,2}|\b(?:scope|fork|defer|errdefer|return|break|if|in|match|while))$/;

/** `|item: u64| -> u64`, a closure that writes the type of its value. */
const TYPED_CLOSURE = /\|\s*->\s*[\w\s.,;<>()[\]?&]+$/;

type BlockKind = {
  readonly kind: 'statements' | 'closure' | 'arms' | 'other';
  readonly heading?: Heading;
};

/** What the braces at `open` contain, judged by what stands before them. */
const blockKind = (code: string, open: number, close: number): BlockKind => {
  const heading = headingOf(code, open);
  if (heading) {
    const hasArms = heading.word === 'match' || heading.word === 'catch';
    // `match o { .Some(n) => n > 1, _ => false } && b` goes on after its arms.
    const isBody = hasArms && hasArrow(code, open, close);
    if (!isBody && isInHeading(code, open, close)) return { kind: 'other' };
    return { kind: hasArms ? 'arms' : 'statements', heading };
  }
  if (/^\s*[^{}\n]*?=>/.test(code.slice(open + 1, close))) {
    return { kind: 'closure' };
  }
  const last = codeBefore(code, open);
  const line = lineBefore(code, last);
  const isOwnLine = code.slice(last, open).includes('\n');
  const isBlock =
    STARTS_VALUE.test(code.slice(Math.max(0, last - 12), last)) ||
    (TYPED_CLOSURE.test(line) && !CLAUSE.test(line)) ||
    (isOwnLine && !expectsMore(code, last));
  return { kind: isBlock ? 'statements' : 'other' };
};

/** What the braces at `open` are the body or the arms of. */
export const headingAt = (code: string, open: number): Heading | undefined => {
  const close = closingBracket(code, open);
  return close === undefined ? undefined : blockKind(code, open, close).heading;
};

/** The blocks with statements inside a unit. An inner one follows its outer. */
export const findBlocks = (code: string, { body }: CodeUnit): Block[] => {
  const blocks: Block[] = [];
  const add = (
    range: Range,
    { header, heading, isBare = false }: Partial<Block> = {},
  ): void => {
    blocks.push({
      ...range,
      header,
      heading,
      isBare,
      statements: isBare ? [range] : splitStatements(code, range, ';'),
    });
  };
  const addArms = (range: Range): void => {
    for (const arm of splitStatements(code, range, ',')) {
      const arrow = code.indexOf('=>', arm.start);
      if (arrow < 0 || arrow >= arm.end) continue;
      const start = arrow + 2 + code.slice(arrow + 2, arm.end).search(/\S/);
      const header = { start: arm.start, end: arrow };
      // `.Some(n) => { n + 1 } * 2` is a value that starts with a block.
      const isBlock =
        code[start] === '{' && closingBracket(code, start) === arm.end - 1;
      if (isBlock) add({ start: start + 1, end: arm.end - 1 }, { header });
      else add({ start, end: arm.end }, { header, isBare: true });
    }
  };
  add(body);
  for (let offset = body.start; offset < body.end; offset += 1) {
    if (code[offset] !== '{') continue;
    const end = closingBracket(code, offset);
    if (end === undefined) break;
    const start = offset + 1;
    if (blocks.some((block) => block.start === start)) continue;
    const { kind, heading } = blockKind(code, offset, end);
    if (kind === 'arms') addArms({ start, end });
    if (kind === 'statements') add({ start, end }, { heading });
    if (kind === 'closure') {
      const arrow = code.indexOf('=>', offset);
      add({ start: arrow + 2, end }, { header: { start, end: arrow } });
    }
  }
  return blocks.toSorted((a, b) => a.start - b.start || b.end - a.end);
};

export type OpenBracket = {
  readonly bracket: string;
  readonly offset: number;
  /** Whether statements stand inside. */
  readonly isBlock: boolean;
  /** Whether the arms of a `match` or a `catch` stand inside. */
  readonly hasArms: boolean;
  readonly heading: Heading | undefined;
  /** Where the code inside starts, after the parameters of a closure. */
  readonly start: number;
};

/**
 * The brackets that are still open at `end`, the innermost first. `start` is
 * the start of a function or of the `impl` or `layer` around it.
 */
export const openBrackets = (
  code: string,
  start: number,
  end: number,
): OpenBracket[] => {
  const open: number[] = [];
  for (let offset = start; offset < end; offset += 1) {
    const bracket = code[offset] ?? '';
    if (CLOSERS.includes(bracket)) open.pop();
    if (OPENERS.includes(bracket)) open.push(offset);
  }
  const bodyDepth = /^[^{(\n]*\b(?:impl|layer)\b/.test(code.slice(start, end))
    ? 1
    : 0;
  return open
    .map((offset, depth): OpenBracket => {
      const bracket = code[offset] ?? '';
      const isBody =
        depth === bodyDepth && !CLAUSE.test(code.slice(start, offset));
      const { kind, heading }: BlockKind =
        bracket === '{' && depth >= bodyDepth
          ? blockKind(code, offset, closingBracket(code, offset) ?? end)
          : { kind: 'other' };
      return {
        bracket,
        offset,
        heading,
        isBlock: isBody || kind === 'statements' || kind === 'closure',
        hasArms: kind === 'arms',
        start: kind === 'closure' ? code.indexOf('=>', offset) + 2 : offset + 1,
      };
    })
    .toReversed();
};

/** The innermost bracket between two offsets that is open at the second. */
export const bracketAround = (
  code: string,
  start: number,
  offset: number,
): number | undefined => {
  let depth = 0;
  for (let at = offset - 1; at >= start; at -= 1) {
    const character = code[at] ?? '';
    if (CLOSERS.includes(character)) depth += 1;
    if (!OPENERS.includes(character)) continue;
    if (depth === 0) return at;
    depth -= 1;
  }
  return undefined;
};

const lineBefore = (code: string, offset: number): string =>
  code.slice(code.lastIndexOf('\n', offset - 1) + 1, offset);

const indentAt = (code: string, offset: number): number =>
  /^\s*/.exec(lineBefore(code, offset))?.[0].length ?? 0;

/**
 * Where the literal starts that ends at `end`. The code of a `${...}` in it is
 * not blank and can have literals too. Blanks between two quotes then belong to
 * the outer one, because two literals never stand side by side.
 */
const literalStart = (code: string, end: number): number | undefined => {
  let isPair = true;
  let start = code.lastIndexOf('"', end - 2);
  while (start > 0) {
    if (isPair && !/"[ \t]*$/.test(lineBefore(code, start))) return start;
    isPair = !isPair;
    start = code.lastIndexOf('"', start - 1);
  }
  return undefined;
};

const valueStart = (code: string, end: number): number | undefined => {
  let offset = end;
  while (offset > 0) {
    const character = code[offset - 1] ?? '';
    if (character === '?') {
      offset -= 1;
      continue;
    }
    if (character === '"') {
      const start = literalStart(code, offset);
      if (start === undefined) return undefined;
      offset = start;
      // A tag such as the `sql` of `sql"..."`.
      if (/\w/.test(code[offset - 1] ?? '')) continue;
      return offset;
    }
    if (CLOSERS.includes(character)) {
      const open = openingBracket(code, offset - 1);
      if (open === undefined) return undefined;
      // A call, an index, or a closure after a call: `lines.filter { ... }`.
      const callee = codeBefore(code, open);
      const isAttached =
        character === '}'
          ? !code.slice(callee, open).includes('\n') && !headingOf(code, open)
          : callee === open;
      if (isAttached && /[\w\])>?]/.test(code[callee - 1] ?? '')) {
        offset = callee;
        continue;
      }
      if (character === '}') return undefined;
      offset = open;
    } else if (character === '>') {
      const angle = otherAngle(code, offset - 1);
      if (angle === undefined) return undefined;
      offset = angle;
      continue;
    } else {
      const word = /[A-Za-z0-9_#]+$/.exec(lineBefore(code, offset))?.[0];
      if (word === undefined) return undefined;
      offset -= word.length;
    }
    const dot = codeBefore(code, offset) - 1;
    if (code[dot] !== '.' || code[dot - 1] === '.') return offset;
    // `.Some(x)` at the start of a line is a value of its own.
    if (startsVariant(code, dot)) return dot;
    offset = codeBefore(code, dot);
  }
  return offset < end ? offset : undefined;
};

const startsLine = (code: string, offset: number): boolean =>
  lineBefore(code, offset).trim() === '';

const startsVariant = (code: string, dot: number): boolean =>
  startsLine(code, dot) && /[A-Z{]/.test(code[dot + 1] ?? '');

/**
 * Whether a lone dot at the start of a line goes on with the value above. It
 * could also start a variant, such as the `.None` that ends a function.
 */
const continuesValue = (code: string, dot: number, value: number): boolean => {
  if (/\w/.test(code[dot + 1] ?? '')) return true;
  if (indentAt(code, value) < indentAt(code, dot)) return true;
  const next = code[codeAfter(code, dot + 1)];
  if (next === undefined || next === '}') return false;
  const around = bracketAround(code, 0, dot);
  return (
    around !== undefined &&
    code[around] === '{' &&
    !/^(?:match|catch)$/.test(headingOf(code, around)?.word ?? '')
  );
};

/**
 * The start of the expression that ends at `end`: names, calls, indexes and
 * `?` joined by dots, such as `shop.find(id)?.lines[0]`. Before a dot at the
 * start of a line it is the expression above.
 */
export const expressionStart = (
  code: string,
  end: number,
): number | undefined => {
  if (code[end] !== '.' || !startsLine(code, end)) return valueStart(code, end);
  const above = codeBefore(code, end);
  if (startsVariant(code, end) || expectsMore(code, above)) return undefined;
  const start = valueStart(code, above);
  return start !== undefined && continuesValue(code, end, start)
    ? start
    : undefined;
};
