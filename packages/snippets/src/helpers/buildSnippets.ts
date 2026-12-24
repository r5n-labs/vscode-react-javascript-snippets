import componentsSnippets from '../sourceSnippets/components';
import consoleSnippets from '../sourceSnippets/console';
import hooksSnippets from '../sourceSnippets/hooks';
import importsSnippets from '../sourceSnippets/imports';
import { LEGACY_SNIPPETS } from '../sourceSnippets/legacySnippets';
import nextjsSnippets from '../sourceSnippets/libraries/nextjs';
import tanstackQuerySnippets from '../sourceSnippets/libraries/tanstackQuery';
import vitestSnippets from '../sourceSnippets/libraries/vitest';
import zodSnippets from '../sourceSnippets/libraries/zod';
import zustandSnippets from '../sourceSnippets/libraries/zustand';
import modernReactSnippets from '../sourceSnippets/modernReact';
import modernTypescriptSnippets from '../sourceSnippets/modernTypescript';
import othersSnippets from '../sourceSnippets/others';
import propTypesSnippets from '../sourceSnippets/propTypes';
import reactNativeSnippets from '../sourceSnippets/reactNative';
import reduxSnippets from '../sourceSnippets/redux';
import testsSnippets from '../sourceSnippets/tests';
import typescriptSnippets from '../sourceSnippets/typescript';
import {
  GeneratedSnippet,
  GeneratedSnippets,
  Snippet,
  SnippetKeys,
} from '../snippetTypes';
import {
  GenerationSettings,
  LanguageScope,
  SNIPPET_LIBRARIES,
  SnippetLibrary,
  VALID_LANGUAGE_SCOPES,
} from '../types';

import { applyCodeStyle } from './codeStyle';
import { parseSnippetToBody } from './parseSnippetToBody';
import {
  replaceSnippetPlaceholders,
  usesFileName,
} from './snippetPlaceholders';

export type BuildWarningCallback = (message: string) => void;

export class LanguageScopesError extends Error {
  readonly _tag = 'LanguageScopesError';

  constructor(
    readonly operation: string,
    readonly input: string,
  ) {
    super(
      `Cannot ${operation}: language scope input ${JSON.stringify(input)} contains no valid scopes. Valid values: ${VALID_LANGUAGE_SCOPES.join(', ')}`,
    );
    this.name = 'LanguageScopesError';
  }
}

export class SnippetCompilationError extends Error {
  readonly _tag = 'SnippetCompilationError';

  constructor(message: string) {
    super(`Cannot build snippets: ${message}`);
    this.name = 'SnippetCompilationError';
  }
}

const VALID_LANGUAGE_SCOPE_SET: ReadonlySet<string> = new Set(
  VALID_LANGUAGE_SCOPES,
);

const isLanguageScope = (scope: string): scope is LanguageScope =>
  VALID_LANGUAGE_SCOPE_SET.has(scope);

const parseLanguageScopes = (
  rawScopes: string,
  operation: string,
  onWarning?: BuildWarningCallback,
): LanguageScope[] => {
  const requestedScopes = [
    ...new Set(
      rawScopes
        .split(',')
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0),
    ),
  ];

  if (requestedScopes.length === 0) return [...VALID_LANGUAGE_SCOPES];

  const validScopes = requestedScopes.filter(isLanguageScope);
  const invalidScopes = requestedScopes.filter(
    (scope) => !isLanguageScope(scope),
  );

  if (invalidScopes.length > 0) {
    onWarning?.(
      `React Snippets: Invalid language scopes ignored while attempting to ${operation}: ${invalidScopes.join(', ')}. Valid values: ${VALID_LANGUAGE_SCOPES.join(', ')}`,
    );
  }

  if (validScopes.length === 0) {
    throw new LanguageScopesError(operation, rawScopes);
  }

  return validScopes;
};

export const resolveLanguageScopes = (
  rawScopes: string,
  onWarning?: BuildWarningCallback,
): LanguageScope[] =>
  parseLanguageScopes(rawScopes, 'build snippets', onWarning);

export const resolveSnippetScopes = (
  configuredScopes: readonly LanguageScope[],
  snippet: Pick<Snippet, 'key' | 'scope'>,
  onWarning?: BuildWarningCallback,
): LanguageScope[] => {
  if (snippet.scope === undefined) return [...configuredScopes];

  const allowedScopes = new Set(
    parseLanguageScopes(
      snippet.scope,
      `compile snippet ${String(snippet.key)}`,
      onWarning,
    ),
  );

  return configuredScopes.filter((scope) => allowedScopes.has(scope));
};

const sharedSnippets: readonly Snippet[] = [
  ...componentsSnippets,
  ...consoleSnippets,
  ...hooksSnippets,
  ...importsSnippets,
  ...propTypesSnippets,
  ...reactNativeSnippets,
  ...reduxSnippets,
  ...testsSnippets,
  ...modernReactSnippets,
  ...othersSnippets,
];

