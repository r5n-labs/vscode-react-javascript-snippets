import { join } from 'node:path';

import {
  Disposable,
  languages,
  Location,
  Range as EditorRange,
  Uri,
  type CancellationToken,
  type TextDocument,
} from 'vscode';

import {
  canBeLocal,
  locationOf,
  pathStart,
  wordAt,
  type Found,
  type NameContext,
  type NameLookup,
} from './nameLookup';
import { STANDARD_SCHEME, standardUri } from './standardFiles';
import type { StandardLibrary } from './standardLibrary';
import {
  bodyAfter,
  closingBracket,
  openBrackets,
  type Range,
} from './statements';
import {
  findDeclarations,
  fullNames,
  lastPart,
  resolvePath,
  signatureText,
  type BloodSymbol,
  type SymbolTable,
} from './symbols';
import { readSource, type Source } from './typedHoles';
import type { TypeProbe } from './typeProbe';

/** An `impl`, a `layer` or a `@derive`. */
type Implementation = {
  /** `generated` is `@derive impl Eq for Line;`, a line of its own. */
  readonly kind: 'impl' | 'generated' | 'derive' | 'layer';
  /** The traits or services, as the source writes them. */
  readonly of: readonly string[];
  /** The type that has the traits, or the layer. */
  readonly by: string;
  readonly at: Range;
  /** Undefined where the compiler writes the operations. */
  readonly body: Range | undefined;
};

/** A trait or a service, or one operation of it. */
export type Contract = {
  readonly name: string;
  readonly operation:
    | {
        readonly name: string;
        /** Whether an implementation may leave it out. */
        readonly hasDefault: boolean;
      }
    | undefined;
};

const PATH = String.raw`(?:r#)?[A-Za-z_]\w*(?:\.(?:r#)?\w+)*`;
/** Types in `<...>`, up to three levels deep. The `>` of `->` closes nothing. */
const TYPES = String.raw`<(?:->|[^<>]|<(?:->|[^<>]|<(?:->|[^<>])*>)*>)*>`;
const IMPL = new RegExp(
  String.raw`^[ \t]*(@derive[ \t]+)?(?:(?:pub|priv)[ \t]+)*impl(?:${TYPES})?\s+(${PATH})(?:${TYPES})?\s+for\s+([^{;\n]+)`,
  'gm',
);
const DERIVE = /@derive\(([^()]*)\)/g;
const SERVICES = new RegExp(String.raw`^\s*:\s*(${PATH}(?:\s*,\s*${PATH})*)`);

