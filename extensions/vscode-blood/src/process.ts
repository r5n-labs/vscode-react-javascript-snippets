import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export type ProcessResult =
  | {
      readonly _tag: 'Exited';
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly _tag: 'Cancelled' }
  | { readonly _tag: 'TimedOut'; readonly timeoutMs: number }
  | { readonly _tag: 'SpawnFailed'; readonly message: string };

export type ProcessOptions = {
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** Added to the environment of the editor. */
  readonly environment?: Readonly<Record<string, string>> | undefined;
};

/**
 * A `toolchain` pin in a manifest makes blood download another compiler of
 * over 100 MB without asking. The extension never triggers that by itself.
 */
export const bloodEnvironment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  BLOOD_TOOLCHAIN_AUTO: '0',
});

const canSignalGroup = process.platform !== 'win32';

/**
 * Ends a program and all that it started. Windows has no process groups, and
 * ending only blood would leave its children running with our pipes open.
 */
const stopTree = (child: ChildProcess): void => {
  const { pid } = child;
  if (pid === undefined) {
    child.kill();
    return;
  }
  if (canSignalGroup) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill();
    }
    return;
  }
  const system = process.env['SystemRoot'] ?? String.raw`C:\Windows`;
  spawn(
    // The full path, so that no program of a project can take its place.
    join(system, 'System32', 'taskkill.exe'),
    ['/pid', String(pid), '/t', '/f'],
    { stdio: 'ignore', windowsHide: true },
  )
    .once('error', () => child.kill())
    .once('exit', (code) => {
      if (code !== 0) child.kill();
    });
};

/** Node throws for some arguments, such as text with a NUL character. */
const startProcess = (
  command: string,
  args: readonly string[],
  cwd: string,
  environment: ProcessOptions['environment'],
) => {
  try {
    return spawn(command, args, {
      cwd,
      env: { ...bloodEnvironment(), ...environment },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Test runs start their own children. A process group lets a cancelled
      // run stop all of them.
      detached: canSignalGroup,
    });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
};

/** Runs a program without a shell. Expected failures are values, not throws. */
export const runProcess = (
  command: string,
  args: readonly string[],
  { cwd, signal, timeoutMs, environment }: ProcessOptions,
): Promise<ProcessResult> => {
  if (signal?.aborted) return Promise.resolve({ _tag: 'Cancelled' });

  return new Promise((resolve) => {
    const child = startProcess(command, args, cwd, environment);
    if (child instanceof Error) {
      resolve({ _tag: 'SpawnFailed', message: child.message });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stopped: ProcessResult | undefined;
    let timer: NodeJS.Timeout | undefined;

    const stop = (reason: ProcessResult): void => {
      if (stopped) return;
      stopped = reason;
      stopTree(child);
    };
    const onAbort = (): void => stop({ _tag: 'Cancelled' });
    const finish = (result: ProcessResult): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(stopped ?? result);
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(
        () => stop({ _tag: 'TimedOut', timeoutMs }),
        timeoutMs,
      );
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) =>
      finish({ _tag: 'SpawnFailed', message: error.message }),
    );
    child.once('close', (code) =>
      finish({
        _tag: 'Exited',
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }),
    );
  });
};
