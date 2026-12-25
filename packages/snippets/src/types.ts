export type SnippetMapping<T> = {
  key: keyof T;
  prefix: T[keyof T];
  /**
   * Source lines use single quotes and end their statements with semicolons.
   * The compiler changes both to match the settings.
   */
  body: string[];
  description: string;
  scope?: string;
  /** Glob patterns of the files that offer the snippet. */
  include?: readonly string[];
  /** Set this only when the placeholders do not show that it fills a file. */
  isFileTemplate?: boolean;
};

export const VALID_LANGUAGE_SCOPES = [
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
] as const;

export type LanguageScope = (typeof VALID_LANGUAGE_SCOPES)[number];

export const JAVASCRIPT_SCOPE = 'javascript,javascriptreact';
export const TYPESCRIPT_SCOPE = 'typescript,typescriptreact';
/** `.js` files may contain JSX; in `.ts` files it is a syntax error. */
export const JSX_SCOPE = 'javascript,javascriptreact,typescriptreact';

export const SNIPPET_LIBRARIES = [
  'nextjs',
  'tanstack-query',
  'vitest',
  'zod',
  'zustand',
] as const;

export type SnippetLibrary = (typeof SNIPPET_LIBRARIES)[number];

export type ComponentWrapper = 'fragment' | 'div';
export type ComponentNameSource = 'filename' | 'directoryForIndex';
export type QuoteStyle = 'single' | 'double';
export type ReactRouterPackage = 'react-router' | 'react-router-dom';
export type TypescriptPropsNaming = 'generic' | 'component';

export type GenerationSettings = {
  readonly languageScopes: string;
  readonly importReactOnTop: boolean;
  readonly typescript: boolean;
  readonly typescriptPropsStatePrefix: 'type' | 'interface';
  readonly typescriptPropsNaming: TypescriptPropsNaming;
  readonly componentNameSource: ComponentNameSource;
  readonly componentWrapper: ComponentWrapper;
  readonly semicolons: boolean;
  readonly quotes: QuoteStyle;
  readonly reactRouterPackage: ReactRouterPackage;
  readonly legacySnippets: boolean;
  readonly libraries: readonly string[];
};

export const DEFAULT_GENERATION_SETTINGS: GenerationSettings = {
  languageScopes: VALID_LANGUAGE_SCOPES.join(','),
  importReactOnTop: false,
  typescript: true,
  typescriptPropsStatePrefix: 'type',
  typescriptPropsNaming: 'generic',
  componentNameSource: 'filename',
  componentWrapper: 'fragment',
  semicolons: false,
  quotes: 'single',
  reactRouterPackage: 'react-router',
  legacySnippets: true,
  libraries: [],
};

/** The marks keep a placeholder apart from the same word in a snippet. */
export const Placeholders = {
  ComponentName: '«componentName»',
  SliceName: '«sliceName»',
  TestedComponentName: '«testedComponentName»',
  TestedComponentPath: '«testedComponentPath»',
  FirstTab: '«first»',
  SecondTab: '«second»',
  ThirdTab: '«third»',
  Capitalize: '«capitalize»',
  TypeProps: '«typeProps»',
  TypeState: '«typeState»',
  ComponentProps: '«componentProps»',
  DeclareProps: '«declareProps»',
  DeclareState: '«declareState»',
  DeclareEnd: '«declareEnd»',
  ComponentWrapper: '«componentWrapper»',
  FourthTabCapitalize: '«fourthTabCapitalize»',
} as const;

const { ComponentName, FirstTab } = Placeholders;

// Character classes for file paths. The snippet parser turns `\/` into `/`, so
// a class that matches the backslash of Windows needs both escapes.
const SEPARATOR = String.raw`[\\\/]`;
const NAME = String.raw`[^\\\/]`;
const EXTENSION = String.raw`[^\\\/.]`;

export const Mappings = {
  ComponentFileName: '${1:${TM_FILENAME_BASE/(.*)/${1:/pascalcase}/}}',
  ComponentDirectoryNameForIndex: `\${1:\${TM_FILEPATH/.*?${SEPARATOR}(?:(${NAME}+)${SEPARATOR}index|(${NAME}+?))(?:[.]${EXTENSION}+)?$/\${1:/pascalcase}\${2:/pascalcase}/}}`,
  SliceFileName:
    '${1:${TM_FILENAME_BASE/^(?:([A-Za-z_$][A-Za-z0-9_$]*)|(.*))$/${1}${2:/camelcase}/}}',
  // `user-card.test.tsx` tests `UserCard`.
  TestedComponentName:
    '${1:${TM_FILENAME_BASE/^(.*?)(?:[.](?:test|spec))?$/${1:/pascalcase}/}}',
  // A test in `__tests__` imports from the folder above, others from their own.
  TestedComponentPath: `\${TM_FILEPATH/^.*?(?:(${SEPARATOR}__tests__${SEPARATOR})|${SEPARATOR})(${NAME}+?)(?:[.](?:test|spec))?(?:[.]${EXTENSION}+)?$/\${1:?..:.}\\/\${2}/}`,
  FirstTab: '${2:first}',
  SecondTab: '${3:second}',
  ThirdTab: '${4:third}',
  Capitalize: '${2/(.*)/${1:/capitalize}/}',
  TypeProps: 'type Props = {};',
  ComponentTypeProps: `type ${ComponentName}Props = {};`,
  TypeState: 'type State = {};',
  InterfaceProps: 'interface Props {}',
  ComponentInterfaceProps: `interface ${ComponentName}Props {}`,
  InterfaceState: 'interface State {}',
  Props: 'Props',
  ComponentProps: `${ComponentName}Props`,
  FragmentComponentWrapper: `<>${FirstTab}</>`,
  DivComponentWrapper: `<div>${FirstTab}</div>`,
  FourthTabCapitalize: '${4/(.*)/${1:/capitalize}/}',
} as const;