/** The library also has names such as `namespace r#bind`. */
const namespaceBefore = (code: string, offset: number): string | undefined =>
  [...code.slice(0, offset).matchAll(/^[ \t]*namespace[ \t]+([\w.#]+)/gm)]
    .at(-1)?.[1]
    ?.replaceAll('r#', '');

const pathsIn = (list: string): string[] =>
  list
    .replaceAll('r#', '')
    .split(',')
    .map((path) => path.trim())
    .filter((path) => path !== '');

/** Everything in a file that implements a trait or a service. */
const findImplementations = (source: Source): Implementation[] => {
  const { code } = source;
  const declarations = findDeclarations(source);

  const impls = Array.from(code.matchAll(IMPL), (match): Implementation => {
    const [whole, derive, trait = '', type = ''] = match;
    const start = match.index + whole.length - type.length;
    return {
      kind: derive === undefined ? 'impl' : 'generated',
      by: new RegExp(`^${PATH}`).exec(type)?.[0].replaceAll('r#', '') ?? '',
      of: pathsIn(trait),
      at: { start, end: start + type.trimEnd().length },
      body: derive === undefined ? bodyAfter(code, start) : undefined,
    };
  });
  const derived = Array.from(code.matchAll(DERIVE)).flatMap(
    ({ index, 1: traits = '' }): Implementation[] => {
      const owner = declarations.find(({ name }) => name.start > index);
      if (!owner) return [];
      const { name, fullName } = owner;
      const of = pathsIn(traits);
      return [{ kind: 'derive', of, by: fullName, at: name, body: undefined }];
    },
  );
  const layers = declarations.flatMap((declaration): Implementation[] => {
    const { kind, name, body, fullName } = declaration;
    if (kind !== 'layer') return [];
    const parameters = /^\s*\(/.exec(code.slice(name.end, name.end + 200));
    const close = parameters
      ? closingBracket(code, name.end + parameters[0].length - 1)
      : undefined;
    const header = code.slice((close ?? name.end - 1) + 1, body?.start);
    const services = SERVICES.exec(header)?.[1];
    // A layer without services, `layer Test = { A, B }`, only groups others.
    if (services === undefined) return [];
    return [{ kind, of: pathsIn(services), by: fullName, at: name, body }];
  });
  return [...impls, ...derived, ...layers];
};

/**
 * The functions of an `impl` or a `layer`. They can share a line, and no `;`
 * stands between them.
 */
const operationsIn = (
  code: string,
  { start, end }: Range,
): { readonly name: string; readonly at: Range }[] => {
  const operations: { readonly name: string; readonly at: Range }[] = [];
  let closed = start;
  for (const match of code
    .slice(start, end)
    .matchAll(/[([{]|\bfn\s+(?:r#)?([A-Za-z_]\w*)/g)) {
    const offset = start + match.index;
    if (offset < closed) continue;
    const [whole, name] = match;
    if (name === undefined) {
      closed = closingBracket(code, offset) ?? end;
      continue;
    }
    const last = offset + whole.length;
    operations.push({ name, at: { start: last - name.length, end: last } });
  }
  return operations;
};

/** The places in a file that implement a trait, a service or an operation. */
export const implementationsIn = (
  source: Source,
  { name, operation }: Contract,
  table: SymbolTable,
): Range[] => {
  // Most files do not even have the word.
  if (!source.code.includes(lastPart(name))) return [];
  const found = findImplementations(source)
    .map((item) => ({
      ...item,
      namespace: namespaceBefore(source.code, item.at.start),
    }))
    .filter(({ of, namespace }) =>
      of.some((path) => {
        const target = resolvePath(path, namespace, table);
        return target?._tag === 'Symbol' && target.symbol.name === name;
      }),
    );
  const deriving = new Set(
    found.flatMap(({ kind, by }) => (kind === 'derive' ? [by] : [])),
  );
  return found.flatMap(({ kind, by, at, body, namespace }) => {
    // The library also lists what the compiler made of a `@derive(...)`.
    const isTwice =
      kind === 'generated' &&
      fullNames(by, namespace).some((path) => deriving.has(path));
    if (isTwice) return [];
    if (!operation) return [at];
    if (!body) return operation.hasDefault ? [] : [at];
    return operationsIn(source.code, body)
      .filter(({ name: own }) => own === operation.name)
      .map((own) => own.at);
  });
};

/**
 * Whether a name can be a variable. The parameters and the `let` steps of a
 * layer are variables in all of its functions, so there the whole layer counts.
 */
const canBeVariable = (
  source: Source,
  offset: number,
  name: string,
): boolean => {
  if (!/^[a-z_]/.test(name)) return false;
  const layer = findDeclarations(source).find(
    ({ kind, start, body }) =>
      kind === 'layer' && body && start <= offset && offset < body.end,
  );
  if (layer?.body) {
    const { start, body } = layer;
    const scope = { start, end: body.end, body, symbol: undefined };
    return canBeLocal({ ...source, units: [scope] }, offset, name);
  }
  const isInUnit = source.units.some(
    ({ start, end }) => start <= offset && offset < end,
  );
  return isInUnit && canBeLocal(source, offset, name);
};

/**
 * A path such as `std.sys.Clock` that starts with no variable needs no
 * question to the compiler, also outside of functions.
 */
const findAt = async (
  lookup: NameLookup,
  context: NameContext,
  offset: number,
  token: CancellationToken,
): Promise<Found | undefined> => {
  const { source, table } = context;
  const { code, units } = source;
  const word = wordAt(code, offset);
  if (!word) return undefined;
  const start = pathStart(code, word.start);
  const path = code.slice(start, word.end);
  const isInUnit = units.some(
    (unit) => unit.start <= start && start < unit.end,
  );
  const [head = ''] = path.split('.');
  const target =
    isInUnit || start === word.start || canBeVariable(source, start, head)
      ? undefined
      : resolvePath(path, namespaceBefore(code, start), table);
  return target
    ? lookup.open(context, target)
    : lookup.find(context, word.start, token);
};

const contractOf = ({
  symbol,
  declaration,
  member,
}: Found): Contract | undefined => {
  const { kind } = declaration;
  if (kind !== 'trait' && kind !== 'service') return undefined;
  if (!member) return { name: symbol.name, operation: undefined };
  const { code } = readSource(member.text);
  const hasDefault = bodyAfter(code, 0) !== undefined;
  return { name: symbol.name, operation: { name: member.name, hasDefault } };
};

const locate = (
  uri: Uri,
  { text }: Source,
  { start, end }: Range,
): Location => {
  const line = text.slice(0, start).split('\n').length - 1;
  const column = start - (text.lastIndexOf('\n', start - 1) + 1);
  return new Location(
    uri,
    new EditorRange(line, column, line, column + end - start),
  );
};

/** Files of the library that can implement something with this name. */
const candidates = (symbols: SymbolTable, name: string): string[] => {
  const word = new RegExp(`\\b${lastPart(name)}\\b`);
  return [
    ...new Set(
      [...symbols.ofKind('impl'), ...symbols.ofKind('layer')]
        .filter(({ signature }) => word.test(signature))
        .map(({ file }) => file),
    ),
  ];
};

const TYPE_KINDS = new Set(['struct', 'enum', 'trait', 'service', 'type']);

/** The full names in a type of the compiler, the outer one first. */
const namesInType = (type: string): string[] => [
  // Without a dot it is a parameter such as `T` or a type such as `u64`.
  ...new Set(type.replaceAll('r#', '').match(/[A-Za-z_]\w*(?:\.\w+)+/g)),
];

/** The type that a field or a constant declares, by the text of the whole. */
const declaredType = (text: string): string | undefined => {
  const plain = readSource(text).code.replaceAll(/@[\w.]+(?:\([^()]*\))?/g, '');
  return /^[^:=]*:([^=]*)/.exec(plain)?.[1]?.trim();
};

/** The type parameters in a signature: `T` in `struct Page<T>`. */
const typeParameters = (signature: string): string[] =>
  signature.split('{')[0]?.match(/(?<=[<,]\s*)\w+(?=\s*[:,>])/g) ?? [];

/** The end of a call that starts with the function name before `end`. */
const callEnd = (code: string, end: number, isFunction: boolean): number => {
  const open =
    /^(?:<[^<>()]*(?:<[^<>]*>[^<>()]*)*>)?\(/.exec(
      code.slice(end, end + 300),
    ) ??
    // A closure can stand without the round brackets: `lines.filter { ... }`.
    (isFunction ? /^[ \t]*\{/.exec(code.slice(end, end + 20)) : undefined);
  const close = open && closingBracket(code, end + open[0].length - 1);
  return close ? close + 1 : end;
};

/**
 * Whether a label is a parameter, as in `{ (line: Line) => ... }` or
 * `loop (at: u64 = 0)`. In a pattern or a call it is the name of a field, and
 * a variable with the same name has nothing to do with it.
 */
const declaresParameter = (
  code: string,
  unit: Range,
  offset: number,
): boolean => {
  const [inner] = openBrackets(code, unit.start, offset);
  return (
    inner?.bracket === '(' &&
    /(?:\{|\bloop)\s*$/.test(code.slice(unit.start, inner.offset))
  );
};

type Capability = 'implementationProvider' | 'typeDefinitionProvider';

/** From a trait or service to its implementations, from a value to its type. */
export const registerImplementations = (
  lookup: NameLookup,
  libraryOf: (version: string) => Promise<StandardLibrary | undefined>,
  probe: TypeProbe | undefined,
  offers: (document: TextDocument, capability: Capability) => boolean,
): Disposable => {
  const inProject = async (
    { root, table }: NameContext,
    contract: Contract,
  ): Promise<Location[]> => {
    if (root === undefined) return [];
    const project = await lookup.projectOf(root);
    return (project?.files ?? []).flatMap((file) => {
      const source = project?.sourceOf(file);
      return source
        ? implementationsIn(source, contract, table).map((range) =>
            locate(Uri.file(join(root, file)), source, range),
          )
        : [];
    });
  };

  const inLibrary = async (
    { version }: NameContext,
    contract: Contract,
    token: CancellationToken,
  ): Promise<Location[]> => {
    const library = await libraryOf(version);
    // The library knows nothing about the traits of a project.
    if (!library?.symbols.get(contract.name)) return [];
    const { symbols, read } = library;
    const files = candidates(symbols, contract.name);
    const texts = await Promise.all(files.map(read));
    return files.flatMap((file, index) => {
      const text = texts[index];
      if (text === undefined || token.isCancellationRequested) return [];
      const source = readSource(text);
      return implementationsIn(source, contract, symbols).map((range) =>
        locate(standardUri(version, file), source, range),
      );
    });
  };

  const openTypes = async (
    context: NameContext,
    symbols: readonly (BloodSymbol | undefined)[],
  ): Promise<Found[]> => {
    const opened = await Promise.all(
      symbols.map(
        (symbol) => symbol && lookup.open(context, { _tag: 'Symbol', symbol }),
      ),
    );
    return opened.flatMap((found) =>
      found && TYPE_KINDS.has(found.declaration.kind) ? [found] : [],
    );
  };

  /** The types that a declaration names, as its own file understands them. */
  const openDeclared = (
    context: NameContext,
    { symbol, source, declaration, member }: Found,
  ): Promise<Found[]> => {
    const type = declaredType(
      member?.text ?? signatureText(source, declaration),
    );
    const namespace = namespaceBefore(source.code, declaration.start);
    // The `<Line>` in `const LAST: Option<Line>` is no parameter.
    const parameters =
      declaration.kind === 'const' ? [] : typeParameters(symbol.signature);
    const paths = type?.replaceAll('r#', '').match(/[A-Za-z_][\w.]*/g) ?? [];
    return openTypes(
      context,
      [...new Set(paths)]
        .filter((path) => !parameters.includes(path))
        .map((path) => {
          const target = resolvePath(path, namespace, context.table);
          return target?._tag === 'Symbol' ? target.symbol : undefined;
        }),
    );
  };

  const typesAt = async (
    context: NameContext,
    offset: number,
    token: CancellationToken,
  ): Promise<readonly Found[]> => {
    const { document, source, table } = context;
    const { code, units } = source;
    const word = wordAt(code, offset);
    if (!word) return [];
    const name = code.slice(word.start, word.end);
    const openNamed = (type: string): Promise<Found[]> =>
      openTypes(
        context,
        namesInType(type).map((path) => table.get(path)),
      );

    const unit = units.find(
      ({ start, end }) => start <= word.start && word.start < end,
    );
    const isInBody = unit !== undefined && unit.body.start <= word.start;
    const before = code.slice(0, word.start).slice(-200);
    const isAfterDot = /(?<!\.)\.\s*$/.test(before);
    // In `Line { count: 1 }` a variable `count` has nothing to do with it.
    const isLabel =
      isInBody &&
      /^\s*:(?!:)/.test(code.slice(word.end, word.end + 20)) &&
      !/\b(?:let|mut|move)\s+$/.test(before);
    const isVariable =
      unit !== undefined &&
      !isAfterDot &&
      canBeVariable(source, word.start, name);
    const askLocal = async (): Promise<string | undefined> =>
      (await probe?.localNamed(document, word.start, name, token))?.type;
    const local = isVariable && !isLabel ? await askLocal() : undefined;
    if (local !== undefined) return openNamed(local);

    const found = await findAt(lookup, context, word.start, token);
    const isParameter =
      isVariable && isLabel && declaresParameter(code, unit, word.start);
    if (!found && isParameter) {
      return openNamed((await askLocal()) ?? '');
    }
    const member = found?.member;
    const kind = found?.declaration.kind ?? '';
    if (found && !member && TYPE_KINDS.has(kind)) return [found];
    if (found && member?.kind === 'variant') {
      return [{ ...found, member: undefined }];
    }
    const isDeclared = member?.kind === 'field' || kind === 'const';
    if (found && isDeclared && !isAfterDot) return openDeclared(context, found);

    const isFunction = kind === 'fn' || member?.kind === 'operation';
    const end = callEnd(code, word.end, isFunction);
    const isExpression = isInBody && (isAfterDot || end > word.end);
    if (isExpression) {
      const typeUntil = (last: number): Promise<string | undefined> =>
        probe?.expressionType(document, document.positionAt(last), token) ??
        Promise.resolve(undefined);
      // A call that can fail has no type before its `?`.
      const type =
        (await typeUntil(end)) ??
        (code[end] === '?' ? await typeUntil(end + 1) : undefined);
      if (type !== undefined) return openNamed(type);
    }
    return found && isDeclared ? openDeclared(context, found) : [];
  };

  const selector = ['file', STANDARD_SCHEME].map((scheme) => ({
    language: 'blood',
    scheme,
  }));
  return Disposable.from(
    languages.registerImplementationProvider(selector, {
      provideImplementation: async (document, position, token) => {
        if (offers(document, 'implementationProvider')) return undefined;
        const context = await lookup.contextOf(document);
        const offset = document.offsetAt(position);
        const found = context && (await findAt(lookup, context, offset, token));
        const contract = found && contractOf(found);
        if (!contract || token.isCancellationRequested) return undefined;
        return [
          ...(await inProject(context, contract)),
          ...(await inLibrary(context, contract, token)),
        ];
      },
    }),
    languages.registerTypeDefinitionProvider(selector, {
      provideTypeDefinition: async (document, position, token) => {
        if (offers(document, 'typeDefinitionProvider')) return undefined;
        const context = await lookup.contextOf(document);
        if (!context) return undefined;
        const offset = document.offsetAt(position);
        return (await typesAt(context, offset, token)).map(locationOf);
      },
    }),
  );
};
