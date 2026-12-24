import { findNamespaces } from './scan';
import {
  bodyAfter,
  closingBracket,
  splitStatements,
  type Range,
} from './statements';
import type { Source } from './typedHoles';

/** A definition as `blood map` lists it. */
export type BloodSymbol = {
  /** The full name, such as `std.Vec.push`. */
  readonly name: string;
  readonly kind: string;
  /** The path from the project root, or `std/...`. */
  readonly file: string;
  readonly signature: string;
  /** The first sentence of the documentation. */
  readonly doc: string;
};

export type SymbolTable = {
  readonly get: (name: string) => BloodSymbol | undefined;
  /** What stands directly below a namespace or a type. */
  readonly childrenOf: (parent: string) => readonly BloodSymbol[];
  /** Names below a namespace that are namespaces themselves. */
  readonly namespacesIn: (parent: string) => readonly string[];
  readonly ofKind: (kind: string) => readonly BloodSymbol[];
};

export type Target =
  | { readonly _tag: 'Symbol'; readonly symbol: BloodSymbol }
  | {
      readonly _tag: 'Member';
      readonly owner: BloodSymbol;
      readonly member: string;
    };

type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null;

const textOf = (row: JsonObject, key: string): string => {
  const value = row[key];
  return typeof value === 'string' ? value : '';
};

/** Reads `blood map --json --all`; undefined when blood refused. */
export const parseSymbols = (output: string): BloodSymbol[] | undefined => {
  let rows: unknown;
  try {
    rows = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  return rows.filter(isObject).map((row) => ({
    name: textOf(row, 'name'),
    kind: textOf(row, 'kind'),
    file: textOf(row, 'file'),
    signature: textOf(row, 'sig'),
    doc: textOf(row, 'doc'),
  }));
};

export const parentOf = (name: string): string =>
  name.slice(0, Math.max(0, name.lastIndexOf('.')));
export const lastPart = (name: string): string =>
  name.slice(name.lastIndexOf('.') + 1);

export const createSymbolTable = (
  symbols: readonly BloodSymbol[],
): SymbolTable => {
  const byName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
  const children = new Map<string, BloodSymbol[]>();
  const namespaces = new Map<string, Set<string>>();
  for (const symbol of symbols) {
    if (symbol.kind === 'impl' || symbol.kind === 'test') continue;
    const parent = parentOf(symbol.name);
    const siblings = children.get(parent);
    if (siblings) siblings.push(symbol);
    else children.set(parent, [symbol]);
  }
  for (const parent of children.keys()) {
    for (let name = parent; name !== ''; name = parentOf(name)) {
      if (byName.has(name)) continue;
      const above = parentOf(name);
      const known = namespaces.get(above) ?? new Set();
      namespaces.set(above, known.add(lastPart(name)));
    }
  }
  return {
    get: (name) => byName.get(name),
    childrenOf: (parent) => children.get(parent) ?? [],
    namespacesIn: (parent) => [...(namespaces.get(parent) ?? [])],
    ofKind: (kind) => symbols.filter((symbol) => symbol.kind === kind),
  };
};

/** Looks in the first table first. */
export const joinTables = (
  first: SymbolTable,
  second: SymbolTable,
): SymbolTable => ({
  get: (name) => first.get(name) ?? second.get(name),
  childrenOf: (parent) => [
    ...first.childrenOf(parent),
    ...second.childrenOf(parent),
  ],
  namespacesIn: (parent) => [
    ...new Set([...first.namespacesIn(parent), ...second.namespacesIn(parent)]),
  ],
  ofKind: (kind) => [...first.ofKind(kind), ...second.ofKind(kind)],
});

/** Where all names of the standard library start. */
export const LIBRARY_NAMESPACES: readonly string[] = [
  'std',
  'bind',
  'cli',
  'ws',
];

const LIBRARY_PENDING = 'LibraryPending';

export const isLibraryPending = (error: unknown): boolean =>
  error instanceof Error && '_tag' in error && error._tag === LIBRARY_PENDING;

/** An answer about a name of which the library surely has nothing. */
const certain = <Answer>(name: string, answer: Answer): Answer => {
  const [head = ''] = name.split('.');
  if (head !== '' && !LIBRARY_NAMESPACES.includes(head)) return answer;
  throw Object.assign(
    new Error(`Only the standard library tells what \`${name}\` has.`),
    { _tag: LIBRARY_PENDING },
  );
};

/**
 * The names of a project while those of the standard library are not known yet.
 * It throws `LibraryPending` where the library could change the answer.
 */
export const withoutLibrary = (project: SymbolTable): SymbolTable => ({
  get: (name) => project.get(name) ?? certain(name, undefined),
  childrenOf: (parent) => certain(parent, project.childrenOf(parent)),
  namespacesIn: (parent) => certain(parent, project.namespacesIn(parent)),
  // The library implements nothing for the types of a project.
  ofKind: project.ofKind,
});

/** Names that need no path. Blood looks here after everything else. */
export const PRELUDE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    'Box Show Map Set NotFound Malformed Eq Ordering Ord Hash Default Option Result Vec Portable Shareable Copy Clone Discard Storable Gen'
      .split(' ')
      .map((name) => [name, `std.${name}`]),
  ),
  Arena: 'std.mem.Arena',
  Shared: 'std.sync.Shared',
  Mutex: 'std.sync.Mutex',
  Atomic: 'std.sync.Atomic',
};

