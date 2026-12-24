import { setTimeout as pause } from 'node:timers/promises';

import {
  CancellationTokenSource,
  CompletionItem,
  CompletionItemKind,
  CompletionList,
  CompletionTriggerKind,
  Disposable,
  languages,
  MarkdownString,
  workspace,
  type CancellationToken,
  type CompletionContext,
  type Position,
  type TextDocument,
  type Uri,
} from 'vscode';

import {
  ATTRIBUTES,
  canHaveVariables,
  closeAt,
  isCodeAt,
  keywordsAt,
  placeAt,
  type Place,
} from './cursor';
import {
  pathStart,
  canBeLocal,
  type Found,
  type NameContext,
  type NameLookup,
} from './nameLookup';
import {
  canName,
  canReadFields,
  isAtHome,
  isLinear,
  isSealed,
} from './privacy';
import type { ServerOffers } from './serverHooks';
import { isManifest } from './serverMessages';
import { expressionStart } from './statements';
import {
  fullNames,
  isLibraryPending,
  isMethodOf,
  lastPart,
  ownersOf,
  parametersOf,
  PRELUDE,
  SCALARS,
  type BloodSymbol,
} from './symbols';
import type { TypeProbe, VisibleLocal } from './typeProbe';
import { namespaceAt, shortType } from './typeText';

const KINDS: Readonly<Record<string, CompletionItemKind>> = {
  fn: CompletionItemKind.Function,
  struct: CompletionItemKind.Struct,
  enum: CompletionItemKind.Enum,
  trait: CompletionItemKind.Interface,
  service: CompletionItemKind.Interface,
  layer: CompletionItemKind.Class,
  bundle: CompletionItemKind.Module,
  const: CompletionItemKind.Constant,
};

const MEMBER_KINDS = {
  field: CompletionItemKind.Field,
  variant: CompletionItemKind.EnumMember,
  operation: CompletionItemKind.Method,
} as const;

/** The most useful names come first; VS Code sorts by this text. */
const RANKS = { near: '0', usual: '1', other: '2', far: '3' } as const;
type Rank = keyof typeof RANKS;

const itemOf = (
  label: string,
  kind: CompletionItemKind,
  rank: Rank,
  detail: string,
  doc = '',
): CompletionItem => {
  const item = new CompletionItem(label, kind);
  item.sortText = `${RANKS[rank]}${label}`;
  if (detail !== '') item.detail = detail;
  if (doc !== '') item.documentation = new MarkdownString(doc);
  return item;
};

const symbolItem = (symbol: BloodSymbol, rank: Rank): CompletionItem =>
  itemOf(
    lastPart(symbol.name),
    KINDS[symbol.kind] ?? CompletionItemKind.Struct,
    rank,
    symbol.signature,
    symbol.doc,
  );

const memberItem = ({ member }: Found, rank: Rank): CompletionItem[] =>
  member
    ? [
        itemOf(
          member.name,
          MEMBER_KINDS[member.kind],
          rank,
          member.text.replaceAll(/\s+/g, ' '),
          member.doc,
        ),
      ]
    : [];

const labelOf = ({ label }: CompletionItem): string =>
  typeof label === 'string' ? label : label.label;

/** One entry per name: the first one wins, as it does in Blood. */
const withoutRepeats = (items: readonly CompletionItem[]): CompletionItem[] => {
  const found = new Map<string, CompletionItem>();
  for (const item of items) {
    // Types from elsewhere can have the same short name.
    const name = String(item.insertText ?? labelOf(item));
    if (!found.has(name)) found.set(name, item);
  }
  return [...found.values()];
};

/** The positions of a tuple type, which is written like a list of parameters. */
const positionItems = (
  type: string,
  namespace: string | undefined,
): CompletionItem[] => {
  const bare = type.replace(/^(?:(?:view|mut|move) )+/, '');
  if (!bare.startsWith('(')) return [];
  return parametersOf(`fn tuple${bare}`).map((part, index) =>
    itemOf(
      String(index),
      CompletionItemKind.Field,
      'near',
      shortType(part, namespace),
    ),
  );
};

const localItem = (
  { name, type }: VisibleLocal,
  namespace: string | undefined,
): CompletionItem =>
  itemOf(
    name,
    CompletionItemKind.Variable,
    'near',
    type.includes('?') ? '' : shortType(type, namespace),
  );

