/**
 * blood answers a question only when it can read the whole project, and only up
 * to the first error in the function. While somebody writes code, neither is
 * usual. This module changes the text of a private copy, at the places that
 * blood itself names, so that unfinished code does not hide an answer.
 *
 * What a function returns stands in its signature, so other functions keep
 * their types when it loses its body.
 */

import { fixesForError } from './fixes';
import {
  findBlocks,
  openBrackets,
  type Block,
  type CodeUnit,
  type Range,
} from './statements';
import { applyEdits, findBinders, readSource, type Source } from './typedHoles';

/** An error that kept blood from an answer. */
export type Refusal = {
  /** A `load` error stops everything, a `check` error only its function. */
  readonly stage: 'load' | 'check';
  readonly code: string;
  readonly message: string;
  /** Relative to the project root. */
  readonly file: string;
  /** Zero-based. */
  readonly line: number;
  /** Zero-based, in Unicode scalars. */
  readonly column: number;
};

/** A piece of a file and what stands in its place. */
export type Swap = { readonly piece: string; readonly text: string };

export type Repair = {
  readonly text: string;
  /** Functions without their body. That holds as long as their text does. */
  readonly emptied: readonly Swap[];
};

type Edit = Range & { readonly text: string };

/** Two errors in one place need only one repair. */
const withoutRepeats = (edits: readonly Edit[]): readonly Edit[] => [
  ...new Map(edits.map((edit) => [edit.start, edit])).values(),
];

const swapFor = (text: string, { start, end, text: other }: Edit): Swap => ({
  piece: text.slice(start, end),
  text: other,
});

/** Every hole of an own question starts like this. */
const ANY_HOLE = '$blood_tools_';
/** The hole of a question about one place, as `typedHoles` writes it. */
const HOLE = /\$blood_tools_hole\b/;
const REST = `${ANY_HOLE}rest`;
/** What stands before a hole: the types that the question names. */
export const TYPE_LIST = 'let blood_tools_types:';
/** What tells a copy of a function from the original. */
export const COPY_NAME = 'blood_tools_copy';
const COPY = new RegExp(`_?${COPY_NAME}\\d+ ?`);

/**
 * The value of a variable whose own value blood refused. Without the variable,
 * later code would find an earlier one of the same name and show its type.
 */
const UNKNOWN_TYPE = 'std.sys.IpFamily';
const UNKNOWN = `${UNKNOWN_TYPE}.V4`;

/** Shows types that come from a repair as open ones. */
export const withoutUnknown = (report: string): string =>
  report.replaceAll(UNKNOWN_TYPE, '?');

export const isAboutOnePlace = (text: string): boolean => HOLE.test(text);

export const hasAnswer = (report: string): boolean =>
  report.includes(`typed_hole: ${ANY_HOLE}hole : `);

/** Whether blood could read the whole project and went on to check it. */
export const isProjectRead = (report: string): boolean =>
  /"stage":\s*"(?!load)/.test(report);

const REFUSAL =
  /^\[(\w+)\] (?:rejected|unsupported) (\w+)(?:: (.*))? \([^()]*\) at (.+?\.blood):(\d+):(\d+)/;

