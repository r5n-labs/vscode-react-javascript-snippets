import { readFile } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import {
  ProcessExecution,
  Task,
  TaskGroup,
  TaskScope,
  tasks,
  Uri,
  workspace,
  type Disposable,
  type TaskDefinition,
  type TextDocument,
  type WorkspaceFolder,
} from 'vscode';

import { readSettings } from './config';
import { isSearchReliable } from './lintFindings';
import { findProjectRoot, parseEntry } from './roots';
import { scanDeclarations } from './scan';
import type { BloodSession } from './session';
import { isReadByBlood, isSearchedByMatchers, listBloodFiles } from './sources';

export const TASK_TYPE = 'blood';

const COMMANDS = ['check', 'build', 'run', 'test', 'lint', 'bench'] as const;
const PACKAGE_MANIFEST = 'package.blood';
const MANIFESTS = '**/{package,workspace}.blood';
const NOT_PROJECTS = '{**/.*/**,**/target/**,**/node_modules/**}';
/** The deepest folder below a project root that has its own matchers. */
const MAX_DEPTH = 3;
const MANIFEST_NAME = /^(?:package|workspace)\.blood$/;

type BloodCommand = (typeof COMMANDS)[number];

/** A valid `blood` entry of tasks.json. */
type TaskRequest = {
  readonly command: BloodCommand;
  readonly args: readonly string[];
  readonly root: string | undefined;
};

type Project = {
  readonly root: string;
  readonly folder: WorkspaceFolder | undefined;
  /** Folders of packages with an entry, the only ones that build and run. */
  readonly programs: readonly string[];
};

type ListFolder = (folder: WorkspaceFolder) => Promise<string[]>;

const toPosix = (path: string): string => path.split(sep).join('/');

/** Whether a file decides which sources form a project. */
export const isManifest = (file: string): boolean =>
  MANIFEST_NAME.test(basename(file));

/** Whether a file is a Blood source on disk. */
export const isBloodFile = (document: TextDocument): boolean =>
  document.languageId === 'blood' && document.uri.scheme === 'file';

/**
 * Lists the sources of one project. Like blood, it skips hidden folders and
 * projects nested in this one, but not `target` or `node_modules`.
 */
export const findProjectFiles = async (root: string): Promise<string[]> => {
  const files = await listBloodFiles(root, isReadByBlood);
  const manifestFolders = new Set(
    files.filter((file) => isManifest(file)).map((file) => dirname(file)),
  );
  const foreign = new Set<string>();
  await Promise.all(
    [...manifestFolders].map(async (folder) => {
      if ((await findProjectRoot(folder)) !== root) foreign.add(folder);
    }),
  );
  if (foreign.size === 0) return files;

  return files.filter((file) => {
    let folder = dirname(file);
    while (folder !== root && !manifestFolders.has(folder)) {
      const parent = dirname(folder);
      if (parent === folder) break;
      folder = parent;
    }
    return !foreign.has(folder);
  });
};

const readRequest = (definition: TaskDefinition): TaskRequest | undefined => {
  const command: unknown = definition['command'];
  const args: unknown = definition['args'] ?? [];
  const root: unknown = definition['root'];
  const known = COMMANDS.find((candidate) => candidate === command);
  if (!known || !Array.isArray(args)) return undefined;
  if (!args.every((arg) => typeof arg === 'string')) return undefined;
  if (root !== undefined && typeof root !== 'string') return undefined;
  return { command: known, args, root };
};

/** The working directory of a blood task, once its execution is known. */
export const taskDirectory = ({ execution }: Task): string | undefined =>
  execution instanceof ProcessExecution ? execution.options?.cwd : undefined;

/** The folder from which the `root` and the matchers of a task start. */
export const taskFolder = ({ scope }: Task): WorkspaceFolder | undefined =>
  typeof scope === 'object' ? scope : workspace.workspaceFolders?.[0];

/** The arguments for blood itself. Those after `--` are for the program. */
const ownArguments = (args: readonly string[]): readonly string[] => {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
};

/** `blood run file.blood` compiles the file as a package of its own. */
const runsScript = ({ command, args }: TaskRequest): boolean =>
  command === 'run' && ownArguments(args).some((arg) => arg.endsWith('.blood'));

/** Whether blood changes the files after it has printed what it found. */
const repairsFiles = ({ args }: TaskRequest): boolean => {
  const own = ownArguments(args);
  return own.includes('--fix') && !own.includes('--dry-run');
};

const listSearched: ListFolder = (folder) =>
  listBloodFiles(folder.uri.fsPath, isSearchedByMatchers);

/** The projects of one workspace folder can share its listing. */
const listSearchedOnce = (): ListFolder => {
  const listings = new Map<WorkspaceFolder, Promise<string[]>>();
  return (folder) => {
    const listing = listings.get(folder) ?? listSearched(folder);
    listings.set(folder, listing);
    return listing;
  };
};