/** Whether VS Code surely shows a name for what is typed so far. */
const fits = (item: CompletionItem, word: string): boolean =>
  new RegExp(`(?:^|_)${[...word].join('.*')}`, 'i').test(labelOf(item));

/** `0..x` has no value before the dot at `offset - 1`, `a.x` has one. */
const isAfterDot = (code: string, offset: number): boolean =>
  code[offset - 1] === '.' && code[offset - 2] !== '.';

/** A digit before a dot belongs to a number, except in `pair.1` or `a1`. */
const isAfterNumber = (code: string, dot: number): boolean => {
  const before = code.slice(Math.max(0, dot - 200), dot);
  return /\d$/.test(before) && !/[A-Za-z_)\]?]\w*(?:\.\d+)*$/.test(before);
};

/**
 * How long a list waits for the compiler before it shows what is known without
 * it. Nobody notices so short a wait, and it often spares a second list.
 */
const PATIENCE_MS = 100;

const SELECTOR = { language: 'blood', scheme: 'file' };

/** What stands around a word. An answer is of use while it stays the same. */
type Around = {
  readonly document: TextDocument;
  readonly before: string;
  readonly after: string;
  /** Counts the changes in all other files. */
  readonly revision: number;
};

/** A word that is being typed. */
type OpenWord = Around & {
  readonly question: CancellationTokenSource;
  /** What the compiler and the standard library can still add. */
  readonly pending: Set<Promise<void>>;
  fields: readonly CompletionItem[];
  /** First those that the compiler listed further up in the block. */
  locals: readonly CompletionItem[];
  atHand: readonly CompletionItem[];
  /** The last unfinished list that VS Code got, and what was typed then. */
  shown:
    | { readonly typed: string; readonly names: ReadonlySet<string> }
    | undefined;
};

const itemsOf = ({ fields, locals, atHand }: OpenWord): CompletionItem[] =>
  withoutRepeats([...fields, ...locals, ...atHand]);

/** Whether names were found that the list on the screen lacks. */
const isListStale = (word: OpenWord): boolean => {
  const { shown } = word;
  if (!shown) return false;
  return itemsOf(word).some(
    (item) => fits(item, shown.typed) && !shown.names.has(labelOf(item)),
  );
};

/** The names that a place can use, as far as no compiler is needed. */
const namesAtHand = (
  { source, table: whole, early: table = whole, viewer }: NameContext,
  start: number,
  place: Place,
): CompletionItem[] => {
  const namespace = namespaceAt(source.code, start);
  const own = table
    .childrenOf(namespace ?? '')
    .filter((symbol) => canName(symbol, namespace, viewer, table, 'short'));
  const prelude = Object.values(PRELUDE).flatMap(
    (name) => table.get(name) ?? [],
  );
  const elsewhere = ['struct', 'enum', 'trait', 'service'].flatMap((kind) =>
    table
      .ofKind(kind)
      .filter(({ file, name }) => {
        const parent = name.slice(0, Math.max(0, name.lastIndexOf('.')));
        return !file.startsWith('std/') && parent !== (namespace ?? '');
      })
      .filter((symbol) => canName(symbol, namespace, viewer, table, 'full')),
  );
  const namespaces = table
    .namespacesIn('')
    .map((name) => itemOf(name, CompletionItemKind.Module, 'other', ''));
  const constants = own.filter(({ kind }) => kind === 'const');
  // `$name` in a string takes no other names.
  if (source.text[start - 1] === '$') {
    return constants.map((symbol) => symbolItem(symbol, 'usual'));
  }
  if (source.code[start - 1] === '@') {
    const attributes = ATTRIBUTES.map((name) =>
      itemOf(name, CompletionItemKind.Keyword, 'near', ''),
    );
    return [...attributes, ...namespaces];
  }
  return [
    ...own.map((symbol) => symbolItem(symbol, 'usual')),
    ...prelude.map((symbol) => symbolItem(symbol, 'other')),
    ...[...SCALARS, 'str'].map((name) =>
      itemOf(name, CompletionItemKind.Keyword, 'other', ''),
    ),
    ...namespaces,
    ...keywordsAt(place).map((name) =>
      itemOf(name, CompletionItemKind.Keyword, 'far', ''),
    ),
    // Blood has no imports, so a type from elsewhere needs its full name.
    ...elsewhere.map((symbol) => {
      const item = symbolItem(symbol, 'far');
      item.insertText = symbol.name;
      item.label = { label: labelOf(item), description: symbol.name };
      return item;
    }),
  ];
};

