import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  commands,
  ConfigurationTarget,
  extensions,
  Position,
  workspace,
  type CompletionList,
} from 'vscode';

import {
  assertEqual,
  eventually,
  runSuite,
} from '../../../scripts/integrationSuite';

const EXTENSION_ID = 'r5n.es-js-snippets';

const extension = () => {
  const found = extensions.getExtension(EXTENSION_ID);
  if (!found) throw new Error(`${EXTENSION_ID} is not installed`);
  return found;
};

const readArtifact = (): Promise<string> =>
  readFile(
    join(
      extension().extensionPath,
      'lib',
      'snippets',
      'generated.code-snippets',
    ),
    'utf8',
  );

export const run = (): Promise<void> =>
  runSuite([
    {
      name: 'activates from the packaged files and registers its command',
      run: async () => {
        await extension().activate();
        const registered = await commands.getCommands(true);
        assertEqual(registered.includes('reactSnippets.search'), true);
      },
    },
    {
      name: 'offers its snippets in a TSX file',
      run: async () => {
        const document = await workspace.openTextDocument({
          language: 'typescriptreact',
          content: 'rafce',
        });
        await eventually('the rafce completion', async () => {
          const list = await commands.executeCommand<CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            new Position(0, 5),
          );
          return list.items.find(
            ({ label }) =>
              (typeof label === 'string' ? label : label.label) === 'rafce',
          );
        });
      },
    },
    {
      name: 'regenerates the installed artefact when a setting changes',
      run: async () => {
        const before = await readArtifact();
        await workspace
          .getConfiguration('reactSnippets.settings')
          .update('componentWrapper', 'div', ConfigurationTarget.Global);
        await eventually('regenerated snippets', async () => {
          const after = await readArtifact();
          return after !== before && after.includes('<div>') ? true : undefined;
        });
      },
    },
  ]);
