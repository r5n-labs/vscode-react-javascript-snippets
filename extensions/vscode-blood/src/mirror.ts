import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

/** Above these, copying takes longer than an answer is worth. */
const MAX_FILES = 10_000;
const MAX_BYTES = 200 * 1024 * 1024;

const NOT_COPIED = new Set(['.git', 'node_modules', 'target']);

/** Text that replaces a file, or the state in which the file was copied. */
export type MirroredFile =
  | string
  | { readonly size: number; readonly mtimeMs: number };

export type Mirror = {
  /** The root of the copy. */
  readonly folder: string;
  /**
   * Brings the copy up to date. `texts` replaces the text of files, by their
   * path in the project, until the next call. Resolves to the files of the
   * copy, or to undefined when the project is too big. A file that did not
   * change keeps its value.
   */
  readonly update: (
    texts: ReadonlyMap<string, string>,
  ) => Promise<ReadonlyMap<string, MirroredFile> | undefined>;
};

/** Blood refuses symbolic links in a project, so they are not copied. */
const listFiles = async (
  root: string,
  folder: string,
  files: string[],
): Promise<void> => {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    if (files.length > MAX_FILES) return;
    const path = join(folder, entry.name);
    if (entry.isFile()) files.push(relative(root, path));
    if (!entry.isDirectory() || NOT_COPIED.has(entry.name)) continue;
    // Of its own folder blood only needs the packages it has fetched.
    const inner = entry.name === '.blood' ? join(path, 'pkgs') : path;
    await listFiles(root, inner, files);
  }
};

/** A private copy of a project, so that questions never touch the real one. */
export const createMirror = (root: string, folder: string): Mirror => {
  let copied = new Map<string, MirroredFile>();
  let isPrepared = false;

  const copy = async (file: string): Promise<void> => {
    const target = join(folder, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(root, file), target, constants.COPYFILE_FICLONE);
  };

  return {
    folder,
    update: async (texts) => {
      if (!isPrepared) await rm(folder, { recursive: true, force: true });
      isPrepared = true;

      const files: string[] = [];
      await listFiles(root, root, files);
      if (files.length > MAX_FILES) return undefined;

      const previous = copied;
      const current = new Map<string, MirroredFile>();
      // An interrupted update must not count as done.
      copied = new Map();
      let bytes = 0;
      for (const file of new Set([...files, ...texts.keys()])) {
        const text = texts.get(file);
        const known = previous.get(file);
        if (text !== undefined) {
          if (known !== text) {
            await mkdir(dirname(join(folder, file)), { recursive: true });
            await writeFile(join(folder, file), text);
          }
          current.set(file, text);
          continue;
        }
        const state = await stat(join(root, file)).catch(() => undefined);
        if (!state) continue;
        bytes += state.size;
        if (bytes > MAX_BYTES) return undefined;
        const isSame =
          typeof known === 'object' &&
          known.size === state.size &&
          known.mtimeMs === state.mtimeMs;
        if (isSame) {
          current.set(file, known);
          continue;
        }
        await copy(file);
        current.set(file, { size: state.size, mtimeMs: state.mtimeMs });
      }
      await Promise.all(
        [...previous.keys()]
          .filter((file) => !current.has(file))
          .map((file) => rm(join(folder, file), { force: true })),
      );
      copied = current;
      return current;
    },
  };
};
