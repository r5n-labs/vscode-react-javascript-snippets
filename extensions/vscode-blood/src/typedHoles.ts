import { maskLiterals } from './scan';
import {
  expressionStart,
  findBlocks,
  findUnits,
  openBrackets,
  type Block,
  type CodeUnit,
} from './statements';

/**
 * `blood check` answers a typed hole, `$name` in the place of a statement or
 * an expression, with the variables that are visible there and their types.
 * This module decides where to put a hole and reads the answer.
 */

/** A variable that the compiler sees at a place in the code. */
export type VisibleLocal = {
  readonly name: string;
  /** How the function holds it, in the words of the compiler. */
  readonly mode: 'borrow' | 'mut' | 'move';
  /** The full type, such as `std.Vec<shop.model.Line>`. `?` is unknown. */
  readonly type: string;
};

export type Source = {
  readonly text: string;
  /** The text without comments and the words in strings. */
  readonly code: string;
  readonly units: readonly CodeUnit[];
};

/** A question before it is known which type names it needs. */
export type Question = {
  /**
   * The changed source text. The compiler prints a type as `?` unless the
   * function names it, so the text can carry the names of `types`.
   */
  readonly textWith: (types: readonly string[]) => string;
  /** What to check: a symbol, or undefined for the whole file. */
  readonly symbol: string | undefined;
};

type Edit = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

const PREFIX = 'blood_tools';
const HOLE = `${PREFIX}_hole`;
const VALUE = `${PREFIX}_value`;
/** Stands for the names of types until they are known. */
const TYPES_MARK = '\u0000';

const COMMON_TYPES = [
  'std.Vec<u8>',
  'std.Map<u8, u8>',
  'std.Set<u8>',
  'std.Option<u8>',
  'std.Result<u8, u8>',
  'std.Box<u8>',
  'std.Ordering',
  'std.bytes.Bytes',
];

const statementHole = (hole: string): string => `${TYPES_MARK}$${hole}`;

const question = (text: string, symbol: string | undefined): Question => ({
  symbol,
  textWith: (types) =>
    text.replaceAll(
      TYPES_MARK,
      `let ${PREFIX}_types: std.Option<(${[...COMMON_TYPES, ...types].join(', ')})> = .None; `,
    ),
});

export const readSource = (text: string): Source => {
  const code = maskLiterals(text);
  return { text, code, units: findUnits(code) };
};

export const applyEdits = (text: string, edits: readonly Edit[]): string =>
  edits
    .toSorted((a, b) => b.start - a.start)
    .reduce(
      (result, { start, end, text: inserted }) =>
        result.slice(0, start) + inserted + result.slice(end),
      text,
    );

const unitAt = ({ units }: Source, offset: number): CodeUnit | undefined =>
  units.find(({ start, end }) => start <= offset && offset < end);

const contains = (
  { start, end }: { readonly start: number; readonly end: number },
  offset: number,
): boolean => start <= offset && offset <= end;

/** A hole that sees everything from before the statement at `index`. */
const holeBefore = (
  { statements, isBare, start, end }: Block,
  index: number,
  hole: string,
): Edit[] => {
  const statement = statements[index];
  if (isBare) {
    return [
      { start, end: start, text: `{ ${statementHole(hole)}; ` },
      { start: end, end, text: ' }' },
    ];
  }
  const at = statement?.start ?? statements.at(-1)?.end ?? start;
  const text = statement
    ? `${statementHole(hole)}; `
    : `\n${statementHole(hole)}\n`;
  return [{ start: at, end: at, text }];
};

/** The first `=` that assigns, outside all brackets. */
const assignmentIn = (code: string, start: number, end: number): number => {
  let depth = 0;
  for (let offset = start; offset < end; offset += 1) {
    const character = code[offset] ?? '';
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
    if (character !== '=' || depth > 0) continue;
    if (!/[=>]/.test(code[offset + 1] ?? '')) return offset;
    offset += 1;
  }
  return end;
};

/**
 * Questions about the variable `name` at `offset`, the best one first. The
 * answer counts only if it has the name.
 */
