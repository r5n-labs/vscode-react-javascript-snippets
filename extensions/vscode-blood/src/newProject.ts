import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

import {
  commands,
  ProgressLocation,
  Uri,
  window,
  workspace,
  type Disposable,
  type LogOutputChannel,
  type Memento,
} from 'vscode';

import { describeBinary, type BinaryLookup, type BloodBinary } from './binary';
import { runProcess } from './process';
import { findProjectRoot } from './roots';

const WALKTHROUGH = 'r5n.blood-tools#bloodTools.start';
/** The file to show once the window of a new project has started. */
const FIRST_FILE = 'newProjectFirstFile';
const WORKSPACE_MANIFEST = 'workspace.blood';
const TIMEOUT_MS = 60_000;
const TITLE = 'New Blood Project';

export type FindCompiler = () => Promise<BinaryLookup>;

export type NewProjectOptions = {
  readonly findCompiler: FindCompiler;
  readonly memory: Memento;
  readonly output: LogOutputChannel;
};

export type NewProjectResult =
  | { readonly _tag: 'Created'; readonly files: readonly string[] }
  | {
      readonly _tag: 'Refused';
      /** The name that blood gives the reason, such as `already_exists`. */
      readonly reason: string;
      readonly message: string;
    }
  | { readonly _tag: 'Failed'; readonly message: string };

const KINDS = [
  {
    label: 'Package',
    detail: 'A program with a main function and a test.',
    flags: [],
  },
  {
    label: 'Library',
    detail: 'Code for other packages, with a test.',
    flags: ['--lib'],
  },
  {
    label: 'Workspace',
    detail: 'An empty list of packages that belong together.',
    flags: ['--workspace'],
  },
] as const;

type Kind = (typeof KINDS)[number];

/** Finds the compiler for a command, or tells the user why it cannot run. */
export const requireCompiler = async (
  findCompiler: FindCompiler,
): Promise<BloodBinary | undefined> => {
  if (!workspace.isTrusted) {
    const action = await window.showWarningMessage(
      'Blood does not run until you trust this workspace.',
      'Manage Workspace Trust',
    );
    if (action) await commands.executeCommand('workbench.trust.manage');
    return undefined;
  }
  const lookup = await findCompiler();
  if (lookup._tag === 'Found') return lookup.binary;

  if (lookup._tag === 'Unusable') {
    const action = await window.showErrorMessage(
      `${describeBinary(lookup)}.`,
      'Open Settings',
    );
    if (action) {
      await commands.executeCommand(
        'workbench.action.openSettings',
        'bloodTools.path',
      );
    }
    return undefined;
  }
  const action = await window.showErrorMessage(
    lookup._tag === 'Outdated'
      ? `${describeBinary(lookup)}. Update it with "blood update".`
      : 'Blood is not installed or could not be found.',
    'Get Started',
  );
  if (action) {
    await commands.executeCommand(
      'workbench.action.openWalkthrough',
      WALKTHROUGH,
    );
  }
  return undefined;
};

/** Reads the answer of `blood --json new`; undefined if it is not one. */
export const parseNewProject = (
  output: string,
): NewProjectResult | undefined => {
  let answer: unknown;
  try {
    answer = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (typeof answer !== 'object' || answer === null) return undefined;
  if ('files' in answer && Array.isArray(answer.files)) {
    return {
      _tag: 'Created',
      files: answer.files.filter((file) => typeof file === 'string'),
    };
  }
  if (!('error' in answer) || !('message' in answer)) return undefined;
  return {
    _tag: 'Refused',
    reason: String(answer.error),
    // `--name` is advice for the terminal. The command asks for the name.
    message: String(answer.message).replace(
      / \(pass --name .*\)$| or pass --name PKG$/,
      '',
    ),
  };
};

/** A first proposal only: blood decides which names are valid. */
export const proposePackageName = (folderName: string): string =>
  folderName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/g, '_')
    .replace(/^(?=\d)/, '_');

