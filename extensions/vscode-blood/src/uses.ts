import { canBeLocal, itemStart, labelPlace, pathStart } from './nameText';
import { expressionStart } from './statements';
import {
  findDeclarations,
  findMembers,
  lastPart,
  parentOf,
  resolvePath,
  type BloodSymbol,
  type Member,
  type SymbolTable,
} from './symbols';
import { applyEdits, type Source } from './typedHoles';
import { namespaceAt } from './typeText';

/**
 * Finds the places that use a name. The text settles most of them. For the
 * others the declaration gets another name in a copy of the project, and
 * `blood check` then reports each place that still has the old one.
 */

/** A definition or one of its members. */
export type UseTarget = {
  readonly symbol: BloodSymbol;
  readonly member: Pick<Member, 'name' | 'kind'> | undefined;
};

/** A word with the name of the target, by its offset in a file. */
export type Word = {
  readonly file: string;
  readonly start: number;
  /** `Line { count }` names the field and a variable at once. */
  readonly isShortLabel?: boolean;
};

export type Words = {
  /** Those that certainly mean the target. */
  readonly used: Set<Word>;
  /** Those that nothing has settled yet. */
  readonly open: Set<Word>;
  /** How often the compiler made a word a use. It can take that back. */
  readonly tries: Map<Word, number>;
};

export const targetName = ({ symbol, member }: UseTarget): string =>
  member?.name ?? lastPart(symbol.name);

/** `half: 1` and `half: u64` name a field, an argument or a variable. */
const isBeforeColon = (code: string, start: number): boolean =>
  /^\w+\s*:(?!:)/.test(code.slice(start, start + 200));

/** Whether a word names a field, as in `Line { count: 1 }` or in short. */
const labelAt = (
  source: Source,
  start: number,
  table: SymbolTable,
): 'Long' | 'Short' | undefined => {
  const { code } = source;
  const isLong = isBeforeColon(code, start);
  const isShort =
    /[{,]\s*$/.test(code.slice(0, start).slice(-200)) &&
    /^\w+\s*[,}]/.test(code.slice(start, start + 200));
  const place = isLong || isShort ? labelPlace(source, start) : undefined;
  if (!place) return undefined;
  if (place._tag === 'Call') return isLong ? 'Long' : undefined;
  if (place._tag === 'Type' && !/(?:^|\.)[A-Z]\w*$/.test(place.path)) {
    // After `if done {` the braces hold statements.
    const type = resolvePath(place.path, namespaceAt(code, start), table);
    if (type?._tag !== 'Symbol' || type.symbol.kind === 'fn') return undefined;
  }
  return isLong ? 'Long' : 'Short';
};

/** What the text alone tells about a word with the name of the target. */
const usedAs = (
  source: Source,
  start: number,
  target: UseTarget,
  table: SymbolTable,
): 'Named' | 'Open' | 'Other' => {
  const { symbol, member } = target;
  const { code } = source;
  const name = targetName(target);
  if (member?.kind === 'field' && labelAt(source, start, table)) return 'Open';
  const from = pathStart(code, start);
  const isAfterDot = code[from - 1] === '.';
  const path = code.slice(from, start + name.length);
  const isDeclared =
    /\bfn\s+$/.test(code.slice(0, from).slice(-20)) &&
    code[start + name.length] !== '.';
  // An `impl` or a `layer` writes the operations of a trait or service again.
  if (isDeclared) return member?.kind === 'operation' ? 'Open' : 'Other';
  if (symbol.kind === 'fn' && !member && isBeforeColon(code, start)) {
    return 'Other';
  }
  const meaning = isAfterDot
    ? undefined
    : resolvePath(path, namespaceAt(code, start), table);
  if (meaning) {
    const isSymbol = meaning._tag === 'Symbol';
    const found = isSymbol ? meaning.symbol : meaning.owner;
    const isSame =
      found.name === symbol.name &&
      found.file === symbol.file &&
      (isSymbol ? undefined : meaning.member) === member?.name;
    const [head = ''] = path.split('.');
    const isDoubtful = /^[a-z_]/.test(head) && canBeLocal(source, start, head);
    // A variable of this name is never the target, but its member can be.
    if (isDoubtful && (isSame || path !== name)) return 'Open';
    return isSame ? 'Named' : 'Other';
  }
  // Of all definitions only a function of a type can follow a value.
  const owner = parentOf(symbol.name);
  const isMethod =
    symbol.kind === 'fn' &&
    (table.get(owner) !== undefined || owner.startsWith('std.'));
  if (!member && !isMethod) return 'Other';
  return isAfterDot || path !== name ? 'Open' : 'Other';
};

