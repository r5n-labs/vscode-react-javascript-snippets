import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import type { DebugConfiguration, Memento, Uri } from 'vscode';

import type { ProcessResult } from '../src/process';
import type { BloodSession } from '../src/session';

type DebugSession = {
  readonly id: string;
  readonly configuration: DebugConfiguration;
};
type Provider = {
  readonly resolveDebugConfigurationWithSubstitutedVariables?: (
    folder: unknown,
    configuration: DebugConfiguration,
  ) => Promise<DebugConfiguration | undefined>;
};
type Factory = {
  readonly createDebugAdapterDescriptor: (
    session: DebugSession,
  ) => Promise<unknown>;
};

/** What the module under test registers in VS Code. */
const editor: {
  resolve?: Provider['resolveDebugConfigurationWithSubstitutedVariables'];
  factory?: Factory;
  end?: (session: DebugSession) => void;
  readonly errors: string[];
} = { errors: [] };

const nothing = { dispose: () => undefined };

await mock.module('vscode', () => ({
  CancellationError: class extends Error {},
  commands: { executeCommand: () => Promise.resolve() },
  debug: {
    registerDebugConfigurationProvider: (_type: string, provider: Provider) => {
      editor.resolve ??=
        provider.resolveDebugConfigurationWithSubstitutedVariables;
      return nothing;
    },
    registerDebugAdapterDescriptorFactory: (
      _type: string,
      factory: Factory,
    ) => {
      editor.factory = factory;
      return nothing;
    },
    registerDebugAdapterTrackerFactory: () => nothing,
    onDidStartDebugSession: () => nothing,
    onDidTerminateDebugSession: (listener: typeof editor.end) => {
      editor.end = listener;
      return nothing;
    },
  },
  DebugAdapterExecutable: class {
    constructor(readonly command: string) {}
  },
  DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
  Disposable: { from: () => nothing },
  extensions: { getExtension: () => undefined },
  languages: { registerEvaluatableExpressionProvider: () => nothing },
  ProgressLocation: { Notification: 15 },
  window: {
    activeTextEditor: undefined,
    showErrorMessage: (message: string) => {
      editor.errors.push(message);
      return Promise.resolve();
    },
    withProgress: (
      _options: unknown,
      task: (progress: unknown, token: unknown) => unknown,
    ) => task({}, { onCancellationRequested: () => nothing }),
  },
  workspace: {
    getWorkspaceFolder: () => undefined,
    workspaceFolders: undefined,
  },
}));

const {
  correctMessage,
  mainOf,
  pickLldbDap,
  readEntry,
  readLaunch,
  registerDebugging,
} = await import('../src/debugging');

test('reads the entry of a manifest, but not one in a comment', () => {
  expect(
    readEntry(`Package {
      // entry: "app.old"
      name: "app" // entry: "app.older"
      home: "https://example.org"
      entry: "app.main"
    }`),
  ).toBe('app.main');
  expect(readEntry('Package { name: "lib" }')).toBeUndefined();
});

test('names the main function of a file by its namespace', () => {
  expect(mainOf('// namespace old\nnamespace app.tool;\nfn main() {}')).toBe(
    'app.tool.main',
  );
  expect(mainOf('namespace app\n// fn main() {}\nfn run() {}')).toBe(undefined);
});

test('refuses values that would reach blood as something else', () => {
  const launch = { type: 'blood', name: 'x', request: 'launch' };

  expect(readLaunch({ ...launch, entry: 'app.main' })).toMatchObject({
    entry: 'app.main',
    args: [],
    env: {},
  });
  for (const wrong of [
    { entry: '--release' },
    { entry: '../main' },
    { args: 'one two' },
    { env: { COUNT: 1 } },
    { request: 'attach' },
  ]) {
    expect(readLaunch({ ...launch, ...wrong })).toBeString();
  }
});

test('prefers the plain lldb-dap, then the newest LLVM', () => {
  expect(pickLldbDap(['lldb-dap-9', 'lldb-dap-20', 'lldb-dap-18'])).toBe(
    'lldb-dap-20',
  );
  expect(pickLldbDap(['lldb-dap-20', 'lldb-dap'])).toBe('lldb-dap');
  expect(pickLldbDap(['lldb', 'lldb-dap-20.old'])).toBeUndefined();
});

