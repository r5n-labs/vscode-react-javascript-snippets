import { dirname } from 'node:path';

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
   * Runs `blood <args>` in a project root. Commands for one root run one after
   * another because they share that project's store.
   */
  readonly run: (
    root: string,
    args: readonly string[],
    options?: RunOptions,
  ) => Promise<ProcessResult>;
};

export const createSession = (
  binary: BloodBinary,
  output: LogOutputChannel,
): BloodSession => {
  const queues = new Map<string, Promise<unknown>>();

  const run: BloodSession['run'] = (root, args, options = {}) => {
    const previous = queues.get(root) ?? Promise.resolve();
    // One failed command must not block the later ones.
    const current = previous
      .catch(() => undefined)
      .then(() => {
        if (options.signal?.aborted) return { _tag: 'Cancelled' } as const;
        output.debug(`blood ${args.join(' ')} (in ${root})`);
        return runProcess(binary.path, args, { cwd: root, ...options });
      });
    queues.set(root, current);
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
