import {
  Disposable,
  Location,
  Position,
  Range,
  Uri,
  workspace,
  type CancellationToken,
  type TextDocument,
} from 'vscode';

import { projectPath } from './mirror';
import {
  canBeLocal,
  isBoundInLine,
  labelPlace,
  matchedValue,
  nameStart,
  pathStart,
  variantEnd,
  wordAt,
} from './nameText';
import type { Viewer } from './privacy';
import {
  createProjectReader,
  MAX_FILES,
  type ProjectSymbols,
} from './projectSymbols';
import { readToolchainPin } from './roots';
import { hoverSubject } from './serverMessages';
import type { BloodSession } from './session';
import {
  parseStandardUri,
  STANDARD_SCHEME,
  standardUri,
} from './standardFiles';
import type { StandardLibrary } from './standardLibrary';
import { expressionStart } from './statements';
import {
  docAbove,
  findDeclaration,
  findDeclarations,
  derivedTraits,
  findMembers,
  fullNames,
  isLibraryPending,
  joinTables,
  lastPart,
  memberAt,
  memberText,
  ownersOf,
  parametersOf,
  parentOf,
  readImpl,
  resolvePath,
  signatureText,
  variantSymbol,
  withoutLibrary,
  type BloodSymbol,
  type DeclarationSite,
  type Member,
  type SymbolTable,
  type Target,
} from './symbols';
import { readSource, type Source } from './typedHoles';
import type { TypeProbe } from './typeProbe';
import { namespaceAt } from './typeText';

export { canBeLocal, pathStart } from './nameText';

