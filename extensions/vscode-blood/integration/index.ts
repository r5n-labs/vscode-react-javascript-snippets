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
  DocumentHighlightKind,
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
  type DocumentHighlight,
  type Hover,
  type InlayHint,
  type LocationLink,
  type SignatureHelp,
  type Task,
  type TaskProcessEndEvent,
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

type Debugged = {
  readonly session: DebugSession;
  /** The first functions on the stack at the next stop, with their places. */
  readonly nextStop: (
    depth: number,
  ) => Promise<{ readonly reason: string; readonly frames: unknown[] }>;
  readonly resume: () => Thenable<unknown>;
  readonly restart: () => Promise<void>;
  readonly end: () => Promise<unknown>;
};

/** Starts something in the debugger with one breakpoint and follows it. */
const withDebugger = async (
  breakpoint: SourceBreakpoint,
  start: () => Thenable<unknown>,
  follow: (debugged: Debugged) => Promise<void>,
): Promise<void | Skipped> => {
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
      hasEnded = false;
    }),
    debug.onDidTerminateDebugSession(({ id }) => {
      // After a restart, the first session can end during the second one.
      hasEnded ||= id === session?.id;
    }),
  ];
  let stops = 0;
  let threadId: number | undefined;
  const nextStop: Debugged['nextStop'] = async (depth) => {
    const stopped = await eventually(`stop ${stops + 1}`, () => {
      const stop = events.filter(({ event }) => event === 'stopped')[stops];
      if (stop || !hasEnded) return stop;
      throw new Error('The program ended without a stop');
    });
    stops += 1;
    threadId = stopped.body?.threadId;
    if (!session) throw new Error('No debug session has started');
    const { stackFrames }: StackTrace = await session.customRequest(
      'stackTrace',
      { threadId },
    );
    return {
      reason: stopped.body?.reason ?? '',
      frames: stackFrames
        .filter(({ source }) => source?.path?.endsWith('.blood'))
        .slice(0, depth)
        .map(({ name, line, source }) => [
          name,
          line,
          basename(source?.path ?? ''),
        ]),
    };
  };
  debug.addBreakpoints([breakpoint]);
  try {
    await start();
    const started = await eventually('the debug session', () => session);
    await follow({
      session: started,
      nextStop,
      resume: () =>
        (session ?? started).customRequest('continue', { threadId }),
      restart: async () => {
        const { id } = session ?? started;
        await commands.executeCommand('workbench.action.debug.restart');
        await eventually('the session after a restart', () =>
          session?.id === id ? undefined : session,
        );
      },
      end: () =>
        eventually('the end of the session', () => hasEnded || undefined),
    });
  } catch (error) {
    throw new Error(`${String(error)}\n${log.join('\n')}`, { cause: error });
  } finally {
    debug.removeBreakpoints([breakpoint]);
    for (const subscription of subscriptions) subscription.dispose();
  }
};

/** Presses F5 in a small package, waits for a breakpoint and stops. */
const debugProgram = async (): Promise<void | Skipped> => {
  const folder = file('steps').fsPath;
  await mkdir(folder);
  await writeFile(
    join(folder, 'package.blood'),
    'Package {\n    name: "steps"\n    version: "0.1.0"\n    entry: "steps.main"\n}\n',
  );
  await writeFile(join(folder, 'main.blood'), STEPS);
  const document = await open('steps/main.blood');
  return withDebugger(
    // The second line of `double`.
    new SourceBreakpoint(new Location(document.uri, new Position(4, 0))),
    () => commands.executeCommand('workbench.action.debug.start'),
    async ({ session, nextStop, end }) => {
      assertEqual(await nextStop(2), {
        reason: 'breakpoint',
        frames: [
          ['steps.double', 5, 'main.blood'],
          ['steps.main', 10, 'main.blood'],
        ],
      });
      await debug.stopDebugging(session);
      await end();
    },
  );
};

const PROBES = `namespace probes

pub struct TooBig { n: u64 }

pub fn double(n: u64) -> u64 fails { TooBig } {
    if n > 9 { fail TooBig { n: n } }
    n * 2
}
`;
const PROBES_TESTS = `namespace probes.math_tests

@tag("math")
test "doubles" {
    let twice = probes.double(4)?
    assert twice == 9
}

test "small"(seed: u64) { assert probes.double(seed % 9)? < 9 }
`;

/** Puts the cursor into a test of a small package. */
const openProbe = async (line: number): Promise<void> => {
  const folder = file('probes').fsPath;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'package.blood'),
    'Package {\n    name: "probes"\n    version: "0.1.0"\n}\n',
  );
  await writeFile(join(folder, 'math.blood'), PROBES);
  await writeFile(join(folder, 'math_tests.blood'), PROBES_TESTS);
  const tests = await open('probes/math_tests.blood');
  await testsIn(tests.uri, 2);
  const editor = await window.showTextDocument(tests);
  const inTest = new Position(line, 0);
  editor.selection = new Selection(inTest, inTest);
};

const debugProbe = (
  follow: (debugged: Debugged) => Promise<void>,
): Promise<void | Skipped> =>
  withDebugger(
    new SourceBreakpoint(
      // The last line of `double`.
      new Location(file('probes/math.blood'), new Position(6, 0)),
    ),
    () => {
      // The command waits for the end of the test.
      void commands.executeCommand('testing.debugAtCursor');
      return Promise.resolve();
    },
    follow,
  );

