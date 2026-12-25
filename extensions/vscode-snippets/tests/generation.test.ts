import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSnippets,
  LanguageScopesError,
  resolveLanguageScopes,
  resolveSnippetScopes,
} from '@r5n/snippets/helpers/buildSnippets';
import { parseSnippet } from '@r5n/snippets/helpers/formatters';
import { persistGeneratedSnippets } from '@r5n/snippets/helpers/persistGeneratedSnippets';
import { replaceOrRemoveReactImport } from '@r5n/snippets/helpers/replaceOrRemoveReactImport';
import { usesFileName } from '@r5n/snippets/helpers/snippetPlaceholders';
import componentsSnippets from '@r5n/snippets/sourceSnippets/components';
import { LEGACY_SNIPPETS } from '@r5n/snippets/sourceSnippets/legacySnippets';
import reactNativeSnippets from '@r5n/snippets/sourceSnippets/reactNative';
import typescriptSnippets from '@r5n/snippets/sourceSnippets/typescript';
import {
  isGeneratedSnippetAvailableForLanguage,
  parseGeneratedSnippetCatalog,
  type GeneratedSnippetCatalog,
  type GeneratedSnippet,
} from '@r5n/snippets/snippetTypes';
import {
  DEFAULT_GENERATION_SETTINGS,
  Mappings,
  Placeholders,
  SNIPPET_LIBRARIES,
  type GenerationSettings,
} from '@r5n/snippets/types';

import { findSnippetProbe } from '../src/helpers/snippetProbe';

const generatedSnippetsPath = fileURLToPath(
  new URL('../src/snippets/generated.code-snippets', import.meta.url),
);
const snippetDocumentationPath = fileURLToPath(
  new URL('../docs/Snippets.md', import.meta.url),
);
const packageManifestPath = fileURLToPath(
  new URL('../package.json', import.meta.url),
);

type JsonObject = Readonly<Record<string, unknown>>;

const componentSnippetSources = [
  ...componentsSnippets,
  ...reactNativeSnippets,
  ...typescriptSnippets,
];
const directoryNameForIndex = Mappings.ComponentDirectoryNameForIndex;
const componentName = Mappings.ComponentFileName;

const requireJsonObject = (value: unknown, context: string): JsonObject => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected ${context} to be an object`);
  }

  return value as JsonObject;
};

const parseManifestGenerationDefaults = (
  content: string,
): GenerationSettings => {
  const parsed: unknown = JSON.parse(content);
  const manifest = requireJsonObject(parsed, 'package manifest');
  const contributes = requireJsonObject(
    manifest.contributes,
    'package contributes',
  );
  const configuration = requireJsonObject(
    contributes.configuration,
    'contributed configuration',
  );
  const properties = requireJsonObject(
    configuration.properties,
    'contributed configuration properties',
  );
  const readDefault = (setting: keyof GenerationSettings): unknown => {
    const key = `reactSnippets.settings.${setting}`;
    const property = requireJsonObject(properties[key], key);

    if (!Object.hasOwn(property, 'default')) {
      throw new Error(`Expected ${key} to define a default`);
    }

    return property.default;
  };

  const languageScopes = readDefault('languageScopes');
  const importReactOnTop = readDefault('importReactOnTop');
  const typescript = readDefault('typescript');
  const typescriptPropsStatePrefix = readDefault('typescriptPropsStatePrefix');
  const typescriptPropsNaming = readDefault('typescriptPropsNaming');
  const componentNameSource = readDefault('componentNameSource');
  const componentWrapper = readDefault('componentWrapper');
  const semicolons = readDefault('semicolons');
  const quotes = readDefault('quotes');
  const reactRouterPackage = readDefault('reactRouterPackage');
  const legacySnippets = readDefault('legacySnippets');
  const libraries = readDefault('libraries');

  if (
    typeof languageScopes !== 'string' ||
    typeof importReactOnTop !== 'boolean' ||
    typeof typescript !== 'boolean' ||
    (typescriptPropsStatePrefix !== 'type' &&
      typescriptPropsStatePrefix !== 'interface') ||
    (typescriptPropsNaming !== 'generic' &&
      typescriptPropsNaming !== 'component') ||
    (componentNameSource !== 'filename' &&
      componentNameSource !== 'directoryForIndex') ||
    (componentWrapper !== 'fragment' && componentWrapper !== 'div') ||
    typeof semicolons !== 'boolean' ||
    (quotes !== 'single' && quotes !== 'double') ||
    (reactRouterPackage !== 'react-router' &&
      reactRouterPackage !== 'react-router-dom') ||
    typeof legacySnippets !== 'boolean' ||
    !Array.isArray(libraries)
  ) {
    throw new Error('Package generation defaults have invalid types');
  }

  return {
    languageScopes,
    importReactOnTop,
    typescript,
    typescriptPropsStatePrefix,
    typescriptPropsNaming,
    componentNameSource,
    componentWrapper,
    semicolons,
    quotes,
    reactRouterPackage,
    legacySnippets,
    libraries,
  };
};

const parseDocumentedSnippetPrefixes = (content: string): string[] => {
  const prefixes = new Set<string>();

  for (const line of content.split('\n')) {
    const tableCell = line.match(/^\|\s*`([^`]+)→`\s*\|/);
    const heading = line.match(/^### `([^`]+)`$/);
    const prefix = tableCell?.[1] ?? heading?.[1];

    if (prefix) prefixes.add(prefix);
  }

  return [...prefixes].toSorted();
};

