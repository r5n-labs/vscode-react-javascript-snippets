import { Placeholders, SnippetMapping } from '../types';

type TestMapping = {
  describeBlock: 'desc';
  itAsyncBlock: 'tita';
  itBlock: 'tit';
  setupReactComponentTestWithRedux: 'srtest';
  setupReactNativeTest: 'sntest';
  setupReactNativeTestWithRedux: 'snrtest';
  setupReactTest: 'stest';
  testAsyncBlock: 'testa';
  testBlock: 'test';
};

export type TestsSnippet = SnippetMapping<TestMapping>;

/** Broad on purpose: a test file that is missed here gets no test snippets. */
export const TEST_FILES = [
  '*[._-]{test,tests,spec,specs,cy,e2e}.*',
  '{test,tests,spec,specs}.*',
  '**/{test,tests,__test__,__tests__,spec,specs,__specs__,e2e,cypress}/**',
];

const describeBlock: TestsSnippet = {
  key: 'describeBlock',
  prefix: 'desc',
  body: [
    `describe('${Placeholders.FirstTab}', () => { ${Placeholders.SecondTab} });`,
  ],
  description: 'Testing `describe` block',
  include: TEST_FILES,
};
const testBlock: TestsSnippet = {
  key: 'testBlock',
  prefix: 'test',
  body: [
    `test('should ${Placeholders.FirstTab}', () => { ${Placeholders.SecondTab} });`,
  ],
  description: 'Testing `test` block',
  include: TEST_FILES,
};
const testAsyncBlock: TestsSnippet = {
  key: 'testAsyncBlock',
  prefix: 'testa',
  body: [
    `test('should ${Placeholders.FirstTab}', async () => { ${Placeholders.SecondTab} });`,
  ],
  description: 'Testing `asynchronous test` block',
  include: TEST_FILES,
};
const itBlock: TestsSnippet = {
  key: 'itBlock',
  prefix: 'tit',
  body: [
    `it('should ${Placeholders.FirstTab}', () => { ${Placeholders.SecondTab} });`,
  ],
  description: 'Testing `it` block',
  include: TEST_FILES,
};
const itAsyncBlock: TestsSnippet = {
  key: 'itAsyncBlock',
  prefix: 'tita',
  body: [
    `it('should ${Placeholders.FirstTab}', async () => { ${Placeholders.SecondTab} });`,
  ],
  description: 'Testing asynchronous `it` block',
  include: TEST_FILES,
};
const setupReactTest: TestsSnippet = {
  key: 'setupReactTest',
  prefix: 'stest',
  body: [
    "import React from 'react';",
    "import { render } from '@testing-library/react';",
    '',
    `import { ${Placeholders.TestedComponentName} } from '${Placeholders.TestedComponentPath}';`,
    '',
    `describe('<${Placeholders.TestedComponentName} />', () => {`,
    "  test('renders', () => {",
    `    const { asFragment } = render(<${Placeholders.TestedComponentName} />);`,
    '',
    '    expect(asFragment()).toMatchSnapshot();',
    '  });',
    '});',
  ],
  description: 'Tests a React component with Testing Library',
  include: TEST_FILES,
};
const setupReactNativeTest: TestsSnippet = {
  key: 'setupReactNativeTest',
  prefix: 'sntest',
  body: [
    "import React from 'react';",
    "import { render } from '@testing-library/react-native';",
    '',
    `import ${Placeholders.TestedComponentName} from '${Placeholders.TestedComponentPath}';`,
    '',
    `describe('<${Placeholders.TestedComponentName} />', () => {`,
    "  test('renders', async () => {",
    `    const { toJSON } = await render(<${Placeholders.TestedComponentName} />);`,
    '',
    '    expect(toJSON()).toMatchSnapshot();',
    '  });',
    '});',
  ],
  description: 'Tests a React Native component with Testing Library',
  include: TEST_FILES,
};
const setupReactComponentTestWithRedux: TestsSnippet = {
  key: 'setupReactComponentTestWithRedux',
  prefix: 'srtest',
  body: [
    "import React from 'react';",
    "import { render } from '@testing-library/react';",
    "import { Provider } from 'react-redux';",
    '',
    "import store from '~/store';",
    `import { ${Placeholders.TestedComponentName} } from '${Placeholders.TestedComponentPath}';`,
    '',
    `describe('<${Placeholders.TestedComponentName} />', () => {`,
    "  test('renders', () => {",
    '    const { asFragment } = render(',
    '      <Provider store={store}>',
    `        <${Placeholders.TestedComponentName} />`,
    '      </Provider>,',
    '    );',
    '',
    '    expect(asFragment()).toMatchSnapshot();',
    '  });',
    '});',
  ],
  description: 'Tests a React component in a Redux store with Testing Library',
  include: TEST_FILES,
};
const setupReactNativeTestWithRedux: TestsSnippet = {
  key: 'setupReactNativeTestWithRedux',
  prefix: 'snrtest',
  body: [
    "import React from 'react';",
    "import { render } from '@testing-library/react-native';",
    "import { Provider } from 'react-redux';",
    '',
    "import store from '~/store';",
    `import ${Placeholders.TestedComponentName} from '${Placeholders.TestedComponentPath}';`,
    '',
    `describe('<${Placeholders.TestedComponentName} />', () => {`,
    "  test('renders', async () => {",
    '    const { toJSON } = await render(',
    '      <Provider store={store}>',
    `        <${Placeholders.TestedComponentName} />`,
    '      </Provider>,',
    '    );',
    '',
    '    expect(toJSON()).toMatchSnapshot();',
    '  });',
    '});',
  ],
  description:
    'Tests a React Native component in a Redux store with Testing Library',
  include: TEST_FILES,
};

export default [
  describeBlock,
  itAsyncBlock,
  itBlock,
  setupReactComponentTestWithRedux,
  setupReactNativeTest,
  setupReactNativeTestWithRedux,
  setupReactTest,
  testAsyncBlock,
  testBlock,
];
