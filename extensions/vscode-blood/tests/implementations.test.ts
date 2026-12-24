import { afterAll, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import type {
  CancellationToken,
  Location,
  Position,
  TextDocument,
} from 'vscode';

import { scanSymbols } from '../src/projectSymbols';
import type { BloodSession } from '../src/session';
import type { StandardLibrary } from '../src/standardLibrary';
import { createSymbolTable, joinTables } from '../src/symbols';
import { readSource } from '../src/typedHoles';
import type { TypeProbe } from '../src/typeProbe';

type Ask = (
  document: TextDocument,
  position: Position,
  token: CancellationToken,
) => Promise<Location[] | undefined>;

const providers: { implementation?: Ask; typeDefinition?: Ask } = {};
const nothing = { dispose: (): void => undefined };
const subscribe = (): typeof nothing => nothing;

// Only the parts of VS Code that the two providers and the lookup use.
await mock.module('vscode', () => ({
  Disposable: class {
    static from = subscribe;
    dispose = nothing.dispose;
  },
  EventEmitter: Object,
  FilePermission: {},
  FileSystemError: {},
  FileType: {},
  Location: class {
    constructor(
      readonly uri: unknown,
      readonly range: unknown,
    ) {}
  },
  Position: class {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  },
  Range: class {
    constructor(readonly start: object) {}
  },
  Uri: {
    file: (path: string) => ({
      scheme: 'file',
      // The path of a URI has `/` on every system.
      path: path.split(sep).join('/'),
      fsPath: path,
    }),
    from: (parts: object) => parts,
  },
  languages: {
    registerImplementationProvider: (
      _: unknown,
      provider: { provideImplementation: Ask },
    ) => {
      providers.implementation = provider.provideImplementation;
      return nothing;
    },
    registerTypeDefinitionProvider: (
      _: unknown,
      provider: { provideTypeDefinition: Ask },
    ) => {
      providers.typeDefinition = provider.provideTypeDefinition;
      return nothing;
    },
  },
  workspace: {
    textDocuments: [],
    createFileSystemWatcher: () => ({
      ...nothing,
      onDidChange: subscribe,
      onDidCreate: subscribe,
      onDidDelete: subscribe,
    }),
    onDidChangeTextDocument: subscribe,
  },
}));

const { implementationsIn, registerImplementations } =
  await import('../src/implementations');
const { createNameLookup } = await import('../src/nameLookup');

const SHAPES = `namespace demo.shapes

pub trait Area {
    fn area(x: Self) -> u64
    fn label(x: Self) -> str { "shape" }
}

@derive(Eq, Area)
pub struct Square { pub side: u64 }

@derive(Copy) pub struct Page<Item> { pub items: Vec<Item>, pub first: Square }

pub struct Item { id: u64 }

impl Area for Item {
    fn area(x: Item) -> u64 { x.id }
}

priv impl<T: std.Eq, F: (T) -> bool> demo.shapes.Area
    for Page<T>
{
    fn area(x: Page<T>) -> u64 { 0 }
    fn label(x: Page<T>) -> str { "page" }
}

// impl Area for Nothing {}
impl other.Area for Square { fn area(x: Square) -> u64 { 1 } }

const LAST: Option<Square> = .None

pub enum Kind { Flat, Solid { depth: u64, spot: Item } }

fn arms(kind: Kind, spot: Square) -> u64 {
    match kind {
        .Flat => spot.side,
        .Solid { depth, spot: found } => found.id + depth,
    }
}
`;

const ONE_LINE = `namespace demo.short

impl demo.shapes.Area for Dot { fn area(x: Dot) -> u64 { 1 } fn label(x: Dot) -> str { "dot" } }
layer Short: demo.store.Store { fn load(key: u64) -> demo.shapes.Square { make(key) } fn size() -> u64 { 0 } }
`;

const STORE = `namespace demo.store

pub struct Missing { key: u64 }

pub service Store {
    fn load(key: u64) -> demo.shapes.Square fails { Missing }
    fn size() -> u64 { 0 }
}
pub service Control { fn reset() }

pub layer Store.Sized(
    size: u64,
): Control, Store needs { std.sys.Clock } fails { Missing } {
    let limit: u64 = size
    let origin = demo.shapes.Square { side: size }
    fn load(key: u64) -> demo.shapes.Square { demo.shapes.Square { side: key } }
    fn reset() { let _ = origin.side }
}
pub layer Store.Wrap: Store needs { Store } {
    fn size() -> u64 { 1 }
    ..
}
layer Cached: Control needs { Store } { fn reset() {} }
fn size() -> u64 { 1 }
layer All = { Store.Sized, Cached }

fn use(first: u64) -> u64 needs { Store } fails { Missing } {
    let side = demo.shapes.Item { id: 1 }
    let square = demo.shapes.Square { side: 1 }
    let page = Store.load(first)?
    each { (item: demo.shapes.Item) -> u64 => item.id }
    side.id
}
`;

// What `blood show` prints for the library.
const LIBRARY = `namespace std

@prelude
pub trait Eq { fn eq(a: Self, b: Self) -> bool }

pub struct Vec<T> { items: buf<T> }

pub enum Option<T> { None, Some(T) }

namespace r#bind

@derive impl r#std.r#Eq for r#Fault;

@derive impl r#std.r#Eq for r#Alone;

namespace bind

@derive(std.Eq)
pub struct Fault { at: u64 }
`;

const library = createSymbolTable([
  ...scanSymbols(readSource(LIBRARY), 'std/bind.blood'),
  {
    name: 'bind.Eq_for_Fault',
    kind: 'impl',
    file: 'std/bind.blood',
    signature: 'impl r#std.r#Eq for r#Fault',
    doc: '',
  },
]);
const table = joinTables(
  createSymbolTable([
    ...scanSymbols(readSource(SHAPES), 'shapes.blood'),
    ...scanSymbols(readSource(STORE), 'store.blood'),
  ]),
  library,
);

const implementing = (
  text: string,
  name: string,
  operation?: { readonly name: string; readonly hasDefault: boolean },
): string[] => {
  const source = readSource(text);
  return implementationsIn(source, { name, operation }, table).map(
    ({ start, end }) =>
      `${text.slice(0, start).split('\n').length} ${text.slice(start, end)}`,
  );
};

describe('implementations', () => {
  test('of a trait are impls and derives with exactly this trait', () => {
    expect(implementing(SHAPES, 'demo.shapes.Area')).toEqual([
      '15 Item',
      '20 Page<T>',
      '9 Square',
    ]);
    expect(implementing(SHAPES, 'std.Eq')).toEqual(['9 Square']);
  });

  test('of a service are its layers, not those that only need it', () => {
    expect(implementing(STORE, 'demo.store.Store')).toEqual([
      '11 Store.Sized',
      '19 Store.Wrap',
    ]);
  });

  test('of an operation are the functions that are really there', () => {
    const area = { name: 'area', hasDefault: false };
    expect(implementing(SHAPES, 'demo.shapes.Area', area)).toEqual([
      '16 area',
      '22 area',
      '9 Square',
    ]);
    const label = { name: 'label', hasDefault: true };
    expect(implementing(SHAPES, 'demo.shapes.Area', label)).toEqual([
      '23 label',
    ]);
    const load = { name: 'load', hasDefault: false };
    expect(implementing(STORE, 'demo.store.Store', load)).toEqual(['16 load']);
  });

  test('of an operation are found when functions share a line', () => {
    const label = { name: 'label', hasDefault: true };
    expect(implementing(ONE_LINE, 'demo.shapes.Area', label)).toEqual([
      '3 label',
    ]);
    const size = { name: 'size', hasDefault: true };
    expect(implementing(ONE_LINE, 'demo.store.Store', size)).toEqual([
      '4 size',
    ]);
  });

  test('in the library appear once for a derived trait', () => {
    expect(implementing(LIBRARY, 'std.Eq')).toEqual(['14 r#Alone', '19 Fault']);
  });
});

const root = await mkdtemp(join(tmpdir(), 'blood-implementations-'));
afterAll(() => rm(root, { recursive: true, force: true }));
await writeFile(join(root, 'package.blood'), 'Package { name: "demo" }\n');
await writeFile(join(root, 'shapes.blood'), SHAPES);
await writeFile(join(root, 'store.blood'), STORE);

const session = {
  binary: { path: 'blood', version: '0.0.20' },
  output: { warn: (message: string) => expect(message).toBe('') },
  rootFor: () => Promise.resolve(root),
} as unknown as BloodSession;
const libraryOf = (version: string): Promise<StandardLibrary> =>
  Promise.resolve({
    version,
    symbols: library,
    read: (file) =>
      Promise.resolve(file === 'std/bind.blood' ? LIBRARY : undefined),
  });

/** Answers of the compiler, by the name or the expression. */
const ANSWERS: Readonly<Record<string, string>> = {
  side: 'demo.shapes.Item',
  item: 'demo.shapes.Item',
  spot: 'demo.shapes.Square',
  origin: 'demo.shapes.Square',
  page: 'demo.shapes.Page<demo.shapes.Square>',
  'Store.load(first)?': 'demo.shapes.Square',
};
const probe = {
  sourceOf: (document: TextDocument) => readSource(document.getText()),
  localNamed: (_: unknown, __: number, name: string) => {
    const type = ANSWERS[name];
    return Promise.resolve(type && { name, mode: 'move', type });
  },
  localsAt: () =>
    Promise.resolve([{ name: 'size', mode: 'move', type: 'u64' }]),
  expressionType: (document: TextDocument, end: { offset: number }) =>
    Promise.resolve(
      Object.entries(ANSWERS).find(([expression]) =>
        document.getText().slice(0, end.offset).endsWith(` ${expression}`),
      )?.[1],
    ),
} as unknown as TypeProbe;
const lookup = createNameLookup(session, libraryOf, probe);
registerImplementations(lookup, libraryOf, probe, () => false);

const token = { isCancellationRequested: false } as CancellationToken;

/** The document and the offset of the `|` in a piece of it. */
const placeOf = (
  file: 'shapes.blood' | 'store.blood',
  marked: string,
): { readonly document: TextDocument; readonly offset: number } => {
  const text = file === 'shapes.blood' ? SHAPES : STORE;
  const at = text.indexOf(marked.replace('|', ''));
  expect(at).toBeGreaterThan(-1);
  const document = {
    uri: { scheme: 'file', path: join(root, file), fsPath: join(root, file) },
    getText: () => text,
    offsetAt: ({ offset }: { offset: number }) => offset,
    positionAt: (offset: number) => ({ offset }),
  } as unknown as TextDocument;
  return { document, offset: at + marked.indexOf('|') };
};

const ask = async (
  kind: keyof typeof providers,
  file: 'shapes.blood' | 'store.blood',
  marked: string,
): Promise<string[] | undefined> => {
  const { document, offset } = placeOf(file, marked);
  const position = { offset } as unknown as Position;
  const found = await providers[kind]?.(document, position, token);
  return found?.map(
    ({ uri, range }) => `${uri.path.split('/').at(-1)}:${range.start.line + 1}`,
  );
};

describe('in the editor', () => {
  test('implementations come from the project and the library', async () => {
    expect(
      await ask('implementation', 'shapes.blood', '@derive(E|q, Area)'),
    ).toEqual(['shapes.blood:9', 'bind.blood:14', 'bind.blood:19']);
    expect(
      await ask('implementation', 'shapes.blood', 'fn la|bel(x: Self)'),
    ).toEqual(['shapes.blood:23']);
    expect(
      await ask('implementation', 'shapes.blood', 'struct Squ|are'),
    ).toBeUndefined();
  });

  test('the type of a value leads to every type in it', async () => {
    expect(await ask('typeDefinition', 'store.blood', 'let pa|ge')).toEqual([
      'shapes.blood:11',
      'shapes.blood:9',
    ]);
    expect(
      await ask('typeDefinition', 'store.blood', '= Store.lo|ad(first)'),
    ).toEqual(['shapes.blood:9']);
    expect(await ask('typeDefinition', 'store.blood', '(it|em: demo')).toEqual([
      'shapes.blood:13',
    ]);
    // The label is the field `side: u64`, not the variable `side`.
    expect(await ask('typeDefinition', 'store.blood', '{ si|de: 1 }')).toEqual(
      [],
    );
  });

  test('a declared type means what its own file means', async () => {
    expect(
      await ask('typeDefinition', 'shapes.blood', 'pub fi|rst: Square'),
    ).toEqual(['shapes.blood:9']);
    // `Item` is the parameter of `Page` here, not the struct.
    expect(
      await ask('typeDefinition', 'shapes.blood', 'pub it|ems: Vec<Item>'),
    ).toEqual(['bind.blood:6']);
    expect(
      await ask('typeDefinition', 'shapes.blood', 'x: Pa|ge<T>) -> u64'),
    ).toEqual(['shapes.blood:11']);
  });

  test('a constant leads to every type that it declares', async () => {
    expect(
      await ask('typeDefinition', 'shapes.blood', 'const LA|ST: Option'),
    ).toEqual(['bind.blood:8', 'shapes.blood:9']);
  });

  test('a label in a pattern is not the variable of the same name', async () => {
    expect(
      await ask('typeDefinition', 'shapes.blood', 'depth, sp|ot: found'),
    ).toEqual([]);
    expect(
      await ask('typeDefinition', 'shapes.blood', 'Flat => sp|ot.side'),
    ).toEqual(['shapes.blood:9']);
  });

  test('the parameter of a layer is not the function of the same name', async () => {
    const { document, offset } = placeOf('store.blood', 'limit: u64 = si|ze');
    const context = await lookup.contextOf(document);
    expect(context?.table.get('demo.store.size')?.kind).toBe('fn');
    expect(context && (await lookup.find(context, offset, token))).toBe(
      undefined,
    );
  });

  test('functions of a layer know its state', async () => {
    expect(
      await ask('typeDefinition', 'store.blood', '= ori|gin.side'),
    ).toEqual(['shapes.blood:9']);
  });
});
