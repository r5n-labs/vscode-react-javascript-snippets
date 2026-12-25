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

import type { DebugConfiguration, Memento, TestRun, Uri } from 'vscode';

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
  readonly createDebugAdapterTracker: (session: DebugSession) =>
    | {
        readonly onDidSendMessage?: (message: unknown) => void;
        readonly onWillReceiveMessage?: (message: unknown) => void;
      }
    | undefined;
};

/** What the module under test registers in VS Code. */
const editor: {
  resolve?: Provider['resolveDebugConfigurationWithSubstitutedVariables'];
  resolveFirst?: Provider['resolveDebugConfiguration'];
  factory?: Factory;
  tracker?: TrackerFactory;
  end?: (session: DebugSession) => void;
  /** Starts a debug session, for a test that is debugged. */
  start: (
    configuration: DebugConfiguration,
    options: { readonly testRun?: TestRun },
  ) => Promise<boolean>;
  /** Every tracker and every listener for the end of a session. */
  readonly trackers: {
    readonly type: string;
    readonly tracker: TrackerFactory;
  }[];
  readonly ends: ((session: DebugSession) => void)[];
  /** Presses Cancel in the last notification. */
  cancel?: () => void;
  readonly errors: string[];
} = { errors: [], trackers: [], ends: [], start: () => Promise.resolve(false) };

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
      type: string,
      tracker: TrackerFactory,
    ) => {
      editor.tracker ??= tracker;
      editor.trackers.push({ type, tracker });
      return nothing;
    },
    onDidTerminateDebugSession: (listener: (typeof editor.ends)[number]) => {
      editor.end = listener;
      editor.ends.push(listener);
      return nothing;
    },
    startDebugging: (
      _folder: unknown,
      ...values: Parameters<typeof editor.start>
    ) => editor.start(...values),
  },
  DebugAdapterExecutable: class {
    constructor(readonly command: string) {}
  },
  DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
  Disposable: { from: () => nothing },
  extensions: { getExtension: () => undefined },
  languages: { registerEvaluatableExpressionProvider: () => nothing },
  ProgressLocation: { Notification: 15 },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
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
  testSessions,
  variableAt,
} = await import('../src/debugging');
const { debugTest } = await import('../src/debugTest');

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

