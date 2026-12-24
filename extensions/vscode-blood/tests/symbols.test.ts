import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { joinSources } from '../src/standardLibrary';
import { createProjectReader, scanSymbols } from '../src/projectSymbols';
import {
  createSymbolTable,
  derivedTraits,
  docAbove,
  findDeclaration,
  findDeclarations,
  findMembers,
  isMethodOf,
  joinTables,
  memberText,
  ownersOf,
  parametersOf,
  parentOf,
  parseSymbols,
  readImpl,
  resolvePath,
  type BloodSymbol,
} from '../src/symbols';
import { readSource } from '../src/typedHoles';

const MODEL = readSource(`namespace shop.model

/// One line of an order.
@derive(Copy, std.Eq)
pub struct Line {
    /// How many pieces.
    count: u64,
    priv price: u64,
}

pub enum State { Open, Paid { at: u64 }, Sent(str) }

pub trait Priced {
    fn price(x: Self) -> u64
    fn label(x: Self) -> str { "price" }
}

impl Priced for Line {
    fn price(x: Line) -> u64 { x.count * x.price }
}

pub fn Line.total(line: Line, rate: u64) -> u64 { line.count * rate }
fn Vec.sum(xs: Vec<u64>) -> u64 { 0 }
const LIMIT: u64 = 9
`);

const symbol = (name: string, kind: string, signature = ''): BloodSymbol => ({
  name,
  kind,
  file: 'std/x.blood',
  signature,
  doc: '',
});

const project = createSymbolTable(scanSymbols(MODEL, 'model.blood'));
const table = joinTables(
  project,
  createSymbolTable([
    symbol('std.Vec', 'struct'),
    symbol('std.Vec.push', 'fn'),
    symbol('std.Option', 'enum'),
    symbol('std.text.split', 'fn'),
    symbol('std.u64.MAX', 'const'),
  ]),
);

const membersOf = (name: string): string[] => {
  const found = findDeclaration(MODEL, name);
  return found
    ? findMembers(MODEL, found).map(({ kind, name: own, doc }) =>
        `${kind} ${own} ${doc}`.trim(),
      )
    : [];
};

describe('declarations in the text of a file', () => {
  test('a public impl gives its type the operations too', () => {
    const source = readSource(
      'namespace a\npub impl Loud for Dog { fn shout(x: Dog) {} }\n',
    );
    const [impl] = scanSymbols(source, 'a.blood');
    expect(readImpl(impl?.signature ?? '')).toEqual({
      trait: 'Loud',
      type: 'Dog',
    });
  });

  test('the text of a field names its type behind the modifiers', () => {
    const source = readSource('pub struct Line { pub count: u64, r#fn: str }');
    const line = findDeclaration(source, 'Line');
    const texts = line
      ? findMembers(source, line).map((member) => memberText('Line', member))
      : [];
    expect(texts).toEqual(['pub Line.count: u64', 'Line.r#fn: str']);
  });

  test('have their full names and leave out what belongs to an impl', () => {
    expect(findDeclarations(MODEL).map(({ fullName }) => fullName)).toEqual([
      'shop.model.Line',
      'shop.model.State',
      'shop.model.Priced',
      'shop.model.Line.total',
      'shop.model.Vec.sum',
      'shop.model.LIMIT',
    ]);
  });

  test('list fields, variants and operations', () => {
    expect(membersOf('shop.model.Line')).toEqual([
      'field count How many pieces.',
      'field price',
    ]);
    expect(membersOf('shop.model.State')).toEqual([
      'variant Open',
      'variant Paid',
      'variant Sent',
    ]);
    expect(membersOf('shop.model.State.Paid')).toEqual(['field at']);
    expect(membersOf('shop.model.Priced')).toEqual([
      'operation price',
      'operation label',
    ]);
  });

  // What blood 0.0.20 calls them in `blood map`.
  test.each([
    [
      'after a `type` or a function without a body',
      'namespace shop\n\npub type Id = u64\n\npub struct Line { n: u64 }\n\npub fn swap(mut a: u64, mut b: u64) = @intrinsic("swap")\n\nfn half(n: u64) -> u64 { n / 2 }\n',
      ['shop.Id', 'shop.Line', 'shop.swap', 'shop.half'],
    ],
    [
      'with the full name of a type from another namespace',
      'namespace zoo.age\n\npub fn zoo.core.Cat.years(c: zoo.core.Cat) -> u64 { c.age }\npub fn Cat.days(c: zoo.core.Cat) -> u64 { c.age }\n',
      ['zoo.core.Cat.years', 'zoo.age.Cat.days'],
    ],
    [
      'of a type with a lower-case name',
      'namespace shop\n\nstruct small { n: u64 }\nfn small.get(s: small) -> u64 { s.n }\n',
      ['shop.small', 'shop.small.get'],
    ],
    [
      'without a namespace',
      'struct Cart { n: u64 }\nfn Cart.twice(c: Cart) -> u64 { c.n * 2 }\n',
      ['Cart', 'Cart.twice'],
    ],
  ])('are found %s', (_, text, names) => {
    const found = findDeclarations(readSource(text));
    expect(found.map(({ fullName }) => fullName)).toEqual(names);
  });

  test('know the comment and the derived traits above them', () => {
    const line = findDeclaration(MODEL, 'shop.model.Line');
    expect(line && docAbove(MODEL.text, line.start)).toBe(
      'One line of an order.',
    );
    expect(line && derivedTraits(MODEL, line)).toEqual(['Copy', 'std.Eq']);
  });
});

