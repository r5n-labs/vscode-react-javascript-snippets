import { expect, mock, test } from 'bun:test';

import { scanSymbols } from '../src/projectSymbols';
import type {
  Checked,
  Definition,
  Meaning,
  RenameResult,
  RenameTarget,
} from '../src/rename';
import {
  createSymbolTable,
  findDeclaration,
  findMembers,
  lastPart,
} from '../src/symbols';
import { readSource } from '../src/typedHoles';

// Only the registration uses values of VS Code.
void mock.module('vscode', () => ({}));
const {
  applyEdits,
  originalOffset,
  parseCheck,
  parseDefinitions,
  renameSymbol,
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
const same: Meaning = { definitions: [], users: [] };

/** The compiler's own words for each check, then what the copies mean. */
const rename = async (
  project: Project,
  path: string,
  newName: string,
  {
    checks = [passed, passed, passed],
    meanings = [same, same],
    uses = [],
  }: {
    checks?: readonly (Checked | readonly string[])[];
    meanings?: readonly Meaning[];
    uses?: readonly { file: string; start: number }[];
  } = {},
): Promise<{ result: RenameResult; texts: Project; checked: Project[] }> => {
  const checked: Project[] = [];
  const answers = [...meanings];
  const result = await renameSymbol(targetIn(project, path), newName, {
    ...readProject(project),
    uses,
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

test('tells which derived traits write the name of a field', async () => {
  const project = {
    'main.blood':
      'namespace shop\n\n@derive(std.Eq, std.Json)\nstruct Line { count: u64 }\n',
  };
  const field = await rename(project, 'shop.Line#count', 'amount');
  expect(field.result).toMatchObject({ changedOutput: ['Json'] });
  const type = await rename(project, 'shop.Line', 'Row');
  expect(type.result).toMatchObject({ changedOutput: [] });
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
  expect(parseDefinitions('{"ok":true,"name":"a.b","hash":"h"}')).toEqual([
    { ok: true, name: 'a.b', hash: 'h', file: '' } as Definition,
  ]);
});

test('says why blood could not check at all', () => {
  expect(parseCheck('', 'error: no such toolchain\nmore')).toEqual({
    _tag: 'Failed',
    message: 'error: no such toolchain',
  });
});
