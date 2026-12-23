import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import {
  Disposable,
  workspace,
  type CancellationToken,
  type Position,
  type TextDocument,
  type Uri,
} from 'vscode';

import { createMirror, type Mirror, type MirroredFile } from './mirror';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import type { CodeUnit } from './statements';
import {
  askAboutBinders,
  askAboutCursor,
  askAboutExpected,
  askAboutExpression,
  askAboutName,
  findBinders,
  findTypes,
  matchBinders,
  readExpected,
  readHole,
  readSource,
  readValue,
  typeNamesFor,
  type NamedType,
  type Question,
  type Source,
  type VisibleLocal,
} from './typedHoles';

export type { VisibleLocal } from './typedHoles';

const TIMEOUT_MS = 20_000;
/** Each run answers one hole in a function, so a long function needs many. */
const MAX_ROUNDS = 16;

/**
 * Asks the compiler for types with typed holes, in a private copy of the
 * project that also has the unsaved text. Everything resolves to undefined
 * when the compiler gives no certain answer.
 */
export type TypeProbe = {
  /** The variable that a name in finished code stands for. */
  readonly localNamed: (
    document: TextDocument,
    offset: number,
    name: string,
    token: CancellationToken,
  ) => Promise<VisibleLocal | undefined>;
  /** The variables at a cursor. A type that is still open has a `?`. */
  readonly localsAt: (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ) => Promise<readonly VisibleLocal[] | undefined>;
  /**
   * The type of the expression that ends at a position, such as `cart.lines`
   * in `cart.lines.pu`. The statement around it may be unfinished.
   */
  readonly expressionType: (
    document: TextDocument,
    end: Position,
    token: CancellationToken,
  ) => Promise<string | undefined>;
  /** The type that the code expects in the place of a range of offsets. */
  readonly expectedType: (
    document: TextDocument,
    range: { readonly start: number; readonly end: number },
    token: CancellationToken,
  ) => Promise<string | undefined>;
  /**
   * The types of variables without an annotation, by their offset in the
   * document. Any other question interrupts this one, because somebody waits
   * for its answer.
   */
  readonly binderTypes: (
    document: TextDocument,
    units: readonly CodeUnit[],
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<number, string> | 'Interrupted' | undefined>;
  readonly sourceOf: (document: TextDocument) => Source;
  readonly dispose: () => void;
};

type Project = {
  readonly root: string;
  readonly mirror: Mirror;
  readonly database: string;
  readonly types: Map<
    string,
    { readonly file: MirroredFile; readonly found: readonly NamedType[] }
  >;
  last: Promise<unknown>;
  readonly background: Set<AbortController>;
  isTooBig: boolean;
};

const signalOf = (
  token: CancellationToken,
): { readonly signal: AbortSignal; readonly dispose: () => void } => {
  const controller = new AbortController();
  if (token.isCancellationRequested) controller.abort();
  const listener = token.onCancellationRequested(() => controller.abort());
  return { signal: controller.signal, dispose: () => listener.dispose() };
};

const unsavedTexts = (root: string): Map<string, string> =>
  new Map(
    workspace.textDocuments
      .filter(
        ({ isDirty, languageId, uri }) =>
          isDirty &&
          languageId === 'blood' &&
          uri.scheme === 'file' &&
          uri.fsPath.startsWith(`${root}${sep}`),
      )
      .map((document) => [
        relative(root, document.uri.fsPath),
        document.getText(),
      ]),
  );

export const createTypeProbe = (
  session: BloodSession,
  storage: Uri,
): TypeProbe => {
  const { output } = session;
  const projects = new Map<string, Project>();
  const lifetime = new AbortController();
  const sources = new WeakMap<TextDocument, [number, Source]>();
  /** Answers for the present text of all documents. */
  const answers = new Map<string, unknown>();

  const listener = workspace.onDidChangeTextDocument(({ document }) => {
    if (document.languageId === 'blood') answers.clear();
  });
  const watcher = workspace.createFileSystemWatcher('**/*.blood');
  const forget = (): void => answers.clear();
  const subscriptions = Disposable.from(
    listener,
    watcher,
    watcher.onDidChange(forget),
    watcher.onDidCreate(forget),
    watcher.onDidDelete(forget),
  );

  const sourceOf = (document: TextDocument): Source => {
    const known = sources.get(document);
    if (known?.[0] === document.version) return known[1];
    const source = readSource(document.getText());
    sources.set(document, [document.version, source]);
    return source;
  };

  const projectOf = async (
    document: TextDocument,
  ): Promise<Project | undefined> => {
    const root = await session.rootFor(document.uri);
    if (root === undefined) return undefined;
    const known = projects.get(root);
    if (known) return known;
    const folder = databaseFolder(storage.fsPath, root, 'types');
    const project: Project = {
      root,
      mirror: createMirror(root, join(folder, 'project')),
      database: join(folder, 'store'),
      types: new Map(),
      last: Promise.resolve(),
      background: new Set(),
      isTooBig: false,
    };
    projects.set(root, project);
    return project;
  };

  const typesIn = async (
    { mirror, types }: Project,
    files: ReadonlyMap<string, MirroredFile>,
    asked: string,
  ): Promise<NamedType[]> => {
    for (const [path, file] of files) {
      // The text of the asked file has a hole; its types come from the caller.
      if (!path.endsWith('.blood') || path === asked) continue;
      if (types.get(path)?.file === file) continue;
      const text =
        typeof file === 'string'
          ? file
          : await readFile(join(mirror.folder, path), 'utf8').catch(() => '');
      types.set(path, { file, found: findTypes(readSource(text)) });
    }
    return [...types]
      .filter(([path]) => files.has(path) && path !== asked)
      .flatMap(([, { found }]) => found);
  };

  const run = async (
    project: Project,
    document: TextDocument,
    source: Source,
    { textWith, symbol }: Question,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    const { root, mirror, database } = project;
    const file = relative(root, document.uri.fsPath);
    const check = async (types: readonly string[]): Promise<string> => {
      texts.set(file, textWith(types));
      await mirror.update(texts);
      const result = await session.run(
        mirror.folder,
        ['check', '--json', '--db', database, symbol ?? file],
        { signal, timeoutMs: TIMEOUT_MS },
      );
      return result._tag === 'Exited' ? result.stdout : '';
    };

    const texts = unsavedTexts(root);
    texts.set(file, source.text);
    const files = await mirror.update(texts);
    if (!files) {
      project.isTooBig = true;
      output.info(`${root} is too big to ask the compiler for types.`);
      return undefined;
    }
    const known = [
      ...(await typesIn(project, files, file)),
      ...findTypes(source),
    ];
    if (signal.aborted) return undefined;
    const names = typeNamesFor(source, known);
    const report = await check(names);
    // A name that this file cannot use would hide the answer.
    const isRefused = /"stage":\s*"load"/.test(report) && names.length > 0;
    return isRefused && !signal.aborted ? check([]) : report;
  };

  /** Runs one task after another: they share the copy of the project. */
  const inTurn = <Answer>(
    project: Project,
    task: () => Promise<Answer | undefined>,
  ): Promise<Answer | undefined> => {
    const turn = project.last.then(task).catch((error: unknown) => {
      output.warn(`Cannot ask for types: ${String(error)}`);
      return undefined;
    });
    project.last = turn;
    return turn;
  };

  const ask = async <Answer>(
    document: TextDocument,
    key: string,
    questions: (source: Source) => readonly Question[],
    read: (report: string) => Answer | undefined,
    token: CancellationToken,
  ): Promise<Answer | undefined> => {
    const id = `${document.uri} ${key}`;
    if (answers.has(id)) return answers.get(id) as Answer | undefined;
    const project = await projectOf(document);
    if (!project || project.isTooBig || lifetime.signal.aborted) {
      return undefined;
    }
    const source = sourceOf(document);
    const { version } = document;
    const cancellation = signalOf(token);
    const signal = AbortSignal.any([cancellation.signal, lifetime.signal]);
    for (const controller of project.background) controller.abort();
    try {
      return await inTurn(project, async () => {
        for (const question of questions(source)) {
          if (signal.aborted) return undefined;
          const report = await run(project, document, source, question, signal);
          const answer = report === undefined ? undefined : read(report);
          if (answer === undefined) continue;
          if (document.version === version) answers.set(id, answer);
          return answer;
        }
        if (!signal.aborted && document.version === version) {
          answers.set(id, undefined);
        }
        return undefined;
      });
    } finally {
      cancellation.dispose();
    }
  };

  return {
    sourceOf,
    localNamed: (document, offset, name, token) =>
      ask(
        document,
        `name ${offset}`,
        (source) => askAboutName(source, offset, name),
        (report) =>
          readHole(report)?.findLast(
            (local) => local.name === name && !local.type.startsWith('?'),
          ),
        token,
      ),
    localsAt: (document, position, token) => {
      const offset = document.offsetAt(position);
      return ask(
        document,
        `cursor ${offset}`,
        (source) => askAboutCursor(source, offset),
        (report) => {
          const locals = readHole(report);
          return (
            locals && [
              ...new Map(locals.map((local) => [local.name, local])).values(),
            ]
          );
        },
        token,
      );
    },
    expressionType: (document, end, token) => {
      const offset = document.offsetAt(end);
      return ask(
        document,
        `expression ${offset}`,
        (source) => askAboutExpression(source, offset),
        (report) => readValue(readHole(report) ?? []),
        token,
      );
    },
    expectedType: (document, range, token) =>
      ask(
        document,
        `expected ${range.start} ${range.end}`,
        (source) => askAboutExpected(source, range),
        readExpected,
        token,
      ),
    binderTypes: async (document, units, signal) => {
      const project = await projectOf(document);
      if (!project || project.isTooBig) return undefined;
      const source = sourceOf(document);
      const controller = new AbortController();
      const stop = AbortSignal.any([
        signal,
        controller.signal,
        lifetime.signal,
      ]);
      project.background.add(controller);
      const types = await inTurn(project, async () => {
        const found = new Map<number, string>();
        const groups = units.map((unit) => findBinders(source.code, unit));
        const rounds = Math.max(0, ...groups.map(({ length }) => length));
        for (let round = 0; round < Math.min(rounds, MAX_ROUNDS); round += 1) {
          const asked = groups.flatMap((group) => group[round] ?? []);
          const question = askAboutBinders(
            source,
            asked.flatMap(({ edits }, index) => edits(`h_${index}`)),
          );
          const report = await run(project, document, source, question, stop);
          if (stop.aborted || report === undefined) return undefined;
          for (const [index, { binders }] of asked.entries()) {
            const locals = readHole(report, `h_${index}`);
            if (!locals) continue;
            for (const [at, type] of matchBinders(binders, locals).entries()) {
              const offset = binders[at]?.offset;
              if (offset === undefined || !type || type.includes('?')) continue;
              found.set(offset, type);
            }
          }
        }
        return found;
      });
      project.background.delete(controller);
      const isInterrupted = controller.signal.aborted && !signal.aborted;
      return isInterrupted ? 'Interrupted' : types;
    },
    dispose: () => {
      lifetime.abort();
      subscriptions.dispose();
      answers.clear();
    },
  };
};
