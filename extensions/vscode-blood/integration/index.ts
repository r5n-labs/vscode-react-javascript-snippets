import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';

import {
  commands,
  ConfigurationTarget,
  debug,
  DiagnosticSeverity,
  extensions,
  languages,
  Location,
  Position,
  Range,
  Selection,
  SourceBreakpoint,
  TabInputWebview,
  tasks,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  type CodeAction,
  type CodeLens,
  type CompletionList,
  type DebugSession,
  type Diagnostic,
  type Hover,
  type InlayHint,
  type LocationLink,
  type SignatureHelp,
  type Task,
  type TextDocument,
} from 'vscode';

import {
  assertEqual,
  eventually,
  runSuite,
  type Skipped,
} from '../../../scripts/integrationSuite';

const EXTENSION_ID = 'r5n.blood-tools';

const workspaceRoot = (): string => {
  const [folder] = workspace.workspaceFolders ?? [];
  if (!folder) throw new Error('The integration workspace is not open');
  return folder.uri.fsPath;
};

/** The code of an error that has an explanation is a link. */
const codeOf = (diagnostic?: Diagnostic): string | number | undefined =>
  typeof diagnostic?.code === 'object'
    ? diagnostic.code.value
    : diagnostic?.code;

const file = (path: string): Uri => Uri.file(join(workspaceRoot(), path));

const open = async (path: string): Promise<TextDocument> => {
  const document = await workspace.openTextDocument(file(path));
  await window.showTextDocument(document);
  return document;
};

const positionOf = (document: TextDocument, text: string): Position => {
  const offset = document.getText().indexOf(text);
  if (offset < 0) throw new Error(`${document.fileName} has no ${text}`);
  return document.positionAt(offset);
};

const diagnosticsFrom = (uri: Uri, source: string): Diagnostic[] =>
  languages
    .getDiagnostics(uri)
    .filter((diagnostic) => diagnostic.source === source);

const hoversAt = (document: TextDocument, text: string): Thenable<Hover[]> =>
  commands.executeCommand<Hover[]>(
    'vscode.executeHoverProvider',
    document.uri,
    positionOf(document, text),
  );

const hoverText = (hovers: readonly Hover[]): string =>
  hovers
    .flatMap(({ contents }) => contents)
    .map((content) => (typeof content === 'string' ? content : content.value))
    .join('\n');

/** The first line of each place, by the name of its file. */
const linesOf = (
  places: readonly (Location | LocationLink)[],
): (readonly [string, number])[] =>
  places
    .map((place) =>
      'range' in place
        ? ([basename(place.uri.path), place.range.start.line] as const)
        : ([
            basename(place.targetUri.path),
            place.targetRange.start.line,
          ] as const),
    )
    .toSorted(([a, line], [b, other]) => a.localeCompare(b) || line - other);

/** The position after a text. */
const positionAfter = (document: TextDocument, text: string): Position =>
  document.positionAt(
    document.offsetAt(positionOf(document, text)) + text.length,
  );

/** The folder of an lldb-dap, wherever the extension has to find one. */
const findDebugger = async (): Promise<string | undefined> => {
  const folders = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'darwin') {
    const selected = await promisify(execFile)('/usr/bin/xcode-select', [
      '-p',
    ]).catch(() => undefined);
    if (selected) folders.push(join(selected.stdout.trim(), 'usr', 'bin'));
  }
  const listings = await Promise.all(
    folders.map(async (folder) => ({
      folder,
      names: await readdir(folder).catch((): string[] => []),
    })),
  );
  return listings.find(({ names }) =>
    names.some((name) =>
      process.platform === 'win32'
        ? name.toLowerCase() === 'lldb-dap.exe'
        : /^lldb-dap(?:-\d+)?$/.test(name),
    ),
  )?.folder;
};

type DebugMessage = {
  readonly event?: string;
  readonly success?: boolean;
  readonly body?: {
    readonly reason?: string;
    readonly threadId?: number;
  };
};
type StackTrace = {
  readonly stackFrames: readonly {
    readonly name: string;
    readonly line: number;
    readonly source?: { readonly path?: string };
  }[];
};

const STEPS = `namespace steps

fn double(n: u8) -> u8 {
    let twice = n * 2
    twice + 1
}

fn main() -> u8 {
    let start: u8 = 20
    let result = double(start)
    result - 41
}
`;

