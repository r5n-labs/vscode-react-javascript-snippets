import {
  isGeneratedSnippetAvailableForLanguage,
  type GeneratedSnippet,
  type GeneratedSnippetCatalog,
} from '@r5n/snippets/snippetTypes';

export type SnippetProbe = {
  readonly languageId: string;
  readonly prefix: string;
  readonly body: string;
  /** Whether an editor that has read the current file offers the snippet. */
  readonly expected: boolean;
};

const hasSnippet = (
  catalog: GeneratedSnippetCatalog,
  snippet: GeneratedSnippet,
  languageId: string,
): boolean =>
  Object.values(catalog).some(
    (candidate) =>
      candidate.prefix === snippet.prefix &&
      candidate.body.join('\n') === snippet.body.join('\n') &&
      isGeneratedSnippetAvailableForLanguage(candidate, languageId),
  );

const findMissing = (
  from: GeneratedSnippetCatalog,
  other: GeneratedSnippetCatalog,
  expected: boolean,
): SnippetProbe | undefined => {
  for (const snippet of Object.values(from)) {
    const languageId = snippet.scope
      .split(',')
      .find((scope) => !hasSnippet(other, snippet, scope));
    if (languageId) {
      const body = snippet.body.join('\n');
      return { body, expected, languageId, prefix: snippet.prefix };
    }
  }
  return undefined;
};

/** Finds one snippet that tells two generated files apart. */
export const findSnippetProbe = (
  previous: GeneratedSnippetCatalog,
  current: GeneratedSnippetCatalog,
): SnippetProbe | undefined =>
  findMissing(current, previous, true) ?? findMissing(previous, current, false);
