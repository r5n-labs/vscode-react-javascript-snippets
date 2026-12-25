import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  access,
  constants,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';

import {
  CancellationError,
  commands,
  debug,
  DebugAdapterExecutable,
  DebugConfigurationProviderTriggerKind,
  Disposable,
  EvaluatableExpression,
  extensions,
  languages,
  ProgressLocation,
  Range,
  window,
  workspace,
  type DebugConfiguration,
  type DebugSession,
  type Memento,
  type TestRun,
  type TextDocument,
  type Uri,
  type WorkspaceFolder,
} from 'vscode';

import { untilAborted } from './abort';
import { MINIMUM_VERSION } from './binary';
import { WHOLE_FOLDER } from './files';
import { findVariable } from './localVariables';
import { pathStart, wordAt } from './nameText';
import {
  createMirror,
  projectPath,
  withoutFolder,
  type Mirror,
} from './mirror';
import { requireCompiler, type FindCompiler } from './newProject';
import { runProcess, type ProcessResult } from './process';
import { findProjectRoot, parseEntry, parsePackageName } from './roots';
import { findNamespaces, maskSkipped, scanDeclarations } from './scan';
import type { BloodSession } from './session';
import { isOwnSource, isReadByBlood, listBloodFiles } from './sources';
import type { Range as TextRange } from './statements';
import {
  copiedTestFile,
  decodeTest,
  encodeTest,
  explainRefusal,
  missingFailures,
  readListedTest,
  withoutMarks,
  withRealColumns,
  withRealNames,
  writeTestProgram,
  type DebuggedTest,
  type TestLines,
} from './testProgram';
import { readSource, type Source } from './typedHoles';

export const DEBUG_TYPE = 'blood';

const CODELLDB = { extension: 'vadimcn.vscode-lldb', type: 'lldb' } as const;
const PACKAGE_MANIFEST = 'package.blood';
/** What blood calls the `main` of a file without a namespace. */
const BARE_MAIN = 'main';
const VARIABLES_EXPLAINED = 'debugVariablesExplained';
/** Only the first supported version of Blood describes no variables at all. */
const explainNoVariables = (version: string): string =>
  version === MINIMUM_VERSION
    ? `Blood ${version} does not describe variables to the debugger, so their values cannot be shown. Breakpoints, stepping and the call stack work.`
    : 'This version of LLDB does not know the language Blood, so it can leave out the values of variables. Breakpoints, stepping and the call stack work.';
/** blood writes the program under exactly the name that it gets. */
const PROGRAM_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const XCODE_SELECT_TIMEOUT_MS = 10_000;
const ADAPTER_START_TIMEOUT_MS = 10_000;
/** The lowest exit code of a Windows program that a system error ended. */
const WINDOWS_FAILURE = 0xc0_00_00_00;

/** One `main` function, and the package folder in which it is built. */
export type Program = {
  readonly directory: string;
  readonly entry: string;
  /** The manifest names this entry, so blood decides what a short name means. */
  readonly isManifestEntry: boolean;
  /** The program runs this test. It is built from a copy of the project. */
  readonly test?: DebuggedTest;
};

type Choice =
  | ({ readonly _tag: 'Program' } & Program)
  | { readonly _tag: 'Refused'; readonly reason: string }
  | { readonly _tag: 'Cancelled' };

/** What a launch configuration of launch.json asks for. */
export type LaunchRequest = {
  readonly entry: string | undefined;
  readonly root: string | undefined;
  readonly cwd: string | undefined;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** From the test explorer. */
  readonly test: DebuggedTest | undefined;
};

/** What a debug session has to know about the run of its test. */
export type TestSession = {
  readonly run: TestRun;
  /** Aborts when the user cancels the run. */
  readonly signal: AbortSignal;
  /** Set when CodeLLDB takes over. Tells whether that session has started. */
  codeLldb?: Promise<boolean>;
};

/** By `testSession` in the launch configuration. */
export const testSessions = new Map<unknown, TestSession>();

type Adapter =
  | { readonly _tag: 'LldbDap'; readonly path: string }
  | { readonly _tag: 'CodeLldb' }
  | { readonly _tag: 'Missing' };

type Build =
  | { readonly _tag: 'Built' }
  | { readonly _tag: 'Failed'; readonly reason: string }
  | { readonly _tag: 'Cancelled' };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === 'string';

/**
 * The full name of the `main` that a source declares: `main` alone without a
 * namespace. A file can have several namespaces, and each one runs to the next.
 */
export const mainOf = (text: string): string | undefined => {
  const main = scanDeclarations(text).find(
    ({ kind, name }) => kind === 'fn' && name === 'main',
  );
  if (!main) return undefined;
  const above = maskSkipped(text).split('\n').slice(0, main.line).join('\n');
  const namespace = findNamespaces(above).at(-1)?.name;
  return namespace === undefined ? BARE_MAIN : `${namespace}.main`;
};

/**
 * The name becomes an argument of blood and a folder that is removed later, so
 * text such as `../x` or `--release` must not get through. It can come from a
 * manifest of a project that the user has only just opened.
 */
