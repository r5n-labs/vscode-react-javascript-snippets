import { expect, mock, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { scanSymbols } from '../src/projectSymbols';
import type { RenameTarget } from '../src/rename';
import { parseCheck, parseDefinitions } from '../src/renameAnswers';
import {
  applyEdits,
  originalOffset,
  type Checked,
  type Definition,
  type Meaning,
  type RenameResult,
} from '../src/renameParts';
import {
  createSymbolTable,
  findDeclaration,
  findMembers,
  lastPart,
} from '../src/symbols';
import { readSource } from '../src/typedHoles';

type Replacement = {
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  readonly text: string;
};

/** Line and character of the start and the end. */
class FakeRange {
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
  constructor(line: number, character: number, endLine: number, end: number) {
    this.start = { line, character };
    this.end = { line: endLine, character: end };
  }
}

/** What the provider gets from VS Code. */
const editor = {
  provider: undefined as unknown,
  texts: new Map<string, string>(),
  /** The titles of all notifications. Each one is cancelled at once. */
  notifications: [] as string[],
};
void mock.module('vscode', () => ({
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel(): void {
      this.token.isCancellationRequested = true;
    }
    dispose(): void {}
  },
  ProgressLocation: { Notification: 15 },
  languages: {
    registerRenameProvider: (_: unknown, provider: unknown) => {
      editor.provider = provider;
      return { dispose: () => undefined };
    },
  },
  Range: FakeRange,
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file' }) },
  window: {
    showInformationMessage: () => undefined,
    withProgress: (
      { title }: { title: string },
      task: (progress: unknown, token: unknown) => unknown,
    ) => {
      editor.notifications.push(title);
      return task(
        {},
        { onCancellationRequested: (stop: () => void) => stop() },
      );
    },
  },
  workspace: {
    openTextDocument: ({ fsPath }: { fsPath: string }) =>
      Promise.resolve({ getText: () => editor.texts.get(fsPath) ?? '' }),
  },
  WorkspaceEdit: class {
    readonly replacements: Replacement[] = [];
    replace(_: unknown, { start, end }: FakeRange, text: string): void {
      this.replacements.push({
        start: [start.line, start.character],
        end: [end.line, end.character],
        text,
      });
    }
  },
}));
const {
  offsetIn,
  patternsFor,
  positionIn,
  registerRename,
  renameSymbol,
  whyFixed,
} = await import('../src/rename');

type Project = Readonly<Record<string, string>>;

const readProject = (project: Project) => {
  const sources = new Map(
    Object.entries(project).map(([file, text]) => [file, readSource(text)]),
  );
  const table = createSymbolTable(
    [...sources].flatMap(([file, source]) => scanSymbols(source, file)),
  );
  return { sources, table };
};

/** Selects `shop.Line` or its member `shop.Line#count`. */
const targetIn = (project: Project, path: string): RenameTarget => {
  const [name = '', memberName] = path.split('#');
  for (const [file, text] of Object.entries(project)) {
    const source = readSource(text);
    const declaration = findDeclaration(source, name);
    if (!declaration) continue;
    const member = findMembers(source, declaration).find(
      (item) => item.name === memberName,
    );
    const length = (member?.name ?? lastPart(name)).length;
    const { end } = member?.at ?? declaration.name;
    return {
      symbol: { name, kind: declaration.kind },
      member,
      declared: { file, start: end - length },
    };
  }
  throw new Error(`No ${path} in the project`);
};

const passed: Checked = { _tag: 'Passed' };
const same: Meaning = {
  definitions: [{ name: 'shop.other', file: 'main.blood', hash: 'o' }],
  users: [],
};

