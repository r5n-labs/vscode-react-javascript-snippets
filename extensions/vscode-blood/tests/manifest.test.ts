import { afterAll, describe, expect, mock, test } from 'bun:test';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { findBinary } from '../src/binary';
import { runProcess } from '../src/process';
import { findProjectRoot } from '../src/roots';

/** What the providers need from VS Code. */
class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}
class SnippetString {
  constructor(readonly value: string) {}
}
class MarkdownString {
  constructor(readonly value: string) {}
}
class CompletionItem {
  constructor(readonly label: string | { readonly label: string }) {}
}
class Hover {
  constructor(readonly contents: MarkdownString) {}
}
class Disposable {
  static from(): Disposable {
    return new Disposable();
  }
  dispose(): void {}
}
class CodeAction {
  command?: { readonly arguments: readonly unknown[] };
  constructor(readonly title: string) {}
}
type Uri = { readonly fsPath: string };

type Provider = Readonly<
  Record<string, (...input: readonly unknown[]) => unknown>
>;
const providers: {
  completion?: Provider;
  hover?: Provider;
  actions?: Provider;
} = {};
/** What the fixes did in the fake editor. */
const editor = {
  commands: new Map<string, (...input: unknown[]) => Promise<void>>(),
  documents: [] as unknown[],
  errors: [] as string[],
  dialogs: [] as string[],
};
const kinds = new Proxy({}, { get: (_target, name) => String(name) });

void mock.module('vscode', () => ({
  CodeAction,
  CodeActionKind: kinds,
  commands: {
    registerCommand: (
      name: string,
      command: (...input: unknown[]) => Promise<void>,
    ) => {
      editor.commands.set(name, command);
    },
  },
  CompletionItem,
  CompletionItemKind: kinds,
  Diagnostic: Disposable,
  DiagnosticRelatedInformation: Disposable,
  DiagnosticTag: kinds,
  Disposable,
  Hover,
  languages: {
    registerCodeActionsProvider: (_: unknown, provider: Provider) => {
      providers.actions = provider;
    },
    registerCompletionItemProvider: (_: unknown, provider: Provider) => {
      providers.completion = provider;
    },
    registerHoverProvider: (_: unknown, provider: Provider) => {
      providers.hover = provider;
    },
  },
  Location: Disposable,
  MarkdownString,
  Position,
  ProgressLocation: kinds,
  Range,
  SnippetString,
  TextEdit: {
    insert: (position: Position, text: string) => ({ position, text }),
  },
  Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
  window: {
    showErrorMessage: (message: string) => {
      editor.errors.push(message);
      return Promise.resolve();
    },
    showWarningMessage: (
      _message: string,
      { detail }: { readonly detail: string },
      choice: string,
    ) => {
      editor.dialogs.push(detail);
      return Promise.resolve(choice);
    },
    withProgress: (_: unknown, task: (...input: unknown[]) => unknown) =>
      task({}, { onCancellationRequested: () => new Disposable() }),
  },
  workspace: {
    get textDocuments() {
      return editor.documents;
    },
  },
}));

const {
  describePackage,
  parseOfficialPackages,
  placeAt,
  readDependencies,
  RECORDS,
  registerManifestLanguage,
  WORDS,
} = await import('../src/manifestCompletion');
const {
  findPackageProblem,
  insertGrants,
  isTestFile,
  packageOfName,
  readApproval,
  readPackageProblem,
  registerManifestFixes,
} = await import('../src/manifestFixes');

const temporary: string[] = [];
afterAll(() =>
  Promise.all(
    temporary.map((path) => rm(path, { force: true, recursive: true })),
  ),
);

const createProject = async (
  files: Readonly<Record<string, string>>,
): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-manifest-')));
  temporary.push(root);
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }),
  );
  return root;
};

const OFFICIAL = new Map([
  ['csv', 'CSV and TSV reading and writing'],
  ['math', 'vectors'],
  ['math.tex', 'LaTeX'],
]);

