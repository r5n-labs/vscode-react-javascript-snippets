import {
  canBeLocal,
  itemStart,
  labelPlace,
  matchedValue,
  nameStart,
  pathStart,
} from './nameText';
import { expressionStart, type Range } from './statements';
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

type NamedTarget = {
  readonly symbol: Pick<BloodSymbol, 'name'>;
  readonly member: Pick<Member, 'name'> | undefined;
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
  /** Those that seem to mean something else. An error can show that one does. */
  readonly others: Set<Word>;
};

export const targetName = ({ symbol, member }: NamedTarget): string =>
  member?.name ?? lastPart(symbol.name);

/** `half: 1` and `half: u64` name a field, an argument or a variable. */
const isBeforeColon = (code: string, start: number): boolean =>
  /^\w+\s*:(?!:)/.test(code.slice(start, start + 200));

/**
 * Whether a word such as `count` in `Line { count }` names a field and a
 * variable at once. It gets a new name as `amount: count`.
 */
export const isShortLabel = (
  { member }: Pick<UseTarget, 'member'>,
  code: string,
  start: number,
): boolean =>
  member?.kind === 'field' &&
  code[nameStart(code, start) - 1] !== '.' &&
  !isBeforeColon(code, start);

const isAfterDot = (code: string, from: number): boolean =>
  code[from - 1] === '.' && code[from - 2] !== '.';

/** Whether a word names a field, as in `Line { count: 1 }` or in short. */
export const isLabel = (
  source: Source,
  start: number,
  table: SymbolTable,
): boolean => {
  const { code } = source;
  const isLong = isBeforeColon(code, start);
  // Labels can stand on lines of their own, without commas.
  const isShort =
    /(?:[{,]\s*|\n[ \t]*)$/.test(
      code.slice(0, nameStart(code, start)).slice(-200),
    ) && /^\w+(?:\s*[,}]|[ \t\r]*\n)/.test(code.slice(start, start + 200));
  const place = isLong || isShort ? labelPlace(source, start) : undefined;
  if (!place) return false;
  if (place._tag === 'Call') return isLong;
  if (place._tag === 'Variant' || /(?:^|\.)[A-Z]\w*$/.test(place.path)) {
    return true;
  }
  // After `if done {` the braces hold statements.
  const type = resolvePath(place.path, namespaceAt(code, start), table);
  return type?._tag === 'Symbol' && type.symbol.kind !== 'fn';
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
  if (member?.kind === 'field' && isLabel(source, start, table)) return 'Open';
  const from = pathStart(code, start);
  const isMember = isAfterDot(code, from);
  const path = code.slice(from, start + name.length).replaceAll('r#', '');
  const isDeclared =
    /\bfn\s+$/.test(code.slice(0, from).slice(-20)) &&
    code[start + name.length] !== '.';
  // An `impl` or a `layer` writes the operations of a trait or service again.
  if (isDeclared) return member?.kind === 'operation' ? 'Open' : 'Other';
  if (symbol.kind === 'fn' && !member && isBeforeColon(code, start)) {
    return 'Other';
  }
  const meaning = isMember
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
    if (isSame) return 'Named';
  }
  // In a pattern `Paid(at)` is `.Paid(at)`, whatever else has that name.
  if (member?.kind === 'variant' && path === name) return 'Open';
  if (meaning) return 'Other';
  // Of all definitions only a function of a type can follow a value.
  const owner = parentOf(symbol.name);
  const isMethod =
    symbol.kind === 'fn' &&
    (table.get(owner) !== undefined || owner.startsWith('std.'));
  if (!member && !isMethod) return 'Other';
  return isMember || path !== name ? 'Open' : 'Other';
};

/** A variant can have the name of a type, as in `Line(Line)`. */
const variantStarts = (source: Source, name: string): Set<number> =>
  new Set(
    findDeclarations(source)
      .filter(({ kind }) => kind === 'enum')
      .flatMap((declaration) => findMembers(source, declaration))
      .filter((member) => member.name === name)
      .map(({ at }) => at.start),
  );

