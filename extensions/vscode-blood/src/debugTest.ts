import { randomUUID } from 'node:crypto';

import {
  debug,
  Disposable,
  Uri,
  workspace,
  type DebugConfiguration,
  type DebugSession,
  type TestRun,
} from 'vscode';

import { untilAborted } from './abort';
import { DEBUG_TYPE, testSessions, type TestSession } from './debugging';
import { encodeTest, type DebuggedTest } from './testProgram';

/** The program runs under this type when CodeLLDB is the debugger. */
const SESSION_TYPES = [DEBUG_TYPE, 'lldb'];

/** How the program of a test ended. */
export type DebugEnd =
  | { readonly _tag: 'NotStarted' }
  /** For example because the user stopped it. */
  | { readonly _tag: 'Stopped' }
  | { readonly _tag: 'Exited'; readonly code: number };

const exitCode = (message: unknown): number | undefined => {
  const { event, body } = message as {
    readonly event?: unknown;
    readonly body?: { readonly exitCode?: unknown };
  };
  const code = event === 'exited' ? body?.exitCode : undefined;
  return typeof code === 'number' ? code : undefined;
};

/** Whether VS Code asks the debugger to end the program. */
const isStop = (message: unknown): boolean => {
  const { command } = message as { readonly command?: unknown };
  return command === 'disconnect' || command === 'terminate';
};

/**
 * Runs one test in the debugger and waits for its end, or until the signal
 * aborts. VS Code ends the session itself as soon as its test run has ended.
 */
export const debugTest = async (
  test: DebuggedTest,
  run: TestRun,
  signal: AbortSignal,
): Promise<DebugEnd> => {
  // After a restart, the old session of the same test ends during the new one.
  const id = randomUUID();
  const isOurs = ({ configuration }: Pick<DebugSession, 'configuration'>) =>
    configuration['testSession'] === id;
  let code: number | undefined;
  let isStopped = false;
  const listeners: Disposable[] = SESSION_TYPES.map((type) =>
    debug.registerDebugAdapterTrackerFactory(type, {
      createDebugAdapterTracker: (session) =>
        isOurs(session)
          ? {
              onWillReceiveMessage: (message: unknown) => {
                isStopped ||= isStop(message);
              },
              onDidSendMessage: (message: unknown) => {
                // A program that the debugger kills has an exit code too.
                if (!isStopped) code = exitCode(message) ?? code;
              },
            }
          : undefined,
    }),
  );
  const ended = new Promise<void>((resolve) => {
    listeners.push(
      debug.onDidTerminateDebugSession((session) => {
        if (isOurs(session)) resolve();
      }),
    );
  });
  const configuration: DebugConfiguration = {
    type: DEBUG_TYPE,
    request: 'launch',
    // VS Code replaces variables here, and a title can look like one.
    name: `Debug ${test.name.replaceAll('${', '$ {')}`,
    test: encodeTest(test),
    testSession: id,
  };
  const own: TestSession = { run, signal };
  testSessions.set(id, own);
  try {
    const folder = workspace.getWorkspaceFolder(Uri.file(test.root));
    const isStarted = await debug.startDebugging(folder, configuration, {
      testRun: run,
    });
    // CodeLLDB runs the program in a session that starts after this one.
    if (!isStarted && !(await own.codeLldb)) return { _tag: 'NotStarted' };
    await untilAborted(signal, ended);
    return code === undefined ? { _tag: 'Stopped' } : { _tag: 'Exited', code };
  } finally {
    testSessions.delete(id);
    Disposable.from(...listeners).dispose();
  }
};
