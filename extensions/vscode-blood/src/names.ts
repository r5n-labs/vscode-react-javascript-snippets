import {
  Disposable,
  DocumentSymbol,
  Hover,
  languages,
  Location,
  MarkdownString,
  Range,
  SymbolKind,
  type Position,
  type TextDocument,
  type Uri,
} from 'vscode';

import { registerCompletion } from './completion';
import { registerImplementations } from './implementations';
import {
  createNameLookup,
  describeFound,
  locationOf,
  standardSubject,
  type Found,
  type NameLookup,
} from './nameLookup';
import { rangeAt, registerReferences, variableIn } from './references';
import { registerRename } from './rename';
import type { ServerHooks, ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import { registerSignatureHelp } from './signatureHelp';
import { registerStandardFiles, STANDARD_SCHEME } from './standardFiles';
import { createLibraries } from './standardLibrary';
import { findDeclarations } from './symbols';
import { readSource } from './typedHoles';
import type { TypeProbe } from './typeProbe';
import { createUseSearch } from './useSearch';

export type Names = {
  readonly hover: ServerHooks['hover'];
  readonly definition: ServerHooks['definition'];
  readonly lookup: NameLookup;
  readonly dispose: () => Promise<void>;
};

const SYMBOL_KINDS: Readonly<Record<string, SymbolKind>> = {
  fn: SymbolKind.Function,
  struct: SymbolKind.Struct,
  enum: SymbolKind.Enum,
  trait: SymbolKind.Interface,
  service: SymbolKind.Interface,
  layer: SymbolKind.Class,
  const: SymbolKind.Constant,
  bundle: SymbolKind.Module,
};

const textOf = ({ contents }: Hover): string =>
  contents
    .map((content) => (typeof content === 'string' ? content : content.value))
    .join('\n');

const describe = (found: Found): Hover => {
  const { code, doc } = describeFound(found);
  const text = new MarkdownString();
  text.appendCodeblock(code, 'blood');
  if (doc !== '') text.appendMarkdown(doc);
  return new Hover(text);
};

const outline = (document: TextDocument): DocumentSymbol[] =>
  findDeclarations(readSource(document.getText())).map(
    ({ name, start, body, fullName, kind }) => {
      const selected = new Range(
        document.positionAt(name.start),
        document.positionAt(name.end),
      );
      return new DocumentSymbol(
        fullName,
        '',
        SYMBOL_KINDS[kind] ?? SymbolKind.Struct,
        new Range(
          document.positionAt(start),
          document.positionAt(body ? body.end + 1 : name.end),
        ),
        selected,
      );
    },
  );

const askNothing = (): Promise<undefined> => Promise.resolve(undefined);

/**
 * Everything that works with names: the standard library as read-only files,
 * definitions, implementations, completion, signature help, references and
 * rename.
 */
export const registerNames = (
  session: BloodSession,
  storage: { readonly shared: Uri; readonly own: Uri },
  probe: TypeProbe | undefined,
  offers: ServerOffers,
): Names => {
  const { output } = session;
  const libraries = createLibraries(session, storage.shared.fsPath);
  const lookup = createNameLookup(session, libraries.get, probe);

  /** An answer that fails is no reason to lose the one of the server. */
  const quietly = async <Answer>(
    ask: () => Promise<Answer | undefined>,
  ): Promise<Answer | undefined> => {
    try {
      return await ask();
    } catch (error) {
      output.warn(`Cannot look up a name: ${String(error)}`);
      return undefined;
    }
  };

  const hover: Names['hover'] = (document, position, answer, token) =>
    quietly(async () => {
      if (answer) return undefined;
      const found = await lookup.answer(document, (context) =>
        lookup.find(context, document.offsetAt(position), token),
      );
      return found && describe(found);
    });

  const definition: Names['definition'] = (
    document,
    position,
    askHover,
    token,
  ) =>
    quietly(async () => {
      const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
      if (!range) return undefined;
      // The server knows what a standard name means, only not where it is.
      const answer = await askHover();
      const subject =
        answer && standardSubject(textOf(answer), document.getText(range));
      // The server knows variables since Blood 0.0.21. The names of the
      // standard library, which can come late, make no difference here.
      const own = await lookup.earlyContextOf(document);
      const variable = own && variableIn(document, own, position);
      if (variable) {
        return variable.declared.map(
          (place) =>
            new Location(document.uri, rangeAt(document, variable, place)),
        );
      }
      const found = await lookup.answer(document, async (context) => {
        const symbol =
          subject === undefined ? undefined : context.table.get(subject);
        const known =
          symbol && (await lookup.open(context, { _tag: 'Symbol', symbol }));
        return (
          known ?? lookup.find(context, document.offsetAt(position), token)
        );
      });
      return found && locationOf(found);
    });

  const inLibrary = { language: 'blood', scheme: STANDARD_SCHEME };
  const search = createUseSearch(session, storage.own, lookup);
  const rename = registerRename({
    session,
    storage: storage.own,
    lookup,
    findUses: search.findUses,
    isOffered: (document) => offers(document, 'renameProvider'),
  });
  const subscriptions = Disposable.from(
    registerStandardFiles(libraries.get),
    registerCompletion(lookup, probe, offers),
    registerSignatureHelp(lookup, offers),
    registerReferences(search, lookup, offers),
    registerImplementations(lookup, libraries.get, probe, offers),
    languages.registerHoverProvider(inLibrary, {
      provideHover: (document, position: Position, token) =>
        hover(document, position, undefined, token),
    }),
    languages.registerDefinitionProvider(inLibrary, {
      provideDefinition: async (document, position, token) => {
        const found = await definition(document, position, askNothing, token);
        return Array.isArray(found) ? undefined : found;
      },
    }),
    languages.registerDocumentSymbolProvider(inLibrary, {
      provideDocumentSymbols: outline,
    }),
  );

  return {
    hover,
    definition,
    lookup,
    dispose: async () => {
      subscriptions.dispose();
      lookup.dispose();
      await Promise.all([
        libraries.dispose(),
        search.dispose(),
        rename.dispose(),
      ]);
    },
  };
};
