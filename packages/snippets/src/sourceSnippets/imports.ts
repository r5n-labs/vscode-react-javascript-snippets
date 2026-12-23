import { Placeholders, SnippetMapping } from '../types';

import { reactWithMemo } from './sharedSnippets';

type ImportsMappings = {
  import: 'imp';
  importAs: 'ima';
  importBrowserRouter: 'imbr';
  importBrowserRouterWithRouteAndNavLink: 'imrr';
  importDestructing: 'imd';
  importEverything: 'ime';
  importNoModuleName: 'imn';
  importPropTypes: 'impt';
  importReact: 'imr';
  importReactDom: 'imrd';
  importReactWithComponent: 'imrc';
  importReactWithComponentAndPropTypes: 'imrcp';
  importReactWithMemo: 'imrm';
  importReactWithMemoAndPropTypes: 'imrmp';
  importReactWithPureComponent: 'imrpc';
  importReactWithPureComponentAndPropTypes: 'imrpcp';
  importReactWithUseState: 'imrs';
  importReactWithUseStateAndUseEffect: 'imrse';
  importReduxConnect: 'redux';
  importRouterLink: 'imbrl';
  importRouterNavLink: 'imbrnl';
  importRouterRoutes: 'imrrs';
  importRouterSetup: 'imbrc';
  importCreateBrowserRouter: 'imcbr';
  importUseLoaderData: 'imld';
  importUseFetcher: 'imfet';
  importUseNavigate: 'imnav';
  importUseParams: 'impar';
  importUseSearchParams: 'imsp';
};

export type ImportsSnippet = SnippetMapping<ImportsMappings>;

/**
 * react, react-dom & prop-types
 */
const importReact: ImportsSnippet = {
  key: 'importReact',
  prefix: 'imr',
  body: ["import React from 'react';"],
  description: 'Imports React',
};

const importReactDom: ImportsSnippet = {
  key: 'importReactDom',
  prefix: 'imrd',
  body: ["import ReactDOM from 'react-dom';"],
  description: 'Imports ReactDOM',
};

const importReactWithComponent: ImportsSnippet = {
  key: 'importReactWithComponent',
  prefix: 'imrc',
  body: ["import React, { Component } from 'react';"],
  description: 'Imports Component from React',
};

const importReactWithComponentAndPropTypes: ImportsSnippet = {
  key: 'importReactWithComponentAndPropTypes',
  prefix: 'imrcp',
  body: [
    "import React, { Component } from 'react';",
    "import PropTypes from 'prop-types';",
    '',
  ],
  description: 'Imports Component from React and PropTypes',
};

const importReactWithPureComponent: ImportsSnippet = {
  key: 'importReactWithPureComponent',
  prefix: 'imrpc',
  body: ["import React, { PureComponent } from 'react';"],
  description: 'Imports PureComponent from React',
};

const importReactWithPureComponentAndPropTypes: ImportsSnippet = {
  key: 'importReactWithPureComponentAndPropTypes',
  prefix: 'imrpcp',
  body: [
    "import React, { PureComponent } from 'react';",
    "import PropTypes from 'prop-types';",
    '',
  ],
  description: 'Imports PureComponent from React and PropTypes',
};

const importReactWithUseState: ImportsSnippet = {
  key: 'importReactWithUseState',
  prefix: 'imrs',
  body: ["import React, { useState } from 'react';"],
  description: 'Imports useState from React',
};

const importReactWithUseStateAndUseEffect: ImportsSnippet = {
  key: 'importReactWithUseStateAndUseEffect',
  prefix: 'imrse',
  body: ["import React, { useState, useEffect } from 'react';"],
  description: 'Imports useState and useEffect from React',
};

const importReactWithMemo: ImportsSnippet = {
  key: 'importReactWithMemo',
  prefix: 'imrm',
  body: reactWithMemo,
  description: 'Imports memo from React',
};

const importReactWithMemoAndPropTypes: ImportsSnippet = {
  key: 'importReactWithMemoAndPropTypes',
  prefix: 'imrmp',
  body: [...reactWithMemo, "import PropTypes from 'prop-types';", ''],
  description: 'Imports memo from React and PropTypes',
};

const importPropTypes: ImportsSnippet = {
  key: 'importPropTypes',
  prefix: 'impt',
  body: ["import PropTypes from 'prop-types';"],
  description: 'Imports PropTypes',
};

/**
 * react-router
 */

const importBrowserRouter: ImportsSnippet = {
  key: 'importBrowserRouter',
  prefix: 'imbr',
  body: ["import { BrowserRouter as Router } from 'react-router';"],
  description: 'Imports BrowserRouter as Router from React Router',
};

