import { stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import {
  CodeLens,
  commands,
  Disposable,
  languages,
  Range,
  Task,
  tasks,
  TaskScope,
  window,
  workspace,
  type TaskExecution,
  type TextDocument,
  type Uri,
  type WorkspaceFolder,
} from 'vscode';

import { isOlderThan } from './binary';
import { readToolchainPin } from './roots';
import { findNamespaces } from './scan';
import type { BloodSession } from './session';
import { findDeclarations, parseSymbols } from './symbols';
import { readSource, type Source } from './typedHoles';

const RUN_COMMAND = 'bloodTools.run';
/** The files whose editor title shows the button, for `when` clauses. */
const RUNNABLE_FILES = 'bloodTools.runnableFiles';
const TASK_TYPE = 'blood';
const TYPING_DELAY_MS = 300;
const LISTING_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 5000;
/** What blood calls the `main` of a file without a namespace. */
const BARE_MAIN = 'main';
/** The first Blood that gives services to a `main` that is not the `entry`. */
const SERVES_EVERY_MAIN = '0.0.22';

/** A `main` that `blood run` accepts. */
export type Program = {
  /** What `blood run` calls it, such as `app.main`. */
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly hasNeeds: boolean;
};

export type RunParts = {
  /** A folder of the extension's own for a compiler database of a project. */
  readonly databaseFor: (root: string) => string;
  /** The `entry` in the manifest of a package folder. */
  readonly readEntry: (packageFolder: string) => Promise<string | undefined>;
  /** Adds the process and the problem matchers to a `blood` task. */
  readonly resolveTask: (task: Task) => Promise<Task | undefined>;
};

type Origin =
  | { readonly _tag: 'Script' }
  | {
      readonly _tag: 'Package';
      readonly root: string;
      readonly folder: string;
      readonly entry: string | undefined;
      readonly version: string;
    }
  /** A file of a project outside its packages. */
  | { readonly _tag: 'Stray' };

const isBloodFile = ({ languageId, uri }: TextDocument): boolean =>
  languageId === 'blood' && uri.scheme === 'file';

/** blood does not look for programs in these files of a project. */
const isTestFile = (path: string): boolean =>
  /^(?:.*_tests|.*_spec|tests)\.blood$/.test(basename(path));

/** No parameters, and no result except `()` and `u8`. */
const PROGRAM_SIGNATURE =
  /^\s*\(\s*\)(?:\s*->\s*(?:u8\b|\(\s*\))(?!\s*[.<?]))?(?!\s*->)/;

/**
 * blood also refuses a private `main`. One that belongs to a type, such as
 * `Tool.main`, is no program either.
 */
export const findPrograms = (source: Source): Program[] => {
  const { code } = source;
  const namespaces = findNamespaces(code);
  return findDeclarations(source).flatMap((declaration): Program[] => {
    const { kind, fullName, name, start, body } = declaration;
    const namespace = namespaces.findLast(({ index }) => index < start)?.name;
    const main = namespace === undefined ? BARE_MAIN : `${namespace}.main`;
    if (kind !== 'fn' || fullName !== main) return [];
    if (/\bpriv\b/.test(code.slice(start, name.start))) return [];
    const signature = code.slice(name.end, body?.start);
    if (!PROGRAM_SIGNATURE.test(signature)) return [];
    const hasNeeds = /\bneeds\b/.test(signature);
    return [{ name: fullName, start: name.start, end: name.end, hasNeeds }];
  });
};

const startsEntry = (origin: Origin): boolean =>
  origin._tag === 'Package' && origin.entry !== undefined;

/** `blood run FILE` starts the `main` of the first namespace of the file. */
export const findScriptProgram = (source: Source): Program | undefined => {
  const { code } = source;
  const [first] = findNamespaces(code);
  const isAtTop = /^\s*(?:#!.*\s*)?$/.test(code.slice(0, first?.index));
  const entry = first && isAtTop ? `${first.name}.main` : BARE_MAIN;
  return findPrograms(source).find(({ name }) => name === entry);
};

/** The folder of the package that a file of a project belongs to. */
export const findPackageFolder = async (
  file: string,
  root: string,
): Promise<string | undefined> => {
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    const manifest = await stat(join(folder, 'package.blood')).catch(
      () => undefined,
    );
    if (manifest?.isFile()) return folder;
    if (folder === root || folder === dirname(folder)) return undefined;
  }
};

const relativePath = (from: string, to: string): string =>
  relative(from, to).split(sep).join('/');

/**
 * The definition and the name match those of the provided tasks, so VS Code
 * treats both as the same task.
 */
const createRunTask = (
  folder: WorkspaceFolder | undefined,
  directory: string,
  operand: string | undefined,
): Task => {
  const root = folder ? relativePath(folder.uri.fsPath, directory) : directory;
  const place = root === '' ? 'run' : `run (${root})`;
  return new Task(
    {
      type: TASK_TYPE,
      command: 'run',
      ...(operand === undefined ? {} : { args: [operand] }),
      ...(root === '' ? {} : { root }),
    },
    folder ?? TaskScope.Workspace,
    operand === undefined ? place : `run ${operand}`,
    TASK_TYPE,
  );
};

const identityOf = ({ definition, scope }: Task): string => {
  const { type, command, args, root } = definition;
  const place = typeof scope === 'object' ? scope.uri.toString() : scope;
  return JSON.stringify([type, command, args, root, place]);
};

const stopTask = (execution: TaskExecution): Promise<void> =>
  new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      listener.dispose();
      resolve();
    };
    const listener = tasks.onDidEndTask((event) => {
      if (event.execution === execution) finish();
    });
    // After that VS Code asks which instance to end.
    const timer = setTimeout(finish, STOP_TIMEOUT_MS);
    execution.terminate();
  });