const meaning = (path: string, namespace = 'shop.model'): string => {
  const target = resolvePath(path, namespace, table);
  if (!target) return 'unknown';
  return target._tag === 'Symbol'
    ? target.symbol.name
    : `${target.owner.name}#${target.member}`;
};

describe('a path', () => {
  test('is looked up in the namespace, then in full, then in the prelude', () => {
    expect(meaning('Line.total')).toBe('shop.model.Line.total');
    expect(meaning('shop.model.Line', 'app')).toBe('shop.model.Line');
    expect(meaning('model.Line', 'shop')).toBe('shop.model.Line');
    expect(meaning('Vec.push')).toBe('std.Vec.push');
    expect(meaning('u64.MAX')).toBe('std.u64.MAX');
    expect(meaning('str.split')).toBe('std.text.split');
  });

  test('is never looked up in the namespace above', () => {
    expect(meaning('Line', 'shop')).toBe('unknown');
    expect(meaning('model.Line', 'shop.app')).toBe('unknown');
  });

  test('can end with a member of a type', () => {
    expect(meaning('State.Paid')).toBe('shop.model.State#Paid');
    expect(meaning('LIMIT.x')).toBe('unknown');
  });
});

test('methods of a type are the functions that take it first', () => {
  const total = project.get('shop.model.Line.total');
  expect(total && isMethodOf(total, 'shop.model.Line')).toBe(true);
  const create = symbol(
    'std.Vec.new',
    'fn',
    'pub fn std.Vec.new<T>() -> Vec<T>',
  );
  expect(isMethodOf(create, 'std.Vec')).toBe(false);
  const split = symbol('std.text.split', 'fn', 'pub fn std.text.split(s: str)');
  expect(isMethodOf(split, 'std.text')).toBe(true);

  expect(ownersOf('view str')).toEqual(['std.text']);
  expect(ownersOf('[u8]')).toEqual(['std.bytes', 'std.slice']);
  expect(ownersOf('shop.model.Pair<u64, str>')).toEqual(['shop.model.Pair']);
  // Without a namespace a type has no dot either.
  expect(ownersOf('Cart')).toEqual(['Cart']);
  expect(ownersOf('std.Vec<u8> -> bool')).toEqual([]);
});

test('parameters can have commas and brackets inside', () => {
  expect(
    parametersOf(
      'pub fn std.Vec.fold<T: (Eq), B>(xs: Vec<(T, B)>, f: fn(B, T) -> B, move b: B) -> B',
    ),
  ).toEqual(['xs: Vec<(T, B)>', 'f: fn(B, T) -> B', 'move b: B']);
  expect(parametersOf('fn main() -> u8')).toEqual([]);
  expect(
    parametersOf('fn f(on: |A, Vec<B>| -> u64, n: u64 = 1 | 2, m: u64)'),
  ).toEqual(['on: |A, Vec<B>| -> u64', 'n: u64 = 1 | 2', 'm: u64']);
});

