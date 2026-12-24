import { describe, expect, test } from 'bun:test';

import { explainNumber, generateFixes, type KnownNames } from '../src/generate';
import { scanSymbols } from '../src/projectSymbols';
import { createSymbolTable, findDeclaration } from '../src/symbols';
import { applyEdits, readSource } from '../src/typedHoles';
import { namespaceAt } from '../src/typeText';

/** The names in some files, as the extension reads them from a project. */
const namesIn = (
  texts: readonly string[],
  matchedType?: string,
  packages: readonly string[] = [],
): KnownNames => {
  const files = texts.map((text, index) => ({
    file: `${index}.blood`,
    source: readSource(text),
  }));
  return {
    table: createSymbolTable(
      files.flatMap(({ file, source }) => scanSymbols(source, file)),
    ),
    viewer: {
      file: '0.blood',
      version: '0.0.22',
      packageOf: (file) => packages[Number.parseInt(file, 10)] ?? '.',
    },
    open: ({ name, file }) => {
      const source = files.find((item) => item.file === file)?.source;
      const declaration = source && findDeclaration(source, name);
      return Promise.resolve(declaration && { source, declaration });
    },
    matchedType: () => Promise.resolve(matchedType),
  };
};

type Problem = {
  readonly text: string;
  readonly code: string;
  readonly message: string;
  /** What blood marks. */
  readonly marked: string;
  readonly others?: readonly string[];
  readonly matchedType?: string;
  /** The packages of the files; without them there is only one. */
  readonly packages?: readonly string[];
};

const locate = ({ text, code, message, marked }: Problem) => {
  const start = text.indexOf(marked);
  const source = readSource(text);
  return {
    source,
    error: {
      code,
      message,
      range: { start, end: start + marked.length },
      namespace: namespaceAt(source.code, start),
      related: [],
    },
  };
};

/** The titles of the fixes, each with the text that it gives. */
const fix = async (
  problem: Problem,
): Promise<{ readonly title: string; readonly text: string }[]> => {
  const { source, error } = locate(problem);
  const { text, others = [], matchedType, packages } = problem;
  const fixes = await generateFixes(source, error, () =>
    Promise.resolve(namesIn([text, ...others], matchedType, packages)),
  );
  return fixes.map(({ title, edits }) => ({
    title,
    text: applyEdits(text, edits),
  }));
};

const fixedText = async (problem: Problem): Promise<string | undefined> =>
  (await fix(problem))[0]?.text;

const unmatched = (
  text: string,
  missing: string,
  more: Partial<Problem> = {},
): Problem => ({
  text,
  code: 'non_exhaustive_match',
  message: `no arm matches ${missing}; add an arm for each, or a \`_ =>\` arm`,
  marked: 'match',
  ...more,
});