/** `|` marks the cursor. */
const open = (path: string, marked: string) => {
  const offset = marked.indexOf('|');
  const text = marked.replace('|', '');
  const positionAt = (at: number): Position => {
    const lines = text.slice(0, at).split('\n');
    return new Position(lines.length - 1, lines.at(-1)?.length ?? 0);
  };
  const offsetAt = ({ line, character }: Position): number =>
    text
      .split('\n')
      .slice(0, line)
      .reduce((sum, { length }) => sum + length + 1, character);
  return {
    position: positionAt(offset),
    document: {
      uri: { fsPath: path },
      getText: () => text,
      offsetAt,
      positionAt,
    },
  };
};

type Item = {
  readonly label: string | { readonly label: string };
  readonly insertText: string | SnippetString;
  readonly range: Range;
  readonly additionalTextEdits?: readonly {
    readonly position: Position;
    readonly text: string;
  }[];
};
const labelOf = ({ label }: Item): string =>
  typeof label === 'string' ? label : label.label;

const complete = async (
  marked: string,
  root = '/none',
  path = 'package.blood',
): Promise<{
  readonly labels: string[];
  readonly accept: (label: string) => string;
}> => {
  registerManifestLanguage(
    {
      binary: { path: '/none/blood', version: '0.0.20' },
      rootFor: () => Promise.resolve(root),
    },
    () => Promise.resolve(OFFICIAL),
    () => false,
  );
  const { document, position } = open(join(root, path), marked);
  const items = (await providers.completion?.['provideCompletionItems']?.(
    document,
    position,
  )) as Item[];
  return {
    labels: items.map(labelOf),
    accept: (label) => {
      const item = items.find((candidate) => labelOf(candidate) === label);
      if (!item) throw new Error(`${label} is not offered`);
      const { insertText, range, additionalTextEdits = [] } = item;
      const inserted =
        typeof insertText === 'string'
          ? insertText
          : insertText.value.replaceAll(/\$\d/g, '');
      const text = document.getText();
      const end = document.offsetAt(range.end);
      const [extra] = additionalTextEdits;
      const at = extra ? document.offsetAt(extra.position) : text.length;
      return (
        text.slice(0, document.offsetAt(range.start)) +
        inserted +
        text.slice(end, at) +
        (extra?.text ?? '') +
        text.slice(at)
      );
    },
  };
};

