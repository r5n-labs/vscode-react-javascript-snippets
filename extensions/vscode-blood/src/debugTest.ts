import {
  debug,
  Disposable,
  Uri,
  workspace,
  type DebugConfiguration,
  type DebugSession,
  type TestRun,
} from 'vscode';

import { DEBUG_TYPE } from './debugging';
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

/** Runs one test in the debugger and waits for its end. */
export const debugTest = async (
  test: DebuggedTest,
  run: TestRun,
): Promise<DebugEnd> => {
  const encoded = encodeTest(test);
  const isOurs = ({ configuration }: Pick<DebugSession, 'configuration'>) =>
    configuration['test'] === encoded;
  let code: number | undefined;
  const listeners: Disposable[] = SESSION_TYPES.map((type) =>
    debug.registerDebugAdapterTrackerFactory(type, {
      createDebugAdapterTracker: (session) =>
        isOurs(session)
          ? {
              onDidSendMessage: (message: unknown) => {
                code = exitCode(message) ?? code;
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
    test: encoded,
  };
  try {
    const folder = workspace.getWorkspaceFolder(Uri.file(test.root));
    const isStarted = await debug.startDebugging(folder, configuration, {
      testRun: run,
    });
    if (!isStarted) return { _tag: 'NotStarted' };
    await ended;
    return code === undefined ? { _tag: 'Stopped' } : { _tag: 'Exited', code };
  } finally {
    Disposable.from(...listeners).dispose();
  }
};
