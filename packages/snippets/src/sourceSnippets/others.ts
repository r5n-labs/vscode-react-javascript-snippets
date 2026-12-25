import {
  JAVASCRIPT_SCOPE,
  JSX_SCOPE,
  Placeholders,
  SnippetMapping,
} from '../types';

type OthersMapping = {
  commentBigBlock: 'cmmb';
  anonymousFunction: 'anfn';
  bindThis: 'bnd';
  classConstructor: 'rconst';
  componentDidMount: 'cdm';
  componentDidUpdate: 'cdup';
  componentProps: 'props';
  componentSetStateFunc: 'ssf';
  componentSetStateObject: 'sst';
  componentState: 'state';
  componentWillUnmount: 'cwun';
  createContext: 'rcontext';
  createRef: 'cref';
  destructProps: 'cp';
  destructState: 'cs';
  destructingArray: 'dar';
  destructingObject: 'dob';
  emptyState: 'est';
  exportAs: 'exa';
  exportDefault: 'exp';
  exportDefaultFunction: 'edf';
  exportDefaultNamedFunction: 'ednf';
  exportDestructing: 'exd';
  exportNamedFunction: 'enf';
  forEach: 'fre';
  forIn: 'fin';
  forOf: 'fof';
  getDerivedStateFromProps: 'gdsfp';
  getSnapshotBeforeUpdate: 'gsbu';
  hocComponent: 'hoc';
  hocComponentWithRedux: 'hocredux';
  method: 'met';
  namedFunction: 'nfn';
  promise: 'prom';
  propertyGet: 'pge';
  propertySet: 'pse';
  setInterval: 'sti';
  setTimeOut: 'sto';
  shouldComponentUpdate: 'scu';
  typeofSnippet: 'tpf';
  createBrowserRouterSetup: 'rtrsetup';
  routeWithLoaderAction: 'rtrla';
  useClient: 'usc';
  useServer: 'uss';
};

export type OthersSnippet = SnippetMapping<OthersMapping>;

const exportDefault: OthersSnippet = {
  key: 'exportDefault',
  prefix: 'exp',
  body: [`export default ${Placeholders.FirstTab};`],
  description: 'Exports a default value',
};

const exportDestructing: OthersSnippet = {
  key: 'exportDestructing',
  prefix: 'exd',
  body: [
    `export { ${Placeholders.SecondTab} } from '${Placeholders.FirstTab}';`,
  ],
  description: 'Exports a named export of another module',
};

const exportAs: OthersSnippet = {
  key: 'exportAs',
  prefix: 'exa',
  body: [
    `export { ${Placeholders.SecondTab} as ${Placeholders.ThirdTab} } from '${Placeholders.FirstTab}';`,
  ],
  description: 'Exports a named export of another module under another name',
};

const exportNamedFunction: OthersSnippet = {
  key: 'exportNamedFunction',
  prefix: 'enf',
  body: [
    `export const ${Placeholders.FirstTab} = (${Placeholders.SecondTab}) => {${Placeholders.ThirdTab}};`,
  ],
  description: 'Export named function',
};

const exportDefaultFunction: OthersSnippet = {
  key: 'exportDefaultFunction',
  prefix: 'edf',
  body: [
    `export default (${Placeholders.FirstTab}) => {${Placeholders.SecondTab}};`,
  ],
  description: 'Export default function',
};

const exportDefaultNamedFunction: OthersSnippet = {
  key: 'exportDefaultNamedFunction',
  prefix: 'ednf',
  body: [
    `export default function ${Placeholders.FirstTab}(${Placeholders.SecondTab}) {${Placeholders.ThirdTab}}`,
  ],
  description: 'Export default named function',
};

const method: OthersSnippet = {
  key: 'method',
  prefix: 'met',
  body: [
    `${Placeholders.FirstTab} = (${Placeholders.SecondTab}) => {${Placeholders.ThirdTab}};`,
  ],
  description: 'Creates a method inside a class',
};

const propertyGet: OthersSnippet = {
  key: 'propertyGet',
  prefix: 'pge',
  body: [
    `get ${Placeholders.FirstTab}() {`,
    `  return this.${Placeholders.SecondTab};`,
    '}',
  ],
  description: 'Creates a getter property inside a class',
};

