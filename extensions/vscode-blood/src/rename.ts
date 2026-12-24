/**
 * Rename Symbol. The compiler decides everything: the new name goes into a
 * private copy of the project, and the edit is offered only when Blood accepts
 * the copy and every definition in it still means the same.
 */

import { basename, join } from 'node:path';

import {
  CancellationTokenSource,
  languages,
  ProgressLocation,
  Range,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  type CancellationToken,
  type Position,
  type TextDocument,
} from 'vscode';

import { createMirror, projectPath, type Mirror } from './mirror';
import type { Found, NameContext, NameLookup } from './nameLookup';
import {
  findVariable,
  isShortField,
  type LocalVariable,
} from './localVariables';
import { nameStart } from './nameText';
import { parseCheck, parseDefinitions, parseUsers } from './renameAnswers';
import {
  applyEdits,
  changedDefinitions,
  freshName,
  offsetAt,
  originalOffset,
  textsWith,
  type Definition,
  type Meaning,
  type Place,
  type RenameResult,
  type Sources,
  type Stopped,
  type TextEdit,
} from './renameParts';
import { renameVariable, type VariableCompiler } from './renameVariable';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import {
  derivedTraits,
  findDeclarations,
  findMembers,
  lastPart,
  parentOf,
  PRELUDE,
  resolvePath,
  SCALARS,
  type BloodSymbol,
  type Member,
  type SymbolTable,
} from './symbols';
import type { Source } from './typedHoles';
import { namespaceAt } from './typeText';
import { findWords, isShortLabel, targetName } from './uses';
import type { FindUses } from './useSearch';

const TIMEOUT_MS = 120_000;
/** Each check reports one forgotten place per definition. */
const MAX_CHECKS = 40;

export type RenameTarget = {
  /** The declaration, or the one that lists the member. */
  readonly symbol: Pick<BloodSymbol, 'name' | 'kind'>;
  readonly member: Pick<Member, 'name' | 'kind'> | undefined;
  readonly declared: Place;
};

/** Questions about a private copy of the project. */
export type RenameCompiler = Pick<VariableCompiler, 'check'> & {
  /** What the last checked copy means, and who uses the symbol there. */
  readonly meaning: (
    symbol: string,
  ) => Promise<({ readonly _tag: 'Known' } & Meaning) | Stopped>;
};

const lineAt = (text: string, offset: number): number =>
  text.slice(0, offset).split('\n').length;

/** Line starts as VS Code counts them: there a lone CR ends a line too. */
const lineStarts = (text: string): number[] => [
  0,
  ...Array.from(
    text.matchAll(/\r\n?|\n/g),
    ({ 0: lineBreak, index }) => index + lineBreak.length,
  ),
];

/**
 * VS Code gives an open file one kind of line break, so an offset in the file
 * and one in the document can differ. Lines and characters are the same.
 */
export const positionIn = (
  text: string,
  offset: number,
): Pick<Position, 'line' | 'character'> => {
  const starts = lineStarts(text);
  const line = starts.findLastIndex((start) => start <= offset);
  return { line, character: offset - (starts[line] ?? 0) };
};

export const offsetIn = (
  text: string,
  { line, character }: Pick<Position, 'line' | 'character'>,
): number => (lineStarts(text)[line] ?? text.length) + character;

const isSameText = (a: string, b: string): boolean =>
  a.replaceAll(/\r\n?/g, '\n') === b.replaceAll(/\r\n?/g, '\n');

const refuse = (reason: string): RenameResult => ({ _tag: 'Refused', reason });

/**
 * Derived code that never shows a name to anybody. `Json` is not one of them:
 * it writes no name of a type, but its errors do.
 */
const NAMELESS_TRAITS = new Set(
  'Eq Ord Hash Default Clone Copy Discard Storable Portable Shareable'.split(
    ' ',
  ),
);

const RESERVED = new Set([
  ...Object.keys(PRELUDE),
  ...SCALARS,
  'str',
  'std',
  'Self',
]);

const isInPackage = (file: string): boolean => file.startsWith('.blood/');

const isManifest = (file: string): boolean =>
  ['package.blood', 'workspace.blood'].includes(basename(file));

/** The full name of the declaration around an offset. */
const declarationAt = (source: Source, offset: number) =>
  findDeclarations(source).find(
    ({ start, name, body }) =>
      start <= offset && offset < (body?.end ?? name.end),
  );

const isOperationDeclared = (sources: Sources, name: string): boolean =>
  [...sources.values()].some(({ code }) =>
    new RegExp(`\\bfn\\s+(?:r#)?(?:[\\w.]+\\.)?${name}(?!\\w)`).test(code),
  );

