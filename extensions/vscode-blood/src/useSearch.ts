import { join, sep } from 'node:path';

import {
  Uri,
  type CancellationToken,
  type Location,
  type TextDocument,
} from 'vscode';

import { createMirror, type Mirror } from './mirror';
import {
  locationIn,
  type Found,
  type NameContext,
  type NameLookup,
} from './nameLookup';
import type { ProjectSymbols } from './projectSymbols';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import { parentOf } from './symbols';
import {
  readWords,
  settleByRenaming,
  targetName,
  type Word,
  type Words,
} from './uses';

const TIMEOUT_MS = 60_000;
/** Runs of the compiler before the list appears; the user can then go on. */
const MAX_CHECKS = 20;
const MAX_QUESTIONS = 100;

/** A private copy of a project, for one check after another. */
type Copy = {
  readonly mirror: Mirror;
  readonly database: string;
  last: Promise<unknown>;
};

export type Search = {
  readonly target: Found;
  readonly words: Words;
  /** Resolves to false when it stopped at the limit. */
  readonly settle: (
    isLimited: boolean,
    token: CancellationToken,
  ) => Promise<boolean>;
  /** Whether the places still fit the text of the project. */
  readonly isCurrent: () => Promise<boolean>;
  readonly locationsOf: (words: Iterable<Word>) => Location[];
};

/** Packages that blood has fetched cannot be changed. */
const isOwn = (file: string): boolean => !file.startsWith(`.blood${sep}`);

/** The text of a file with a name. Other files have no place in the list. */
const textWith = (
  name: string,
  symbols: ProjectSymbols | undefined,
  file: string,
): string => {
  const text = symbols?.sourceOf(file)?.text ?? '';
  return text.includes(name) ? text : '';
};

/** All uses of a target, for a change that must not forget one. */
export type FoundUses = {
  readonly used: Iterable<Word>;
  /** Words that can be uses: the compiler gave no answer for them. */
  readonly open: Iterable<Word>;
  readonly isFinished: boolean;
};

export type FindUses = (
  context: NameContext,
  target: Found,
  token: CancellationToken,
) => Promise<FoundUses | undefined>;

export type UseSearch = {
  readonly prepare: (
    context: NameContext,
    target: Found,
  ) => Promise<Search | undefined>;
  /** Searches again when somebody has changed the text in the meantime. */
  readonly complete: (
    document: TextDocument,
    search: Search,
    isLimited: boolean,
    token: CancellationToken,
  ) => Promise<{ search: Search; isFinished: boolean } | undefined>;
  /** One search without a limit, in the text as it is now. */
  readonly findUses: FindUses;
  readonly dispose: () => Promise<void>;
};