describe('missing arms', () => {
  test('bind what each variant holds and keep the comments', async () => {
    const start = `namespace app
enum Shape { Dot, Circle(i64), Table(Map<str, u64>, u64), Rect { w: Map<str, i64>, r#type: i64 }, Named { label: str } }
fn size(s: Shape) -> i64 {
    match s {
        .Dot => 0 // nothing
        // more to come
`;
    const [found] = await fix(
      unmatched(`${start}    }\n}\n`, '`Circle`, `Table`, `Rect`, `Named`'),
    );
    expect(found?.title).toContain('`$todo` holes to fill in');
    expect(found?.text).toBe(
      `${start.replace('=> 0 ', '=> 0, ')}        .Circle(value) => $todo1,
        .Table(value1, value2) => $todo2,
        .Rect { w, r#type } => $todo3,
        .Named(value) => $todo4,
    }
}
`,
    );
  });

  test('stay on the line of the others and are written like them', async () => {
    const text =
      'namespace app\nenum Door { Open, Shut }\nfn f(d: Door) -> u64 { match d { Door.Open => $todo1 } }\n';
    expect(await fixedText(unmatched(text, '`Shut`'))).toContain(
      'match d { Door.Open => $todo1, Door.Shut => $todo2 }',
    );
    const flag =
      'namespace app\nfn f(b: bool) -> u64 { match b { true => 1, } }\n';
    expect(await fixedText(unmatched(flag, '`false`'))).toContain(
      'match b { true => 1, false => $todo1 }',
    );
  });

  test('ask for the type only when enums have the same variants', async () => {
    const text = `namespace app
enum Door { Open, Shut }
enum Gate { Open, Shut(u64, str) }
fn f(d: Gate) -> u64 { match d { .Open => 1 } }
`;
    const problem = unmatched(text, '`Shut`');
    expect(await fix(problem)).toEqual([]);
    expect(await fixedText({ ...problem, matchedType: 'app.Gate' })).toContain(
      '.Shut(value1, value2) => $todo1',
    );
  });

  test('are not written into the braces of the matched value', async () => {
    const text = `namespace app
enum Door { Open, Shut }
fn f(d: Door) -> u64 { match { g { x => x } } { .Open => 1 } }
`;
    expect(await fix(unmatched(text, '`Shut`'))).toEqual([]);
  });
});

const SEALED = `namespace lib
pub struct Conf { pub a: u64, priv b: u64 }
pub enum Shape { Dot, priv Ring(u64), Rect { priv w: u64, h: u64 }, Line(u64) }
pub linear enum Token { One, Two(u64) }
`;

describe('what is private in another namespace', () => {
  test('gets one arm for all of it', async () => {
    const problem = unmatched(
      'namespace app\nfn f(s: lib.Shape) -> u64 { match s { .Dot => 1 } }\n',
      '`Ring`, `Rect`, `Line`',
      { others: [SEALED] },
    );
    const [found] = await fix(problem);
    expect(found?.text).toContain(
      'match s { .Dot => 1, .Line(value) => $todo1, _ => $todo2 }',
    );
    expect(found?.title).toBe('Add 2 arms with `$todo` holes to fill in');
    // The same namespace can name all of them, but not in another package.
    const inside = {
      ...problem,
      text: problem.text.replace('namespace app', 'namespace lib'),
    };
    expect(await fixedText(inside)).toContain('.Ring(value) => $todo1');
    expect(await fixedText({ ...inside, packages: ['app', 'lib'] })).toContain(
      '_ => $todo2',
    );
  });

  test('gets no arm in a linear type, which takes none', async () => {
    const problem = unmatched(
      'namespace app\nfn f(move t: lib.Token) -> u64 { match move t { .One => 1 } }\n',
      '`Two`',
      { others: [SEALED] },
    );
    expect(await fix(problem)).toEqual([]);
  });

  test.each([
    ['lib.Conf { a: 1 }', 'b'],
    ['lib.Conf {}', 'a'],
    ['lib.Shape.Rect { h: 1 }', 'w'],
    ['.Rect { h: 1 }', 'w'],
  ])('gets no fields: %s', async (value, name) => {
    const problem = {
      text: `namespace app\nfn f() { g(${value}) }\n`,
      code: 'missing_struct_field',
      message: `The field \`${name}\` is missing: write it, or give it a default.`,
      marked: value,
      others: [SEALED],
    };
    expect(await fix(problem)).toEqual([]);
    const text = problem.text.replace('namespace app', 'namespace lib');
    expect(await fixedText({ ...problem, text })).toContain(`${name}: $todo1`);
  });
});

const layerWith = (body: string): Problem => ({
  text: `namespace app
service Repo {
    fn load(id: u64) -> str
    fn save(id: u64)
    fn size() -> u64 { 0 }
    fn drop(id: u64)
}
layer Repo.Memory: Repo {
${body}}
`,
  code: 'layer_service_mismatch',
  message:
    'layer is missing required op `save` of service `app.Repo`\nhint: implement it',
  marked: 'layer Repo.Memory',
});