/** A variant can have the name of a type, as in `Line(Line)`. */
const variantStarts = (source: Source): Set<number> =>
  new Set(
    findDeclarations(source)
      .filter(({ kind }) => kind === 'enum')
      .flatMap((declaration) => findMembers(source, declaration))
      .map(({ at }) => at.start),
  );

/** All words with this name, in code only. */
export const findWords = (code: string, name: string): number[] =>
  Array.from(
    code.matchAll(new RegExp(`(?<!\\w)${name}(?!\\w)`, 'g')),
    ({ index }) => index,
  );

/** The words with the name of a target, without its declaration. */
export const readWords = (
  target: UseTarget,
  /** Where the name in the declaration ends. */
  declared: { readonly file: string; readonly end: number },
  /** What each file that has the name knows. */
  files: ReadonlyMap<
    string,
    { readonly source: Source; readonly table: SymbolTable }
  >,
): Words => {
  const words: Words = { used: new Set(), open: new Set(), tries: new Map() };
  const name = targetName(target);
  for (const [file, { source, table }] of files) {
    const variants = target.member ? undefined : variantStarts(source);
    for (const start of findWords(source.code, name)) {
      if (variants?.has(start)) continue;
      const isDeclaration =
        file === declared.file && start + name.length === declared.end;
      if (isDeclaration) continue;
      const use = usedAs(source, start, target, table);
      if (use === 'Named') words.used.add({ file, start });
      if (use !== 'Open') continue;
      const isShortLabel =
        target.member?.kind === 'field' &&
        labelAt(source, start, table) === 'Short';
      words.open.add({ file, start, isShortLabel });
    }
  }
  return words;
};

type Report = {
  readonly isDone: boolean;
  /** Before it checks definitions, blood reads all files. */
  readonly isRefused: boolean;
  readonly diagnostics: readonly string[];
};

const readReport = (output: string): Report | undefined => {
  try {
    const { ok, stage, diagnostics } = JSON.parse(output) as Readonly<
      Record<string, unknown>
    >;
    return typeof ok === 'boolean' && Array.isArray(diagnostics)
      ? { isDone: ok, isRefused: stage === 'load', diagnostics }
      : undefined;
  } catch {
    return undefined;
  }
};

type Edit = Word & { readonly end: number; readonly text: string };

/** An offset in the text before the edits, for one in the text after them. */
const originalOffset = (edits: readonly Edit[], offset: number): number => {
  let shift = 0;
  for (const { start, end, text } of edits) {
    if (start + shift >= offset) break;
    shift += text.length - (end - start);
  }
  return offset - shift;
};

/** The offset of a line and a column that counts Unicode scalars from 1. */
const offsetOf = (text: string, line: number, column: number): number => {
  const lines = text.split('\n');
  const before = lines.slice(0, line - 1).join('\n').length;
  const scalars = Array.from(lines[line - 1] ?? '').slice(0, column - 1);
  return before + (line > 1 ? 1 : 0) + scalars.join('').length;
};

/**
 * What a word belongs to in the text: the value before the dot, or the type
 * before the braces. Equal texts in one function mostly mean the same.
 */
const ownerText = (source: Source, start: number): string | undefined => {
  const { code } = source;
  if (code[start - 1] !== '.') {
    const place = labelPlace(source, start);
    if (place?._tag === 'Type') return place.path;
    return place?._tag === 'Variant'
      ? code.slice(place.dot, place.end)
      : undefined;
  }
  const from = expressionStart(code, start - 1);
  return from === undefined ? '.' : code.slice(from, start);
};

/** The places at which the compiler can report a word. */
const reportedAt = (code: string, { start }: Word): (number | undefined)[] => {
  const label = /^\w+\s*:\s*/.exec(code.slice(start, start + 200));
  const path = pathStart(code, start);
  return [
    start,
    path,
    code[path - 1] === '.' ? path - 1 : undefined,
    code[start - 1] === '.' ? expressionStart(code, start - 1) : undefined,
    label ? start + label[0].length : undefined,
  ];
};

/** Settling a word twice in the same way does not lead anywhere. */
const MAX_TRIES = 2;

/**
 * Settles the open words with the errors of the compiler. It reports one
 * error for each definition at a time, so this takes several rounds. A wrong
 * guess gives an error in the next round. A project without errors proves
 * that all uses are found. Words that stay open have an error around them.
 *
 * Resolves to false when it stopped at the limit, and can then go on.
 */