const silent = {
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Where the body of the test in the third line starts. */
const bodyColumn = (file: string) =>
  (file.split('\n')[2] ?? '').indexOf('{ f()');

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
      output: silent,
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
        draws: [],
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
          column: 93,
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
        // The head is longer than the one in the real file.
        column: 93 - bodyColumn(built) + bodyColumn(text),
        source: { path: join(root, 'cart_tests.blood') },
      },
      {
        name: 'app.cart_tests.blood_too',
        line: 8,
        column: 93,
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

  test('Cancel does not wait for another build of the project', async () => {
    const configuration = await launch();
    const slow = failureOf('slow', { ...configuration, entry: 'app.slow' });
    const { cancel: cancelSlow } = editor;
    const queued = failureOf('queued', configuration);
    editor.cancel?.();
    expect(await queued).toBeInstanceOf(CancellationError);

    cancelSlow?.();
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

const blood = Bun.which('blood');

/** A small package whose tests are all correct for `blood test`. */
const SHOP = {
  'package.blood':
    'Package {\n    name: "shop"\n    version: "0.1.0"\n    entry: "shop.main"\n    ffi: Ffi {}\n}\n',
  'shop.blood':
    'namespace shop\n\npub fn main() -> u8 { 3u8 }\npub fn double(n: u64) -> u64 { n * 2 }\npub struct Cart { items: u64 }\n',
  'help_tests.blood':
    'namespace shop.help_tests\n\npub fn four() -> u64 { 4 }\ntest "own" { assert four() == 4 }\n',
  'cart_tests.blood':
    'namespace shop\n\npub fn shop.Cart.total(c: shop.Cart) -> u64 { c.items * 10 }\n',
  'tests/shop_spec.blood': `namespace shop.spec

test "adds" { assert shop.double(2) == 5 }
test "helped" { assert shop.double(2) == shop.help_tests.four() }
test "method" { let c = shop.Cart { items: 2 }; assert c.total() == 20 }
test "child" { provide { std.test.TrapChild } { std.test.expect_clean({ => let _ = shop.double(2) }) } }
test "real" { provide { std.sys.SystemFs } { assert std.sys.Fs.exists("package.blood")? } }
test "whole" { provide { std.sys.Host } { assert std.sys.Clock.now() > 0 } }
test "race" {
    provide { std.tasks.Tasks.Deterministic, std.tasks.SimClock } {
        let first = race { { std.tasks.sleep(std.time.seconds(5))?; 1u64 }, { std.tasks.sleep(std.time.millis(1))?; 2u64 } }
        assert first == 2
    }
}
`,
} as const;

describe.skipIf(!blood || process.platform === 'win32')('the compiler', () => {
  const searchPath = process.env['PATH'];
  let folder = '';
  let feature: ReturnType<typeof registerDebugging>;

  beforeAll(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), 'blood-debug-')));
    await mkdir(join(folder, 'tests'));
    for (const [name, text] of Object.entries(SHOP)) {
      await writeFile(join(folder, name), text);
    }
    const tools = join(folder, '.tools');
    await mkdir(tools);
    await writeFile(join(tools, 'lldb-dap'), '', { mode: 0o755 });
    process.env['PATH'] = [tools, searchPath].join(delimiter);
    delete editor.resolve;
    delete editor.factory;
    feature = registerDebugging(
      {
        output: silent,
        binary: { path: blood },
      } as unknown as BloodSession,
      { fsPath: join(folder, '.storage') } as Uri,
      { get: () => true } as unknown as Memento,
    );
  });
  afterAll(async () => {
    process.env['PATH'] = searchPath;
    await feature.dispose();
    await rm(folder, { recursive: true, force: true });
  });

  /** Builds as a debug session does, and runs the program without one. */
  const run = async (
    id: string,
    own: Partial<DebugConfiguration>,
  ): Promise<{
    code: number | null;
    output: string;
    configuration: DebugConfiguration;
  }> => {
    const configuration = await editor.resolve?.(undefined, {
      type: 'blood',
      name: 'x',
      request: 'launch',
      ...own,
    });
    if (!configuration) throw new Error(editor.errors.at(-1));
    await start(id, configuration);
    const { exitCode, stderr } = Bun.spawnSync(
      [String(configuration['program'])],
      { cwd: folder },
    );
    return { code: exitCode, output: stderr.toString(), configuration };
  };
  const runTest = (title: string, module = 'spec', file = 'shop_spec') =>
    run(title, {
      test: encodeTest({
        root: folder,
        file: `tests/${file}.blood`,
        name: `shop.${module}.${title}`,
        seed: '0',
        draws: [],
      }),
    });
  const refusal = (...chosen: Parameters<typeof runTest>): Promise<string> =>
    runTest(...chosen).then(
      () => 'built',
      (error: unknown) => String(error),
    );

  test('a program is built from the project, also after a test', async () => {
    const program = () => run('main', { root: folder });

    expect((await runTest('adds')).code).toBe(1);
    expect((await program()).code).toBe(3);
    await writeFile(
      join(folder, 'shop.blood'),
      SHOP['shop.blood'].replace('3u8', '4u8'),
    );
    expect((await program()).code).toBe(4);
    expect((await runTest('adds')).code).toBe(1);
  }, 60_000);

  test('each package of a workspace has tests to debug', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-ws-')));
    await writeFile(
      join(root, 'workspace.blood'),
      'Workspace {\n    members: ["one", "two"]\n}\n',
    );
    for (const name of ['one', 'two']) {
      await mkdir(join(root, name));
      await writeFile(
        join(root, name, 'package.blood'),
        `Package {\n    name: "${name}"\n    version: "0.1.0"\n}\n`,
      );
      await writeFile(
        join(root, name, 'a_tests.blood'),
        `namespace ${name}.a_tests\n\ntest "adds" { assert "${name}" == "x" }\n`,
      );
    }
    for (const name of ['one', 'two', 'one']) {
      const { output } = await run(name, {
        test: encodeTest({
          root,
          file: `${name}/a_tests.blood`,
          name: `${name}.a_tests.adds`,
          seed: '0',
          draws: [],
        }),
      });
      expect(output).toContain(`assert failed in ${name}`);
    }
    await rm(root, { recursive: true });
  }, 60_000);

  test('a test can use code of another test file', async () => {
    const { code, configuration } = await runTest('helped');

    expect(code).toBe(0);
    expect(configuration['sourceMap']).toContainEqual([
      expect.stringMatching(/\/project\/help_tests_debugged\.blood$/),
      join(folder, 'help_tests.blood'),
    ]);
  }, 60_000);

  test('a test can use a method of another test file', async () => {
    expect((await runTest('method')).code).toBe(0);
  }, 60_000);

  test.each([
    ['real', 'a part of the real system'],
    ['whole', 'a part of the real system'],
    ['child', 'it provides TrapChild'],
    ['race', 'fibers and a clock'],
  ])(
    'says why the correct test %s cannot be debugged',
    async (title, reason) => {
      expect(await refusal(title)).toContain(reason);
    },
    60_000,
  );

  test('names the real file of a mistake', async () => {
    const wrong = join(folder, 'tests', 'wrong_tests.blood');
    const text = 'namespace shop.wrong\n\ntest "wrong" { missing }\n';
    const mistake = /missing.*tests\/wrong_tests\.blood:3/;
    await writeFile(wrong, text);

    expect(await refusal('wrong', 'wrong', 'wrong_tests')).toMatch(mistake);
    // Now `blood test` runs no test of the package, but a build would work.
    expect(await refusal('adds')).toMatch(mistake);
    await rm(wrong);
  }, 60_000);
});

