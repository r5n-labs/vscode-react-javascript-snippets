import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  commands,
  ConfigurationTarget,
  extensions,
  Position,
  Uri,
  workspace,
  type CompletionList,
} from 'vscode';

import {
  assertEqual,
  eventually,
  runSuite,
} from '../../../scripts/integrationSuite';
import { editorHasSnippets } from '../src/helpers/editorHasSnippets';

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

const offeredPrefixes = async (
  uri: Uri,
  position: Position,
): Promise<string[]> => {
  const { items } = await commands.executeCommand<CompletionList>(
    'vscode.executeCompletionItemProvider',
    uri,
    position,
  );
  return items.map(({ label }) =>
    typeof label === 'string' ? label : label.label,
  );
};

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
          const prefixes = await offeredPrefixes(
            document.uri,
            new Position(0, 5),
          );
          return prefixes.includes('rafce') ? true : undefined;
        });
      },
    },
    {
      name: 'offers test snippets only in test files',
      run: async () => {
        const folder = await mkdtemp(join(tmpdir(), 'snippets-'));
        try {
          const offersTest = async (name: string): Promise<boolean> => {
            const uri = Uri.file(join(folder, name));
            await writeFile(uri.fsPath, 'stest');
            await workspace.openTextDocument(uri);
            const prefixes = await offeredPrefixes(uri, new Position(0, 5));
            return prefixes.includes('stest');
          };
          assertEqual(await offersTest('card.test.tsx'), true);
          assertEqual(await offersTest('card.tsx'), false);
        } finally {
          await rm(folder, { force: true, recursive: true });
        }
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

        // This window has read the old file, and VS Code does not read it again.
        const after = await readArtifact();
        const { displayName } = extension().packageJSON;
        assertEqual(
          await editorHasSnippets(
            { content: after, previousContent: before },
            displayName,
          ),
          false,
        );
        assertEqual(
          await editorHasSnippets(
            { content: before, previousContent: after },
            displayName,
          ),
          true,
        );
      },
    },
  ]);