export const settleByRenaming = async (
  target: UseTarget,
  declared: { readonly file: string; readonly end: number },
  { used, open, tries }: Words,
  sourceOf: (file: string) => Source | undefined,
  /** Runs `blood check --json` with the changed text of some files. */
  check: (texts: ReadonlyMap<string, string>) => Promise<string | undefined>,
  limit: number,
): Promise<boolean> => {
  const name = targetName(target);
  const fresh = /^[A-Z]/.test(name)
    ? 'BloodToolsRenamed'
    : 'blood_tools_renamed';
  // `.count`, `Dot`, or without quotes: `unbound_name: shop.half is not bound`.
  const subject = new RegExp(
    `(?:\`\\.?|: )(?:[\\w.]*\\.)?(${name}|${fresh})(?![\\w.])`,
  );
  const declaration: Word = {
    file: declared.file,
    start: declared.end - name.length,
  };
  const codeOf = (file: string): string => sourceOf(file)?.code ?? '';
  const ownerOf = ({ file, start }: Word): string | undefined => {
    const source = sourceOf(file);
    return source && ownerText(source, start);
  };
  const items = new WeakMap<Word, string>();
  const itemOf = (word: Word): string => {
    const known = items.get(word);
    if (known !== undefined) return known;
    const item = `${word.file} ${itemStart(codeOf(word.file), word.start)}`;
    items.set(word, item);
    return item;
  };
  const triesOf = (word: Word): number => tries.get(word) ?? 0;
  // Only an exact place tells a function from a variable of the same name.
  const canGuess = ({ file, start }: Word): boolean =>
    target.member !== undefined || codeOf(file)[start - 1] === '.';

  const editsIn = (file: string): Edit[] =>
    [declaration, ...used]
      .filter((word) => word.file === file)
      .toSorted((a, b) => a.start - b.start)
      .map(({ start, isShortLabel }) => ({
        file,
        start,
        end: start + name.length,
        text: isShortLabel ? `${fresh}: ${name}` : fresh,
      }));

  /** The first of the words that an error at a place can mean. */
  const wordFor = (words: readonly Word[], place: Word): Word | undefined => {
    const near = words.filter((word) => itemOf(word) === itemOf(place));
    const code = codeOf(place.file);
    return (
      near.find((word) => reportedAt(code, word).includes(place.start)) ??
      near.find((word) => word.start >= place.start && canGuess(word))
    );
  };

  const use = (word: Word): void => {
    open.delete(word);
    used.add(word);
    tries.set(word, triesOf(word) + 1);
  };

  /** Whether an error led to a change. */
  const settle = (diagnostic: string, place: Word): boolean => {
    const [headline = ''] = diagnostic.split('\n', 1);
    const reported = subject.exec(headline)?.[1];
    if (reported === fresh) {
      // The latest guess is the most doubtful.
      const guesses = [...used].filter((word) => triesOf(word) > 0);
      const wrong = wordFor(guesses.toReversed(), place);
      if (wrong) {
        used.delete(wrong);
        open.add(wrong);
        return true;
      }
    }
    if (reported === undefined) return false;
    const candidates = [...open]
      .filter((word) => triesOf(word) < MAX_TRIES)
      .toSorted((a, b) => triesOf(a) - triesOf(b) || a.start - b.start);
    const word = wordFor(candidates, place);
    if (!word) return false;
    use(word);
    const owner = ownerOf(word);
    const item = itemOf(word);
    for (const other of candidates) {
      const isAlike =
        other !== word &&
        triesOf(other) === 0 &&
        canGuess(other) &&
        itemOf(other) === item &&
        ownerOf(other) === owner;
      if (isAlike) use(other);
    }
    return true;
  };

  for (let round = 0; round < limit; round += 1) {
    const files = new Set([declaration, ...used].map(({ file }) => file));
    const edits = new Map([...files].map((file) => [file, editsIn(file)]));
    const texts = new Map(
      [...edits].map(([file, changes]) => [
        file,
        applyEdits(sourceOf(file)?.text ?? '', changes),
      ]),
    );
    const report = readReport((await check(texts)) ?? '');
    if (!report) return true;
    if (report.isDone) {
      open.clear();
      return true;
    }

    const failed = new Set<string>();
    let isPlaced = !report.isRefused;
    let hasMoved = false;
    for (const diagnostic of report.diagnostics) {
      const arrow = /\n\s*--> (.+?):(\d+):(\d+)/.exec(diagnostic);
      const file = arrow?.[1] ?? '';
      const text = texts.get(file) ?? sourceOf(file)?.text;
      if (!arrow || text === undefined) {
        isPlaced = false;
        continue;
      }
      const offset = offsetOf(text, Number(arrow[2]), Number(arrow[3]));
      const start = originalOffset(edits.get(file) ?? [], offset);
      const place = { file, start };
      if (settle(diagnostic, place)) hasMoved = true;
      else failed.add(itemOf(place));
    }
    if (hasMoved) continue;
    if (!isPlaced) return true;
    for (const word of open) if (!failed.has(itemOf(word))) open.delete(word);
    return true;
  }
  return false;
};