describe('the session of a debugged test', () => {
  const debugged = {
    root: '/app',
    file: 'a_tests.blood',
    name: 'app.adds',
    seed: '0',
    draws: [],
  };
  const run = {} as TestRun;

  /** Starts a session, and stands in for the debugger that it runs in. */
  const debugOne = async (signal = new AbortController().signal) => {
    editor.trackers.length = 0;
    editor.ends.length = 0;
    const started = Promise.withResolvers<DebugSession>();
    editor.start = (configuration, { testRun }) => {
      expect(testRun).toBe(run);
      started.resolve({ id: 'x', configuration });
      return Promise.resolve(true);
    };
    const ended = debugTest(debugged, run, signal);
    const session = await started.promise;
    const [tracker] = editor.trackers.flatMap(
      (each) => each.tracker.createDebugAdapterTracker(session) ?? [],
    );
    const ends = [...editor.ends];
    return {
      ended,
      session,
      ask: (command: string) => tracker?.onWillReceiveMessage?.({ command }),
      exit: (exitCode: number) =>
        tracker?.onDidSendMessage?.({ event: 'exited', body: { exitCode } }),
      end: (other = session) => {
        for (const listener of ends) listener(other);
      },
    };
  };

  test('ends with the exit code of the program', async () => {
    const { ended, ask, exit, end } = await debugOne();
    ask('continue');
    exit(1);
    ask('disconnect');
    end();

    expect(await ended).toEqual({ _tag: 'Exited', code: 1 });
    expect(testSessions.size).toBe(0);
  });

  test.each(['disconnect', 'terminate'])(
    'takes no exit code of a program that %s kills',
    async (command) => {
      const { ended, ask, exit, end } = await debugOne();
      ask(command);
      exit(9);
      end();

      expect(await ended).toEqual({ _tag: 'Stopped' });
    },
  );

  test('goes on when an older session of the same test ends', async () => {
    const older = await debugOne();
    const newer = await debugOne();
    expect(older.session.configuration['test']).toBe(
      newer.session.configuration['test'],
    );
    newer.end(older.session);
    newer.exit(0);
    newer.end();
    older.end();

    expect(await newer.ended).toEqual({ _tag: 'Exited', code: 0 });
    expect(await older.ended).toEqual({ _tag: 'Stopped' });
  });

  test('does not wait for the debugger once the run is cancelled', async () => {
    const cancellation = new AbortController();
    const { ended } = await debugOne(cancellation.signal);
    cancellation.abort();

    expect(await ended).toEqual({ _tag: 'Stopped' });
  });

  test('goes on in the session of CodeLLDB', async () => {
    editor.trackers.length = 0;
    editor.ends.length = 0;
    const own = { configuration: {} as DebugConfiguration };
    editor.start = (configuration) => {
      own.configuration = configuration;
      const session = testSessions.get(String(configuration['testSession']));
      if (session) session.codeLldb = Promise.resolve(true);
      return Promise.resolve(false);
    };
    const ended = debugTest(debugged, run, new AbortController().signal);
    const session = { id: 'y', configuration: own.configuration };
    const forCodeLldb = editor.trackers.find(({ type }) => type === 'lldb');
    forCodeLldb?.tracker
      .createDebugAdapterTracker(session)
      ?.onDidSendMessage?.({ event: 'exited', body: { exitCode: 1 } });
    for (const listener of editor.ends) listener(session);

    expect(await ended).toEqual({ _tag: 'Exited', code: 1 });
  });

  test('has not started when no debugger takes it', async () => {
    editor.start = () => Promise.resolve(false);

    expect(
      await debugTest(debugged, run, new AbortController().signal),
    ).toEqual({ _tag: 'NotStarted' });
  });
});
