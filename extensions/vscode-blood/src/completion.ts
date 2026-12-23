import {
  CompletionItem,
  CompletionItemKind,
  languages,
  MarkdownString,
  type CancellationToken,
  type Disposable,
  type Position,
  type TextDocument,
} from 'vscode';

import {
  pathStart,
  canBeLocal,
  type Found,
  type NameContext,
  type NameLookup,
} from './nameLookup';
import type { ServerOffers } from './serverHooks';
import { expressionStart } from './statements';
import {
  fullNames,
  isMethodOf,
  lastPart,
  ownersOf,
  PRELUDE,
  SCALARS,
  type BloodSymbol,
} from './symbols';
import type { TypeProbe } from './typeProbe';
import { namespaceAt, shortType } from './typeText';

const KEYWORDS =
  'as assert break catch const continue else enum fail fails false fn for fork if impl in is let loop match move mut namespace needs priv provide pub race recur return scope service struct test trait true try view while'.split(
    ' ',
  );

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

/** Private names can be used only in their own namespace. */
const isVisible = (
  { name, signature }: BloodSymbol,
  namespace: string | undefined,
): boolean =>
  !/^priv\b/.test(signature) ||
  (namespace !== undefined && name.startsWith(`${namespace}.`));

/** One entry per name: the first one wins, as it does in Blood. */
const withoutRepeats = (items: readonly CompletionItem[]): CompletionItem[] => {
  const found = new Map<string, CompletionItem>();
  for (const item of items) {
    const label = String(item.label);
    if (!found.has(label)) found.set(label, item);
  }
  return [...found.values()];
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
    const { table } = context;
    const items: CompletionItem[] = [];
    for (const owner of ownersOf(type)) {
      const symbol = table.get(owner);
      if (symbol) {
        const members = await lookup.membersOf(context, symbol);
        items.push(
          ...members
            .filter(({ member }) => member?.kind === 'field')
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
          .filter((child) => isVisible(child, namespace))
          .map((child) => {
            const item = symbolItem(child, 'usual');
            item.kind = CompletionItemKind.Method;
            return item;
          }),
        ...(await lookup.operationsOf(context, owner)).flatMap((found) =>
          memberItem(found, 'other'),
        ),
      );
    }
    // Part of the language, so no file declares it.
    return [
      ...items,
      itemOf('clone', CompletionItemKind.Method, 'other', 'clone()'),
    ];
  };

  const insideOf = async (
    context: NameContext,
    path: string,
    namespace: string | undefined,
  ): Promise<CompletionItem[]> => {
    const { table } = context;
    for (const name of fullNames(path, namespace)) {
      const symbol = table.get(name);
      const children = table.childrenOf(name);
      const namespaces = table.namespacesIn(name);
      if (!symbol && children.length === 0 && namespaces.length === 0) continue;
      const members = symbol ? await lookup.membersOf(context, symbol) : [];
      return [
        ...members
          .filter(({ member }) => member?.kind !== 'field')
          .flatMap((found) => memberItem(found, 'near')),
        ...children
          .filter((child) => isVisible(child, namespace))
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
    const path = code.slice(start, dot);
    const isPath = path !== '' && code[start - 1] !== '.';
    const [head = ''] = path.split('.');
    if (isPath && !(/^[a-z_]/.test(head) && canBeLocal(source, dot, head))) {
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

  const names = async (
    context: NameContext,
    position: Position,
    start: number,
    token: CancellationToken,
  ): Promise<CompletionItem[]> => {
    const { document, source, table } = context;
    const { code } = source;
    const namespace = namespaceAt(code, start);
    const [owner, locals] = await Promise.all([
      lookup.labelOwner(context, start, token),
      probe?.localsAt(document, position, token),
    ]);
    const labels = owner ? await lookup.membersOf(context, owner) : [];
    const own = namespace === undefined ? [] : table.childrenOf(namespace);
    const prelude = Object.values(PRELUDE).flatMap(
      (name) => table.get(name) ?? [],
    );
    const elsewhere = ['struct', 'enum', 'trait', 'service'].flatMap((kind) =>
      table
        .ofKind(kind)
        .filter(({ file, name }) => {
          const parent = name.slice(0, name.lastIndexOf('.'));
          return !file.startsWith('std/') && parent !== namespace;
        })
        .filter((symbol) => isVisible(symbol, namespace)),
    );
    return withoutRepeats([
      ...labels
        .filter(({ member }) => member?.kind === 'field')
        .flatMap((found) => memberItem(found, 'near')),
      ...(locals ?? []).map(({ name, type }) =>
        itemOf(
          name,
          CompletionItemKind.Variable,
          'near',
          type.includes('?') ? '' : shortType(type, namespace),
        ),
      ),
      ...own.map((symbol) => symbolItem(symbol, 'usual')),
      ...prelude.map((symbol) => symbolItem(symbol, 'other')),
      ...[...SCALARS, 'str'].map((name) =>
        itemOf(name, CompletionItemKind.Keyword, 'other', ''),
      ),
      ...table
        .namespacesIn('')
        .map((name) => itemOf(name, CompletionItemKind.Module, 'other', '')),
      ...KEYWORDS.map((name) =>
        itemOf(name, CompletionItemKind.Keyword, 'far', ''),
      ),
      // Blood has no imports, so a type from elsewhere needs its full name.
      ...elsewhere.map((symbol) => {
        const item = symbolItem(symbol, 'far');
        item.insertText = symbol.name;
        item.label = { label: String(item.label), description: symbol.name };
        return item;
      }),
    ]);
  };

  const complete = async (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<CompletionItem[]> => {
    if (offers(document, 'completionProvider')) return [];
    const context = await lookup.contextOf(document);
    if (!context || token.isCancellationRequested) return [];
    const { code, text } = context.source;
    const end = document.offsetAt(position);
    const word = /\w*$/.exec(code.slice(0, end).slice(-200))?.[0] ?? '';
    const start = end - word.length;
    // Comments and literals are blank in `code`.
    if (text.slice(start - 1, end) !== code.slice(start - 1, end)) return [];
    if (/^\d/.test(word)) return [];
    const line = text.slice(text.lastIndexOf('\n', end - 1) + 1, end);
    if (
      code.slice(end - line.length, end).trimEnd().length <
      line.trimEnd().length
    ) {
      return [];
    }
    if (code[start - 1] !== '.') return names(context, position, start, token);
    if (code[start - 2] === '.' || /\d$/.test(code.slice(0, start - 1))) {
      const isName = /[A-Za-z_]\w*$/.test(code.slice(0, start - 1).slice(-200));
      if (!isName) return [];
    }
    return withoutRepeats(await afterDot(context, start - 1, end, token));
  };

  return languages.registerCompletionItemProvider(
    { language: 'blood', scheme: 'file' },
    { provideCompletionItems: complete },
    '.',
  );
};
