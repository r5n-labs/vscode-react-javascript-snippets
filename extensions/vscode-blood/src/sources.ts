import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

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