/** Completes names, members and paths. Snippets come from another place. */
export const registerCompletion = (
  lookup: NameLookup,
  probe: TypeProbe | undefined,
  offers: ServerOffers,
): Disposable => {
  const methodsOf = async (
    context: NameContext,
    type: string,
    namespace: string | undefined,
  ): Promise<CompletionItem[]> => {
    const { table, early = table, viewer } = context;
    const items: CompletionItem[] = [];
    for (const owner of ownersOf(type)) {
      const symbol = table.get(owner);
      if (symbol) {
        const members = await lookup.membersOf(context, symbol);
        items.push(
          ...members
            .filter(
              ({ member, uri }) =>
                member?.kind === 'field' &&
                (!member.isPrivate ||
                  (uri.scheme === 'file' &&
                    canReadFields(viewer, symbol.file))),
            )
            .flatMap((found) => memberItem(found, 'near')),
        );
      }
      const isStandard = symbol?.file.startsWith('std/') ?? true;
      items.push(
        ...table
          .childrenOf(owner)
          // A dot finds only the methods from the package of the type.
          .filter(({ file }) => !isStandard || file.startsWith('std/'))
          .filter((child) => isMethodOf(child, owner))
          .filter((child) => canName(child, namespace, viewer, table, 'short'))
          .map((child) => {
            const item = symbolItem(child, 'usual');
            item.kind = CompletionItemKind.Method;
            return item;
          }),
        // Traits of the library come later, when the list is complete.
        ...(
          await lookup.operationsOf({ ...context, table: early }, owner)
        ).flatMap((found) => memberItem(found, 'other')),
      );
    }
    // Part of the language, so no file declares it.
    return [
      ...positionItems(type, namespace),
      ...items,
      itemOf('clone', CompletionItemKind.Method, 'other', 'clone()'),
    ];
  };

  const insideOf = async (
    context: NameContext,
    path: string,
    namespace: string | undefined,
  ): Promise<CompletionItem[]> => {
    const { table, viewer } = context;
    for (const name of fullNames(path, namespace)) {
      const symbol = table.get(name);
      const children = table.childrenOf(name);
      const namespaces = table.namespacesIn(name);
      if (!symbol && children.length === 0 && namespaces.length === 0) continue;
      const members = symbol ? await lookup.membersOf(context, symbol) : [];
      const isFull = namespace !== undefined && name === path;
      const form = isFull ? 'full' : 'short';
      return [
        ...members
          .filter(({ member }) => member?.kind !== 'field')
          .filter(
            (found) =>
              !(found.member?.isPrivate || isLinear(found)) ||
              isAtHome(found, found.symbol.file, namespace, viewer),
          )
          .flatMap((found) => memberItem(found, 'near')),
        ...children
          .filter((child) => canName(child, namespace, viewer, table, form))
          .map((child) =>
            symbolItem(child, isMethodOf(child, name) ? 'other' : 'usual'),
          ),
        ...namespaces.map((child) =>
          itemOf(child, CompletionItemKind.Module, 'other', `${name}.${child}`),
        ),
      ];
    }
    return [];
  };

  const afterDot = async (
    context: NameContext,
    dot: number,
    end: number,
    token: CancellationToken,
  ): Promise<CompletionItem[]> => {
    const { document, source, table } = context;
    const { code } = source;
    const namespace = namespaceAt(code, dot);
    const start = pathStart(code, dot + 1);
    const path = code.slice(start, dot).replaceAll('r#', '');
    const isPath = path !== '' && !isAfterDot(code, start);
    const [head = ''] = path.split('.');
    const isLocal =
      /^[a-z_]/.test(head) && canBeLocal(closeAt(source, dot), dot, head);
    if (isPath && !isLocal) {
      const items = await insideOf(context, path, namespace);
      if (items.length > 0) return items;
    }
    if (expressionStart(code, dot) !== undefined) {
      const type = await probe?.expressionType(
        document,
        document.positionAt(dot),
        token,
      );
      if (type !== undefined) return methodsOf(context, type, namespace);
      return isPath ? insideOf(context, path, namespace) : [];
    }
    // A dot on its own stands for the type that the code expects.
    const type = await lookup.typeBeforeDot(context, dot, end, token);
    const [owner] = type === undefined ? [] : ownersOf(type);
    const symbol = owner === undefined ? undefined : table.get(owner);
    if (!symbol || owner === undefined) return [];
    return (await insideOf(context, owner, namespace)).filter(
      ({ sortText }) => !sortText?.startsWith(RANKS.other),
    );
  };

  /** The fields that can be named at an offset. */
  const fieldsAt = async (
    context: NameContext,
    start: number,
    token: CancellationToken,
  ): Promise<CompletionItem[]> => {
    // A field can be named only where an entry starts.
    const isEntry = /(?:[{(,]|\n)[ \t]*$/.test(
      context.source.code.slice(Math.max(0, start - 200), start),
    );
    const owner = isEntry
      ? await lookup.labelOwner(context, start, token)
      : undefined;
    const fields = owner ? await lookup.membersOf(context, owner) : [];
    const [type] = fields;
    const namespace = namespaceAt(context.source.code, start);
    if (
      type &&
      isSealed(type) &&
      !isAtHome(type, type.symbol.file, namespace, context.viewer)
    ) {
      return [];
    }
    return fields
      .filter(({ member }) => member?.kind === 'field')
      .flatMap((found) => memberItem(found, 'near'));
  };

  /** The same place, as soon as the standard library is known. */
  const withLibrary = async ({
    early: _,
    ...context
  }: NameContext): Promise<NameContext | undefined> => {
    const whole = await lookup.contextOf(context.document);
    return whole && { ...context, table: whole.table };
  };

  let current: OpenWord | undefined;
  let revision = 0;
  let asked: TextDocument | undefined;
  const countChange = (uri: Uri): void => {
    // The text around the word tells about changes in the document itself.
    if (uri.fsPath !== asked?.uri.fsPath) revision += 1;
  };
  /** The last answer. Its variables stay visible until their block ends. */
  let seen:
    | {
        readonly document: TextDocument;
        readonly before: string;
        readonly bracket: number;
        readonly locals: readonly CompletionItem[];
      }
    | undefined;

  // VS Code cannot renew an open list on request, but it asks all providers
  // again when one comes or goes. A closed list stays closed.
  let signal: Disposable | undefined;
  const renewList = (): void => {
    signal?.dispose();
    signal = signal
      ? undefined
      : languages.registerCompletionItemProvider(SELECTOR, {
          provideCompletionItems: () => undefined,
        });
  };

  const openWord = (
    around: Around,
    names: Pick<OpenWord, 'locals' | 'atHand'>,
  ): OpenWord => ({
    ...around,
    ...names,
    question: new CancellationTokenSource(),
    pending: new Set(),
    fields: [],
    shown: undefined,
  });

  const addLater = (word: OpenWord, work: () => Promise<void>): void => {
    const part = work()
      .catch(() => undefined)
      .then(() => {
        word.pending.delete(part);
        if (current === word && isListStale(word)) renewList();
      });
    word.pending.add(part);
  };

  const addWithLibrary = (
    word: OpenWord,
    context: NameContext,
    add: (whole: NameContext) => Promise<void> | void,
  ): void =>
    addLater(word, async () => {
      const { token } = word.question;
      const whole = await withLibrary(context);
      if (whole && !token.isCancellationRequested) await add(whole);
    });

  const openNames = (
    context: NameContext,
    position: Position,
    start: number,
    around: Around,
  ): OpenWord => {
    const { document, before } = around;
    const { source } = context;
    const place = placeAt(source, start);
    const isAttribute = source.code[start - 1] === '@';
    const isStillVisible =
      !isAttribute &&
      seen?.document === document &&
      before.startsWith(seen.before) &&
      place.open.some(({ offset }) => offset === seen?.bracket);
    const word = openWord(around, {
      locals: isStillVisible ? (seen?.locals ?? []) : [],
      atHand: namesAtHand(context, start, place),
    });
    const { token } = word.question;

    const askFields = async (): Promise<void> => {
      try {
        word.fields = await fieldsAt(context, start, token);
      } catch (error) {
        if (!isLibraryPending(error)) throw error;
        addWithLibrary(word, context, async (whole) => {
          word.fields = await fieldsAt(whole, start, token);
        });
      }
    };
    const askLocals = async (): Promise<void> => {
      if (!canHaveVariables(place)) return;
      const locals = await probe?.localsAt(document, position, token);
      if (!locals) return;
      const namespace = namespaceAt(source.code, start);
      word.locals = locals.map((local) => localItem(local, namespace));
      const brace = place.open.find(({ bracket }) => bracket === '{');
      if (!brace?.isBlock) return;
      seen = { document, before, bracket: brace.offset, locals: word.locals };
    };
    if (!isAttribute) {
      addLater(word, async () => {
        await Promise.all([askFields(), askLocals()]);
      });
    }
    if (context.early) {
      addWithLibrary(word, context, (whole) => {
        word.atHand = namesAtHand(whole, start, place);
      });
    }
    return word;
  };

  const listOf = async (
    word: OpenWord,
    typed: string,
    patience: number,
  ): Promise<CompletionList> => {
    const { pending } = word;
    await Promise.race([Promise.all(pending), pause(patience)]);
    // VS Code gives up a list in which nothing fits.
    while (pending.size > 0 && !itemsOf(word).some((item) => fits(item, typed)))
      await Promise.race(pending);
    const items = itemsOf(word);
    if (pending.size > 0) {
      word.shown = { typed, names: new Set(items.map(labelOf)) };
      return new CompletionList(items, true);
    }
    if (current === word) current = undefined;
    return new CompletionList(items);
  };

  /** Members of the project at once, and all others with the library. */
  const membersAt = async (
    context: NameContext,
    around: Around,
    typed: string,
    end: number,
    token: CancellationToken,
  ): Promise<CompletionItem[] | CompletionList> => {
    const dot = around.before.length - 1;
    const items = await afterDot(context, dot, end, token).catch(
      (error: unknown) => {
        if (isLibraryPending(error)) return [];
        throw error;
      },
    );
    if (!context.early) return withoutRepeats(items);
    if (items.length === 0) {
      const whole = await withLibrary(context);
      return whole && !token.isCancellationRequested
        ? withoutRepeats(await afterDot(whole, dot, end, token))
        : [];
    }
    if (token.isCancellationRequested) return [];
    const word = openWord(around, { locals: [], atHand: items });
    addWithLibrary(word, context, async (whole) => {
      word.atHand = await afterDot(whole, dot, end, word.question.token);
    });
    current = word;
    return listOf(word, typed, 0);
  };

  const complete = async (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
    { triggerKind }: CompletionContext,
  ): Promise<CompletionItem[] | CompletionList> => {
    if (offers(document, 'completionProvider')) return [];
    // A manifest has its own completion.
    if (isManifest(document.uri.fsPath)) return [];
    asked = document;
    const text = document.getText();
    const end = document.offsetAt(position);
    const typed =
      /\w*$/.exec(text.slice(Math.max(0, end - 200), end))?.[0] ?? '';
    const start = end - typed.length;
    const around: Around = {
      document,
      before: text.slice(0, start),
      after: text.slice(end),
      revision,
    };
    if (
      current?.document === document &&
      current.before === around.before &&
      current.after === around.after &&
      current.revision === revision
    ) {
      return listOf(current, typed, 0);
    }
    // The compiler answers one question at a time.
    current?.question.cancel();
    current = undefined;

    if (/^\d/.test(typed) || !isCodeAt(text, end)) return [];
    const isMember = isAfterDot(text, start);
    // Two dots open no list by themselves: `{ a, .. }` often ends there.
    const isTyped = triggerKind === CompletionTriggerKind.TriggerCharacter;
    if (isTyped && !isMember) return [];
    const context = await lookup.earlyContextOf(document);
    if (!context || token.isCancellationRequested) return [];
    if (!isMember) {
      const source = closeAt(context.source, end);
      current = openNames({ ...context, source }, position, start, around);
      return listOf(current, typed, PATIENCE_MS);
    }
    if (isAfterNumber(context.source.code, start - 1)) return [];
    return membersAt(context, around, typed, end, token);
  };

  // Blood lists its library once per version, which takes seconds. Begin
  // before somebody waits for it.
  const prepare = (document: TextDocument): void => {
    if (languages.match(SELECTOR, document) === 0) return;
    lookup.contextOf(document).catch(() => undefined);
  };
  workspace.textDocuments.forEach(prepare);
  const watcher = workspace.createFileSystemWatcher('**/*.blood');

  return Disposable.from(
    languages.registerCompletionItemProvider(
      SELECTOR,
      { provideCompletionItems: complete },
      '.',
    ),
    workspace.onDidOpenTextDocument(prepare),
    workspace.onDidChangeTextDocument(({ document }) => {
      if (document.languageId === 'blood') countChange(document.uri);
    }),
    watcher,
    watcher.onDidChange(countChange),
    watcher.onDidCreate(countChange),
    watcher.onDidDelete(countChange),
    {
      dispose: () => {
        current?.question.cancel();
        signal?.dispose();
      },
    },
  );
};
