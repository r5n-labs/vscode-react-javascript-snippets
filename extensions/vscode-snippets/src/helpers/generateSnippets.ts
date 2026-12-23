import { buildSnippets } from '@r5n/snippets/helpers/buildSnippets';
import { persistGeneratedSnippets } from '@r5n/snippets/helpers/persistGeneratedSnippets';
import { window } from 'vscode';

import extensionConfig from './extensionConfig';

const generateSnippets = async (
  generatedSnippetsPath: string,
): Promise<boolean> => {
  const settings = extensionConfig();
  const content = buildSnippets(settings, (message) => {
    void window.showWarningMessage(message);
  });

  return persistGeneratedSnippets(generatedSnippetsPath, content);
};

export default generateSnippets;
