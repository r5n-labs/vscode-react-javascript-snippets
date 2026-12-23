import { join, sep } from 'node:path';

import {
  commands,
  languages,
  Location,
  ProgressLocation,
  Uri,
  window,
  type CancellationToken,
  type Disposable,
  type Position,
  type TextDocument,
} from 'vscode';

import { createMirror, type Mirror } from './mirror';
import {
  locationIn,
  locationOf,
  type Found,
  type NameContext,
  type NameLookup,
} from './nameLookup';
import type { ProjectSymbols } from './projectSymbols';
import type { ServerOffers } from './serverHooks';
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

type Search = {
  readonly target: Found;
  readonly words: Words;
  /** Resolves to false when it stopped at the limit. */
  readonly settle: (
    isLimited: boolean,
    token: CancellationToken,
  ) => Promise<boolean>;
  readonly locationsOf: (words: Iterable<Word>) => Location[];
};

/** Packages that blood has fetched cannot be changed. */
const isOwn = (file: string): boolean => !file.startsWith(`.blood${sep}`);

export const registerReferences = (
  session: BloodSession,
  storage: Uri,
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable => {
  const copies = new Map<string, Copy>();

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
      if (token.isCancellationRequested) return undefined;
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
          { signal: controller.signal, timeoutMs: TIMEOUT_MS },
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
      if (token.isCancellationRequested) return true;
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

  const prepare = async (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<Search | undefined> => {
    const context = await lookup.contextOf(document);
    if (context?.root === undefined) return undefined;
    const { root } = context;
    const target = await lookup.find(
      context,
      document.offsetAt(position),
      token,
    );
    const project = await lookup.projectOf(root);
    if (!target || !project) return undefined;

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
    return {
      target,
      words,
      settle: async (isLimited, current) => {
        if (words.open.size === 0) return true;
        const canRename =
          isInProject && !(await hasTwin(context, target, name));
        return canRename
          ? settleByRenaming(
              target,
              declared,
              words,
              sourceOf,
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
        const search = await prepare(document, position, token);
        if (!search) return undefined;
        const { target, words, settle, locationsOf } = search;
        const isFinished = await settle(true, token);
        if (token.isCancellationRequested) return undefined;

        const found = (): Location[] => [
          ...(includeDeclaration ? [locationOf(target)] : []),
          ...locationsOf(words.used),
        ];
        const show = (locations: readonly Location[]): Thenable<unknown> =>
          commands.executeCommand(
            'editor.action.showReferences',
            document.uri,
            position,
            locations,
          );
        const name = `\`${targetName(target)}\``;

        const reportOpen = async (): Promise<void> => {
          const { size } = words.open;
          if (size === 0) return;
          const action = await window.showWarningMessage(
            `The references to ${name} can be incomplete: the compiler gave no answer for ${size === 1 ? '1 place' : `${size} places`} with this name, mostly because of an error in the code there.`,
            'Show Places',
          );
          if (action) await show(locationsOf(words.open));
        };
        const goOn = async (): Promise<void> => {
          const action = await window.showWarningMessage(
            `The list of references to ${name} is not complete yet: the search takes long.`,
            'Continue',
          );
          if (!action) return;
          const isCancelled = await window.withProgress(
            {
              location: ProgressLocation.Notification,
              title: `Looking for references to ${name}`,
              cancellable: true,
            },
            async (_progress, current) => {
              await settle(false, current);
              return current.isCancellationRequested;
            },
          );
          if (isCancelled) return;
          await show(found());
          await reportOpen();
        };
        void (isFinished ? reportOpen() : goOn());
        return found();
      },
    },
  );
};