describe('missing operations', () => {
  const TRAIT = `namespace lib
struct Thing { id: u64 }
trait Make<K, V: Clone> {
    /// Makes it.
    fn make(s: Self, key: K, more: Map<K, V>, count: u64 = 3) -> Thing
        fails { Gone }
    fn plain(s: Self) -> u64 { 1 }
    fn list(s: Self,
            all: Vec<Thing>, f: K -> V) -> Map<str, Thing>;
}
`;

  test('have the types that the implementation gives them', async () => {
    const text = `namespace app
struct Own { id: u64 }
impl lib.Make<Map<str, u64>, Own> for Own {}
`;
    expect(
      await fixedText({
        text,
        code: 'type_mismatch',
        message:
          'impl is missing required methods `make`, `list` of trait `lib.Make`',
        marked: 'impl lib.Make<Map<str, u64>, Own> for Own',
        others: [TRAIT],
      }),
    ).toBe(
      text.replace(
        '{}\n',
        `{
    fn make(s: Self, key: Map<str, u64>, more: Map<Map<str, u64>, Own>, count: u64) -> lib.Thing fails { Gone } { $todo1 }
    fn list(s: Self, all: Vec<lib.Thing>, f: Map<str, u64> -> Own) -> Map<str, lib.Thing> { $todo2 }
}
`,
      ),
    );
  });

  test('are all added to a layer, for which blood names only one', async () => {
    const written = '    fn load(id: u64) -> str { "}" }\n';
    expect(await fixedText(layerWith(written))).toContain(
      `${written}    fn save(id: u64) { $todo1 }\n    fn drop(id: u64) { $todo2 }\n}\n`,
    );
    // Nothing can stand after the `..`.
    expect(await fix(layerWith(`${written}    ..\n`))).toEqual([]);
  });

  test('leave out `from`, which only the declaration can have', async () => {
    const trait = `namespace lib
trait Make {
    fn empty() -> Self from {};
    fn pick(s: str, from: |str| -> str from { s }) -> str
        from { s }
        fails { Gone }
}
`;
    const text =
      'namespace app\nstruct Own { id: u64 }\nimpl lib.Make for Own {}\n';
    expect(
      await fixedText({
        text,
        code: 'type_mismatch',
        message:
          'impl is missing required methods `empty`, `pick` of trait `lib.Make`',
        marked: 'impl lib.Make for Own',
        others: [trait],
      }),
    ).toBe(
      text.replace(
        '{}\n',
        `{
    fn empty() -> Self { $todo1 }
    fn pick(s: str, from: |str| -> str from { s }) -> str fails { Gone } { $todo2 }
}
`,
      ),
    );
    const service = {
      ...layerWith(''),
      text: `namespace app
service Repo { fn save(s: str) -> str from { s } }
layer Repo.Memory: Repo {}
`,
    };
    expect(await fixedText(service)).toContain(
      'Repo {\n    fn save(s: str) -> str { $todo1 }\n}',
    );
  });
});

const literalWithout = (value: string, name: string): Problem => ({
  text: `namespace app
struct Conf { m: Map<str, u64>, n: Map<str, u64> = Map.new(), last: str, r#type: u64 }
enum Shape { Rect { w: u64, h: u64, d: u64 } }
fn f(last: str) { g(${value}) }
`,
  code: 'missing_struct_field',
  message: `The field \`${name}\` is missing: write it, or give it a default.`,
  marked: value,
});