const createProject = async (
  binary: BloodBinary,
  folder: string,
  flags: readonly string[],
): Promise<NewProjectResult> => {
  const result = await runProcess(
    binary.path,
    ['--json', 'new', folder, ...flags],
    // A manifest in the working directory can pin another compiler.
    { cwd: homedir(), timeoutMs: TIMEOUT_MS },
  );
  if (result._tag === 'Exited') {
    return (
      parseNewProject(result.stdout) ?? {
        _tag: 'Failed',
        message: `blood new exited with status ${result.code}. ${result.stderr.trim()}`,
      }
    );
  }
  return {
    _tag: 'Failed',
    message:
      result._tag === 'SpawnFailed'
        ? result.message
        : 'blood new did not finish',
  };
};

/**
 * What blood says against the package name, if another name can help. A
 * reserved name in the path itself, such as a folder called `con`, stays
 * refused with every package name.
 */
const nameProblem = (
  result: NewProjectResult,
  folder: string,
): string | undefined => {
  if (result._tag !== 'Refused') return undefined;
  const { reason, message } = result;
  if (reason === 'bad_package_name') return message;
  if (reason !== 'reserved_name') return undefined;
  const [, refused] = /^'(.*?)'/.exec(message) ?? [];
  return refused === undefined || folder.split(sep).includes(refused)
    ? undefined
    : message;
};

/** Asks for another package name for as long as blood refuses the present one. */
const createWithName = async (
  binary: BloodBinary,
  folder: string,
  flags: readonly string[],
  name?: string,
): Promise<NewProjectResult | undefined> => {
  const result = await window.withProgress(
    { location: ProgressLocation.Notification, title: 'Creating the project' },
    () =>
      createProject(binary, folder, [
        ...flags,
        ...(name === undefined ? [] : [`--name=${name}`]),
      ]),
  );
  const problem = nameProblem(result, folder);
  if (problem === undefined) return result;
  const other = await window.showInputBox({
    title: `${TITLE}: Package Name`,
    prompt: problem,
    value: name ?? proposePackageName(basename(folder)),
    ignoreFocusOut: true,
  });
  return other === undefined
    ? undefined
    : createWithName(binary, folder, flags, other.trim());
};

const entriesOf = async (folder: string): Promise<string[]> =>
  (await readdir(folder).catch(() => [])).filter(
    (name) => name !== '.git' && name !== '.DS_Store',
  );

const askNewFolder = async (): Promise<string | undefined> => {
  const open = workspace.workspaceFolders?.[0];
  const [parent] =
    (await window.showOpenDialog({
      title: 'Choose where to create the folder of the project',
      openLabel: 'Create Project Here',
      canSelectFiles: false,
      canSelectFolders: true,
      ...(open ? { defaultUri: open.uri } : {}),
    })) ?? [];
  if (!parent) return undefined;
  const name = await window.showInputBox({
    title: `${TITLE}: Folder Name`,
    prompt: `The folder is created in ${parent.fsPath}.`,
    placeHolder: 'my-app',
    ignoreFocusOut: true,
    validateInput: (value) =>
      /^\.{0,2}$|[/\\]/.test(value.trim())
        ? 'Write the name of one folder.'
        : undefined,
  });
  return name === undefined ? undefined : join(parent.fsPath, name.trim());
};

/** An open folder without a project can become one itself. */
const askFolder = async (): Promise<string | undefined> => {
  const open = (workspace.workspaceFolders ?? []).filter(
    ({ uri }) => uri.scheme === 'file',
  );
  const free = await Promise.all(
    open.map(async ({ uri }) =>
      (await findProjectRoot(uri.fsPath)) === undefined ? [uri.fsPath] : [],
    ),
  );
  const places = free.flat().map((folder) => ({
    label: `Use "${basename(folder)}"`,
    detail: folder,
    folder,
  }));
  if (places.length === 0) return askNewFolder();

  const place = await window.showQuickPick(
    [...places, { label: 'Create a New Folder...', folder: undefined }],
    { title: TITLE, placeHolder: 'Where do you want to create the project?' },
  );
  return place && (place.folder ?? askNewFolder());
};

const mayUse = async (folder: string): Promise<boolean> => {
  if ((await entriesOf(folder)).length === 0) return true;
  const action = await window.showWarningMessage(
    `"${basename(folder)}" is not empty. Create the project in it?`,
    {
      modal: true,
      detail: 'Blood adds its files and does not change the present ones.',
    },
    'Create Project',
  );
  return action !== undefined;
};