const IN_DOUBLE = {
  reason: 'breakpoint',
  frames: [
    ['probes.double', 7, 'math.blood'],
    ['probes.math_tests.doubles', 5, 'math_tests.blood'],
  ],
};

/** Debugs a test from the line where it is, up to its failed assert. */
const debugOneTest = async (): Promise<void | Skipped> => {
  await openProbe(4);
  return debugProbe(async ({ nextStop, resume, end }) => {
    assertEqual(await nextStop(3), IN_DOUBLE);
    const results = await resultsAfter(async () => {
      await resume();
      assertEqual((await nextStop(1)).frames, [
        ['probes.math_tests.doubles', 6, 'math_tests.blood'],
      ]);
      await resume();
      await end();
    });
    assertEqual(results, { doubles: FAILED });
  });
};

/** A test that is stopped has no result, and a cancelled run ends its session. */
const stopDebuggedTest = async (): Promise<void | Skipped> => {
  await openProbe(4);
  return debugProbe(async ({ nextStop, restart, end }) => {
    assertEqual(await nextStop(3), IN_DOUBLE);
    await restart();
    assertEqual(await nextStop(3), IN_DOUBLE);
    const results = await resultsAfter(async () => {
      await commands.executeCommand('testing.cancelRun');
      await end();
    });
    assertEqual(results, {});
  });
};

/** The debugger repeats the input that has failed, not the first one. */
const debugFailedInput = async (): Promise<void | Skipped> => {
  await openProbe(8);
  assertEqual(await runTests('testing.runAtCursor'), { small: FAILED });
  return debugProbe(async ({ nextStop, resume, end }) => {
    assertEqual((await nextStop(1)).frames, [
      ['probes.double', 7, 'math.blood'],
    ]);
    const results = await resultsAfter(async () => {
      await resume();
      assertEqual((await nextStop(1)).frames, [
        ['probes.math_tests.small', 9, 'math_tests.blood'],
      ]);
      await resume();
      await end();
    });
    assertEqual(results, { small: FAILED });
  });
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

/**
 * VS Code takes back a request for quick fixes when another extension, such as
 * one of its own, registers some in the meantime. An editor then asks again.
 */
const unlessCancelled = (error: unknown): undefined => {
  if (error instanceof Error && error.name === 'Canceled') return undefined;
  throw error;
};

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
  const ended: TaskProcessEndEvent[] = [];
  const subscription = tasks.onDidEndTaskProcess((event) => {
    ended.push(event);
  });
  try {
    const execution = await tasks.executeTask(task);
    // Other tasks can have the same name, and so has an earlier run.
    const { exitCode } = await eventually(`the end of ${task.name}`, () =>
      ended.find((event) => event.execution === execution),
    );
    return exitCode;
  } finally {
    subscription.dispose();
  }
};

/** Waits for something among the errors of a file. A failure names them all. */
const amongErrors = async <Value>(
  what: string,
  uri: Uri,
  read: (errors: readonly Diagnostic[]) => Value | undefined,
  timeoutMs?: number,
): Promise<Value> => {
  try {
    return await eventually(
      what,
      () => read(diagnosticsFrom(uri, 'blood')),
      timeoutMs,
    );
  } catch (error) {
    const found = languages.getDiagnostics(uri).map((diagnostic) => {
      const link = typeof diagnostic.code === 'object' ? ' with a link' : '';
      return `\n  ${diagnostic.source} ${codeOf(diagnostic)}${link}: ${diagnostic.message}`;
    });
    throw new Error(
      `${String(error)}. ${basename(uri.fsPath)} has ${found.length} diagnostics${found.join('')}`,
      { cause: error },
    );
  }
};

/**
 * Runs a task that has to fail, and waits for the error that its matcher finds.
 *
 * VS Code drops an error if it has not found the file a third of a second after
 * the task, which can happen on a busy computer. So the task gets a second run.
 * A wrong matcher or path fails in that one too.
 */
