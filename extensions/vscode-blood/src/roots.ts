import { readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

const PACKAGE_MANIFEST = 'package.blood';
const WORKSPACE_MANIFEST = 'workspace.blood';

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

/** Blanks `//` comments, but not the text of strings that contain `//`. */
const withoutComments = (manifest: string): string =>
  manifest.replaceAll(
    /("(?:[^"\\\n]|\\.)*")|\/\/.*/g,
    (match, text?: string) => text ?? ' '.repeat(match.length),
  );

/** Reads `entry: "app.main"`, the program that a package starts. */
export const parseEntry = (manifest: string): string | undefined =>
  /\bentry\s*:\s*"([^"\\]+)"/.exec(withoutComments(manifest))?.[1];

/** Reads `name: "app"` of a package, not the name of a dependency. */
export const parsePackageName = (manifest: string): string | undefined =>
  /\bname\s*:\s*"([^"\\]+)"/.exec(
    withoutComments(manifest).replaceAll(/\bDep\s*\{[^}]*\}/g, ''),
  )?.[1];

export type ToolchainPin = {
  readonly version: string;
  /** Where the quoted version is in the manifest. */
  readonly start: number;
  readonly end: number;
};

export const findToolchainPin = (
  manifest: string,
): ToolchainPin | undefined => {
  const match = /\btoolchain\s*:\s*("([^"]*)")/d.exec(
    withoutComments(manifest),
  );
  const [start, end] = match?.indices?.[1] ?? [];
  const version = match?.[2];
  if (version === undefined || start === undefined || end === undefined) {
    return undefined;
  }
  return { version, start, end };
};

export const parseToolchainPin = (manifest: string): string | undefined =>
  findToolchainPin(manifest)?.version;

/** The manifest that blood reads for a project root. */
export const rootManifest = async (root: string): Promise<string> => {
  const workspaceManifest = join(root, WORKSPACE_MANIFEST);
  return (await isFile(workspaceManifest))
    ? workspaceManifest
    : join(root, PACKAGE_MANIFEST);
};

/** The compiler version that a project root asks for, if it names one. */
export const readToolchainPin = async (
  root: string,
): Promise<string | undefined> => {
  try {
    return parseToolchainPin(await readFile(await rootManifest(root), 'utf8'));
  } catch {
    return undefined;
  }
};

/** Reads `members: ["app", "libs/*"]`, or undefined if there is no such list. */
export const parseWorkspaceMembers = (
  manifest: string,
): string[] | undefined => {
  const list = /\bmembers\s*:\s*\[([^\]]*)\]/.exec(
    withoutComments(manifest),
  )?.[1];
  return list === undefined
    ? undefined
    : [...list.matchAll(/"([^"\\]*)"/g)].flatMap(([, member]) =>
        member === undefined ? [] : [member],
      );
};

/** Applies the member forms blood accepts: exact, `dir/*`, `dir/**`, `**`. */
export const isWorkspaceMember = (
  members: readonly string[],
  packagePath: string,
): boolean => {
  const target = packagePath.split('/');
  return members.some((member) => {
    if (member.includes('//')) return false;
    const deep = member === '**' || member.endsWith('/**');
    const wildcard = deep || member.endsWith('/*');
    const parent = (wildcard ? member.slice(0, deep ? -2 : -1) : member)
      .split('/')
      .filter((segment) => segment !== '' && segment !== '.');
    if (parent.some((segment, index) => segment !== target[index])) {
      return false;
    }
    const rest = target.slice(parent.length);
    if (!wildcard) return rest.length === 0;
    return (
      rest.length > 0 &&
      (deep || rest.length === 1) &&
      !rest.some((segment) => segment.startsWith('.'))
    );
  });
};

/** Like blood, stays at the workspace when its manifest cannot be read. */
const workspaceOwns = async (
  workspaceRoot: string,
  packageRoot: string,
): Promise<boolean> => {
  try {
    const members = parseWorkspaceMembers(
      await readFile(join(workspaceRoot, WORKSPACE_MANIFEST), 'utf8'),
    );
    const packagePath = relative(workspaceRoot, packageRoot)
      .split(sep)
      .join('/');
    return members === undefined || isWorkspaceMember(members, packagePath);
  } catch {
    return true;
  }
};

/**
 * Finds the folder blood treats as the project root. It follows the compiler's
 * rule: the nearest `workspace.blood` that contains the package, otherwise the
 * nearest `package.blood`. blood itself never searches downwards.
 */
export const findProjectRoot = async (
  directory: string,
): Promise<string | undefined> => {
  let packageRoot: string | undefined;
  let current = directory;

  for (;;) {
    if (await isFile(join(current, WORKSPACE_MANIFEST))) {
      if (packageRoot === undefined) return current;
      return (await workspaceOwns(current, packageRoot))
        ? current
        : packageRoot;
    }
    if (
      packageRoot === undefined &&
      (await isFile(join(current, PACKAGE_MANIFEST)))
    ) {
      packageRoot = current;
    }
    const parent = dirname(current);
    if (parent === current) return packageRoot;
    current = parent;
  }
};
