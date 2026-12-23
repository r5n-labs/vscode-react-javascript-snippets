import {
  FoldingRange,
  FoldingRangeKind,
  languages,
  type Disposable,
  type TextDocument,
} from 'vscode';

import { findRegions } from './regions';

/**
 * VS Code ignores the region markers of the language configuration as soon as a
 * server supplies folding ranges, and `blood lsp` does not know the markers.
 * Without a server there is no answer here, because any answer would turn off
 * folding by indentation, which includes the markers.
 */
export const registerRegionFolding = (
  serverFolds: (document: TextDocument) => boolean,
): Disposable =>
  languages.registerFoldingRangeProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideFoldingRanges: (document) =>
        serverFolds(document)
          ? findRegions(document.getText()).map(
              ({ start, end }) =>
                new FoldingRange(start, end, FoldingRangeKind.Region),
            )
          : undefined,
    },
  );