const searchIsReliable = async (
  root: string,
  folder: WorkspaceFolder,
  listFolder: ListFolder,
): Promise<boolean> => {
  const [projectFiles, folderFiles] = await Promise.all([
    findProjectFiles(root),
    listFolder(folder),
  ]);
  return isSearchReliable(
    toPosix(root),
    // Errors in a manifest have an absolute path and another format, so two
    // manifests in a folder are no reason to give up.
    projectFiles
      .filter((file) => !isManifest(file))
      .map((file) => toPosix(file)),
    folderFiles.map((file) => toPosix(file)),
  );
};

/**
 * blood prints paths relative to the project root, but a problem matcher only
 * knows the workspace folder. When the two differ, VS Code has to search for
 * the file. A task gets no matcher if that search could open a wrong file.
 */
const findMatcherSuffix = async (
  root: string | undefined,
  folder: WorkspaceFolder | undefined,
  listFolder: ListFolder,
): Promise<string | undefined> => {
  if (root === undefined || folder === undefined) return undefined;
  if (root === folder.uri.fsPath) return '';
  if (folder.uri.fsPath.startsWith(`${root}${sep}`)) {
    const depth = relative(root, folder.uri.fsPath).split(sep).length;
    return depth <= MAX_DEPTH ? `-up${depth}` : undefined;
  }
  return (await searchIsReliable(root, folder, listFolder))
    ? '-search'
    : undefined;
};

const matchersFor = (
  request: TaskRequest,
  suffix: string | undefined,
): string[] => {
  // Errors in a script are reported in a `main.blood` that does not exist.
  if (suffix === undefined || runsScript(request)) return [];
  // With lint on save, src/lint.ts publishes the findings of a lint task, also
  // those without a position. A matcher would show the others twice. After a
  // repair it would show what is gone, and the rest at its old lines.
  return request.command === 'lint' &&
    !repairsFiles(request) &&
    !readSettings().lintOnSave
    ? [`$blood${suffix}`, `$blood-lint${suffix}`]
    : [`$blood${suffix}`];
};

/**
 * The matchers read one line for each problem. blood may lay errors out
 * differently in a terminal, unless it is asked for the compact format.
 */
const matchedArguments = (
  args: readonly string[],
  matchers: readonly string[],
): readonly string[] => {
  const isChosen = ownArguments(args).some((arg) =>
    /^--(?:format(?:=.*)?|json)$/.test(arg),
  );
  return matchers.length === 0 || isChosen
    ? args
    : ['--format=compact', ...args];
};

const createTask = (
  { binary }: BloodSession,
  definition: TaskDefinition,
  scope: WorkspaceFolder | TaskScope,
  name: string,
  request: TaskRequest,
  cwd: string,
  matchers: string[],
): Task =>
  new Task(
    definition,
    scope,
    name,
    TASK_TYPE,
    // Unlike the background runs of the extension, a task does not set
    // BLOOD_TOOLCHAIN_AUTO=0. The user started it, the terminal shows a
    // download and can stop it, and a pinned project then builds with the same
    // compiler as in the user's own terminal.
    new ProcessExecution(
      binary.path,
      [request.command, ...matchedArguments(request.args, matchers)],
      { cwd },
    ),
    matchers,
  );

/** The `entry` in the manifest of a package: the program that it starts. */
export const readEntry = async (
  packageFolder: string,
): Promise<string | undefined> => {
  try {
    return parseEntry(
      await readFile(join(packageFolder, PACKAGE_MANIFEST), 'utf8'),
    );
  } catch {
    return undefined;
  }
};

/** A root above the opened folders belongs to the first folder inside it. */
const folderFor = (root: string): WorkspaceFolder | undefined =>
  workspace.getWorkspaceFolder(Uri.file(root)) ??
  workspace.workspaceFolders?.find(({ uri }) =>
    uri.fsPath.startsWith(`${root}${sep}`),
  );

/** Replaces `${workspaceFolder}` and `${workspaceFolder:name}`. */
const expandFolders = (path: string, base: string | undefined): string =>
  path.replaceAll(
    /\$\{workspaceFolder(?::([^}]+))?\}/g,
    (variable, name?: string) => {
      const folder =
        name === undefined
          ? base
          : workspace.workspaceFolders?.find((entry) => entry.name === name)
              ?.uri.fsPath;
      // An unknown name stays visible in the error about the working directory.
      return folder ?? variable;
    },
  );