describe('missing fields', () => {
  test.each([
    ['Conf {}', 'm', 'Conf { m: $todo1, last: $todo2, r#type: $todo3 }'],
    ['Conf { last }', 'm', 'Conf { last, m: $todo1, r#type: $todo2 }'],
    [
      'Conf {\n        last: "}" // text\n    }',
      'm',
      'Conf {\n        last: "}", // text\n        m: $todo1,\n        r#type: $todo2,\n    }',
    ],
    ['Shape.Rect { w: 1 }', 'h', 'Shape.Rect { w: 1, h: $todo1, d: $todo2 }'],
    // Only blood knows this type, and it names one field at a time.
    ['.Rect { w: 1 }', 'h', '.Rect { w: 1, h: $todo1 }'],
  ])('%s', async (value, name, expected) => {
    expect(await fixedText(literalWithout(value, name))).toContain(
      `g(${expected})`,
    );
  });
});

describe('numbers without a type', () => {
  const OPEN =
    'type variable ?1 is still open here; its type came from the parameter 0: annotate that type';
  const OPERANDS =
    'the literal has no type from its slot: annotate the binding, field, or parameter with a type that fits every operand';
  const LIST =
    "found `?0`; this expression's type is still open — annotate the binding or the argument";

  test.each([
    ['untyped_literal', OPEN, 'let n = |5|', ['5u64', '5i64']],
    ['untyped_literal', OPEN, 'let n = |-5|', ['-5i64']],
    ['untyped_literal', OPEN, 'let n = |1.5|', ['1.5f64']],
    ['untyped_literal', OPEN, 'let n = |1e300|', ['1e300f64']],
    [
      'untyped_literal',
      OPEN,
      'let n = |0xff_fe|',
      ['0xff_feu64', '0xff_fei64'],
    ],
    ['untyped_literal', OPEN, 'let n = |(7)|', ['(7u64)', '(7i64)']],
    [
      'untyped_literal',
      OPEN,
      'let n = |9223372036854775808|',
      ['9223372036854775808u64'],
    ],
    ['untyped_literal', OPEN, "let c = |'a'|", []],
    ['untyped_literal', OPERANDS, 'let n = -1; assert n == |5|', ['5i64']],
    ['untyped_literal', OPERANDS, 'assert k - 1 == |5|', ['5u64', '5i64']],
    ['type_mismatch', LIST, 'let n = [|1|, 2]', ['1u64', '1i64']],
    ['type_mismatch', LIST, 'let n = [|1|, -2]', ['1i64']],
    ['type_mismatch', LIST, 'let n = [|1|, 2u32]', []],
    ['type_mismatch', LIST, 'let n = [|0|; 4]', ['0u64', '0i64']],
  ])('%s, %s: %s', async (code, message, statement, expected) => {
    const [before = '', marked = '', after = ''] = statement.split('|');
    const head = `namespace app\nfn f() { ${before}`;
    const problem = {
      text: `${head}${marked}${after} }\n`,
      code,
      message,
      marked: `${marked}${after} }`,
    };
    const { source, error } = locate(problem);
    const range = { start: head.length, end: head.length + marked.length };
    const read = async (shown: string): Promise<string[]> =>
      (
        await generateFixes(source, { ...error, range, message: shown }, () =>
          Promise.resolve(undefined),
        )
      ).map(({ edits }) =>
        applyEdits(problem.text, edits).slice(
          head.length,
          -`${after} }\n`.length,
        ),
      );
    expect(await read(message)).toEqual(expected);
    // The editor shows our text, so the fixes must be able to read that too.
    const clear = explainNumber(source, { ...error, range });
    expect(clear === undefined).toBe(expected.length === 0);
    expect(await read(clear ?? message)).toEqual(expected);
  });

  // The extension asks for the text of every error, also while typing.
  test.each([
    ['syntax_error', '0b12'],
    ['syntax_error', '5'],
    ['untyped_literal', '0b'],
    ['untyped_literal', '0b12'],
    ['untyped_literal', '0o9'],
    ['untyped_literal', '0x_'],
  ])('%s at `%s` has no other text', (code, marked) => {
    const text = `namespace app\nfn f() { let n = ${marked} }\n`;
    const { source, error } = locate({ text, code, message: OPEN, marked });
    expect(explainNumber(source, error)).toBeUndefined();
  });
});

