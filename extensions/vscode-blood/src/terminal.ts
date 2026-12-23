import { homedir } from 'node:os';

import {
  ProcessExecution,
  Task,
  TaskRevealKind,
  tasks,
  TaskScope,
} from 'vscode';

/**
 * Runs `blood <args>` where the user sees it, for commands that download a
 * compiler. Resolves to whether it worked.
 */
export const runInTerminal = async (
  binaryPath: string,
  args: readonly string[],
  title: string,
): Promise<boolean> => {
  const task = new Task(
    { type: 'blood', command: args[0] },
    TaskScope.Workspace,
    title,
    'Blood Lang Tools',
    new ProcessExecution(binaryPath, [...args], { cwd: homedir() }),
  );
  task.presentationOptions = { reveal: TaskRevealKind.Always };
  const execution = await tasks.executeTask(task);
  return new Promise((resolve) => {
    const listener = tasks.onDidEndTaskProcess((event) => {
      if (event.execution !== execution) return;
      listener.dispose();
      resolve(event.exitCode === 0);
    });
  });
};