describe('completion in a manifest', () => {
  test('offers the fields that the constructor does not have yet', async () => {
    const { labels, accept } = await complete(
      'Package {\n    name: "app"\n    de|\n    deps: [\n        Dep { name: "csv", caps: [] }\n    ]\n}\n',
    );
    expect(labels).toContain('test_deps');
    // `caps` belongs to the `Dep`.
    expect(labels).toContain('caps');
    expect(labels).not.toContain('name');
    expect(labels).not.toContain('deps');
    expect(labels).not.toContain('source');
    expect(accept('caps')).toContain('"app"\n    caps: []\n    deps');
  });

  test('changes only the name of a field that has a value', async () => {
    const { accept } = await complete('Package { nam|: "app" }');
    expect(accept('name')).toBe('Package { name: "app" }');
  });

  test('offers words with their dot, without those in the list', async () => {
    const { labels, accept } = await complete(
      'Package { name: "app", caps: [.Fs, .|] }',
    );
    expect(labels).toContain('.Net');
    expect(labels).not.toContain('.Fs');
    expect(accept('.Net')).toBe('Package { name: "app", caps: [.Fs, .Net] }');
  });

  test('knows the fields of a Git source and its one selector', async () => {
    const { labels } = await complete(
      'Package { deps: [Dep { name: "x", source: .Git { url: "https://a.b/c", tag: "1", | } }] }',
    );
    expect(labels).toEqual(['path', 'version', 'hash']);
  });

  test('offers callbacks only where Blood accepts them', async () => {
    const start = 'Package { deps: [Dep { name: "x", source: .Blood, ';
    const without = await complete(`${start}| }] }`);
    expect(without.labels).toEqual(['caps', 'allow_ffi']);
    const allowed = await complete(`${start}allow_ffi: true, | }] }`);
    expect(allowed.labels).toEqual(['caps', 'allow_callbacks']);
    const refused = await complete(`${start}allow_ffi: false, | }] }`);
    expect(refused.labels).toEqual(['caps']);
    const member = await complete(
      'Package { deps: [Dep { name: "x", allow_ffi: true, | }] }',
    );
    expect(member.labels).toEqual(['source', 'caps']);
    const grant = await complete(
      'Package { grants: [Grant { via: ["a", "b"], allow_ffi: true, | }] }',
    );
    expect(grant.labels).toEqual(['caps', 'allow_callbacks']);
  });

  test.each([
    'Package { name: "a|" }',
    'Package {\n    // de|\n}',
    'Package { name: "app" |}',
    'Package { deps: [Dep { name: "x" } |] }',
    'Package { caps: .| }',
    'Other { | }',
    '|',
  ])('stays quiet in %s', async (text) => {
    expect((await complete(text)).labels).toEqual([]);
  });

  test('completes packages, and says where one of Blood comes from', async () => {
    const root = await createProject({
      'workspace.blood': 'Workspace { members: ["app", "libs/*"] }',
      'app/package.blood': 'Package { name: "app" }',
      'libs/core/package.blood': 'Package { name: "core" }',
      'other/package.blood': 'Package { name: "other" }',
    });
    const at = 'app/package.blood';
    const bare = await complete(
      'Package { deps: [Dep { name: "math" }, Dep { name: "c|" }] }',
      root,
      at,
    );
    expect(bare.labels).toEqual(['core', 'csv', 'math.tex']);
    expect(bare.accept('core')).toEndWith('Dep { name: "core" }] }');
    expect(bare.accept('csv')).toEndWith(
      'Dep { name: "csv", source: .Blood }] }',
    );

    const blood = await complete(
      'Package { deps: [Dep { name: "|", source: .Blood }] }',
      root,
      at,
    );
    expect(blood.labels).toEqual(['csv', 'math', 'math.tex']);
    expect(blood.accept('csv')).toEndWith(
      'Dep { name: "csv", source: .Blood }] }',
    );

    const path = await complete(
      'Package { deps: [Dep { name: "core", source: .Path { path: "|" } }] }',
      root,
      at,
    );
    expect(path.labels).toEqual(['../libs/core']);

    const members = await complete(
      'Workspace { members: ["libs/*", "|"] }',
      root,
      'workspace.blood',
    );
    expect(members.labels.toSorted()).toEqual(['app', 'other']);
  });
});

const hover = async (marked: string): Promise<string | undefined> => {
  await complete('|');
  const { document, position } = open('/none/package.blood', marked);
  const token = { onCancellationRequested: () => new Disposable() };
  const answer = (await providers.hover?.['provideHover']?.(
    document,
    position,
    token,
  )) as Hover | undefined;
  return answer?.contents.value;
};

test('hover explains fields, words and packages', async () => {
  expect(await hover('Package { test_d|eps: [] }')).toStartWith(
    '`test_deps: [Dep]`',
  );
  expect(await hover('Package { caps: [.F|s] }')).toContain('std.sys.Fs');
  // Blood is not there, but the list of packages describes the name.
  expect(await hover('Package { deps: [Dep { name: "c|sv" }] }')).toBe(
    'CSV and TSV reading and writing',
  );
  expect(await hover('Package { name: "ca|ps" }')).toBeUndefined();
});

test('a place ends with the text in the quotes, if there are two', () => {
  const text = 'Package { deps: [Dep { name: "cs, source: .Blood }] }';
  const offset = text.indexOf('cs') + 2;
  expect(placeAt(text, offset)?.end).toBe(offset);
  const closed = text.replace('cs,', 'csv",');
  expect(placeAt(closed, offset)?.end).toBe(offset + 1);
});

test('reads the dependencies but not those in comments', () => {
  const text = `Package {
    deps: [
        // Dep { name: "old" }
        Dep { name: "csv", source: .Blood }
        Dep { source: .Git { url: "https://a.b/c", path: "x" }, name: "greet" }
    ]
    test_deps: [Dep { name: "core" }]
}`;
  expect(
    readDependencies(text).map(({ name, source, isForTests }) => [
      name,
      source,
      isForTests,
    ]),
  ).toEqual([
    ['csv', 'Blood', false],
    ['greet', 'Git', false],
    ['core', undefined, true],
  ]);
});

