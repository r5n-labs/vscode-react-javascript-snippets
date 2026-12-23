import { JAVASCRIPT_SCOPE, Placeholders, SnippetMapping } from '../types';

type ModernReactMapping = {
  importCreateRoot: 'imrdc';
  reactActivity: 'ract';
  reactArrowFunctionComponentWithRef: 'rafref';
  reactLazy: 'rlazy';
  reactRoot: 'rroot';
  reactViewTransition: 'rvt';
};

export type ModernReactSnippet = SnippetMapping<ModernReactMapping>;

const JSX_SCOPE = 'javascriptreact,typescriptreact';

const importCreateRoot: ModernReactSnippet = {
  key: 'importCreateRoot',
  prefix: 'imrdc',
  body: ["import { createRoot } from 'react-dom/client';"],
  description: 'Imports createRoot from ReactDOM (React 18+)',
};

const reactRoot: ModernReactSnippet = {
  key: 'reactRoot',
  prefix: 'rroot',
  body: [
    "import { StrictMode } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    '',
    `import ${Placeholders.FirstTab} from './${Placeholders.FirstTab}';`,
    '',
    "createRoot(document.getElementById('root')).render(",
    '  <StrictMode>',
    `    <${Placeholders.FirstTab} />`,
    '  </StrictMode>,',
    ');',
  ],
  description: 'Renders an app with createRoot (React 18+)',
  scope: JAVASCRIPT_SCOPE,
  isFileTemplate: true,
};

const reactLazy: ModernReactSnippet = {
  key: 'reactLazy',
  prefix: 'rlazy',
  body: [
    `const ${Placeholders.FirstTab} = lazy(() => import('${Placeholders.SecondTab}'));`,
  ],
  description: 'Loads a component on demand; render it inside Suspense',
};

const reactActivity: ModernReactSnippet = {
  key: 'reactActivity',
  prefix: 'ract',
  body: [
    `<Activity mode={${Placeholders.FirstTab} ? 'visible' : 'hidden'}>`,
    `  ${Placeholders.SecondTab}`,
    '</Activity>',
  ],
  description: 'Hides children and keeps their state (React 19.2+)',
  scope: JSX_SCOPE,
};

const reactViewTransition: ModernReactSnippet = {
  key: 'reactViewTransition',
  prefix: 'rvt',
  body: ['<ViewTransition>', `  ${Placeholders.FirstTab}`, '</ViewTransition>'],
  description: 'Animates children in a transition (React 19.3+)',
  scope: JSX_SCOPE,
};

const reactArrowFunctionComponentWithRef: ModernReactSnippet = {
  key: 'reactArrowFunctionComponentWithRef',
  prefix: 'rafref',
  body: [
    "import React from 'react';",
    '',
    `export const ${Placeholders.ComponentName} = ({ ref, ...props }) => {`,
    `  return <${Placeholders.FirstTab} ref={ref} {...props} />;`,
    '};',
  ],
  description: 'Creates a component that takes ref as a prop (React 19+)',
};

export default [
  importCreateRoot,
  reactActivity,
  reactArrowFunctionComponentWithRef,
  reactLazy,
  reactRoot,
  reactViewTransition,
];