/** Presses F5 in a small package, waits for a breakpoint and stops. */
const debugProgram = async (): Promise<void | Skipped> => {
  const found = await findDebugger();
  if (found === undefined) return { skipped: 'there is no lldb-dap here' };
  console.log(`        lldb-dap is in ${found}`);
  if (process.platform === 'win32') {
    const reason = await promisify(execFile)(join(found, 'lldb-dap.exe'), [
      '--help',
    ]).then(
      () => undefined,
      ({ code }: { readonly code?: number | string }) => code,
    );
    // A system error, such as a missing DLL. Other codes are for the test.
    if (typeof reason === 'number' && reason >= 0xc0_00_00_00) {
      return { skipped: `lldb-dap does not start here (${reason})` };
    }
  }

  const folder = file('steps').fsPath;
  await mkdir(folder);
  await writeFile(
    join(folder, 'package.blood'),
    'Package {\n    name: "steps"\n    version: "0.1.0"\n    entry: "steps.main"\n}\n',
  );
  await writeFile(join(folder, 'main.blood'), STEPS);
  const document = await open('steps/main.blood');
  const breakpoint = new SourceBreakpoint(
    // The second line of `double`.
    new Location(document.uri, new Position(4, 0)),
  );

  const events: DebugMessage[] = [];
  /** What the debugger said, for the message of a failure. */
  const log: string[] = [];
  let session: DebugSession | undefined;
  let hasEnded = false;
  const subscriptions = [
    debug.registerDebugAdapterTrackerFactory('blood', {
      createDebugAdapterTracker: () => ({
        onDidSendMessage: (message: DebugMessage) => {
          if (message.event !== undefined) events.push(message);
          const isWorthReading =
            message.success === false ||
            ['breakpoint', 'exited', 'output'].includes(message.event ?? '');
          if (isWorthReading) log.push(JSON.stringify(message));
        },
        onError: (error) => log.push(String(error)),
        onExit: (code, signal) => log.push(`lldb-dap: ${code ?? signal}`),
      }),
    }),
    debug.onDidStartDebugSession((started) => {
      session = started;
    }),
    debug.onDidTerminateDebugSession(() => {
      hasEnded = true;
    }),
  ];
  debug.addBreakpoints([breakpoint]);
  try {
    await commands.executeCommand('workbench.action.debug.start');
    const stopped = await eventually('the breakpoint', () => {
      const stop = events.find(({ event }) => event === 'stopped');
      if (stop || !hasEnded) return stop;
      throw new Error('The program ended without a stop');
    });
    assertEqual(stopped.body?.reason, 'breakpoint');
    if (!session) throw new Error('No debug session has started');
    const { stackFrames }: StackTrace = await session.customRequest(
      'stackTrace',
      { threadId: stopped.body?.threadId },
    );
    assertEqual(
      stackFrames
        .slice(0, 2)
        .map(({ name, line, source }) => [
          name,
          line,
          basename(source?.path ?? ''),
        ]),
      [
        ['steps.double', 5, 'main.blood'],
        ['steps.main', 10, 'main.blood'],
      ],
    );

    await debug.stopDebugging(session);
    await eventually('the end of the session', () => hasEnded || undefined);
  } catch (error) {
    throw new Error(`${String(error)}\n${log.join('\n')}`, { cause: error });
  } finally {
    debug.removeBreakpoints([breakpoint]);
    for (const subscription of subscriptions) subscription.dispose();
  }
};

const definitionsAt = async (
  document: TextDocument,
  position: Position,
): Promise<{ readonly uri: Uri; readonly line: number }[]> => {
  const found = await commands.executeCommand<(Location | LocationLink)[]>(
    'vscode.executeDefinitionProvider',
    document.uri,
    position,
  );
  return found.map((definition) =>
    'range' in definition
      ? { uri: definition.uri, line: definition.range.start.line }
      : { uri: definition.targetUri, line: definition.targetRange.start.line },
  );
};

const quickFixesFor = (
  uri: Uri,
  { range }: Diagnostic,
): Thenable<CodeAction[]> =>
  commands.executeCommand<CodeAction[]>(
    'vscode.executeCodeActionProvider',
    uri,
    range,
    'quickfix',
  );

const nonEmpty = <Item>(items: readonly Item[]): readonly Item[] | undefined =>
  items.length > 0 ? items : undefined;

const bloodTask = async (command: string, folder: string): Promise<Task> => {
  const found = await tasks.fetchTasks({ type: 'blood' });
  const task = found.find(
    ({ definition, execution }) =>
      definition['command'] === command &&
      execution !== undefined &&
      'process' in execution &&
      execution.options?.cwd === join(workspaceRoot(), folder),
  );
  if (!task) {
    throw new Error(
      `No blood ${command} task for ${folder} in ${found.map(({ name }) => name).join(', ')}`,
    );
  }
  return task;
};

const runTask = async (task: Task): Promise<number | undefined> => {
  const finished = new Promise<number | undefined>((resolve) => {
    const subscription = tasks.onDidEndTaskProcess((event) => {
      if (event.execution.task.name !== task.name) return;
      subscription.dispose();
      resolve(event.exitCode);
    });
  });
  await tasks.executeTask(task);
  return finished;
};

// The numbers that VS Code stores for the state of a test.
const PASSED = 3;
const FAILED = 4;

type StoredResults = {
  readonly completedAt: number;
  readonly items: readonly {
    readonly item: { readonly label: string };
    readonly tasks: readonly { readonly state: number }[];
  }[];
};

/**
 * Extensions cannot read test results, but VS Code stores every finished run
 * in the folder of the workspace, without its messages.
 */
