import { parseGeneratedSnippetCatalog } from '@r5n/snippets/snippetTypes';
import {
  commands,
  Position,
  Uri,
  workspace,
  type CompletionList,
  type Disposable,
  type TextDocument,
} from 'vscode';

import type { Generation } from './generateSnippets';
import { findSnippetProbe, type SnippetProbe } from './snippetProbe';

const PROBE_SCHEME = 'es-js-snippets-probe';
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_INTERVAL_MS = 250;
const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  javascript: 'js',
  javascriptreact: 'jsx',
  typescript: 'ts',
  typescriptreact: 'tsx',
};

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

/** Lists the bodies that VS Code offers from this extension for a prefix. */
const offeredBodies = async (
  document: TextDocument,
  prefix: string,
  extensionName: string,
): Promise<{ readonly bodies: string[]; readonly isReady: boolean }> => {
  // An empty line gets every snippet of the language.
  const { items } = await commands.executeCommand<CompletionList>(
    'vscode.executeCompletionItemProvider',
    document.uri,
    new Position(0, 0),
  );
  const own = items.filter(({ detail }) =>
    detail?.endsWith(`(${extensionName})`),
  );
  const bodies = own
    .filter(
      ({ label }) =>
        (typeof label === 'string' ? label : label.label) === prefix,
    )
    .map(({ insertText }) =>
      typeof insertText === 'string' ? insertText : (insertText?.value ?? ''),
    );
  return { bodies, isReady: own.length > 0 };
};

const isProbeAnswered = async (
  { body, expected, languageId, prefix }: SnippetProbe,
  extensionName: string,
): Promise<boolean> => {
  // The name is one of a test file, because some snippets need that.
  const document = await workspace.openTextDocument(
    Uri.from({
      scheme: PROBE_SCHEME,
      path: `/probe.test.${FILE_EXTENSIONS[languageId]}`,
    }),
  );
  if (document.languageId !== languageId) return false;

  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { bodies, isReady } = await offeredBodies(
      document,
      prefix,
      extensionName,
    );
    if (isReady) return bodies.includes(body) === expected;
    // While VS Code starts, it offers no snippets of any extension.
    await delay(PROBE_INTERVAL_MS);
  }
  return false;
};

/**
 * VS Code reads the snippets of an extension once per window, at the first
 * completion, and has no way to read them again. This asks for a completion in
 * a document that no editor shows and tells whether the window already has the
 * current file. If nothing had read the file yet, the question itself does.
 */
export const editorHasSnippets = async (
  { content, previousContent }: Generation,
  extensionName: string,
): Promise<boolean> => {
  if (content === previousContent) return true;
  if (previousContent === undefined) return false;

  let provider: Disposable | undefined;
  try {
    const probe = findSnippetProbe(
      parseGeneratedSnippetCatalog(JSON.parse(previousContent)),
      parseGeneratedSnippetCatalog(JSON.parse(content)),
    );
    if (!probe) return true;

    provider = workspace.registerTextDocumentContentProvider(PROBE_SCHEME, {
      provideTextDocumentContent: () => '',
    });
    return await isProbeAnswered(probe, extensionName);
  } catch {
    // Without an answer the reload is offered, as that always works.
    return false;
  } finally {
    provider?.dispose();
  }
};
