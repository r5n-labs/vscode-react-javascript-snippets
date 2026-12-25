import { dirname, resolve } from 'node:path';

import type { LogOutputChannel, Uri } from 'vscode';

import type { BloodBinary } from './binary';
import { runProcess, type ProcessResult } from './process';
import { findProjectRoot } from './roots';

export type RunOptions = {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly environment?: Readonly<Record<string, string>> | undefined;
};

/** What every feature needs to work with one blood installation. */
export type BloodSession = {
  readonly binary: BloodBinary;
  readonly output: LogOutputChannel;
  /** The project root for a file, or undefined for a loose script. */
  readonly rootFor: (uri: Uri) => Promise<string | undefined>;
  /**
   * Runs `blood <args>` in a project root. Commands for one store run one
   * after another, because a newer one can end an older one. A command with
   * its own `--db` folder does not wait for those of the project.
   */
  readonly run: (
    root: string,
    args: readonly string[],
    options?: RunOptions,
  ) => Promise<ProcessResult>;
};

/** Without `--db` blood uses one store for each project root. */
const storeOf = (root: string, args: readonly string[]): string => {
  const flag = args.indexOf('--db');
  return resolve(root, (flag >= 0 && args[flag + 1]) || '.blood');
};

/** Waits for its turn, but not longer than somebody wants the result. */
const turnAfter = (
  previous: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> => {
  if (!signal) return previous;
  return new Promise((done) => {
    const finish = (): void => {
      signal.removeEventListener('abort', finish);
      done();
    };
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish);
    void previous.then(finish);
  });
};

export const createSession = (
  binary: BloodBinary,
  output: LogOutputChannel,
): BloodSession => {
  const queues = new Map<string, Promise<void>>();

  const run: BloodSession['run'] = (root, args, options = {}) => {
    const store = storeOf(root, args);
    const previous = queues.get(store) ?? Promise.resolve();
    const current = turnAfter(previous, options.signal).then(() => {
      if (options.signal?.aborted) return { _tag: 'Cancelled' } as const;
      output.debug(`blood ${args.join(' ')} (in ${root})`);
      return runProcess(binary.path, args, { cwd: root, ...options });
    });
    // A cancelled command can end before the one that it waited for. One that
    // failed must not block the later ones.
    const settled = Promise.allSettled([previous, current]).then(
      () => undefined,
    );
    queues.set(store, settled);
    return current;
  };

  return {
    binary,
    output,
    run,
    rootFor: async (uri) =>
      uri.scheme === 'file' ? findProjectRoot(dirname(uri.fsPath)) : undefined,
  };
};