/**
 * A place where a word without a dot can be a pattern. Blood reads it as a
 * variant if the type has one, and else as a new variable that fits always, so
 * neither an error nor a hash tells one from the other.
 */
const barePattern = (
  sources: Sources,
  name: string,
  table: SymbolTable,
): string | undefined => {
  for (const [file, source] of sources) {
    const { code, text } = source;
    if (isInPackage(file)) continue;
    const start = findWords(code, name).find((at) => {
      const before = code.slice(0, at).replace(/r#$/, '').trimEnd();
      const after = code.slice(at + name.length);
      if (before.endsWith('.') || /^\s*(?:\.|:)/.test(after)) return false;
      const kind = declarationAt(source, at)?.kind;
      if (kind !== undefined && kind !== 'fn' && kind !== 'layer') return false;
      const isPattern =
        /\b(?:is|let)$/.test(before) ||
        /^\s*(?:\([^()]*\)|\{[^{}]*\})?\s*(?:=>|\||if\b)/.test(after);
      return isPattern || !resolvePath(name, namespaceAt(code, at), table);
    });
    if (start !== undefined) return `${file}:${lineAt(text, start)}`;
  }
  return undefined;
};

const isSamePlace = (a: Place, b: Place): boolean =>
  a.file === b.file && a.start === b.start;

const notSelected = ({ symbol, member }: RenameTarget): string => {
  const name = member ? `${symbol.name}.${member.name}` : symbol.name;
  return `The selected word is not \`${name}\`, so it is not clear what to rename.`;
};

/** The manifest that starts the program at a function with this name. */
const entryWith = (
  name: string,
  sources: Sources,
): { readonly file: string; readonly entry: string } | undefined => {
  for (const [file, { code, text }] of sources) {
    if (isInPackage(file) || !isManifest(file)) continue;
    for (const { 0: label, index } of code.matchAll(/\bentry\s*:\s*(?=")/g)) {
      const entry = /^"([^"]*)"/.exec(text.slice(index + label.length))?.[1];
      // `@derive(cli.Command) fn resize` starts at `Command_for_resize`.
      const isNamed = [entry, entry?.replace(/\w+_for_/, '')].some((path) =>
        `${path}.`.startsWith(`${name}.`),
      );
      if (entry && isNamed) return { file, entry };
    }
  }
  return undefined;
};

/** Why a declaration cannot be renamed at all from the selected word. */
export const whyFixed = (
  target: RenameTarget,
  selected: Place,
  sources: Sources,
): string | undefined => {
  const { symbol, member, declared } = target;
  const source = sources.get(declared.file);
  if (!source || isInPackage(declared.file)) {
    return `\`${symbol.name}\` does not belong to this project.`;
  }
  if (!member && lastPart(symbol.name) === 'main') {
    return 'Blood starts programs at `main`, so it keeps its name.';
  }
  const entry = member ? undefined : entryWith(symbol.name, sources);
  if (entry) {
    return `The program starts at \`${entry.entry}\`, and Blood does not check that name in ${entry.file}. Write the new name there first.`;
  }
  if (member?.kind === 'field' && symbol.kind === 'variant') {
    return 'Fields inside a variant cannot be renamed.';
  }
  // The lookup takes an operation in an `impl` for a function with its name,
  // and one in a `layer` for a member of the layer.
  const code = sources.get(selected.file)?.code ?? '';
  const name = targetName(target);
  const isInImpl =
    member?.kind !== 'operation' &&
    !isSamePlace(selected, declared) &&
    /\bfn\s+(?:r#)?$/.test(code.slice(0, selected.start)) &&
    code[selected.start + name.length] !== '.';
  if (isInImpl || (member && symbol.kind === 'layer')) {
    return `Rename \`${name}\` where its trait or service declares it.`;
  }

  const declaration = declarationAt(source, declared.start);
  const header =
    declaration && source.code.slice(declaration.start, declaration.name.start);
  if (member?.kind === 'operation' && /\bextern\b/.test(header ?? '')) {
    return `\`${member.name}\` is the name of a function outside Blood.`;
  }
  return undefined;
};

/** Why the new name cannot work, as far as the names alone tell. */
export const whyNotName = (
  target: RenameTarget,
  newName: string,
  sources: Sources,
  table: SymbolTable,
): string | undefined => {
  const { symbol, member } = target;
  if (!/^[A-Za-z_]\w*$/.test(newName) || newName === '_') {
    return `\`${newName}\` is not a name in Blood.`;
  }
  if (newName === targetName(target)) return 'This is already the name.';
  const taken = `\`${newName}\` is already taken`;

  if (!member) {
    const parent = parentOf(symbol.name);
    // Methods stand below a type, where the short names of `std` do not count.
    const owner = table.get(parent);
    if (!owner && RESERVED.has(newName)) {
      return `\`${newName}\` is a name of the standard library.`;
    }
    if (newName === 'main') return '`main` is where Blood starts programs.';
    const full = parent === '' ? newName : `${parent}.${newName}`;
    if (table.get(full) || table.namespacesIn(parent).includes(newName)) {
      return `${taken} by \`${full}\`.`;
    }
    // A type parameter with the new name would hide the type in its own
    // declaration, where the hash changes with the name anyway.
    const source = sources.get(target.declared.file);
    const own = source && declarationAt(source, target.declared.start);
    const isHidden =
      own?.body !== undefined &&
      own.kind !== 'fn' &&
      findWords(source?.code.slice(own.start, own.body.end) ?? '', newName)
        .length > 0;
    if (isHidden) return `${taken} in the declaration of \`${symbol.name}\`.`;
    if (!owner) return undefined;
  }

  const owner = member ? symbol.name : parentOf(symbol.name);
  if (table.get(`${owner}.${newName}`)) {
    return `${taken} by \`${owner}.${newName}\`.`;
  }
  const hasMember = [...sources.values()].some((source) =>
    findDeclarations(source)
      .filter(({ fullName }) => fullName === owner)
      .some((declaration) =>
        findMembers(source, declaration).some(({ name }) => name === newName),
      ),
  );
  if (hasMember) return `${taken} in \`${owner}\`.`;
  if (member?.kind === 'variant') {
    const old = barePattern(sources, member.name, table);
    if (old !== undefined) {
      return `\`${member.name}\` has no dot in ${old}, so it can be a variable. Write \`.${member.name}\` there first.`;
    }
    const other = barePattern(sources, newName, table);
    if (other !== undefined) {
      return `${taken} by a variable in ${other}.`;
    }
  }
  // Which `x.name()` wins depends on the type of `x`. The hashes do not tell
  // that inside an `impl`, so the name must be new.
  const isMethod =
    member?.kind === 'operation' &&
    (isOperationDeclared(sources, newName) ||
      table.ofKind('fn').some(({ name }) => lastPart(name) === newName));
  return isMethod ? `${taken} by another function.` : undefined;
};

const editAt = (
  { code, text }: Source,
  start: number,
  target: RenameTarget,
  newName: string,
): TextEdit => {
  const end = start + targetName(target).length;
  const from = nameStart(code, start);
  const added = isShortLabel(target, code, start)
    ? `: ${text.slice(from, end)}`
    : '';
  return { start: from, end, text: `${newName}${added}` };
};

/** Places by file and offset, so that each counts once. */
type Places = ReadonlyMap<string, ReadonlySet<number>>;

const withPlace = (places: Places, { file, start }: Place): Places =>
  new Map(places).set(file, new Set(places.get(file)).add(start));

const hasPlace = (places: Places, { file, start }: Place): boolean =>
  places.get(file)?.has(start) ?? false;

const editsFor = (
  places: Places,
  sources: Sources,
  target: RenameTarget,
  newName: string,
): Map<string, TextEdit[]> =>
  new Map(
    [...places].flatMap(([file, starts]) => {
      const source = sources.get(file);
      if (!source) return [];
      const edits = [...starts]
        .toSorted((a, b) => a - b)
        .map((start) => editAt(source, start, target, newName));
      return [[file, edits] as const];
    }),
  );

/** The names that an error is about, without the ones it only suggests. */
const isAbout = (message: string, name: string): boolean => {
  const [subject = ''] = message.split(/; did you mean|: it has |: use one /);
  const named = subject.matchAll(/`([^`]*)`|(?:_field|_name): ([\w.]+)/g);
  return Array.from(named, ([, ...names]) => names.join('')).some(
    (text) => findWords(text, name).length > 0,
  );
};

/** The words with the name around an error, the most likely one first. */
const wordsNear = (
  { code, units }: Source,
  offset: number,
  target: RenameTarget,
): number[] => {
  const name = targetName(target);
  // Fields can stand without a dot, the other members cannot.
  const needsDot = target.member && target.member.kind !== 'field';
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  const { start, end } = unit ?? { start: 0, end: code.length };
  const words = findWords(code.slice(start, end), name)
    .map((at) => start + at)
    .filter(
      (at) => !needsDot || /(?:\.|\bfn)\s*(?:r#)?$/.test(code.slice(start, at)),
    );
  // The value of a field is reported, not its label.
  const label = /(\w+)\s*:\s*$/.exec(code.slice(start, offset));
  const labelAt = label ? start + label.index : -1;
  return [
    ...words.filter((at) => at === labelAt),
    ...words.filter((at) => at >= offset),
    ...words.filter((at) => at < offset && at !== labelAt),
  ];
};

/** `fn Line.total` carries the name of its type. */
const placesInNames = (sources: Sources, target: RenameTarget): Place[] => {
  const { symbol, member } = target;
  if (member) return [];
  const name = lastPart(symbol.name);
  return [...sources].flatMap(([file, source]) =>
    findDeclarations(source).flatMap(({ fullName, name: at }) => {
      if (!fullName.startsWith(`${symbol.name}.`)) return [];
      const below = fullName.slice(symbol.name.length + 1).length + 1;
      const start = at.end - below - name.length;
      const isWritten =
        start >= at.start &&
        source.code.slice(start, start + name.length) === name;
      return isWritten ? [{ file, start }] : [];
    }),
  );
};

/** What the search for the uses found. */
export type Uses = {
  readonly used: readonly Place[];
  /** Words for which the compiler gave no answer. */
  readonly open: readonly Place[];
  readonly isFinished: boolean;
};

/** A place that nobody could settle may keep the old name by mistake. */
const whyUnsettled = (
  target: RenameTarget,
  { open: [open, ...more], isFinished }: Uses,
  sources: Sources,
): string | undefined => {
  const name = targetName(target);
  if (open) {
    const line = lineAt(sources.get(open.file)?.text ?? '', open.start);
    const rest = more.length === 0 ? '' : ` and ${more.length} more`;
    return `It is not clear whether \`${name}\` means the same in ${open.file}:${line}${rest}.`;
  }
  return isFinished
    ? undefined
    : `The search for the uses of \`${name}\` did not finish.`;
};