const propertySet: OthersSnippet = {
  key: 'propertySet',
  prefix: 'pse',
  body: [
    `set ${Placeholders.FirstTab}(${Placeholders.SecondTab}) {${Placeholders.ThirdTab}}`,
  ],
  description: 'Creates a setter property inside a class',
};

const forEach: OthersSnippet = {
  key: 'forEach',
  prefix: 'fre',
  body: [
    `${Placeholders.FirstTab}.forEach(${Placeholders.SecondTab} => {${Placeholders.ThirdTab}});`,
  ],
  description: 'Creates a forEach statement',
};

const forOf: OthersSnippet = {
  key: 'forOf',
  prefix: 'fof',
  body: [
    `for(let ${Placeholders.FirstTab} of ${Placeholders.SecondTab}) {${Placeholders.ThirdTab}}`,
  ],
  description: 'Iterates over values from an iterable object',
};

const forIn: OthersSnippet = {
  key: 'forIn',
  prefix: 'fin',
  body: [
    `for(let ${Placeholders.FirstTab} in ${Placeholders.SecondTab}) {${Placeholders.ThirdTab}}`,
  ],
  description: 'Iterates over enumerable property keys of an object',
};

const anonymousFunction: OthersSnippet = {
  key: 'anonymousFunction',
  prefix: 'anfn',
  body: [`(${Placeholders.FirstTab}) => { ${Placeholders.SecondTab} }`],
  description: 'Creates an anonymous function',
};

const namedFunction: OthersSnippet = {
  key: 'namedFunction',
  prefix: 'nfn',
  body: [
    `const ${Placeholders.FirstTab} = (${Placeholders.SecondTab}) => { ${Placeholders.ThirdTab} };`,
  ],
  description: 'Creates a named function',
};

const destructingObject: OthersSnippet = {
  key: 'destructingObject',
  prefix: 'dob',
  body: [`const {${Placeholders.SecondTab}} = ${Placeholders.FirstTab};`],
  description: 'Creates and assigns a local variable using object destructing',
};

const destructingArray: OthersSnippet = {
  key: 'destructingArray',
  prefix: 'dar',
  body: [`const [${Placeholders.SecondTab}] = ${Placeholders.FirstTab};`],
  description: 'Creates and assigns a local variable using array destructing',
};

const setInterval: OthersSnippet = {
  key: 'setInterval',
  prefix: 'sti',
  body: [
    `setInterval(() => { ${Placeholders.FirstTab} }, ${Placeholders.SecondTab});`,
  ],
  description: 'Executes the given function at specified intervals',
};

const setTimeOut: OthersSnippet = {
  key: 'setTimeOut',
  prefix: 'sto',
  body: [
    `setTimeout(() => { ${Placeholders.FirstTab} }, ${Placeholders.SecondTab});`,
  ],
  description: 'Executes the given function after the specified delay',
};

const promise: OthersSnippet = {
  key: 'promise',
  prefix: 'prom',
  body: [
    `return new Promise((resolve, reject) => { ${Placeholders.FirstTab} });`,
  ],
  description: 'Creates and returns a new Promise in the standard ES7 syntax',
};

const destructProps: OthersSnippet = {
  key: 'destructProps',
  prefix: 'cp',
  body: [`const { ${Placeholders.FirstTab} } = this.props;`],
  description: 'Creates and assigns a local variable using props destructing',
};

const destructState: OthersSnippet = {
  key: 'destructState',
  prefix: 'cs',
  body: [`const { ${Placeholders.FirstTab} } = this.state;`],
  description: 'Creates and assigns a local variable using state destructing',
};

const classConstructor: OthersSnippet = {
  key: 'classConstructor',
  prefix: 'rconst',
  body: [
    'constructor(props) {',
    '  super(props);',
    '',
    '  this.state = {',
    `     ${Placeholders.FirstTab}`,
    '  };',
    '}',
  ],
  description: 'Adds a class constructor with props and state initialization',
};

const emptyState: OthersSnippet = {
  key: 'emptyState',
  prefix: 'est',
  body: [`state = { ${Placeholders.FirstTab} };`],
  description: 'Creates an empty state class field',
};

const componentDidMount: OthersSnippet = {
  key: 'componentDidMount',
  prefix: 'cdm',
  body: [`componentDidMount() { ${Placeholders.FirstTab} }`],
  description:
    'Invoked once, only on the client (not on the server), immediately after the initial rendering occurs.',
};

