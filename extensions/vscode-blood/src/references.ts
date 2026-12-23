import {
  commands,
  languages,
  ProgressLocation,
  window,
  type Disposable,
  type Location,
} from 'vscode';

import { locationOf, type NameLookup } from './nameLookup';
import type { ServerOffers } from './serverHooks';
import { targetName } from './uses';
import type { Search, UseSearch } from './useSearch';

export const registerReferences = (
  { prepare, complete }: UseSearch,
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable =>
  languages.registerReferenceProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideReferences: async (
        document,
        position,
        { includeDeclaration },
        token,
      ) => {
        if (offers(document, 'referencesProvider')) return undefined;
        const context = await lookup.contextOf(document);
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
    },
  );