const replaced = (
  line: string,
  marked: string,
  form: string,
  end = 'was removed; write it anew',
): Problem => ({
  text: `namespace app\n${line}\n`,
  code: 'old_syntax',
  message: `\`${form}\` ${end}`,
  marked,
});

describe('replaced syntax', () => {
  test('`let mut` changes one place or all, but no text', async () => {
    const line =
      'fn f() { let mut x: u64 = 1; let assert mut .Some(y) = z; g(mut x, "let mut a") } // let mut b';
    const fixes = await fix(replaced(line, 'mut x: u64', 'let mut'));
    expect(fixes.map(({ text }) => text.split('\n')[1])).toEqual([
      line.replace('mut x: u64', 'x: u64'),
      line.replace('mut x: u64', 'x: u64').replace('mut .Some', '.Some'),
    ]);
  });

  test.each([
    [
      '@derive(Eq)\npub copy struct A { x: u8 }',
      'copy',
      'copy struct',
      '@derive(Eq, Copy)\npub struct A { x: u8 }',
    ],
    ['copy enum A { X }', 'copy', 'copy enum', '@derive(Copy)\nenum A { X }'],
    ['fn f() { recur(i + 1) }', 'recur', 'recur', 'fn f() { continue(i + 1) }'],
    [
      'fn f() { region { g() } }',
      'region',
      'region { .. }',
      'fn f() { provide { std.mem.Arena } { g() } }',
    ],
  ])('%s', async (line, marked, form, expected) => {
    expect(await fixedText(replaced(line, marked, form))).toBe(
      `namespace app\n${expected}\n`,
    );
  });

  test('`assert let` is turned round', async () => {
    const problem = replaced(
      'fn f() { assert let .Some(x) = o }',
      'assert let',
      'assert let',
      'is not valid syntax; write `let assert <pat> = <expr>` instead',
    );
    expect(await fixedText({ ...problem, code: 'syntax_error' })).toContain(
      '{ let assert .Some(x) = o }',
    );
  });
});

describe('a misspelt member', () => {
  const FIELD =
    'no `tga` field on app.Tag: did you mean `tag`? it has `tag`, `x`';
  const OPERATION =
    'no method `noww` on `std.sys.Clock` (available: `now`, `wall`; did you mean `now`?)';

  test.each([
    ['unknown_field', FIELD, 'tga.tga', 'tga.tga', 'tga.tag'],
    ['unknown_field', FIELD, 'p.x + p.tga', 'p.tga', 'p.x + p.tag'],
    [
      'dot_call',
      OPERATION,
      'std.sys.Clock.noww()',
      'std.sys.Clock.noww()',
      'std.sys.Clock.now()',
    ],
    [
      'dot_call',
      OPERATION,
      'std.sys.Clock\n    .noww()',
      'std.sys.Clock',
      'std.sys.Clock\n    .now()',
    ],
  ])('%s, %s: %s', async (code, message, text, marked, expected) => {
    expect(await fixedText({ text, code, message, marked })).toBe(expected);
  });
});

const readBorrow = (text: string): Problem => ({
  text,
  code: 'cannot_mutate_immutable_borrow',
  message:
    'this parameter is a read borrow, so it cannot be written through: declare it `mut` in the signature (`mut x: T`)',
  marked: 'p.x = 3',
});

test('a parameter becomes `mut` where no trait gives the signature', async () => {
  const text = 'namespace app\nfn f(pp: P, p: P) { p.x = 3 }\n';
  expect(await fixedText(readBorrow(text))).toBe(
    text.replace(' p: P', ' mut p: P'),
  );
  const inImpl =
    'namespace app\nimpl T for P {\n    fn f(p: Self) { p.x = 3 }\n}\n';
  expect(await fix(readBorrow(inImpl))).toEqual([]);
});