const errorOfTask = async (
  task: Task,
  uri: Uri,
  runs = 2,
): Promise<Diagnostic> => {
  const exitCode = await runTask(task);
  // On Windows the terminal can close before VS Code knows the exit code. It
  // says 0 then, and only the error shows that the task has failed.
  const isUnknown = process.platform === 'win32' && exitCode === 0;
  if (!isUnknown) assertEqual(exitCode, 1);
  try {
    return await amongErrors(
      `the error of ${task.name} with ${task.problemMatchers.join(', ') || 'no matcher'} after exit code ${exitCode}`,
      uri,
      // The errors of the extension have a link to their explanation.
      (errors) => errors.find(({ code }) => typeof code !== 'object'),
      10_000,
    );
  } catch (error) {
    if (runs === 1) throw error;
    console.warn(`        ${String(error)}`);
    return errorOfTask(task, uri, runs - 1);
  }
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

export const run = (): Promise<void> =>
  runSuite([
    {
      name: 'activates from the packaged files',
      run: async () => {
        const extension = extensions.getExtension(EXTENSION_ID);
        if (!extension) throw new Error(`${EXTENSION_ID} is not installed`);
        await extension.activate();
        assertEqual((await open('demo/calc.blood')).languageId, 'blood');
      },
    },
    {
      name: 'shows exactly one hover and finds a definition',
      run: async () => {
        const document = await open('demo/calc.blood');
        const hovers = await eventually('a hover', async () =>
          nonEmpty(await hoversAt(document, 'add(1, 2) == 3')),
        );
        assertEqual(hovers.length, 1);

        const definitions = await definitionsAt(
          document,
          positionOf(document, 'add(1, 2) == 3'),
        );
        assertEqual(
          definitions.map(({ line }) => line),
          [2],
        );
      },
    },
    {
      name: 'shows the types of variables on hover and as hints',
      run: async () => {
        const document = await open('demo/names.blood');
        const hovers = await eventually('the type of a variable', async () =>
          nonEmpty(await hoversAt(document, 'sum + point')),
        );
        assertEqual(hovers.length, 1);
        assertEqual(/\bsum: u64\b/.test(hoverText(hovers)), true);

        const hints = await eventually('inlay hints', async () => {
          const found = await commands.executeCommand<InlayHint[]>(
            'vscode.executeInlayHintProvider',
            document.uri,
            new Range(0, 0, document.lineCount, 0),
          );
          return nonEmpty(found);
        });
        const labels = hints.map(({ label, position }) => [
          position.line,
          typeof label === 'string'
            ? label
            : label.map(({ value }) => value).join(''),
        ]);
        // The literal in the line above already names its type.
        assertEqual(labels, [[9, ': u64']]);
      },
    },
    {
      name: 'finds fields, and names of the standard library',
      run: async () => {
        const document = await open('demo/names.blood');
        const [field] = await eventually('the field', async () =>
          nonEmpty(
            await definitionsAt(
              document,
              positionAfter(document, 'sum + point.'),
            ),
          ),
        );
        assertEqual(field?.uri.toString(), document.uri.toString());
        assertEqual(field?.line, 2);

        const [method] = await eventually('a method of `str`', async () =>
          nonEmpty(
            await definitionsAt(
              document,
              positionAfter(document, 'right: text.'),
            ),
          ),
        );
        assertEqual(method?.uri.scheme, 'blood-std');
        if (!method) return;
        const library = await workspace.openTextDocument(method.uri);
        assertEqual(library.languageId, 'blood');
        assertEqual(/\blen\b/.test(library.lineAt(method.line).text), true);
      },
    },
    {
      name: 'completes members and shows parameters',
      run: async () => {
        const document = await open('demo/names.blood');
        const labels = await eventually('the members of `Point`', async () => {
          const { items } = await commands.executeCommand<CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            positionAfter(document, 'sum + point.'),
            '.',
          );
          const found = items.map(({ label }) =>
            typeof label === 'string' ? label : label.label,
          );
          return found.includes('total') ? found : undefined;
        });
        assertEqual(
          ['left', 'right', 'total'].filter((name) => !labels.includes(name)),
          [],
        );

        const help = await eventually('the parameters of `measure`', async () =>
          commands.executeCommand<SignatureHelp | undefined>(
            'vscode.executeSignatureHelpProvider',
            document.uri,
            positionAfter(document, 'measure("abc", '),
          ),
        );
        assertEqual(help.activeParameter, 1);
        assertEqual(help.signatures[0]?.parameters.length, 2);
      },
    },
    {
      name: 'finds references',
      run: async () => {
        const document = await open('demo/names.blood');
        const references = await eventually('the references', async () =>
          nonEmpty(
            await commands.executeCommand<Location[]>(
              'vscode.executeReferenceProvider',
              document.uri,
              positionAfter(document, 'fn Point.'),
            ),
          ),
        );
        assertEqual(
          references
            .map(({ range }) => range.start.line)
            .filter((line) => line !== 5),
          [9],
        );
      },
    },
    {
      name: 'finds a variable from any of its places',
      run: async () => {
        const names = await open('demo/names.blood');
        const use = positionOf(names, 'extra, right');
        const references = await commands.executeCommand<Location[]>(
          'vscode.executeReferenceProvider',
          names.uri,
          use,
        );
        assertEqual(linesOf(references), [
          ['names.blood', 7],
          ['names.blood', 8],
        ]);
        const highlights = await commands.executeCommand<DocumentHighlight[]>(
          'vscode.executeDocumentHighlights',
          names.uri,
          use,
        );
        assertEqual(
          highlights.map(({ range, kind }) => [range.start.line, kind]),
          [
            [7, DocumentHighlightKind.Write],
            [8, DocumentHighlightKind.Read],
          ],
        );
        const definitions = await eventually('the definition', async () =>
          nonEmpty(await definitionsAt(names, use)),
        );
        assertEqual(
          definitions.map(({ line }) => line),
          [7],
        );
      },
    },
    {
      name: 'registers its commands',
      run: async () => {
        const known = new Set(await commands.getCommands(true));
        assertEqual(
          [
            'bloodTools.explainError',
            'bloodTools.newProject',
            'bloodTools.openGuide',
            'bloodTools.passOn',
            'bloodTools.restart',
            'bloodTools.run',
            'bloodTools.showOutput',
            'bloodTools.test.runReaching',
          ].filter((name) => !known.has(name)),
          [],
        );
      },
    },
    {
      name: 'finds implementations and the type of a variable',
      run: async () => {
        const shapes = await open('shop/shapes.blood');
        const implementations = await eventually('implementations', async () =>
          nonEmpty(
            await commands.executeCommand<(Location | LocationLink)[]>(
              'vscode.executeImplementationProvider',
              shapes.uri,
              positionAfter(shapes, 'pub trait '),
            ),
          ),
        );
        assertEqual(linesOf(implementations), [['shapes.blood', 6]]);

        const stock = await open('shop/stock.blood');
        const types = await eventually('the type of `square`', async () =>
          nonEmpty(
            await commands.executeCommand<(Location | LocationLink)[]>(
              'vscode.executeTypeDefinitionProvider',
              stock.uri,
              positionOf(stock, 'square.side'),
            ),
          ),
        );
        assertEqual(linesOf(types), [['shapes.blood', 4]]);
      },
    },
    {
      name: 'renames a field in every file',
      run: async () => {
        const shapes = await open('shop/shapes.blood');
        const edit = await commands.executeCommand<WorkspaceEdit>(
          'vscode.executeDocumentRenameProvider',
          shapes.uri,
          positionOf(shapes, 'side: u64 }'),
          'width',
        );
        // The declaration, two uses in a line, a short label and another file.
        assertEqual(
          edit
            .entries()
            .map(([uri, edits]) => [
              basename(uri.path),
              edits
                .map(({ newText, range }) => [range.start.line, newText])
                .toSorted(([a], [b]) => Number(a) - Number(b)),
            ])
            .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
          [
            [
              'shapes.blood',
              [
                [4, 'width'],
                [6, 'width'],
                [6, 'width'],
                [8, 'width: side'],
              ],
            ],
            ['stock.blood', [[4, 'width']]],
          ],
        );
      },
    },
    {
      name: 'renames a variable where it means the same',
      run: async () => {
        const names = await open('demo/names.blood');
        const renameTo = (name: string): Thenable<WorkspaceEdit> =>
          commands.executeCommand<WorkspaceEdit>(
            'vscode.executeDocumentRenameProvider',
            names.uri,
            positionOf(names, 'extra, right'),
            name,
          );
        const edit = await renameTo('margin');
        assertEqual(
          edit
            .entries()
            .map(([uri, edits]) => [
              basename(uri.path),
              edits.map(({ range }) => [
                range.start.line,
                names.getText(range),
              ]),
            ]),
          [
            [
              'names.blood',
              [
                [7, 'extra'],
                [8, 'extra'],
              ],
            ],
          ],
        );
        // `text` is the other parameter.
        const refusal = await Promise.resolve(renameTo('text')).then(
          () => '',
          (error: unknown) => String(error),
        );
        assertEqual(/`text` does not work here/.test(refusal), true);
      },
    },
    {
      name: 'refuses a rename to a name that is taken',
      run: async () => {
        const shapes = await open('shop/shapes.blood');
        const refusal = await Promise.resolve(
          commands.executeCommand(
            'vscode.executeDocumentRenameProvider',
            shapes.uri,
            positionAfter(shapes, 'pub fn '),
            'Square',
          ),
        ).then(
          () => '',
          (error: unknown) => String(error),
        );
        assertEqual(/already taken/.test(refusal), true);
      },
    },
    {
      name: 'completes and explains a manifest',
      run: async () => {
        const manifest = await open('shop/package.blood');
        const fields = await eventually('the fields of `Package`', async () => {
          const { items } = await commands.executeCommand<CompletionList>(
            'vscode.executeCompletionItemProvider',
            manifest.uri,
            positionOf(manifest, 'version'),
          );
          const labels = items.map(({ label }) =>
            typeof label === 'string' ? label : label.label,
          );
          return labels.includes('deps') ? labels : undefined;
        });
        assertEqual(fields.includes('entry'), true);
        // A name of ordinary code has no place in a manifest.
        assertEqual(fields.includes('Vec'), false);
        assertEqual((await hoversAt(manifest, 'version')).length, 1);
      },
    },
    {
      name: 'offers to lock the packages of a project',
      run: async () => {
        const folder = file('locked').fsPath;
        await mkdir(folder);
        await writeFile(
          join(folder, 'package.blood'),
          'Package {\n    name: "locked"\n    version: "0.1.0"\n    deps: [\n        Dep { name: "csv", source: .Blood }\n    ]\n}\n',
        );
        const { uri } = await open('locked/package.blood');
        const [error] = await eventually('the missing lock', () =>
          nonEmpty(diagnosticsFrom(uri, 'blood')),
        );
        if (!error) return;
        assertEqual(error.range.start.line, 4);
        // The command can download, so nothing runs before a click.
        assertEqual(
          (await quickFixesFor(uri, error))
            .map(({ title }) => title)
            .filter((title) => title.includes('blood pkg')),
          ['Run `blood pkg lock`'],
        );
        // The file is still open. The retries are for a lint that ends soon,
        // because Windows keeps the folder in which a program runs.
        await rm(folder, { recursive: true, maxRetries: 10, retryDelay: 100 });
      },
    },
    {
      name: 'stops at a breakpoint and shows the call stack',
      run: debugProgram,
    },
    {
      name: 'debugs a test up to its failed assert',
      run: debugOneTest,
    },
    {
      name: 'restarts a debugged test and stops it without a result',
      run: stopDebuggedTest,
    },
    {
      name: 'debugs a test with the input that failed',
      run: debugFailedInput,
    },
    {
      name: 'offers to run a program and runs it',
      run: async () => {
        const { uri } = await open('demo/main.blood');
        const [lens] = await eventually('the button above `main`', async () =>
          nonEmpty(
            (
              await commands.executeCommand<CodeLens[]>(
                'vscode.executeCodeLensProvider',
                uri,
                10,
              )
            ).filter(({ command }) => command?.command === 'bloodTools.run'),
          ),
        );
        assertEqual(lens?.range.start.line, 6);

        const finished = new Promise<number | undefined>((resolve) => {
          const subscription = tasks.onDidEndTaskProcess(
            ({ execution, exitCode }) => {
              if (execution.task.definition['command'] !== 'run') return;
              subscription.dispose();
              resolve(exitCode);
            },
          );
        });
        await commands.executeCommand(
          'bloodTools.run',
          ...(lens?.command?.arguments ?? []),
        );
        assertEqual(await finished, 0);
      },
    },
    {
      name: 'writes the missing arm of a match',
      run: async () => {
        const uri = file('second/arms.blood');
        await writeFile(
          uri.fsPath,
          'namespace second.arms\n\npub enum Side { Left, Right }\n\npub fn flip(side: Side) -> u64 {\n    match side {\n        .Left => 1,\n    }\n}\n',
        );
        const document = await open('second/arms.blood');
        const [error] = await eventually('the missing arm', () =>
          nonEmpty(diagnosticsFrom(uri, 'blood')),
        );
        if (!error) return;
        const fix = (await quickFixesFor(uri, error)).find(({ edit }) =>
          edit
            ?.get(uri)
            .some(({ newText }) => /\.Right => \$todo/.test(newText)),
        );
        assertEqual(fix !== undefined, true);
        if (fix?.edit) await workspace.applyEdit(fix.edit);
        assertEqual(
          /\.Left => 1,\s+\.Right => \$todo/.test(document.getText()),
          true,
        );
        await document.save();
        await rm(uri.fsPath);
      },
    },
    {
      name: 'explains an error code',
      run: async () => {
        const explained = commands.executeCommand('bloodTools.explainError');
        // Takes the first code of the list as soon as the list is there.
        await eventually('the explanation', async () => {
          await commands.executeCommand(
            'workbench.action.acceptSelectedQuickOpenItem',
          );
          return workspace.textDocuments.find(
            ({ uri, getText }) =>
              uri.scheme === 'blood-docs' && /^# \w+\n/.test(getText()),
          );
        });
        await explained;
        const previews = await eventually('the preview', () =>
          nonEmpty(
            window.tabGroups.all
              .flatMap(({ tabs }) => tabs)
              .filter(({ input }) => input instanceof TabInputWebview),
          ),
        );
        await window.tabGroups.close(previews);
      },
    },
    {
      name: 'fixes a compiler error',
      run: async () => {
        const uri = file('second/fixable.blood');
        await writeFile(
          uri.fsPath,
          'namespace second.fixable\n\npub struct Bust {}\n\npub fn risky(n: u64) -> u64 fails { Bust } { if n > 3 { fail Bust {} } else { n } }\n\npub fn calm() -> u64 { risky(1) }\n',
        );
        const document = await open('second/fixable.blood');
        const [error] = await eventually('the unhandled failure', () =>
          nonEmpty(
            diagnosticsFrom(uri, 'blood').filter(
              (diagnostic) => codeOf(diagnostic) === 'unhandled_failure',
            ),
          ),
        );
        if (!error) return;
        assertEqual(error.message.startsWith('rejected'), false);
        const fixes = await quickFixesFor(uri, error);
        assertEqual(
          fixes.filter(({ title }) => title.endsWith(' on to all callers'))
            .length,
          1,
        );
        const fix = fixes.find(({ isPreferred }) => isPreferred);
        assertEqual(fix !== undefined, true);
        if (fix?.edit) await workspace.applyEdit(fix.edit);
        assertEqual(
          document.lineAt(6).text,
          'pub fn calm() -> u64 fails { Bust } { risky(1)? }',
        );
        await eventually('the error to disappear', () =>
          diagnosticsFrom(uri, 'blood').length === 0 ? true : undefined,
        );
        await document.save();
      },
    },
    {
      name: 'fixes compiler errors without the language server',
      run: async () => {
        await change('server.enabled', false);
        try {
          const uri = file('second/alone.blood');
          await writeFile(
            uri.fsPath,
            `namespace second.alone

pub struct Bust {}

pub struct Point { left: u64, right: u64 }

pub fn risky(n: u64) -> u64 fails { Bust } { if n > 3 { fail Bust {} } else { n } }

pub fn calm() -> u64 { 1 + risky(1) }

pub fn half() -> Point { Point { left: 1 } }

pub fn side(point: Point) -> u64 { point.lefft }

pub fn open() -> bool {
    let x = 1
    true
}
`,
          );
          const document = await open('second/alone.blood');
          await replaceAndSave(
            document,
            'pub struct Bust {}',
            'pub struct Bust {} ',
          );
          // The first errors can be from before the save. They have no fixes,
          // because their places in the new text would be a guess.
          const titles = await eventually('errors with fixes', async () => {
            const errors = diagnosticsFrom(uri, 'blood');
            const found = await Promise.all(
              errors.map(
                async (error) =>
                  [
                    codeOf(error),
                    typeof error.code,
                    (
                      (await quickFixesFor(uri, error).then(
                        undefined,
                        unlessCancelled,
                      )) ?? []
                    )
                      .map(({ title }) => title)
                      // VS Code adds these for its own assistant.
                      .filter((title) => !/^(?:Fix|Explain)$/.test(title)),
                  ] as const,
              ),
            );
            const isComplete =
              found.length === 4 && found.every(([, , fixes]) => fixes.length);
            return isComplete ? found : undefined;
          });
          assertEqual(
            titles.toSorted(([a], [b]) => String(a).localeCompare(String(b))),
            [
              [
                'missing_struct_field',
                'object',
                ['Add the field `right` with a `$todo` hole to fill in'],
              ],
              [
                'unhandled_failure',
                'object',
                [
                  'Pass `second.alone.Bust` on with `?`',
                  'Pass `second.alone.Bust` on to all callers',
                ],
              ],
              ['unknown_field', 'object', ['Change to `left`']],
              [
                'untyped_literal',
                'object',
                ['Change to `1u64`', 'Change to `1i64`'],
              ],
            ],
          );
          const failure = diagnosticsFrom(uri, 'blood').find(
            (error) => codeOf(error) === 'unhandled_failure',
          );
          const [fix] = failure ? await quickFixesFor(uri, failure) : [];
          if (fix?.edit) await workspace.applyEdit(fix.edit);
          assertEqual(
            document.lineAt(8).text,
            'pub fn calm() -> u64 fails { Bust } { 1 + risky(1)? }',
          );
          await document.save();
          await rm(uri.fsPath);
        } finally {
          await change('server.enabled', true);
        }
      },
    },
    {
      name: 'shows the errors of closed files after a save',
      run: async () => {
        const closed = file('second/closed.blood');
        await writeFile(
          closed.fsPath,
          'namespace second.closed\n\npub fn three() -> str { 3 }\n',
        );
        const gone = file('second/gone.blood');
        await writeFile(
          gone.fsPath,
          'namespace second.gone\n\npub fn four() -> str { 4 }\n',
        );
        const document = await open('second/fixable.blood');
        await window.activeTextEditor?.edit((edit) =>
          edit.insert(new Position(1, 0), '\n'),
        );
        await document.save();
        const [error] = await eventually('the error of a closed file', () =>
          nonEmpty(diagnosticsFrom(closed, 'blood')),
        );
        assertEqual(codeOf(error), 'type_mismatch');
        assertEqual(typeof error?.code, 'object');
        assertEqual(error?.range.start.line, 2);

        await eventually('the error of another file', () =>
          nonEmpty(diagnosticsFrom(gone, 'blood')),
        );
        await rm(gone.fsPath);
        await eventually('the error to go with its file', () =>
          diagnosticsFrom(gone, 'blood').length === 0 ? true : undefined,
        );

        // The language server takes over when the file opens.
        await open('second/closed.blood');
        await eventually('the error of the server', () =>
          nonEmpty(diagnosticsFrom(closed, 'blood')),
        );
        // And nothing shows it a second time.
        await new Promise((resolve) => setTimeout(resolve, 3000));
        assertEqual(diagnosticsFrom(closed, 'blood').length, 1);
        await rm(closed.fsPath);
      },
    },
    {
      name: 'serves a package nested in another package once',
      run: async () => {
        const document = await open('demo/nested/inner.blood');
        const hovers = await eventually(
          'a hover in the nested package',
          async () => nonEmpty(await hoversAt(document, 'twice(2)')),
        );
        assertEqual(hovers.length, 1);
      },
    },
    {
      name: 'reports compiler errors in a second project',
      run: async () => {
        await open('second/broken.blood');
        const [diagnostic] = await eventually('a diagnostic', () =>
          nonEmpty(diagnosticsFrom(file('second/broken.blood'), 'blood')),
        );
        assertEqual(codeOf(diagnostic), 'type_mismatch');
        const target =
          typeof diagnostic?.code === 'object' && diagnostic.code.target;
        // A link to the compiler's own explanation of the code.
        const page = target && (await workspace.openTextDocument(target));
        assertEqual(
          page && page.getText().startsWith('# type_mismatch\n'),
          true,
        );
        assertEqual(diagnostic?.severity, DiagnosticSeverity.Error);
        assertEqual(diagnostic?.range.start.line, 2);
      },
    },
    {
      name: 'replaces the language servers on a restart',
      run: async () => {
        const { uri } = await open('second/broken.blood');
        const shown = (): number => diagnosticsFrom(uri, 'blood').length;
        await eventually('the error', () => shown() > 0 || undefined);

        // The errors of a server go with it.
        let hasStopped = false;
        const listener = languages.onDidChangeDiagnostics(() => {
          hasStopped ||= shown() === 0;
        });
        await commands.executeCommand('bloodTools.restart');
        await eventually('the end of the old server', () =>
          hasStopped ? true : undefined,
        );
        await eventually('the error again', () => shown() > 0 || undefined);
        listener.dispose();
      },
    },
    {
      name: 'clears an error that is fixed outside the editor',
      run: async () => {
        const dependency = file('demo/shared.blood');
        await writeFile(
          dependency.fsPath,
          'namespace demo.shared\n\npub fn size() -> str { "x" }\n',
        );
        await writeFile(
          file('demo/user.blood').fsPath,
          'namespace demo.user\n\npub fn double() -> u64 { demo.shared.size() * 2 }\n',
        );
        await open('demo/user.blood');
        await eventually('the type error', () =>
          nonEmpty(diagnosticsFrom(file('demo/user.blood'), 'blood')),
        );
        await writeFile(
          dependency.fsPath,
          'namespace demo.shared\n\npub fn size() -> u64 { 1 }\n',
        );
        await eventually('the error to disappear', () =>
          diagnosticsFrom(file('demo/user.blood'), 'blood').length === 0
            ? true
            : undefined,
        );
      },
    },
    {
      name: 'notices a source folder that moves away and back',
      run: async () => {
        const folder = file('demo/lib').fsPath;
        const away = join(workspaceRoot(), '..', 'lib-away');
        await mkdir(folder);
        await writeFile(
          join(folder, 'l.blood'),
          'namespace demo.lib\n\npub fn size() -> u64 { 1 }\n',
        );
        const uri = file('demo/uses.blood');
        await writeFile(
          uri.fsPath,
          'namespace demo.uses\n\npub fn all() -> u64 { demo.lib.size() }\n',
        );
        const document = await open('demo/uses.blood');
        await eventually('a hover', async () =>
          nonEmpty(await hoversAt(document, 'all()')),
        );

        await rename(folder, away);
        await eventually('the error about the missing folder', () =>
          nonEmpty(diagnosticsFrom(uri, 'blood')),
        );
        await rename(away, folder);
        await eventually('the error to disappear', () =>
          diagnosticsFrom(uri, 'blood').length === 0 ? true : undefined,
        );
      },
    },
    {
      name: 'stops a server when the project pins another compiler',
      run: async () => {
        const broken = file('second/broken.blood');
        const manifest = file('second/package.blood').fsPath;
        const original = await readFile(manifest, 'utf8');
        await open('second/broken.blood');
        await eventually('the type error', () =>
          nonEmpty(diagnosticsFrom(broken, 'blood')),
        );

        // No such version exists, so the new server cannot start.
        await writeFile(
          manifest,
          original.replace('{', '{\n    toolchain: "0.0.999"'),
        );
        await eventually('the end of the old server', () =>
          diagnosticsFrom(broken, 'blood').length === 0 ? true : undefined,
        );
        await writeFile(manifest, original);
        await eventually('the type error of a new server', () =>
          nonEmpty(diagnosticsFrom(broken, 'blood')),
        );
      },
    },
    {
      name: 'marks a pin that Blood refuses',
      run: async () => {
        const broken = file('second/broken.blood');
        const manifest = file('second/package.blood');
        const original = await readFile(manifest.fsPath, 'utf8');
        await open('second/broken.blood');

        // Older than the oldest version that any Blood allows here. Since
        // 0.0.23 the server runs all the same, and before that it ends.
        await writeFile(
          manifest.fsPath,
          original.replace('{', '{\n    toolchain: "0.0.10"'),
        );
        const [problem] = await eventually('the error about the pin', () =>
          nonEmpty(diagnosticsFrom(manifest, 'blood')),
        );
        assertEqual(problem?.message.includes('pins Blood 0.0.10'), true);
        assertEqual(problem?.range.start.line, 1);

        await writeFile(manifest.fsPath, original);
        await eventually('the end of the error', () =>
          diagnosticsFrom(manifest, 'blood').length === 0 ? true : undefined,
        );
        await eventually('the type error', () =>
          nonEmpty(diagnosticsFrom(broken, 'blood')),
        );
      },
    },
    {
      name: 'publishes lint findings when a file is saved',
      run: async () => {
        const uri = file('demo/shapes.blood');
        await writeFile(
          uri.fsPath,
          'namespace demo.shapes\n\npub struct Point { x: u64, y: u64 }\n',
        );
        const document = await open('demo/shapes.blood');
        const editor = window.activeTextEditor;
        await editor?.edit((edit) =>
          edit.insert(new Position(3, 0), '\npub const SIDES: u64 = 4\n'),
        );
        await document.save();
        const findings = await eventually('lint findings', () =>
          nonEmpty(diagnosticsFrom(uri, 'blood lint')),
        );
        assertEqual(
          findings.some(
            ({ code, range }) =>
              code === 'unmarked_copy' && range.start.line === 2,
          ),
          true,
        );

        const finding = findings.find(({ code }) => code === 'unmarked_copy');
        if (!finding) return;
        const fixes = await quickFixesFor(uri, finding);
        assertEqual(
          fixes.map(({ title }) => title),
          [
            'Add `@derive(Copy)`',
            'Turn off `unmarked_copy` in blood-lint.json',
          ],
        );
        const [{ edit } = {}] = fixes;
        if (edit) await workspace.applyEdit(edit);
        assertEqual(document.lineAt(2).text, '@derive(Copy)');
        await document.save();
        await eventually('the finding to disappear', () =>
          diagnosticsFrom(uri, 'blood lint').length === 0 ? true : undefined,
        );
      },
    },
    {
      name: 'runs tasks in the project root and reports their errors',
      run: async () => {
        assertEqual(await runTask(await bloodTask('check', 'demo')), 0);
        // The language server reports the same error while the file is open.
        const { uri: broken } = await open('second/broken.blood');
        const shown = await amongErrors(
          'the error of the language server',
          broken,
          (errors) => (errors.length === 1 ? errors[0] : undefined),
        );
        const task = await bloodTask('check', 'second');
        const error = await errorOfTask(task, broken);
        assertEqual(codeOf(error), 'type_mismatch');
        assertEqual(error.range.start, shown.range.start);
        // The errors of closed files do not come on top of these two.
        await amongErrors(
          'one error of each',
          broken,
          ({ length }) => length === 2 || undefined,
        );
      },
    },
    {
      name: 'reports the errors of a task whose root is a full path',
      run: async () => {
        // Not a package of another test, whose tasks leave their errors behind.
        const root = file('byPath').fsPath;
        await mkdir(root);
        await writeFile(
          join(root, 'package.blood'),
          'Package {\n    name: "by_path"\n    version: "0.1.0"\n}\n',
        );
        await writeFile(
          join(root, 'wrong.blood'),
          'namespace by_path\n\npub fn count() -> u64 { "one" }\n',
        );
        const { uri: wrong } = await open('byPath/wrong.blood');
        const settings = file('.vscode');
        const task = {
          type: 'blood',
          label: 'by path',
          command: 'check',
          // People write the drive in capitals, and VS Code does not.
          root: root.replace(/^[a-z]:/, (drive) => drive.toUpperCase()),
        };
        await mkdir(settings.fsPath, { recursive: true });
        await writeFile(
          join(settings.fsPath, 'tasks.json'),
          JSON.stringify({ version: '2.0.0', tasks: [task] }),
        );
        try {
          const configured = await eventually(
            'the task of the file',
            async () =>
              (await tasks.fetchTasks({ type: 'blood' })).find(
                ({ name }) => name === task.label,
              ),
          );
          await amongErrors(
            'the error of the language server',
            wrong,
            nonEmpty,
          );
          const error = await errorOfTask(configured, wrong);
          assertEqual(codeOf(error), 'type_mismatch');
          assertEqual(error.range.start.line, 2);
        } finally {
          await rm(settings.fsPath, { recursive: true });
        }
      },
    },
    {
      name: 'lists and runs the tests of the open file',
      run: async () => {
        const { uri } = await open('demo/calc.blood');
        await testsIn(uri, 2);
        assertEqual(await runTests('testing.runCurrentFile'), {
          adds: PASSED,
          'adds wrong': FAILED,
        });
      },
    },
    {
      name: 'runs the tests again that a save can change',
      run: async () => {
        const document = await open('demo/calc.blood');
        await testsIn(document.uri, 2);
        const original = document.getText();
        await commands.executeCommand('testing.startContinuousRun');
        try {
          // The first save can run more, if Blood has not seen the tests yet.
          const first = await resultsAfter(() =>
            replaceAndSave(document, 'add(1, 2) == 3', 'add(2, 2) == 3'),
          );
          assertEqual(first['adds'], FAILED);
          assertEqual(
            await resultsAfter(() =>
              replaceAndSave(document, 'sum == 4', 'sum == 3'),
            ),
            { 'adds wrong': PASSED },
          );

          // The mode stays on in the editor, so it has to work after a restart.
          await change('testing.enabled', false);
          await change('testing.enabled', true);
          await testsIn(document.uri, 2);
          await new Promise((resolve) => setTimeout(resolve, 3000));
          const later = await resultsAfter(() =>
            replaceAndSave(document, 'sum == 3', 'sum == 5'),
          );
          assertEqual(later['adds wrong'], FAILED);
        } finally {
          await commands.executeCommand('testing.stopContinuousRun');
          await replaceAndSave(document, document.getText(), original);
        }
      },
    },
    {
      name: 'follows tests that move while their file is closed',
      run: async () => {
        const uri = file('demo/moved.blood');
        const source =
          'namespace demo.moved\n\ntest "first" { assert true }\n\ntest "second" { assert true }\n';
        await writeFile(uri.fsPath, source);
        await testsIn(uri, 2);
        await writeFile(uri.fsPath, `// one\n// two\n${source}`);
        // The positions change without any event that a test could wait for.
        await new Promise((resolve) => setTimeout(resolve, 2000));

        const document = await open('demo/moved.blood');
        const cursor = positionOf(document, 'test "second"');
        const editor = window.activeTextEditor;
        if (!editor) throw new Error('demo/moved.blood is not shown');
        editor.selection = new Selection(cursor, cursor);
        assertEqual(await runTests('testing.runAtCursor'), { second: PASSED });
      },
    },
    {
      name: 'offers its snippets',
      run: async () => {
        const prefixes = Object.values(
          JSON.parse(
            await readFile(
              join(
                extensions.getExtension(EXTENSION_ID)?.extensionPath ?? '',
                'snippets',
                'blood.json',
              ),
              'utf8',
            ),
          ) as Record<string, { prefix: string }>,
        ).map(({ prefix }) => prefix);
        const document = await workspace.openTextDocument({
          language: 'blood',
          content: '',
        });
        const { items } = await commands.executeCommand<CompletionList>(
          'vscode.executeCompletionItemProvider',
          document.uri,
          new Position(0, 0),
        );
        const labels = new Set(
          items.map(({ label }) =>
            typeof label === 'string' ? label : label.label,
          ),
        );
        assertEqual(
          prefixes.filter((prefix) => !labels.has(prefix)),
          [],
        );
      },
    },
    {
      name: 'works again after a restart',
      run: async () => {
        await commands.executeCommand('bloodTools.restart');
        const document = await open('demo/calc.blood');
        const hovers = await eventually('a hover after the restart', async () =>
          nonEmpty(await hoversAt(document, 'add(1, 2) == 3')),
        );
        assertEqual(hovers.length, 1);
      },
    },
  ]);