test('the name of an impl tells the namespace of its short names', () => {
  // The second row is from `blood map --json` of 0.0.20.
  const [own] = scanSymbols(
    readSource('namespace shop.model\n\nimpl Priced for Line {\n}\n'),
    'model.blood',
  );
  const [listed] =
    parseSymbols(
      '[{"name":"std.crypto.Wipe_for_Blake2b","kind":"impl","file":"std/crypto/blake2b.blood","sig":"impl Wipe for std.crypto.Blake2b"}]',
    ) ?? [];
  expect(own && [parentOf(own.name), readImpl(own.signature)]).toEqual([
    'shop.model',
    { trait: 'Priced', type: 'Line' },
  ]);
  expect(listed && [parentOf(listed.name), readImpl(listed.signature)]).toEqual(
    ['std.crypto', { trait: 'Wipe', type: 'std.crypto.Blake2b' }],
  );
});

describe('the packages of a workspace', () => {
  let root = '';

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'blood-packages-'));
    const files = {
      'workspace.blood': 'Workspace { members: ["one", "two"] }\n',
      'one/package.blood': 'Package { name: "one" }\n',
      'one/tools.blood':
        'namespace tools\n\npriv fn aid(n: u64) -> u64 { n }\n',
      'two/package.blood': 'Package { name: "two" }\n',
      'two/tools.blood':
        'namespace tools\n\npriv fn aid(s: str) -> str { s }\npub fn open() -> u64 { 1 }\n',
    };
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  test('each see their own private name', async () => {
    const found = await createProjectReader(root, () => undefined)();
    const seenIn = (file: string): (string | undefined)[] =>
      ['tools.aid', 'tools.open'].map(
        (name) => found?.tableFor(file).get(name)?.file,
      );
    // Files of a project have the names that blood gives them, on Windows too.
    expect(seenIn('one/tools.blood')).toEqual([
      'one/tools.blood',
      'two/tools.blood',
    ]);
    expect(seenIn('two/tools.blood')).toEqual([
      'two/tools.blood',
      'two/tools.blood',
    ]);
  });
});

const item = (name: string, text: string): object => ({
  name,
  hash: '0a',
  file: 'std/vec.blood',
  text,
});

// Rows and items of blood 0.0.20, shortened.
test('the library is read from the lists of the compiler', () => {
  expect(
    parseSymbols(
      '[{"name":"std.Vec","kind":"struct","file":"std/vec.blood","sig":"pub struct std.Vec<T>"}]',
    ),
  ).toEqual([
    {
      name: 'std.Vec',
      kind: 'struct',
      file: 'std/vec.blood',
      signature: 'pub struct std.Vec<T>',
      doc: '',
    },
  ]);
  expect(parseSymbols('{"ok":false,"error":"workspace_refused"}')).toBe(
    undefined,
  );

  const files = joinSources(
    JSON.stringify({
      items: [
        item(
          'std.Vec',
          'namespace std;\n@prelude\npub struct std.Vec<T> {\n    items: buf<T>,\n}',
        ),
        item(
          'std.Vec.len',
          'namespace std;\npub fn std.Vec.len<T>(v: Vec<T>) -> u64 { v.items.len }',
        ),
      ],
    }),
    '0.0.20',
  );
  const vec = readSource(files?.get('std/vec.blood') ?? '');
  expect(vec.text.match(/^namespace std$/gm)).toHaveLength(1);
  expect(findDeclarations(vec).map(({ fullName }) => fullName)).toEqual([
    'std.Vec',
    'std.Vec.len',
  ]);
});

test('a keyword in a namespace has its `r#` only in the source', () => {
  const source = readSource(
    'namespace raw.r#loop\n\npub fn r#test() -> u8 { 1 }\n',
  );
  expect(findDeclarations(source).map(({ fullName }) => fullName)).toEqual([
    'raw.loop.test',
  ]);
});