test('reads the packages from the guide of Blood 0.0.20', () => {
  const guide = `# Packages and First-Party Libraries

- **Sources:** \`.Blood\` is one of Blood's own packages.

# Blood packages

- \`csv\`: CSV and TSV reading and writing
- \`proto\`, \`proto.gen\`: Protobuf encoding, decoding and code generation
`;
  expect([...parseOfficialPackages(guide)]).toEqual([
    ['csv', 'CSV and TSV reading and writing'],
    ['proto', 'Protobuf encoding, decoding and code generation'],
    ['proto.gen', 'Protobuf encoding, decoding and code generation'],
  ]);
});

test('describes a locked package', () => {
  const answer = {
    ok: true,
    name: 'walk',
    version: '0.1.0',
    source: { kind: 'git', url: 'https://a.b/c.git', tag: 'v1', path: 'walk' },
    caps: ['Env'],
    allow_ffi: true,
    chains: [{ nodes: ['app', 'walk'] }, { nodes: ['app', 'watch', 'walk'] }],
  };
  expect(describePackage(answer, 'walks directories')).toBe(
    [
      '**walk** 0.1.0',
      'walks directories',
      'From <https://a.b/c.git>, folder `walk`, at `v1`',
      'May use: `.Env`, `allow_ffi`',
      'Also needed through `app > watch > walk`',
    ].join('\n\n'),
  );
  expect(describePackage({ ok: false }, undefined)).toBeUndefined();
});

describe('a project that Blood refuses to read', () => {
  // The messages are those of Blood 0.0.20.
  test.each([
    ['external dependency needs blood pkg lock', 'lock', undefined],
    [
      '`csv` exceeds its package.blood edge: the dep has no locked entry',
      'lock',
      'csv',
    ],
    ['`greet` exceeds its package.blood edge: the ref pin', 'lock', 'greet'],
    [
      '`csv` exceeds its package.blood edge: the ref pin (expected refs/tags/v0.0.20 for toolchain 0.0.20; run blood pkg update)',
      'update',
      'csv',
    ],
    [
      'greet (blake3:8fa5): missing or invalid package provenance receipt for greet; run blood pkg fetch',
      'fetch',
      'greet',
    ],
    [
      '`walk` exceeds its package.blood edge: transitive dep \'walk\' requires caps: [] and allow_ffi: false unless a root Grant approves this tree (blake3:93da); add to grants: Grant { via: ["<direct-dep>", "walk"], caps: [.Env] }',
      'lock',
      'walk',
    ],
  ] as const)('%s', (message, command, dependency) => {
    const problem = readPackageProblem(`package.lock: ${message}`);
    expect(problem).toMatchObject({ command, dependency });
    // The language server and `blood lint` have other words around it.
    expect(
      readPackageProblem(
        `The project could not be read: package.lock: ${message}`,
      ),
    ).toEqual(problem);
  });

  test('offers no command that would fail', () => {
    for (const message of [
      'package.lock: `walk` exceeds its package.blood edge: capability Fs',
      "/p/package.blood: 1:9: Package has no field 'nam'",
    ]) {
      expect(readPackageProblem(message)).toBeUndefined();
    }
  });

  test('marks the dependency in the manifest of a member', async () => {
    const root = await createProject({
      'workspace.blood': 'Workspace { members: ["app"] }',
      'app/package.blood':
        'Package {\n    name: "app"\n    deps: [Dep { name: "csv", source: .Blood }]\n}\n',
    });
    expect(
      await findPackageProblem(
        'package.lock: external dependency needs blood pkg lock',
        root,
      ),
    ).toEqual({
      code: 'manifest',
      message:
        'A dependency is not in package.lock yet, so Blood cannot read this project. Run `blood pkg lock`.',
      file: join(root, 'app/package.blood'),
      line: 2,
      column: 23,
    });
  });
});

