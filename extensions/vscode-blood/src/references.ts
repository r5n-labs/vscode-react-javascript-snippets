import { join, sep } from 'node:path';

import {
  languages,
  Location,
  Range,
  Uri,
  workspace,
  type CancellationToken,
  type Disposable,
} from 'vscode';

import {
  locationOf,
  pathStart,
  type Found,
  type NameLookup,
} from './nameLookup';
import type { ProjectSymbols } from './projectSymbols';
import type { ServerOffers } from './serverHooks';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import { lastPart, resolvePath, type SymbolTable } from './symbols';
import type { Source } from './typedHoles';
import { namespaceAt } from './typeText';

const TIMEOUT_MS = 60_000;
/** Each question runs the compiler for about a fifth of a second. */
const MAX_QUESTIONS = 100;

type Caller = { readonly file: string; readonly line: number };

type Place = {
  readonly file: string;
  readonly source: Source;
  readonly start: number;
};

/** Reads `blood show --callers --kind all --json`. */
export const parseCallers = (output: string): Caller[] | undefined => {
  let callers: unknown;
  try {
    callers = (JSON.parse(output) as { callers?: unknown }).callers;
  } catch {
    return undefined;
  }
  if (!Array.isArray(callers)) return undefined;
  return callers.filter(
    (caller: Partial<Caller> | null): caller is Caller =>
      typeof caller?.file === 'string' &&
      typeof caller.line === 'number' &&
      caller.line > 0,
  );
};

/** All words with this name, in code only. */
export const findWords = (code: string, name: string): number[] =>
  Array.from(
    code.matchAll(new RegExp(`(?<![\\w])${name}(?!\\w)`, 'g')),
    ({ index }) => index,
  );

const lineOf = (text: string, offset: number): number =>
  text.slice(0, offset).split('\n').length;

/** Whether a word belongs to one of the definitions that use the symbol. */
const isInCaller = (
  { file, source, start }: Place,
  callers: readonly Caller[],
): boolean => {
  const { units, text } = source;
  const own = callers.filter((caller) => caller.file === file);
  if (own.length === 0) return false;
  const unit = units.find((item) => item.start <= start && start < item.end);
  // The compiler counts from the first comment line of a definition.
  const line = lineOf(text, start);
  const next = units.find((item) => item.start > start);
  const last = unit ? lineOf(text, unit.start) : line;
  const first = next ? lineOf(text, next.start) : Number.POSITIVE_INFINITY;
  return own.some((caller) => caller.line <= last && caller.line <= first);
};

const isSame = (a: Found, b: Found): boolean =>
  a.symbol.name === b.symbol.name && a.member?.name === b.member?.name;

const placesOf = ({ files, sourceOf }: ProjectSymbols, name: string): Place[] =>
  files
    .filter((file) => !file.startsWith(`.blood${sep}`))
    .flatMap((file) => {
      const source = sourceOf(file);
      return source
        ? findWords(source.code, name).map((start) => ({
            file,
            source,
            start,
          }))
        : [];
    });

/** What the text alone tells about a word with the name of the target. */
const usedAs = (
  { source: { code }, start }: Place,
  { symbol, member }: Found,
  table: SymbolTable,
): 'Named' | 'Unclear' | 'Short' | 'Other' => {
  const name = member?.name ?? lastPart(symbol.name);
  const isShort =
    /[{,]\s*$/.test(code.slice(0, start).slice(-200)) &&
    /^\w+\s*[,}]/.test(code.slice(start, start + 200));
  // `Line { count }` names the field and a variable at once.
  if (member?.kind === 'field' && isShort) return 'Short';
  const from = pathStart(code, start);
  const isAfterDot = code[from - 1] === '.';
  const path = code.slice(from, start + name.length);
  const meaning = isAfterDot
    ? undefined
    : resolvePath(path, namespaceAt(code, start), table);
  if (meaning?._tag === 'Symbol') {
    return !member && meaning.symbol.name === symbol.name ? 'Named' : 'Other';
  }
  if (meaning) {
    const isSameMember = meaning.member === member?.name;
    return isSameMember && meaning.owner.name === symbol.name
      ? 'Named'
      : 'Other';
  }
  const isLabel = /^\w+\s*:(?!:)/.test(code.slice(start, start + 200));
  return isAfterDot || path !== name || (member && isLabel)
    ? 'Unclear'
    : 'Other';
};

export const registerReferences = (
  session: BloodSession,
  storage: Uri,
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable => {
  const askCallers = async (
    root: string,
    name: string,
    token: CancellationToken,
  ): Promise<Caller[] | undefined> => {
    const controller = new AbortController();
    const listener = token.onCancellationRequested(() => controller.abort());
    try {
      const result = await session.run(
        root,
        [
          'show',
          '--callers',
          '--kind',
          'all',
          '--json',
          name,
          '--db',
          databaseFolder(storage.fsPath, root, 'names'),
        ],
        { signal: controller.signal, timeoutMs: TIMEOUT_MS },
      );
      return result._tag === 'Exited' ? parseCallers(result.stdout) : undefined;
    } finally {
      listener.dispose();
    }
  };

  return languages.registerReferenceProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideReferences: async (
        document,
        position,
        { includeDeclaration },
        token,
      ) => {
        if (offers(document, 'referencesProvider')) return undefined;
        const context = await lookup.contextOf(document);
        if (context?.root === undefined) return undefined;
        const { root, table } = context;
        const target = await lookup.find(
          context,
          document.offsetAt(position),
          token,
        );
        const project = await lookup.projectOf(root);
        if (!target || !project || token.isCancellationRequested) {
          return undefined;
        }

        const name = target.member?.name ?? lastPart(target.symbol.name);
        const callers = target.member
          ? undefined
          : await askCallers(root, target.symbol.name, token);
        const declared = locationOf(target);
        const found: Location[] = includeDeclaration ? [declared] : [];
        let questions = 0;
        let isCut = false;

        for (const place of placesOf(project, name)) {
          if (token.isCancellationRequested) return undefined;
          const { file, start } = place;
          const uri = Uri.file(join(root, file));
          const isDeclaration =
            uri.toString() === target.uri.toString() &&
            // The name of a function can have its type in front.
            start + name.length ===
              (target.member?.at ?? target.declaration.name).end;
          const use = isDeclaration ? 'Other' : usedAs(place, target, table);
          if (use === 'Other') continue;
          if (use === 'Unclear' && callers && !isInCaller(place, callers)) {
            continue;
          }

          if (questions >= MAX_QUESTIONS) {
            isCut = true;
            break;
          }
          const other = await workspace.openTextDocument(uri);
          const otherContext = await lookup.contextOf(other);
          if (use === 'Unclear') questions += 1;
          if (!otherContext) continue;
          if (use === 'Short') {
            const owner = await lookup.labelOwner(otherContext, start, token);
            if (owner?.name !== target.symbol.name) continue;
          } else {
            const meaning = await lookup.find(otherContext, start, token);
            if (!meaning || !isSame(meaning, target)) continue;
          }
          found.push(
            new Location(
              uri,
              new Range(
                other.positionAt(start),
                other.positionAt(start + name.length),
              ),
            ),
          );
        }
        if (isCut) {
          session.output.warn(
            `Stopped looking for ${target.symbol.name} after ${MAX_QUESTIONS} questions to the compiler; the list of references is not complete.`,
          );
        }
        return found;
      },
    },
  );
};