const importBrowserRouterWithRouteAndNavLink: ImportsSnippet = {
  key: 'importBrowserRouterWithRouteAndNavLink',
  prefix: 'imrr',
  body: [
    "import { BrowserRouter as Router, Route, NavLink } from 'react-router';",
    '',
  ],
  description: 'Imports BrowserRouter, Route and NavLink from React Router',
};

const importRouterSetup: ImportsSnippet = {
  key: 'importRouterSetup',
  prefix: 'imbrc',
  body: ["import { Routes, Route, NavLink, Link } from 'react-router';"],
  description: 'Imports Routes, Route, NavLink and Link from React Router',
};

const importRouterRoutes: ImportsSnippet = {
  key: 'importRouterRoutes',
  prefix: 'imrrs',
  body: ["import { Routes, Route } from 'react-router';"],
  description: 'Imports Routes and Route from React Router',
};

const importUseNavigate: ImportsSnippet = {
  key: 'importUseNavigate',
  prefix: 'imnav',
  body: ["import { useNavigate } from 'react-router';"],
  description: 'Imports useNavigate from React Router',
};

const importUseParams: ImportsSnippet = {
  key: 'importUseParams',
  prefix: 'impar',
  body: ["import { useParams } from 'react-router';"],
  description: 'Imports useParams from React Router',
};

const importUseSearchParams: ImportsSnippet = {
  key: 'importUseSearchParams',
  prefix: 'imsp',
  body: ["import { useSearchParams } from 'react-router';"],
  description: 'Imports useSearchParams from React Router',
};

const importCreateBrowserRouter: ImportsSnippet = {
  key: 'importCreateBrowserRouter',
  prefix: 'imcbr',
  body: [
    "import { createBrowserRouter } from 'react-router';",
    "import { RouterProvider } from 'react-router/dom';",
  ],
  description: 'React Router v6.4+ data-router imports',
};

const importUseLoaderData: ImportsSnippet = {
  key: 'importUseLoaderData',
  prefix: 'imld',
  body: ["import { useLoaderData } from 'react-router';"],
  description: 'React Router v6.4+ useLoaderData import',
};

const importUseFetcher: ImportsSnippet = {
  key: 'importUseFetcher',
  prefix: 'imfet',
  body: ["import { useFetcher } from 'react-router';"],
  description: 'React Router v6.4+ useFetcher import',
};

const importRouterLink: ImportsSnippet = {
  key: 'importRouterLink',
  prefix: 'imbrl',
  body: ["import { Link } from 'react-router';"],
  description: 'Imports Link from React Router',
};

const importRouterNavLink: ImportsSnippet = {
  key: 'importRouterNavLink',
  prefix: 'imbrnl',
  body: ["import { NavLink } from 'react-router';"],
  description: 'Imports NavLink from React Router',
};

/**
 * Others
 */

const importSnippet: ImportsSnippet = {
  key: 'import',
  prefix: 'imp',
  body: [`import ${Placeholders.SecondTab} from '${Placeholders.FirstTab}';`],
  description: 'Imports the default export of a module',
};

const importNoModuleName: ImportsSnippet = {
  key: 'importNoModuleName',
  prefix: 'imn',
  body: [`import '${Placeholders.FirstTab}';`],
  description: 'Imports a module only for its side effects',
};

const importDestructing: ImportsSnippet = {
  key: 'importDestructing',
  prefix: 'imd',
  body: [
    `import { ${Placeholders.SecondTab} } from '${Placeholders.FirstTab}';`,
  ],
  description: 'Imports a named export',
};

const importEverything: ImportsSnippet = {
  key: 'importEverything',
  prefix: 'ime',
  body: [
    `import * as ${Placeholders.SecondTab} from '${Placeholders.FirstTab}';`,
  ],
  description: 'Imports everything from a module as one object',
};

const importAs: ImportsSnippet = {
  key: 'importAs',
  prefix: 'ima',
  body: [
    `import { ${Placeholders.SecondTab} as ${Placeholders.ThirdTab} } from '${Placeholders.FirstTab}';`,
  ],
  description: 'Imports a named export under another name',
};

export default [
  importAs,
  importBrowserRouter,
  importBrowserRouterWithRouteAndNavLink,
  importDestructing,
  importEverything,
  importNoModuleName,
  importPropTypes,
  importReact,
  importReactDom,
  importReactWithComponent,
  importReactWithComponentAndPropTypes,
  importReactWithMemo,
  importReactWithMemoAndPropTypes,
  importReactWithPureComponent,
  importReactWithPureComponentAndPropTypes,
  importReactWithUseState,
  importReactWithUseStateAndUseEffect,
  importCreateBrowserRouter,
  importRouterLink,
  importRouterNavLink,
  importRouterRoutes,
  importRouterSetup,
  importSnippet,
  importUseFetcher,
  importUseLoaderData,
  importUseNavigate,
  importUseParams,
  importUseSearchParams,
];
