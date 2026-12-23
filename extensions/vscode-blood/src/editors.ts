import {
  TabInputText,
  TabInputTextDiff,
  window,
  type TextDocument,
  type Uri,
} from 'vscode';

const urisOf = (input: unknown): readonly Uri[] => {
  if (input instanceof TabInputText) return [input.uri];
  if (input instanceof TabInputTextDiff)
    return [input.original, input.modified];
  return [];
};

/**
 * Whether the user has a document open. VS Code and extensions also open
 * documents without an editor, for example to list references or to replace
 * text in many files.
 */
export const hasEditor = ({ uri }: Pick<TextDocument, 'uri'>): boolean => {
  const wanted = uri.toString();
  const isWanted = (other: Uri): boolean => other.toString() === wanted;
  return (
    // An editor inside another one, such as a peek view, has no tab.
    window.visibleTextEditors.some(({ document }) => isWanted(document.uri)) ||
    window.tabGroups.all.some(({ tabs }) =>
      tabs.some(({ input }) => urisOf(input).some(isWanted)),
    )
  );
};