const parseGeneratedSnippets = (content: string): GeneratedSnippetCatalog =>
  parseGeneratedSnippetCatalog(JSON.parse(content));

const defaultSnippets = (): GeneratedSnippetCatalog =>
  parseGeneratedSnippets(buildSnippets(DEFAULT_GENERATION_SETTINGS));

const buildWith = (
  settings: Partial<GenerationSettings>,
): GeneratedSnippetCatalog =>
  parseGeneratedSnippets(
    buildSnippets({ ...DEFAULT_GENERATION_SETTINGS, ...settings }),
  );

const requireSnippet = (
  snippets: GeneratedSnippetCatalog,
  key: string,
): GeneratedSnippet => {
  const snippet = snippets[key];
  if (!snippet) throw new Error(`Expected generated snippet ${String(key)}`);
  return snippet;
};

// The editor turns `\\/` in a transform into `/` before it builds the regex.
const transformPattern = (mapping: string, variable: string): RegExp => {
  const pattern = mapping
    .split(`${variable}/`)[1]
    ?.match(/^((?:\\\/|[^/])+)\//)?.[1];
  if (!pattern) throw new Error(`Expected a transform of ${variable}`);
  return new RegExp(pattern.replaceAll('\\/', '/'));
};

const errorBoundaryDeclarations = (
  settings: Partial<GenerationSettings>,
): string[] =>
  requireSnippet(
    buildWith({ ...settings, semicolons: true }),
    'reactErrorBoundaryTypescript',
  ).body.filter((line) => /^(?:type|interface|export class) /.test(line));

const bodies = (catalog: GeneratedSnippetCatalog) =>
  Object.entries(catalog).map(([key, { body }]) => ({ body, key }));

describe('snippet compiler', () => {
  test('matches the tracked default artifact', async () => {
    const artifact = await readFile(generatedSnippetsPath, 'utf8');

    expect(buildSnippets(DEFAULT_GENERATION_SETTINGS)).toBe(artifact);
  });

  test('documents exactly the prefixes of all snippets', async () => {
    const documentation = await readFile(snippetDocumentationPath, 'utf8');
    const generatedPrefixes = [
      ...new Set(
        Object.values(buildWith({ libraries: SNIPPET_LIBRARIES })).map(
          ({ prefix }) => prefix,
        ),
      ),
    ].toSorted();

    expect(parseDocumentedSnippetPrefixes(documentation)).toEqual(
      generatedPrefixes,
    );
  });

  test('keeps package configuration defaults aligned with generation defaults', async () => {
    const manifest = await readFile(packageManifestPath, 'utf8');

    expect(parseManifestGenerationDefaults(manifest)).toEqual(
      DEFAULT_GENERATION_SETTINGS,
    );
  });

  test('keeps the explicit React import snippet nonempty', () => {
    const importReact = requireSnippet(defaultSnippets(), 'importReact');

    expect(importReact.body).toEqual(["import React from 'react'"]);
  });

  test('keeps generated transforms intact when parsing search results', () => {
    const useState = requireSnippet(defaultSnippets(), 'useState');
    const expectedBody =
      'const [${2:first}, set${2/(.*)/${1:/capitalize}/}] = useState(${3:second})';

    expect(useState.body).toEqual([expectedBody]);
    expect(parseSnippet(useState.body)).toBe(expectedBody);
    expect(parseSnippet(expectedBody)).toBe(expectedBody);
  });

  test('reserves tabstop one for file names without changing rnxf numbering', () => {
    const snippets = defaultSnippets();
    const conflictingBodies = Object.values(snippets).filter((snippet) => {
      const body = snippet.body.join('\n');
      return (
        body.includes('${1:${TM_FILENAME_BASE') && body.includes('${1:first}')
      );
    });
    const rnxf = requireSnippet(snippets, 'reactNativeExtendedFunctional');

    expect(conflictingBodies).toEqual([]);
    expect(rnxf.body.join('\n')).toContain(
      `const ${componentName} = ({ ${'${2:props}'} }) => {`,
    );
    expect(rnxf.body.join('\n')).toContain(
      'const [${3:state}, ${4:setState}] = useState(${5:initialState})',
    );
  });

  test('emits unique keys and only scope-disjoint duplicate prefixes', () => {
    const entries = Object.entries(defaultSnippets());
    const values = entries.map(([, snippet]) => snippet);
    const prefixes = new Map<string, Set<string>>();

    expect(new Set(entries.map(([key]) => key)).size).toBe(values.length);
    expect(values.every((snippet) => !Object.hasOwn(snippet, 'key'))).toBe(
      true,
    );

    for (const snippet of values) {
      const scopes = new Set(snippet.scope.split(','));
      const existingScopes = prefixes.get(snippet.prefix);
      const overlap = existingScopes
        ? [...scopes].some((scope) => existingScopes.has(scope))
        : false;

      expect(overlap).toBe(false);
      prefixes.set(
        snippet.prefix,
        new Set([...(existingScopes ?? []), ...scopes]),
      );
    }
  });

  test('normalizes valid scopes and reports ignored values', () => {
    const warnings: string[] = [];
    const snippets = parseGeneratedSnippets(
      buildSnippets(
        {
          ...DEFAULT_GENERATION_SETTINGS,
          languageScopes: ' javascript , typescriptreact, javascript, invalid ',
        },
        (warning) => warnings.push(warning),
      ),
    );

    expect(requireSnippet(snippets, 'importReact').scope).toBe(
      'javascript,typescriptreact',
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('invalid');
  });

  test('applies every generation setting to compiled output', () => {
    const legacyReact = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        importReactOnTop: true,
        languageScopes: 'javascriptreact',
        typescript: false,
      }),
    );
    const interfaces = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        typescriptPropsStatePrefix: 'interface',
      }),
    );
    const divWrappedComponents = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        componentWrapper: 'div',
      }),
    );
    const componentNamedProps = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        typescriptPropsNaming: 'component',
      }),
    );
    const componentNamedInterfaces = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        typescriptPropsNaming: 'component',
        typescriptPropsStatePrefix: 'interface',
      }),
    );
    const directoryNamedComponents = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        componentNameSource: 'directoryForIndex',
        typescriptPropsNaming: 'component',
      }),
    );

    expect(legacyReact.typescriptReactClassComponent).toBeUndefined();
    expect(
      requireSnippet(legacyReact, 'reactFunctionalComponent').body[0],
    ).toBe("import React from 'react'");
    expect(requireSnippet(legacyReact, 'reactFunctionalComponent').scope).toBe(
      'javascriptreact',
    );
    expect(
      requireSnippet(interfaces, 'typescriptReactClassComponent').body,
    ).toContain('interface Props {}');
    expect(
      requireSnippet(interfaces, 'typescriptReactClassComponent').body,
    ).toContain('interface State {}');
    expect(
      requireSnippet(divWrappedComponents, 'reactFunctionalComponent').body,
    ).toContain('    <div>${2:first}</div>');
    expect(
      requireSnippet(divWrappedComponents, 'typescriptReactClassComponent')
        .body,
    ).toContain('      <div>${2:first}</div>');
    expect(
      requireSnippet(componentNamedProps, 'typescriptReactFunctionalComponent')
        .body,
    ).toContain(`type ${componentName}Props = {}`);
    expect(
      requireSnippet(componentNamedProps, 'typescriptReactFunctionalComponent')
        .body,
    ).toContain(
      `export default function ${componentName}({}: ${componentName}Props) {`,
    );
    expect(
      requireSnippet(
        componentNamedInterfaces,
        'typescriptReactFunctionalComponent',
      ).body,
    ).toContain(`interface ${componentName}Props {}`);
    expect(
      requireSnippet(directoryNamedComponents, 'reactFunctionalComponent').body,
    ).toContain(`export default function ${directoryNameForIndex}() {`);
    expect(
      requireSnippet(
        directoryNamedComponents,
        'typescriptReactFunctionalComponent',
      ).body,
    ).toContain(`type ${directoryNameForIndex}Props = {}`);
    expect(
      requireSnippet(directoryNamedComponents, 'reactNativeFunctionalComponent')
        .body,
    ).toContain(`export default function ${directoryNameForIndex}() {`);
  });

  test('declares the props and state of an error boundary as configured', () => {
    expect(errorBoundaryDeclarations({})).toEqual([
      'type Props = { children: ReactNode; fallback: ReactNode };',
      'type State = { hasError: boolean };',
      `export class ${componentName} extends Component<Props, State> {`,
    ]);
    expect(
      errorBoundaryDeclarations({
        typescriptPropsNaming: 'component',
        typescriptPropsStatePrefix: 'interface',
      }),
    ).toEqual([
      `interface ${componentName}Props { children: ReactNode; fallback: ReactNode }`,
      'interface State { hasError: boolean }',
      `export class ${componentName} extends Component<${componentName}Props, State> {`,
    ]);
  });

  test('imports React in every file with JSX when the setting is on', () => {
    const withoutReact = Object.values(
      buildWith({ importReactOnTop: true, libraries: SNIPPET_LIBRARIES }),
    )
      .filter(({ body }) => {
        const code = body.join('\n');
        return (
          /^import /m.test(code) &&
          /<\/|\/>/.test(code) &&
          !/^import React\b/m.test(code)
        );
      })
      .map(({ prefix }) => prefix);

    // React 19 and Next.js do not need the import.
    expect(withoutReact).toEqual(['tsrafref', 'nxlayout']);
  });

  test('applies directory-derived names to every component scaffold', () => {
    const snippets = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        componentNameSource: 'directoryForIndex',
      }),
    );
    const namedComponentSources = componentSnippetSources.filter((snippet) =>
      snippet.body.some((line) => line.includes(Placeholders.ComponentName)),
    );

    expect(namedComponentSources).toHaveLength(41);
    for (const snippet of namedComponentSources) {
      expect(requireSnippet(snippets, snippet.key).body.join('\n')).toContain(
        directoryNameForIndex,
      );
    }
  });

  test('derives valid identifiers from filenames of any casing', () => {
    const snippets = defaultSnippets();

    expect(requireSnippet(snippets, 'routeWithLoaderAction').body).toContain(
      `function ${componentName}() {`,
    );
    expect(requireSnippet(snippets, 'reduxSlice').body).toContain(
      `const ${Mappings.SliceFileName} = createSlice({`,
    );
    expect(
      requireSnippet(snippets, 'reduxSliceWithExtraReducers').body,
    ).toContain(`const ${Mappings.SliceFileName} = createSlice({`);
    expect(requireSnippet(snippets, 'setupReactTest').body).toContain(
      `import { ${Mappings.TestedComponentName} } from '${Mappings.TestedComponentPath}'`,
    );
  });

  test('renames slices only when the filename is not a valid identifier', () => {
    const pattern = Mappings.SliceFileName.match(
      /TM_FILENAME_BASE\/(.+?)\/\$\{1\}/,
    )?.[1];
    if (!pattern) throw new Error('Expected SliceFileName to define a pattern');
    const isPassedThrough = (name: string) =>
      new RegExp(pattern).exec(name)?.[1] !== undefined;

    expect(isPassedThrough('UserSlice')).toBe(true);
    expect(isPassedThrough('userSlice')).toBe(true);
    expect(isPassedThrough('delete_modal')).toBe(true);
    expect(isPassedThrough('delete-modal')).toBe(false);
    expect(isPassedThrough('user profile')).toBe(false);
  });

  test('uses defaults for empty scopes but rejects nonempty invalid scopes', () => {
    const snippets = parseGeneratedSnippets(
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        languageScopes: ' ,  ',
      }),
    );

    expect(requireSnippet(snippets, 'importReact').scope).toBe(
      DEFAULT_GENERATION_SETTINGS.languageScopes,
    );
    expect(() =>
      buildSnippets({
        ...DEFAULT_GENERATION_SETTINGS,
        languageScopes: 'invalid, also-invalid',
      }),
    ).toThrow(LanguageScopesError);
  });

  test('intersects source scopes with configured scopes', () => {
    const configuredScopes = resolveLanguageScopes(
      'javascript, typescriptreact',
    );

    expect(
      resolveSnippetScopes(configuredScopes, {
        key: 'importReact',
        scope: 'typescript, typescriptreact, typescriptreact',
      }),
    ).toEqual(['typescriptreact']);
    expect(
      resolveSnippetScopes(configuredScopes, {
        key: 'importReact',
        scope: 'typescript',
      }),
    ).toEqual([]);
  });

  test('emits usable Redux and language-specific router scaffolds', () => {
    const snippets = defaultSnippets();
    const reduxApi = requireSnippet(snippets, 'reduxApi').body.join('\n');
    const reduxSlice = requireSnippet(
      snippets,
      'reduxSliceWithExtraReducers',
    ).body.join('\n');
    const javascriptRoute = requireSnippet(snippets, 'routeWithLoaderAction');
    const typescriptRoute = requireSnippet(
      snippets,
      'routeWithLoaderActionTypescript',
    );

    expect(reduxApi).toContain(
      'export const { use${4/(.*)/${1:/capitalize}/}Query } = ${2:first}Api',
    );
    expect(reduxSlice).toContain('  ${2:first},\n  status:');
    expect(javascriptRoute.scope).toBe('javascript,javascriptreact');
    expect(typescriptRoute.scope).toBe('typescriptreact');
    expect(typescriptRoute.body.join('\n')).toContain(': LoaderFunctionArgs');
    expect(typescriptRoute.body.join('\n')).toContain(': ActionFunctionArgs');
  });

  test('keeps an empty line between the imports and the code', () => {
    const crowded = Object.values(buildWith({ libraries: SNIPPET_LIBRARIES }))
      .filter(({ body }) =>
        body.some(
          (line, index) =>
            line.startsWith('import ') &&
            !/^(?:import .*)?$/.test(body[index + 1] ?? ''),
        ),
      )
      .map(({ prefix }) => prefix);

    expect(crowded).toEqual([]);
  });

  test('offers snippets with types only in TypeScript files', () => {
    const types =
      /^\s*(?:export )?(?:type|interface) |import type |, type |: Props\b|\buse\w+<|\bas const\b/;
    const typed = Object.values(buildWith({ libraries: SNIPPET_LIBRARIES }))
      .filter(
        ({ body, scope }) =>
          scope.includes('javascript') && body.some((line) => types.test(line)),
      )
      .map(({ prefix }) => prefix);

    expect(typed).toEqual([]);
  });

  test('offers the same snippets in .js files as in .jsx files', () => {
    const snippets = Object.values(buildWith({ libraries: SNIPPET_LIBRARIES }));
    const prefixesFor = (languageId: string): string[] =>
      snippets
        .filter((snippet) =>
          isGeneratedSnippetAvailableForLanguage(snippet, languageId),
        )
        .map(({ prefix }) => prefix);

    // VS Code gives `.js` files the language `javascript`, also with JSX.
    expect(prefixesFor('javascript')).toEqual(prefixesFor('javascriptreact'));
    expect(prefixesFor('typescript')).not.toContain('rsus');
  });

  test('says when a call needs an import that the snippet leaves out', () => {
    const snippets = defaultSnippets();

    for (const key of ['createContext', 'createRef', 'reactViewTransition']) {
      expect(requireSnippet(snippets, key).description).toContain(
        'import from react',
      );
    }
  });

  test('says that React 19 ignores PropTypes wherever they appear', () => {
    const silent = Object.values(defaultSnippets())
      .filter(
        ({ body, description }) =>
          /propTypes/i.test(body.join('\n')) !==
          Boolean(description?.endsWith('(React 19 ignores PropTypes)')),
      )
      .map(({ prefix }) => prefix);

    expect(silent).toEqual([]);
  });

  test('shows in the README what the snippet inserts', async () => {
    const readme = await readFile(
      fileURLToPath(new URL('../README.md', import.meta.url)),
      'utf8',
    );
    const { body } = requireSnippet(
      defaultSnippets(),
      'typescriptReactArrowFunctionExportComponent',
    );
    const inserted = body
      .join('\n')
      .replaceAll(Mappings.ComponentFileName, 'UserCard')
      .replaceAll(/\$\{\d:(\w+)\}/g, '$1');

    expect(/```tsx\n(.*?)\n```/s.exec(readme)?.[1]).toBe(inserted);
  });

  test('removes only a React import and its adjacent separator', () => {
    const body = [
      "import React from 'react'",
      '',
      'const firstLine = true',
      '',
      'const secondLine = true',
    ];

    expect(replaceOrRemoveReactImport(body)).toEqual([
      'const firstLine = true',
      '',
      'const secondLine = true',
    ]);
    expect(
      replaceOrRemoveReactImport([
        "import React, { useState } from 'react'",
        '',
        'const value = useState()',
      ]),
    ).toEqual([
      "import { useState } from 'react'",
      '',
      'const value = useState()',
    ]);
  });
});

