import { commands, window, workspace } from 'vscode';
import type {
  ConfigurationChangeEvent,
  Disposable,
  ExtensionContext,
} from 'vscode';

import generateSnippets from './helpers/generateSnippets';
import { safeGenerationFailure } from './helpers/safeGenerationFailure';
import snippetSearch from './helpers/snippetSearch';

const SNIPPET_SEARCH_COMMAND = 'reactSnippets.search';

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

const handleConfigurationChange = async ({
  affectsConfiguration,
}: ConfigurationChangeEvent): Promise<void> => {
  if (!affectsConfiguration('reactSnippets')) return;

  try {
    const changed = await generateSnippets();
    if (!changed) return;

    offerReload();
  } catch (error) {
    showGenerationError('Regeneration after the configuration change', error);
  }
};

const isDuplicateCommandError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('already exists');

const registerSnippetSearch = (): Disposable | undefined => {
  try {
    return commands.registerCommand(SNIPPET_SEARCH_COMMAND, snippetSearch);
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
  const configurationListener = workspace.onDidChangeConfiguration(
    handleConfigurationChange,
  );
  context.subscriptions.push(configurationListener);

  const snippetSearchCommand = registerSnippetSearch();
  if (snippetSearchCommand) context.subscriptions.push(snippetSearchCommand);

  try {
    const changed = await generateSnippets();
    if (changed) offerReload();
  } catch (error) {
    showGenerationError('Generation during activation', error);
  }
}

export function deactivate(): void {}
