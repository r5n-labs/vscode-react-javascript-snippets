import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CompletionItem, SignatureHelp, TextDocument } from 'vscode';

import { findBinary } from '../src/binary';
import { ATTRIBUTES, keywordsAt, placeAt } from '../src/cursor';
import { runProcess } from '../src/process';
import type { BloodSession } from '../src/session';
import type { StandardLibrary } from '../src/standardLibrary';
import { createSymbolTable, type BloodSymbol } from '../src/symbols';
import { readSource } from '../src/typedHoles';
import type { TypeProbe, VisibleLocal } from '../src/typeProbe';

type Place = { readonly line: number; readonly character: number };
type List = {
  readonly items: readonly CompletionItem[];
  readonly isIncomplete: boolean;
};
type CompletionProvider = {
  readonly provideCompletionItems: (
    document: TextDocument,
    position: Place,
    token: unknown,
    context: { readonly triggerKind: number },
  ) => Promise<List | readonly CompletionItem[]> | undefined;
};
type HelpProvider = {
  readonly provideSignatureHelp: (
    document: TextDocument,
    position: Place,
    token: unknown,
  ) => Promise<SignatureHelp | undefined>;
};

const noEvent = (): FakeDisposable => new FakeDisposable(() => undefined);

class FakeDisposable {
  constructor(readonly dispose: () => void) {}
  static from(...all: { readonly dispose: () => void }[]): FakeDisposable {
    return new FakeDisposable(() => {
      for (const each of all) each.dispose();
    });
  }
}

class FakeUri {
  constructor(
    readonly scheme: string,
    readonly path: string,
  ) {}
  static file(path: string): FakeUri {
    return new FakeUri('file', path);
  }
  static from({ scheme, path }: { scheme: string; path: string }): FakeUri {
    return new FakeUri(scheme, path);
  }
  get fsPath(): string {
    return this.path;
  }
  toString(): string {
    return `${this.scheme}:${this.path}`;
  }
}