describe('file names', () => {
  test('names an index file after its folder on every platform', () => {
    const pattern = transformPattern(
      Mappings.ComponentDirectoryNameForIndex,
      'TM_FILEPATH',
    );

    expect(pattern.exec('/app/button-group/index.tsx')?.[1]).toBe(
      'button-group',
    );
    expect(pattern.exec('C:\\app\\button-group\\index.tsx')?.[1]).toBe(
      'button-group',
    );
    expect(pattern.exec('C:\\app\\button.tsx')?.[2]).toBe('button');
  });

  test('imports the tested component without the suffix of the test', () => {
    const name = transformPattern(
      Mappings.TestedComponentName,
      'TM_FILENAME_BASE',
    );
    const path = transformPattern(Mappings.TestedComponentPath, 'TM_FILEPATH');

    expect(name.exec('user-card.test')?.[1]).toBe('user-card');
    expect(name.exec('UserCard.spec')?.[1]).toBe('UserCard');
    expect(name.exec('UserCard')?.[1]).toBe('UserCard');
    expect(path.exec('/app/user-card.test.tsx')?.slice(1)).toEqual([
      undefined,
      'user-card',
    ]);
    for (const separator of ['/', '\\']) {
      const file = ['app', '__tests__', 'user-card.test.tsx'].join(separator);
      expect(path.exec(file)?.slice(1)).toEqual([
        `${separator}__tests__${separator}`,
        'user-card',
      ]);
    }
  });
});

