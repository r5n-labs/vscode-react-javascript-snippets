import { maskLiterals } from './scan';
import {
  bracketAround,
  closingBracket,
  expressionStart,
  findBlocks,
  findUnits,
  isFinished,
  openBrackets,
  splitStatements,
  startsStatement,
  symbolsIn,
  type Block,
  type CodeUnit,
  type OpenBracket,
  type Range,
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
const OPEN = `${PREFIX}_open`;
const OTHER = `${PREFIX}_other`;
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

/**
 * The code that is taken out may have been the only place that decides the type
 * of `let i = 0` or `let out = Vec.new()`. `blood` then complains about the
 * first open literal and answers no hole, unless a hole shares the type of that
 * literal. So the first one is ours, and a second hole shares its type.
 */
const OPEN_LITERAL = ` let ${OPEN} = 0; `;
const SHARED_HOLE = `if true { ${OPEN} } else { $${OPEN} }`;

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
  return { text, code, units: findUnits(code, text) };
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
export const assignmentIn = (
  code: string,
  start: number,
  end: number,
): number => {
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

/** The list with a `for` around an offset, as in `[x + 1 for x in xs]`. */
const comprehensionAt = (
  code: string,
  start: number,
  offset: number,
): number | undefined => {
  let open = bracketAround(code, start, offset);
  while (open !== undefined) {
    const inside = code.slice(open, closingBracket(code, open) ?? offset);
    if (/^\[[\s\S]*(?<![\w.])for\b/.test(inside)) return open;
    open = bracketAround(code, start, open);
  }
  return undefined;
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
  const after = code.slice(offset + name.length, unit.end);
  const isTyped = /^\s*:/.test(after);
  if (offset < unit.body.start) {
    return isTyped ? [ask(holeBefore(body, 0, HOLE))] : [];
  }

  const declaring = blocks.find(
    ({ header }) => header && contains(header, offset),
  );
  if (declaring) {
    // `at:` in `.Paid { at: number }` is a field, not a variable.
    const around = bracketAround(code, declaring.header?.start ?? 0, offset);
    const isLabel = isTyped && around !== undefined && code[around] === '{';
    return isLabel ? [] : [ask(holeBefore(declaring, 0, HOLE))];
  }

  const block = blocks.findLast((candidate) => contains(candidate, offset));
  const index = block?.statements.findIndex((range) => contains(range, offset));
  const statement = index === undefined ? undefined : block?.statements[index];
  if (!block || index === undefined || !statement) return [];

  const head = code.slice(statement.start, offset);
  const around = bracketAround(code, statement.start, offset);
  const bodyOf = (word: number): Question[] => {
    const found = blocks.find(({ heading }) => heading?.offset === word);
    return found ? [ask(holeBefore(found, 0, HOLE))] : [];
  };
  if (/^let\b/.test(head)) {
    const assignment = assignmentIn(code, statement.start, statement.end);
    if (isTyped && around !== undefined && code[around] === '{') return [];
    if (offset < assignment) return [ask(holeBefore(block, index + 1, HOLE))];
  }
  const loop = /\bloop\s*$/.exec(code.slice(statement.start, around));
  if (around !== undefined && loop && /^\s*(?::[^=,)]*)?=(?!=)/.test(after)) {
    return bodyOf(statement.start + loop.index);
  }

  /** Only a hole in the same place sees what a statement binds inside. */
  const askInPlace = (at: number): Question => {
    const wrapped = `({ ${statementHole(HOLE)}; ${name} })`;
    return ask([
      {
        start: at,
        end: at + name.length,
        text: text[at - 1] === '$' ? `{${wrapped}}` : wrapped,
      },
    ]);
  };
  const list = comprehensionAt(code, statement.start, offset);
  const bound = /(?<![\w.])for\b(?!.*\bin\b)/s.exec(head);
  if (bound) {
    if (list === undefined) return bodyOf(statement.start + bound.index);
    const start = list + 1;
    const end = statement.start + bound.index;
    return [
      ask([
        { start, end: start, text: `({ ${statementHole(HOLE)}; ` },
        { start: end, end, text: '}) ' },
      ]),
    ];
  }
  if (isTyped) return [];

  const inNextBlock = (): Question[] => {
    const next = blocks.find(
      ({ start }) => start > offset && start < statement.end,
    );
    return next ? [ask(holeBefore(next, 0, HOLE))] : [];
  };
  // After `is` comes a pattern, up to the next part of the condition. What it
  // binds is visible where it is used.
  if (/\bis\b(?!.*(?:&&|\|\|))/s.test(head)) {
    const use = new RegExp(`(?<![\\w.])${name}\\b(?!\\s*:)`).exec(after)?.index;
    const isUsed =
      use !== undefined && offset + name.length + use < statement.end;
    return [
      ...inNextBlock(),
      askInPlace(isUsed ? offset + name.length + use : offset),
    ];
  }
  if (/\bis\b/.test(head)) return [askInPlace(offset), ...inNextBlock()];
  if (list !== undefined) return [askInPlace(offset)];
  return [ask(holeBefore(block, index, HOLE))];
};

const CAN_FAIL = /(?<!\?)\?(?!\?)|\bfail\b|\btry\s*\{/g;

/**
 * `blood` refuses a `try` whose block has nothing that can fail. What fails in
 * a `try` inside it stays there, unless the `catch` of that one passes it on.
 */
const canFail = (
  code: string,
  { offset }: OpenBracket,
  end: number,
): boolean => {
  let from = offset;
  while (from < end) {
    CAN_FAIL.lastIndex = from;
    const found = CAN_FAIL.exec(code);
    if (!found || found.index >= end) return false;
    if (!found[0].endsWith('{')) return true;
    from = closingBracket(code, CAN_FAIL.lastIndex - 1) ?? end;
  }
  return false;
};

/** The value of a block whose code was taken out. */
const valueOf = (
  code: string,
  open: OpenBracket | undefined,
  end: number,
  hole: string,
): string => {
  if (open?.heading?.word === 'loop') return `break ${hole}`;
  // Without a `catch` the type of the value has to be known.
  const isTry = open?.heading?.word === 'try' && canFail(code, open, end);
  return isTry ? '()' : hole;
};

/**
 * Ends the code at `statementStart`: closes all brackets of the unit and gives
 * every open block a value. The code there may be unfinished. `isValue` means
 * that the replacement is itself the value of its block.
 */
const cutUnit = (
  source: Source,
  statementStart: number,
  replacement: string,
  isValue = false,
): Question | undefined => {
  const { text, code } = source;
  const { start, symbol, nextStart } = findUnitStart(source, statementStart);
  if (start === undefined) return undefined;
  const brackets = openBrackets(code, start, statementStart);
  const body = brackets.findLast(({ isBlock }) => isBlock);
  const hasOpenLiteral =
    body !== undefined && !(isValue && body === brackets[0]);
  const armEdits: Edit[] = [];
  const closers = brackets.map((open, index) => {
    const { bracket, isBlock, heading } = open;
    if (bracket !== '{') return bracket === '(' ? ')' : ']';
    const rest = `$${HOLE}_rest${index}`;
    if (heading?.word === 'match') {
      const end = brackets[index - 1]?.offset ?? statementStart;
      const arms = splitStatements(code, { start: open.start, end }, ',');
      const arm = arms.at(-1)?.start ?? end;
      // The arms above only add errors: a literal without a type, or cases that
      // leave nothing for the arm below. A value takes its type from them.
      if (!isValue) armEdits.push({ start: open.start, end: arm, text: ' ' });
      // The arm below is refused if this one covers everything, as `(a, b) =>`
      // does. An arm with a condition never does.
      const arrow = code.slice(arm, end).indexOf('=>');
      if (arrow >= 0 && !/\bif\b/.test(code.slice(arm, arm + arrow))) {
        const at = arm + arrow;
        armEdits.push({ start: at, end: at, text: 'if true ' });
      }
      // A name takes over a `linear` value, which `_` must not drop.
      return `\n${OTHER} => ${rest}\n}`;
    }
    if (!isBlock || (isValue && index === 0)) return ' }';
    const value = valueOf(code, open, statementStart, rest);
    // `let price: u64 = if isNew {` needs the other value too.
    const needsElse =
      heading?.word === 'if' && !startsStatement(code, heading.offset);
    return [
      `\n${open === body ? `${SHARED_HOLE}; ` : ''}${value}\n}`,
      needsElse ? ` else { ${rest}_else }` : '',
    ].join('');
  });
  const isArm =
    brackets[0]?.hasArms && /=>\s*$/.test(code.slice(0, statementStart));
  const before = applyEdits(text.slice(0, statementStart), [
    ...armEdits,
    ...brackets.flatMap((open) => {
      if (open.heading?.word !== 'try') return [];
      if (canFail(code, open, statementStart)) return [];
      const { offset } = open.heading;
      return [{ start: offset, end: offset + 3, text: '   ' }];
    }),
    ...(hasOpenLiteral
      ? [{ start: body.start, end: body.start, text: OPEN_LITERAL }]
      : []),
  ]);
  const parts = [
    before,
    isArm ? `{ ${replacement} }` : replacement,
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
  { code, text }: Source,
  offset: number,
): {
  readonly start: number | undefined;
  readonly symbol: string | undefined;
  readonly nextStart: number;
} => {
  const unit = [...code.slice(0, offset).matchAll(UNIT_START)].at(-1);
  NEXT_ITEM.lastIndex = offset;
  const next = NEXT_ITEM.exec(code);
  return {
    start: unit?.index,
    symbol: unit && symbolsIn(code, text)(unit[1], unit.index + unit[0].length),
    nextStart: next ? next.index + 1 : code.length,
  };
};

type Place = {
  /** Where the unfinished statement starts. */
  readonly start: number;
  readonly block: Block | undefined;
  readonly statement: Range | undefined;
};

const placeAt = (source: Source, offset: number): Place => {
  const { code } = source;
  const unit = unitAt(source, offset);
  const block =
    unit &&
    findBlocks(code, unit).findLast((candidate) => contains(candidate, offset));
  const statement = block?.statements.findLast(({ start }) => start <= offset);
  if (statement) return { start: statement.start, block, statement };
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  const before = /^(?:.*=>)?\s*/.exec(code.slice(lineStart, offset))?.[0];
  return { start: lineStart + (before?.length ?? 0), block, statement };
};

/** Replaces the rest of the block from `start` on. */
const replaceRest = (
  source: Source,
  { start, block }: Place,
  replacement: string,
): Question[] => {
  const { code, text } = source;
  const cut = cutUnit(source, start, replacement);
  const cuts = cut ? [cut] : [];
  const unit = unitAt(source, start);
  if (!block || !unit) return cuts;

  const brackets = openBrackets(code, unit.start, start);
  const isRefused = brackets.some(
    (open) => open.heading?.word === 'try' && !canFail(code, open, start),
  );
  if (isRefused) return cuts;
  const rest = `$${HOLE}_rest`;
  const isCaught = /^\}\s*catch\b/.test(code.slice(block.end));
  const value = isCaught ? rest : valueOf(code, brackets[0], start, rest);
  const whole = `${replacement}\n${SHARED_HOLE}; ${value}`;
  const body = unit.body.start;
  return [
    question(
      applyEdits(text, [
        {
          start,
          end: block.end,
          text: block.isBare ? `{ ${whole} }` : `${whole}\n`,
        },
        { start: body, end: body, text: OPEN_LITERAL },
      ]),
      unit.symbol,
    ),
    ...cuts,
  ];
};

/** Questions about all variables at a cursor in unfinished code. */
export const askAboutCursor = (source: Source, offset: number): Question[] => {
  const place = placeAt(source, offset);
  const hole = statementHole(HOLE);
  const above = place.statement;
  const isBelow =
    above !== undefined &&
    isFinished(source.code, { start: above.end, end: offset });
  if (!isBelow) return replaceRest(source, place, hole);
  // An error in the statement above hides the answer, so the last question
  // leaves it out.
  return [
    ...replaceRest(source, { ...place, start: offset }, hole),
    ...replaceRest(source, place, hole).slice(0, 1),
  ];
};

/** Questions about the type of the expression that ends at `end`. */
export const askAboutExpression = (source: Source, end: number): Question[] => {
  const { text, code } = source;
  const start = expressionStart(code, end);
  if (start === undefined) return [];
  const value = `let ${VALUE} = ${text.slice(start, end)}; ${statementHole(HOLE)}`;
  const place = placeAt(source, start);
  const head = code.slice(place.start, start);
  const isInList = comprehensionAt(code, place.start, start) !== undefined;
  if (!/\bis\b/.test(head) && !isInList) {
    return replaceRest(source, place, value);
  }

  // Names that are bound earlier in the statement are only visible inside it.
  const inPlace = `({ ${value} })`;
  const member = /^\s*\.\s*\w*(?:\([^()\n]*\))?/.exec(code.slice(end))?.[0];
  const needsBody = /\b(?:if|while)\b[^{}]*$/.test(head);
  const cut = cutUnit(
    source,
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
  const { code, text } = source;
  const hole = `({ ${statementHole(HOLE)} })`;
  const isAssigned =
    !startsStatement(code, start) &&
    /^(?:let\b|[\w.[\]]+\s*=(?!=))/.test(
      code.slice(placeAt(source, start).start, start),
    );
  const cut = cutUnit(source, start, hole, !isAssigned);
  return [
    question(
      applyEdits(text, [{ start, end, text: hole }]),
      unitAt(source, start)?.symbol,
    ),
    ...(cut ? [cut] : []),
  ];
};

/** A variable that a `let`, a closure or a loop declares. */
export type Binder = {
  readonly name: string;
  readonly offset: number;
  /** Its type is written, so it only helps to find the others by order. */
  readonly isTyped?: boolean;
};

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

/** The variables of a unit by block, if one of them has no written type. */
export const findBinders = (code: string, unit: CodeUnit): BinderGroup[] => {
  const blocks = findBlocks(code, unit);
  return blocks.flatMap((block): BinderGroup[] => {
    const { statements, header, heading, isBare } = block;
    const lets = statements.flatMap(({ start, end }, index) => {
      if (!/^let\b/.test(code.slice(start, end))) return [];
      const assignment = assignmentIn(code, start, end);
      // An annotation after a pattern covers all of its names.
      const annotated = /^let\s+(?:\w+|\([^)]*\))\s*(?=:)/.exec(
        code.slice(start, assignment),
      );
      const found = annotated
        ? bindersIn(code, start, start + annotated[0].length)
        : bindersIn(code, start, assignment);
      const isTyped = annotated !== null;
      return found.map((binder) => ({ ...binder, isTyped, index }));
    });
    const at = Math.max((lets.at(-1)?.index ?? 0) + 1, statements.length - 1);
    // The pattern of a match arm often has many names of little interest.
    const isClosure =
      header !== undefined && !isBare && code[header.start - 1] === '{';
    const loop = heading?.word === 'for' ? heading.offset : undefined;
    const loopEnd = loop === undefined ? -1 : code.slice(loop).search(/\sin\s/);
    const headerRange = isClosure
      ? header
      : loop !== undefined && { start: loop, end: loop + loopEnd };
    const named = headerRange
      ? bindersIn(code, headerRange.start, headerRange.end)
      : [];
    const groups: BinderGroup[] = [
      { binders: lets, edits: (hole) => holeBefore(block, at, hole) },
      { binders: named, edits: (hole) => holeBefore(block, 0, hole) },
    ];
    return groups.filter(({ binders }) =>
      binders.some(({ isTyped }) => !isTyped),
    );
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
    // Everything of ours but the value that was asked for.
    if (match[2]?.startsWith(PREFIX) && match[2] !== VALUE) continue;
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
 * The types of binders in an answer; undefined for those that have it written.
 * The compiler lists variables in the order of their declaration, so those of
 * the block come last.
 */
export const matchBinders = (
  binders: readonly Binder[],
  locals: readonly VisibleLocal[],
): (string | undefined)[] => {
  const tail = locals.slice(-binders.length);
  const isInOrder = binders.every(
    ({ name }, index) => tail[index]?.name === name,
  );
  return binders.map(({ name, isTyped }, index) => {
    if (isTyped) return undefined;
    if (isInOrder) return tail[index]?.type;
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
