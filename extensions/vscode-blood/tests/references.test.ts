import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NameContext, NameLookup } from '../src/nameLookup';
import { scanSymbols } from '../src/projectSymbols';
import type { BloodSession } from '../src/session';
import { createSymbolTable, findDeclaration } from '../src/symbols';
import { readSource } from '../src/typedHoles';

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
let provider: Provider | undefined;
let messages: string[] = [];
/** Clicks the button of the first message. */
let click: () => void = () => undefined;
let shown: (locations: Location[]) => void = () => undefined;

const TOKEN = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

void mock.module('vscode', () => ({
  Position,
  Range,
  Location,
  Disposable: {},
  ProgressLocation: {},
  Uri: { file: (path: string) => ({ fsPath: path }) },
  workspace: {},
  commands: {
    executeCommand: (_: string, ...values: readonly unknown[]) =>
      shown(values.at(-1) as Location[]),
  },
  languages: {
    registerReferenceProvider: (_: unknown, value: Provider) => {
      provider = value;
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
    { offsetAt: () => 0, uri: {} },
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