export const SCALARS: readonly string[] =
  'u8 u16 u32 u64 i8 i16 i32 i64 f16 f32 f64 bool'.split(' ');

/** The names that a path can mean, in the order in which Blood tries them. */
export const fullNames = (
  path: string,
  namespace: string | undefined,
): string[] => {
  const [head = '', ...rest] = path.split('.');
  const known =
    PRELUDE[head] ??
    (SCALARS.includes(head) ? `std.${head}` : undefined) ??
    (head === 'str' ? 'std.text' : undefined);
  return [
    ...(namespace === undefined || head === 'std'
      ? []
      : [`${namespace}.${path}`]),
    path,
    ...(known === undefined ? [] : [[known, ...rest].join('.')]),
  ];
};

const HAS_MEMBERS = new Set(['struct', 'enum', 'trait', 'service']);
/** The kind of a symbol that stands for a variant with fields. */
const VARIANT = 'variant';

/** The symbol whose members are the fields of a variant. */
export const variantSymbol = (
  owner: BloodSymbol,
  name: string,
): BloodSymbol => ({
  ...owner,
  name: `${owner.name}.${name}`,
  kind: VARIANT,
});

/** What a path of names means, without any local variables. */
export const resolvePath = (
  path: string,
  namespace: string | undefined,
  table: SymbolTable,
): Target | undefined => {
  for (const name of fullNames(path, namespace)) {
    const symbol = table.get(name);
    if (symbol) return { _tag: 'Symbol', symbol };
  }
  const parent = parentOf(path);
  if (parent === '') return undefined;
  const owner = resolvePath(parent, namespace, table);
  if (owner?._tag !== 'Symbol' || !HAS_MEMBERS.has(owner.symbol.kind)) {
    return undefined;
  }
  return { _tag: 'Member', owner: owner.symbol, member: lastPart(path) };
};

/** Where Blood looks for the methods of a type, by its full name. */
export const ownersOf = (type: string): string[] => {
  const bare = type.replace(/^(?:(?:view|mut|move) )+/, '');
  if (bare === 'str') return ['std.text'];
  if (SCALARS.includes(bare)) return [`std.${bare}`];
  if (bare === '[u8]') return ['std.bytes', 'std.slice'];
  if (bare.startsWith('[')) return ['std.slice'];
  if (bare.startsWith('buf<')) return ['std.buf'];
  const name = /^[A-Za-z_][\w.]*/.exec(bare)?.[0];
  // Without a dot it is a parameter such as `T`, or a type of a project
  // without a namespace. Only the symbol table can tell.
  return name === undefined || /\s->/.test(bare) ? [] : [name];
};

