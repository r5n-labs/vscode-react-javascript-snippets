import { readFile } from 'node:fs/promises';

import { buildSnippets } from '@r5n/snippets/helpers/buildSnippets';
import { persistGeneratedSnippets } from '@r5n/snippets/helpers/persistGeneratedSnippets';
import { window } from 'vscode';

import extensionConfig from './extensionConfig';

export type Generation = {
  /** The file before this generation; undefined when it was unreadable. */
  readonly previousContent: string | undefined;
  readonly content: string;
};

const generateSnippets = async (
  generatedSnippetsPath: string,
): Promise<Generation> => {
  const settings = extensionConfig();
  const content = buildSnippets(settings, (message) => {
    void window.showWarningMessage(message);
  });
  const previousContent = await readFile(generatedSnippetsPath, 'utf8').catch(
    () => undefined,
  );

  await persistGeneratedSnippets(generatedSnippetsPath, content);
  return { content, previousContent };
};

export default generateSnippets;