type LibrarySnippets = {
  readonly shared: readonly Snippet[];
  readonly typescript: readonly Snippet[];
};

const librarySnippets: Readonly<Record<SnippetLibrary, LibrarySnippets>> = {
  nextjs: nextjsSnippets,
  'tanstack-query': tanstackQuerySnippets,
  vitest: vitestSnippets,
  zod: zodSnippets,
  zustand: zustandSnippets,
};

const isSnippetLibrary = (library: string): library is SnippetLibrary =>
  Object.hasOwn(librarySnippets, library);

const resolveLibraries = (
  libraries: readonly string[],
  onWarning?: BuildWarningCallback,
): SnippetLibrary[] => {
  const unknownLibraries = libraries.filter(
    (library) => !isSnippetLibrary(library),
  );
  if (unknownLibraries.length > 0) {
    onWarning?.(
      `React Snippets: Unknown libraries ignored: ${unknownLibraries.join(', ')}. Valid values: ${SNIPPET_LIBRARIES.join(', ')}`,
    );
  }

  return [...new Set(libraries.filter(isSnippetLibrary))].toSorted();
};

const getSourceSnippets = (
  {
    legacySnippets,
    libraries,
    typescript,
  }: Pick<GenerationSettings, 'legacySnippets' | 'libraries' | 'typescript'>,
  onWarning?: BuildWarningCallback,
): readonly Snippet[] => {
  const selectedLibraries = resolveLibraries(libraries, onWarning).map(
    (library) => librarySnippets[library],
  );
  const snippets = [
    ...(typescript ? [...typescriptSnippets, ...modernTypescriptSnippets] : []),
    ...sharedSnippets,
    ...selectedLibraries.flatMap((library) => [
      ...library.shared,
      ...(typescript ? library.typescript : []),
    ]),
  ];

  return legacySnippets
    ? snippets
    : snippets.filter(({ key }) => !LEGACY_SNIPPETS.has(key));
};

type SeenPrefix = {
  readonly key: SnippetKeys;
  readonly scopes: readonly LanguageScope[];
};

const assertUniqueSnippet = (
  snippets: GeneratedSnippets,
  seenPrefixes: Map<string, SeenPrefix[]>,
  snippet: Snippet,
  scopes: readonly LanguageScope[],
): void => {
  if (Object.hasOwn(snippets, snippet.key)) {
    throw new SnippetCompilationError(
      `duplicate key ${JSON.stringify(String(snippet.key))}`,
    );
  }

  const matchingPrefixes = seenPrefixes.get(snippet.prefix) ?? [];
  const collision = matchingPrefixes.find((seen) =>
    seen.scopes.some((scope) => scopes.includes(scope)),
  );

  if (collision) {
    throw new SnippetCompilationError(
      `prefix ${JSON.stringify(snippet.prefix)} overlaps between ${String(collision.key)} and ${String(snippet.key)}`,
    );
  }

  matchingPrefixes.push({ key: snippet.key, scopes });
  seenPrefixes.set(snippet.prefix, matchingPrefixes);
};

/** React 19 reads no `propTypes`, and says nothing about it. */
const describeSnippet = ({ body, description }: Snippet): string =>
  body.some((line) => /\bpropTypes\b/i.test(line))
    ? `${description.trim().replace(/\.$/, '')} (React 19 ignores PropTypes)`
    : description;

const compileSnippet = (
  snippet: Snippet,
  scopes: readonly LanguageScope[],
  settings: GenerationSettings,
): GeneratedSnippet => ({
  prefix: snippet.prefix,
  body: applyCodeStyle(
    parseSnippetToBody(snippet, settings.importReactOnTop).map((line) =>
      replaceSnippetPlaceholders(line, settings),
    ),
    settings,
  ),
  description: describeSnippet(snippet),
  scope: scopes.join(','),
  ...(snippet.include === undefined ? {} : { include: [...snippet.include] }),
  ...(snippet.isFileTemplate || usesFileName(snippet.body)
    ? { isFileTemplate: true }
    : {}),
});

export const buildSnippets = (
  settings: GenerationSettings,
  onWarning?: BuildWarningCallback,
): string => {
  const configuredScopes = resolveLanguageScopes(
    settings.languageScopes,
    onWarning,
  );
  const generatedSnippets: GeneratedSnippets = {};
  const seenPrefixes = new Map<string, SeenPrefix[]>();

  for (const snippet of getSourceSnippets(settings, onWarning)) {
    const scopes = resolveSnippetScopes(configuredScopes, snippet, onWarning);
    if (scopes.length === 0) continue;

    assertUniqueSnippet(generatedSnippets, seenPrefixes, snippet, scopes);
    generatedSnippets[snippet.key] = compileSnippet(snippet, scopes, settings);
  }

  return `${JSON.stringify(generatedSnippets, null, 2)}\n`;
};
