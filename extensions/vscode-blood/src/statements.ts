/**
 * Finds places in Blood source where a question to the compiler can be put.
 * This is no parser: it knows brackets, line ends and a few keywords. A wrong
 * guess gives code that the compiler refuses, and then there is no answer.
 *
 * All offsets belong to text from `maskLiterals`.
 */

export type Range = { readonly start: number; readonly end: number };

/** A function, test or operation. `body` starts after `{` and ends at `}`. */
export type CodeUnit = Range & {
  readonly body: Range;
  /** What `blood check` calls it; undefined where only the file is certain. */
  readonly symbol: string | undefined;
};

export type Block = Range & {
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
const NAMESPACE = /^[ \t]*namespace[ \t]+([\w.]+)/gm;
/** Lists in a signature that have braces too. */
const CLAUSE = /\b(?:needs|fails|from|requires|ensures|where)\s*$/;

export const bodyAfter = (code: string, start: number): Range | undefined => {
  for (let offset = start; offset < code.length; offset += 1) {
    const character = code[offset] ?? '';
    if (character === ';' || character === '}') return undefined;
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

/** Every piece of code with a body of its own, in the order of the file. */
export const findUnits = (code: string): CodeUnit[] => {
  const namespaces = Array.from(code.matchAll(NAMESPACE), (match) => ({
    offset: match.index,
    name: match[1] ?? '',
  }));
  const units: CodeUnit[] = [];
  for (const match of code.matchAll(UNIT)) {
    const start = match.index + match[0].search(/\S/);
    const previous = units.at(-1);
    if (previous && start < previous.end) continue;
    const body = bodyAfter(code, match.index + match[0].length);
    if (!body) continue;
    const name = match[2];
    const namespace = namespaces.findLast(({ offset }) => offset < start)?.name;
    // Members of an `impl` or a `layer` are indented and have other names.
    const isTopLevel = !/^[ \t]/.test(match[0]);
    units.push({
      start,
      end: body.end + 1,
      body,
      symbol:
        name !== undefined && namespace !== undefined && isTopLevel
          ? `${namespace}.${name}`
          : undefined,
    });
  }
  return units;
};

const CONTINUES_LINE =
  /^(?:\.[a-z_0-9]|[)\]},:?]|(?:[-+*/%&|^=<>!]|\?\?|&&|\|\|)=?\s|else\b|is\b|=>|->)/;
