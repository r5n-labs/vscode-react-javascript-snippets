import {
  commands,
  Disposable,
  DocumentHighlight,
  DocumentHighlightKind,
  languages,
  Location,
  ProgressLocation,
  Range,
  window,
  type Position,
  type TextDocument,
} from 'vscode';

import {
  findVariable,
  isShortField,
  type LocalVariable,
} from './localVariables';
import { locationOf, type NameContext, type NameLookup } from './nameLookup';
import type { ServerOffers } from './serverHooks';
import { targetName } from './uses';
import type { Search, UseSearch } from './useSearch';

const OWN_FILES = { language: 'blood', scheme: 'file' };

/**
 * The variable or parameter at a position. The compiler lists only the uses of
 * what a project declares, and a variable stays in its function anyway.
 */
export const variableIn = (
  document: TextDocument,
  { source, table }: Pick<NameContext, 'source' | 'table'>,
  position: Position,
): LocalVariable | undefined => {
  const word = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
  if (!word) return undefined;
  const start = document.offsetAt(word.start);
  const variable = findVariable(source, start, document.getText(word));
  // `Point { x }` names a field too, and that one is known in other files.
  return variable && !isShortField(source, start, table) ? variable : undefined;
};

/** The range of a variable at one of its places. */
export const rangeAt = (
  document: TextDocument,
  { name }: LocalVariable,
  place: number,
): Range =>
  new Range(
    document.positionAt(place),
    document.positionAt(place + name.length),
  );

/** Marks a variable where the cursor is, but not others with its name. */
const registerHighlights = (
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable =>
  languages.registerDocumentHighlightProvider(OWN_FILES, {
    provideDocumentHighlights: async (document, position, token) => {
      if (offers(document, 'documentHighlightProvider')) return undefined;
      const { version } = document;
      const context = await lookup.earlyContextOf(document);
      const isOld =
        token.isCancellationRequested || document.version !== version;
      if (!context || isOld) return undefined;
      const variable = variableIn(document, context, position);
      // VS Code marks all equal words when there is no answer.
      return variable?.places.map(
        (place) =>
          new DocumentHighlight(
            rangeAt(document, variable, place),
            variable.declared.includes(place)
              ? DocumentHighlightKind.Write
              : DocumentHighlightKind.Read,
          ),
      );
    },
  });

const registerReferenceSearch = (
  { prepare, complete }: UseSearch,
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable =>
  languages.registerReferenceProvider(OWN_FILES, {
    provideReferences: async (
      document,
      position,
      { includeDeclaration },
      token,
    ) => {
      if (offers(document, 'referencesProvider')) return undefined;
      const context = await lookup.contextOf(document);
      const variable = context && variableIn(document, context, position);
      if (variable) {
        return variable.places
          .filter(
            (place) => includeDeclaration || !variable.declared.includes(place),
          )
          .map(
            (place) =>
              new Location(document.uri, rangeAt(document, variable, place)),
          );
      }
      const target =
        context &&
        (await lookup.find(context, document.offsetAt(position), token));
      const search = target && (await prepare(context, target));
      const first = search && (await complete(document, search, true, token));
      if (!first || token.isCancellationRequested) return undefined;

      const found = ({ target: own, words, locationsOf }: Search) => [
        ...(includeDeclaration ? [locationOf(own)] : []),
        ...locationsOf(words.used),
      ];
      const show = (locations: readonly Location[]): Thenable<unknown> =>
        commands.executeCommand(
          'editor.action.showReferences',
          document.uri,
          position,
          locations,
        );
      const name = `\`${targetName(target)}\``;

      /** Goes on until the list is complete, however long that takes. */
      const goOn = async (last: Search): Promise<Search | undefined> => {
        const done = await window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: `Looking for references to ${name}`,
            cancellable: true,
          },
          async (_progress, current) => {
            const result = await complete(document, last, false, current);
            if (current.isCancellationRequested) return undefined;
            if (!result) {
              void window.showWarningMessage(
                `${name} is no longer in the code.`,
              );
            }
            return result;
          },
        );
        return done?.search;
      };
      const showAll = async (last: Search): Promise<void> => {
        const now = await goOn(last);
        if (!now) return;
        await show(found(now));
        await reportOpen(now);
      };
      const reportOpen = async (last: Search): Promise<void> => {
        const { size } = last.words.open;
        if (size === 0) return;
        const action = await window.showWarningMessage(
          `The references to ${name} can be incomplete: the compiler gave no answer for ${size === 1 ? '1 place' : `${size} places`} with this name, mostly because of an error in the code.`,
          'Show Places',
        );
        if (!action) return;
        // The code can be repaired by now.
        if (!(await last.isCurrent())) return showAll(last);
        await show(last.locationsOf(last.words.open));
      };
      const offerMore = async (last: Search): Promise<void> => {
        const action = await window.showWarningMessage(
          `The list of references to ${name} is not complete yet: the search takes long.`,
          'Continue',
        );
        if (action) await showAll(last);
      };
      void (first.isFinished ? reportOpen : offerMore)(first.search);
      return found(first.search);
    },
  });

export const registerReferences = (
  search: UseSearch,
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable =>
  Disposable.from(
    registerReferenceSearch(search, lookup, offers),
    registerHighlights(lookup, offers),
  );