const shouldComponentUpdate: OthersSnippet = {
  key: 'shouldComponentUpdate',
  prefix: 'scu',
  body: [
    `shouldComponentUpdate(nextProps, nextState) { ${Placeholders.FirstTab} }`,
  ],
  description:
    'Invoked before rendering when new props or state are being received. ',
};

const componentDidUpdate: OthersSnippet = {
  key: 'componentDidUpdate',
  prefix: 'cdup',
  body: [
    `componentDidUpdate(prevProps, prevState) { ${Placeholders.FirstTab} }`,
  ],
  description:
    "Invoked immediately after the component's updates are flushed to the DOM.",
};

const componentWillUnmount: OthersSnippet = {
  key: 'componentWillUnmount',
  prefix: 'cwun',
  body: [`componentWillUnmount() { ${Placeholders.FirstTab} }`],
  description:
    'Invoked immediately before a component is unmounted from the DOM.',
};

const getDerivedStateFromProps: OthersSnippet = {
  key: 'getDerivedStateFromProps',
  prefix: 'gdsfp',
  body: [
    `static getDerivedStateFromProps(props, state) {${Placeholders.FirstTab}}`,
  ],
  description:
    'Invoked right before calling the render method, both on the initial mount and on subsequent updates.',
};

const getSnapshotBeforeUpdate: OthersSnippet = {
  key: 'getSnapshotBeforeUpdate',
  prefix: 'gsbu',
  body: [
    `getSnapshotBeforeUpdate = (prevProps, prevState) => {${Placeholders.FirstTab}};`,
  ],
  description:
    'Called right before mutations are made (e.g. before the DOM is updated)',
};

const createContext: OthersSnippet = {
  key: 'createContext',
  prefix: 'rcontext',
  body: [
    `const ${Placeholders.FirstTab} = createContext(${Placeholders.SecondTab});`,
  ],
  description: 'Creates a context with a default value (import from react)',
};

const createRef: OthersSnippet = {
  key: 'createRef',
  prefix: 'cref',
  body: [`this.${Placeholders.FirstTab}Ref = createRef();`],
  description:
    'Creates a ref in the constructor of a class component (import from react)',
};

const componentSetStateObject: OthersSnippet = {
  key: 'componentSetStateObject',
  prefix: 'sst',
  body: [`this.setState({${Placeholders.FirstTab}});`],
  description: 'Performs a shallow merge of nextState into current state',
};

const componentSetStateFunc: OthersSnippet = {
  key: 'componentSetStateFunc',
  prefix: 'ssf',
  body: [
    `this.setState((state, props) => { return { ${Placeholders.FirstTab} }});`,
  ],
  description: 'Performs a shallow merge of nextState into current state',
};

const componentProps: OthersSnippet = {
  key: 'componentProps',
  prefix: 'props',
  body: [`this.props.${Placeholders.FirstTab}`],
  description: "Access component's props",
};

const componentState: OthersSnippet = {
  key: 'componentState',
  prefix: 'state',
  body: [`this.state.${Placeholders.FirstTab}`],
  description: "Accesses component's state",
};

const bindThis: OthersSnippet = {
  key: 'bindThis',
  prefix: 'bnd',
  body: [
    `this.${Placeholders.FirstTab} = this.${Placeholders.FirstTab}.bind(this);`,
  ],
  description: 'Binds this to a method',
};

const commentBigBlock: OthersSnippet = {
  key: 'commentBigBlock',
  prefix: 'cmmb',
  body: ['/**', ` * ${Placeholders.FirstTab}`, ' */'],
  description: 'Creates a comment block',
};

const hocComponentWithRedux: OthersSnippet = {
  key: 'hocComponentWithRedux',
  prefix: 'hocredux',
  body: [
    "import React from 'react';",
    "import { connect } from 'react-redux';",
    "import PropTypes from 'prop-types';",
    '',
    'export const mapStateToProps = state => ({});',
    '',
    'export const mapDispatchToProps = {};',
    '',
    `export const ${Placeholders.FirstTab} = (WrappedComponent) => {`,
    '  const hocComponent = ({ ...props }) => <WrappedComponent {...props} />;',
    '',
    '  hocComponent.propTypes = {};',
    '',
    '  return hocComponent;',
    '};',
    '',
    `export default WrapperComponent => connect(mapStateToProps, mapDispatchToProps)(${Placeholders.FirstTab}(WrapperComponent));`,
    '',
  ],
  description: 'Creates a higher-order component connected to Redux',
};