/** Whether a word can be a pattern such as `Paid(at)`, without its dot. */
const canBePattern = (source: Source, { start, end }: Range): boolean => {
  const { code } = source;
  // `Op` in `Op.Exact` is always the type.
  const isBare =
    pathStart(code, start) === start &&
    code[start - 1] !== '.' &&
    code[end] !== '.';
  const hasValues = /^\s*\(/.test(code.slice(end, end + 200));
  return isBare && (hasValues || matchedValue(source, start) !== undefined);
};

/** All words with this name, in code only. The `r` of `r#type` is no word. */
export const findWords = (code: string, name: string): number[] =>
  Array.from(
    code.matchAll(new RegExp(`(?<!\\w)(?!r#[A-Za-z_])${name}(?!\\w)`, 'g')),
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
  const words: Words = { used: new Set(), open: new Set(), others: new Set() };
  const name = targetName(target);
  const variantsOf = new Map(
    target.member
      ? []
      : Array.from(files, ([file, { source }]) => [
          file,
          variantStarts(source, name),
        ]),
  );
  const isVariantToo = [...variantsOf.values()].some(({ size }) => size > 0);
  for (const [file, { source, table }] of files) {
    for (const start of findWords(source.code, name)) {
      if (variantsOf.get(file)?.has(start)) continue;
      const end = start + name.length;
      if (file === declared.file && end === declared.end) continue;
      const seems = usedAs(source, start, target, table);
      const isDoubtful = isVariantToo && canBePattern(source, { start, end });
      const use = seems === 'Named' && isDoubtful ? 'Open' : seems;
      const group = { Named: 'used', Open: 'open', Other: 'others' } as const;
      words[group[use]].add({
        file,
        start,
        isShortLabel: isShortLabel(target, source.code, start),
      });
    }
  }
  return words;
};

type Report = {
  readonly isDone: boolean;
  readonly diagnostics: readonly string[];
};

const readReport = (output: string): Report | undefined => {
  try {
    const { ok, diagnostics } = JSON.parse(output) as Readonly<
      Record<string, unknown>
    >;
    const isReport =
      typeof ok === 'boolean' &&
      Array.isArray(diagnostics) &&
      (ok || diagnostics.length > 0);
    return isReport ? { isDone: ok, diagnostics } : undefined;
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

/** Where the value before a dot starts. A call can stand on its own line. */
const valueStart = (code: string, dot: number): number | undefined => {
  const isCall = /^[a-z_]/.test(code.slice(dot + 1, dot + 2));
  const end = isCall ? code.slice(0, dot).trimEnd().length : dot;
  return expressionStart(code, end);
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
  const from = valueStart(code, start - 1);
  return from === undefined ? '.' : code.slice(from, start);
};

/** From a label in the pattern of an arm to what the arm gives. */
const TO_ARM =
  /^\w+[^{}]*\}[\s)}]*(?:(?:if\b|\|)(?:(?!=>)[^;])*)?=>\s*(\{\s*)?/;

/** The places at which the compiler can report a word. */
const reportedAt = (code: string, { start }: Word): (number | undefined)[] => {
  const label = /^\w+\s*:\s*/.exec(code.slice(start, start + 200));
  const path = pathStart(code, start);
  const arm = TO_ARM.exec(code.slice(start, start + 1000));
  const armStart = arm && start + arm[0].length;
  return [
    start,
    path,
    code[path - 1] === '.' ? path - 1 : undefined,
    code[start - 1] === '.' ? valueStart(code, start - 1) : undefined,
    label ? start + label[0].length : undefined,
    // The arm of a `catch` is reported, and not its pattern.
    armStart ?? undefined,
    armStart ? armStart - (arm?.[1]?.length ?? 0) : undefined,
  ];
};

/** Settling a word twice in the same way does not lead anywhere. */
const MAX_TRIES = 2;

type Failure = { readonly place: Word; readonly subject: string | undefined };

export type Settle = (
  /** Runs `blood check --json` with the changed text of some files. */
  check: (texts: ReadonlyMap<string, string>) => Promise<string | undefined>,
  limit: number,
) => Promise<boolean>;

/**
 * Settles the open words with the errors of the compiler. It reports one
 * error for each definition at a time, so this takes several rounds. A word
 * gets the new name on a guess, and is a use only when the compiler then
 * accepts the definition around it. A project without errors proves that all
 * uses are found. Words that stay open have an error around them, or one that
 * keeps the compiler from looking at them.
 *
 * Resolves to false when it stopped at the limit, and can then go on.
 */
export const settleByRenaming = (
  target: UseTarget,
  declared: { readonly file: string; readonly end: number },
  { used, open, others }: Words,
  sourceOf: (file: string) => Source | undefined,
): Settle => {
  const name = targetName(target);
  const fresh = /^[A-Z]/.test(name)
    ? 'BloodToolsRenamed'
    : 'blood_tools_renamed';
  // `.count`, `Dot`, or without quotes: `unbound_name: shop.half is not bound`.
  const namePattern = new RegExp(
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

  /** They have the new name, but the compiler has not accepted it yet. */
  const guessed = new Set<Word>();
  /** Those of them at which the compiler had reported the old name. */
  const reported = new Set<Word>();
  const tries = new Map<Word, number>();
  /**
   * The compiler says nothing about an item that depends on a refused `impl`
   * or `@derive`. This has the errors of that kind from the time when it last
   * reported an item: as long as no other comes, it checks the item.
   */
  const hidingAt = new Map<string, ReadonlySet<string>>();

  const triesOf = (word: Word): number => tries.get(word) ?? 0;
  const canTry = (word: Word): boolean => triesOf(word) < MAX_TRIES;
  // Only an exact place tells a function from a variable of the same name.
  const canGuess = ({ file, start }: Word): boolean =>
    target.member !== undefined || codeOf(file)[start - 1] === '.';

  const editsIn = (file: string): Edit[] =>
    [declaration, ...used, ...guessed]
      .filter((word) => word.file === file)
      .toSorted((a, b) => a.start - b.start)
      .map((word) => {
        const start = nameStart(codeOf(file), word.start);
        const end = word.start + name.length;
        const written = codeOf(file).slice(start, end);
        const text = word.isShortLabel ? `${fresh}: ${written}` : fresh;
        return { file, start, end, text };
      });

  const guess = (word: Word): void => {
    open.delete(word);
    others.delete(word);
    guessed.add(word);
    tries.set(word, triesOf(word) + 1);
  };

  const isIn = (item: string) => (word: Word) => itemOf(word) === item;
  const isAt =
    ({ file, start }: Word) =>
    (word: Word): boolean =>
      reportedAt(codeOf(file), word).includes(start);

  /** Takes back the guess that an error at a place is about. */
  const refute = (place: Word): boolean => {
    // The latest guess is the most doubtful.
    const near = [...guessed].filter(isIn(itemOf(place))).toReversed();
    const wrong =
      near.find(isAt(place)) ?? near.find(({ start }) => start >= place.start);
    if (!wrong) return false;
    guessed.delete(wrong);
    open.add(wrong);
    return true;
  };

  /** Gives the new name to the word that an error at a place is about. */
  const rename = (place: Word): boolean => {
    const item = itemOf(place);
    const near = [...open]
      .filter(isIn(item))
      .toSorted((a, b) => triesOf(a) - triesOf(b) || a.start - b.start);
    const exact = [...near, ...[...others].filter(isIn(item))].filter(
      isAt(place),
    );
    // For a pattern the compiler gives the place of the whole statement.
    const word =
      exact.length > 0
        ? exact.find(canTry)
        : near.find(
            (other) =>
              canTry(other) && canGuess(other) && other.start >= place.start,
          );
    if (!word) return false;
    guess(word);
    if (exact.length === 1) reported.add(word);
    const owner = ownerOf(word);
    if (owner === undefined) return true;
    for (const other of near) {
      const isAlike =
        other !== word &&
        triesOf(other) === 0 &&
        canGuess(other) &&
        ownerOf(other) === owner;
      if (isAlike) guess(other);
    }
    return true;
  };

  /** Settles the words in items that the compiler checked without an error. */
  const accept = (
    failed: ReadonlySet<string>,
    hiding: ReadonlySet<string>,
  ): void => {
    for (const word of [...guessed, ...open]) {
      const item = itemOf(word);
      if (failed.has(item)) continue;
      const before = hidingAt.get(item);
      const isChecked = [...hiding].every((error) => before?.has(error));
      if (!isChecked) continue;
      if (guessed.delete(word)) used.add(word);
      else open.delete(word);
    }
  };

  /**
   * The compiler stops at the first error of an item. When another one takes
   * the place of the error at a word, the new name was right there.
   */
  const acceptBefore = (place: Word): void => {
    const passed = [...guessed].filter(
      (word) =>
        reported.has(word) && isIn(itemOf(place))(word) && !isAt(place)(word),
    );
    for (const word of passed) {
      guessed.delete(word);
      used.add(word);
    }
  };

  const finish = (): true => {
    for (const word of guessed) open.add(word);
    guessed.clear();
    return true;
  };

  return async (check, limit) => {
    // The text cannot be sure of all forms that name a field or a variant.
    const isDoubtful = target.member !== undefined && others.size > 0;
    if (open.size + guessed.size === 0 && !isDoubtful) return true;
    for (let round = 0; round < limit; round += 1) {
      const files = new Set(
        [declaration, ...used, ...guessed].map(({ file }) => file),
      );
      const edits = new Map([...files].map((file) => [file, editsIn(file)]));
      const texts = new Map(
        [...edits].map(([file, changes]) => [
          file,
          applyEdits(sourceOf(file)?.text ?? '', changes),
        ]),
      );
      const report = readReport((await check(texts)) ?? '');
      if (!report) return finish();
      if (report.isDone) {
        for (const word of guessed) used.add(word);
        guessed.clear();
        open.clear();
        return true;
      }

      const errors: Failure[] = [];
      const failed = new Set<string>();
      const hiding = new Set<string>();
      for (const diagnostic of report.diagnostics) {
        const [headline = ''] = diagnostic.split('\n', 1);
        const at = /(?:\n\s*--> |\(in )([^\n]+?):(\d+):(\d+)/.exec(diagnostic);
        const file = at?.[1] ?? '';
        const text = texts.get(file) ?? sourceOf(file)?.text;
        const isPlaced = at !== null && text !== undefined;
        const isCheck = isPlaced && headline.startsWith('[check]');
        if (!isCheck) hiding.add(headline);
        if (!isPlaced) continue;
        const offset = offsetOf(text, Number(at[2]), Number(at[3]));
        const start = originalOffset(edits.get(file) ?? [], offset);
        const place = { file, start };
        failed.add(itemOf(place));
        const error = { place, subject: namePattern.exec(headline)?.[1] };
        errors.push(error);
        if (!isCheck) continue;
        hidingAt.set(itemOf(place), hiding);
        if (error.subject !== fresh) acceptBefore(place);
      }
      accept(failed, hiding);

      const named = errors.filter(({ subject }) => subject !== undefined);
      const unsettled = named.filter(
        ({ place, subject }) =>
          !(subject === fresh && refute(place)) && !rename(place),
      );
      if (unsettled.length < named.length) continue;
      finish();
      for (const { place, subject } of unsettled) {
        const isKnown = [...open].some(isIn(itemOf(place)));
        // A use in a form that the text does not show.
        if (subject === name && !isKnown) open.add(place);
      }
      return true;
    }
    return false;
  };
};