/**
 * The workspace above a new package that does not list it as a member. blood
 * then treats the package as a project of its own.
 */
export const findMissingMember = async (
  folder: string,
): Promise<
  { readonly manifest: string; readonly member: string } | undefined
> => {
  const [above, own] = await Promise.all([
    findProjectRoot(dirname(folder)),
    findProjectRoot(folder),
  ]);
  if (above === undefined || own !== folder) return undefined;
  const manifest = join(above, WORKSPACE_MANIFEST);
  const isWorkspace = await stat(manifest).then(
    (found) => found.isFile(),
    () => false,
  );
  return isWorkspace
    ? { manifest, member: relative(above, folder).split(sep).join('/') }
    : undefined;
};

const showFile = async (path: string): Promise<void> => {
  await window.showTextDocument(Uri.file(path), { preview: false });
};

const openProject = async (
  folder: string,
  { label }: Kind,
  files: readonly string[],
  memory: Memento,
): Promise<void> => {
  const missing =
    label === 'Workspace' ? undefined : await findMissingMember(folder);
  const advice =
    missing &&
    `To make it part of the workspace above it, add "${missing.member}" to the members in ${missing.manifest}.`;
  const firstFile =
    files.find((file) => /[/\\](?:main|lib)\.blood$/.test(file)) ??
    files.find((file) => file.endsWith('.blood'));

  if (workspace.getWorkspaceFolder(Uri.file(folder))) {
    if (firstFile !== undefined) await showFile(firstFile);
    if (!missing || advice === undefined) return;
    const action = await window.showInformationMessage(
      `The package was created. ${advice}`,
      'Open workspace.blood',
    );
    if (action) await showFile(missing.manifest);
    return;
  }

  const hasOpenFolder = (workspace.workspaceFolders ?? []).length > 0;
  const action =
    hasOpenFolder || advice !== undefined
      ? await window.showInformationMessage(
          [`"${basename(folder)}" was created.`, advice ?? ''].join(' ').trim(),
          'Open',
          'Open in New Window',
        )
      : 'Open';
  if (!action) return;
  await memory.update(FIRST_FILE, firstFile);
  await commands.executeCommand('vscode.openFolder', Uri.file(folder), {
    forceNewWindow: action === 'Open in New Window',
  });
};

const newProject = async ({
  findCompiler,
  memory,
  output,
}: NewProjectOptions): Promise<void> => {
  const binary = await requireCompiler(findCompiler);
  if (!binary) return;
  const kind = await window.showQuickPick(KINDS, {
    title: TITLE,
    placeHolder: 'What do you want to create?',
  });
  if (!kind) return;
  const folder = await askFolder();
  if (folder === undefined || !(await mayUse(folder))) return;

  // blood refuses a link as the folder, even if it leads to a folder.
  const target = await realpath(folder).catch(() => folder);
  const result = await createWithName(binary, target, kind.flags);
  if (!result) return;
  if (result._tag !== 'Created') {
    output.error(`blood new ${folder}: ${result.message}`);
    await window.showErrorMessage(
      `The project was not created: ${result.message}`,
    );
    return;
  }
  output.info(`Created ${result.files.join(', ')}`);
  // The window knows the folder by the path that the user chose.
  const files = result.files.map((file) =>
    join(folder, relative(target, file)),
  );
  await openProject(folder, kind, files, memory);
};

/** Opening a folder restarts the extension, so the file is shown after that. */
const showFirstFile = async (memory: Memento): Promise<void> => {
  const file = memory.get<string>(FIRST_FILE);
  if (file === undefined) return;
  if (!workspace.getWorkspaceFolder(Uri.file(file))) return;
  await memory.update(FIRST_FILE, undefined);
  await showFile(file);
};

/** It works without a compiler too: the command then says what is missing. */
export const registerNewProject = (options: NewProjectOptions): Disposable => {
  showFirstFile(options.memory).catch((error: unknown) => {
    options.output.warn(`Cannot show the new project: ${String(error)}`);
  });
  return commands.registerCommand('bloodTools.newProject', () =>
    newProject(options),
  );
};
