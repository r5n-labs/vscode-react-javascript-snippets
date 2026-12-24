import { mkdir, rename } from 'node:fs/promises';

const isWindows = process.platform === 'win32';

/**
 * Windows refuses to move or remove a file that another program has open, such
 * as a virus scanner or a program that is just ending.
 */
const LOCKED = new Set(['EACCES', 'EBUSY', 'EPERM']);
const ATTEMPTS = isWindows ? 10 : 1;
const PAUSE_MS = 100;

/** The options that remove a folder with all that is in it. */
export const WHOLE_FOLDER = {
  recursive: true,
  force: true,
  maxRetries: isWindows ? ATTEMPTS : 0,
  retryDelay: PAUSE_MS,
} as const;

const isLocked = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && LOCKED.has(String(error.code));

/** Moves a folder, and waits for a short time while something in it is open. */
export const moveFolder = async (
  from: string,
  to: string,
  attempts = ATTEMPTS,
  move: (from: string, to: string) => Promise<void> = rename,
): Promise<void> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      if (attempt >= attempts || !isLocked(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  }
};

/**
 * The folder in which a program runs for as long as a project is open. Windows
 * neither moves nor deletes such a folder, so there it is `neutral`, unless the
 * program really has to run in the project.
 */
export const folderToRunIn = async (
  root: string,
  neutral: string,
  needsRoot: boolean,
  onWindows = isWindows,
): Promise<string> => {
  if (!onWindows || needsRoot) return root;
  return mkdir(neutral, { recursive: true }).then(
    () => neutral,
    () => root,
  );
};