const programsOf = (document: TextDocument, origin: Origin): Program[] => {
  if (origin._tag === 'Stray') return [];
  const source = readSource(document.getText());
  if (origin._tag === 'Script') {
    const program = findScriptProgram(source);
    return program ? [program] : [];
  }
  if (isTestFile(document.uri.fsPath)) return [];
  const { entry, version } = origin;
  const programs = findPrograms(source);
  if (entry === undefined || !isOlderThan(version, SERVES_EVERY_MAIN)) {
    return programs;
  }
  // Once a package names an entry, an older blood refuses every other `main`
  // that uses a service. A bare `main` is not affected, because it runs as a file.
  return programs.filter(
    ({ name, hasNeeds }) => !hasNeeds || name === entry || name === BARE_MAIN,
  );
};

/**
 * A Run button in the editor title and above every `main`. It starts the
 * `blood` task that the user could also pick from the list of tasks.
 */
export const registerRunButton = (
  session: BloodSession,
  { databaseFor, readEntry, resolveTask }: RunParts,
): Disposable => {
  let timer: NodeJS.Timeout | undefined;
  let latest = 0;
  const lifetime = new AbortController();
  /** The files whose program is about to start. */
  const starting = new Set<string>();

  const originOf = async (uri: Uri): Promise<Origin> => {
    const root = await session.rootFor(uri);
    if (root === undefined) return { _tag: 'Script' };
    const folder = await findPackageFolder(uri.fsPath, root);
    if (folder === undefined) return { _tag: 'Stray' };
    const [entry, pin] = await Promise.all([
      readEntry(folder),
      readToolchainPin(root),
    ]);
    const version = pin ?? session.binary.version;
    return { _tag: 'Package', root, folder, entry, version };
  };

  const isRunnable = async (document: TextDocument): Promise<boolean> => {
    const origin = await originOf(document.uri);
    return programsOf(document, origin).length > 0 || startsEntry(origin);
  };

  /**
   * `blood run main` also fits `app.main`, and blood refuses a name that fits
   * twice. A file never has that problem, but it cannot use the rest of its
   * package, so it is only the way out for a name that is not enough.
   */
  const isBareMainUnique = async (root: string): Promise<boolean> => {
    const result = await session.run(
      root,
      // With the store of the project it would wait for a running test.
      [
        'map',
        '--kind',
        'fn',
        '--all',
        '--json',
        '*.main',
        '--db',
        databaseFor(root),
      ],
      { signal: lifetime.signal, timeoutMs: LISTING_TIMEOUT_MS },
    );
    const symbols =
      result._tag === 'Exited' ? parseSymbols(result.stdout) : undefined;
    // In a project with errors the task by name shows them.
    return !symbols?.some(
      ({ name, file }) => name.endsWith('.main') && !isTestFile(file),
    );
  };

  const runsAsFile = async (
    origin: Origin,
    program: string | undefined,
  ): Promise<boolean> => {
    if (origin._tag !== 'Package') return true;
    const { root, entry } = origin;
    if (program !== BARE_MAIN) return false;
    if (entry !== undefined && entry !== BARE_MAIN) return true;
    return !(await isBareMainUnique(root));
  };

  const refresh = async (): Promise<void> => {
    latest += 1;
    const current = latest;
    const documents = new Set(
      window.visibleTextEditors
        .map(({ document }) => document)
        .filter((document) => isBloodFile(document)),
    );
    const files = await Promise.all(
      [...documents].map(async (document) =>
        (await isRunnable(document)) ? [document.uri.fsPath] : [],
      ),
    );
    if (current !== latest) return;
    await commands.executeCommand('setContext', RUNNABLE_FILES, files.flat());
  };
  const refreshLater = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), TYPING_DELAY_MS);
  };

  /**
   * The CodeLens gives the program too. The command palette gives nothing, and
   * the editor title adds an object about the editor group to the file.
   */
  const run = async (target?: Uri, chosen?: unknown): Promise<void> => {
    const uri = target ?? window.activeTextEditor?.document.uri;
    const document = uri && (await workspace.openTextDocument(uri));
    if (!document || !isBloodFile(document)) {
      void window.showInformationMessage('Open a Blood file to run it.');
      return;
    }
    const path = document.uri.fsPath;
    // A second click while blood still answers must not start it twice.
    if (starting.has(path)) return;
    starting.add(path);
    try {
      await runDocument(document, chosen);
    } finally {
      starting.delete(path);
    }
  };

  const runDocument = async (
    document: TextDocument,
    chosen: unknown,
  ): Promise<void> => {
    const origin = await originOf(document.uri);
    const names = programsOf(document, origin).map(({ name }) => name);
    if (names.length === 0 && !startsEntry(origin)) {
      void window.showInformationMessage(
        'There is nothing to run here: the file has no `main` that can start a program, and its package names no `entry`.',
      );
      return;
    }
    const program =
      typeof chosen === 'string'
        ? chosen
        : names.length > 1
          ? await window.showQuickPick(names, { title: 'Run a Blood program' })
          : names[0];
    if (program === undefined && names.length > 1) return;

    const path = document.uri.fsPath;
    const folder = workspace.getWorkspaceFolder(document.uri);
    const directory =
      origin._tag === 'Package'
        ? origin.folder
        : (folder?.uri.fsPath ?? dirname(path));
    const operand = (await runsAsFile(origin, program))
      ? relativePath(directory, path)
      : program;
    const resolved = await resolveTask(
      createRunTask(folder, directory, operand),
    );
    if (!resolved || lifetime.signal.aborted) return;
    // VS Code can start a provided task again too, but it then says that the
    // task no longer exists: it looks for it in tasks.json only.
    const identity = identityOf(resolved);
    await Promise.all(
      tasks.taskExecutions
        .filter(({ task }) => identityOf(task) === identity)
        .map(stopTask),
    );
    // VS Code saves the open files first, as it does for every task.
    await tasks.executeTask(resolved);
  };

  void refresh();
  return Disposable.from(
    commands.registerCommand(RUN_COMMAND, run),
    languages.registerCodeLensProvider(
      { language: 'blood', scheme: 'file' },
      {
        provideCodeLenses: async (document) =>
          programsOf(document, await originOf(document.uri)).map(
            ({ name, start, end }) =>
              new CodeLens(
                new Range(document.positionAt(start), document.positionAt(end)),
                {
                  title: '$(play) Run',
                  tooltip: `Run ${name}`,
                  command: RUN_COMMAND,
                  arguments: [document.uri, name],
                },
              ),
          ),
      },
    ),
    window.onDidChangeVisibleTextEditors(() => void refresh()),
    workspace.onDidChangeTextDocument(({ document }) => {
      if (isBloodFile(document)) refreshLater();
    }),
    // The entry of a package is read from the saved manifest.
    workspace.onDidSaveTextDocument((document) => {
      if (isBloodFile(document)) refreshLater();
    }),
    {
      dispose: () => {
        latest += 1;
        lifetime.abort();
        clearTimeout(timer);
        void commands.executeCommand('setContext', RUNNABLE_FILES, undefined);
      },
    },
  );
};
