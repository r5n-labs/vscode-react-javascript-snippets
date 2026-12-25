import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NameContext, NameLookup } from '../src/nameLookup';
import { scanSymbols } from '../src/projectSymbols';
import type { BloodSession } from '../src/session';
import { createSymbolTable, findDeclaration } from '../src/symbols';
import { readSource } from '../src/typedHoles';
import type { UseSearch } from '../src/useSearch';

/** As much of the editor as a search for references needs. */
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
class Location {
  constructor(
    readonly uri: unknown,
    readonly range: Range,
  ) {}
}

type Provider = {
  readonly provideReferences: (
    ...values: readonly unknown[]
  ) => Promise<Location[] | undefined>;
};
type Highlight = { readonly range: Range; readonly kind: number };
type Highlighter = {
  readonly provideDocumentHighlights: (
    ...values: readonly unknown[]
  ) => Promise<Highlight[] | undefined>;
};
type Definer = {
  readonly provideDefinition: (
    ...values: readonly unknown[]
  ) => Promise<Location[] | undefined>;
};
let provider: Provider | undefined;
let highlighter: Highlighter | undefined;
let libraryDefiner: Definer | undefined;
let messages: string[] = [];
/** Clicks the button of the first message. */
let click: () => void = () => undefined;
let shown: (locations: Location[]) => void = () => undefined;

const TOKEN = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

const nothing = { dispose: (): void => undefined };
const subscribe = (): typeof nothing => nothing;

void mock.module('vscode', () => ({
  Position,
  Range,
  Location,
  CancellationTokenSource: Object,
  CompletionItem: Object,
  CompletionItemKind: {},
  CompletionList: Object,
  CompletionTriggerKind: {},
  DocumentSymbol: Object,
  EventEmitter: Object,
  FilePermission: {},
  FileSystemError: {},
  FileType: {},
  Hover: Object,
  LanguageStatusSeverity: {},
  MarkdownString: Object,
  ParameterInformation: Object,
  SignatureHelp: Object,
  SignatureInformation: Object,
  SymbolKind: {},
  WorkspaceEdit: Object,
  Disposable: { from: () => ({ dispose: () => undefined }) },
  DocumentHighlight: class {
    constructor(
      readonly range: Range,
      readonly kind: number,
    ) {}
  },
  DocumentHighlightKind: { Text: 0, Read: 1, Write: 2 },
  ProgressLocation: {},
  Uri: { file: (path: string) => ({ fsPath: path }) },
  workspace: {
    textDocuments: [],
    onDidOpenTextDocument: subscribe,
    createFileSystemWatcher: () => ({
      onDidChange: subscribe,
      onDidCreate: subscribe,
      onDidDelete: subscribe,
    }),
    onDidChangeTextDocument: subscribe,
    registerFileSystemProvider: subscribe,
  },
  commands: {
    registerCommand: subscribe,
    executeCommand: (_: string, ...values: readonly unknown[]) =>
      shown(values.at(-1) as Location[]),
  },
  languages: {
    registerCompletionItemProvider: subscribe,
    registerDocumentSymbolProvider: subscribe,
    registerHoverProvider: subscribe,
    registerImplementationProvider: subscribe,
    registerRenameProvider: subscribe,
    registerSignatureHelpProvider: subscribe,
    registerTypeDefinitionProvider: subscribe,
    registerDefinitionProvider: (_: unknown, value: Definer) => {
      libraryDefiner = value;
      return nothing;
    },
    registerReferenceProvider: (_: unknown, value: Provider) => {
      provider = value;
      return { dispose: () => undefined };
    },
    registerDocumentHighlightProvider: (_: unknown, value: Highlighter) => {
      highlighter = value;
      return { dispose: () => undefined };
    },
  },
  window: {
    showWarningMessage: (message: string, button: string) => {
      messages.push(message);
      return new Promise((resolve) => {
        click = () => resolve(button);
      });
    },
    withProgress: (
      _: unknown,
      task: (progress: unknown, token: unknown) => unknown,
    ) => task(undefined, TOKEN),
  },
}));