type Proven =
  | { readonly _tag: 'Proven'; readonly places: Places }
  | Exclude<RenameResult, { readonly _tag: 'Renamed' }>;

/**
 * Finds all places with a name that exists nowhere else. No other definition
 * and no variable can stand in for it, so Blood accepts it exactly at the
 * places that mean the target, and reports a place that still has the old one.
 */
const findPlaces = async (
  target: RenameTarget,
  uses: readonly Place[],
  sources: Sources,
  compiler: RenameCompiler,
): Promise<Proven> => {
  const name = targetName(target);
  const fresh = freshName(name, sources);
  const isWord = ({ file, start }: Place): boolean => {
    const code = sources.get(file)?.code ?? '';
    return !isInPackage(file) && findWords(code, name).includes(start);
  };
  let places: Places = [
    target.declared,
    ...uses,
    ...placesInNames(sources, target),
  ]
    .filter(isWord)
    .reduce(withPlace, new Map() as Places);
  let excluded: Places = new Map();
  let message = '';

  for (let count = 0; count < MAX_CHECKS; count += 1) {
    const edits = editsFor(places, sources, target, fresh);
    const checked = await compiler.check(textsWith(sources, edits));
    if (checked._tag === 'Passed') return { _tag: 'Proven', places };
    if (checked._tag === 'Cancelled') return checked;
    if (checked._tag === 'Failed') {
      return { _tag: 'Refused', reason: checked.message };
    }

    message = checked.message.replaceAll(fresh, name);
    const before = places;
    for (const error of checked.errors) {
      const source = sources.get(error.file);
      if (!source || isInPackage(error.file)) continue;
      const own = edits.get(error.file) ?? [];
      const changed = applyEdits(source.text, own);
      const offset = originalOffset(offsetAt(changed, error), own);
      const near = wordsNear(source, offset, target).map((start) => ({
        file: error.file,
        start,
      }));
      const isForgotten =
        isAbout(error.message, name) ||
        /\bmissing/.test(`${error.message} ${error.code}`);
      if (isForgotten) {
        const next = near.find(
          (place) => !hasPlace(places, place) && !hasPlace(excluded, place),
        );
        if (next) places = withPlace(places, next);
        continue;
      }
      if (!isAbout(error.message, fresh)) continue;
      const wrong = near.find((place) => hasPlace(before, place));
      if (!wrong || isSamePlace(wrong, target.declared)) continue;
      excluded = withPlace(excluded, wrong);
      const starts = new Set(places.get(wrong.file));
      starts.delete(wrong.start);
      places = new Map(places).set(wrong.file, starts);
    }
    if (places === before) break;
  }
  return {
    _tag: 'Refused',
    reason: `Not all uses of \`${name}\` could be found. Blood says: ${message}`,
  };
};