const readLatestResults = async (): Promise<StoredResults | undefined> => {
  const storage = join(
    process.env['INTEGRATION_USER_DATA'] ?? '',
    'User',
    'workspaceStorage',
  );
  const files = await readdir(storage, { recursive: true });
  const results = await Promise.all(
    files
      .filter((name) => /testResults.*\.json$/.test(name))
      .map(
        async (path) =>
          JSON.parse(
            await readFile(join(storage, path), 'utf8'),
          ) as StoredResults,
      ),
  );
  return results.toSorted((a, b) => b.completedAt - a.completedAt)[0];
};

const testsIn = (uri: Uri, atLeast: number): Promise<unknown[]> =>
  eventually(`the tests of ${uri.fsPath}`, async () => {
    const found = await commands.executeCommand<unknown[]>(
      'vscode.testing.getTestsInFile',
      uri,
    );
    return found.length >= atLeast ? found : undefined;
  });

/** The state of each test that ran because of an action. */
const resultsAfter = async (
  act: () => Thenable<unknown>,
): Promise<Record<string, number>> => {
  const previous = (await readLatestResults())?.completedAt ?? 0;
  await act();
  const { items } = await eventually('the stored test results', async () => {
    const latest = await readLatestResults();
    return latest && latest.completedAt > previous ? latest : undefined;
  });
  return Object.fromEntries(
    items.flatMap(({ item, tasks: [task] }) =>
      task && [PASSED, FAILED].includes(task.state)
        ? [[item.label, task.state]]
        : [],
    ),
  );
};

/** Runs tests with a command of VS Code. */
const runTests = (command: string): Promise<Record<string, number>> =>
  resultsAfter(() => commands.executeCommand(command));

const change = (setting: string, value: boolean): Thenable<void> =>
  workspace
    .getConfiguration('bloodTools')
    .update(setting, value, ConfigurationTarget.Global);

const replaceAndSave = async (
  document: TextDocument,
  old: string,
  text: string,
): Promise<void> => {
  const edit = new WorkspaceEdit();
  const start = positionOf(document, old);
  edit.replace(
    document.uri,
    new Range(start, positionAfter(document, old)),
    text,
  );
  await workspace.applyEdit(edit);
  await document.save();
};

const trace: string[] = [];
let begin = 0;
const note = (text: string): void => {
  trace.push(`${Date.now() - begin} ${text}`);
};
Object.assign(globalThis, { trace: note });
const report = (name: string): void => {
  console.log(`TRACE ${name}: ${trace.join(' | ')}`);
  trace.length = 0;
};

const definitionRound = async (): Promise<void> => {
  const document = await open('demo/calc.blood');
  const at = positionOf(document, 'add(1, 2) == 3');
  await eventually('a hover', async () =>
    nonEmpty(await hoversAt(document, 'add(1, 2) == 3')),
  );
  note('hover found');
  const first = await definitionsAt(document, at);
  note(`definitions ${first.length}`);
  if (first.length > 0) return;
  await eventually('a definition', async () =>
    nonEmpty(await definitionsAt(document, at)),
  );
  note('definition at last');
};

const fixRound = async (round: number): Promise<void> => {
  const uri = file(`second/alone${round}.blood`);
  const subscription = workspace.onDidChangeTextDocument((event) => {
    if (event.document.uri.toString() !== uri.toString()) return;
    note(
      `change v${event.document.version} dirty ${event.document.isDirty} ${JSON.stringify(event.contentChanges.map(({ rangeOffset, rangeLength, text }) => [rangeOffset, rangeLength, text.slice(0, 30)]))}`,
    );
  });
  await writeFile(
    uri.fsPath,
    `namespace second.alone${round}\n\npub struct Bust {}\n\npub struct Point { left: u64, right: u64 }\n\npub fn half() -> Point { Point { left: 1 } }\n`,
  );
  const document = await open(`second/alone${round}.blood`);
  note(`opened v${document.version}`);
  await replaceAndSave(document, 'pub struct Bust {}', 'pub struct Bust {} ');
  note(`saved v${document.version}`);
  let last = '';
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const errors = diagnosticsFrom(uri, 'blood');
    const titles = await Promise.all(
      errors.map(async (error) => (await quickFixesFor(uri, error)).length),
    ).catch((error: unknown) => String(error));
    const state = JSON.stringify(titles);
    if (state !== last) note(`fixes ${state} v${document.version}`);
    last = state;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  subscription.dispose();
  await rm(uri.fsPath);
};

export const run = (): Promise<void> =>
  runSuite([
    {
      name: 'definitions at the start',
      run: async () => {
        begin = Date.now();
        await definitionRound();
        report('start');
        for (let round = 0; round < 10; round += 1) {
          begin = Date.now();
          void commands.executeCommand('bloodTools.restart');
          await new Promise((resolve) => setTimeout(resolve, 30));
          await definitionRound();
          report('restart');
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      },
    },
    {
      name: 'fixes after a save',
      run: async () => {
        await change('server.enabled', false);
        try {
          for (let round = 0; round < 6; round += 1) {
            begin = Date.now();
            await fixRound(round);
            report('fix');
          }
        } finally {
          await change('server.enabled', true);
        }
      },
    },
  ]);