const EXPECTS_MORE = /(?:[-+*/%&^|=<>,:([{]|\?\?|\b(?:else|in|is|return|let))$/;

const isStatementEnd = (code: string, newline: number): boolean => {
  const before = code.slice(code.lastIndexOf('\n', newline - 1) + 1, newline);
  if (EXPECTS_MORE.test(before.trimEnd())) return false;
  return !CONTINUES_LINE.test(code.slice(newline, newline + 200).trimStart());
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
    if (separators.includes(character)) push(offset);
    if (character !== '\n' || code.slice(first, offset).trim() === '') continue;
    if (isStatementEnd(code, offset)) push(offset);
  }
  push(end);
  return statements;
};

const HEADER_KEYWORD = /\b(if|while|for|match|loop|else|try|catch|provide)\b/g;

/** What the braces at `open` contain, judged by what stands before them. */
const braceKind = (
  code: string,
  open: number,
  close: number,
): 'statements' | 'closure' | 'arms' | 'other' => {
  const content = code.slice(open + 1, close);
  const before = code.slice(Math.max(0, open - 400), open).trimEnd();
  const statement = before.slice(before.lastIndexOf('\n') + 1);
  const keyword = Array.from(statement.matchAll(HEADER_KEYWORD)).at(-1);
  if (keyword) {
    const header = statement.slice(keyword.index);
    // The brackets of the header must be closed; `f(if` would not be a header.
    const isHeader =
      header.replaceAll(/[^([{]/g, '').length ===
      header.replaceAll(/[^)\]}]/g, '').length;
    if (isHeader && (keyword[1] === 'match' || keyword[1] === 'catch')) {
      return 'arms';
    }
    if (isHeader && keyword[1] !== 'provide') return 'statements';
    if (isHeader) {
      return header.trimEnd().endsWith('provide') ? 'other' : 'statements';
    }
  }
  if (/^\s*[^{}\n]*?=>/.test(content)) return 'closure';
  if (/(?:^|[=(,;{]|=>|\b(?:scope|fork|defer|errdefer|return))$/.test(before)) {
    return 'statements';
  }
  return /[)\]]$/.test(before) ? 'statements' : 'other';
};

/** The blocks with statements inside a unit. An inner one follows its outer. */
export const findBlocks = (code: string, { body }: CodeUnit): Block[] => {
  const blocks: Block[] = [];
  const add = (range: Range, header?: Range, isBare = false): void => {
    blocks.push({
      ...range,
      header,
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
      if (code[start] !== '{') {
        add({ start, end: arm.end }, header, true);
      } else if (closingBracket(code, start) === arm.end - 1) {
        add({ start: start + 1, end: arm.end - 1 }, header);
      }
    }
  };
  add(body);
  for (let offset = body.start; offset < body.end; offset += 1) {
    if (code[offset] !== '{') continue;
    const end = closingBracket(code, offset);
    if (end === undefined) break;
    const start = offset + 1;
    if (blocks.some((block) => block.start === start)) continue;
    const kind = braceKind(code, offset, end);
    if (kind === 'arms') addArms({ start, end });
    if (kind === 'statements') add({ start, end });
    if (kind === 'closure') {
      const arrow = code.indexOf('=>', offset);
      add({ start: arrow + 2, end }, { start, end: arrow });
    }
  }
  return blocks.toSorted((a, b) => a.start - b.start || b.end - a.end);
};

export type OpenBracket = {
  readonly bracket: string;
  readonly offset: number;
  /** Whether statements stand inside. */
  readonly isBlock: boolean;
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
  const open: OpenBracket[] = [];
  const bodyDepth = /^[^{(\n]*\b(?:impl|layer)\b/.test(code.slice(start, end))
    ? 1
    : 0;
  for (let offset = start; offset < end; offset += 1) {
    const bracket = code[offset] ?? '';
    if (CLOSERS.includes(bracket)) open.pop();
    if (!OPENERS.includes(bracket)) continue;
    const before = code.slice(start, offset);
    const isBody = open.length === bodyDepth && !CLAUSE.test(before);
    const kind = bracket === '{' ? braceKind(code, offset, end) : 'other';
    const isBlock = isBody || kind === 'statements' || kind === 'closure';
    open.push({ bracket, isBlock, offset });
  }
  return open.toReversed();
};

const lineBefore = (code: string, offset: number): string =>
  code.slice(code.lastIndexOf('\n', offset - 1) + 1, offset);

/**
 * The start of the expression that ends at `end`: names, calls, indexes and
 * `?` joined by dots, such as `shop.find(id)?.lines[0]`.
 */
export const expressionStart = (
  code: string,
  end: number,
): number | undefined => {
  let offset = end;
  while (offset > 0) {
    const character = code[offset - 1] ?? '';
    if (character === '?') {
      offset -= 1;
      continue;
    }
    if (CLOSERS.includes(character)) {
      const open = openingBracket(code, offset - 1);
      if (open === undefined) return undefined;
      // A call, an index, or a closure after a call: `lines.filter { ... }`.
      const callee = code.slice(0, open).trimEnd();
      const isAttached = character === '}' || callee.length === open;
      if (isAttached && /[\w\])>?]$/.test(callee.slice(-1))) {
        offset = callee.length;
        continue;
      }
      if (character === '}') return undefined;
      offset = open;
    } else if (character === '>') {
      const types = /<[\w\s.,<>()[\]]*>$/.exec(lineBefore(code, offset))?.[0];
      if (types === undefined) return undefined;
      offset -= types.length;
      continue;
    } else {
      const word = /[A-Za-z0-9_#]+$/.exec(lineBefore(code, offset))?.[0];
      if (word === undefined) return undefined;
      offset -= word.length;
    }
    const joined = /(?<!\.)\.\s*$/.exec(
      code.slice(Math.max(0, offset - 200), offset),
    );
    if (!joined) return offset;
    offset = code.slice(0, offset - joined[0].length).trimEnd().length;
  }
  return offset < end ? offset : undefined;
};