/** The compiler's own words for each check, then what the copies mean. */
const rename = async (
  project: Project,
  path: string,
  newName: string,
  {
    checks = [passed, passed, passed],
    meanings = [same, same],
    uses = [],
    open = [],
    isFinished = true,
    selected,
  }: {
    selected?: { file: string; start: number };
    checks?: readonly (Checked | readonly string[])[];
    meanings?: readonly Meaning[];
    uses?: readonly { file: string; start: number }[];
    open?: readonly { file: string; start: number }[];
    isFinished?: boolean;
  } = {},
): Promise<{ result: RenameResult; texts: Project; checked: Project[] }> => {
  const checked: Project[] = [];
  const answers = [...meanings];
  const target = targetIn(project, path);
  const result = await renameSymbol(target, newName, {
    ...readProject(project),
    selected: selected ?? target.declared,
    findUses: () => Promise.resolve({ used: uses, open, isFinished }),
    compiler: {
      check: (texts) => {
        const answer = checks[checked.length];
        if (!answer) throw new Error('One check too many');
        checked.push(Object.fromEntries(texts));
        return Promise.resolve(
          '_tag' in answer
            ? answer
            : parseCheck(
                JSON.stringify({ ok: false, diagnostics: answer }),
                '',
              ),
        );
      },
      meaning: () =>
        Promise.resolve({ _tag: 'Known', ...(answers.shift() ?? same) }),
    },
  });
  const texts = Object.fromEntries(
    Object.entries(project).map(([file, text]) => [
      file,
      result._tag === 'Renamed'
        ? applyEdits(text, result.edits.get(file) ?? [])
        : text,
    ]),
  );
  return { result, texts, checked };
};

const definition = (name: string, hash: string): Definition => ({
  name,
  file: 'main.blood',
  hash,
});

const SHOP = {
  'main.blood': `namespace shop

pub struct Line { pub count: u64, pub price: u64 }

pub fn make(count: u64) -> Line { Line { count, price: 3 } }

pub fn Line.text(line: Line) -> str { "żó 𝒳 \${line.count} count" }
`,
};

test('follows the errors to every use of a field and to nothing else', async () => {
  const { result, texts } = await rename(SHOP, 'shop.Line#count', 'amount', {
    checks: [
      passed,
      [
        '[check] rejected extra_struct_field: count (shop.make) at main.blood:5:42 (expr 1)\n  --> main.blood:5:42',
        '[check] rejected unknown_field: no `count` field on shop.Line: it has `zq1renamed`, `price` (shop.Line.text) at main.blood:7:47 (expr 2)',
      ],
      passed,
      passed,
    ],
  });
  expect(result).toEqual({
    _tag: 'Renamed',
    edits: expect.any(Map),
    changedOutput: [],
    notLoaded: [],
  });
  expect(texts['main.blood']).toBe(`namespace shop

pub struct Line { pub amount: u64, pub price: u64 }

pub fn make(count: u64) -> Line { Line { amount: count, price: 3 } }

pub fn Line.text(line: Line) -> str { "żó 𝒳 \${line.amount} count" }
`);
});

test('gives up a place that the compiler does not accept', async () => {
  const project = {
    'main.blood': `namespace shop

struct Line { count: u64 }

struct Page { count: u64, amount: u64 }

fn total(line: Line, page: Page) -> u64 { line.count + page.count }
`,
  };
  const text = project['main.blood'];
  const { texts } = await rename(project, 'shop.Line#count', 'amount', {
    uses: ['line.count', 'page.count'].map((use) => ({
      file: 'main.blood',
      start: text.indexOf(use) + 5,
    })),
    checks: [
      passed,
      [
        '[check] rejected unknown_field: no `zq1renamed` field on shop.Page: it has `count`, `amount` (shop.total) at main.blood:7:61 (expr 3)',
      ],
      passed,
      passed,
    ],
  });
  expect(texts['main.blood']).toContain('{ line.amount + page.count }');
});

test('renames a type also in the names of its methods', async () => {
  const { checked } = await rename(SHOP, 'shop.Line', 'Row', {
    checks: [
      passed,
      [
        // Blood says less when it has no other name to propose.
        '[load] rejected unbound_name: Line (main.blood) at main.blood:5:28',
        '[load] rejected unbound_name: Line is not bound; did you mean cli.Line? (main.blood) at main.blood:7:26',
      ],
      passed,
      passed,
    ],
  });
  expect(checked[1]?.['main.blood']).toContain('pub fn Zq1renamed.text(');
  expect(checked[2]?.['main.blood']).toContain('-> Zq1renamed {');
  expect(checked[2]?.['main.blood']).toContain('(line: Zq1renamed)');
});