export const askAboutName = (
  source: Source,
  offset: number,
  name: string,
): Question[] => {
  const { text, code } = source;
  const unit = unitAt(source, offset);
  if (!unit) return [];
  const { symbol } = unit;
  const ask = (edits: readonly Edit[]): Question =>
    question(applyEdits(text, edits), symbol);

  const blocks = findBlocks(code, unit);
  const [body] = blocks;
  if (!body) return [];
  if (offset < unit.body.start) {
    const isParameter = /^\s*:/.test(code.slice(offset + name.length));
    return isParameter ? [ask(holeBefore(body, 0, HOLE))] : [];
  }

  const declaring = blocks.find(
    ({ header }) => header && contains(header, offset),
  );
  if (declaring) return [ask(holeBefore(declaring, 0, HOLE))];

  const block = blocks.findLast((candidate) => contains(candidate, offset));
  const index = block?.statements.findIndex((range) => contains(range, offset));
  const statement = index === undefined ? undefined : block?.statements[index];
  if (!block || index === undefined || !statement) return [];

  const head = code.slice(statement.start, offset);
  const inNextBlock = (): Question[] => {
    const next = blocks.find(
      ({ start }) => start > offset && start < statement.end,
    );
    return next ? [ask(holeBefore(next, 0, HOLE))] : [];
  };
  // `at:` in `Status.Paid { at: number }` is a field, not a variable.
  const isLabel = /^\s*:/.test(code.slice(offset + name.length));
  if (/^let\b/.test(head)) {
    const assignment = assignmentIn(code, statement.start, statement.end);
    if (isLabel && head.includes('{')) return [];
    if (offset < assignment) return [ask(holeBefore(block, index + 1, HOLE))];
  }
  if (/^for\b(?!.*\bin\b)/s.test(head) || /^loop\s*\([^)]*$/.test(head)) {
    return inNextBlock();
  }

  if (isLabel) return [];

  // `is` and comprehensions bind names in the middle of a statement. Only a
  // hole in the same place sees those.
  const whole = code.slice(statement.start, statement.end);
  const bindsInside =
    /\bis\b/.test(head) || /(?<!^)\bfor\b/.test(whole.replace(/^for\b/, '   '));
  if (!bindsInside) return [ask(holeBefore(block, index, HOLE))];
  const wrapped = `({ ${statementHole(HOLE)}; ${name} })`;
  const isInString = text[offset - 1] === '$';
  return [
    ask([
      {
        start: offset,
        end: offset + name.length,
        text: isInString ? `{${wrapped}}` : wrapped,
      },
    ]),
    ...inNextBlock(),
  ];
};

/**
 * Ends the code at `offset`: closes all brackets of the unit and gives every
 * open block a value. The code there may be unfinished.
 */
const cutUnit = (
  { text, code }: Source,
  offset: number,
  statementStart: number,
  replacement: string,
): Question | undefined => {
  const { start, symbol, nextStart } = findUnitStart(code, offset);
  if (start === undefined) return undefined;
  const closers = openBrackets(code, start, statementStart).map(
    ({ bracket, isBlock }, index) => {
      if (bracket !== '{') return bracket === '(' ? ')' : ']';
      return isBlock && index > 0 ? `\n$${HOLE}_rest${index}\n}` : ' }';
    },
  );
  const parts = [
    text.slice(0, statementStart),
    replacement,
    ...closers,
    '\n',
    text.slice(nextStart),
  ];
  return question(parts.join(''), symbol);
};