const hocComponent: OthersSnippet = {
  key: 'hocComponent',
  prefix: 'hoc',
  body: [
    "import React from 'react';",
    "import PropTypes from 'prop-types';",
    '',
    'export default (WrappedComponent) => {',
    '  const hocComponent = ({ ...props }) => <WrappedComponent {...props} />;',
    '',
    '  hocComponent.propTypes = {};',
    '',
    '  return hocComponent;',
    '};',
    '',
  ],
  description: 'Creates a higher-order component',
};

const typeofSnippet: OthersSnippet = {
  key: 'typeofSnippet',
  prefix: 'tpf',
  body: [`typeof ${Placeholders.FirstTab}`],
  description: 'typeof operator',
};

const createBrowserRouterSetup: OthersSnippet = {
  key: 'createBrowserRouterSetup',
  prefix: 'rtrsetup',
  body: [
    "import React from 'react';",
    "import { createBrowserRouter } from 'react-router';",
    "import { RouterProvider } from 'react-router/dom';",
    '',
    'const router = createBrowserRouter([',
    '  {',
    `    path: '/',`,
    `    element: <${Placeholders.FirstTab} />,`,
    '    children: [',
    '      {',
    `        path: '${Placeholders.SecondTab}',`,
    `        element: <${Placeholders.ThirdTab} />,`,
    '      },',
    '    ],',
    '  },',
    ']);',
    '',
    'function App() {',
    '  return <RouterProvider router={router} />;',
    '}',
    '',
    'export default App;',
  ],
  description: 'React Router v6.4+ createBrowserRouter setup',
  scope: JSX_SCOPE,
  isFileTemplate: true,
};

const routeWithLoaderAction: OthersSnippet = {
  key: 'routeWithLoaderAction',
  prefix: 'rtrla',
  body: [
    "import React from 'react';",
    "import { useLoaderData } from 'react-router';",
    '',
    `async function loader({ request, params }) {`,
    `  ${Placeholders.FirstTab}`,
    '}',
    '',
    `async function action({ request, params }) {`,
    '  const formData = await request.formData();',
    `  ${Placeholders.SecondTab}`,
    '}',
    '',
    `function ${Placeholders.ComponentName}() {`,
    '  const data = useLoaderData();',
    '',
    '  return (',
    `    <>${Placeholders.ThirdTab}</>`,
    '  );',
    '}',
    '',
    `export { loader, action };`,
    `export default ${Placeholders.ComponentName};`,
  ],
  description: 'React Router v6.4+ JavaScript route with loader and action',
  scope: JAVASCRIPT_SCOPE,
};

const useClient: OthersSnippet = {
  key: 'useClient',
  prefix: 'usc',
  body: ["'use client';", ''],
  description: 'React Client Component directive',
};

const useServer: OthersSnippet = {
  key: 'useServer',
  prefix: 'uss',
  body: ["'use server';", ''],
  description: 'React Server Action directive',
};

export default [
  exportDefault,
  exportDestructing,
  exportAs,
  exportNamedFunction,
  exportDefaultFunction,
  exportDefaultNamedFunction,
  method,
  propertyGet,
  propertySet,
  forEach,
  forOf,
  forIn,
  anonymousFunction,
  namedFunction,
  destructingObject,
  destructingArray,
  setInterval,
  setTimeOut,
  promise,
  destructProps,
  destructState,
  classConstructor,
  emptyState,
  componentDidMount,
  shouldComponentUpdate,
  componentDidUpdate,
  componentWillUnmount,
  getDerivedStateFromProps,
  getSnapshotBeforeUpdate,
  createContext,
  createRef,
  componentSetStateObject,
  componentSetStateFunc,
  componentProps,
  componentState,
  bindThis,
  commentBigBlock,
  hocComponentWithRedux,
  hocComponent,
  typeofSnippet,
  createBrowserRouterSetup,
  routeWithLoaderAction,
  useClient,
  useServer,
];