test.each([
  [
    'an open place',
    { open: [{ file: 'main.blood', start: SHOP['main.blood'].length - 10 }] },
    'main.blood:7',
  ],
  ['an unfinished search', { isFinished: false }, 'did not finish'],
])('refuses after %s', async (_, found, reason) => {
  const { result, checked } = await rename(SHOP, 'shop.Line#count', 'amount', {
    checks: [passed],
    ...found,
  });
  expect(result).toMatchObject({
    _tag: 'Refused',
    reason: expect.stringContaining(reason),
  });
  // Only the check of the project as it is.
  expect(checked).toHaveLength(1);
});

test('replaces the `r#` before a name too', async () => {
  const project = {
    'main.blood': 'namespace shop\n\npub fn r#type() -> u8 { r#type() }\n',
  };
  const { texts } = await rename(project, 'shop.type', 'kind', {
    uses: [{ file: 'main.blood', start: 42 }],
  });
  expect(texts['main.blood']).toBe(
    'namespace shop\n\npub fn kind() -> u8 { kind() }\n',
  );
});

test('refuses when the errors lead to no further place', async () => {
  const error =
    '[check] rejected type_mismatch: expected u64 (shop.make) at main.blood:5:42';
  const { result } = await rename(SHOP, 'shop.Line#count', 'amount', {
    checks: [passed, [error]],
  });
  expect(result).toEqual({
    _tag: 'Refused',
    reason:
      'Not all uses of `count` could be found. Blood says: type_mismatch: expected u64 at main.blood:5:42',
  });
});

test('does not start in a project with errors', async () => {
  const { result, checked } = await rename(SHOP, 'shop.make', 'create', {
    checks: [
      ['[load] rejected unbound_name: x is not bound (a.blood) at a.blood:1:1'],
    ],
  });
  expect(result).toMatchObject({
    reason: expect.stringContaining(
      'unbound_name: x is not bound at a.blood:1:1',
    ),
  });
  expect(checked).toHaveLength(1);
});

test.each([
  [
    'another hash',
    { definitions: [definition('shop.Line.text', 'b')], users: ['a:1'] },
  ],
  [
    'other users',
    { definitions: [definition('shop.Line.text', 'a')], users: ['a:2'] },
  ],
])('refuses a new name that gives %s', async (_, after) => {
  const before = {
    definitions: [definition('shop.Line.text', 'a')],
    users: ['a:1'],
  };
  const { result } = await rename(SHOP, 'shop.make', 'create', {
    meanings: [before, after],
  });
  expect(result).toMatchObject({
    _tag: 'Refused',
    reason: expect.stringContaining('mean something else'),
  });
});

test('lets a hash change only where the name of a field is part of it', async () => {
  const before = [definition('shop.Line', 'a'), definition('shop.make', 'c')];
  const renameWith = (hashes: readonly string[]) =>
    rename(SHOP, 'shop.Line#count', 'amount', {
      meanings: [
        { definitions: before, users: [] },
        {
          definitions: before.map((item, index) => ({
            ...item,
            hash: hashes[index] ?? '',
          })),
          users: [],
        },
      ],
    });
  expect((await renameWith(['x', 'c'])).result).toMatchObject({
    _tag: 'Renamed',
  });
  // `make` has no known place of the field in this answer.
  expect((await renameWith(['x', 'z'])).result).toMatchObject({
    _tag: 'Refused',
    reason: expect.stringContaining('`shop.make`'),
  });
});

test.each([
  ['shop.Line#count', ['Json']],
  ['shop.Line', ['Json']],
  // Users type this name in a shell.
  ['shop.Serve', ['Command']],
  ['shop.resize', ['Command']],
])('tells which derived traits show the name of %s', async (path, traits) => {
  const project = {
    'main.blood': `namespace shop

@derive(std.Eq, std.Json)
struct Line { count: u64 }

@derive(cli.Command)
struct Serve { port: u64 }

@derive(cli.Command)
fn resize(width: u64) -> u8 { 0 }
`,
  };
  const { result } = await rename(project, path, 'other');
  expect(result).toMatchObject({ changedOutput: traits });
});

