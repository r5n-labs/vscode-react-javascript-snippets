import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { WHOLE_FOLDER } from './files';
import { PACKAGES } from './packages';
import { isReadByBlood, listBloodFiles } from './sources';

/** Above these, copying takes longer than an answer is worth. */
export type MirrorLimits = { readonly files: number; readonly bytes: number };
export const MIRROR_LIMITS: MirrorLimits = {
  files: 20_000,
  bytes: 500 * 1024 * 1024,
};

const LOCK_FILE = 'package.lock';
/** Where a copy was that also had files which blood does not read. */
const OLD_COPY_FOLDER = 'project';

/** The part of `node:path` that differs between systems. */
type PathRules = {
  readonly relative: (from: string, to: string) => string;
  readonly sep: string;
};

type FileState = { readonly size: number; readonly mtimeMs: number };
/** Text that replaces a file, or the state in which the file was copied. */
export type MirroredFile = string | FileState;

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
  /** Only replaces texts, for one more question about the same files. */
  readonly write: (texts: ReadonlyMap<string, string>) => Promise<void>;
  readonly remove: () => Promise<void>;
};

/**
 * The path of a file in its project, as blood writes it: with `/`, on Windows
 * too. Everything that names a file of a project uses this form.
 */
export const projectPath = (
  root: string,
  file: string,
  rules: PathRules = { relative, sep },
): string => rules.relative(root, file).split(rules.sep).join('/');

/**
 * Removes the folder of a copy from the output of blood, because the user does
 * not know the copy. Windows allows both separators and ignores capitals, and
 * JSON writes a backslash twice.
 */
export const withoutFolder = (
  output: string,
  folder: string,
  separator: string = sep,
): string => {
  if (separator === '/') return output.replaceAll(`${folder}/`, '');
  const names = folder
    .split(separator)
    .map((name) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  const between = String.raw`(?:\\{1,2}|/)`;
  return output.replaceAll(
    new RegExp(`${names.join(between)}${between}`, 'gi'),
    '',
  );
};

/** Whether blood reads a path as a source or a manifest of the project. */
export const isSourcePath = (path: string): boolean =>
  path.endsWith('.blood') &&
  path.split('/').every((name) => isReadByBlood(name, false));

const listAll = async (folder: string): Promise<string[]> => {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    () => [],
  );
  const files = await Promise.all(
    entries.map((entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) return listAll(path);
      return entry.isFile() ? [path] : [];
    }),
  );
  return files.flat();
};

const stateOf = async (file: string): Promise<FileState | undefined> => {
  const found = await stat(file).catch(() => undefined);
  return found?.isFile()
    ? { size: found.size, mtimeMs: found.mtimeMs }
    : undefined;
};

/**
 * A private copy of a project, so that questions never touch the real one. It
 * holds only what blood reads for a check: a project also has passwords, keys
 * and other people's data.
 */
export const createMirror = (
  root: string,
  folder: string,
  limits: MirrorLimits = MIRROR_LIMITS,
): Mirror => {
  const copied = new Map<string, FileState>();
  const replaced = new Map<string, string>();
  let isPrepared = false;

  /** Makes room for a file. A copy of a read-only one refuses new text. */
  const placeFor = async (path: string): Promise<string> => {
    const target = join(folder, path);
    await mkdir(dirname(target), { recursive: true });
    await rm(target, { force: true });
    return target;
  };
  const copy = async (path: string): Promise<void> =>
    copyFile(
      join(root, path),
      await placeFor(path),
      constants.COPYFILE_FICLONE,
    );
  const remove = (): Promise<void> => rm(folder, WHOLE_FOLDER);

  /** Copies what changed in the project. Tells whether it is small enough. */
  const refresh = async (): Promise<boolean> => {
    // Windows without a folder share their storage, and one can be closed.
    if (!isPrepared || !(await stat(folder).catch(() => undefined))) {
      copied.clear();
      replaced.clear();
      await remove();
    }
    isPrepared = true;

    const lists = await Promise.all([
      listBloodFiles(root, isReadByBlood),
      // Blood before 0.0.23 reads the packages here and checks that they are
      // complete. Newer versions find them without a copy.
      listAll(join(root, PACKAGES)),
      [join(root, LOCK_FILE)],
    ]);
    const files = lists.flat();
    if (files.length > limits.files) return false;
    const states = await Promise.all(
      files.map(async (file) => ({
        path: projectPath(root, file),
        state: await stateOf(file),
      })),
    );
    const bytes = states.reduce(
      (sum, { state }) => sum + (state?.size ?? 0),
      0,
    );
    if (bytes > limits.bytes) return false;

    const current = new Set<string>();
    for (const { path, state } of states) {
      if (!state) continue;
      current.add(path);
      const known = copied.get(path);
      const isSame =
        known?.size === state.size && known.mtimeMs === state.mtimeMs;
      if (isSame) continue;
      if (!replaced.has(path)) await copy(path);
      copied.set(path, state);
    }
    for (const path of copied.keys()) {
      if (current.has(path)) continue;
      await rm(join(folder, path), { force: true });
      copied.delete(path);
      replaced.delete(path);
    }
    return true;
  };

  const write: Mirror['write'] = async (texts) => {
    for (const path of replaced.keys()) {
      if (texts.has(path)) continue;
      await (copied.has(path)
        ? copy(path)
        : rm(join(folder, path), { force: true }));
      replaced.delete(path);
    }
    for (const [path, text] of texts) {
      if (replaced.get(path) === text || !isSourcePath(path)) continue;
      await writeFile(await placeFor(path), text);
      replaced.set(path, text);
    }
  };

  return {
    folder,
    update: async (texts) => {
      if (!(await refresh())) return undefined;
      await write(texts);
      return new Map<string, MirroredFile>([...copied, ...replaced]);
    },
    write,
    remove,
  };
};

/**
 * Removes copies that an older version left in our storage. They could hold any
 * file of a project, passwords included.
 */
export const removeOldCopies = async (storage: string): Promise<void> => {
  const entries = await readdir(storage, { withFileTypes: true }).catch(
    () => [],
  );
  await Promise.all(
    entries
      .filter(
        (entry) => entry.isDirectory() && /^[\da-f]{16}$/.test(entry.name),
      )
      .map(({ name }) =>
        rm(join(storage, name, OLD_COPY_FOLDER), WHOLE_FOLDER),
      ),
  );
};
