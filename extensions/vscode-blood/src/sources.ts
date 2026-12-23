import { readdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

/** Selects files and folders by name. The top is the listed folder itself. */
type NameFilter = (name: string, isAtTop: boolean) => boolean;

/** Folders at the top of a workspace folder that a matcher does not search. */
const NOT_SEARCHED = new Set(['.git', '.blood', 'target']);

/** What blood reads in a package. It reads `target` and `node_modules` too. */
export const isReadByBlood: NameFilter = (name) => !name.startsWith('.');

/** What a user writes: no build output and no installed packages. */
export const isOwnSource: NameFilter = (name) =>
  !name.startsWith('.') && name !== 'target' && name !== 'node_modules';

/**
 * What the problem matchers search. They also look in a `node_modules` below
 * the top, but in a big repository that takes longer than VS Code waits.
 */
export const isSearchedByMatchers: NameFilter = (name, isAtTop) =>
  name !== 'node_modules' && !(isAtTop && NOT_SEARCHED.has(name));

/**
 * Lists the `.blood` files below a folder, and nothing if it is not a folder.
 *
 * It does not follow symbolic links, and neither do blood and the problem
 * matchers. Bun and pnpm link packages to each other, so a listing that
 * follows links, like that of `workspace.findFiles`, can take minutes.
 */
export const listBloodFiles = async (
  folder: string,
  isListed: NameFilter,
  isAtTop = true,
): Promise<string[]> => {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    () => [],
  );
  const files = await Promise.all(
    entries
      .filter(({ name }) => isListed(name, isAtTop))
      .map((entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) return listBloodFiles(path, isListed, false);
        return entry.isFile() && path.endsWith('.blood') ? [path] : [];
      }),
  );
  return files.flat();
};

export type SourceFolders = {
  readonly add: (files: readonly string[]) => void;
  /** Forgets a deleted path. Tells whether it was a folder with sources. */
  readonly remove: (path: string) => boolean;
};

/**
 * Remembers the folders that hold sources. A deleted folder is one event
 * without its files, and nobody can ask a deleted path what it was.
 */
export const createSourceFolders = (): SourceFolders => {
  const folders = new Set<string>();
  return {
    add: (files) => {
      for (const file of files) {
        let folder = dirname(file);
        // The folders above a known one are known too.
        while (!folders.has(folder)) {
          folders.add(folder);
          folder = dirname(folder);
        }
      }
    },
    remove: (path) => {
      if (!folders.has(path)) return false;
      for (const folder of folders) {
        if (folder === path || folder.startsWith(`${path}${sep}`)) {
          folders.delete(folder);
        }
      }
      return true;
    },
  };
};
