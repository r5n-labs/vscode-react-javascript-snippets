import { workspace } from 'vscode';

import {
  ComponentNameSource,
  ComponentWrapper,
  DEFAULT_GENERATION_SETTINGS,
  GenerationSettings,
  QuoteStyle,
  ReactRouterPackage,
  TypescriptPropsNaming,
} from '@r5n/snippets/types';

export type ExtensionSettings = GenerationSettings;

const extensionConfig = (): ExtensionSettings => {
  const config = workspace.getConfiguration('reactSnippets.settings');

  return {
    languageScopes: config.get<string>(
      'languageScopes',
      DEFAULT_GENERATION_SETTINGS.languageScopes,
    ),
    importReactOnTop: config.get<boolean>(
      'importReactOnTop',
      DEFAULT_GENERATION_SETTINGS.importReactOnTop,
    ),
    typescript: config.get<boolean>(
      'typescript',
      DEFAULT_GENERATION_SETTINGS.typescript,
    ),
    typescriptPropsStatePrefix: config.get<'type' | 'interface'>(
      'typescriptPropsStatePrefix',
      DEFAULT_GENERATION_SETTINGS.typescriptPropsStatePrefix,
    ),
    typescriptPropsNaming: config.get<TypescriptPropsNaming>(
      'typescriptPropsNaming',
      DEFAULT_GENERATION_SETTINGS.typescriptPropsNaming,
    ),
    componentNameSource: config.get<ComponentNameSource>(
      'componentNameSource',
      DEFAULT_GENERATION_SETTINGS.componentNameSource,
    ),
    componentWrapper: config.get<ComponentWrapper>(
      'componentWrapper',
      DEFAULT_GENERATION_SETTINGS.componentWrapper,
    ),
    semicolons: config.get<boolean>(
      'semicolons',
      DEFAULT_GENERATION_SETTINGS.semicolons,
    ),
    quotes: config.get<QuoteStyle>(
      'quotes',
      DEFAULT_GENERATION_SETTINGS.quotes,
    ),
    reactRouterPackage: config.get<ReactRouterPackage>(
      'reactRouterPackage',
      DEFAULT_GENERATION_SETTINGS.reactRouterPackage,
    ),
    legacySnippets: config.get<boolean>(
      'legacySnippets',
      DEFAULT_GENERATION_SETTINGS.legacySnippets,
    ),
    libraries: config.get<readonly string[]>(
      'libraries',
      DEFAULT_GENERATION_SETTINGS.libraries,
    ),
  };
};

export default extensionConfig;