/**
 * Derived traits that can print or read the name, such as `cli.Command`, which
 * makes a command of it. The hashes are silent about derived code.
 */
const outputWith = (declared: Place, sources: Sources): string[] => {
  const source = sources.get(declared.file);
  const declaration = source && declarationAt(source, declared.start);
  if (!declaration) return [];
  return derivedTraits(source, declaration)
    .map(lastPart)
    .filter((trait) => !NAMELESS_TRAITS.has(trait));
};

/**
 * Files with the old name in which Blood reads nothing, such as those that
 * `package.blood` lists in `unloaded`. No error tells about a use in them.
 */
const notLoadedWith = (
  name: string,
  sources: Sources,
  definitions: readonly Definition[],
): string[] => {
  const loaded = new Set(definitions.map(({ file }) => file));
  return [...sources]
    .filter(
      ([file, { code }]) =>
        !loaded.has(file) &&
        !isInPackage(file) &&
        !isManifest(file) &&
        findWords(code, name).length > 0,
    )
    .map(([file]) => file);
};

/**
 * Whether the hash of a definition may change, because the name itself is a
 * part of it. Everywhere else a new hash means that a name now stands for
 * something else, such as a local variable.
 */
const canChange = (
  target: RenameTarget,
  places: Places,
  sources: Sources,
): ((definition: Definition) => boolean) => {
  const { symbol, member } = target;
  const isType = !['fn', 'const'].includes(symbol.kind);
  const named = new Set<string>();
  const others = new Set<string>();
  for (const [file, starts] of member ? places : []) {
    const source = sources.get(file);
    if (!source) continue;
    for (const start of starts) {
      // Calls of an operation do not carry its name, its declarations do.
      const isCall =
        member?.kind === 'operation' &&
        !/\bfn\s+(?:r#)?$/.test(source.code.slice(0, start));
      if (isCall) continue;
      const declaration = declarationAt(source, start);
      if (declaration) named.add(declaration.fullName);
      else others.add(file);
    }
  }
  const declared = new Set(
    [...sources.values()].flatMap((source) =>
      findDeclarations(source).map(({ fullName }) => fullName),
    ),
  );
  return ({ name, file }) => {
    if (isType && name === symbol.name) return true;
    // Tests and `impl` blocks have names that are not in the source.
    return declared.has(name) ? named.has(name) : others.has(file);
  };
};

const isEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/** Renames in a copy of the project and compares what the copy means. */
export const renameSymbol = async (
  target: RenameTarget,
  newName: string,
  {
    selected,
    findUses,
    sources,
    table,
    compiler,
  }: {
    /** The word that the user wants to rename. */
    readonly selected: Place;
    /** Asked only when nothing else speaks against the new name. */
    readonly findUses: () => Promise<Uses | undefined>;
    readonly sources: Sources;
    readonly table: SymbolTable;
    readonly compiler: RenameCompiler;
  },
): Promise<RenameResult> => {
  const reason =
    whyFixed(target, selected, sources) ??
    whyNotName(target, newName, sources, table);
  if (reason !== undefined) return refuse(reason);

  const original = await compiler.check(textsWith(sources, new Map()));
  if (original._tag === 'Cancelled') return original;
  if (original._tag !== 'Passed') {
    return refuse(
      `Blood can only check a new name in a project without errors. ${original.message}`,
    );
  }
  const before = await compiler.meaning(target.symbol.name);
  if (before._tag === 'Cancelled') return before;
  if (before._tag === 'Failed') return refuse(before.message);

  const uses = await findUses();
  if (!uses) return { _tag: 'Cancelled' };
  const unsettled = whyUnsettled(target, uses, sources);
  if (unsettled !== undefined) return refuse(unsettled);
  const proven = await findPlaces(target, uses.used, sources, compiler);
  if (proven._tag !== 'Proven') return proven;
  // Otherwise the lookup took the word for something else with its name.
  if (!hasPlace(proven.places, selected)) return refuse(notSelected(target));

  const edits = editsFor(proven.places, sources, target, newName);
  const checked = await compiler.check(textsWith(sources, edits));
  if (checked._tag === 'Cancelled') return checked;
  if (checked._tag !== 'Passed') {
    return refuse(`\`${newName}\` does not work here. ${checked.message}`);
  }
  const parent = parentOf(target.symbol.name);
  const renamed = parent === '' ? newName : `${parent}.${newName}`;
  const after = await compiler.meaning(
    target.member ? target.symbol.name : renamed,
  );
  if (after._tag === 'Cancelled') return after;
  if (after._tag === 'Failed') return refuse(after.message);

  const changed = changedDefinitions(before.definitions, after.definitions);
  const isAllowed = canChange(target, proven.places, sources);
  const wrong = changed.find((definition) => !isAllowed(definition));
  const isSame =
    before.definitions.length === after.definitions.length &&
    isEqual(before.users, after.users);
  if (wrong || !isSame) {
    const where = wrong ? `\`${wrong.name}\`` : 'The project';
    return refuse(
      `${where} would still compile but mean something else, because \`${newName}\` has another meaning there.`,
    );
  }
  return {
    _tag: 'Renamed',
    edits,
    changedOutput: outputWith(target.declared, sources),
    notLoaded: notLoadedWith(targetName(target), sources, before.definitions),
  };
};

/** Selects everything that the project declares, and its impls and tests. */
export const patternsFor = (sources: Sources): string[] => {
  const names = [...sources]
    .filter(([file]) => !isInPackage(file))
    .flatMap(([, source]) =>
      findDeclarations(source).map(({ fullName }) => fullName),
    );
  // Without a namespace, or in one that the library has too, only everything
  // is sure to include the impls and tests.
  const isShared = names.some((name) =>
    /^(?:(?:std|bind|cli|ws)\.|\w+$)/.test(name),
  );
  return isShared
    ? ['*']
    : [...new Set(names.map((name) => `${name.split('.')[0]}.*`))];
};

const createCompiler = (
  session: BloodSession,
  mirror: Mirror,
  database: string,
  sources: Sources,
  signal: AbortSignal,
): RenameCompiler & VariableCompiler => {
  const run = async (
    args: readonly string[],
  ): Promise<
    | { readonly _tag: 'Exited'; readonly stdout: string; stderr: string }
    | Stopped
  > => {
    const result = await session.run(
      mirror.folder,
      [...args, '--json', '--db', database],
      { signal, timeoutMs: TIMEOUT_MS },
    );
    switch (result._tag) {
      case 'Exited':
      case 'Cancelled':
        return result;
      case 'TimedOut':
        return { _tag: 'Failed', message: 'Blood took too long to answer.' };
      case 'SpawnFailed':
        return { _tag: 'Failed', message: result.message };
    }
  };
  const definitions: VariableCompiler['definitions'] = async () => {
    const shown = await run(['show', ...patternsFor(sources)]);
    if (shown._tag !== 'Exited') return shown;
    const found = parseDefinitions(shown.stdout);
    return found
      ? { _tag: 'Known', definitions: found }
      : {
          _tag: 'Failed',
          message:
            'Blood did not say what the project means, so the new name cannot be compared.',
        };
  };
  return {
    definitions,
    check: async (texts) => {
      if (signal.aborted) return { _tag: 'Cancelled' };
      const files = await mirror.update(texts);
      if (!files) {
        return { _tag: 'Failed', message: 'The project is too big to copy.' };
      }
      const result = await run(['check', '--all-errors']);
      const changed = new Set(
        [...texts.keys()].filter(
          (file) => texts.get(file) !== sources.get(file)?.text,
        ),
      );
      return result._tag === 'Exited'
        ? parseCheck(result.stdout, result.stderr, changed)
        : result;
    },
    meaning: async (symbol) => {
      const shown = await definitions();
      if (shown._tag === 'Cancelled') return shown;
      const used = await run(['show', '--callers', '--kind', 'all', symbol]);
      if (used._tag !== 'Exited') return used;
      const users = parseUsers(used.stdout);
      if (!users) {
        return {
          _tag: 'Failed',
          message: `Blood does not know \`${symbol}\`. Files that \`package.blood\` lists in \`unloaded\` cannot be checked.`,
        };
      }
      return shown._tag === 'Known' ? { ...shown, users } : shown;
    },
  };
};

export type RenameParts = {
  readonly session: BloodSession;
  /** Holds the private copies. */
  readonly storage: Uri;
  readonly lookup: Pick<NameLookup, 'contextOf' | 'find' | 'projectOf'>;
  readonly findUses: FindUses;
  /** Whether `blood lsp` renames in this document itself. */
  readonly isOffered: (document: TextDocument) => boolean;
};

type Asked = {
  readonly root: string;
  readonly table: SymbolTable;
  readonly sources: Sources;
  /** The word that the user wants to rename. */
  readonly selected: Place;
} & (
  | { readonly _tag: 'Variable'; readonly variable: LocalVariable }
  | {
      readonly _tag: 'Declaration';
      readonly context: NameContext;
      readonly found: Found;
      readonly target: RenameTarget;
    }
);

const UNKNOWN =
  'Only functions, types, fields, variables and other names of the project can be renamed, and it must be clear which one this is.';

const BUSY =
  'Another rename in this project is not finished yet. Rename again when it is.';
/** Quick renames, such as those of variables, show no notification. */
const QUIET_MS = 1000;

const WORD = /[A-Za-z_]\w*/;

/** VS Code itself has no way to stop a rename: Escape does nothing then. */
const offerCancel = (
  title: string,
  work: Promise<unknown>,
  stop: () => void,
): void => {
  const done = work.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer),
  );
  const timer = setTimeout(() => {
    void window.withProgress(
      { location: ProgressLocation.Notification, title, cancellable: true },
      (_progress, token) => {
        token.onCancellationRequested(stop);
        return done;
      },
    );
  }, QUIET_MS);
};