test('names the files that Blood does not load', async () => {
  const project = {
    'main.blood': 'namespace shop\n\npub fn limit() -> u64 { 3 }\n',
    'old.blood': 'namespace shop\n\npub fn older() -> u64 { limit() }\n',
    'plain.blood': 'namespace shop\n\n// limit\npub fn plain() {}\n',
  };
  const known = { definitions: [definition('shop.limit', 'a')], users: [] };
  const { result } = await rename(project, 'shop.limit', 'bound', {
    meanings: [known, known],
  });
  expect(result).toMatchObject({ _tag: 'Renamed', notLoaded: ['old.blood'] });
});

const OPERATION = {
  'main.blood': `namespace shop

pub trait Area { fn area(x: Self) -> u64 }

impl Area for Line {
  fn area(x: Line) -> u64 { x.area() }
}

pub fn area() -> u64 { 40 }

pub layer Fixed: Clock { fn now() -> u64 { 3 } }
`,
};

test.each([
  // The lookup takes both words for the function `shop.area`.
  ['fn area(x: Line)', 'shop.area', 'where its trait', 0],
  ['.area()', 'shop.area', 'The selected word is not `shop.area`', 2],
  ['fn now()', 'shop.Fixed#now', 'where its trait', 0],
])(
  'refuses when `%s` is not what gets the new name',
  async (use, path, reason, count) => {
    const at = OPERATION['main.blood'].indexOf(use);
    const start = at + (/\w+(?=\()/.exec(use)?.index ?? 0);
    const { result, checked } = await rename(OPERATION, path, 'surface', {
      selected: { file: 'main.blood', start },
    });
    expect(result).toMatchObject({ reason: expect.stringContaining(reason) });
    expect(checked).toHaveLength(count);
  },
);

test.each([
  ['shop.start', 'shop.start'],
  ['shop.Line', 'shop.Line.open'],
  ['shop.Line.open', 'shop.Line.open'],
  ['shop.start', 'shop.Command_for_start'],
])('keeps %s when the program starts at %s', async (path, entry) => {
  const project = {
    'main.blood': `namespace shop

pub struct Line { count: u64 }

pub fn Line.open() -> u8 { 0 }

pub fn start() -> u8 { 0 }
`,
    'package.blood': `Package {
  name: "shop"
  // entry: "shop.other"
  entry: "${entry}"
}
`,
  };
  const { result, checked } = await rename(project, path, 'begin');
  expect(result).toMatchObject({
    reason: expect.stringContaining(`\`${entry}\``),
  });
  expect(checked).toHaveLength(0);
});

test('does not mistake a longer name for the entry', async () => {
  const project = {
    'main.blood': 'namespace shop\n\npub fn start() -> u8 { 0 }\n',
    'package.blood': 'Package { name: "shop", entry: "shop.start_all" }\n',
  };
  const { result } = await rename(project, 'shop.start', 'begin');
  expect(result._tag).toBe('Renamed');
});

test.each([
  [['namespace shop', 'namespace shop.model'], ['shop.*']],
  [['namespace shop', ''], ['*']],
  [['namespace cli.app'], ['*']],
])('asks for all definitions of %j', (namespaces, patterns) => {
  const project = Object.fromEntries(
    namespaces.map((line, index) => [
      `${index}.blood`,
      `${line}\n\npub fn run${index}() {}\n`,
    ]),
  );
  expect(patternsFor(readProject(project).sources)).toEqual(patterns);
});

const NAMES = {
  'main.blood': `namespace shop

pub trait Area { fn area(x: Self) -> u64 }

pub trait Side { fn side(x: Self) -> u64 }

pub struct Line { count: u64 }

pub fn Line.twice(line: Line) -> u64 { line.count * 2 }

pub enum Kind { Small, Big, Huge }

pub enum List<Item> { End, More { item: Item, rest: Box<List<Item>> } }

fn weigh(kind: Kind) -> u64 {
  match kind {
    .Big => 2,
    Small => 1,
    other => 3,
  }
}

fn main() -> u8 { 0 }
`,
  'model.blood': 'namespace shop.model\n\npub struct Page { size: u64 }\n',
};

test.each([
  ['shop.weigh', 'two words', 'not a name'],
  ['shop.weigh', 'Vec', 'standard library'],
  ['shop.weigh', 'main', 'starts programs'],
  ['shop.weigh', 'Line', 'taken by `shop.Line`'],
  ['shop.weigh', 'model', 'taken by `shop.model`'],
  ['shop.main', 'start', 'starts programs'],
  ['shop.List', 'Item', 'taken in the declaration'],
  ['shop.Line#count', 'twice', 'taken by `shop.Line.twice`'],
  ['shop.Line.twice', 'count', 'taken in `shop.Line`'],
  ['shop.Area#area', 'side', 'taken by another function'],
  // Without its dot this pattern would turn into a variable that always fits.
  ['shop.Kind#Small', 'Tiny', 'no dot in main.blood:18'],
  ['shop.Kind#Huge', 'other', 'taken by a variable in main.blood:19'],
])('refuses to rename %s to %s', async (path, newName, reason) => {
  const { result, checked } = await rename(NAMES, path, newName);
  expect(result).toMatchObject({ reason: expect.stringContaining(reason) });
  expect(checked).toHaveLength(0);
});

test('keeps names that belong to code outside Blood', async () => {
  const project = {
    'main.blood':
      'namespace shop\n\npub extern service Libc { fn getpid() -> i32 }\n',
  };
  const { result } = await rename(project, 'shop.Libc#getpid', 'own_id');
  expect(result).toMatchObject({
    reason: expect.stringContaining('outside Blood'),
  });
});

test('says at once that a field inside a variant keeps its name', () => {
  const declared = {
    file: 'main.blood',
    start: NAMES['main.blood'].indexOf('item: Item'),
  };
  const target = {
    symbol: { name: 'shop.List.More', kind: 'variant' },
    member: { name: 'item', kind: 'field' },
    declared,
  } as const;
  const { sources } = readProject(NAMES);
  expect(whyFixed(target, declared, sources)).toBe(
    'Fields inside a variant cannot be renamed.',
  );
});

test('maps offsets in the changed text back to the original', () => {
  const edits = [
    { start: 2, end: 4, text: 'long' },
    { start: 6, end: 9, text: 'x' },
  ];
  expect(applyEdits('0123456789', edits)).toBe('01long45x9');
  expect([1, 3, 6, 8, 9].map((at) => originalOffset(at, edits))).toEqual([
    1, 2, 4, 6, 9,
  ]);
});

test('does not compare a project of which it knows only a part', () => {
  const row = { name: 'a.b', hash: 'h', file: 'a.blood' };
  const answer = { ok: true, count: 2, items: [row, { name: 'a.c' }] };
  expect(parseDefinitions(JSON.stringify(answer))).toBeUndefined();
  expect(
    parseDefinitions('{"ok":false,"error":"workspace_refused"}'),
  ).toBeUndefined();
  // Only files that are not loaded have the namespace `old`.
  const partly = { ok: false, count: 1, items: [row], missing: ['old.*'] };
  expect(parseDefinitions(JSON.stringify(partly))).toEqual([row]);
});

/** The reason in an answer about a copy with a changed `src/kit.blood`. */
const messageOf = (...diagnostics: string[]): string | undefined => {
  const checked = parseCheck(
    JSON.stringify({ ok: false, diagnostics }),
    '',
    new Set(['src/kit.blood']),
  );
  return 'message' in checked ? checked.message : undefined;
};

test('names the error that the other errors follow from', () => {
  // The order of blood 0.0.21. `kit` is not loaded because of its error.
  const [unbound, duplicate, other] = [
    '[load] rejected unbound_name: kit.Point (src/app.blood) at src/app.blood:3:11',
    '[load] rejected syntax_error: duplicate parameter `count` (src/kit.blood) at src/kit.blood:3:26',
    '[load] rejected unbound_name: count (src/kit.blood) at src/kit.blood:4:2',
  ];
  expect(messageOf(unbound, other, duplicate)).toBe(
    'syntax_error: duplicate parameter `count` at src/kit.blood:3:26',
  );
  expect(messageOf(unbound, other)).toStartWith('unbound_name: count');
  expect(messageOf(unbound)).toStartWith('unbound_name: kit.Point');
});

test('says why blood could not check at all', () => {
  expect(parseCheck('', 'error: no such toolchain\nmore')).toEqual({
    _tag: 'Failed',
    message: 'error: no such toolchain',
  });
});

test('finds the same character whatever the line breaks are', () => {
  const file = 'a\r\nbc\nd\re';
  const document = file.replaceAll(/\r\n?/g, '\n');
  for (const character of 'abcde') {
    const position = positionIn(file, file.indexOf(character));
    expect(position).toEqual(positionIn(document, document.indexOf(character)));
    expect(offsetIn(file, position)).toBe(file.indexOf(character));
  }
});

type Provider = {
  readonly provideRenameEdits: (
    document: unknown,
    position: unknown,
    newName: string,
    token: unknown,
  ) => Promise<{ readonly replacements: readonly Replacement[] } | undefined>;
};

const placesOf = (code: string, name: string) =>
  Array.from(
    code.matchAll(new RegExp(`\\b${name}\\b`, 'g')),
    ({ index: start }) => ({ file: 'main.blood', start }),
  );

/** The provider in a project of one file, with a compiler that accepts it. */
const registerIn = async (text: string, document: string, checkMs = 5) => {
  const parent = await mkdtemp(join(tmpdir(), 'blood-rename-'));
  const root = join(parent, 'project');
  const storage = join(parent, 'storage');
  await mkdir(root);
  await writeFile(join(root, 'main.blood'), text);
  const { sources, table } = readProject({ 'main.blood': text });
  editor.texts.set(join(root, 'main.blood'), document);
  const uri = { fsPath: join(root, 'main.blood'), scheme: 'file' };
  /** The text of the copy at the start and at the end of each check. */
  const checked: (readonly [string, string])[] = [];
  const parts = {
    storage: { fsPath: storage },
    isOffered: () => false,
    session: {
      run: async (
        folder: string,
        [command, ...rest]: readonly string[],
        { signal }: { signal: AbortSignal },
      ) => {
        if (signal.aborted) return { _tag: 'Cancelled' };
        if (command === 'check') {
          const read = () => readFile(join(folder, 'main.blood'), 'utf8');
          const before = await read();
          await sleep(checkMs);
          checked.push([before, await read()]);
          return { _tag: 'Exited', stdout: '{"ok":true}', stderr: '' };
        }
        const answer = rest.includes('--callers')
          ? { callers: [], count: 0 }
          : { ok: true, items: [definition('shop.a', 'a')], count: 1 };
        return { _tag: 'Exited', stdout: JSON.stringify(answer), stderr: '' };
      },
    },
    findUses: (_: unknown, { symbol }: { symbol: { name: string } }) =>
      Promise.resolve({
        used: placesOf(text, lastPart(symbol.name)),
        open: [],
        isFinished: true,
      }),
    lookup: {
      contextOf: () => Promise.resolve({ root, table }),
      projectOf: () =>
        Promise.resolve({
          table,
          files: [...sources.keys()],
          sourceOf: (file: string) => sources.get(file),
        }),
      find: (_: unknown, name: string) => {
        const source = sources.get('main.blood');
        const declaration = source && findDeclaration(source, `shop.${name}`);
        const symbol = table.get(`shop.${name}`);
        return Promise.resolve({ symbol, source, declaration, uri });
      },
    },
  };
  const registered = registerRename(
    parts as unknown as Parameters<typeof registerRename>[0],
  );
  const provider = editor.provider as Provider;
  return {
    checked,
    rename: (name: string, newName: string, isCancelled = false) =>
      provider.provideRenameEdits(
        {
          uri,
          offsetAt: () => name,
          getWordRangeAtPosition: () => ({
            start: positionIn(
              document,
              placesOf(document, name)[0]?.start ?? 0,
            ),
          }),
        },
        { name },
        newName,
        {
          isCancellationRequested: false,
          onCancellationRequested: (stop: () => void) => {
            if (isCancelled) stop();
            return { dispose: () => undefined };
          },
        },
      ),
    stop: registered.dispose,
    copies: async () =>
      (await readdir(storage, { recursive: true })).filter((path) =>
        path.endsWith('main.blood'),
      ),
    dispose: () => rm(parent, { recursive: true, force: true }),
  };
};

const TWO = `namespace shop

pub fn price() -> u64 { 3 }

pub fn count() -> u64 { price() }
`;

test('puts the edits at the right place when line breaks are mixed', async () => {
  // VS Code shows such a file with one kind of line break.
  const project = await registerIn(TWO.replaceAll('\n\n', '\r\n\r\n'), TWO);
  const edit = await project.rename('price', 'cost');
  expect(edit?.replacements).toEqual([
    { start: [2, 7], end: [2, 12], text: 'cost' },
    { start: [4, 24], end: [4, 29], text: 'cost' },
  ]);
  await project.dispose();
});

test('takes a word for the variable with its name before anything else', async () => {
  const text = `namespace shop

pub fn price(count: u64) -> u64 { count }

pub fn count() -> u64 { price(1) }
`;
  const project = await registerIn(text, text);
  const edit = await project.rename('count', 'amount');
  expect(edit?.replacements).toEqual([
    { start: [2, 13], end: [2, 18], text: 'amount' },
    { start: [2, 34], end: [2, 39], text: 'amount' },
  ]);
  await project.dispose();
});

test('refuses when a document is not what Blood has checked', async () => {
  const project = await registerIn(TWO, TWO.replace('{ 3 }', '{ 4 }'));
  const edit = project.rename('price', 'cost');
  await expect(edit).rejects.toThrow('changed meanwhile');
  await project.dispose();
});

test('starts after a rename that was cancelled has ended', async () => {
  const project = await registerIn(TWO, TWO);
  const edits = await Promise.all([
    project.rename('price', 'loop', true),
    project.rename('count', 'amount'),
  ]);
  expect(edits.map((edit) => edit?.replacements.length)).toEqual([
    undefined,
    1,
  ]);
  await project.dispose();
});

test('refuses a second rename at once while one still runs', async () => {
  const project = await registerIn(TWO, TWO);
  const first = project.rename('price', 'cost');
  await expect(project.rename('count', 'amount')).rejects.toThrow(
    'not finished yet',
  );
  expect((await first)?.replacements).toHaveLength(2);
  // Three checks of the first one, and none of the other.
  expect(project.checked).toHaveLength(3);
  expect((await project.rename('count', 'amount'))?.replacements).toHaveLength(
    1,
  );
  await project.dispose();
});

test('a rename that takes long can be stopped', async () => {
  const project = await registerIn(TWO, TWO, 600);
  await expect(project.rename('price', 'cost')).rejects.toThrow('was stopped');
  expect(editor.notifications).toEqual(['Renaming to cost']);
  expect(project.checked.length).toBeLessThan(3);
  await project.dispose();
});

test('leaves no copy behind and starts nothing after its end', async () => {
  const project = await registerIn(TWO, TWO);
  await project.rename('price', 'cost');
  expect(await project.copies()).toHaveLength(1);
  const isRunning = project.rename('price', 'worth');
  await sleep(2);
  await project.stop();
  expect(await isRunning).toBeUndefined();
  const { length } = project.checked;
  expect(await project.rename('price', 'value')).toBeUndefined();
  expect(project.checked).toHaveLength(length);
  expect(await project.copies()).toEqual([]);
  await project.dispose();
});