const find = (marked: string): string | undefined =>
  packageOfName(marked.replace('|', ''), marked.indexOf('|'), OFFICIAL);

test('finds the package that a name would come from', () => {
  expect(find('let x = |csv.parse("a")')).toBe('csv');
  expect(find('let x = math.|tex.parse("a")')).toBe('math.tex');
  expect(find('let x = |math.dot(a, b)')).toBe('math');
  // Probably a variable.
  expect(find('let x = |csv + 1')).toBeUndefined();
  expect(find('let x = |csvs.parse("a")')).toBeUndefined();
});

const WALK_IN_WATCH =
  'Grant { via: ["watch", "walk"], caps: [.Fs], allow_ffi: true }';
const walkDep = {
  name: 'walk',
  manifest: 'a/package.blood',
  direct: true,
  caps: ['Env'],
  allow_ffi: false,
  snippet: 'Dep { name: "walk", source: .Blood, caps: [.Env] }',
  cli_flags: '--caps Env',
};
const watchDep = {
  name: 'watch',
  manifest: 'b/package.blood',
  direct: true,
  caps: ['Clock', 'Fs'],
  allow_ffi: true,
  snippet:
    'Dep { name: "watch", source: .Blood, caps: [.Clock, .Fs], allow_ffi: true }',
  cli_flags: '--caps Clock,Fs --allow-ffi',
};
const walkGrant = {
  name: 'walk',
  direct: false,
  caps: ['Fs'],
  allow_ffi: true,
  snippet: WALK_IN_WATCH,
};
const asking = (...required: readonly unknown[]) => ({
  ok: false,
  code: 'authority_required',
  error: 'authority approval required (no files modified)',
  required,
});

test('passes only the flags of the added package on', () => {
  const answer = asking(walkGrant, walkDep, watchDep);
  const added = { name: 'watch', manifest: 'b/package.blood' };
  const { name, manifest, snippet } = walkDep;
  expect(readApproval(answer, added)).toEqual({
    requests: [
      'walk: .Fs, C code',
      'walk in a/package.blood: .Env',
      'watch: .Clock, .Fs, C code',
    ],
    flags: ['--caps', 'Clock,Fs', '--allow-ffi'],
    dependencies: [{ name, manifest, snippet }],
    grants: [WALK_IN_WATCH],
  });
  // The same package in another member has a `Dep` of its own.
  const other = readApproval(answer, { ...added, manifest: 'a/package.blood' });
  expect(other?.flags).toEqual([]);
  expect(other?.dependencies.map((entry) => entry.name)).toEqual([
    'walk',
    'watch',
  ]);
});

test('refuses an approval that it cannot read', () => {
  const added = { name: 'watch', manifest: 'b/package.blood' };
  expect(
    readApproval(asking({ ...watchDep, cli_flags: null }), added),
  ).toBeUndefined();
  expect(readApproval({ code: 'error', required: [] })).toBeUndefined();
});

describe('grants', () => {
  const other = 'Grant { via: ["x", "y"], caps: [.Net] }';

  test('leave a comment at the value that it belongs to', () => {
    expect(
      insertGrants(
        `Package {\n    grants: [\n        ${other} // checked\n    ]\n}\n`,
        [WALK_IN_WATCH],
      ),
    ).toBe(
      `Package {\n    grants: [\n        ${other} // checked\n        ${WALK_IN_WATCH}\n    ]\n}\n`,
    );
    expect(
      insertGrants('Workspace {\r\n    members: ["a"] // no libs\r\n}\r\n', [
        WALK_IN_WATCH,
      ]),
    ).toBe(
      `Workspace {\r\n    members: ["a"] // no libs\r\n    grants: [\r\n        ${WALK_IN_WATCH}\r\n    ]\r\n}\r\n`,
    );
  });

  test('replace the one for the same package', () => {
    const old = 'Grant { via: ["watch", "walk"], caps: [.Clock] }';
    expect(
      insertGrants(`Package { grants: [${other}, ${old}] }`, [WALK_IN_WATCH]),
    ).toBe(`Package { grants: [${other}, ${WALK_IN_WATCH}] }`);
  });
});

