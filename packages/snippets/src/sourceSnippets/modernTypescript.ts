import { Placeholders, SnippetMapping, TYPESCRIPT_SCOPE } from '../types';

type ModernTypescriptMapping = {
  reactErrorBoundaryTypescript: 'rerrb';
  reactRootTypescript: 'rroot';
  typescriptContext: 'tsctx';
  typescriptReactArrowFunctionComponentWithRef: 'tsrafref';
  typescriptReduxHooks: 'tsrxhooks';
  typescriptReduxSlice: 'tsrxslice';
  typescriptReduxThunk: 'tsrxthunk';
  typescriptUseActionState: 'tsuas';
  typescriptUseReducer: 'tsured';
  typescriptUseRef: 'tsuref';
  typescriptUseState: 'tsus';
};

export type ModernTypescriptSnippet = SnippetMapping<ModernTypescriptMapping>;

const useState: ModernTypescriptSnippet = {
  key: 'typescriptUseState',
  prefix: 'tsus',
  body: [
    `const [${Placeholders.FirstTab}, set${Placeholders.Capitalize}] = useState<${Placeholders.SecondTab}>(${Placeholders.ThirdTab});`,
  ],
  description: 'useState with a type',
  scope: TYPESCRIPT_SCOPE,
};

const useRef: ModernTypescriptSnippet = {
  key: 'typescriptUseRef',
  prefix: 'tsuref',
  body: [
    `const ${Placeholders.FirstTab} = useRef<\${3:HTMLDivElement}>(null);`,
  ],
  description: 'useRef for an element',
  scope: TYPESCRIPT_SCOPE,
};

const useReducer: ModernTypescriptSnippet = {
  key: 'typescriptUseReducer',
  prefix: 'tsured',
  body: [
    `type State = { ${Placeholders.FirstTab}: ${Placeholders.SecondTab} };`,
    `type Action = { type: '${Placeholders.ThirdTab}' };`,
    '',
    'function reducer(state: State, action: Action): State {',
    '  switch (action.type) {',
    `    case '${Placeholders.ThirdTab}':`,
    '      return { ...state };',
    '  }',
    '}',
  ],
  description: 'State, actions and reducer for useReducer',
  scope: TYPESCRIPT_SCOPE,
};

const useActionState: ModernTypescriptSnippet = {
  key: 'typescriptUseActionState',
  prefix: 'tsuas',
  body: [
    'const [state, submitAction, isPending] = useActionState(',
    `  async (previousState: ${Placeholders.SecondTab}, formData: FormData): Promise<${Placeholders.SecondTab}> => {`,
    `    ${Placeholders.FirstTab}`,
    '  },',
    `  ${Placeholders.ThirdTab},`,
    ');',
  ],
  description: 'useActionState for a form, with types (React 19+)',
  scope: TYPESCRIPT_SCOPE,
};

const context: ModernTypescriptSnippet = {
  key: 'typescriptContext',
  prefix: 'tsctx',
  body: [
    "import { createContext, useContext } from 'react';",
    '',
    `type ${Placeholders.Capitalize}ContextValue = {`,
    `  ${Placeholders.SecondTab}: ${Placeholders.ThirdTab};`,
    '};',
    '',
    `const ${Placeholders.Capitalize}Context = createContext<${Placeholders.Capitalize}ContextValue | null>(null);`,
    '',
    `export const ${Placeholders.Capitalize}Provider = ${Placeholders.Capitalize}Context.Provider;`,
    '',
    `export const use${Placeholders.Capitalize} = () => {`,
    `  const ${Placeholders.FirstTab} = useContext(${Placeholders.Capitalize}Context);`,
    `  if (!${Placeholders.FirstTab}) {`,
    `    throw new Error('use${Placeholders.Capitalize} needs a ${Placeholders.Capitalize}Provider');`,
    '  }',
    '',
    `  return ${Placeholders.FirstTab};`,
    '};',
  ],
  description: 'Creates a typed context with its provider and hook',
  scope: TYPESCRIPT_SCOPE,
};

const componentWithRef: ModernTypescriptSnippet = {
  key: 'typescriptReactArrowFunctionComponentWithRef',
  prefix: 'tsrafref',
  body: [
    "import type { ComponentProps } from 'react';",
    '',
    `type Props = ComponentProps<'\${2:div}'>;`,
    '',
    `export const ${Placeholders.ComponentName} = ({ ref, ...props }: Props) => {`,
    '  return <${2:div} ref={ref} {...props} />;',
    '};',
  ],
  description: 'Creates a component that takes ref as a prop (React 19+)',
  scope: 'typescriptreact',
};

