import { stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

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
  type TextDocument,
  type Uri,
} from 'vscode';

import type { BloodSession } from './session';
import { findDeclarations } from './symbols';
import { readSource, type Source } from './typedHoles';

const RUN_COMMAND = 'bloodTools.run';
/** The files whose editor title shows the button, for `when` clauses. */
const RUNNABLE_FILES = 'bloodTools.runnableFiles';
const TASK_TYPE = 'blood';
const TYPING_DELAY_MS = 300;

/** A `main` that `blood run` accepts. */
export type Program = {
  /** What `blood run` calls it, such as `app.main`. */
  readonly name: string;
  readonly start: number;
  readonly end: number;
};

/** What the button needs from `tasks.ts`. */
export type RunTasks = {
  /** Whether the manifest in a package folder names an entry. */
  readonly hasEntry: (packageFolder: string) => Promise<boolean>;
  /** Adds the process and the problem matchers to a `blood` task. */
  readonly resolveTask: (task: Task) => Promise<Task | undefined>;
};

type Origin =
  | { readonly _tag: 'Script' }
  /** The folder is undefined for a file that belongs to no package. */
  | { readonly _tag: 'Project'; readonly packageFolder: string | undefined };

const isBloodFile = ({ languageId, uri }: TextDocument): boolean =>
  languageId === 'blood' && uri.scheme === 'file';

const isMain = (name: string): boolean => /(?:^|\.)main$/.test(name);

/** blood refuses a private entry, and one with parameters of any kind. */
export const findPrograms = (source: Source): Program[] => {
  const { code } = source;
  return findDeclarations(source).flatMap(({ kind, fullName, name, start }) => {
    if (kind !== 'fn' || !isMain(fullName)) return [];
    if (/\bpriv\b/.test(code.slice(start, name.start))) return [];
    return /^\s*\(\s*\)/.test(code.slice(name.end))
      ? [{ name: fullName, start: name.start, end: name.end }]
      : [];
  });
};

/** `blood run FILE` starts the `main` of the first namespace of the file. */
export const findScriptProgram = (source: Source): Program | undefined => {
  const namespace = /^\s*(?:#!.*\s+)?namespace\s+([\w.]+)/.exec(
    source.code,
  )?.[1];
  const entry = namespace === undefined ? 'main' : `${namespace}.main`;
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
  uri: Uri,
  origin: Origin,
  program: string | undefined,
): Task | undefined => {
  const folder = workspace.getWorkspaceFolder(uri);
  const directory =
    origin._tag === 'Project'
      ? origin.packageFolder
      : (folder?.uri.fsPath ?? dirname(uri.fsPath));
  if (directory === undefined) return undefined;

  const root = folder ? relativePath(folder.uri.fsPath, directory) : directory;
  const operand =
    origin._tag === 'Script' ? relativePath(directory, uri.fsPath) : program;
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

const programsOf = (document: TextDocument, origin: Origin): Program[] => {
  const source = readSource(document.getText());
  if (origin._tag === 'Project') {
    return origin.packageFolder === undefined ? [] : findPrograms(source);
  }
  const program = findScriptProgram(source);
  return program ? [program] : [];
};

/**
 * A Run button in the editor title and above every `main`. It starts the
 * `blood` task that the user could also pick from the list of tasks.
 */
export const registerRunButton = (
  session: BloodSession,
  { hasEntry, resolveTask }: RunTasks,
): Disposable => {
  let timer: NodeJS.Timeout | undefined;
  let latest = 0;

  const originOf = async (uri: Uri): Promise<Origin> => {
    const root = await session.rootFor(uri);
    return root === undefined
      ? { _tag: 'Script' }
      : {
          _tag: 'Project',
          packageFolder: await findPackageFolder(uri.fsPath, root),
        };
  };

  const startsEntry = async (origin: Origin): Promise<boolean> =>
    origin._tag === 'Project' &&
    origin.packageFolder !== undefined &&
    (await hasEntry(origin.packageFolder));

  const isRunnable = async (document: TextDocument): Promise<boolean> => {
    const origin = await originOf(document.uri);
    return (
      programsOf(document, origin).length > 0 || (await startsEntry(origin))
    );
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
    const origin = await originOf(document.uri);
    const names = programsOf(document, origin).map(({ name }) => name);
    if (names.length === 0 && !(await startsEntry(origin))) {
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

    const task = createRunTask(document.uri, origin, program);
    const resolved = task && (await resolveTask(task));
    // VS Code saves the open files first, as it does for every task.
    if (resolved) await tasks.executeTask(resolved);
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
        clearTimeout(timer);
        void commands.executeCommand('setContext', RUNNABLE_FILES, undefined);
      },
    },
  );
};