describe('snippet choice and code style', () => {
  const everything = { libraries: SNIPPET_LIBRARIES };

  test('describes every snippet for the search', () => {
    const undescribed = Object.entries(buildWith(everything)).filter(
      ([, { description }]) => !description,
    );

    expect(undescribed).toEqual([]);
  });

  test('changes only line ends when semicolons are on', () => {
    const withSemicolons = buildWith({ ...everything, semicolons: true });
    const without = buildWith(everything);

    expect(
      bodies(withSemicolons).map(({ body, key }) => ({
        body: body.map((line) => line.replace(/;$/, '')),
        key,
      })),
    ).toEqual(bodies(without));
    expect(requireSnippet(withSemicolons, 'reactFunctionalComponent').body)
      .toMatchInlineSnapshot(`
        [
          "export default function \${1:\${TM_FILENAME_BASE/(.*)/\${1:/pascalcase}/}}() {",
          "  return (",
          "    <>\${2:first}</>",
          "  );",
          "}",
          "",
        ]
      `);
  });

  test('uses only one kind of quotes', () => {
    const lines = Object.values(
      buildWith({ ...everything, quotes: 'double' }),
    ).flatMap(({ body }) => body);

    expect(lines.filter((line) => line.includes("'"))).toEqual([]);
    expect(lines).toContain('import React from "react"');
  });

  test('imports React Router from the package of the selected version', () => {
    const current = buildWith({});
    const versionSix = buildWith({ reactRouterPackage: 'react-router-dom' });

    expect(requireSnippet(current, 'importCreateBrowserRouter').body).toEqual([
      "import { createBrowserRouter } from 'react-router'",
      "import { RouterProvider } from 'react-router/dom'",
    ]);
    expect(
      requireSnippet(versionSix, 'importCreateBrowserRouter').body,
    ).toEqual([
      "import { createBrowserRouter, RouterProvider } from 'react-router-dom'",
    ]);
    expect(JSON.stringify(current)).not.toContain('react-router-dom');
    expect(JSON.stringify(versionSix)).not.toMatch(/'react-router(?:\/dom)?'/);
  });

  test('adds libraries on request and reports unknown ones', () => {
    const warnings: string[] = [];
    const build = (settings: Partial<GenerationSettings>) =>
      parseGeneratedSnippets(
        buildSnippets(
          { ...DEFAULT_GENERATION_SETTINGS, ...settings },
          (warning) => warnings.push(warning),
        ),
      );

    expect(build({}).zodObject).toBeUndefined();
    const zod = build({ libraries: ['zod', 'zod', 'jquery'] });
    expect(requireSnippet(zod, 'zodInfer').scope).toBe(
      'typescript,typescriptreact',
    );
    expect(zod.zustandStore).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('jquery');
    expect(
      build({ libraries: ['zod'], typescript: false }).zodInfer,
    ).toBeUndefined();
  });

  test('leaves out legacy snippets on request', () => {
    const modern = buildWith({ ...everything, legacySnippets: false });
    // React has no function component that catches errors.
    const errorBoundaries = [
      'reactErrorBoundary',
      'reactErrorBoundaryTypescript',
    ];
    const legacyCode = Object.entries(modern).filter(
      ([key, { body }]) =>
        !errorBoundaries.includes(key) &&
        /PropTypes|connect\(|extends (?:Pure)?Component|this\.(?:props|state|setState)/.test(
          body.join('\n'),
        ),
    );
    const all = buildWith(everything);

    expect(legacyCode).toEqual([]);
    expect([...LEGACY_SNIPPETS].filter((key) => !all[key])).toEqual([]);
    expect(modern.reactArrowFunctionExportComponent).toBeDefined();
  });

  test('offers test snippets in test files and components as templates', () => {
    const snippets = defaultSnippets();

    expect(requireSnippet(snippets, 'testBlock').include).toContain(
      '*[._-]{test,tests,spec,specs,cy,e2e}.*',
    );
    expect(requireSnippet(snippets, 'reactRootTypescript').isFileTemplate).toBe(
      true,
    );
    for (const { body, key } of componentSnippetSources) {
      expect(requireSnippet(snippets, key).isFileTemplate ?? false).toBe(
        usesFileName(body),
      );
    }
  });
});

describe('reload check', () => {
  test('finds a snippet that tells two generated files apart', () => {
    const fragment = buildWith({});
    const div = buildWith({ componentWrapper: 'div' });
    const probe = findSnippetProbe(fragment, div);

    expect(probe?.expected).toBe(true);
    expect(probe?.body).toContain('<div>');
    expect(findSnippetProbe(fragment, fragment)).toBeUndefined();
  });

  test('looks for a missing snippet when the new file only has fewer', () => {
    const probe = findSnippetProbe(
      buildWith({}),
      buildWith({ languageScopes: 'javascript' }),
    );

    expect(probe?.expected).toBe(false);
    expect(probe?.languageId).not.toBe('javascript');
  });
});

describe('generated snippet persistence', () => {
  test('serializes atomic writes and reports whether content changed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'snippet-generation-'));
    const filePath = join(directory, 'generated.code-snippets');

    try {
      expect(await persistGeneratedSnippets(filePath, 'initial')).toBe(true);
      expect(await persistGeneratedSnippets(filePath, 'initial')).toBe(false);

      const changes = await Promise.all([
        persistGeneratedSnippets(filePath, 'first'),
        persistGeneratedSnippets(filePath, 'second'),
        persistGeneratedSnippets(filePath, 'third'),
      ]);

      expect(changes).toEqual([true, true, true]);
      expect(await readFile(filePath, 'utf8')).toBe('third');
      expect(await readdir(directory)).toEqual(['generated.code-snippets']);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});

describe('generated snippet search scope', () => {
  test('matches complete comma-separated language identifiers', () => {
    const snippet = { scope: ' javascript, typescriptreact ' };

    expect(isGeneratedSnippetAvailableForLanguage(snippet, 'javascript')).toBe(
      true,
    );
    expect(
      isGeneratedSnippetAvailableForLanguage(snippet, 'typescriptreact'),
    ).toBe(true);
    expect(isGeneratedSnippetAvailableForLanguage(snippet, 'typescript')).toBe(
      false,
    );
    expect(isGeneratedSnippetAvailableForLanguage(snippet, '')).toBe(false);
  });

  test('validates the complete generated snippet shape', () => {
    expect(
      parseGeneratedSnippetCatalog({
        valid: {
          prefix: 'valid',
          body: ['const valid = true'],
          description: 'Valid snippet',
          scope: 'javascript',
        },
      }),
    ).toEqual({
      valid: {
        prefix: 'valid',
        body: ['const valid = true'],
        description: 'Valid snippet',
        scope: 'javascript',
      },
    });
    expect(() =>
      parseGeneratedSnippetCatalog({
        invalid: {
          key: 'invalid',
          prefix: 'invalid',
          body: [''],
          scope: 'javascript',
        },
      }),
    ).toThrow('Generated snippet catalog entry');
    expect(() =>
      parseGeneratedSnippetCatalog({
        invalid: {
          prefix: 'invalid',
          body: 'not-an-array',
          scope: 'javascript',
        },
      }),
    ).toThrow('Generated snippet catalog entry');
  });
});