const errorBoundary: ModernTypescriptSnippet = {
  key: 'reactErrorBoundaryTypescript',
  prefix: 'rerrb',
  body: [
    "import { Component, type ErrorInfo, type ReactNode } from 'react';",
    '',
    `${Placeholders.DeclareProps} { children: ReactNode; fallback: ReactNode }${Placeholders.DeclareEnd}`,
    `${Placeholders.DeclareState} { hasError: boolean }${Placeholders.DeclareEnd}`,
    '',
    `export class ${Placeholders.ComponentName} extends Component<${Placeholders.ComponentProps}, State> {`,
    '  state: State = { hasError: false };',
    '',
    '  static getDerivedStateFromError(): State {',
    '    return { hasError: true };',
    '  }',
    '',
    '  componentDidCatch(error: unknown, info: ErrorInfo) {',
    `    ${Placeholders.FirstTab}`,
    '  }',
    '',
    '  render() {',
    '    return this.state.hasError ? this.props.fallback : this.props.children;',
    '  }',
    '}',
  ],
  description: 'Creates an error boundary that shows a fallback',
  scope: TYPESCRIPT_SCOPE,
};

const reactRoot: ModernTypescriptSnippet = {
  key: 'reactRootTypescript',
  prefix: 'rroot',
  body: [
    "import React, { StrictMode } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    '',
    `import ${Placeholders.FirstTab} from './${Placeholders.FirstTab}';`,
    '',
    "createRoot(document.getElementById('root')!).render(",
    '  <StrictMode>',
    `    <${Placeholders.FirstTab} />`,
    '  </StrictMode>,',
    ');',
  ],
  description: 'Renders an app with createRoot (React 18+)',
  scope: 'typescriptreact',
  isFileTemplate: true,
};

const reduxSlice: ModernTypescriptSnippet = {
  key: 'typescriptReduxSlice',
  prefix: 'tsrxslice',
  body: [
    "import { createSlice, type PayloadAction } from '@reduxjs/toolkit';",
    '',
    'type State = {',
    `  ${Placeholders.FirstTab}: ${Placeholders.SecondTab};`,
    '};',
    '',
    'const initialState: State = {',
    `  ${Placeholders.FirstTab}: ${Placeholders.ThirdTab},`,
    '};',
    '',
    `const ${Placeholders.SliceName} = createSlice({`,
    `  name: '${Placeholders.SliceName}',`,
    '  initialState,',
    '  reducers: {',
    `    set${Placeholders.Capitalize}: (state, action: PayloadAction<${Placeholders.SecondTab}>) => {`,
    `      state.${Placeholders.FirstTab} = action.payload;`,
    '    },',
    '  },',
    '});',
    '',
    `export const { set${Placeholders.Capitalize} } = ${Placeholders.SliceName}.actions;`,
    '',
    `export default ${Placeholders.SliceName}.reducer;`,
  ],
  description: 'Creates a typed Redux Toolkit slice',
  scope: TYPESCRIPT_SCOPE,
};

const reduxThunk: ModernTypescriptSnippet = {
  key: 'typescriptReduxThunk',
  prefix: 'tsrxthunk',
  body: [
    "import { createAsyncThunk } from '@reduxjs/toolkit';",
    '',
    `export const ${Placeholders.FirstTab} = createAsyncThunk(`,
    `  '${Placeholders.SecondTab}/${Placeholders.FirstTab}',`,
    `  async (id: ${Placeholders.ThirdTab}) => {`,
    '    $0',
    '  },',
    ');',
  ],
  description: 'Creates a typed async thunk with Redux Toolkit',
  scope: TYPESCRIPT_SCOPE,
};

const reduxHooks: ModernTypescriptSnippet = {
  key: 'typescriptReduxHooks',
  prefix: 'tsrxhooks',
  body: [
    "import { useDispatch, useSelector } from 'react-redux';",
    '',
    `import type { AppDispatch, RootState } from '\${2:./store}';`,
    '',
    'export const useAppDispatch = useDispatch.withTypes<AppDispatch>();',
    'export const useAppSelector = useSelector.withTypes<RootState>();',
  ],
  description: 'Typed useAppDispatch and useAppSelector (React Redux 9.1+)',
  scope: TYPESCRIPT_SCOPE,
  isFileTemplate: true,
};

export default [
  componentWithRef,
  context,
  errorBoundary,
  reactRoot,
  reduxHooks,
  reduxSlice,
  reduxThunk,
  useActionState,
  useReducer,
  useRef,
  useState,
];