/** The parameters in a signature, such as `mut v: std.Vec<T>`. */
export const parametersOf = (signature: string): string[] => {
  const name = /\bfn\s+[\w.#]+/.exec(signature);
  if (!name) return [];
  const from = name.index + name[0].length;
  const parameters: string[] = [];
  let start: number | undefined;
  let depth = 0;
  let isInBars = false;
  for (let offset = from; offset < signature.length; offset += 1) {
    const character = signature[offset] ?? '';
    const isArrow = character === '>' && signature[offset - 1] === '-';
    if (character === '|' && start !== undefined) {
      // The bars around the parameters of a closure type: `on: |A, B| -> C`.
      const isOpening = /[:(,<>]\s*$/.test(signature.slice(start - 1, offset));
      if (isInBars || isOpening) isInBars = !isInBars;
    }
    // The parameters follow the types in `<...>`, which can have brackets too.
    if (depth === 0 && character === '(') start = offset + 1;
    if ('([{<'.includes(character)) depth += 1;
    if (')]}>'.includes(character) && !isArrow) depth -= 1;
    if (start === undefined) continue;
    const isEnd = depth === 0;
    if (!isEnd && !(depth === 1 && character === ',' && !isInBars)) continue;
    parameters.push(signature.slice(start, offset).trim());
    start = offset + 1;
    if (isEnd) break;
  }
  return parameters.filter((parameter) => parameter !== '');
};

/** Whether `value.name(...)` can call the function for a value of the owner. */
export const isMethodOf = (
  { kind, signature }: BloodSymbol,
  owner: string,
): boolean => {
  if (kind !== 'fn') return false;
  const type = parametersOf(signature)[0]?.replace(/^[^:]*:\s*/, '');
  if (type === undefined) return false;
  const bare = type.replace(/^(?:view|mut|move)\s+/, '');
  if (bare === 'Self') return true;
  if (owner === 'std.text') return bare === 'str';
  if (owner === 'std.bytes') return bare === '[u8]';
  if (owner === 'std.slice') return bare.startsWith('[');
  if (owner === 'std.buf') return bare.startsWith('buf<');
  const head = /^[\w.]+/.exec(bare)?.[0] ?? '';
  return head === owner || head === lastPart(owner);
};

/** `impl std.Show for Position` without the bounds. */
export const readImpl = (
  signature: string,
): { readonly trait: string; readonly type: string } | undefined => {
  const match = /\bimpl(?:<.*?>)?\s+([\w.]+).*?\sfor\s+([\w.]+)/.exec(
    signature,
  );
  return match ? { trait: match[1] ?? '', type: match[2] ?? '' } : undefined;
};

export type DeclarationSite = {
  readonly name: Range;
  /** The start of the line with the keyword. */
  readonly start: number;
  readonly body: Range | undefined;
  readonly fullName: string;
  readonly kind: string;
};

const DECLARATION =
  /^([ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern|default|suspend)[ \t]+)*)(fn|struct|enum|trait|type|const|service|layer|bundle)[ \t]+(?:r#)?([A-Za-z_][\w.#]*)/gm;
const TYPE_KINDS = new Set(['struct', 'enum', 'trait', 'type', 'service']);

const inNamespace = (name: string, namespace: string | undefined): string =>
  namespace === undefined ? name : `${namespace}.${name}`;

/** All top-level declarations with their full names. */
export const findDeclarations = ({ code }: Source): DeclarationSite[] => {
  const namespaces = findNamespaces(code);
  const found: (Omit<DeclarationSite, 'fullName'> & {
    readonly namespace: string | undefined;
    readonly written: string;
  })[] = [];
  for (const match of code.matchAll(DECLARATION)) {
    const [whole, before = '', kind = '', name = ''] = match;
    const previous = found.at(-1);
    if (previous?.body && match.index < previous.body.end) continue;
    // Members of an `impl` or a `layer` belong to the block around them.
    if (/^[ \t]/.test(before)) continue;
    const end = match.index + whole.length;
    found.push({
      name: { start: end - name.length, end },
      start: match.index,
      body: bodyAfter(code, end),
      kind,
      namespace: namespaces.findLast(({ index }) => index < match.index)?.name,
      written: name.replaceAll('r#', ''),
    });
  }

  const types = new Set(
    found
      .filter(
        ({ kind, written }) =>
          TYPE_KINDS.has(kind) && /^[a-z_]\w*$/.test(written),
      )
      .map(({ written, namespace }) => inNamespace(written, namespace)),
  );
  return found.map(({ namespace, written, ...site }) => {
    // Blood reads `Line.total` in the namespace, but `shop.Line.total` as a
    // full name, unless the same file has a type with a lower-case name.
    const owner = parentOf(written);
    const isFull =
      /^[a-z_]/.test(owner) && !types.has(inNamespace(owner, namespace));
    return {
      ...site,
      fullName: isFull ? written : inNamespace(written, namespace),
    };
  });
};

/** A variant such as `Paid { at: u64 }` has fields, as a struct has. */
const findVariant = (
  source: Source,
  owner: DeclarationSite,
  name: string,
): DeclarationSite | undefined => {
  if (owner.kind !== 'enum') return undefined;
  const { code } = source;
  const at = findMembers(source, owner).find(
    (member) => member.name === name,
  )?.at;
  const brace = at && /^\s*\{/.exec(code.slice(at.end))?.[0].length;
  if (!at || brace === undefined) return undefined;
  const start = at.end + brace;
  const end = closingBracket(code, start - 1);
  return end === undefined
    ? undefined
    : {
        name: at,
        start: at.start,
        body: { start, end },
        fullName: `${owner.fullName}.${name}`,
        kind: VARIANT,
      };
};

/** A declaration, or a variant with braces, by its full name. */
export const findDeclaration = (
  source: Source,
  name: string,
): DeclarationSite | undefined => {
  const all = findDeclarations(source);
  const found = all.find(({ fullName }) => fullName === name);
  if (found) return found;
  const owner = all.find(({ fullName }) => fullName === parentOf(name));
  return owner && findVariant(source, owner, lastPart(name));
};

export type Member = {
  readonly name: string;
  readonly at: Range;
  readonly kind: 'field' | 'variant' | 'operation';
  readonly text: string;
  readonly doc: string;
  /** For a variant also when only a field of it is private. */
  readonly isPrivate: boolean;
};

/** The `///` lines directly above an offset. */
export const docAbove = (text: string, offset: number): string => {
  const lines = text
    .slice(0, text.lastIndexOf('\n', offset - 1) + 1)
    .split('\n');
  const docs: string[] = [];
  for (const line of lines.slice(0, -1).toReversed()) {
    const trimmed = line.trim();
    if (trimmed.startsWith('///')) docs.push(trimmed.replace(/^\/\/\/ ?/, ''));
    else if (!trimmed.startsWith('@')) break;
  }
  return docs.toReversed().join('\n');
};

/** The traits in the `@derive(...)` lines directly above a declaration. */
export const derivedTraits = (
  { code }: Source,
  { start }: DeclarationSite,
): string[] => {
  const lines = code.slice(Math.max(0, start - 1000), start).split('\n');
  // Comments are blank in `code`.
  const first = lines.findLastIndex(
    (line) => line.trim() !== '' && !line.trimStart().startsWith('@'),
  );
  const attributes = lines.slice(first + 1).join('\n');
  return Array.from(
    attributes.matchAll(/@derive\(([^()]*)\)/g),
    ([, traits = '']) => traits.split(',').map((trait) => trait.trim()),
  )
    .flat()
    .filter((trait) => trait !== '');
};

const MEMBER =
  /^((?:@[\w.]+(?:\([^()]*\))?\s*)*(?:(?:pub|priv|default)\s+)*)(fn\s+)?(?:r#)?([A-Za-z_]\w*)/;

/** `pub Line.count: u64` for a field that its type declares as `pub count`. */
export const memberText = (owner: string, { text }: Member): string =>
  text.replace(MEMBER, (whole, modifiers: string) =>
    [modifiers, owner, '.', whole.slice(modifiers.length)].join(''),
  );

const HAS_NAMED_PARTS = new Set(['struct', 'enum', VARIANT]);

/** Fields of a struct or variant, variants of an enum, operations of others. */
export const findMembers = (
  { text, code }: Source,
  { body, kind }: DeclarationSite,
): Member[] => {
  if (!body) return [];
  return splitStatements(code, body, ',;').flatMap((range): Member[] => {
    const match = MEMBER.exec(code.slice(range.start, range.end));
    if (!match) return [];
    const [whole, modifiers = '', operation, name = ''] = match;
    const isOperation = operation !== undefined;
    const isVariant = !isOperation && kind === 'enum';
    if (!isOperation && !HAS_NAMED_PARTS.has(kind)) return [];
    const end = range.start + whole.length;
    return [
      {
        name,
        at: { start: end - name.length, end },
        kind: isOperation ? 'operation' : isVariant ? 'variant' : 'field',
        text: text.slice(range.start, range.end).replace(/[;,\s]+$/, ''),
        doc: docAbove(text, range.start),
        isPrivate: /\bpriv\b/.test(
          isVariant ? code.slice(range.start, range.end) : modifiers,
        ),
      },
    ];
  });
};

/** The member that a declaration names at an offset. */
export const memberAt = (
  source: Source,
  owner: DeclarationSite,
  offset: number,
): { readonly owner: DeclarationSite; readonly member: Member } | undefined => {
  const members = findMembers(source, owner);
  const member = members.find(({ at }) => at.start === offset);
  if (member) return { owner, member };
  const around = members.findLast(({ at }) => at.start < offset);
  const variant = around && findVariant(source, owner, around.name);
  return variant && memberAt(source, variant, offset);
};

const MAX_BODY_LINES = 16;

/** The declaration as a reader wants to see it: no function bodies. */
export const signatureText = (
  { text }: Source,
  { start, name, body, kind }: DeclarationSite,
): string => {
  const lineEnd = text.indexOf('\n', name.end);
  if (!body) return text.slice(start, lineEnd < 0 ? undefined : lineEnd).trim();
  const isType = kind !== 'fn' && kind !== 'layer';
  const whole = text.slice(start, body.end + 1);
  if (isType && whole.split('\n').length <= MAX_BODY_LINES) return whole;
  return text.slice(start, body.start - 1).trim();
};
