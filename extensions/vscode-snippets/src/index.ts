import { join } from 'node:path';

import { commands, window, workspace } from 'vscode';
import type { Disposable, ExtensionContext } from 'vscode';

import { editorHasSnippets } from './helpers/editorHasSnippets';
import generateSnippets from './helpers/generateSnippets';
import { safeGenerationFailure } from './helpers/safeGenerationFailure';
import snippetSearch from './helpers/snippetSearch';

const SNIPPET_SEARCH_COMMAND = 'reactSnippets.search';
const GENERATED_SNIPPETS_PATH = join(
  'lib',
  'snippets',
  'generated.code-snippets',
);

let reloadPrompt: Promise<void> | undefined;

const showGenerationError = (operation: string, error: unknown): void => {
  void Promise.resolve(
    window.showErrorMessage(
      `React Snippets: ${operation} failed. ${safeGenerationFailure(error)}`,
    ),
  ).catch(() => undefined);
};

const offerReload = (): void => {
  if (reloadPrompt) return;

  reloadPrompt = Promise.resolve(
    window.showWarningMessage(
      'React Snippets: Reload VS Code to apply generated snippet changes.',
      'Reload VS Code',
      'Later',
    ),
  )
    .then(async (action) => {
      if (action !== 'Reload VS Code') return;
      await commands.executeCommand('workbench.action.reloadWindow');
    })
    .catch(() => undefined)
    .finally(() => {
      reloadPrompt = undefined;
    });
};

type Refresh = (operation: string) => Promise<void>;

/** Regenerates the snippets, one run at a time, and compares with this window. */
const createRefresh = (
  generatedSnippetsPath: string,
  extensionName: string,
): Refresh => {
  // The file that this window has read, or will read at its first completion.
  let windowContent: string | undefined;
  let queue: Promise<void> = Promise.resolve();

  const refresh: Refresh = async (operation) => {
    try {
      const generation = await generateSnippets(generatedSnippetsPath);
      // Another window may have written the file already, so the file alone does
      // not tell what this window has read.
      windowContent ??= generation.previousContent;

      const isCurrent = await editorHasSnippets(
        { content: generation.content, previousContent: windowContent },
        extensionName,
      );
      if (!isCurrent) {
        offerReload();
        return;
      }
      windowContent = generation.content;
    } catch (error) {
      showGenerationError(operation, error);
    }
  };

  return (operation) => {
    queue = queue.then(() => refresh(operation));
    return queue;
  };
};

const isDuplicateCommandError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('already exists');

const registerSnippetSearch = (
  generatedSnippetsPath: string,
): Disposable | undefined => {
  try {
    return commands.registerCommand(SNIPPET_SEARCH_COMMAND, () =>
      snippetSearch(generatedSnippetsPath),
    );
  } catch (error) {
    if (!isDuplicateCommandError(error)) throw error;

    // The legacy dsznajder.es7-react-js-snippets extension registers the same
    // command. Keep activating so configured snippets are still generated.
    console.warn(
      `React Snippets: ${SNIPPET_SEARCH_COMMAND} was not registered because another extension already provides it.`,
      error,
    );
    return undefined;
  }
};

export async function activate(context: ExtensionContext): Promise<void> {
  // Bundling replaces __dirname with a path from the build machine, so the
  // artifact is located through the installed extension instead.
  const generatedSnippetsPath = context.asAbsolutePath(GENERATED_SNIPPETS_PATH);
  const refresh = createRefresh(
    generatedSnippetsPath,
    context.extension.packageJSON.displayName,
  );
  context.subscriptions.push(
    workspace.onDidChangeConfiguration(({ affectsConfiguration }) => {
      if (!affectsConfiguration('reactSnippets')) return;
      void refresh('Regeneration after the configuration change');
    }),
  );

  const snippetSearchCommand = registerSnippetSearch(generatedSnippetsPath);
  if (snippetSearchCommand) context.subscriptions.push(snippetSearchCommand);

  await refresh('Generation during activation');
}

export function deactivate(): void {}