test.each([
  ['main_tests.blood', true],
  ['main_test.blood', true],
  ['sub/main_spec.blood', true],
  ['tests.blood', true],
  ['tests/a.blood', true],
  ['sub/tests/a.blood', true],
  ['main.blood', false],
  ['contests/a.blood', false],
  ['latest.blood', false],
])('knows whether %s is for tests', (path, isTest) => {
  expect(isTestFile(path)).toBe(isTest);
});

const nothing = (): void => {};

const register = (path: string) => {
  editor.documents = [];
  editor.errors = [];
  editor.dialogs = [];
  let changes = 0;
  const fixes = registerManifestFixes(
    {
      binary: { path, version: '0.0.20' },
      output: { info: nothing, error: nothing, show: nothing } as never,
      rootFor: ({ fsPath }) => findProjectRoot(dirname(fsPath)),
    },
    () => Promise.resolve(OFFICIAL),
    () => {
      changes += 1;
    },
  );
  const call = (name: string, ...input: unknown[]): Promise<void> =>
    editor.commands.get(`bloodTools.package.${name}`)?.(...input) ??
    Promise.reject(new Error(`${name} is not registered`));
  return {
    fixes,
    changes: () => changes,
    add: (folder: string, name: string) => call('add', folder, name, false),
    repair: (root: string, command: string) => call('repair', root, command),
  };
};

const offersFor = async (file: string): Promise<string[]> => {
  register('/none/blood');
  const { document, position } = open(file, 'let x = |csv.parse("a")');
  const range = new Range(position, position);
  const diagnostic = { source: 'blood', code: 'unbound_name', range };
  const actions = (await providers.actions?.['provideCodeActions']?.(
    document,
    range,
    { diagnostics: [diagnostic] },
  )) as CodeAction[];
  return actions.map(({ title }) => title);
};

describe('the offer to add a package', () => {
  const NORMAL = "Add Blood's package `csv`";

  test('also adds it for tests in a test file of the package', async () => {
    const root = await createProject({
      'tests/package.blood': 'Package { name: "app" }',
      'tests/x.blood': '// namespace csv\nnamespace app.csv\n',
    });
    // The folder of the package itself does not count.
    expect(await offersFor(join(root, 'tests/main.blood'))).toEqual([NORMAL]);
    expect(await offersFor(join(root, 'tests/a/main_test.blood'))).toEqual([
      `${NORMAL} for tests`,
      NORMAL,
    ]);
  });

  test.each(['csv', 'csv.read'])(
    'does not appear if the project has the namespace %s',
    async (namespace) => {
      const root = await createProject({
        'package.blood': 'Package { name: "app" }',
        'lib/read.blood': `namespace ${namespace}\n`,
      });
      expect(await offersFor(join(root, 'main.blood'))).toEqual([]);
    },
  );
});

/** A program in the place of Blood that logs its arguments. */
const createBlood = async (script: string): Promise<string> => {
  const folder = await createProject({
    blood: `#!/bin/sh\necho "$*" >> "$(dirname "$0")/log"\n${script}\n`,
  });
  await chmod(join(folder, 'blood'), 0o755);
  return join(folder, 'blood');
};
const readLog = async (blood: string): Promise<string[]> => {
  const log = await readFile(join(dirname(blood), 'log'), 'utf8').catch(
    () => '',
  );
  return log.split('\n').slice(0, -1);
};
const waitForLog = async (blood: string, lines = 1): Promise<void> => {
  while ((await readLog(blood)).length < lines) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(20);
  }
};
const WAITING = `while [ ! -e "$(dirname "$0")/go" ]; do sleep 0.05; done; echo '{"ok":true}'`;

/** Refuses to lock until the first manifest allows more. */
const refusing = (then: string): string => `case "$*" in
  *--dry-run*) cat required.json ;;
  *) if grep -q caps a/package.blood; then echo '${then}'
     else echo '{"ok":false,"error":"\`walk\` exceeds its package.blood edge: capability Env"}'; fi ;;
esac`;

