import { join } from 'node:path';

import {
  Disposable,
  Location,
  Range,
  Uri,
  workspace,
  type CancellationToken,
  type TextDocument,
} from 'vscode';

import { createProjectReader, type ProjectSymbols } from './projectSymbols';
import { readToolchainPin } from './roots';
import { hoverSubject } from './serverMessages';
import type { BloodSession } from './session';
import {
  parseStandardUri,
  STANDARD_SCHEME,
  standardUri,
} from './standardFiles';
import type { StandardLibrary } from './standardLibrary';
import { expressionStart, openBrackets } from './statements';
import {
  docAbove,
  findDeclaration,
  findDeclarations,
  derivedTraits,
  findMembers,
  fullNames,
  joinTables,
  lastPart,
  ownersOf,
  parametersOf,
  readImpl,
  resolvePath,
  signatureText,
  type BloodSymbol,
  type DeclarationSite,
  type Member,
  type SymbolTable,
  type Target,
} from './symbols';
import { readSource, type Source } from './typedHoles';
import type { TypeProbe } from './typeProbe';
import { namespaceAt } from './typeText';

/** What is known about the names that a document can use. */
export type NameContext = {
  readonly document: TextDocument;
  readonly source: Source;
  readonly table: SymbolTable;
  readonly root: string | undefined;
  readonly version: string;
};

/** A declaration, or one member of it, with its source. */
export type Found = {
  readonly symbol: BloodSymbol;
  readonly source: Source;
  readonly declaration: DeclarationSite;
  readonly member: Member | undefined;
  readonly uri: Uri;
};

export type NameLookup = {
  readonly contextOf: (
    document: TextDocument,
  ) => Promise<NameContext | undefined>;
  /** What the word at an offset means; undefined unless that is certain. */
  readonly find: (
    context: NameContext,
    offset: number,
    token: CancellationToken,
  ) => Promise<Found | undefined>;
  readonly open: (
    context: NameContext,
    target: Target,
  ) => Promise<Found | undefined>;
  /** The function that an open bracket at an offset calls. */
  readonly callee: (
    context: NameContext,
    bracket: number,
    token: CancellationToken,
  ) => Promise<
    { readonly found: Found; readonly isMethod: boolean } | undefined
  >;
  /** The type that a dot without a value before it stands for. */
  readonly typeBeforeDot: (
    context: NameContext,
    dot: number,
    end: number,
    token: CancellationToken,
  ) => Promise<string | undefined>;
  /** The type whose fields can be named at an offset, as in `Line { | }`. */
  readonly labelOwner: (
    context: NameContext,
    offset: number,
    token: CancellationToken,
  ) => Promise<BloodSymbol | undefined>;
  /** Fields, variants or operations that a declaration lists. */
  readonly membersOf: (
    context: NameContext,
    symbol: BloodSymbol,
  ) => Promise<readonly Found[]>;
  /** Operations that the traits of a type give it. */
  readonly operationsOf: (
    context: NameContext,
    owner: string,
  ) => Promise<readonly Found[]>;
  readonly projectOf: (root: string) => Promise<ProjectSymbols | undefined>;
  readonly dispose: () => void;
};

const WORD = /[A-Za-z_]\w*/;

export const wordAt = (
  code: string,
  offset: number,
): { readonly start: number; readonly end: number } | undefined => {
  const before = /[A-Za-z_]?\w*$/.exec(code.slice(0, offset).slice(-200));
  const start = offset - (before?.[0].length ?? 0);
  const word = WORD.exec(code.slice(start, start + 200));
  if (word?.index !== 0) return undefined;
  return { start, end: start + word[0].length };
};

/** The names and dots that end with the word at `start`. */
export const pathStart = (code: string, start: number): number => {
  const path = /(?:[A-Za-z_]\w*\.)*$/.exec(code.slice(0, start).slice(-300));
  return start - (path?.[0].length ?? 0);
};

/** Whether a unit seems to have a variable with this name. */
export const canBeLocal = (
  { code, units }: Source,
  offset: number,
  name: string,
): boolean => {
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  if (!unit) return true;
  const text = code.slice(unit.start, unit.end);
  return new RegExp(
    `(?<![\\w.])(?:(?:let|for|mut|move)\\s+${name}\\b|${name}\\s*(?::|=>|,|\\)|\\}| in\\b))`,
  ).test(text);
};

/**
 * Where the value ends that a pattern with a leading dot is compared with, or
 * the type itself where the code already tells it.
 */