const findProjects = async (session: BloodSession): Promise<Project[]> => {
  const manifests = await workspace.findFiles(MANIFESTS, NOT_PROJECTS);
  const opened = workspace.textDocuments
    .filter((document) => isBloodFile(document))
    .map((document) => document.uri);
  const packagesByRoot = new Map<string, Set<string>>();

  await Promise.all(
    [...manifests, ...opened].map(async (uri) => {
      const root = await session.rootFor(uri);
      if (root === undefined) return;
      const packages = packagesByRoot.get(root) ?? new Set([root]);
      packagesByRoot.set(root, packages);
      if (basename(uri.fsPath) === PACKAGE_MANIFEST) {
        packages.add(dirname(uri.fsPath));
      }
    }),
  );

  const projects = await Promise.all(
    [...packagesByRoot].map(async ([root, packages]) => {
      const programs = await Promise.all(
        [...packages].map(async (folder) =>
          (await readEntry(folder)) === undefined ? [] : [folder],
        ),
      );
      return {
        root,
        folder: folderFor(root),
        programs: programs.flat().toSorted(),
      };
    }),
  );
  return projects.toSorted((a, b) => (a.root < b.root ? -1 : 1));
};

const locate = (
  directory: string,
  folder: WorkspaceFolder | undefined,
): string | undefined => {
  if (!folder) return directory;
  const path = toPosix(relative(folder.uri.fsPath, directory));
  return path === '' ? undefined : path;
};

const projectTasks = async (
  session: BloodSession,
  { root, folder, programs }: Project,
  listFolder: ListFolder,
): Promise<Task[]> => {
  const suffix = await findMatcherSuffix(root, folder, listFolder);
  const create = (
    command: BloodCommand,
    directory: string,
    args: readonly string[] = [],
  ): Task => {
    const location = locate(directory, folder);
    const request = { command, args, root: location };
    const name = [command, ...args].join(' ');
    const task = createTask(
      session,
      {
        type: TASK_TYPE,
        command,
        ...(args.length === 0 ? {} : { args }),
        ...(location === undefined ? {} : { root: location }),
      },
      folder ?? TaskScope.Workspace,
      location === undefined ? name : `${name} (${location})`,
      request,
      directory,
      matchersFor(request, suffix),
    );
    if (command === 'build') task.group = TaskGroup.Build;
    if (command === 'test') task.group = TaskGroup.Test;
    return task;
  };

  return [
    ...(['check', 'test', 'lint', 'bench'] as const).map((command) =>
      create(command, root),
    ),
    create('lint', root, ['--fix']),
    // `blood build` needs an entry, and a workspace root has none. It works in
    // the folder of the package, which is also where it writes the program.
    ...programs.flatMap((directory) => [
      create('build', directory),
      create('run', directory),
    ]),
  ];
};

/** A loose script supports `blood run` only; the other commands refuse it. */
const scriptTask = async (
  session: BloodSession,
  document: TextDocument,
): Promise<Task[]> => {
  if ((await session.rootFor(document.uri)) !== undefined) return [];
  const isProgram = scanDeclarations(document.getText()).some(
    ({ kind, name }) => kind === 'fn' && name === 'main',
  );
  if (!isProgram) return [];

  const folder = workspace.getWorkspaceFolder(document.uri);
  const directory = folder?.uri.fsPath ?? dirname(document.uri.fsPath);
  const file = toPosix(relative(directory, document.uri.fsPath));
  const root = locate(directory, folder);
  const request = { command: 'run', args: [file], root } as const;
  return [
    createTask(
      session,
      {
        type: TASK_TYPE,
        command: 'run',
        args: [file],
        ...(root === undefined ? {} : { root }),
      },
      folder ?? TaskScope.Workspace,
      `run ${file}`,
      request,
      directory,
      [],
    ),
  ];
};

const provideTasks = async (session: BloodSession): Promise<Task[]> => {
  const projects = await findProjects(session);
  const listFolder = listSearchedOnce();
  const provided = await Promise.all([
    ...projects.map((project) => projectTasks(session, project, listFolder)),
    ...workspace.textDocuments
      .filter((document) => isBloodFile(document))
      .map((document) => scriptTask(session, document)),
  ]);
  return provided.flat();
};

/** Adds the process and the problem matchers to a task from its definition. */
export const resolveTask = async (
  session: BloodSession,
  task: Task,
): Promise<Task | undefined> => {
  const request = readRequest(task.definition);
  if (!request) return undefined;

  const folder = taskFolder(task);
  const base = folder?.uri.fsPath;
  // VS Code expands variables in `cwd`, but not in a custom property.
  const root = expandFolders(request.root ?? '.', base);
  if (base === undefined && !isAbsolute(root)) return undefined;

  // VS Code writes the drive of a Windows path with a small letter, and people
  // do not. The matchers need the form that all other paths have.
  const directory = Uri.file(resolve(base ?? sep, root)).fsPath;
  const suffix = await findMatcherSuffix(
    await findProjectRoot(directory),
    folder,
    listSearched,
  );
  // VS Code rejects the task unless it gets the same definition object back.
  return createTask(
    session,
    task.definition,
    task.scope ?? TaskScope.Workspace,
    task.name,
    request,
    directory,
    matchersFor(request, suffix),
  );
};

export const registerTasks = (session: BloodSession): Disposable =>
  tasks.registerTaskProvider(TASK_TYPE, {
    provideTasks: () => provideTasks(session),
    resolveTask: (task) => resolveTask(session, task),
  });