describe.skipIf(process.platform === 'win32')('a blood pkg command', () => {
  const files = {
    'workspace.blood': 'Workspace { members: ["a", "b"] }\n',
    'a/package.blood':
      'Package {\n    name: "a"\n    deps: [Dep { name: "walk", source: .Blood }] // ours\n}\n',
    'b/package.blood':
      'Package { name: "b", deps: [Dep { name: "watch", source: .Blood }] }\n',
    'required.json': JSON.stringify(asking(walkGrant, walkDep, watchDep)),
  };
  test('writes what all packages ask for once the user allows it', async () => {
    const root = await createProject(files);
    const blood = await createBlood(refusing('{"ok":true}'));
    const { repair, changes } = register(blood);
    await repair(root, 'lock');
    expect(await readLog(blood)).toEqual([
      'pkg lock --json',
      'pkg update --dry-run --json',
      'pkg lock --json',
    ]);
    expect(editor.dialogs).toHaveLength(1);
    expect(editor.dialogs[0]).toContain('watch in b/package.blood: .Clock');
    expect(editor.errors).toEqual([]);
    expect(changes()).toBe(1);
    const read = (path: string) => readFile(join(root, path), 'utf8');
    expect(await read('a/package.blood')).toContain(
      `deps: [${walkDep.snippet}] // ours`,
    );
    expect(await read('b/package.blood')).toContain(watchDep.snippet);
    expect(await read('workspace.blood')).toContain(WALK_IN_WATCH);
  });

  test('leaves the manifests as they were if it fails in the end', async () => {
    const root = await createProject(files);
    const blood = await createBlood(refusing('{"ok":false,"error":"no net"}'));
    const { repair, changes } = register(blood);
    await repair(root, 'lock');
    expect(editor.errors).toEqual(['Blood cannot lock the packages: no net']);
    expect(changes()).toBe(0);
    for (const path of [
      'workspace.blood',
      'a/package.blood',
      'b/package.blood',
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect(await readFile(join(root, path), 'utf8')).toBe(files[path]);
    }
  });

  test('runs once for two clicks and alone in its project', async () => {
    const root = await createProject({ 'package.blood': 'Package {}' });
    const other = await createProject({ 'package.blood': 'Package {}' });
    const blood = await createBlood(WAITING);
    const { add, repair, changes } = register(blood);
    const first = add(root, 'csv');
    await waitForLog(blood);
    await add(root, 'csv');
    expect(editor.errors).toEqual([]);
    await repair(root, 'lock');
    expect(editor.errors).toEqual([
      'Blood cannot lock the packages: another blood pkg command still runs for this project',
    ]);
    const elsewhere = add(other, 'csv');
    await waitForLog(blood, 2);
    await writeFile(join(dirname(blood), 'go'), '');
    await Promise.all([first, elsewhere]);
    expect(await readLog(blood)).toHaveLength(2);
    // The features start again only when every command is over.
    expect(changes()).toBe(1);
    await add(root, 'csv');
    expect(await readLog(blood)).toHaveLength(3);
  });

  test('ends together with the extension', async () => {
    const root = await createProject({ 'package.blood': 'Package {}' });
    const blood = await createBlood(WAITING);
    const { fixes, add, changes } = register(blood);
    const running = add(root, 'csv');
    await waitForLog(blood);
    fixes.dispose();
    // Resolves only when the process has ended.
    await running;
    await add(root, 'csv');
    expect(await readLog(blood)).toHaveLength(1);
    expect([changes(), editor.errors]).toEqual([0, []]);
  });

  test('saves the manifests of its own project only', async () => {
    const root = await createProject(files);
    const other = await createProject({ 'package.blood': 'Package {}' });
    const { add, changes } = register(await createBlood(`echo '{"ok":true}'`));
    const saved: string[] = [];
    editor.documents = [
      join(root, 'workspace.blood'),
      join(root, 'b/package.blood'),
      join(other, 'package.blood'),
    ].map((fsPath) => ({
      isDirty: true,
      uri: { fsPath },
      save: () => {
        saved.push(fsPath);
        return Promise.resolve(fsPath.startsWith(root));
      },
    }));
    await add(join(root, 'a'), 'csv');
    expect(saved).toEqual([
      join(root, 'workspace.blood'),
      join(root, 'b/package.blood'),
    ]);
    expect(changes()).toBe(1);
  });
});

const lookup = await findBinary('');
const binary = lookup._tag === 'Found' ? lookup.binary : undefined;

/** What Blood says about a manifest. It reads no sources for this. */
const ask = async (manifest: string): Promise<string> => {
  if (binary === undefined) return '';
  const cwd = await createProject({ 'package.blood': manifest });
  const result = await runProcess(
    binary.path,
    ['pkg', 'info', 'app', '--json'],
    { cwd, timeoutMs: 60_000 },
  );
  return result._tag === 'Exited' ? result.stdout : result._tag;
};

describe.skipIf(binary === undefined)('with an installed blood', () => {
  test('Blood knows every field and word, and we know every capability', async () => {
    const texts: Readonly<Record<string, string>> = {
      hash: `"blake3:${'0'.repeat(64)}"`,
      toolchain: `"${binary?.version}"`,
      via: '["a", "b"]',
      c_flags: '["-g"]',
      ld_flags: '["-pthread"]',
      allow_callbacks: '[]',
    };
    const valueOf = (name: string, type: string): string => {
      const element = type.replaceAll(/[[\]]/g, '');
      const inList = (value: string): string =>
        type.startsWith('[') ? `[${value}]` : value;
      if (texts[name] !== undefined) return texts[name];
      if (type === 'bool') return 'true';
      if (element === 'str') return inList('"app"');
      if (element === 'Source') return '.Blood';
      if (element === 'Trust') return '.User';
      const words = Object.keys(WORDS[element] ?? {});
      if (words.length > 0) return inList(words.map((w) => `.${w}`).join(', '));
      return inList(record(element));
    };
    const record = (tag: string, without: readonly string[] = []): string => {
      const fields = Object.entries(RECORDS[tag] ?? {})
        .filter(([name]) => !without.includes(name))
        .map(([name, { type }]) => `${name}: ${valueOf(name, type)}`);
      return `${tag} { ${fields.join(', ')} }`;
    };
    const git = (selector: string): string =>
      `Dep { name: "${selector}", source: .${record(
        'Git',
        ['tag', 'branch', 'rev'].filter((name) => name !== selector),
      )} }`;
    const sources = [
      git('tag'),
      git('branch'),
      git('rev'),
      `Dep { name: "p", source: .${record('Path')} }`,
      'Dep { name: "w", source: .Workspace }',
    ];
    const all = `${record('Package', ['test_deps']).slice(0, -2)}, test_deps: [${sources.join(', ')}] }`;
    // Blood decodes the whole manifest before it looks for the packages.
    const refusal =
      /has no field|is not a |wants |needs a field|twice|expected/;
    expect(await ask(all)).not.toMatch(refusal);
    expect(await ask(all.replace('entry:', 'entri:'))).toMatch(
      "Package has no field 'entri'",
    );
    expect(await ask('Package { name: "app", caps: [.Nope] }')).toContain(
      `(valid: ${Object.keys(WORDS['Cap'] ?? {}).join(', ')})`,
    );
  }, 200_000);

  test('Blood reads the grants that were added', async () => {
    const grant = 'Grant { via: ["a", "b"], caps: [.Fs] }';
    const second = 'Grant { via: ["a", "c"], caps: [.Fs] }';
    const manifests = [
      'Package { name: "app" }',
      'Package {\n    name: "app" // the name\n}\n',
      'Package {\n    name: "app"\n    grants: []\n}\n',
      `Package {\n    name: "app"\n    grants: [\n        ${second} // checked\n    ]\n    caps: []\n}\n`,
      'Package {\r\n    name: "app"\r\n    grants: [Grant { via: ["c", "b"], caps: [.Net] }]\r\n}\r\n',
    ];
    for (const manifest of manifests) {
      const added = insertGrants(manifest, [grant]);
      expect(added).toContain(grant);
      // eslint-disable-next-line no-await-in-loop
      expect(await ask(added ?? '')).toContain('"ok":true');
    }
  }, 260_000);
});