const isFunctionName = (entry: string): boolean =>
  /^[A-Za-z_][\w.#]*$/.test(entry);

/** Returns the reason as text when a configuration has a wrong value. */
export const readLaunch = (
  configuration: Readonly<Record<string, unknown>>,
): LaunchRequest | string => {
  const { entry, root, cwd, args = [], env = {} } = configuration;
  if (configuration['request'] !== 'launch') {
    return 'Blood programs can only be debugged with "request": "launch"';
  }
  if (!Array.isArray(args) || !args.every(isText)) {
    return '"args" must be a list of strings';
  }
  if (!isObject(env) || !Object.values(env).every(isText)) {
    return '"env" must be an object with strings';
  }
  if (root !== undefined && !isText(root)) return '"root" must be a string';
  if (cwd !== undefined && !isText(cwd)) return '"cwd" must be a string';
  if (entry !== undefined && !isText(entry)) return '"entry" must be a string';
  const test = decodeTest(configuration['test']);
  if (configuration['test'] !== undefined && !test) {
    return 'Start a test in the test explorer or beside its line. "test" cannot be written by hand';
  }
  return { entry, root, cwd, args, env: env as Record<string, string>, test };
};

/**
 * Selects lldb-dap in a folder. Debian and Ubuntu add the version of LLVM to
 * the name.
 */
export const pickLldbDap = (
  names: readonly string[],
  platform: string = process.platform,
): string | undefined => {
  if (platform === 'win32') {
    return names.find((name) => name.toLowerCase() === 'lldb-dap.exe');
  }
  if (names.includes('lldb-dap')) return 'lldb-dap';
  return names
    .flatMap((name) => {
      const version = /^lldb-dap-(\d+)$/.exec(name)?.[1];
      return version === undefined ? [] : [{ name, version: Number(version) }];
    })
    .toSorted((a, b) => b.version - a.version)[0]?.name;
};

/**
 * LLVM for Windows needs the DLL of one version of Python. Without it,
 * lldb-dap ends at once and VS Code only says `read error`.
 */
const canStart = async (path: string): Promise<boolean> => {
  if (process.platform !== 'win32') return true;
  const result = await runProcess(path, ['--help'], {
    cwd: dirname(path),
    timeoutMs: ADAPTER_START_TIMEOUT_MS,
  });
  if (result._tag === 'SpawnFailed') return false;
  return result._tag !== 'Exited' || result.code < WINDOWS_FAILURE;
};

const findLldbDap = async (): Promise<string | undefined> => {
  const folders = (process.env['PATH'] ?? '')
    .split(delimiter)
    // A relative entry would resolve inside the opened project.
    .filter((folder) => isAbsolute(folder));
  if (process.platform === 'darwin') {
    // Without the developer tools `xcrun` opens a dialog to install them, and
    // `xcode-select -p` only fails.
    const selected = await runProcess('/usr/bin/xcode-select', ['-p'], {
      cwd: homedir(),
      timeoutMs: XCODE_SELECT_TIMEOUT_MS,
    });
    if (selected._tag === 'Exited' && selected.code === 0) {
      folders.unshift(join(selected.stdout.trim(), 'usr', 'bin'));
    }
  }
  for (const folder of folders) {
    const name = pickLldbDap(await readdir(folder).catch(() => []));
    if (name === undefined) continue;
    const path = join(folder, name);
    const isUsable = await access(path, constants.X_OK).then(
      () => true,
      () => false,
    );
    if (isUsable && (await canStart(path))) return path;
  }
  return undefined;
};

const findAdapter = async (): Promise<Adapter> => {
  const path = await findLldbDap();
  if (path !== undefined) return { _tag: 'LldbDap', path };
  return extensions.getExtension(CODELLDB.extension)
    ? { _tag: 'CodeLldb' }
    : { _tag: 'Missing' };
};

const missingAdapter = (platform: string): string => {
  switch (platform) {
    case 'darwin':
      return 'Debugging Blood needs lldb-dap, which comes with Xcode and its Command Line Tools. Run `xcode-select --install` in a terminal, or install the extension CodeLLDB.';
    case 'win32':
      return 'Debugging Blood needs an lldb-dap.exe on PATH that starts. It comes with LLVM for Windows, and it needs the version of Python that LLVM was built with: python310.dll for LLVM 20. Breakpoints do not work on Windows yet, because Blood 0.0.23 does not tell the debugger about lines.';
    default:
      return 'Debugging Blood needs lldb-dap 18 or newer on PATH. It comes with the package `lldb` of most Linux distributions. The extension CodeLLDB works too.';
  }
};

const reportMissingAdapter = async (): Promise<void> => {
  const action = await window.showErrorMessage(
    missingAdapter(process.platform),
    'Show CodeLLDB',
  );
  if (!action) return;
  await commands.executeCommand(
    'workbench.extensions.search',
    `@id:${CODELLDB.extension}`,
  );
};

const refuse = async (reason: string): Promise<undefined> => {
  const action = await window.showErrorMessage(
    `Cannot debug: ${reason}.`,
    'Show Output',
  );
  if (action) await commands.executeCommand('bloodTools.showOutput');
  return undefined;
};

/**
 * lldb commands for the time before the program is loaded. A login shell on
 * Ubuntu and Fedora names a server for debug symbols. lldb would ask it about
 * the program and the system libraries, which can take a minute.
 */
export const lldbInitCommands = (platform: string): string[] =>
  platform === 'linux'
    ? ['settings set symbols.enable-external-lookup false']
    : [];

/** lldb commands that make a stop useful in a Blood program. */
export const lldbCommands = (program: string): string[] => [
  // Every trap goes through a function such as `__blood_trap_bounds`, so the
  // program stops with its stack and the call stack names the reason.
  `breakpoint set --shlib "${basename(program)}" --func-regex ^__blood_trap_`,
  // The code after a call to a trap often has no line. lldb-dap would then show
  // machine code for the very line that failed, although lldb knows it.
  'settings set stop-disassembly-display never',
  // The compiler contains the standard library, but not as files to show.
  String.raw`settings set target.process.thread.step-avoid-regexp ^(blood\$)?std\.`,
];

/**
 * A failed `assert` ends a test at once with status 1, without a trap. An error
 * that leaves the test ends it later in the same way, when nothing of the test
 * is on the stack any more, so it is no reason to stop.
 */
export const LLDB_TEST_COMMANDS: readonly string[] = [
  'breakpoint set --name _exit --condition "(int)$arg1 == 1" --breakpoint-name bloodAssert',
  'breakpoint set --name __blood_fail_report --auto-continue true --command "breakpoint disable bloodAssert"',
];

/**
 * Asks lldb-dap for no progress messages. When a session ends while lldb still
 * loads symbols, their end never comes, and VS Code keeps them on the screen.
 */
export const correctRequest = (message: unknown): void => {
  if (!isObject(message) || message['command'] !== 'initialize') return;
  const { arguments: options } = message;
  if (isObject(options)) options['supportsProgressReporting'] = false;
};

/** The name of the package that a source belongs to. */
const readPackageName = (file: string): string | undefined => {
  const folder = packageFolder(file, parse(file).root);
  try {
    return parsePackageName(
      readFileSync(join(folder, PACKAGE_MANIFEST), 'utf8'),
    );
  } catch {
    return undefined;
  }
};

/** Blood gives a linker no more of a name, before a hash of its own. */
const LINKED_LENGTH = 64;

/**
 * The name of a function as its source has it. LLDB 21 on Linux does not know
 * the language that newer versions of Blood name, and then it shows the names
 * for the linker, such as `blood$app_app.main$` and a hash. A closure or the
 * copy of a generic function has one more hash, or as much of it as fits.
 */
export const functionName = (
  name: string,
  packageName: string | undefined,
): string =>
  name.replace(/^blood\$(\S+?)\$[\da-f]{32}/, (_, linked: string) => {
    const own =
      linked.length < LINKED_LENGTH
        ? linked
        : linked.replace(/_[\da-f]{8,}$/, '');
    const prefix = `${packageName}_`;
    return own.startsWith(prefix) ? own.slice(prefix.length) : own;
  });

/** A test in the debugger, with the path of its real file. */
export type ShownTest = TestLines & {
  readonly name: string;
  readonly path: string;
};

/** What lldb says once about a program without any variables. */
const saysNoVariables = (message: unknown): boolean =>
  isObject(message) &&
  isObject(message['body']) &&
  isText(message['body']['output']) &&
  message['body']['output'].includes('no plugin for the language');

const isFailedLaunch = (message: unknown): boolean =>
  isObject(message) &&
  message['command'] === 'launch' &&
  message['success'] === false;

/**
 * Corrects a message of the debugger before VS Code sees it.
 *
 * VS Code hands the message itself to a tracker, so a change reaches the
 * editor. Without that, only the comfort described here would be lost.
 */
export const correctMessage = (
  message: unknown,
  version: string,
  fileExists: (path: string) => boolean = existsSync,
  packageNameOf: (file: string) => string | undefined = readPackageName,
  test?: ShownTest,
): void => {
  if (!isObject(message) || !isObject(message['body'])) return;
  const { body } = message;

  const capabilities =
    message['event'] === 'capabilities' ? body['capabilities'] : body;
  if (isObject(capabilities) && 'supportsRestartRequest' in capabilities) {
    // The debugger would restart the old program. VS Code then starts a new
    // session instead, and that builds the present source.
    capabilities['supportsRestartRequest'] = false;
  }

  const { stackFrames } = body;
  if (saysNoVariables(message)) {
    // lldb names another language here, and VS Code can show it as a message.
    body['category'] = 'console';
    body['output'] = `${explainNoVariables(version)}\n`;
  }

  if (test && message['event'] === 'output' && isText(body['output'])) {
    body['output'] = withoutMarks(withRealNames(body['output'], test.name));
  }

  if (message['command'] !== 'stackTrace' || !Array.isArray(stackFrames)) {
    return;
  }
  for (const frame of stackFrames.filter(isObject)) {
    const { name, source } = frame;
    const path = isObject(source) ? source['path'] : undefined;
    if (isText(name) && name.startsWith('blood$')) {
      frame['name'] = functionName(
        name,
        isText(path) ? packageNameOf(path) : undefined,
      );
    }
    const line = Number(frame['line']);
    const isInTest = test !== undefined && path === test.path;
    const isStart = isInTest && line > test.end;
    if (isInTest && line >= test.first && line <= test.last) {
      frame['name'] = test.name;
    }
    const column = Number(frame['column']);
    if (
      isInTest &&
      line === test.shift.line &&
      // Without a column, or in the head, nothing has moved.
      column >= test.shift.from
    ) {
      frame['column'] = column - test.shift.columns;
    }
    if (!isObject(source) || !isText(source['path'])) continue;
    if (!isStart && (source['sourceReference'] || fileExists(source['path']))) {
      continue;
    }
    // Functions of the standard library name a file in the project that does
    // not exist. VS Code would try to open it. What starts a test is in no file.
    delete frame['source'];
    frame['presentationHint'] = 'subtle';
  }
};

/**
 * The variable or its field at an offset, such as `line.price`. Other words
 * are left out: lldb can know a C symbol with the name of a Blood function.
 */
export const variableAt = (
  source: Source,
  offset: number,
): TextRange | undefined => {
  const { code } = source;
  const word = wordAt(code, offset);
  if (!word || /^\s*[({]/.test(code.slice(word.end))) return undefined;
  const start = pathStart(code, word.start);
  const path = code.slice(start, word.end);
  if (path.includes('#') || /(?<!\.)\.$/.test(code.slice(0, start))) {
    return undefined;
  }
  const [head = ''] = path.split('.');
  return findVariable(source, start, head)
    ? { start, end: word.end }
    : undefined;
};

const readProgram = async (directory: string): Promise<Program[]> => {
  const entry = await readFile(join(directory, PACKAGE_MANIFEST), 'utf8').then(
    parseEntry,
    () => undefined,
  );
  return entry === undefined
    ? []
    : [{ directory, entry, isManifestEntry: true }];
};

const listPrograms = async (folder: string): Promise<Program[]> => {
  const files = await listBloodFiles(folder, isOwnSource);
  const programs = await Promise.all(
    files
      .filter((file) => basename(file) === PACKAGE_MANIFEST)
      .map((file) => readProgram(dirname(file))),
  );
  return programs
    .flat()
    .toSorted((a, b) => (a.directory < b.directory ? -1 : 1));
};

/** The nearest folder with a package manifest, not above the project root. */
const packageFolder = (file: string, root: string): string => {
  let folder = dirname(file);
  while (folder !== root && !existsSync(join(folder, PACKAGE_MANIFEST))) {
    const parent = dirname(folder);
    if (parent === folder) return root;
    folder = parent;
  }
  return folder;
};

const askProgram = async (base: string): Promise<Choice> => {
  const programs = await listPrograms(base);
  const [first, ...others] = programs;
  if (!first) {
    return {
      _tag: 'Refused',
      reason: `No package in ${base} has an "entry". Open the file with the main function, or name it as "entry" in launch.json`,
    };
  }
  if (others.length === 0) return { _tag: 'Program', ...first };
  const picked = await window.showQuickPick(
    programs.map((program) => ({
      label: program.entry,
      description: relative(base, program.directory),
      program,
    })),
    { placeHolder: 'Which program do you want to debug?' },
  );
  return picked
    ? { _tag: 'Program', ...picked.program }
    : { _tag: 'Cancelled' };
};

const chooseProgram = async (
  session: BloodSession,
  folder: string | undefined,
  document: TextDocument | undefined,
): Promise<Choice> => {
  const isBlood =
    document?.languageId === 'blood' && document.uri.scheme === 'file';
  if (!isBlood) {
    return folder === undefined
      ? { _tag: 'Refused', reason: 'Open a Blood file or a folder first' }
      : askProgram(folder);
  }
  const root = await session.rootFor(document.uri);
  if (root === undefined) {
    return {
      _tag: 'Refused',
      reason: `${basename(document.uri.fsPath)} is not in a package. Blood compiles such a script under another name, so breakpoints would not work. Add a ${PACKAGE_MANIFEST} to debug it`,
    };
  }
  const directory = packageFolder(document.uri.fsPath, root);
  const entry = mainOf(document.getText());
  if (entry !== undefined) {
    return { _tag: 'Program', directory, entry, isManifestEntry: false };
  }
  const [program] = await readProgram(directory);
  return program ? { _tag: 'Program', ...program } : askProgram(root);
};

const locateProgram = async (
  session: BloodSession,
  { entry, root, test }: LaunchRequest,
  folder: string | undefined,
): Promise<Choice> => {
  if (test) {
    const directory = packageFolder(join(test.root, test.file), test.root);
    return {
      _tag: 'Program',
      directory,
      entry: test.name,
      isManifestEntry: false,
      test,
    };
  }
  if (entry === undefined && root === undefined) {
    return chooseProgram(session, folder, window.activeTextEditor?.document);
  }
  if (folder === undefined && !isAbsolute(root ?? '')) {
    return {
      _tag: 'Refused',
      reason: '"root" must be an absolute path when no folder is open',
    };
  }
  const base = resolve(folder ?? sep, root ?? '.');
  const isFolder = await stat(base).then(
    (found) => found.isDirectory(),
    () => false,
  );
  if (!isFolder) {
    // Otherwise the system says that the compiler does not exist.
    return {
      _tag: 'Refused',
      reason: `"root" in launch.json names ${base}, which is not a folder`,
    };
  }
  if (entry !== undefined) {
    const directory =
      root === undefined ? ((await findProjectRoot(base)) ?? base) : base;
    const [program] = await readProgram(directory);
    const isManifestEntry = program?.entry === entry;
    return { _tag: 'Program', directory, entry, isManifestEntry };
  }
  const [program] = await readProgram(base);
  return program
    ? { _tag: 'Program', ...program }
    : {
        _tag: 'Refused',
        reason: `${join(base, PACKAGE_MANIFEST)} has no "entry". Name the main function as "entry" in launch.json`,
      };
};

/**
 * The debug information holds real paths. When the project was opened through
 * a symbolic link, no breakpoint would match without this.
 */
const mapSources = async (
  directory: string,
): Promise<(readonly [string, string])[]> => {
  const root = (await findProjectRoot(directory)) ?? directory;
  const real = await realpath(root).catch(() => root);
  return real === root ? [] : [[real, root]];
};

/**
 * The test files of a package whose code a test can use, with their place in
 * the copy. A build leaves all of them out.
 */
const listHelpers = async (
  { root, file }: DebuggedTest,
  directory: string,
): Promise<{ path: string; copied: string; text: string }[]> => {
  const inProject = projectPath(root, directory);
  const files = await listBloodFiles(directory, isReadByBlood);
  const helpers = await Promise.all(
    files.map(async (found) => {
      const path = projectPath(root, found);
      const copied = copiedTestFile(path, inProject);
      const isOther = path === file || copied === path;
      if (isOther || packageFolder(found, root) !== directory) return [];
      const text = await readFile(found, 'utf8').catch(() => '');
      const isUseful =
        /^[ \t]*impl\b/m.test(maskSkipped(text)) ||
        scanDeclarations(text).some(
          ({ kind }) => kind !== 'test' && kind !== 'prop',
        );
      return isUseful ? [{ path, copied, text }] : [];
    }),
  );
  return helpers.flat();
};

/**
 * Says why nothing can be debugged while there is no compiler. VS Code asks
 * every provider in turn, and without one it shows an error of its own.
 */
export const registerDebugCheck = (
  isReady: () => boolean,
  findCompiler: FindCompiler,
): Disposable =>
  debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
    resolveDebugConfiguration: async (_folder, configuration) => {
      if (isReady()) return configuration;
      if (!(await requireCompiler(findCompiler))) return undefined;
      // Blood was installed since the last look.
      await commands.executeCommand('bloodTools.restart');
      return configuration;
    },
  });

/** Debugging in lldb with what `blood build --symbols` writes: line tables. */
export const registerDebugging = (
  session: BloodSession,
  storage: Uri,
  state: Memento,
): Disposable & { readonly dispose: () => Promise<void> } => {
  const { output } = session;
  const lifetime = new AbortController();
  /** The program of each debug session, by the id of the session. */
  const running = new Map<string, Program>();
  /** Debug sessions whose program has no description of its variables. */
  const withoutVariables = new Set<string>();
  /** Programs that CodeLLDB starts again without asking this extension. */
  const lent = new Set<string>();
  /** The last step for each build folder. */
  const queues = new Map<string, Promise<unknown>>();

  /** A build and the removal of an older program must not overlap. */
  const enqueue = <Result>(
    folder: string,
    step: () => Promise<Result>,
  ): Promise<Result> => {
    const result = (queues.get(folder) ?? Promise.resolve()).then(step);
    queues.set(
      folder,
      result.catch((error: unknown) => {
        output.warn(`Cannot prepare a debug session: ${String(error)}`);
      }),
    );
    return result;
  };

  const folderOf = (directory: string): string =>
    join(
      storage.fsPath,
      'debug',
      createHash('sha256').update(directory).digest('hex').slice(0, 16),
    );
  const buildFolder = ({
    directory,
    test,
  }: Pick<Program, 'directory' | 'test'>): string =>
    folderOf(test?.root ?? directory);
  const programPath = ({ directory, entry, test }: Program): string => {
    // The title of a test can hold any text.
    const name = test
      ? `test-${createHash('sha256').update(test.name).digest('hex').slice(0, 16)}`
      : entry;
    return join(buildFolder({ directory, test }), name, name + PROGRAM_SUFFIX);
  };

  /** The lines of each test that was built, by its launch configuration. */
  const testLines = new Map<string, TestLines>();
  const shownTest = (encoded: unknown): ShownTest | undefined => {
    const test = decodeTest(encoded);
    const lines = test && testLines.get(encodeTest(test));
    return (
      lines && { ...lines, name: test.name, path: join(test.root, test.file) }
    );
  };

  const mirrors = new Map<string, Mirror>();
  const mirrorOf = (root: string): Mirror => {
    const mirror =
      mirrors.get(root) ?? createMirror(root, join(folderOf(root), 'project'));
    mirrors.set(root, mirror);
    return mirror;
  };

  const runBuild = (
    program: Program,
    entry: string,
    cwd: string,
    store: string,
    signal: AbortSignal,
  ): Promise<ProcessResult> => {
    const args = [
      'build',
      entry,
      '--dev',
      '--symbols',
      '-o',
      programPath(program),
      '--db',
      store,
    ];
    output.debug(`blood ${args.join(' ')} (in ${cwd})`);
    return runProcess(session.binary.path, args, { cwd, signal });
  };

  /** What `blood test` knows about a test and a build does not. */
  const listTest = async (
    { root, name }: DebuggedTest,
    signal: AbortSignal,
  ): Promise<ReturnType<typeof readListedTest>> => {
    // In this form a name can start with `-`.
    const args = ['test', '--list', '--json', `-k=${name}`, '--exact'];
    const store = join(folderOf(root), 'list-store');
    const result = await runProcess(
      session.binary.path,
      [...args, '--db', store],
      { cwd: root, signal },
    );
    return readListedTest(result._tag === 'Exited' ? result.stdout : '', name);
  };

  /**
   * Builds a test in a copy of its project. A function has to name every error
   * that can leave it, and blood tells the next missing one after each build.
   */
  const buildTest = async (
    program: Program,
    test: DebuggedTest,
    signal: AbortSignal,
  ): Promise<ProcessResult | string> => {
    const { root, file, name } = test;
    const mirror = mirrorOf(root);
    const text = await readFile(join(root, file), 'utf8').catch(() => '');
    const directory = projectPath(root, program.directory);
    const failures: string[] = [];
    let helpers: Awaited<ReturnType<typeof listHelpers>> | undefined;
    for (;;) {
      const written = writeTestProgram(text, test, failures);
      if (written._tag === 'NoTestProgram') return written.reason;
      const copied = await mirror.update(
        // Without the empty texts, a copy would stand beside its original.
        new Map([
          [file, ''],
          [copiedTestFile(file, directory), written.text],
          ...(helpers ?? []).flatMap((helper): [string, string][] => [
            [helper.path, ''],
            [helper.copied, helper.text],
          ]),
        ]),
      );
      if (!copied) return 'the project is too big to copy';
      const result = await runBuild(
        program,
        written.entry,
        join(mirror.folder, directory),
        // blood binds a store to the folder that used it first. The program of
        // the project has another one, or it would be built from this copy.
        join(folderOf(root), 'test-store'),
        signal,
      );
      if (result._tag !== 'Exited') return result;
      const stderr = withRealColumns(
        withRealNames(withoutFolder(result.stderr, mirror.folder), name),
        file,
        written.lines.shift,
      );
      if (result.code === 0) {
        testLines.set(encodeTest(test), written.lines);
        return { ...result, stderr };
      }
      const missing = missingFailures(result.stderr).filter(
        (failure) => !failures.includes(failure),
      );
      if (missing.length > 0) {
        failures.push(...missing);
        continue;
      }
      if (
        !helpers &&
        // A name, a method or an `impl` that another file can have.
        /rejected (?:unbound_name|dot_call|trait_impl)/.test(stderr)
      ) {
        // Only now, because a mistake in another test file would stop a build
        // that works without it.
        helpers = await listHelpers(test, program.directory);
        if (helpers.length > 0) continue;
      }
      return explainRefusal(stderr, text) ?? { ...result, stderr };
    }
  };

  const prepareTest = async (
    program: Program,
    test: DebuggedTest,
    signal: AbortSignal,
  ): Promise<ProcessResult | string> => {
    const [result, { isOnFibers, refusal }] = await Promise.all([
      buildTest(program, test, signal),
      listTest(test, signal),
    ]);
    // Without an answer from the list, nothing is known about the test.
    if (signal.aborted) return { _tag: 'Cancelled' };
    if (!isText(result) && result._tag === 'Cancelled') return result;
    if (isOnFibers) {
      return 'it runs on fibers and a clock that only the virtual machine of `blood test` has. In a debugger it would give another result';
    }
    const isBuilt =
      !isText(result) && result._tag === 'Exited' && result.code === 0;
    // A mistake in another test file stops `blood test`, but not a build.
    return isBuilt && refusal !== undefined ? refusal : result;
  };

  const compile = async (
    program: Program,
    cancel: AbortSignal,
  ): Promise<ProcessResult | string> => {
    const { directory, entry, test } = program;
    const folder = buildFolder(program);
    const signal = AbortSignal.any([cancel, lifetime.signal]);
    // With a store of its own, the build need not wait in the queue of the
    // session, where a long test run could hold it up.
    const step = async (): Promise<ProcessResult | string> => {
      if (signal.aborted) return { _tag: 'Cancelled' };
      return test
        ? prepareTest(program, test, signal)
        : runBuild(program, entry, directory, join(folder, 'store'), signal);
    };
    // Another build of the queue can take long.
    const result = await untilAborted(signal, enqueue(folder, step));
    return result ?? { _tag: 'Cancelled' };
  };

  const build = async (
    program: Program,
    stopped?: AbortSignal,
  ): Promise<Build> => {
    const { directory, entry, isManifestEntry, test } = program;
    const result = await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: `Building ${entry} for the debugger`,
        cancellable: true,
      },
      (_progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        return compile(
          program,
          stopped ? AbortSignal.any([abort.signal, stopped]) : abort.signal,
        );
      },
    );
    if (isText(result)) return { _tag: 'Failed', reason: result };
    if (result._tag === 'Cancelled') return { _tag: 'Cancelled' };
    if (result._tag !== 'Exited') {
      return {
        _tag: 'Failed',
        reason:
          result._tag === 'SpawnFailed' ? result.message : 'it took too long',
      };
    }
    const text = result.stderr.trim();
    if (result.code === 0) {
      // For example that `dsymutil` is missing.
      if (text !== '') output.warn(`blood build ${entry}: ${text}`);
      // blood takes `main` for `app.main` when no other `main` is loaded.
      const built = /^ok: built (\S+) ->/m.exec(result.stdout)?.[1];
      const isOther =
        built !== undefined && built !== entry.replaceAll('r#', '');
      if (isOther && !isManifestEntry && !test) {
        return {
          _tag: 'Failed',
          reason: `The package does not load a function with the full name ${entry}, and blood would start ${built} instead. Files in the "unloaded" folders of ${PACKAGE_MANIFEST} cannot be debugged`,
        };
      }
      return { _tag: 'Built' };
    }
    output.error(`blood build ${entry} failed in ${directory}:\n${text}`);
    if (entry === BARE_MAIN && text.includes('exactly one build entry')) {
      return {
        _tag: 'Failed',
        reason:
          'The package has several main functions, and this one needs a name of its own. Write a `namespace` line at the top of its file',
      };
    }
    return {
      _tag: 'Failed',
      reason: text.split('\n', 1)[0] || `exit status ${result.code}`,
    };
  };

  const release = (id: string): Promise<void> => {
    const program = running.get(id);
    running.delete(id);
    if (program === undefined) return Promise.resolve();
    const path = programPath(program);
    if (lent.has(path)) return Promise.resolve();
    return enqueue(buildFolder(program), async () => {
      const isUsed = [...running.values()].some(
        (other) => programPath(other) === path,
      );
      if (!isUsed) await rm(dirname(path), WHOLE_FOLDER);
    });
  };

  /** Tells whether the program runs in CodeLLDB. */
  const startCodeLldb = async (
    folder: WorkspaceFolder | undefined,
    configuration: DebugConfiguration,
    program: Program,
    own: TestSession | undefined,
  ): Promise<boolean> => {
    const built = await build(program, own?.signal);
    if (built._tag === 'Cancelled') return false;
    if (built._tag === 'Failed') {
      // The run of a test must not wait until the user closes the message.
      void refuse(`blood cannot build ${program.entry}: ${built.reason}`);
      return false;
    }
    lent.add(programPath(program));
    // A new start lets CodeLLDB complete the configuration in its own way.
    return debug.startDebugging(folder, configuration, {
      noDebug: configuration['noDebug'] === true,
      ...(own ? { testRun: own.run } : {}),
    });
  };

  /** The debug information of a test names the files of the copy. */
  const mapTestSources = async (
    test: DebuggedTest,
    directory: string,
  ): Promise<(readonly [string, string])[]> => {
    const { root, file } = test;
    const { folder } = mirrorOf(root);
    await mkdir(folder, { recursive: true });
    const copy = await realpath(folder);
    const copied = copiedTestFile(file, projectPath(root, directory));
    // lldb takes the first that fits. The build tells only later whether the
    // test uses code of the other test files.
    return [
      [join(copy, copied), join(root, file)],
      ...(await listHelpers(test, directory)).map(
        (helper) =>
          [join(copy, helper.copied), join(root, helper.path)] as const,
      ),
      [copy, root],
    ];
  };

  const resolveLaunch = async (
    workspaceFolder: WorkspaceFolder | undefined,
    configuration: DebugConfiguration,
  ): Promise<DebugConfiguration | undefined> => {
    const request = readLaunch(configuration);
    if (isText(request)) return refuse(request);

    const document = window.activeTextEditor?.document;
    const folder =
      workspaceFolder ??
      (document && workspace.getWorkspaceFolder(document.uri)) ??
      workspace.workspaceFolders?.[0];
    const base = folder?.uri.fsPath;
    const choice = await locateProgram(session, request, base);
    if (choice._tag === 'Cancelled') return undefined;
    if (choice._tag === 'Refused') return refuse(choice.reason);
    if (!choice.test && !isFunctionName(choice.entry)) {
      return refuse(
        `The entry "${choice.entry}" is not the full name of a function, such as app.main`,
      );
    }

    const adapter = await findAdapter();
    if (adapter._tag === 'Missing') {
      void reportMissingAdapter();
      return undefined;
    }

    const { directory, entry, isManifestEntry, test } = choice;
    const program = programPath(choice);
    const sources = test
      ? await mapTestSources(test, directory)
      : await mapSources(directory);
    const lldb =
      configuration['noDebug'] === true
        ? []
        : [...lldbCommands(program), ...(test ? LLDB_TEST_COMMANDS : [])];
    const lldbInit = lldbInitCommands(process.platform);
    const ownInit: unknown = configuration['initCommands'];
    // Those of the user come later, so they can turn the lookup on again.
    const userInit = Array.isArray(ownInit) ? ownInit.filter(isText) : [];
    const launch = {
      ...configuration,
      // The title of a test is in `test`, where it is no variable.
      entry: test ? undefined : entry,
      isManifestEntry,
      root: directory,
      program,
      args: request.args,
      // As with `blood run`, which the tasks start in the package, and with
      // `blood test`, which runs in the project.
      cwd: resolve(base ?? directory, request.cwd ?? test?.root ?? directory),
    };
    if (adapter._tag === 'LldbDap') {
      return {
        ...launch,
        // Older versions of lldb-dap know only this form.
        env: Object.entries(request.env).map(([name, value]) =>
          [name, value].join('='),
        ),
        sourceMap: sources,
        // The question mark keeps the commands out of the debug console.
        initCommands: [
          ...lldbInit.map((command) => `?${command}`),
          ...userInit,
        ],
        preRunCommands: lldb.map((command) => `?${command}`),
      };
    }
    const own = testSessions.get(configuration['testSession']);
    const started = startCodeLldb(
      folder,
      {
        ...launch,
        type: CODELLDB.type,
        env: request.env,
        sourceMap: Object.fromEntries(sources),
        initCommands: [...lldbInit, ...userInit],
        preRunCommands: lldb,
      },
      choice,
      own,
    ).catch((error: unknown) => {
      output.error(String(error));
      return false;
    });
    if (own) own.codeLldb = started;
    return undefined;
  };

  const provide = async (
    folder: WorkspaceFolder | undefined,
  ): Promise<DebugConfiguration[]> => {
    const programs = folder ? await listPrograms(folder.uri.fsPath) : [];
    const shared = { type: DEBUG_TYPE, request: 'launch' };
    if (!folder || programs.length === 0) {
      return [{ ...shared, name: 'Debug Blood program' }];
    }
    return programs.map(({ directory, entry }) => ({
      ...shared,
      name: `Debug ${entry}`,
      entry,
      root: [
        '${workspaceFolder}',
        ...relative(folder.uri.fsPath, directory).split(sep).filter(Boolean),
      ].join('/'),
    }));
  };

  const isOurs = (configuration: DebugConfiguration): boolean => {
    const program: unknown = configuration['program'];
    return (
      configuration.type === DEBUG_TYPE ||
      (isText(program) && lent.has(program))
    );
  };

  /** Runs at each start, also after Restart, which does not resolve again. */
  const createAdapter = async (
    id: string,
    configuration: DebugConfiguration,
  ): Promise<DebugAdapterExecutable> => {
    const { root, entry: main, isManifestEntry } = configuration;
    const test = decodeTest(configuration['test']);
    const entry: string = test?.name ?? main;
    const program: Program = {
      directory: root,
      entry,
      isManifestEntry: isManifestEntry === true,
      ...(test ? { test } : {}),
    };
    running.set(id, program);
    const own = testSessions.get(configuration['testSession']);
    const built = await build(program, own?.signal);
    const adapter = built._tag === 'Built' ? await findAdapter() : undefined;
    if (adapter?._tag === 'LldbDap') {
      return new DebugAdapterExecutable(adapter.path);
    }
    // The removal waits for other builds, and the user should not.
    void release(id);
    if (built._tag === 'Cancelled') throw new CancellationError();
    // VS Code shows the text of this error.
    throw new Error(
      built._tag === 'Failed'
        ? `Blood cannot build ${entry}: ${built.reason}`
        : missingAdapter(process.platform),
    );
  };

  const explainVariables = async (): Promise<void> => {
    if (state.get<boolean>(VARIABLES_EXPLAINED)) return;
    await state.update(VARIABLES_EXPLAINED, true);
    await window.showInformationMessage(
      explainNoVariables(session.binary.version),
    );
  };

  const trackerFactory = {
    createDebugAdapterTracker: ({
      id,
      configuration,
    }: Pick<DebugSession, 'id' | 'configuration'>) => {
      // Another build of the same test can move its lines during this session.
      const shown = shownTest(configuration['test']);
      return isOurs(configuration)
        ? {
            onWillReceiveMessage: (message: unknown) => {
              if (configuration.type === DEBUG_TYPE) correctRequest(message);
            },
            onDidSendMessage: (message: unknown) => {
              // VS Code reports no end of a session whose launch has failed.
              if (isFailedLaunch(message)) void release(id);
              if (saysNoVariables(message)) {
                withoutVariables.add(id);
                void explainVariables();
              }
              correctMessage(
                message,
                session.binary.version,
                existsSync,
                readPackageName,
                shown,
              );
            },
          }
        : undefined;
    },
  };

  const subscriptions = Disposable.from(
    debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
      provideDebugConfigurations: provide,
      resolveDebugConfiguration: (_folder, configuration) =>
        // F5 without a launch.json sends an empty configuration.
        configuration.type
          ? configuration
          : {
              ...configuration,
              type: DEBUG_TYPE,
              request: 'launch',
              name: 'Debug Blood program',
            },
      resolveDebugConfigurationWithSubstitutedVariables: resolveLaunch,
    }),
    debug.registerDebugConfigurationProvider(
      DEBUG_TYPE,
      { provideDebugConfigurations: provide },
      DebugConfigurationProviderTriggerKind.Dynamic,
    ),
    debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
      createDebugAdapterDescriptor: ({ id, configuration }) =>
        createAdapter(id, configuration),
    }),
    debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, trackerFactory),
    debug.registerDebugAdapterTrackerFactory(CODELLDB.type, trackerFactory),
    debug.onDidTerminateDebugSession(({ id }) => {
      withoutVariables.delete(id);
      void release(id);
    }),
    // Without this VS Code asks for the value of every word under the mouse.
    // An empty answer keeps the normal hover.
    languages.registerEvaluatableExpressionProvider(
      { language: 'blood' },
      {
        provideEvaluatableExpression: (document, position) => {
          const id = debug.activeDebugSession?.id;
          if (id !== undefined && withoutVariables.has(id)) return undefined;
          const found = variableAt(
            readSource(document.getText()),
            document.offsetAt(position),
          );
          return (
            found &&
            new EvaluatableExpression(
              new Range(
                document.positionAt(found.start),
                document.positionAt(found.end),
              ),
            )
          );
        },
      },
    ),
  );

  return {
    dispose: async () => {
      subscriptions.dispose();
      lifetime.abort();
      await Promise.all(
        [...queues.keys()].map((folder) =>
          enqueue(folder, () => rm(folder, WHOLE_FOLDER)),
        ),
      );
    },
  };
};