describe('messages of the debugger', () => {
  test('Restart never runs the old program', () => {
    const answer = {
      command: 'initialize',
      body: { supportsRestartRequest: true, supportsLogPoints: true },
    };
    const event = {
      event: 'capabilities',
      body: { capabilities: { supportsRestartRequest: true } },
    };
    correctMessage(answer);
    correctMessage(event);

    expect(answer.body).toEqual({
      supportsRestartRequest: false,
      supportsLogPoints: true,
    });
    expect(event.body.capabilities.supportsRestartRequest).toBeFalse();
  });

  test('only frames without a file lose their source', () => {
    const own = { name: 'app.main', source: { path: '/app/main.blood' } };
    const machineCode = {
      name: 'start',
      source: { path: 'dyld`start', sourceReference: 2 },
    };
    const standard = {
      name: 'std.Vec.push',
      source: { path: '/app/std/vec.blood' },
    };
    const message = {
      command: 'stackTrace',
      body: { stackFrames: [{ ...standard }, { ...own }, { ...machineCode }] },
    };
    correctMessage(message, (path) => path === '/app/main.blood');

    expect(message.body.stackFrames as unknown[]).toEqual([
      { name: 'std.Vec.push', presentationHint: 'subtle' },
      own,
      machineCode,
    ]);
  });
});

const start = (id: string, configuration: DebugConfiguration) =>
  editor.factory?.createDebugAdapterDescriptor({ id, configuration });

describe.skipIf(process.platform === 'win32')('programs', () => {
  const searchPath = process.env['PATH'];
  let folder = '';
  let answer: ProcessResult;
  let feature: ReturnType<typeof registerDebugging>;

  const ok = { _tag: 'Exited', code: 0, stdout: '', stderr: '' } as const;
  const launch = async (): Promise<DebugConfiguration> => {
    const configuration = await editor.resolve?.(undefined, {
      type: 'blood',
      name: 'x',
      request: 'launch',
      root: join(folder, 'app'),
    });
    if (!configuration) throw new Error(editor.errors.join('\n'));
    return configuration;
  };
  /** The removal of a program is queued, and so is the next build. */
  const settle = async (): Promise<void> => {
    answer = { ...ok, code: 1 };
    await launch()
      .then((other) => start('settle', { ...other, entry: 'app.other' }))
      .catch(() => undefined);
    answer = ok;
  };

  beforeAll(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), 'blood-debug-')));
    await mkdir(join(folder, 'app'));
    await writeFile(
      join(folder, 'app', 'package.blood'),
      'Package { name: "app", entry: "app.main" }',
    );
    await writeFile(join(folder, 'lldb-dap'), '', { mode: 0o755 });
    process.env['PATH'] = [folder, searchPath].join(delimiter);
    answer = ok;
    const session = {
      output: { warn: () => undefined, error: () => undefined },
      run: async (_root: string, args: readonly string[]) => {
        const program = args[args.indexOf('-o') + 1] ?? '';
        const store = args[args.indexOf('--db') + 1] ?? '';
        await mkdir(dirname(program), { recursive: true });
        await mkdir(store, { recursive: true });
        if (answer === ok) await writeFile(program, '');
        return answer;
      },
    } as unknown as BloodSession;
    feature = registerDebugging(
      session,
      { fsPath: join(folder, 'storage') } as Uri,
      { get: () => true } as unknown as Memento,
    );
  });

  afterAll(async () => {
    process.env['PATH'] = searchPath;
    await rm(folder, { recursive: true, force: true });
  });

  test('a program stays until the last session that uses it ends', async () => {
    const configuration = await launch();
    const program = String(configuration['program']);
    await start('first', configuration);
    await start('second', configuration);

    editor.end?.({ id: 'first', configuration });
    await settle();
    expect(existsSync(program)).toBeTrue();

    editor.end?.({ id: 'second', configuration });
    await settle();
    expect(existsSync(program)).toBeFalse();
  });

  test('a session that starts again builds the program again', async () => {
    const configuration = await launch();
    await start('before', configuration);
    editor.end?.({ id: 'before', configuration });
    await start('after', configuration);

    expect(existsSync(String(configuration['program']))).toBeTrue();
  });

  test('a refused build stops the session with the first error', async () => {
    const configuration = await launch();
    answer = {
      ...ok,
      code: 1,
      stderr: '[load] rejected unbound_name: x (main.blood)\n --> main.blood\n',
    };
    const failure = await Promise.resolve(start('broken', configuration)).catch(
      (error: unknown) => error,
    );
    answer = ok;

    expect(String(failure)).toBe(
      'Error: Blood cannot build app.main: [load] rejected unbound_name: x (main.blood)',
    );
  });

  test('nothing is left when the extension stops', async () => {
    const configuration = await launch();
    await start('last', configuration);
    const project = dirname(dirname(String(configuration['program'])));
    expect(existsSync(project)).toBeTrue();
    await feature.dispose();

    expect(existsSync(project)).toBeFalse();
  });
});