/** What is known about the names that a document can use. */
export type NameContext = {
  readonly document: TextDocument;
  readonly source: Source;
  readonly table: SymbolTable;
  /**
   * The names of the project alone, while the standard library is still being
   * listed. `table` then throws `LibraryPending` for what needs the library.
   */
  readonly early?: SymbolTable;
  readonly root: string | undefined;
  readonly version: string;
  readonly viewer: Viewer;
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
  /** Waits for the standard library. */
  readonly contextOf: (
    document: TextDocument,
  ) => Promise<NameContext | undefined>;
  /** Does not wait: the context has `early` names while the library is late. */
  readonly earlyContextOf: (
    document: TextDocument,
  ) => Promise<NameContext | undefined>;
  /**
   * Asks with the names of the project, and again with the standard library
   * when the answer needs it or there is none.
   */
  readonly answer: <Answer>(
    document: TextDocument,
    ask: (context: NameContext) => Promise<Answer | undefined>,
  ) => Promise<Answer | undefined>;
  /** The same for another file of the project, which need not be open. */
  readonly contextIn: (
    context: NameContext,
    file: string,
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
  /**
   * The type or variant whose fields can be named at an offset, as in
   * `Line { | }` and `.Paid { | }`.
   */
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

const viewerOf = (
  file: string | undefined,
  version: string,
  project: ProjectSymbols | undefined,
): Viewer => ({ file, version, packageOf: project?.packageOf ?? (() => '.') });

const positionIn = (text: string, offset: number): Position => {
  const before = text.slice(0, offset);
  return new Position(
    before.split('\n').length - 1,
    offset - (before.lastIndexOf('\n') + 1),
  );
};

/** A place in a file that need not be open. */
export const locationIn = (
  uri: Uri,
  { text }: Source,
  { start, end }: { readonly start: number; readonly end: number },
): Location =>
  new Location(uri, new Range(positionIn(text, start), positionIn(text, end)));

export const locationOf = ({
  uri,
  source,
  declaration,
  member,
}: Found): Location => locationIn(uri, source, member?.at ?? declaration.name);

/**
 * A file as the type probe asks about it. A real document would go to the
 * language server, which then checks the whole project again.
 */
const closedDocument = (uri: Uri, { text }: Source): TextDocument => {
  const document: Partial<TextDocument> = {
    uri,
    languageId: 'blood',
    version: 0,
    isDirty: false,
    getText: () => text,
    positionAt: (offset) => positionIn(text, offset),
    offsetAt: ({ line, character }) =>
      text
        .split('\n')
        .slice(0, line)
        .reduce((offset, { length }) => offset + length + 1, character),
  };
  return document as TextDocument;
};

const unsavedText = (path: string): string | undefined =>
  workspace.textDocuments
    .find(({ isDirty, uri }) => isDirty && uri.fsPath === path)
    ?.getText();

/** The type that a path means, or a variant with fields. */
const ownerNamed = (
  path: string,
  namespace: string | undefined,
  table: SymbolTable,
): BloodSymbol | undefined => {
  const target = resolvePath(path, namespace, table);
  if (target?._tag !== 'Member') return target?.symbol;
  return target.owner.kind === 'enum'
    ? variantSymbol(target.owner, target.member)
    : undefined;
};

export const createNameLookup = (
  session: BloodSession,
  libraryOf: (version: string) => Promise<StandardLibrary | undefined>,
  probe: TypeProbe | undefined,
): NameLookup => {
  const readers = new Map<string, () => Promise<ProjectSymbols | undefined>>();
  const projects = new Map<string, Promise<ProjectSymbols | undefined>>();
  const standardSources = new Map<string, Source>();
  const tooBig = new Set<string>();

  const projectOf = (root: string): Promise<ProjectSymbols | undefined> => {
    const known = projects.get(root);
    if (known) return known;
    const read = readers.get(root) ?? createProjectReader(root, unsavedText);
    readers.set(root, read);
    const symbols = read()
      .then((project) => {
        if (project || tooBig.has(root)) return project;
        tooBig.add(root);
        session.output.warn(
          `${root} has more than ${MAX_FILES} Blood files. Completion, signature help and references do not know the names in it.`,
        );
        return undefined;
      })
      .catch((error: unknown) => {
        session.output.warn(
          `Cannot read the names in ${root}: ${String(error)}`,
        );
        return undefined;
      });
    projects.set(root, symbols);
    return symbols;
  };
  const forget = (): void => projects.clear();
  // Fetched packages can be outside the project, but the lock names them.
  const watcher = workspace.createFileSystemWatcher(
    '**/{*.blood,package.lock}',
  );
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

  const placeOf = async (
    document: TextDocument,
  ): Promise<Pick<NameContext, 'root' | 'version'>> => {
    const root = await session.rootFor(document.uri);
    const pin = root === undefined ? undefined : await readToolchainPin(root);
    return { root, version: pin ?? session.binary.version };
  };

  const contextOf: NameLookup['contextOf'] = async (document) => {
    if (document.uri.scheme === STANDARD_SCHEME) {
      const version = parseStandardUri(document.uri)?.version ?? '';
      const library = await libraryOf(version);
      if (!library) return undefined;
      const source = sourceOf(document);
      const table = library.symbols;
      const viewer = viewerOf(undefined, version, undefined);
      return { document, source, table, root: undefined, version, viewer };
    }
    const { root, version } = await placeOf(document);
    const [library, project] = await Promise.all([
      libraryOf(version),
      root === undefined ? undefined : projectOf(root),
    ]);
    if (!library) return undefined;
    const file =
      root === undefined ? undefined : projectPath(root, document.uri.fsPath);
    const table =
      project && file !== undefined
        ? joinTables(project.tableFor(file), library.symbols)
        : library.symbols;
    const viewer = viewerOf(file, version, project);
    const source = sourceOf(document);
    return { document, source, table, root, version, viewer };
  };

  const earlyContextOf: NameLookup['earlyContextOf'] = async (document) => {
    if (document.uri.scheme === STANDARD_SCHEME) return contextOf(document);
    const { root, version } = await placeOf(document);
    const listed = libraryOf(version);
    const project = root === undefined ? undefined : await projectOf(root);
    // A library that is there already wins this race.
    const library = await Promise.race([listed, Promise.resolve(undefined)]);
    if (library || !project || root === undefined) return contextOf(document);
    const file = projectPath(root, document.uri.fsPath);
    const early = project.tableFor(file);
    const table = withoutLibrary(early);
    return {
      document,
      source: sourceOf(document),
      table,
      early,
      root,
      version,
      viewer: viewerOf(file, version, project),
    };
  };

  const answer: NameLookup['answer'] = async (document, ask) => {
    const first = await earlyContextOf(document);
    if (!first?.early) return first && ask(first);
    const found = await ask(first).catch((error: unknown) => {
      if (isLibraryPending(error)) return undefined;
      throw error;
    });
    if (found !== undefined) return found;
    const context = await contextOf(document);
    return context && ask(context);
  };

  const contextIn: NameLookup['contextIn'] = async (
    { root, version },
    file,
  ) => {
    if (root === undefined) return undefined;
    const [library, project] = await Promise.all([
      libraryOf(version),
      projectOf(root),
    ]);
    const source = project?.sourceOf(file);
    if (!library || !project || !source) return undefined;
    return {
      document: closedDocument(Uri.file(project.pathOf(file)), source),
      source,
      table: joinTables(project.tableFor(file), library.symbols),
      root,
      version,
      viewer: viewerOf(file, version, project),
    };
  };

  const sourceFor = async (
    { root, version }: NameContext,
    { file }: BloodSymbol,
  ): Promise<{ readonly uri: Uri; readonly source: Source } | undefined> => {
    if (root !== undefined) {
      const project = await projectOf(root);
      const source = project?.sourceOf(file);
      if (project && source) {
        return { uri: Uri.file(project.pathOf(file)), source };
      }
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
    for (const { name, signature } of table.ofKind('impl')) {
      const impl = readImpl(signature);
      if (!impl || lastPart(impl.type) !== lastPart(owner)) continue;
      const namespace = parentOf(name) || undefined;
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
    const place = { start: dot, end: variantEnd(source.code, dot, end) };
    if (matched && 'type' in matched) return matched.type;
    return matched
      ? probe?.expressionType(document, document.positionAt(matched.end), token)
      : probe?.expectedType(document, place, token);
  };

  const labelOwner = async (
    context: NameContext,
    start: number,
    token: CancellationToken,
  ): Promise<BloodSymbol | undefined> => {
    const { source, table } = context;
    const { code } = source;
    const place = labelPlace(source, start);
    if (!place) return undefined;
    if (place._tag === 'Type') {
      return ownerNamed(place.path, namespaceAt(code, start), table);
    }
    if (place._tag === 'Variant') {
      const { dot, end } = place;
      const type = await typeBeforeDot(context, dot, end, token);
      const [owner] = type === undefined ? [] : ownersOf(type);
      const variant = code.slice(dot + 1, end);
      const path = variant === '' ? owner : `${owner}.${variant}`;
      return path === undefined
        ? undefined
        : ownerNamed(path, undefined, table);
    }
    // Named arguments are the fields of the last parameter.
    const called = await callee(context, place.bracket, token);
    const parameter =
      called && parametersOf(called.found.symbol.signature).at(-1);
    const type = parameter?.split(':').at(-1)?.trim();
    if (!type || !called) return undefined;
    const own = namespaceAt(
      called.found.source.code,
      called.found.declaration.start,
    );
    return ownerNamed(type, own, table);
  };

  /** Whether a path starts with a variable, or with a doubt about that. */
  const isLocal = async (
    { document, source }: NameContext,
    start: number,
    head: string,
    token: CancellationToken,
  ): Promise<boolean> => {
    if (!/^[a-z_]/.test(head) || !canBeLocal(source, start, head)) return false;
    if (isBoundInLine(source.code, start, head)) return true;
    const locals = await probe?.localsAt(
      document,
      document.positionAt(start),
      token,
    );
    return !locals || locals.some(({ name }) => name === head);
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
    const inside =
      declared && declared.kind !== 'fn'
        ? memberAt(source, declared, word.start)
        : undefined;
    if (declaring && inside) {
      const owner =
        inside.owner === declared
          ? declaring
          : variantSymbol(declaring, lastPart(inside.owner.fullName));
      return open(context, { _tag: 'Member', owner, member: name });
    }

    const namespace = namespaceAt(code, word.start);
    const isCall = /^\s*(?:<[^<>()]*(?:<[^<>]*>[^<>()]*)*>)?\(/.test(
      code.slice(word.end, word.end + 200),
    );

    const own = table.get(
      namespace === undefined ? name : `${namespace}.${name}`,
    );
    // A label or a variable can have the name of a function.
    const isBeforeColon = /^\s*:(?!:)/.test(
      code.slice(word.end, word.end + 20),
    );
    if (isBeforeColon && (!own || /^[a-z_]/.test(name))) {
      const owner = await labelOwner(context, word.start, token);
      return owner && open(context, { _tag: 'Member', owner, member: name });
    }

    const start = pathStart(code, word.start);
    const path = code.slice(start, word.end).replaceAll('r#', '');
    const isAfterDot = code[start - 1] === '.' && code[start - 2] !== '.';
    if (!isAfterDot) {
      const [head = ''] = path.split('.');
      const target = resolvePath(path, namespace, table);
      if (target && !(await isLocal(context, start, head, token))) {
        return open(context, target);
      }
    }

    const dot = nameStart(code, word.start) - 1;
    // `Paid(at) =>` is the same pattern as `.Paid(at) =>`.
    const isVariant = isAfterDot
      ? expressionStart(code, dot) === undefined
      : path === name && /^[A-Z]/.test(name) && !!matchedValue(source, start);
    if (!isAfterDot && path === name && !isVariant) return undefined;
    if (isVariant) {
      const type = await typeBeforeDot(
        context,
        isAfterDot ? dot : start,
        word.end,
        token,
      );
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
      code.slice(start, word.end).replaceAll('r#', ''),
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
    earlyContextOf,
    answer,
    contextIn,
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
            : memberText(lastPart(symbol.name), member),
        doc: member.doc,
      }
    : {
        code: signatureText(source, declaration),
        doc: docAbove(source.text, declaration.start),
      };
