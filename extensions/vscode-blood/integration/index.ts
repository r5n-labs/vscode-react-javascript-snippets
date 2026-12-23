import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  commands,
  DiagnosticSeverity,
  extensions,
  languages,
  Position,
  Selection,
  tasks,
  Uri,
  window,
  workspace,
  type CompletionList,
  type Diagnostic,
  type Hover,
  type Location,
  type LocationLink,
  type Task,
  type TextDocument,
} from 'vscode';

import {
  assertEqual,
  eventually,
  runSuite,
} from '../../../scripts/integrationSuite';

const EXTENSION_ID = 'r5n.blood-tools';

const workspaceRoot = (): string => {
  const [folder] = workspace.workspaceFolders ?? [];
  if (!folder) throw new Error('The integration workspace is not open');
  return folder.uri.fsPath;
};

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

/** Runs tests with a command of VS Code and returns the state of each. */
const runTests = async (command: string): Promise<Record<string, number>> => {
  const previous = (await readLatestResults())?.completedAt ?? 0;
  await commands.executeCommand(command);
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

        const definitions = await commands.executeCommand<
          (Location | LocationLink)[]
        >(
          'vscode.executeDefinitionProvider',
          document.uri,
          positionOf(document, 'add(1, 2) == 3'),
        );
        assertEqual(
          definitions.map((definition) =>
            'range' in definition
              ? definition.range.start.line
              : definition.targetRange.start.line,
          ),
          [2],
        );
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
        assertEqual(diagnostic?.code, 'type_mismatch');
        assertEqual(diagnostic?.severity, DiagnosticSeverity.Error);
        assertEqual(diagnostic?.range.start.line, 2);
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
      },
    },
    {
      name: 'runs tasks in the project root and reports their errors',
      run: async () => {
        assertEqual(await runTask(await bloodTask('check', 'demo')), 0);
        // The language server reports the same error while the file is open.
        const { uri: broken } = await open('second/broken.blood');
        await eventually('the error of the language server', () =>
          diagnosticsFrom(broken, 'blood').length === 1 ? true : undefined,
        );
        assertEqual(await runTask(await bloodTask('check', 'second')), 1);
        const [first, second] = await eventually(
          'the error of the task',
          () => {
            const found = diagnosticsFrom(broken, 'blood');
            return found.length === 2 ? found : undefined;
          },
        );
        assertEqual(first?.range.start, second?.range.start);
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
