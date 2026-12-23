import {
  JAVASCRIPT_SCOPE,
  Placeholders,
  SnippetMapping,
  TYPESCRIPT_SCOPE,
} from '../../types';

type ZustandMapping = {
  zustandSelector: 'zussel';
  zustandStore: 'zus';
  zustandStoreTypescript: 'zus';
};

export type ZustandSnippet = SnippetMapping<ZustandMapping>;

const store: ZustandSnippet = {
  key: 'zustandStore',
  prefix: 'zus',
  body: [
    "import { create } from 'zustand';",
    '',
    `export const use${Placeholders.Capitalize}Store = create((set) => ({`,
    `  ${Placeholders.FirstTab}: ${Placeholders.SecondTab},`,
    `  set${Placeholders.Capitalize}: (${Placeholders.FirstTab}) => set({ ${Placeholders.FirstTab} }),`,
    '}));',
  ],
  description: 'Zustand: store with a value and its setter',
  scope: JAVASCRIPT_SCOPE,
};

const typescriptStore: ZustandSnippet = {
  key: 'zustandStoreTypescript',
  prefix: 'zus',
  body: [
    "import { create } from 'zustand';",
    '',
    `type ${Placeholders.Capitalize}Store = {`,
    `  ${Placeholders.FirstTab}: ${Placeholders.SecondTab};`,
    `  set${Placeholders.Capitalize}: (${Placeholders.FirstTab}: ${Placeholders.SecondTab}) => void;`,
    '};',
    '',
    `export const use${Placeholders.Capitalize}Store = create<${Placeholders.Capitalize}Store>()((set) => ({`,
    `  ${Placeholders.FirstTab}: ${Placeholders.ThirdTab},`,
    `  set${Placeholders.Capitalize}: (${Placeholders.FirstTab}) => set({ ${Placeholders.FirstTab} }),`,
    '}));',
  ],
  description: 'Zustand: typed store with a value and its setter',
  scope: TYPESCRIPT_SCOPE,
};

const selector: ZustandSnippet = {
  key: 'zustandSelector',
  prefix: 'zussel',
  body: [
    `const ${Placeholders.FirstTab} = use${Placeholders.SecondTab}Store((state) => state.${Placeholders.FirstTab});`,
  ],
  description: 'Zustand: read one value from a store',
};

export default { shared: [selector, store], typescript: [typescriptStore] };