/** Finds the uses of a name with checks in a private copy of the project. */
export const createUseSearch = (
  session: BloodSession,
  storage: Uri,
  lookup: NameLookup,
): UseSearch => {
  const copies = new Map<string, Copy>();
  const lifetime = new AbortController();

  const copyOf = (root: string): Copy => {
    const folder = databaseFolder(storage.fsPath, root, 'names');
    const copy = copies.get(root) ?? {
      mirror: createMirror(root, join(folder, 'project')),
      database: join(folder, 'store'),
      last: Promise.resolve(),
    };
    copies.set(root, copy);
    return copy;
  };

  /** Checks the project with other texts for some of its files. */
  const check = (
    root: string,
    { files, sourceOf }: ProjectSymbols,
    changed: ReadonlyMap<string, string>,
    token: CancellationToken,
  ): Promise<string | undefined> => {
    const copy = copyOf(root);
    const run = async (): Promise<string | undefined> => {
      const isStopped = lifetime.signal.aborted;
      if (isStopped || token.isCancellationRequested) return undefined;
      // All texts come from the same reading, unsaved changes included.
      const texts = new Map(
        files.map((file) => [
          file,
          changed.get(file) ?? sourceOf(file)?.text ?? '',
        ]),
      );
      if (!(await copy.mirror.update(texts))) return undefined;
      const controller = new AbortController();
      const listener = token.onCancellationRequested(() => controller.abort());
      try {
        const result = await session.run(
          copy.mirror.folder,
          ['check', '--json', '--all-errors', '--db', copy.database],
          {
            signal: AbortSignal.any([controller.signal, lifetime.signal]),
            timeoutMs: TIMEOUT_MS,
          },
        );
        return result._tag === 'Exited' ? result.stdout : undefined;
      } finally {
        listener.dispose();
      }
    };
    const turn = copy.last.catch(() => undefined).then(run);
    copy.last = turn;
    return turn;
  };

  /** Asks for the meaning of one word after another. */
  const askEach = async (
    contexts: ReadonlyMap<string, NameContext>,
    target: Found,
    { used, open }: Words,
    limit: number,
    token: CancellationToken,
  ): Promise<boolean> => {
    let questions = 0;
    for (const word of open) {
      const isStopped = lifetime.signal.aborted;
      if (isStopped || token.isCancellationRequested) return true;
      if (questions >= limit) return false;
      questions += 1;
      const context = contexts.get(word.file);
      const meaning =
        context && (await lookup.find(context, word.start, token));
      if (!meaning) continue;
      open.delete(word);
      const isSame =
        meaning.symbol.name === target.symbol.name &&
        meaning.symbol.file === target.symbol.file &&
        meaning.member?.name === target.member?.name;
      if (isSame) used.add(word);
    }
    return true;
  };

  /** A renamed method would leave its calls to a trait with the same name. */
  const hasTwin = async (
    context: NameContext,
    { symbol, member }: Found,
    name: string,
  ): Promise<boolean> => {
    if (member) return false;
    const operations = await lookup.operationsOf(
      context,
      parentOf(symbol.name),
    );
    return operations.some((operation) => operation.member?.name === name);
  };

  const prepare: UseSearch['prepare'] = async (context, target) => {
    const { root } = context;
    const project =
      root === undefined ? undefined : await lookup.projectOf(root);
    if (root === undefined || !project) return undefined;

    const { sourceOf } = project;
    const name = targetName(target);
    const contexts = new Map<string, NameContext>();
    for (const file of project.files.filter(isOwn)) {
      const hasName = sourceOf(file)?.code.includes(name) === true;
      const own = hasName ? await lookup.contextIn(context, file) : undefined;
      if (own) contexts.set(file, own);
    }
    const { file } = target.symbol;
    const declared = {
      file,
      end: (target.member?.at ?? target.declaration.name).end,
    };
    const words = readWords(target, declared, contexts);
    const isInProject = isOwn(file) && sourceOf(file) !== undefined;
    const settleWords = settleByRenaming(target, declared, words, sourceOf);
    return {
      target,
      words,
      settle: async (isLimited, current) => {
        const canRename =
          isInProject && !(await hasTwin(context, target, name));
        return canRename
          ? settleWords(
              (texts) => check(root, project, texts, current),
              isLimited ? MAX_CHECKS : Number.POSITIVE_INFINITY,
            )
          : askEach(
              contexts,
              target,
              words,
              isLimited ? MAX_QUESTIONS : Number.POSITIVE_INFINITY,
              current,
            );
      },
      isCurrent: async () => {
        const now = await lookup.projectOf(root);
        if (now === project) return true;
        const files = new Set([...project.files, ...(now?.files ?? [])]);
        return [...files].every(
          (path) => textWith(name, project, path) === textWith(name, now, path),
        );
      },
      locationsOf: (found) =>
        [...found].flatMap(({ file: path, start }) => {
          const source = sourceOf(path);
          const end = start + name.length;
          return source
            ? [locationIn(Uri.file(join(root, path)), source, { start, end })]
            : [];
        }),
    };
  };

  /** The same search in the text as it is now. */
  const renew = async (
    document: TextDocument,
    { target: { symbol, member } }: Search,
  ): Promise<Search | undefined> => {
    const context = await lookup.contextOf(document);
    if (!context) return undefined;
    const target = await lookup.open(
      context,
      member
        ? { _tag: 'Member', owner: symbol, member: member.name }
        : { _tag: 'Symbol', symbol },
    );
    return target && prepare(context, target);
  };

  const complete: UseSearch['complete'] = async (
    document,
    search,
    isLimited,
    token,
  ) => {
    let current: Search | undefined = search;
    while (current && !token.isCancellationRequested) {
      const isFinished = await current.settle(isLimited, token);
      if (await current.isCurrent()) return { search: current, isFinished };
      current = await renew(document, current);
    }
    return undefined;
  };

  return {
    prepare,
    complete,
    findUses: async (context, target, token) => {
      const search = await prepare(context, target);
      if (!search) return undefined;
      const isFinished = await search.settle(false, token);
      return { ...search.words, isFinished };
    },
    // A copy of the sources must not stay behind.
    dispose: async () => {
      lifetime.abort();
      await Promise.all(
        [...copies.values()].map(async ({ last, mirror }) => {
          await last.catch(() => undefined);
          await mirror.remove();
        }),
      );
    },
  };
};
