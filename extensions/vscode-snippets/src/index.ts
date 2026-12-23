import { join } from 'node:path';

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

const handleConfigurationChange = async (
  { affectsConfiguration }: ConfigurationChangeEvent,
  generatedSnippetsPath: string,
): Promise<void> => {
  if (!affectsConfiguration('reactSnippets')) return;

  try {
    const changed = await generateSnippets(generatedSnippetsPath);
    if (!changed) return;

    offerReload();
  } catch (error) {
    showGenerationError('Regeneration after the configuration change', error);
  }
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
  const configurationListener = workspace.onDidChangeConfiguration((event) =>
    handleConfigurationChange(event, generatedSnippetsPath),
  );
  context.subscriptions.push(configurationListener);

  const snippetSearchCommand = registerSnippetSearch(generatedSnippetsPath);
  if (snippetSearchCommand) context.subscriptions.push(snippetSearchCommand);

  try {
    const changed = await generateSnippets(generatedSnippetsPath);
    if (changed) offerReload();
  } catch (error) {
    showGenerationError('Generation during activation', error);
  }
}

export function deactivate(): void {}
