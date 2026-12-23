import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  Disposable,
  EventEmitter,
  languages,
  LanguageStatusSeverity,
  workspace,
  type CancellationToken,
  type Event,
  type LanguageStatusItem,
  type Position,
  type TextDocument,
  type Uri,
} from 'vscode';

import {
  createCompilerQuestions,
  newBudget,
  type CompilerQuestions,
} from './askCompiler';
import { askInCopies, type UnitTypes } from './holeCopies';
import {
  createMirror,
  isSourcePath,
  projectPath,
  removeOldCopies,
  type Mirror,
  type MirroredFile,
} from './mirror';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import type { CodeUnit } from './statements';
import {
  askAboutCursor,
  askAboutExpected,
  askAboutExpression,
  askAboutName,
  findTypes,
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
import { bindsName } from './typeText';

export type { UnitTypes } from './holeCopies';
export type { VisibleLocal } from './typedHoles';

const TIMEOUT_MS = 20_000;
/**
 * Members of an `impl` cannot be copied, so each run answers one hole in them.
 */
const MAX_ROUNDS = 16;
/** A branch switch changes many files at once. */
const DISK_PAUSE_MS = 300;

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
   * The types of variables without an annotation. Any other question interrupts
   * this one, because somebody waits for its answer; the functions that are
   * missing then have to be asked about again.
   */
  readonly binderTypes: (
    document: TextDocument,
    units: readonly CodeUnit[],
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<CodeUnit, UnitTypes> | undefined>;
  readonly sourceOf: (document: TextDocument) => Source;
  /** Files changed on disk, so types in all documents can be others now. */
  readonly onDidChangeFiles: Event<void>;
  readonly dispose: () => Promise<void>;
};

type Project = {
  readonly root: string;
  readonly mirror: Mirror;
  readonly questions: CompilerQuestions;
  readonly database: string;
  readonly types: Map<
    string,
    { readonly file: MirroredFile; readonly found: NamedType[] }
  >;
  last: Promise<unknown>;
  readonly background: Set<AbortController>;
  isTooBig: boolean;
};

/** Asks about the texts that all documents have at one moment. */
type Asker = (
  question: Question,
  budget: { runs: number },
  signal: AbortSignal,
) => Promise<string | undefined>;

const signalOf = (
  token: CancellationToken,
): { readonly signal: AbortSignal; readonly dispose: () => void } => {
  const controller = new AbortController();
  if (token.isCancellationRequested) controller.abort();
  const listener = token.onCancellationRequested(() => controller.abort());
  return { signal: controller.signal, dispose: () => listener.dispose() };
};

/**
 * The texts of open documents. A document without changes can be older than the
 * disk, where its file may be gone, so its text must not replace the file.
 */
const openTextsIn = (root: string, isDirty: boolean): Map<string, string> =>
  new Map(
    workspace.textDocuments
      .filter(
        (document) =>
          document.languageId === 'blood' &&
          document.uri.scheme === 'file' &&
          document.isDirty === isDirty,
      )
      .map(
        (document) =>
          [projectPath(root, document.uri.fsPath), document.getText()] as const,
      )
      .filter(([path]) => isSourcePath(path)),
  );

/** Finds the folder of the package that a file belongs to. */
const packageFinder = (
  paths: Iterable<string>,
): ((file: string) => string | undefined) => {
  const folders = [...paths]
    .filter((path) => basename(path) === 'package.blood')
    .map((path) => dirname(path))
    .toSorted((a, b) => b.length - a.length);
  return (file) =>
    folders.find((folder) => folder === '.' || file.startsWith(`${folder}/`));
};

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
  /** Counts what makes answers old, also those that are still on their way. */
  let changes = 0;
  const changedFiles = new EventEmitter<void>();
  let diskTimer: NodeJS.Timeout | undefined;
  let tooBig: LanguageStatusItem | undefined;

  removeOldCopies(dirname(databaseFolder(storage.fsPath, '', 'types'))).catch(
    (error: unknown) =>
      output.warn(`Cannot remove old copies of projects: ${String(error)}`),
  );

  const reportSize = (): void => {
    const isTooBig = [...projects.values()].some((project) => project.isTooBig);
    if (!isTooBig) {
      tooBig?.dispose();
      tooBig = undefined;
      return;
    }
    if (tooBig) return;
    tooBig = languages.createLanguageStatusItem('bloodTools.types', {
      language: 'blood',
    });
    tooBig.name = 'Blood Lang Tools: Types';
    tooBig.text = 'No types';
    tooBig.detail =
      'The project has too many Blood files to ask the compiler for types';
    tooBig.severity = LanguageStatusSeverity.Warning;
  };

  const forgetAnswers = (): void => {
    changes += 1;
    answers.clear();
  };
  const forget = (uri: Uri): void => {
    // blood changes its own folder, which has the name `.blood`, all the time.
    if (basename(uri.fsPath) === '.blood') return;
    forgetAnswers();
    for (const project of projects.values()) {
      project.questions.forget();
      project.isTooBig = false;
    }
    clearTimeout(diskTimer);
    diskTimer = setTimeout(() => changedFiles.fire(), DISK_PAUSE_MS);
  };
  const watcher = workspace.createFileSystemWatcher('**/*.blood');
  const subscriptions = Disposable.from(
    changedFiles,
    workspace.onDidChangeTextDocument(({ document }) => {
      if (document.languageId === 'blood') forgetAnswers();
    }),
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
      mirror: createMirror(root, join(folder, 'copy')),
      questions: createCompilerQuestions((path) =>
        readFile(join(root, path), 'utf8').catch(() => undefined),
      ),
      database: join(folder, 'store'),
      types: new Map(),
      last: Promise.resolve(),
      background: new Set(),
      isTooBig: false,
    };
    projects.set(root, project);
    return project;
  };

  /**
   * The names of types for a question in a file. blood refuses names that the
   * file cannot see, such as those of a package that is no dependency.
   */
  const typeNames = async (
    { mirror, types }: Project,
    files: ReadonlyMap<string, MirroredFile>,
    asked: string,
    source: Source,
  ): Promise<string[][]> => {
    for (const path of types.keys()) if (!files.has(path)) types.delete(path);
    for (const [path, file] of files) {
      if (!path.endsWith('.blood') || types.get(path)?.file === file) continue;
      const text =
        typeof file === 'string'
          ? file
          : await readFile(join(mirror.folder, path), 'utf8').catch(() => '');
      types.set(path, { file, found: findTypes(readSource(text)) });
    }
    const packageOf = packageFinder(files.keys());
    const own = packageOf(asked);
    const all = [...types];
    const ofPackage = all.filter(([path]) => packageOf(path) === own);
    return [all, ofPackage, []].map((list) =>
      typeNamesFor(
        source,
        list.flatMap(([, { found }]) => found),
      ),
    );
  };

  /** Brings the copy of a project up to date with what the user sees. */
  const prepare = async (
    project: Project,
    document: TextDocument,
    source: Source,
  ): Promise<Asker | undefined> => {
    const { root, mirror, database, questions } = project;
    const path = projectPath(root, document.uri.fsPath);
    if (!isSourcePath(path)) return undefined;
    const openTexts = openTextsIn(root, true).set(path, source.text);
    const savedTexts = openTextsIn(root, false);
    const files = await mirror.update(openTexts);
    project.isTooBig = files === undefined;
    reportSize();
    if (!files) {
      output.warn(`${root} is too big to ask the compiler for types.`);
      return undefined;
    }
    const names = await typeNames(project, files, path, source);
    return (question, budget, signal) =>
      questions.ask(
        {
          path,
          question,
          typeNames: names,
          openTexts,
          savedTexts,
          check: async (texts, target) => {
            if (signal.aborted) return undefined;
            await mirror.write(texts);
            const result = await session.run(
              mirror.folder,
              ['check', '--json', '--db', database, target],
              { signal, timeoutMs: TIMEOUT_MS },
            );
            if (result._tag === 'Cancelled') return undefined;
            return result._tag === 'Exited' ? result.stdout : '';
          },
        },
        budget,
      );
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
    const asked = questions(source);
    if (asked.length === 0) return undefined;
    const asOf = changes;
    const cancellation = signalOf(token);
    const signal = AbortSignal.any([cancellation.signal, lifetime.signal]);
    for (const controller of project.background) controller.abort();
    try {
      return await inTurn(project, async () => {
        if (signal.aborted) return undefined;
        const askCompiler = await prepare(project, document, source);
        if (!askCompiler) return undefined;
        const budget = newBudget();
        for (const question of asked) {
          if (signal.aborted || budget.runs <= 0) break;
          const report = await askCompiler(question, budget, signal);
          const answer = report === undefined ? undefined : read(report);
          if (answer === undefined) continue;
          if (changes === asOf) answers.set(id, answer);
          return answer;
        }
        if (!signal.aborted && changes === asOf) {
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
        (source) => {
          const unit = source.units.find(
            ({ start, end }) => start <= offset && offset < end,
          );
          const code = unit && source.code.slice(unit.start, unit.end);
          return code !== undefined && bindsName(code, name)
            ? askAboutName(source, offset, name)
            : [];
        },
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
      if (!project || project.isTooBig || lifetime.signal.aborted) {
        return undefined;
      }
      const source = sourceOf(document);
      const controller = new AbortController();
      const stop = AbortSignal.any([
        signal,
        controller.signal,
        lifetime.signal,
      ]);
      project.background.add(controller);
      const types = await inTurn(project, async () => {
        // Nothing is answered, so the caller asks for all of it again.
        if (stop.aborted) return new Map<CodeUnit, UnitTypes>();
        const askCompiler = await prepare(project, document, source);
        return askCompiler
          ? askInCopies(source, units, MAX_ROUNDS, (question) =>
              askCompiler(question, newBudget(), stop),
            )
          : undefined;
      });
      project.background.delete(controller);
      return signal.aborted ? undefined : types;
    },
    onDidChangeFiles: changedFiles.event,
    dispose: async () => {
      lifetime.abort();
      clearTimeout(diskTimer);
      tooBig?.dispose();
      subscriptions.dispose();
      answers.clear();
      await Promise.all(
        [...projects.values()].map(async ({ last, mirror }) => {
          await last;
          await mirror.remove();
        }),
      );
    },
  };
};