export const matchedValue = (
  { code, units }: Source,
  dot: number,
): { readonly end: number } | { readonly type: string } | undefined => {
  const before = code.slice(0, dot).trimEnd();
  const asked = /\s+is(?:\s+\.[^&{};]*\|)?$/.exec(before.slice(-300));
  if (asked) return { end: before.length - asked[0].length };

  if (/\blet$/.test(before)) {
    const [, value = ''] =
      /^\.[^=]*=\s*([\s\S]*?)\s*\belse\s*\{/.exec(
        code.slice(dot, dot + 2000),
      ) ?? [];
    if (/^try\b/.test(value)) return { type: 'std.Result' };
    const start = value === '' ? -1 : code.indexOf(value, dot);
    return start < 0 ? undefined : { end: start + value.length };
  }

  const unit = units.find(({ start, end }) => start <= dot && dot < end);
  const [inner] = unit ? openBrackets(code, unit.start, dot) : [];
  if (inner?.bracket !== '{' || !/[{},|]$/.test(before)) return undefined;
  const head = code.slice(0, inner.offset).trimEnd();
  const value = /\bmatch\s+([^{};\n]*)$/.exec(head)?.[1];
  if (value === undefined) return undefined;
  return /^try\b/.test(value) ? { type: 'std.Result' } : { end: head.length };
};

export const locationOf = ({
  uri,
  source,
  declaration,
  member,
}: Found): Location => {
  const { start, end } = member?.at ?? declaration.name;
  const before = source.text.slice(0, start);
  const line = before.split('\n').length - 1;
  const column = start - (before.lastIndexOf('\n') + 1);
  return new Location(uri, new Range(line, column, line, column + end - start));
};

const unsavedText = (path: string): string | undefined =>
  workspace.textDocuments
    .find(({ isDirty, uri }) => isDirty && uri.fsPath === path)
    ?.getText();

export const createNameLookup = (
  session: BloodSession,
  libraryOf: (version: string) => Promise<StandardLibrary | undefined>,
  probe: TypeProbe | undefined,
): NameLookup => {
  const readers = new Map<string, () => Promise<ProjectSymbols | undefined>>();
  const projects = new Map<string, Promise<ProjectSymbols | undefined>>();
  const standardSources = new Map<string, Source>();

  const projectOf = (root: string): Promise<ProjectSymbols | undefined> => {
    const known = projects.get(root);
    if (known) return known;
    const read = readers.get(root) ?? createProjectReader(root, unsavedText);
    readers.set(root, read);
    const symbols = read().catch((error: unknown) => {
      session.output.warn(`Cannot read the names in ${root}: ${String(error)}`);
      return undefined;
    });
    projects.set(root, symbols);
    return symbols;
  };
  const forget = (): void => projects.clear();
  const watcher = workspace.createFileSystemWatcher('**/*.blood');
  const subscriptions = Disposable.from(
    watcher,
    watcher.onDidChange(forget),
    watcher.onDidCreate(forget),
    watcher.onDidDelete(forget),
    workspace.onDidChangeTextDocument(({ document }) => {
      if (document.languageId === 'blood') forget();
    }),
  );

  const sourceOf = (document: TextDocument): Source =>
    probe?.sourceOf(document) ?? readSource(document.getText());

  const contextOf = async (
    document: TextDocument,
  ): Promise<NameContext | undefined> => {
    if (document.uri.scheme === STANDARD_SCHEME) {
      const version = parseStandardUri(document.uri)?.version ?? '';
      const library = await libraryOf(version);
      if (!library) return undefined;
      const source = sourceOf(document);
      const table = library.symbols;
      return { document, source, table, root: undefined, version };
    }
    const root = await session.rootFor(document.uri);
    const pin = root === undefined ? undefined : await readToolchainPin(root);
    const version = pin ?? session.binary.version;
    const [library, project] = await Promise.all([
      libraryOf(version),
      root === undefined ? undefined : projectOf(root),
    ]);
    if (!library) return undefined;
    const table = project
      ? joinTables(project.table, library.symbols)
      : library.symbols;
    return { document, source: sourceOf(document), table, root, version };
  };

  const sourceFor = async (
    { root, version }: NameContext,
    { file }: BloodSymbol,
  ): Promise<{ readonly uri: Uri; readonly source: Source } | undefined> => {
    if (root !== undefined) {
      const source = (await projectOf(root))?.sourceOf(file);
      if (source) return { uri: Uri.file(join(root, file)), source };
    }
    const uri = standardUri(version, file);
    const known = standardSources.get(uri.path);
    if (known) return { uri, source: known };
    const text = await (await libraryOf(version))?.read(file);
    if (text === undefined) return undefined;
    const source = readSource(text);
    standardSources.set(uri.path, source);
    return { uri, source };
  };

  const open: NameLookup['open'] = async (context, target) => {
    const symbol = target._tag === 'Symbol' ? target.symbol : target.owner;
    const place = await sourceFor(context, symbol);
    const declaration = place && findDeclaration(place.source, symbol.name);
    if (!place || !declaration) return undefined;
    if (target._tag === 'Symbol') {
      return { ...place, symbol, declaration, member: undefined };
    }
    const member = findMembers(place.source, declaration).find(
      ({ name }) => name === target.member,
    );
    return member && { ...place, symbol, declaration, member };
  };

  const membersOf: NameLookup['membersOf'] = async (context, symbol) => {
    const found = await open(context, { _tag: 'Symbol', symbol });
    return found
      ? findMembers(found.source, found.declaration).map((member) => ({
          ...found,
          member,
        }))
      : [];
  };

  const operationsOf: NameLookup['operationsOf'] = async (context, owner) => {
    const { table } = context;
    const traits = new Set<BloodSymbol>();
    const addTrait = (path: string, namespace: string | undefined): void => {
      const trait = resolvePath(path, namespace, table);
      if (trait?._tag === 'Symbol') traits.add(trait.symbol);
    };
    const symbol = table.get(owner);
    const declared =
      symbol && (await open(context, { _tag: 'Symbol', symbol }));
    if (declared) {
      const { source, declaration } = declared;
      const namespace = namespaceAt(source.code, declaration.start);
      for (const path of derivedTraits(source, declaration)) {
        addTrait(path, namespace);
      }
    }
    for (const { signature, file } of table.ofKind('impl')) {
      const impl = readImpl(signature);
      if (!impl || lastPart(impl.type) !== lastPart(owner)) continue;
      const source = await sourceFor(context, { file } as BloodSymbol);
      const at = source?.source.code.indexOf(signature) ?? -1;
      const namespace =
        source && namespaceAt(source.source.code, Math.max(at, 0) + 1);
      const isSame = fullNames(impl.type, namespace).includes(owner);
      if (isSame) addTrait(impl.trait, namespace);
    }
    const operations = await Promise.all(
      Array.from(traits, (trait) => membersOf(context, trait)),
    );
    return operations.flat();
  };

  const memberOf = async (
    context: NameContext,
    type: string,
    name: string,
    isCall: boolean,
  ): Promise<Found | undefined> => {
    const { table } = context;
    for (const owner of ownersOf(type)) {
      const symbol = table.get(owner);
      // A call never means a field, but `xs.map { ... }` is a call too.
      const field =
        symbol && !isCall
          ? await open(context, { _tag: 'Member', owner: symbol, member: name })
          : undefined;
      if (field) return field;
      const method = table.get(`${owner}.${name}`);
      if (method) return open(context, { _tag: 'Symbol', symbol: method });
      const operations = (await operationsOf(context, owner)).filter(
        ({ member }) => member?.name === name,
      );
      if (operations.length === 1) return operations[0];
    }
    return undefined;
  };

  const typeBeforeDot: NameLookup['typeBeforeDot'] = async (
    { document, source },
    dot,
    end,
    token,
  ) => {
    const matched = matchedValue(source, dot);
    if (matched && 'type' in matched) return matched.type;
    return matched
      ? probe?.expressionType(document, document.positionAt(matched.end), token)
      : probe?.expectedType(document, { start: dot, end }, token);
  };

  const labelOwner = async (
    context: NameContext,
    start: number,
    token: CancellationToken,
  ): Promise<BloodSymbol | undefined> => {
    const { code, units } = context.source;
    const unit = units.find((item) => item.start <= start && start < item.end);
    const [inner] = unit ? openBrackets(code, unit.start, start) : [];
    if (!inner) return undefined;
    const head = code.slice(0, inner.offset).trimEnd();
    const namespace = namespaceAt(code, start);
    if (inner.bracket === '{') {
      const path = /[A-Za-z_][\w.]*$/.exec(head.replace(/<[^<>]*>$/, ''))?.[0];
      const target = path && resolvePath(path, namespace, context.table);
      return target && target._tag === 'Symbol' ? target.symbol : undefined;
    }
    if (inner.bracket !== '(') return undefined;
    // Named arguments are the fields of the last parameter.
    const called = await callee(context, inner.offset, token);
    const parameter =
      called && parametersOf(called.found.symbol.signature).at(-1);
    const type = parameter?.split(':').at(-1)?.trim();
    if (!type || !called) return undefined;
    const own = namespaceAt(
      called.found.source.code,
      called.found.declaration.start,
    );
    const target = resolvePath(type, own, context.table);
    return target?._tag === 'Symbol' ? target.symbol : undefined;
  };

  const find: NameLookup['find'] = async (context, offset, token) => {
    const { document, source, table } = context;
    const { code } = source;
    const word = wordAt(code, offset);
    if (!word) return undefined;
    const name = code.slice(word.start, word.end);
    if (document.getText().slice(word.start, word.end) !== name) {
      return undefined;
    }
    const declared = findDeclarations(source).find(
      ({ start, name: own, body }) =>
        start <= word.start && word.start < (body?.end ?? own.end),
    );
    const declaring = declared && table.get(declared.fullName);
    if (declaring && declared.name.end === word.end) {
      return open(context, { _tag: 'Symbol', symbol: declaring });
    }
    const isMember =
      declared &&
      declared.kind !== 'fn' &&
      findMembers(source, declared).some(({ at }) => at.start === word.start);
    if (declaring && isMember) {
      return open(context, { _tag: 'Member', owner: declaring, member: name });
    }

    const namespace = namespaceAt(code, word.start);
    const isCall = /^\s*(?:<[^<>()]*(?:<[^<>]*>[^<>()]*)*>)?\(/.test(
      code.slice(word.end, word.end + 200),
    );

    const own = context.table.get(`${namespace}.${name}`);
    if (/^\s*:(?!:)/.test(code.slice(word.end, word.end + 20)) && !own) {
      const owner = await labelOwner(context, word.start, token);
      return owner && open(context, { _tag: 'Member', owner, member: name });
    }

    const start = pathStart(code, word.start);
    const path = code.slice(start, word.end);
    const isAfterDot = code[start - 1] === '.' && code[start - 2] !== '.';
    if (!isAfterDot) {
      const [head = ''] = path.split('.');
      const target = resolvePath(path, namespace, table);
      const isLocal =
        /^[a-z_]/.test(head) && canBeLocal(source, word.start, head);
      if (target && !isLocal) return open(context, target);
      if (path === name) return undefined;
    }

    const dot = word.start - 1;
    if (isAfterDot && expressionStart(code, dot) === undefined) {
      const type = await typeBeforeDot(context, dot, word.end, token);
      const [owner] = type === undefined ? [] : ownersOf(type);
      const symbol = owner === undefined ? undefined : table.get(owner);
      return (
        symbol && open(context, { _tag: 'Member', owner: symbol, member: name })
      );
    }
    const type = await probe?.expressionType(
      document,
      document.positionAt(dot),
      token,
    );
    return type === undefined
      ? undefined
      : memberOf(context, type, name, isCall);
  };

  const callee: NameLookup['callee'] = async (context, bracket, token) => {
    const { code } = context.source;
    const head = code
      .slice(0, bracket)
      .replace(/<[\w\s.,<>()[\]]*>$/, '')
      .trimEnd();
    const word = wordAt(code, head.length);
    if (!word || word.end !== head.length) return undefined;
    const found = await find(context, word.start, token);
    if (!found || (found.declaration.kind !== 'fn' && !found.member)) {
      return undefined;
    }
    const start = pathStart(code, word.start);
    const target = resolvePath(
      code.slice(start, word.end),
      namespaceAt(code, word.start),
      context.table,
    );
    const isPath =
      target?._tag === 'Symbol'
        ? target.symbol === found.symbol
        : target?.owner === found.symbol;
    return { found, isMethod: !isPath };
  };

  return {
    contextOf,
    find,
    open,
    callee,
    typeBeforeDot,
    labelOwner,
    membersOf,
    operationsOf,
    projectOf,
    dispose: () => {
      subscriptions.dispose();
      projects.clear();
    },
  };
};

/** The standard name that a hover of the server is about. */
export const standardSubject = (
  markdown: string,
  word: string,
): string | undefined => {
  const subject = hoverSubject(markdown);
  const isStandard =
    subject !== undefined && /^(?:std|bind|cli|ws)\./.test(subject);
  return isStandard && lastPart(subject) === word ? subject : undefined;
};

/** Signature and documentation, as Markdown for a hover. */
export const describeFound = ({
  symbol,
  source,
  declaration,
  member,
}: Found): { readonly code: string; readonly doc: string } =>
  member
    ? {
        code:
          member.kind === 'operation'
            ? member.text
            : `${lastPart(symbol.name)}.${member.text}`,
        doc: member.doc,
      }
    : {
        code: signatureText(source, declaration),
        doc: docAbove(source.text, declaration.start),
      };