class FakeTokenSource {
  readonly #listeners: (() => void)[] = [];
  readonly token = {
    isCancellationRequested: false,
    onCancellationRequested: (listener: () => void): FakeDisposable => {
      this.#listeners.push(listener);
      return noEvent();
    },
  };
  cancel(): void {
    this.token.isCancellationRequested = true;
    for (const listener of this.#listeners) listener();
  }
}

/** Gives every member of an enumeration its own name as the value. */
const names = new Proxy({}, { get: (_, name) => name });
const openDocuments: TextDocument[] = [];
const completions = new Set<CompletionProvider>();
let help: HelpProvider | undefined;
const edited = new Set<(event: { document: unknown }) => void>();
/** VS Code asks for an open list again when a provider comes or goes. */
let changes = 0;

await mock.module('vscode', () => ({
  CancellationTokenSource: FakeTokenSource,
  CompletionItem: class {
    constructor(
      readonly label: string,
      readonly kind: string,
    ) {}
  },
  CompletionItemKind: names,
  CompletionList: class {
    constructor(
      readonly items: readonly CompletionItem[],
      readonly isIncomplete = false,
    ) {}
  },
  CompletionTriggerKind: { Invoke: 0, TriggerCharacter: 1 },
  Disposable: FakeDisposable,
  Location: Object,
  MarkdownString: class {
    constructor(readonly value: string) {}
  },
  ParameterInformation: class {
    constructor(readonly label: readonly [number, number]) {}
  },
  Position: class {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  },
  Range: Object,
  SignatureHelp: Object,
  SignatureInformation: class {
    constructor(readonly label: string) {}
  },
  Uri: FakeUri,
  languages: {
    match: () => 10,
    registerCompletionItemProvider: (
      _: unknown,
      provider: CompletionProvider,
    ) => {
      changes += 1;
      completions.add(provider);
      return new FakeDisposable(() => {
        changes += 1;
        completions.delete(provider);
      });
    },
    registerSignatureHelpProvider: (_: unknown, provider: HelpProvider) => {
      help = provider;
      return noEvent();
    },
  },
  workspace: {
    createFileSystemWatcher: () => ({
      dispose: () => undefined,
      onDidChange: noEvent,
      onDidCreate: noEvent,
      onDidDelete: noEvent,
    }),
    onDidChangeTextDocument: (
      listener: (event: { document: unknown }) => void,
    ) => {
      edited.add(listener);
      return noEvent();
    },
    onDidOpenTextDocument: noEvent,
    textDocuments: openDocuments,
  },
}));

const { registerCompletion } = await import('../src/completion');
const { createNameLookup } = await import('../src/nameLookup');
const { registerSignatureHelp } = await import('../src/signatureHelp');

const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-names-')));
afterAll(() => rm(root, { recursive: true, force: true }));

const appWith = (body: string): string => `namespace shop.app

const LIMIT: u64 = 7

pub fn first(n: u64 = 1) -> u64 { n }
pub fn plus(
    a: u64, // the first, and (best) one
    sep: str = "//",
) -> u64 { a }
pub fn put(m: Map<str, u64>, key: str, size: u64) -> u64 { size }
pub fn draw(min_x: u64 = 0, x: u64 = 0) -> u64 { min_x + x }
pub fn link(a: u64, url: str = "https://x.y", // where, (to)
    z: u64 = 3) -> u64 { a + z }
pub fn wrap(a: str = ", (", b: str = ")") -> str { "$a$b" }
pub trait Priced { fn price(x: Self, rate: u64 = 2) -> u64 { rate } }

pub fn size(count: u64) -> u64 {
${body}
}
`;
await Promise.all(
  Object.entries({
    'package.blood': 'Package { name: "shop" }\n',
    'app.blood': appWith('    0'),
    'model.blood':
      'namespace shop.model\n\npub struct Line { sku: str, qty: u64 }\n@derive(Show)\npub struct Order { note: str }\npub fn Order.brief(o: Order, size: u64) -> u64 { size }\nimpl shop.app.Priced for Order { }\npriv struct Hidden { at: u64 }\n',
    'rules.blood': 'namespace shop.rules\n\npub enum Line { Short, Long }\n',
  }).map(([file, text]) => writeFile(join(root, file), text)),
);

const standard = (name: string, kind: string, signature = ''): BloodSymbol => ({
  name,
  kind,
  file: 'std/x.blood',
  signature,
  doc: '',
});
const LIBRARY = {
  version: '0.0.20',
  symbols: createSymbolTable([
    standard('std.Vec', 'struct'),
    standard('std.Show', 'trait'),
    standard('std.Map', 'struct'),
    standard('std.Map.new', 'fn', 'pub fn std.Map.new<K, V>() -> Map<K, V>'),
    standard('std.text.len', 'fn', 'pub fn std.text.len(s: str) -> u64'),
    standard('std.dbg_site', 'fn'),
  ]),
  read: async () =>
    'namespace std\n\npub fn std.dbg_site(tag: u64) -> u64 = @intrinsic("site")\n\nstruct Map { size: u64 }\n\ntrait Show { fn show(x: Self) -> str }\n',
};

/** What the compiler would answer, and how often it was asked. */
let locals: () => Promise<readonly VisibleLocal[] | undefined>;
let questions = 0;
/** What `blood map` lists of the standard library, once it is done. */
let library: () => Promise<StandardLibrary | undefined>;
const local = (name: string, type = 'u64'): VisibleLocal => ({
  name,
  mode: 'borrow',
  type,
});
const COUNT = [local('count')];
beforeEach(() => {
  locals = () => Promise.resolve(COUNT);
  library = () => Promise.resolve(LIBRARY);
  questions = 0;
  place = { root, version: LIBRARY.version };
});
const TYPES: Readonly<Record<string, string>> = {
  pair: '(u64, std.Map<str, u64>)',
  'pair.1': 'str',
  order: 'shop.model.Order',
  list: 'std.Map<str, u64>',
  line: 'lib.Line',
};
const probe: Partial<TypeProbe> = {
  sourceOf: (document) => readSource(document.getText()),
  localsAt: () => {
    questions += 1;
    return locals();
  },
  expressionType: async (document, end) => {
    const before = document.getText().slice(0, document.offsetAt(end));
    return TYPES[/[\w.]*$/.exec(before)?.[0].replace(/^.*\.\./, '') ?? ''];
  },
  expectedType: () => Promise.resolve(undefined),
};

/** The project that the document belongs to, and the Blood it is for. */
let place = { root, version: LIBRARY.version };
const session: Partial<BloodSession> = {
  get binary() {
    return { path: 'blood', version: place.version };
  },
  rootFor: () => Promise.resolve(place.root),
};
const lookup = createNameLookup(
  session as BloodSession,
  () => library(),
  probe as TypeProbe,
);
registerCompletion(lookup, probe as TypeProbe, () => false);
registerSignatureHelp(lookup, () => false);

const token = new FakeTokenSource().token;

/** A file in the editor. `‸` in a new text is the cursor. */
const openFile = (
  path = join(root, 'app.blood'),
): {
  readonly document: TextDocument;
  readonly write: (text: string) => void;
  readonly ask: (triggerKind?: number) => Promise<List>;
  readonly help: () => Promise<SignatureHelp | undefined>;
} => {
  let text = '';
  let version = 0;
  let cursor: Place = { line: 0, character: 0 };
  const file: Partial<TextDocument> = {
    get version() {
      return version;
    },
    getText: () => text,
    isDirty: true,
    languageId: 'blood',
    offsetAt: ({ line, character }) =>
      text
        .split('\n')
        .slice(0, line)
        .reduce((offset, { length }) => offset + length + 1, character),
    positionAt: (offset) => {
      const lines = text.slice(0, offset).split('\n');
      return {
        line: lines.length - 1,
        character: lines.at(-1)?.length ?? 0,
      } as ReturnType<TextDocument['positionAt']>;
    },
    uri: FakeUri.file(path) as unknown as TextDocument['uri'],
  };
  const document = file as TextDocument;
  openDocuments.splice(0, openDocuments.length, document);
  return {
    document,
    write: (marked) => {
      text = marked.replace('‸', '');
      version += 1;
      cursor = document.positionAt(marked.indexOf('‸'));
      for (const tell of edited) tell({ document });
    },
    ask: async (triggerKind = 0) => {
      const [provider] = completions;
      const found = await provider?.provideCompletionItems(
        document,
        cursor,
        token,
        { triggerKind },
      );
      return found && 'items' in found
        ? found
        : { items: found ?? [], isIncomplete: false };
    },
    help: async () => help?.provideSignatureHelp(document, cursor, token),
  };
};

const labelsOf = ({ items }: List): string[] =>
  items.map(({ label }) =>
    typeof label === 'string'
      ? label
      : `${label.label} ${label.description ?? ''}`,
  );

const labelsIn = async (body: string, triggerKind = 0): Promise<string[]> => {
  const file = openFile();
  file.write(appWith(body));
  return labelsOf(await file.ask(triggerKind));
};

describe('completion offers', () => {
  test('the types of all other namespaces by their full names', async () => {
    const labels = await labelsIn('    let x: L‸');
    expect(labels.filter((label) => label.includes(' '))).toEqual([
      'Line shop.model.Line',
      'Order shop.model.Order',
      'Line shop.rules.Line',
    ]);
  });

  test.each([
    ['in braces in a string', '    let x = "n ${co‸}"'],
    ['in empty braces in a string', '    let x = "n ${‸}"'],
    ['in a string without an end', '    let x = "n ${co‸'],
    ['after a string', '    let x = "n" + co‸'],
    ['at the end of a range', '    for i in 0..co‸ { }'],
    ['at the end of a slice', '    let x = title[..co‸]'],
    ['after a tuple position', '    for i in pair.0..co‸ { }'],
  ])('variables and functions %s', async (_, body) => {
    expect(await labelsIn(body)).toEqual(
      expect.arrayContaining(['count', 'first', 'match']),
    );
  });

  test('only what `$name` in a string can mean', async () => {
    expect(await labelsIn('    let x = "n $‸"')).toEqual(['count', 'LIMIT']);
    expect(await labelsIn('    let x = "n $co‸"')).toEqual(['count', 'LIMIT']);
  });

  test.each([
    ['a string', '"‸"'],
    ['a string of spaces', '" ‸"'],
    ['a string without an end', '"co‸'],
    ['a character', "'‸'"],
    ['an escaped `$`', '"\\${co‸}"'],
    ['a doubled `$`', '"$$co‸"'],
    ['a comment', '3 // co‸'],
    ['a number', '4‸'],
    ['a number with a dot', '4.‸'],
    ['a number after a range', '0..4.‸'],
  ])('nothing in %s', async (_, value) => {
    expect(await labelsIn(`    let x = ${value}`)).toEqual([]);
    expect(questions).toBe(0);
  });

  test('members after a range, and those of tuples', async () => {
    expect(await labelsIn('    for i in 0..std.‸ { }')).toContain('Vec');
    const [left, right] = await labelsIn('    let x = pair.‸');
    expect([left, right]).toEqual(['0', '1']);
    expect(await labelsIn('    let x = pair.1.‸')).toContain('len');
  });

  test('no list by itself after two dots', async () => {
    const pattern = '    let Pair { left, ..‸ } = pair';
    expect(await labelsIn(pattern, 1)).toEqual([]);
    expect(await labelsIn(pattern, 0)).toContain('count');
  });

  test('fields only where one can be named', async () => {
    const value = '    let x = shop.model.Line {';
    expect(await labelsIn(`${value} ‸ }`)).toContain('qty');
    // The braces have no end yet.
    expect(await labelsIn(`${value} sku: "a", q‸`)).toContain('qty');
    expect(await labelsIn(`${value} sku: ‸ }`)).not.toContain('qty');
    expect(await labelsIn(`${value} sku: "\${‸}" }`)).not.toContain('qty');
  });
});

describe('private names', () => {
  const LIB = `namespace lib

pub struct Line { priv left: u64, pub right: u64 }
pub fn Line.sum(l: Line) -> u64 { l.left }
priv fn Line.hidden(l: Line) -> u64 { l.left }
priv fn aid() -> u64 { 2 }
pub enum Shape { Dot, priv Ring(u64), Rect { priv w: u64, h: u64 } }
pub linear enum Token { One, Two(u64) }
`;
  let shared = '';
  beforeAll(async () => {
    shared = await realpath(await mkdtemp(join(tmpdir(), 'blood-private-')));
    const files = {
      'workspace.blood': 'Workspace { members: ["app", "lib"] }\n',
      'app/package.blood':
        'Package { name: "app", deps: [Dep { name: "lib" }] }\n',
      'lib/package.blood': 'Package { name: "lib" }\n',
      'lib/lib.blood': LIB,
    };
    await Promise.all(
      Object.entries(files).map(([file, text]) =>
        Bun.write(join(shared, file), text),
      ),
    );
  });

  afterAll(() => rm(shared, { recursive: true, force: true }));

  /** The labels in a new file, which starts with its namespace. */
  const offeredIn = async (
    [file, namespace, version]: readonly [string, string, string],
    body: string,
  ): Promise<string[]> => {
    place = { root: shared, version };
    const { write, ask } = openFile(join(shared, file));
    write(`namespace ${namespace}\n\nfn f() {\n    ${body}\n}\n`);
    return labelsOf(await ask());
  };
  const PRIVATE = ['left', 'hidden', 'aid', 'Ring', 'Rect', 'One', 'Two'];
  const privateOnes = async (
    ...from: Parameters<typeof offeredIn>
  ): Promise<string[]> =>
    (await offeredIn(from[0], from[1])).filter((label) =>
      PRIVATE.includes(label),
    );

  const APP = ['app/app.blood', 'app'] as const;
  const SAME = ['lib/more.blood', 'lib'] as const;
  const INNER = ['lib/sub.blood', 'lib.sub'] as const;
  const TWIN = ['app/twin.blood', 'lib'] as const;

  // What the three compilers accept of these.
  test.each([
    ['another package', APP, '0.0.22', []],
    ['another package', APP, '0.0.21', ['left']],
    ['another package with the same namespace', TWIN, '0.0.22', []],
    ['another namespace of the package', INNER, '0.0.22', ['left']],
    ['another file of the namespace', SAME, '0.0.22', ['left', 'hidden']],
    ['another file of the namespace', SAME, '0.0.20', ['left']],
  ] as const)(
    'after a value in %s: %#',
    async (_, [file, namespace], version, expected) => {
      const found = await privateOnes([file, namespace, version], 'line.‸');
      expect(found).toEqual([...expected]);
    },
  );

  test('are offered in their namespace alone', async () => {
    const here = [...SAME, '0.0.22'] as const;
    expect(await privateOnes(here, 'let x = a‸')).toEqual(['aid']);
    expect(await privateOnes(here, 'let x = Shape.‸')).toEqual([
      'Ring',
      'Rect',
    ]);
    // Only the file that declares a private name can use the full one.
    expect(await privateOnes(here, 'let x = lib.‸')).toEqual([]);
    const { write, ask } = openFile(join(shared, 'lib/lib.blood'));
    write(`${LIB}fn f() { lib.‸ }\n`);
    expect(labelsOf(await ask())).toContain('aid');

    for (const [file, namespace] of [APP, INNER, TWIN]) {
      const there = [file, namespace, '0.0.22'] as const;
      expect(await privateOnes(there, 'let x = a‸')).toEqual([]);
      expect(await privateOnes(there, 'let x = lib.‸')).toEqual([]);
      expect(await privateOnes(there, 'let x = lib.Shape.‸')).toEqual([]);
      expect(await privateOnes(there, 'let x = lib.Token.‸')).toEqual([]);
    }
  });

  test('keep others from building a type, so no field is offered', async () => {
    const value = 'let x = lib.Line { ‸ }';
    expect(await offeredIn([...SAME, '0.0.22'], value)).toContain('right');
    for (const from of [APP, INNER]) {
      expect(await offeredIn([...from, '0.0.21'], value)).not.toContain(
        'right',
      );
    }
  });
});

/** An answer that comes when the test wants it. */
const answerLater = (): ((
  found: readonly VisibleLocal[] | undefined,
) => Promise<void>) => {
  const later = Promise.withResolvers<readonly VisibleLocal[] | undefined>();
  locals = () => later.promise;
  return async (found) => {
    later.resolve(found);
    await Bun.sleep(1);
  };
};

describe('while the compiler works', () => {
  test('a list has the names that need no compiler, then the variables', async () => {
    const answer = answerLater();
    const file = openFile();
    file.write(appWith('    f‸'));
    const early = await file.ask();
    expect(early.isIncomplete).toBe(true);
    expect(labelsOf(early)).toContain('first');
    expect(labelsOf(early)).not.toContain('found');

    // VS Code asks again for each letter; the compiler has one question.
    file.write(appWith('    fo‸'));
    expect((await file.ask()).isIncomplete).toBe(true);
    const before = changes;
    await answer([...COUNT, local('found')]);
    expect(changes).toBe(before + 1);
    const late = await file.ask();
    expect(late.isIncomplete).toBe(false);
    expect(labelsOf(late)).toEqual(expect.arrayContaining(['found', 'first']));
    expect(questions).toBe(1);
  });

  test('the list on the screen stays unless it lacks a name', async () => {
    const answer = answerLater();
    const file = openFile();
    file.write(appWith('    f‸'));
    await file.ask();
    const before = changes;
    await answer(COUNT);
    expect(changes).toBe(before);
  });

  test('a word that nothing at hand fits waits for the variables', async () => {
    const answer = answerLater();
    const file = openFile();
    file.write(appWith('    xq‸'));
    const list = file.ask();
    await Bun.sleep(150);
    await answer([local('xq_total')]);
    expect(await list).toMatchObject({ isIncomplete: false });
    expect(labelsOf(await list)).toContain('xq_total');
  });

  test('a change in another file makes the answer old', async () => {
    const answer = answerLater();
    const file = openFile();
    file.write(appWith('    f‸'));
    expect((await file.ask()).isIncomplete).toBe(true);
    await answer(COUNT);

    const path = join(root, 'more.blood');
    await writeFile(path, 'namespace shop.app\n\npub fn fresh() { }\n');
    const uri = FakeUri.file(path);
    for (const tell of edited) tell({ document: { languageId: 'blood', uri } });
    expect(labelsOf(await file.ask())).toContain('fresh');
    expect(questions).toBe(2);
    await rm(path);
    for (const tell of edited) tell({ document: { languageId: 'blood', uri } });
  });

  test('variables from further up stay until their block ends', async () => {
    const file = openFile();
    const inBlock = '    if count > 1 {\n        let inner = 2\n';
    file.write(appWith(`${inBlock}        f‸\n    }`));
    locals = () => Promise.resolve([...COUNT, local('inner')]);
    await file.ask();

    const answer = answerLater();
    file.write(appWith(`${inBlock}        first()\n        f‸\n    }`));
    expect(labelsOf(await file.ask())).toContain('inner');
    file.write(appWith(`${inBlock}        first()\n    }\n    f‸`));
    expect(labelsOf(await file.ask())).not.toContain('inner');
    await answer(undefined);
  });
});

/** A library that is listed when the test wants it. */
const listLater = (): ((
  found: StandardLibrary | undefined,
) => Promise<void>) => {
  const later = Promise.withResolvers<StandardLibrary | undefined>();
  library = () => later.promise;
  return async (found) => {
    later.resolve(found);
    await Bun.sleep(5);
  };
};

/** How often a list was renewed, which can take some turns under load. */
const renewedAfter = async (before: number): Promise<number> => {
  const end = Date.now() + 2000;
  while (Date.now() < end) {
    if (changes > before) return changes - before;
    await Bun.sleep(10);
  }
  return 0;
};

/** Whether an answer is there before the library is. */
const isEarly = (answer: Promise<unknown>): Promise<boolean> =>
  Promise.race([answer.then(() => true), Bun.sleep(150).then(() => false)]);

/** The name of what is found at the cursor. */
const findIn = (body: string): Promise<string | undefined> => {
  const file = openFile();
  file.write(appWith(body));
  const offset = appWith(body).indexOf('‸');
  return lookup.answer(file.document, async (context) => {
    const found = await lookup.find(context, offset, token as never);
    return found?.member?.name ?? found?.symbol.name;
  });
};

describe('while the standard library is being listed', () => {
  test('the members of a project type come at once, the others later', async () => {
    const list = listLater();
    const file = openFile();
    file.write(appWith('    order.‸'));
    const early = await file.ask(1);
    expect(early.isIncomplete).toBe(true);
    expect(labelsOf(early)).toEqual(['note', 'brief', 'price', 'clone']);

    const before = changes;
    await list(LIBRARY);
    expect(await renewedAfter(before)).toBe(1);
    const late = await file.ask();
    expect(late.isIncomplete).toBe(false);
    expect(labelsOf(late).toSorted()).toEqual(
      ['note', 'brief', 'price', 'clone', 'show'].toSorted(),
    );
  });

  test('variants and paths of the project need no library', async () => {
    listLater();
    expect(await labelsIn('    let x = shop.rules.Line.‸')).toEqual([
      'Short',
      'Long',
    ]);
    expect(await labelsIn('    let x = shop.model.‸')).toEqual([
      'Line',
      'Order',
    ]);
  });

  test('names, variables and fields come at once, the others later', async () => {
    const list = listLater();
    const file = openFile();
    file.write(appWith('    ‸'));
    const early = await file.ask();
    expect(early.isIncomplete).toBe(true);
    expect(labelsOf(early)).toEqual(
      expect.arrayContaining(['count', 'first', 'match', 'shop']),
    );
    expect(labelsOf(early)).not.toContain('Vec');
    await list(LIBRARY);
    const late = await file.ask();
    expect(late.isIncomplete).toBe(false);
    expect(labelsOf(late)).toEqual(
      expect.arrayContaining(['count', 'first', 'Vec', 'std']),
    );
    listLater();
    const value = '    let x = shop.model.Line { ‸ }';
    expect(await labelsIn(value)).toContain('qty');
  });

  test('fields of a library type are added to the list', async () => {
    const list = listLater();
    const file = openFile();
    file.write(appWith('    let x = Map { s‸ }'));
    const early = await file.ask();
    expect(early.isIncomplete).toBe(true);
    const before = changes;
    await list(LIBRARY);
    expect(await renewedAfter(before)).toBeGreaterThan(0);
    expect(labelsOf(await file.ask())).toContain('size');
  });

  test.each(['    list.‸', '    let x = std.‸', '    zq‸'])(
    'a list waits when the project has nothing for %s',
    async (body) => {
      const list = listLater();
      const file = openFile();
      file.write(appWith(body));
      const answer = file.ask();
      expect(await isEarly(answer)).toBe(false);
      await list(LIBRARY);
      expect((await answer).isIncomplete).toBe(false);
    },
  );

  test('parameters of project functions are shown at once', async () => {
    const list = listLater();
    const file = openFile();
    file.write(appWith('    let x = order.brief(‸)\n    count'));
    expect(await file.help()).toMatchObject({ activeParameter: 1 });

    file.write(appWith('    let x = std.dbg_site(‸)\n    count'));
    const answer = file.help();
    expect(await isEarly(answer)).toBe(false);
    await list(LIBRARY);
    expect((await answer)?.signatures).toHaveLength(1);
  });

  test('only a name that is certain is found at once', async () => {
    const list = listLater();
    expect(await findIn('    f‸irst(1)')).toBe('shop.app.first');
    expect(await findIn('    order.n‸ote')).toBe('note');
    expect(await findIn('    order.b‸rief(1)')).toBe('shop.model.Order.brief');
    // Another trait could have an operation with the same name.
    const operation = findIn('    order.p‸rice(1)');
    const standardName = findIn('    let x: V‸ec<u64> = y');
    const unknown = findIn('    let x: N‸owhere = y');
    const answers = [operation, standardName, unknown];
    expect(await Promise.all(answers.map(isEarly))).toEqual([
      false,
      false,
      false,
    ]);
    await list(LIBRARY);
    expect(await operation).toBe('price');
    expect(await unknown).toBe(undefined);
  });

  test('a library that cannot be listed leaves the names of the project', async () => {
    const list = listLater();
    const file = openFile();
    file.write(appWith('    order.‸'));
    expect((await file.ask()).isIncomplete).toBe(true);
    await list(undefined);
    let last = await file.ask();
    const end = Date.now() + 2000;
    while (last.isIncomplete && Date.now() < end) last = await file.ask();
    expect(last.isIncomplete).toBe(false);
    expect(labelsOf(last)).toContain('note');
  });
});

/** One use of every word that completion offers. */
const EVERY_WORD = `namespace words

@derive(Eq) @repr(C) @align(8)
pub struct Pair { priv left: u64, pub right: u64 }
struct Rule { strict: bool = false, apply: fn(u64) -> u64 }
struct Named { text: str, part: view str }
linear struct Ticket { id: u64 }
enum Side { Left, Right { pub far: bool = true } }
type Port = u16 where self > 0
const LIMIT: u64 = 3
const STRICT: bool = true
const LOOSE: bool =
    false
const LEAST: u64 = if STRICT { 1 } else { 2 }
const NONE: Option<u64> = .None
const HAS: bool = NONE is .Some(_)
const MOST: u64 = match STRICT { true => 1, false => 2 }
const FIRST: u64 = loop { break (1) }
const SAFE: u64 = try { check(1)? } catch { std.NotFound {} => 0 }
const SMALL: u64 = provide { std.mem.Arena } { 1 }

trait Sized { fn size(x: Self) -> u64 }
impl Sized for Pair { fn size(x: Self) -> u64 { x.left } }

shareable extern service Host { fn getpid() -> i32 = "getpid" }
service Clock default Clock.Fixed { fn now() -> u64 }
priv layer Clock.Fixed: Clock { let start: u64 = 1; fn now() -> u64 { start } }
bundle Live = { Clock.Fixed }
service Switch { fn on() -> bool fails { std.NotFound } }
layer Switch.On: Switch { let state: bool = true; defer nothing(); fn on() -> bool fails { std.NotFound } { state } }

@inline @overflow(wrap) fn half(n: u64) -> u64 requires n > 0 { n }
@cold @budget(max_steps: 9) fn nothing() { }
@export("words_one") @target(os = "linux", os = "macos") fn one() -> u32 { 1 }
fn text(x: Named) -> view str from x { x.text }

fn twice(apply: fn(u64) -> u64, n: u64) -> u64 { apply(apply(n)) }
fn code(mut b: std.meta.Builder) -> std.meta.Expr { quote { 1u64 } }

fn check(n: u64) -> u64 fails { std.NotFound } {
    if n == 0 { fail std.NotFound {} } else { return n }
}

fn add(mut to: u64, move text: str) { to = to + text.len() }

fn run(o: Option<u64>) -> u64 needs { std.tasks.Tasks } fails { std.tasks.Timeout } {
    let sum: u64 = 0
    defer nothing()
    errdefer nothing()
    add(mut sum, move "a".clone())
    for i in 0..9 { assert i < 9 }
    while sum < 5 { if sum == 3 { continue }; sum = sum + 1; if false { break } }
    loop { break () }
    let found = match o { .Some(v) => v, .None => 0 }
    let safe = try { check(found)? } catch { std.NotFound {} => 0 }
    if o is .Some(v) && true { sum = sum + v }
    let (a, b) = all { 1u64, 2u64 }
    let c = race { a, b } + race_ok { a, b } + with_timeout(std.time.seconds(1)) { a }
    let d = scope { let h = fork { 1u64 }; h.join_ok() + provide { Clock.Fixed } { Clock.now() } }
    c + d + safe
}

@skip("later") @timeout(ms: 50) @tag("slow") test "a clock" provide { Clock.Fixed } { assert Clock.now() == 1 }
@trials(20) @seed(4) prop "small" (n: u64) where n < 5 { assert n < 5 }
`;

/** The words in the lexer of Blood 0.0.20, without those that it refuses. */
const LANGUAGE = new Set(
  `Self all assert break bundle catch const continue default defer else enum
  errdefer extern fail fails false fn for fork from if impl in is layer let
  linear loop match move mut namespace needs priv prop provide pub quote race
  race_ok requires return scope self service shareable struct test trait true
  try type view where while with_timeout`.split(/\s+/),
);

const installed = await findBinary('');
const binary = installed._tag === 'Found' ? installed.binary : undefined;

describe('the words of the language', () => {
  const source = readSource(EVERY_WORD);
  const used = [...source.code.matchAll(/(?<![\w.@])[A-Za-z_]+/g)].map(
    ({ 0: word, index }) => ({
      word,
      offered: keywordsAt(placeAt(source, index)),
    }),
  );

  test('are offered where they can be used, and no others', () => {
    expect(
      used.flatMap(({ word, offered }) =>
        LANGUAGE.has(word) && !offered.includes(word) ? [word] : [],
      ),
    ).toEqual([]);
    const all = new Set(used.flatMap(({ offered }) => offered));
    expect([...all].toSorted()).toEqual([...LANGUAGE].toSorted());
    const words = new Set(used.map(({ word }) => word));
    expect([...LANGUAGE].filter((word) => !words.has(word))).toEqual([]);
    const attributes = [...source.code.matchAll(/@(\w+)/g)];
    expect(attributes.map(([, name]) => name).toSorted()).toEqual([
      ...ATTRIBUTES,
    ]);
  });

  test.each([
    ['the default of a field', 'pub struct Opt { on: bool = ‸ }', 'true'],
    ['a field', 'pub struct Opt { on: bool = false, f: ‸ }', 'fn'],
    ['a parameter', 'pub fn zed(f: ‸) -> u64 { 0 }', 'fn'],
    ['a result', 'pub fn zed() -> ‸ { 0 }', 'fn'],
    ['a constant', 'const DEBUG: bool = ‸', 'if'],
    ['a layer', 'layer C.F: C { let on: bool = tr‸; fn a() { } }', 'true'],
  ])('start the value or type of %s', async (_, code, word) => {
    const file = openFile();
    file.write(`${appWith('    0')}\n${code}\n`);
    const labels = labelsOf(await file.ask());
    expect(labels).toContain(word);
    expect(labels).not.toContain('pub');
  });

  test('start a member after the value of another one', async () => {
    const file = openFile();
    const code = 'pub struct Opt {\n    on: bool = false\n    ‸\n}';
    file.write(`${appWith('    0')}\n${code}\n`);
    const labels = labelsOf(await file.ask());
    expect(labels).toContain('pub');
    expect(labels).not.toContain('true');
  });

  test.each([
    ['test', 'pub struct Pair { left: u64 }\n  test "a" {'],
    ['function', 'const LEAST: u64 = 1\n  fn g(n: u64) -> u64 {'],
  ])('and variables are offered in an indented %s', async (_, start) => {
    const file = openFile();
    file.write(`${appWith('    0')}\n${start}\n    ‸\n    0\n  }\n`);
    expect(labelsOf(await file.ask())).toEqual(
      expect.arrayContaining(['count', 'assert', 'let', 'return']),
    );
  });

  test('start declarations only outside functions', async () => {
    const file = openFile();
    file.write(`${appWith('    0')}\nde‸`);
    const outside = labelsOf(await file.ask());
    expect(outside).toEqual(expect.arrayContaining(['layer', 'type', 'prop']));
    expect(outside).not.toContain('defer');
    const inside = await labelsIn('    de‸');
    expect(inside).toEqual(expect.arrayContaining(['defer', 'errdefer']));
    expect(inside).not.toContain('layer');
  });

  test('are only attributes after `@`', async () => {
    const file = openFile();
    file.write(`${appWith('    0')}\n@‸\nfn z() { }\n`);
    const labels = labelsOf(await file.ask());
    expect(labels.toSorted()).toEqual(
      [...ATTRIBUTES, 'std', 'shop'].toSorted(),
    );
  });

  test.skipIf(!binary)(
    'are accepted by an installed blood',
    async () => {
      if (!binary) return;
      const cwd = await realpath(await mkdtemp(join(tmpdir(), 'blood-words-')));
      await writeFile(
        join(cwd, 'package.blood'),
        'Package { name: "words" }\n',
      );
      await writeFile(join(cwd, 'words.blood'), EVERY_WORD);
      const result = await runProcess(binary.path, ['check', '--no-color'], {
        cwd,
        timeoutMs: 60_000,
      });
      await rm(cwd, { recursive: true, force: true });
      expect(result).toMatchObject({ _tag: 'Exited', code: 0 });
    },
    70_000,
  );
});

test.each([
  ['first(‸)', 'pub fn first([n: u64 = 1]) -> u64'],
  ['plus(1, ‸)', 'pub fn plus(a: u64, [sep: str = "//"]) -> u64'],
  ['plus(1, ‸', 'pub fn plus(a: u64, [sep: str = "//"]) -> u64'],
  [
    'put(Map.new<str, u64>(), ‸)',
    'pub fn put(m: Map<str, u64>, [key: str], size: u64) -> u64',
  ],
  ['Priced.price(‸)', 'fn price([x: Self], rate: u64 = 2) -> u64'],
  ['std.dbg_site(‸)', 'pub fn std.dbg_site([tag: u64]) -> u64'],
  // The text of the second parameter is also a part of the first one.
  ['draw(1, ‸)', 'pub fn draw(min_x: u64 = 0, [x: u64 = 0]) -> u64'],
  [
    'link(1, "a", ‸)',
    'pub fn link(a: u64, url: str = "https://x.y", [z: u64 = 3]) -> u64',
  ],
  ['wrap("a", ‸)', 'pub fn wrap(a: str = ", (", [b: str = ")"]) -> str'],
])('parameters are shown for %s', async (call, expected) => {
  const file = openFile();
  file.write(appWith(`    let x = ${call}\n    count`));
  const found = await file.help();
  const [signature] = found?.signatures ?? [];
  const label = signature?.label ?? '';
  const active = signature?.parameters[found?.activeParameter ?? -1]?.label;
  const [start = 0, end = 0] = typeof active === 'string' ? [] : (active ?? []);
  expect(
    `${label.slice(0, start)}[${label.slice(start, end)}]${label.slice(end)}`,
  ).toBe(expected);
});