const NEXT_ITEM = /\n(?=(?:\/\/\/|@|[a-z]))/g;
const UNIT_START =
  /^(?:@[\w.]+(?:\([^()\n]*\))?\s+)*(?:(?:pub|priv|suspend)[ \t]+)*(?:fn[ \t]+(?:r#)?([A-Za-z_][\w.]*)|test\b|prop\b|impl\b|layer\b)/gm;
const NAMESPACE = /^[ \t]*namespace[ \t]+([\w.]+)/gm;

/** Like `findUnits`, for code with brackets that do not match. */
const findUnitStart = (
  code: string,
  offset: number,
): {
  readonly start: number | undefined;
  readonly symbol: string | undefined;
  readonly nextStart: number;
} => {
  const before = code.slice(0, offset);
  const unit = [...before.matchAll(UNIT_START)].at(-1);
  const namespace = [...before.matchAll(NAMESPACE)].at(-1)?.[1];
  NEXT_ITEM.lastIndex = offset;
  const next = NEXT_ITEM.exec(code);
  const name = unit?.[1];
  return {
    start: unit?.index,
    symbol: name && namespace ? `${namespace}.${name}` : undefined,
    nextStart: next ? next.index + 1 : code.length,
  };
};

/** Where the unfinished statement around `offset` starts. */
const statementStartAt = (
  source: Source,
  offset: number,
): { readonly start: number; readonly block: Block | undefined } => {
  const { code } = source;
  const unit = unitAt(source, offset);
  const block =
    unit &&
    findBlocks(code, unit).findLast((candidate) => contains(candidate, offset));
  const statement = block?.statements.findLast(({ start }) => start <= offset);
  if (statement) return { start: statement.start, block };
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  const indent = /^\s*/.exec(code.slice(lineStart, offset))?.[0].length ?? 0;
  return { start: lineStart + indent, block };
};

/** Replaces the rest of the block from the unfinished statement on. */
const replaceRest = (
  source: Source,
  offset: number,
  replacement: string,
): Question[] => {
  const { start, block } = statementStartAt(source, offset);
  const cut = cutUnit(source, offset, start, replacement);
  const unit = unitAt(source, offset);
  if (!block || !unit) return cut ? [cut] : [];
  const text = block.isBare ? `{ ${replacement} }` : `${replacement}\n`;
  return [
    question(
      applyEdits(source.text, [{ start, end: block.end, text }]),
      unit.symbol,
    ),
    ...(cut ? [cut] : []),
  ];
};

/** Questions about all variables at a cursor in unfinished code. */
export const askAboutCursor = (source: Source, offset: number): Question[] =>
  replaceRest(source, offset, statementHole(HOLE));

/** Questions about the type of the expression that ends at `end`. */
export const askAboutExpression = (source: Source, end: number): Question[] => {
  const { text, code } = source;
  const start = expressionStart(code, end);
  if (start === undefined) return [];
  const value = `let ${VALUE} = ${text.slice(start, end)}; ${statementHole(HOLE)}`;
  const { start: statementStart } = statementStartAt(source, start);
  const head = code.slice(statementStart, start);
  const isComprehension = /\S.*\bfor\b/s.test(head);
  if (!/\bis\b/.test(head) && !isComprehension) {
    return replaceRest(source, start, value);
  }

  // Names that are bound earlier in the statement are only visible inside it.
  const inPlace = `({ ${value} })`;
  const member = /^\s*\.\s*\w*(?:\([^()\n]*\))?/.exec(code.slice(end))?.[0];
  const needsBody = /^(?:if|while)\b/.test(head);
  const cut = cutUnit(
    source,
    start,
    start,
    needsBody ? `${inPlace} { $${HOLE}_body }` : inPlace,
  );
  return [
    question(
      applyEdits(text, [
        { start, end: end + (member?.length ?? 0), text: inPlace },
      ]),
      unitAt(source, start)?.symbol,
    ),
    ...(cut ? [cut] : []),
  ];
};

/** Questions about the type that the code expects instead of a range. */
export const askAboutExpected = (
  source: Source,
  { start, end }: { readonly start: number; readonly end: number },
): Question[] => {
  const hole = `({ ${statementHole(HOLE)} })`;
  const cut = cutUnit(source, start, start, hole);
  const symbol = unitAt(source, start)?.symbol;
  return [
    question(applyEdits(source.text, [{ start, end, text: hole }]), symbol),
    ...(cut ? [cut] : []),
  ];
};

/** A variable without a type in the source. */
export type Binder = { readonly name: string; readonly offset: number };

/** A place for a hole that shows the types of some binders. */
export type BinderGroup = {
  readonly binders: readonly Binder[];
  readonly edits: (hole: string) => readonly Edit[];
};

const PATTERN_NAME = /(?<![\w.])[a-z_]\w*(?!\w|\s*[:({.])/g;
const PATTERN_WORDS = new Set(['let', 'assert', 'mut', 'move', 'for', 'in']);

const bindersIn = (code: string, start: number, end: number): Binder[] =>
  Array.from(code.slice(start, end).matchAll(PATTERN_NAME)).flatMap((match) => {
    const [name] = match;
    if (name === '_' || PATTERN_WORDS.has(name)) return [];
    const before = code.slice(start, start + match.index).trimEnd();
    // In braces a colon stands before a pattern, elsewhere before a type.
    const isInBraces = before.lastIndexOf('{') > before.lastIndexOf('}');
    const isType =
      before.endsWith('->') || (before.endsWith(':') && !isInBraces);
    return isType ? [] : [{ name, offset: start + match.index }];
  });

/** The variables of a unit that have no written type, by block. */
export const findBinders = (code: string, unit: CodeUnit): BinderGroup[] => {
  const blocks = findBlocks(code, unit);
  return blocks.flatMap((block): BinderGroup[] => {
    const { statements, header, isBare } = block;
    const groups: BinderGroup[] = [];
    const lets = statements.flatMap(({ start, end }, index) => {
      if (!/^let\b/.test(code.slice(start, end))) return [];
      const assignment = assignmentIn(code, start, end);
      // An annotation after a pattern covers all of its names.
      const isAnnotated = /^let\s+(?:\w+|\([^)]*\))\s*:/.test(
        code.slice(start, assignment),
      );
      const binders = isAnnotated ? [] : bindersIn(code, start, assignment);
      return binders.length > 0 ? [{ binders, index }] : [];
    });
    const last = lets.at(-1);
    if (last) {
      const at = Math.max(last.index + 1, statements.length - 1);
      groups.push({
        binders: lets.flatMap(({ binders }) => binders),
        edits: (hole) => holeBefore(block, at, hole),
      });
    }
    // The pattern of a match arm often has many names of little interest.
    const isClosure =
      header !== undefined && !isBare && code[header.start - 1] === '{';
    const loop = blocks
      .flatMap((outer) => outer.statements)
      .find(
        ({ start, end }) =>
          /^for\b/.test(code.slice(start, start + 4)) &&
          code.indexOf('{', start) === block.start - 1 &&
          block.end < end,
      );
    const headerRange = isClosure
      ? header
      : loop && { start: loop.start, end: code.indexOf(' in ', loop.start) };
    const named = headerRange
      ? bindersIn(code, headerRange.start, headerRange.end)
      : [];
    if (named.length > 0) {
      groups.push({
        binders: named,
        edits: (hole) => holeBefore(block, 0, hole),
      });
    }
    return groups;
  });
};

/** A question with several holes, at most one in each unit. */
export const askAboutBinders = (
  { text }: Source,
  edits: readonly Edit[],
): Question => question(applyEdits(text, edits), undefined);

const LOCAL = /^ {2}(borrow|mut|move) (\S+) : (.+)$/;

/** Removes ` (shop.checkout) at src/app.blood:68:5 (expr 30)`. */
const withoutPlace = (type: string): string => {
  let depth = 0;
  for (let offset = 0; offset < type.length; offset += 1) {
    const character = type[offset] ?? '';
    if (character === ' ' && depth === 0 && type[offset + 1] === '(') {
      const isPart = /(?:->|view|mut|move|fails|from)$/.test(
        type.slice(0, offset),
      );
      if (!isPart) return type.slice(0, offset);
    }
    if ('([{<'.includes(character)) depth += 1;
    const isArrow = character === '>' && type[offset - 1] === '-';
    if (')]}>'.includes(character) && !isArrow) depth -= 1;
  }
  return type;
};

const answerFor = (report: string, hole: string): string | undefined => {
  let diagnostics: unknown;
  try {
    diagnostics = (JSON.parse(report) as { diagnostics?: unknown }).diagnostics;
  } catch {
    return undefined;
  }
  if (!Array.isArray(diagnostics)) return undefined;
  const start = `[check] rejected typed_hole: $${hole} : `;
  const answer = diagnostics.find(
    (entry): entry is string =>
      typeof entry === 'string' && entry.startsWith(start),
  );
  return answer?.slice(start.length);
};

/** The variables that a report lists for a hole, or undefined. */
export const readHole = (
  report: string,
  hole = HOLE,
): VisibleLocal[] | undefined => {
  const answer = answerFor(report, hole);
  if (answer === undefined) return undefined;

  const locals: VisibleLocal[] = [];
  for (const line of answer.split('\n').slice(1)) {
    const match = LOCAL.exec(line);
    if (!match) break;
    if (match[2]?.startsWith(`${PREFIX}_types`)) continue;
    locals.push({
      mode: match[1] as VisibleLocal['mode'],
      name: match[2] ?? '',
      type: withoutPlace(match[3] ?? ''),
    });
  }
  return locals;
};

/** The type in an answer to `askAboutExpected`. */
export const readExpected = (report: string): string | undefined => {
  const [line = ''] = answerFor(report, HOLE)?.split('\n') ?? [];
  const type = withoutPlace(line);
  return type === '' || type.startsWith('?') ? undefined : type;
};

/** The type of the value in an answer to `askAboutExpression`. */
export const readValue = (
  locals: readonly VisibleLocal[],
): string | undefined => {
  const type = locals.findLast(({ name }) => name === VALUE)?.type;
  return type === undefined || type.startsWith('?') ? undefined : type;
};

/**
 * The types of binders in an answer. The compiler lists variables in the order
 * of their declaration, so those of the block come last.
 */
export const matchBinders = (
  binders: readonly Binder[],
  locals: readonly VisibleLocal[],
): (string | undefined)[] => {
  const tail = locals.slice(-binders.length);
  const isInOrder = binders.every(
    ({ name }, index) => tail[index]?.name === name,
  );
  if (isInOrder) return tail.map(({ type }) => type);
  return binders.map(({ name }) => {
    const found = locals.filter((local) => local.name === name);
    const isCertain =
      found.length === 1 && binders.filter((b) => b.name === name).length === 1;
    return isCertain ? found[0]?.type : undefined;
  });
};

const TYPE_DECLARATION =
  /^((?:@[\w.]+(?:\([^()\n]*\))?\s+)*(?:(?:pub|priv|linear|shareable)[ \t]+)*)(?:struct|enum)[ \t]+([A-Za-z_][\w.]*)[ \t]*(<[^{(\n]*>)?/gm;

/** A type of the project that a question can name. */
export type NamedType = {
  readonly namespace: string;
  readonly name: string;
  readonly isPublic: boolean;
};

export const findTypes = ({ code }: Source): NamedType[] =>
  Array.from(code.matchAll(TYPE_DECLARATION)).flatMap((match) => {
    const [, modifiers = '', name = '', generics = ''] = match;
    const namespace = [...code.slice(0, match.index).matchAll(NAMESPACE)].at(
      -1,
    )?.[1];
    // A bound can exclude the placeholder `u8`.
    if (namespace === undefined || generics.includes(':')) return [];
    const count = generics === '' ? 0 : generics.split(',').length;
    const parameters =
      count === 0
        ? ''
        : `<${Array.from({ length: count }, () => 'u8').join(', ')}>`;
    return [
      {
        namespace,
        name: `${name}${parameters}`,
        isPublic: !/\bpriv\b/.test(modifiers),
      },
    ];
  });

/** How the source writes the types that it may name. */
export const typeNamesFor = (
  { code }: Source,
  types: readonly NamedType[],
): string[] => {
  const own = new Set(
    Array.from(code.matchAll(NAMESPACE), (match) => match[1]),
  );
  // With several namespaces in a file a short name can mean another type.
  const [single] = own.size === 1 ? own : [];
  return types.flatMap(({ namespace, name, isPublic }) => {
    if (namespace === single) return [name];
    return isPublic ? [`${namespace}.${name}`] : [];
  });
};