export const registerRename = ({
  session,
  storage,
  lookup,
  findUses,
  isOffered,
}: RenameParts): { readonly dispose: () => Promise<void> } => {
  const lifetime = new AbortController();
  const mirrors = new Map<string, Mirror>();
  const folderOf = (root: string): string =>
    databaseFolder(storage.fsPath, root, 'rename');
  const mirrorOf = (root: string): Mirror => {
    const mirror =
      mirrors.get(root) ?? createMirror(root, join(folderOf(root), 'project'));
    mirrors.set(root, mirror);
    return mirror;
  };

  /** The last rename of each project; an aborted one is over soon. */
  const running = new Map<string, AbortSignal>();
  const isBusy = (root: string): boolean =>
    running.get(root)?.aborted === false;
  const turns = new Map<string, Promise<unknown>>();
  /** Runs one rename after another: they share the copy of the project. */
  const inTurn = <Answer>(
    root: string,
    task: () => Promise<Answer>,
  ): Promise<Answer> => {
    const turn = (turns.get(root) ?? Promise.resolve()).then(task);
    // A failed rename must not block the later ones.
    turns.set(
      root,
      turn.catch(() => undefined),
    );
    return turn;
  };

  const readSources = async (root: string): Promise<Sources | undefined> => {
    const project = await lookup.projectOf(root);
    return (
      project &&
      new Map(
        project.files.flatMap((file) => {
          const source = project.sourceOf(file);
          return source ? [[file, source] as const] : [];
        }),
      )
    );
  };

  const askedAt = async (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<Asked | undefined> => {
    const context = await lookup.contextOf(document);
    if (context?.root === undefined) return undefined;
    const { root, table } = context;
    const sources = await readSources(root);
    const word = document.getWordRangeAtPosition(position, WORD);
    if (!sources || !word || token.isCancellationRequested) return undefined;
    const file = projectPath(root, document.uri.fsPath);
    const source = sources.get(file);
    const start = offsetIn(source?.text ?? '', word.start);
    const project = { root, table, sources, selected: { file, start } };

    // A variable hides everything else with its name.
    const name = /^\w+/.exec(source?.code.slice(start) ?? '')?.[0];
    const variable = source && name && findVariable(source, start, name);
    if (variable && !isShortField(source, start, table)) {
      return { _tag: 'Variable', ...project, variable };
    }
    const found = await lookup.find(
      context,
      document.offsetAt(position),
      token,
    );
    if (found) {
      const target = asTarget(found, root);
      return { _tag: 'Declaration', ...project, context, found, target };
    }
    return variable ? { _tag: 'Variable', ...project, variable } : undefined;
  };

  const renameAsked = (
    asked: Asked,
    newName: string,
    token: CancellationToken,
    signal: AbortSignal,
  ): Promise<RenameResult> => {
    const { root, table, sources, selected } = asked;
    const compiler = createCompiler(
      session,
      mirrorOf(root),
      join(folderOf(root), 'store'),
      sources,
      signal,
    );
    if (asked._tag === 'Variable') {
      const { variable } = asked;
      return renameVariable(variable, newName, {
        file: selected.file,
        selected: selected.start,
        sources,
        table,
        compiler,
        // `@derive(cli.Command) fn resize(width: u64)` makes an option of it.
        changedOutput: variable.isParameter
          ? outputWith(selected, sources)
          : [],
      });
    }
    const { context, found, target } = asked;
    return renameSymbol(target, newName, {
      selected,
      findUses: async () => {
        const uses = await findUses(context, found, token);
        // A search that was stopped leaves its places open.
        if (signal.aborted) return undefined;
        return {
          used: [...(uses?.used ?? [])],
          open: [...(uses?.open ?? [])],
          isFinished: uses?.isFinished ?? false,
        };
      },
      sources,
      table,
      compiler,
    });
  };

  const renameAt = async (
    document: TextDocument,
    position: Position,
    newName: string,
    token: CancellationToken,
    signal: AbortSignal,
  ): Promise<WorkspaceEdit | undefined> => {
    const asked = await askedAt(document, position, token);
    if (signal.aborted) return undefined;
    if (!asked) throw new Error(UNKNOWN);
    const { root, sources } = asked;
    // The edits of the other one would make this question out of date.
    if (isBusy(root)) throw new Error(BUSY);
    running.set(root, signal);
    const result = await inTurn(root, () =>
      renameAsked(asked, newName, token, signal),
    ).finally(() => {
      if (running.get(root) === signal) running.delete(root);
    });
    if (result._tag === 'Cancelled' || signal.aborted) return undefined;
    if (result._tag === 'Refused') throw new Error(result.reason);

    const current = await readSources(root);
    const isStale =
      current?.size !== sources.size ||
      [...sources].some(([file, { text }]) => current.get(file)?.text !== text);
    const edit = isStale
      ? undefined
      : await workspaceEdit(root, result.edits, sources);
    if (signal.aborted) return undefined;
    if (!edit) {
      throw new Error('The project changed meanwhile. Rename it again.');
    }
    reportUnproven(asked, result);
    return edit;
  };

  const provider = languages.registerRenameProvider(
    { language: 'blood', scheme: 'file' },
    {
      prepareRename: async (document, position, token) => {
        if (isOffered(document)) return undefined;
        const range = document.getWordRangeAtPosition(position, WORD);
        const asked = range && (await askedAt(document, position, token));
        if (token.isCancellationRequested) return undefined;
        if (!asked) throw new Error(UNKNOWN);
        if (isBusy(asked.root)) throw new Error(BUSY);
        const reason =
          asked._tag === 'Variable'
            ? undefined
            : whyFixed(asked.target, asked.selected, asked.sources);
        if (reason !== undefined) throw new Error(reason);
        return range;
      },
      provideRenameEdits: async (document, position, newName, token) => {
        if (isOffered(document)) return undefined;
        const source = new CancellationTokenSource();
        const controller = new AbortController();
        const stop = (): void => {
          controller.abort();
          source.cancel();
        };
        const listener = token.onCancellationRequested(stop);
        const signal = AbortSignal.any([controller.signal, lifetime.signal]);
        const work = renameAt(
          document,
          position,
          newName,
          source.token,
          signal,
        );
        let isStopped = false;
        offerCancel(`Renaming to ${newName}`, work, () => {
          isStopped = true;
          stop();
        });
        try {
          const edit = await work;
          // Without a reason VS Code would say "No result."
          if (isStopped) throw new Error('The rename was stopped.');
          return edit;
        } finally {
          listener.dispose();
          source.dispose();
        }
      },
    },
  );

  return {
    // A copy of the sources must not stay behind.
    dispose: async () => {
      provider.dispose();
      lifetime.abort();
      await Promise.all(turns.values());
      await Promise.all([...mirrors.values()].map(({ remove }) => remove()));
    },
  };
};

const asTarget = (
  { symbol, declaration, member, uri }: Found,
  root: string,
): RenameTarget => ({
  symbol,
  member,
  declared: {
    file: projectPath(root, uri.fsPath),
    start:
      (member?.at.end ?? declaration.name.end) - nameLength(symbol, member),
  },
});

const nameLength = (symbol: BloodSymbol, member: Member | undefined): number =>
  (member?.name ?? lastPart(symbol.name)).length;

/** Undefined if a document does not have the text that was checked. */
const workspaceEdit = async (
  root: string,
  edits: ReadonlyMap<string, readonly TextEdit[]>,
  sources: Sources,
): Promise<WorkspaceEdit | undefined> => {
  const edit = new WorkspaceEdit();
  for (const [file, changes] of edits) {
    const uri = Uri.file(join(root, file));
    const document = await workspace.openTextDocument(uri);
    const text = sources.get(file)?.text ?? '';
    if (!isSameText(document.getText(), text)) return undefined;
    for (const { start, end, text: added } of changes) {
      const from = positionIn(text, start);
      const to = positionIn(text, end);
      edit.replace(
        uri,
        new Range(from.line, from.character, to.line, to.character),
        added,
      );
    }
  }
  return edit;
};

/** What the check cannot see. The checked code itself means the same. */
const reportUnproven = (
  asked: Asked,
  {
    changedOutput,
    notLoaded,
  }: {
    readonly changedOutput: readonly string[];
    readonly notLoaded: readonly string[];
  },
): void => {
  if (changedOutput.length > 0) {
    const { selected, sources } = asked;
    const source = sources.get(selected.file);
    const owner =
      asked._tag === 'Declaration'
        ? asked.target.symbol.name
        : source && declarationAt(source, selected.start)?.fullName;
    void window.showInformationMessage(
      `The derived ${changedOutput.join(' and ')} of ${lastPart(owner ?? '')} can contain the new name, so what it writes or reads may change.`,
    );
  }
  if (notLoaded.length > 0 && asked._tag === 'Declaration') {
    void window.showInformationMessage(
      `Blood does not load ${notLoaded.join(' and ')}, so \`${targetName(asked.target)}\` keeps its old name there.`,
    );
  }
};