export const readDiagnostics = (report: string): readonly string[] => {
  try {
    const { diagnostics } = JSON.parse(report) as { diagnostics?: unknown };
    return Array.isArray(diagnostics)
      ? diagnostics.filter((entry) => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
};

/** The errors in a report, without the answers to holes. */
export const readRefusals = (report: string): Refusal[] =>
  readDiagnostics(report).flatMap((entry) => {
    const [headline = ''] = entry.split('\n', 1);
    const [, stage, code = '', message = '', file = '', line, column] =
      REFUSAL.exec(headline) ?? [];
    if (stage === undefined || code === 'typed_hole') return [];
    return [
      {
        stage: stage === 'check' ? 'check' : 'load',
        code,
        message,
        file,
        line: Number(line) - 1,
        column: Number(column) - 1,
      },
    ];
  });

const lineAround = (text: string, offset: number): Range => {
  const end = text.indexOf('\n', offset);
  return {
    start: offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1,
    end: end < 0 ? text.length : end,
  };
};

export const offsetOf = (
  text: string,
  { line, column }: Pick<Refusal, 'line' | 'column'>,
): number => {
  let start = 0;
  for (let index = 0; index < line; index += 1) {
    start = text.indexOf('\n', start) + 1;
    if (start === 0) return text.length;
  }
  const content = text.slice(start, lineAround(text, start).end);
  return start + [...content].slice(0, column).join('').length;
};

const contains = ({ start, end }: Range, offset: number): boolean =>
  start <= offset && offset <= end;

const ITEM =
  /^(?:@[\w.]+(?:\([^()]*\))?\s+)*(?:(?:pub|priv|linear|shareable|extern|default|suspend)\b\s*)*(namespace|fn|test|prop|struct|enum|trait|type|const|service|layer|bundle|impl)?\b/gm;

/** A declaration at the left margin with its doc comment, up to the next. */
export type Item = Range & {
  /** Where it starts after its doc comment. */
  readonly head: number;
  readonly keyword: string | undefined;
};

export const findItems = ({ text, code }: Source): Item[] => {
  const heads = Array.from(code.matchAll(ITEM))
    .filter(([whole]) => whole !== '')
    .map(({ index, 1: keyword }) => {
      let start = index;
      while (start > 0) {
        const above = lineAround(text, start - 1).start;
        if (!text.startsWith('///', above)) break;
        start = above;
      }
      return { start, head: index, keyword };
    });
  return heads.map((item, index) => ({
    ...item,
    end: heads[index + 1]?.start ?? text.length,
  }));
};

const isFinished = (code: string, { start, end }: Range): boolean => {
  let depth = 0;
  for (const character of code.slice(start, end)) {
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
  }
  return depth === 0;
};

/** Declarations with open brackets, other than the one that is asked about. */
const findUnfinished = (source: Source): Item[] =>
  findItems(source).filter(
    (item) =>
      !isFinished(source.code, item) &&
      !HOLE.test(source.text.slice(item.start, item.end)),
  );

const countLines = (text: string): number => text.split('\n').length;

/** Replaces a range without moving the lines below it. */
const replaceRange = (
  text: string,
  { start, end }: Range,
  before: string,
  after: string,
): Edit => {
  const lines = countLines(text.slice(start, end)) - countLines(before + after);
  return {
    start,
    end,
    text: before + '\n'.repeat(Math.max(0, lines)) + after,
  };
};

const emptyUnit = ({ text }: Source, unit: CodeUnit): Edit =>
  replaceRange(
    text,
    unit,
    `${text.slice(unit.start, unit.body.start)} ${REST} `,
    text.slice(unit.body.end, unit.end),
  );

const emptyUnfinished = (
  { text, code }: Source,
  item: Item,
): Edit | undefined => {
  if (!/^(?:fn|test|prop)$/.test(item.keyword ?? '')) return undefined;
  const body = openBrackets(code, item.head, item.end).at(-1);
  return body?.bracket === '{'
    ? replaceRange(
        text,
        item,
        `${text.slice(item.start, body.offset + 1)} ${REST} }\n`,
        '',
      )
    : undefined;
};

/**
 * Takes away an open quote: it hides the code below it. A string can have
 * several lines, so blood reports the last quote of the file, and only the
 * declarations inside a string show that it is the open one.
 */
const closeString = (
  { text, code }: Source,
  refusals: readonly Refusal[],
): Edit | undefined => {
  const refusal = refusals.find(
    ({ code: error }) => error === 'unterminated_string',
  );
  if (!refusal) return undefined;
  const open = Array.from(code.matchAll(/"[^"]*"?/g)).find(
    ({ index, 0: masked }) =>
      /\n[^\s"]/.test(text.slice(index, index + masked.length)),
  );
  const offset = open?.index ?? offsetOf(text, refusal);
  const { start, end } = lineAround(text, offset);
  // With the line end, or a finished string could begin with the piece.
  return { start, end: end + 1, text: `${text.slice(start, offset)}\n` };
};

export const swapPieces = (text: string, swaps: Iterable<Swap>): string => {
  let result = text;
  for (const { piece, text: other } of swaps) {
    result = result.replace(piece, () => other);
  }
  return result;
};

/** The function at an offset together with the copies of it. */
const withCopies = (
  { text, units }: Source,
  offset: number,
): readonly CodeUnit[] => {
  const heading = ({ start, body }: CodeUnit): string =>
    text.slice(start, body.start);
  const plain = (unit: CodeUnit): string =>
    heading(unit)
      .replace(/^(?:@[\w.]+(?:\([^()\n]*\))?\s+)+/, '')
      .replace(COPY, '');
  const found = units.find(({ body }) => contains(body, offset));
  if (!found) return [];
  // The hole is in a wrong place here, and that says nothing about the others.
  if (text.startsWith(TYPE_LIST, offset)) return [found];
  const isCopied = units.some(
    (unit) => COPY.test(heading(unit)) && plain(unit) === plain(found),
  );
  return isCopied
    ? units.filter((unit) => plain(unit) === plain(found))
    : [found];
};

/** How to empty the functions in which blood found something unreadable. */
const emptyRefused = (
  source: Source,
  refusals: readonly Refusal[],
): readonly Edit[] => {
  const { text } = source;
  const string = closeString(source, refusals);
  if (string) return [string];
  // After an open bracket blood can complain about a later function.
  const unfinished = findUnfinished(source);
  if (unfinished.length > 0) {
    return unfinished.flatMap((item) => emptyUnfinished(source, item) ?? []);
  }
  const units = new Set(
    refusals.flatMap((refusal) => withCopies(source, offsetOf(text, refusal))),
  );
  return [...units]
    .map((unit) => emptyUnit(source, unit))
    .filter((edit) => edit.text !== text.slice(edit.start, edit.end));
};

const removeItem = (
  { text, units }: Source,
  items: readonly Item[],
  offset: number,
): Edit | undefined => {
  const line = lineAround(text, offset);
  // A doc comment that has nothing below it yet.
  const docs = /^(?:[ \t]*\/\/\/.*\n?)+/.exec(text.slice(line.start))?.[0];
  if (docs !== undefined) {
    return {
      start: line.start,
      end: line.start + docs.length,
      text: docs.replaceAll('///', '//'),
    };
  }
  const item = items.findLast(({ start }) => start <= offset);
  if (!item || item.keyword === 'namespace') return undefined;
  if (HOLE.test(text.slice(item.start, item.end))) return undefined;
  // Words below a finished function are no part of it.
  const finished = units.find(
    ({ start, end }) => item.start <= start && end < offset,
  );
  const start = item.keyword === 'fn' && finished ? finished.end : item.start;
  return replaceRange(text, { start, end: item.end }, '', '');
};

/** How to take away declarations that have no body to empty. */
const removeRefused = (
  source: Source,
  refusals: readonly Refusal[],
): readonly Edit[] => {
  const items = findItems(source);
  const unfinished = findUnfinished(source);
  const offsets =
    unfinished.length > 0
      ? unfinished.map(({ head }) => head)
      : refusals.map((refusal) => offsetOf(source.text, refusal));
  return offsets.flatMap((offset) => removeItem(source, items, offset) ?? []);
};

/**
 * Changes a file that a question is not about. `lastRead` is a text of it that
 * blood could read, which is better than one without a declaration.
 */
export const repairFile = (
  text: string,
  refusals: readonly Refusal[],
  lastRead: string | undefined,
): Repair | undefined => {
  const source = readSource(text);
  const emptied = emptyRefused(source, refusals);
  if (emptied.length > 0) {
    return {
      text: applyEdits(text, withoutRepeats(emptied)),
      emptied: emptied.map((edit) => swapFor(text, edit)),
    };
  }
  if (lastRead !== undefined && lastRead !== text) {
    return { text: lastRead, emptied: [] };
  }
  const removed = removeRefused(source, refusals);
  return removed.length > 0
    ? { text: applyEdits(text, withoutRepeats(removed)), emptied: [] }
    : undefined;
};

/** Gives the variables of a statement a value that blood accepts. */
const withoutValue = (
  { code }: Source,
  unit: CodeUnit,
  { start, end }: Range,
): string => {
  const statement = code.slice(start, end);
  if (!/^let\b/.test(statement)) return '()';
  const annotated = /^let\s+(\w+)\s*:/.exec(statement)?.[1];
  const equals = statement.indexOf('=');
  const assignment = equals < 0 ? end : start + equals;
  const names =
    annotated === undefined
      ? findBinders(code, unit)
          .flatMap(({ binders }) => binders)
          .filter(({ offset }) => start < offset && offset < assignment)
          .map(({ name }) => name)
      : [annotated];
  return names.length > 0
    ? names.map((name) => `let ${name} = ${UNKNOWN}`).join('; ')
    : '()';
};

/** Takes away the code after the hole in each block around it. */
const cutAfter = (blocks: readonly Block[], hole: number): Edit[] =>
  blocks
    .filter((block) => !block.isBare && contains(block, hole))
    .toReversed()
    .flatMap(({ statements, end }, index) => {
      const around = statements.find((range) => contains(range, hole));
      if (!around || around === statements.at(-1)) return [];
      // The hole itself is the value of the innermost block.
      const text = index === 0 ? '\n' : `\n${REST}\n`;
      return [{ start: around.end, end, text }];
    });

/** The clause that a body needs and its signature does not have yet. */
const addClause = (
  source: Source,
  unit: CodeUnit,
  { code, message }: Refusal,
  offset: number,
): readonly Edit[] => {
  if (code !== 'service_wiring' && code !== 'unhandled_failure') return [];
  const range = { start: offset, end: offset };
  const context = { code, message, range, namespace: undefined, related: [] };
  const edits = fixesForError(source, context)[0]?.edits ?? [];
  return edits.every(({ start }) => start < unit.body.start) ? edits : [];
};

/**
 * The unfinished code above a place, such as `let total =` or `cart.`. blood
 * goes on reading in the next line and refuses the first word there.
 */
const unfinishedAbove = (
  code: string,
  statements: readonly Range[],
  { code: error }: Refusal,
  offset: number,
): Range | undefined => {
  if (error !== 'syntax_error') return undefined;
  const { start } = lineAround(code, offset);
  const end = code.slice(0, start).trimEnd().length;
  const word = code.slice(start, offset).trim();
  // `cart.` and the `let` below it are read as one name.
  const isBelow = word === '' || (word === 'let' && code[end - 1] === '.');
  const found = statements.find(
    (range) => range.start < end && end <= range.end,
  );
  if (!isBelow || !found) return undefined;
  const above = { start: found.start, end };
  return isFinished(code, above) ? above : undefined;
};

/** Changes the function with the hole and keeps what blood can use of it. */
const repairAround = (
  source: Source,
  unit: CodeUnit,
  refusal: Refusal,
): readonly Edit[] => {
  const { code, text } = source;
  const offset = offsetOf(text, refusal);
  const hole = unit.start + text.slice(unit.start).search(HOLE);
  const clause = addClause(source, unit, refusal, offset);
  if (clause.length > 0) return clause;

  const blocks = findBlocks(code, unit);
  const after = cutAfter(blocks, hole);
  // A block without a value is reported at its first statement.
  const isWholeBlock = blocks.some(
    ({ start, end, statements: [first] }) =>
      contains({ start, end }, hole) && first?.start === offset,
  );
  const isBelow = after.some((edit) => contains(edit, offset));
  if (after.length > 0 && (isWholeBlock || isBelow)) return after;
  const statements = blocks
    .flatMap((block) => block.statements)
    .toSorted((a, b) => a.end - a.start - (b.end - b.start));
  const above = unfinishedAbove(code, statements, refusal, offset);
  const around = statements.filter((range) => contains(range, offset));
  const refused = [...(above ? [above] : []), ...around].filter(
    (range) => !contains(range, hole),
  );
  for (const { start, end } of refused) {
    const other = withoutValue(source, unit, { start, end });
    // A block can expect a value, and then the statement around it must go.
    if (other !== text.slice(start, end)) return [{ start, end, text: other }];
  }
  return [];
};

/**
 * Changes the text of a question. The function that the question is about loses
 * only what blood refused, another function its body.
 */
export const repairQuestion = (
  text: string,
  refusals: readonly Refusal[],
): Repair | undefined => {
  const source = readSource(text);
  const asked = source.units.find(({ start, end }) =>
    HOLE.test(text.slice(start, end)),
  );
  const isAsked = (refusal: Refusal): boolean =>
    asked !== undefined && contains(asked, offsetOf(text, refusal));
  const own = refusals.find(isAsked);
  const others = refusals.filter(
    (refusal) => refusal.stage === 'load' && !isAsked(refusal),
  );
  const isElsewhere = others.length > 0 || findUnfinished(source).length > 0;

  const edits = asked && own ? repairAround(source, asked, own) : [];
  const emptied = isElsewhere ? emptyRefused(source, others) : [];
  const removed =
    isElsewhere && emptied.length === 0 ? removeRefused(source, others) : [];
  if (edits.length + emptied.length + removed.length === 0) return undefined;
  return {
    text: applyEdits(text, withoutRepeats([...edits, ...emptied, ...removed])),
    // A piece with a hole will not come back.
    emptied: emptied
      .map((edit) => swapFor(text, edit))
      .filter(({ piece }) => !piece.includes(ANY_HOLE)),
  };
};
