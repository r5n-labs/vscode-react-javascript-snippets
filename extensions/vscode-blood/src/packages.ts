import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

/**
 * How blood writes the folder of fetched packages in the paths of a project.
 * Up to Blood 0.0.22 it is also the real place. Newer versions read the
 * packages from one cache for all projects, but still print these paths.
 */
export const PACKAGES = '.blood/pkgs';

/** Each package is in a folder that has the hash of its files as a name. */
const LOCKED_HASH = /\bhash\s*:\s*"blake3:([\da-f]{64})"/g;
const IN_PACKAGE = /(?:^|[\\/])[\da-f]{64}(?:[\\/]|$)/;

/** Whether a file belongs to a fetched package, wherever blood keeps those. */
export const isInFetchedPackage = (path: string): boolean =>
  IN_PACKAGE.test(path);

/** Where Blood 0.0.23 and newer keep the packages of all projects. */
export const packageCache = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string | undefined => {
  const isWindows = platform === 'win32';
  const { isAbsolute, join: joinPath } = isWindows ? win32 : posix;
  const own = environment['BLOOD_PKG_CACHE'];
  if (own) return isAbsolute(own) ? own : undefined;

  const root = (): string => {
    const chosen = environment['BLOOD_CACHE_DIR'];
    if (chosen) return chosen;
    const local = environment['LOCALAPPDATA'];
    if (isWindows && local) return joinPath(local, 'blood', 'cache');
    const shared = environment['XDG_CACHE_HOME'];
    // blood ignores a relative one, as the XDG specification asks.
    return !isWindows && shared && isAbsolute(shared)
      ? joinPath(shared, 'blood')
      : joinPath(home, '.cache', 'blood');
  };
  const folder = root();
  return isAbsolute(folder) ? joinPath(folder, 'v1', 'pkgs') : undefined;
};

export type PackageFolder = {
  /** The folder as blood writes it, from the project root. */
  readonly name: string;
  /** The folder on this computer. */
  readonly path: string;
};

/** The fetched packages that the `package.lock` of a project names. */
export const findPackageFolders = async (
  root: string,
  cache: string | undefined = packageCache(),
): Promise<PackageFolder[]> => {
  const lock = await readFile(join(root, 'package.lock'), 'utf8').catch(
    () => '',
  );
  const hashes = new Set(
    Array.from(lock.matchAll(LOCKED_HASH), ([, hash = '']) => hash),
  );
  const parents = [
    join(root, PACKAGES),
    ...(cache === undefined ? [] : [cache]),
  ];
  const found = await Promise.all(
    Array.from(hashes, async (hash) => {
      for (const parent of parents) {
        const path = join(parent, hash);
        const entry = await stat(path).catch(() => undefined);
        if (entry?.isDirectory())
          return [{ name: `${PACKAGES}/${hash}`, path }];
      }
      return [];
    }),
  );
  return found.flat();
};
