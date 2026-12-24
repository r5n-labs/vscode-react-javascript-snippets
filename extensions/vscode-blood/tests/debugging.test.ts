import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import type { DebugConfiguration, Memento, Uri } from 'vscode';

import type { BloodSession } from '../src/session';
import { encodeTest } from '../src/testProgram';
import { readSource } from '../src/typedHoles';

type DebugSession = {
  readonly id: string;
  readonly configuration: DebugConfiguration;
};
type Provider = {
  readonly resolveDebugConfiguration?: (
    folder: unknown,
    configuration: DebugConfiguration,
  ) => Promise<DebugConfiguration | undefined>;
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
type TrackerFactory = {
  readonly createDebugAdapterTracker: (
    session: DebugSession,
  ) => { readonly onDidSendMessage?: (message: unknown) => void } | undefined;
};

/** What the module under test registers in VS Code. */
const editor: {
  resolve?: Provider['resolveDebugConfigurationWithSubstitutedVariables'];
  resolveFirst?: Provider['resolveDebugConfiguration'];
  factory?: Factory;
  tracker?: TrackerFactory;
  end?: (session: DebugSession) => void;
  /** Presses Cancel in the last notification. */
  cancel?: () => void;
  readonly errors: string[];
} = { errors: [] };

const nothing = { dispose: () => undefined };

await mock.module('vscode', () => ({
  CancellationError: class extends Error {},
  commands: { executeCommand: () => Promise.resolve() },
  debug: {
    registerDebugConfigurationProvider: (_type: string, provider: Provider) => {
      editor.resolveFirst ??= provider.resolveDebugConfiguration;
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
    registerDebugAdapterTrackerFactory: (
      _type: string,
      tracker: TrackerFactory,
    ) => {
      editor.tracker ??= tracker;
      return nothing;
    },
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
    ) =>
      task(
        {},
        {
          onCancellationRequested: (listener: () => void) => {
            editor.cancel = listener;
            return nothing;
          },
        },
      ),
  },
  workspace: {
    getWorkspaceFolder: () => undefined,
    isTrusted: true,
    workspaceFolders: undefined,
  },
}));

const { CancellationError } = await import('vscode');
const {
  correctMessage,
  correctRequest,
  functionName,
  lldbInitCommands,
  mainOf,
  pickLldbDap,
  readLaunch,
  registerDebugCheck,
  registerDebugging,
  variableAt,
} = await import('../src/debugging');

test('names the main function of a file by its namespace', () => {
  expect(mainOf('// namespace old\nnamespace app.tool;\nfn main() {}')).toBe(
    'app.tool.main',
  );
  expect(mainOf('namespace app\n// fn main() {}\nfn run() {}')).toBe(undefined);
  expect(
    mainOf(
      'namespace app.util\nfn one() {}\nnamespace app\nfn main() {}\nnamespace app.more\n',
    ),
  ).toBe('app.main');
  expect(mainOf('namespace app.r#loop\nfn main() {}')).toBe('app.loop.main');
  // Never the entry of the package, which is another program.
  expect(mainOf('pub fn main() -> u8 {\n  7\n}\n')).toBe('main');
});

test('says why nothing can be debugged without a compiler', async () => {
  editor.resolveFirst = undefined;
  let isReady = false;
  registerDebugCheck(
    () => isReady,
    () =>
      Promise.resolve({
        _tag: 'Outdated',
        path: '/bin/blood',
        version: '0.0.19',
      }),
  );
  const configuration = { type: 'blood', name: 'x', request: 'launch' };
  const resolve = () => editor.resolveFirst?.(undefined, configuration);

  expect(await resolve()).toBeUndefined();
  expect(editor.errors.at(-1)).toContain('/bin/blood is Blood 0.0.19');
  isReady = true;
  expect(await resolve()).toBe(configuration);
});

test('refuses values of the wrong type', () => {
  const launch = { type: 'blood', name: 'x', request: 'launch' };

  expect(readLaunch({ ...launch, entry: 'app.main' })).toMatchObject({
    entry: 'app.main',
    args: [],
    env: {},
  });
  for (const wrong of [
    { entry: 1 },
    { args: 'one two' },
    { env: { COUNT: 1 } },
    { request: 'attach' },
  ]) {
    expect(readLaunch({ ...launch, ...wrong })).toBeString();
  }
});

test('prefers the plain lldb-dap, then the newest LLVM', () => {
  const pick = (...names: string[]): string | undefined =>
    pickLldbDap(names, 'linux');
  expect(pick('lldb-dap-9', 'lldb-dap-20', 'lldb-dap-18')).toBe('lldb-dap-20');
  expect(pick('lldb-dap-20', 'lldb-dap')).toBe('lldb-dap');
  expect(pick('lldb', 'lldb-dap-20.old')).toBeUndefined();
  // WSL has the folders of Windows on its PATH.
  expect(pick('lldb-dap.exe')).toBeUndefined();
  expect(pickLldbDap(['lldb-dap', 'lldb-dap.exe'], 'win32')).toBe(
    'lldb-dap.exe',
  );
});

test('asks for the values of variables and their fields only', () => {
  const text = `namespace app
fn total(line: Line) -> u64 {
  let base = line.price * count(line)
  "\${line.name} \${base} \${lines()[0].price}"
}
`;
  const source = readSource(text);
  const valueAt = (place: string): string | undefined => {
    const found = variableAt(source, text.indexOf(place));
    return found && text.slice(found.start, found.end);
  };

  expect(valueAt('base =')).toBe('base');
  expect(valueAt('price *')).toBe('line.price');
  expect(valueAt('line.price')).toBe('line');
  expect(valueAt('name}')).toBe('line.name');
  expect(valueAt('base}')).toBe('base');
  for (const other of ['total', 'count(', 'Line)', 'price}', 'let']) {
    expect(valueAt(other)).toBeUndefined();
  }
});

describe('messages of the debugger', () => {
  test('lldb is asked for no progress messages', () => {
    const request = {
      command: 'initialize',
      arguments: { adapterID: 'blood', supportsProgressReporting: true },
    };
    correctRequest(request);
    expect(request.arguments).toEqual({
      adapterID: 'blood',
      supportsProgressReporting: false,
    });
  });

  test('Restart never runs the old program', () => {
    const answer = {
      command: 'initialize',
      body: { supportsRestartRequest: true, supportsLogPoints: true },
    };
    const event = {
      event: 'capabilities',
      body: { capabilities: { supportsRestartRequest: true } },
    };
    correctMessage(answer, '0.0.22');
    correctMessage(event, '0.0.22');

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
    correctMessage(message, '0.0.22', (path) => path === '/app/main.blood');

    expect(message.body.stackFrames as unknown[]).toEqual([
      { name: 'std.Vec.push', presentationHint: 'subtle' },
      own,
      machineCode,
    ]);
  });
});

test('names functions as their source does, not as the linker does', () => {
  const hash = '520580992d273ec331070837b7851577';
  const instance = '482d88a96d615cd862f9d5820a756441f1efeafd6e992';
  // Link names of blood 0.0.22.
  for (const [name, expected] of [
    [`blood$my_app_my_app.Pair.first$${hash}`, 'my_app.Pair.first'],
    [`blood$my_app_my_app.main_${instance}$${hash}`, 'my_app.main'],
    [`blood$my_app_main$${hash}`, 'main'],
    // No more than 64 letters fit before the last hash.
    [
      `blood$my_app_my_app.math_tests.blood_tools_test_297623b38109d1de3cbb06$${hash}`,
      'my_app.math_tests.blood_tools_test',
    ],
    [`blood$my_app_my_app.add_deadbeef$${hash}`, 'my_app.add_deadbeef'],
    [`blood$std.Vec.push$${hash}`, 'std.Vec.push'],
    [`blood$other_other.run$${hash}`, 'other_other.run'],
    ['my_app.main', 'my_app.main'],
    ['__blood_trap_bounds', '__blood_trap_bounds'],
  ] as const) {
    expect(functionName(name, 'my_app')).toBe(expected);
  }

  const message = {
    command: 'stackTrace',
    body: {
      stackFrames: [
        {
          name: `blood$app_app.main$${hash}`,
          source: { path: '/app/a.blood' },
        },
        { name: `blood$std.Vec.push$${hash}`, source: { path: '/app/std/x' } },
      ],
    },
  };
  correctMessage(
    message,
    '0.0.22',
    (path) => path === '/app/a.blood',
    () => 'app',
  );
  expect(message.body.stackFrames as unknown[]).toEqual([
    { name: 'app.main', source: { path: '/app/a.blood' } },
    { name: 'std.Vec.push', presentationHint: 'subtle' },
  ]);
});

test.each([
  ['0.0.20', 'Blood 0.0.20 does not describe variables'],
  ['0.0.22', 'This version of LLDB'],
])('explains missing variables for Blood %s', (version, expected) => {
  const message = {
    event: 'output',
    body: { output: 'warning: ... has no plugin for the language "x"' },
  };
  correctMessage(message, version);

  expect(message.body.output).toContain(expected);
});

const start = (id: string, configuration: DebugConfiguration) =>
  editor.factory?.createDebugAdapterDescriptor({ id, configuration });

const failureOf = (id: string, configuration: DebugConfiguration) =>
  Promise.resolve(start(id, configuration)).then(
    () => undefined,
    (error: unknown) => error,
  );

/**
 * Builds `app.main`, never finishes `app.slow` and refuses every other entry.
 * The arguments are those of `blood build ENTRY --dev --symbols -o OUT --db DB`.
 */
const FAKE_BLOOD = `#!/bin/sh
mkdir -p "$(dirname "$6")" "$8"
case "$2" in
  app.main) : > "$6"; echo "ok: built app.main -> $6" ;;
  main)
    # blood takes the short name for the only function that fits.
    case "$PWD" in
      */other|*/short) : > "$6"; echo "ok: built app.main -> $6" ;;
      *) echo 'error: expected exactly one build entry: main' >&2; exit 1 ;;
    esac ;;
  app.slow) exec sleep 60 ;;
  app.cart_tests.blood_tools_start)
    # blood names one missing error after each build.
    for error in app.TooFew app.TooMany; do
      grep -q "$error" cart_tests_debugged.blood || {
        printf '[check] rejected unhandled_failure: \`%s\` is not handled here' "$error" >&2
        exit 1
      }
    done
    cp cart_tests_debugged.blood "$6"; echo "ok: built $2 -> $6" ;;
  *) printf '[load] rejected unbound_name: x (main.blood)\\n --> main.blood\\n' >&2
    exit 1 ;;
esac
`;

describe.skipIf(process.platform === 'win32')('programs', () => {
  const searchPath = process.env['PATH'];
  let folder = '';
  let feature: ReturnType<typeof registerDebugging>;

  const launch = async (name = 'app'): Promise<DebugConfiguration> => {
    const configuration = await editor.resolve?.(undefined, {
      type: 'blood',
      name: 'x',
      request: 'launch',
      root: join(folder, name),
    });
    if (!configuration) throw new Error(editor.errors.at(-1));
    return configuration;
  };
  /** The removal of a program is queued, and so is the next build. */
  const settle = async (): Promise<void> => {
    await failureOf('settle', { ...(await launch()), entry: 'app.other' });
  };

  beforeAll(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), 'blood-debug-')));
    for (const [name, entry] of [
      ['app', 'app.main'],
      ['other', 'app.main'],
      ['short', 'main'],
      ['hostile', '../../../precious/x'],
      ['parent', '..'],
      ['option', '--release'],
    ] as const) {
      await mkdir(join(folder, name));
      await writeFile(
        join(folder, name, 'package.blood'),
        `Package { name: "app", entry: "${entry}" }`,
      );
    }
    await writeFile(join(folder, 'blood'), FAKE_BLOOD, { mode: 0o755 });
    await writeFile(join(folder, 'lldb-dap'), '', { mode: 0o755 });
    process.env['PATH'] = [folder, searchPath].join(delimiter);
    const session = {
      output: {
        debug: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      binary: { path: join(folder, 'blood') },
      // The project is busy, for example with a long test run.
      run: () => new Promise(() => undefined),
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

  test('no symbols are looked up in the network unless the user wants it', async () => {
    const wanted = 'settings set symbols.enable-external-lookup true';
    const configuration = await editor.resolve?.(undefined, {
      type: 'blood',
      name: 'x',
      request: 'launch',
      root: join(folder, 'app'),
      initCommands: [wanted],
    });

    expect(lldbInitCommands('linux')).toEqual([
      'settings set symbols.enable-external-lookup false',
    ]);
    expect(lldbInitCommands('darwin')).toEqual([]);
    expect(configuration?.['initCommands']).toEqual([
      ...lldbInitCommands(process.platform).map((command) => `?${command}`),
      wanted,
    ]);
  });

  test('a test is built in a copy, and the debugger shows the real file', async () => {
    const root = join(folder, 'app');
    const text = 'namespace app.cart_tests\n\ntest "adds ${x}" { f()? }\n';
    await writeFile(join(root, 'cart_tests.blood'), text);
    const configuration = await editor.resolve?.(undefined, {
      type: 'blood',
      name: 'x',
      request: 'launch',
      test: encodeTest({
        root,
        file: 'cart_tests.blood',
        name: 'app.cart_tests.adds ${x}',
        seed: '0',
      }),
    });
    if (!configuration) throw new Error(editor.errors.at(-1));
    await start('test', configuration);

    const built = await readFile(String(configuration['program']), 'utf8');
    expect(built).toContain('fails { app.TooFew, app.TooMany }');
    expect(await readFile(join(root, 'cart_tests.blood'), 'utf8')).toBe(text);
    expect(JSON.stringify(configuration)).not.toContain('${');
    expect(configuration).toMatchObject({ cwd: root });
    expect(configuration['sourceMap']).toEqual([
      [
        expect.stringMatching(/\/project\/cart_tests_debugged\.blood$/),
        join(root, 'cart_tests.blood'),
      ],
      [expect.stringMatching(/\/project$/), root],
    ]);

    const message = {
      command: 'stackTrace',
      body: {
        // blood shortens the names of functions in a long namespace.
        stackFrames: [3, 8].map((line) => ({
          name: 'app.cart_tests.blood_too',
          line,
          source: { path: join(root, 'cart_tests.blood') },
        })),
      },
    };
    editor.tracker
      ?.createDebugAdapterTracker({ id: 'test', configuration })
      ?.onDidSendMessage?.(message);
    expect(message.body.stackFrames as unknown[]).toEqual([
      {
        name: 'app.cart_tests.adds ${x}',
        line: 3,
        source: { path: join(root, 'cart_tests.blood') },
      },
      {
        name: 'app.cart_tests.blood_too',
        line: 8,
        presentationHint: 'subtle',
      },
    ]);
    await rm(join(root, 'cart_tests.blood'));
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
    const failure = await failureOf('broken', {
      ...configuration,
      entry: 'app.broken',
    });

    expect(String(failure)).toBe(
      'Error: Blood cannot build app.broken: [load] rejected unbound_name: x (main.blood)',
    );
  });

  test('a main without a namespace needs one if there are others', async () => {
    const failure = await failureOf('bare', {
      ...(await launch()),
      entry: 'main',
    });

    expect(String(failure)).toContain('Write a `namespace` line');
  });

  test('debugs the main that a short entry in the manifest means', async () => {
    const configuration = await launch('short');
    await start('short', configuration);
    expect(existsSync(String(configuration['program']))).toBeTrue();

    // The same entry, written into launch.json.
    const { type, name, request, root, entry } = configuration;
    const named = { type, name, request, root, entry };
    const again = await editor.resolve?.(undefined, named);
    expect(again?.['isManifestEntry']).toBeTrue();
  });

  test('never debugs another program for a main that is not loaded', async () => {
    const configuration = {
      ...(await launch('other')),
      entry: 'main',
      isManifestEntry: false,
    };
    const failure = await failureOf('unloaded', configuration);

    expect(String(failure)).toContain('blood would start app.main instead');
  });

  test('says that the folder of "root" does not exist', async () => {
    const failure = await launch('missing').catch(String);

    expect(failure).toContain(`names ${join(folder, 'missing')}, which is not`);
  });

  test('Cancel stops a build, and another project does not wait for it', async () => {
    const slow = failureOf('slow', {
      ...(await launch()),
      entry: 'app.slow',
    });
    const { cancel } = editor;
    const other = await launch('other');
    await start('other', other);
    expect(existsSync(String(other['program']))).toBeTrue();

    cancel?.();
    expect(await slow).toBeInstanceOf(CancellationError);
  });

  test.each(['hostile', 'parent', 'option'])(
    'the entry of a manifest must be a name: %s',
    async (name) => {
      const failure = await launch(name).catch(String);
      expect(String(failure)).toContain('is not the full name of a function');
    },
  );

  test('nothing is left when the extension stops', async () => {
    const configuration = await launch();
    await start('last', configuration);
    const project = dirname(dirname(String(configuration['program'])));
    expect(existsSync(project)).toBeTrue();
    await feature.dispose();

    expect(existsSync(project)).toBeFalse();
  });
});