const FILE = 'app.blood';
const TEXT = `namespace app

struct Line { n: u64 }

fn Line.total(l: Line) -> u64 { l.n }

fn f(l: Line) -> u64 { l.total() + "x" }
`;

let root = '';
let storage = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'blood-references-'));
  storage = await mkdtemp(join(tmpdir(), 'blood-storage-'));
  await writeFile(join(root, FILE), TEXT);
  messages = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(storage, { recursive: true, force: true });
});

const project = (text: string) => {
  const source = readSource(text);
  const table = createSymbolTable(scanSymbols(source, FILE));
  return { files: [FILE], sourceOf: () => source, tableFor: () => table };
};

test('a list that is shown later fits the text of that time', async () => {
  const { registerReferences } = await import('../src/references');
  const { createUseSearch } = await import('../src/useSearch');
  let current = project(TEXT);
  const contextOf = (): Promise<NameContext> =>
    Promise.resolve({
      source: current.sourceOf(),
      table: current.tableFor(),
      root,
      version: '0.0.20',
    } as NameContext);
  const open = () => {
    const source = current.sourceOf();
    return Promise.resolve({
      symbol: current.tableFor().get('app.Line.total'),
      source,
      declaration: findDeclaration(source, 'app.Line.total'),
      member: undefined,
      uri: { fsPath: join(root, FILE) },
    });
  };
  const lookup = {
    contextOf,
    contextIn: contextOf,
    find: open,
    open,
    operationsOf: () => Promise.resolve([]),
    projectOf: () => Promise.resolve(current),
  } as unknown as NameLookup;
  // The function has an error until somebody repairs it, and then another
  // one as long as the call has the old name.
  const session = {
    run: async (folder: string) => {
      const text = await readFile(join(folder, FILE), 'utf8');
      const [headline, at] = text.includes('"x"')
        ? ['type_mismatch: expected `u64`, found `str`', '"x"']
        : ['dot_call: no method `.total` on `app.Line`', 'l.total()'];
      const lines = (text.split(at)[0] ?? '').split('\n');
      const place = `${FILE}:${lines.length}:${(lines.at(-1) ?? '').length + 1}`;
      const ok = !text.includes(at);
      const diagnostics = ok
        ? []
        : [
            `[check] rejected ${headline} (app.f) at ${place} (expr 3)\n --> ${place}\n  |`,
          ];
      const stdout = JSON.stringify({ stage: 'check', ok, diagnostics });
      return { _tag: 'Exited', code: 0, stdout, stderr: '' };
    },
  } as unknown as BloodSession;
  const search = createUseSearch(session, { fsPath: storage } as never, lookup);
  registerReferences(search, lookup, () => false);

  const first = await provider?.provideReferences(
    { offsetAt: () => 0, uri: {}, getWordRangeAtPosition: () => undefined },
    new Position(0, 0),
    { includeDeclaration: false },
    TOKEN,
  );
  expect(first).toEqual([]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('no answer for 1 place');

  const later = new Promise<Location[]>((resolve) => {
    shown = resolve;
  });
  // The use is two lines further down now, and nothing hides it any more.
  current = project(
    TEXT.replace('"x"', '1').replace('app\n', 'app\n\n// Lines\n'),
  );
  click();
  const starts = (await later).map(({ range }) => range.start);
  expect(starts).toEqual([new Position(8, 25)]);
  expect(messages).toHaveLength(1);

  const copies = async (): Promise<string[]> =>
    (await readdir(storage, { recursive: true })).filter((path) =>
      path.endsWith(FILE),
    );
  expect(await copies()).toHaveLength(1);
  await search.dispose();
  expect(await copies()).toEqual([]);
});

/** An open file, as far as the providers ask about it. */
const documentOf = (text: string, uri: object = {}) => {
  const lines = text.split('\n');
  const offsetAt = ({ line, character }: Position): number =>
    lines.slice(0, line).join('\n').length + (line > 0 ? 1 : 0) + character;
  return {
    uri,
    version: 1,
    offsetAt,
    positionAt: (offset: number) => {
      const before = text.slice(0, offset).split('\n');
      return new Position(before.length - 1, before.at(-1)?.length ?? 0);
    },
    getText: (range?: Range) =>
      range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text,
    getWordRangeAtPosition: ({ line, character }: Position) => {
      const word = /^\w*/.exec(lines[line]?.slice(character) ?? '')?.[0] ?? '';
      return new Range(
        new Position(line, character),
        new Position(line, character + word.length),
      );
    },
  };
};

test('a variable has its own places, not those of others with its name', async () => {
  const { registerReferences } = await import('../src/references');
  const text = `namespace app

struct Line { n: u64 }

fn f(n: u64, l: Line) -> u64 {
    let twice = if n > 2 { let n = 5; n } else { n }
    twice + n + l.n
}

fn g(l: Line) -> u64 {
    let Line { n } = l
    n
}
`;
  const source = readSource(text);
  const context = {
    source,
    table: createSymbolTable(scanSymbols(source, FILE)),
  };
  const document = documentOf(text);
  registerReferences(
    { prepare: () => undefined } as unknown as UseSearch,
    {
      contextOf: () => Promise.resolve(context),
      earlyContextOf: () => Promise.resolve(context),
      find: () => Promise.resolve(undefined),
    } as unknown as NameLookup,
    () => false,
  );
  const placesAt = async (position: Position, includeDeclaration: boolean) =>
    (
      await provider?.provideReferences(
        document,
        position,
        { includeDeclaration },
        TOKEN,
      )
    )?.map(({ range: { start } }) => [start.line, start.character]);
  const parameter = new Position(4, 5);
  const uses = [
    [5, 19],
    [5, 49],
    [6, 12],
  ];

  expect(await placesAt(parameter, true)).toEqual([[4, 5], ...uses]);
  expect(await placesAt(parameter, false)).toEqual(uses);
  // In a short pattern the name of the field is the variable too.
  expect(await placesAt(new Position(10, 15), true)).toEqual([
    [10, 15],
    [11, 4],
  ]);
  // The field is a name of the project.
  expect(await placesAt(new Position(6, 18), true)).toBeUndefined();

  const inner = await highlighter?.provideDocumentHighlights(
    document,
    new Position(5, 38),
    TOKEN,
  );
  expect(
    inner?.map(({ range: { start }, kind }) => [start.character, kind]),
  ).toEqual([
    [31, 2],
    [38, 1],
  ]);
  // VS Code then marks all equal words.
  expect(
    await highlighter?.provideDocumentHighlights(
      document,
      new Position(6, 18),
      TOKEN,
    ),
  ).toBeUndefined();
});

test('a variable in a file of the standard library leads to its declaration', async () => {
  const { registerNames } = await import('../src/names');
  const session = {
    binary: { path: 'blood', version: '0.0.22' },
    output: { warn: (text: string) => messages.push(text) },
    run: (_: string, [command]: readonly string[]) =>
      Promise.resolve({
        _tag: 'Exited',
        code: 0,
        stdout:
          command === 'map'
            ? '[{"name":"std.max","kind":"fn","file":"std/max.blood","sig":"pub fn std.max(a: u64) -> u64"}]'
            : '{"items":[]}',
        stderr: '',
      }),
  } as unknown as BloodSession;
  const folder = { fsPath: storage } as never;
  const names = registerNames(
    session,
    { shared: folder, own: folder },
    undefined,
    () => false,
  );
  const uri = { scheme: 'blood-std', path: '/0.0.22/std/max.blood' };
  const found = await libraryDefiner?.provideDefinition(
    documentOf('namespace std\n\npub fn max(a: u64) -> u64 { a }\n', uri),
    new Position(2, 28),
    TOKEN,
  );
  await names.dispose();
  expect(messages).toEqual([]);
  expect(found).toEqual([
    new Location(uri, new Range(new Position(2, 11), new Position(2, 12))),
  ]);
});
