import { Placeholders, SnippetMapping } from '../types';

type HookMappings = {
  use: 'useSnippet';
  useActionState: 'useActionStateSnippet';
  useCallback: 'useCallbackSnippet';
  useContext: 'useContextSnippet';
  useDeferredValue: 'useDeferredValueSnippet';
  useEffect: 'useEffectSnippet';
  useEffectEvent: 'useEffectEventSnippet';
  useFormStatus: 'useFormStatusSnippet';
  useId: 'useIdSnippet';
  useImperativeHandle: 'useImperativeHandleSnippet';
  useLayoutEffect: 'useLayoutEffectSnippet';
  useMemo: 'useMemoSnippet';
  useOptimistic: 'useOptimisticSnippet';
  useReducer: 'useReducerSnippet';
  useRef: 'useRefSnippet';
  useState: 'useStateSnippet';
  useSyncExternalStore: 'useSyncExternalStoreSnippet';
  useTransition: 'useTransitionSnippet';
};

export type HooksSnippet = SnippetMapping<HookMappings>;

const useEffect: HooksSnippet = {
  key: 'useEffect',
  prefix: 'useEffectSnippet',
  body: [
    'useEffect(() => {',
    `  ${Placeholders.FirstTab}`,
    '',
    '  return () => {',
    `    ${Placeholders.SecondTab}`,
    '  };',
    `}, [${Placeholders.ThirdTab}]);`,
    '',
  ],
  description: 'useEffect with a cleanup function and a dependency array',
};

const useContext: HooksSnippet = {
  key: 'useContext',
  prefix: 'useContextSnippet',
  body: [
    `const ${Placeholders.FirstTab} = useContext(${Placeholders.SecondTab});`,
  ],
  description: 'Reads a context with useContext',
};

const useState: HooksSnippet = {
  key: 'useState',
  prefix: 'useStateSnippet',
  body: [
    `const [${Placeholders.FirstTab}, set${Placeholders.Capitalize}] = useState(${Placeholders.SecondTab});`,
  ],
  description: 'useState with a value and its setter',
};

const useReducer: HooksSnippet = {
  key: 'useReducer',
  prefix: 'useReducerSnippet',
  body: [
    `const [state, dispatch] = useReducer(${Placeholders.FirstTab}, ${Placeholders.SecondTab}, ${Placeholders.ThirdTab});`,
  ],
  description: 'useReducer with a reducer, an initial value and an initialiser',
};

const useCallback: HooksSnippet = {
  key: 'useCallback',
  prefix: 'useCallbackSnippet',
  body: [
    'useCallback(',
    '  () => {',
    `    ${Placeholders.FirstTab}`,
    '  },',
    `  [${Placeholders.SecondTab}],`,
    ')',
    '',
  ],
  description: 'useCallback with a dependency array',
};

const useMemo: HooksSnippet = {
  key: 'useMemo',
  prefix: 'useMemoSnippet',
  body: [
    `useMemo(() => ${Placeholders.FirstTab}, [${Placeholders.SecondTab}])`,
  ],
  description: 'useMemo with a dependency array',
};

const useRef: HooksSnippet = {
  key: 'useRef',
  prefix: 'useRefSnippet',
  body: [`const ${Placeholders.FirstTab} = useRef(${Placeholders.SecondTab});`],
  description: 'useRef with an initial value',
};

const useImperativeHandle: HooksSnippet = {
  key: 'useImperativeHandle',
  prefix: 'useImperativeHandleSnippet',
  body: [
    'useImperativeHandle(',
    `  ${Placeholders.FirstTab},`,
    '  () => {',
    `    ${Placeholders.SecondTab}`,
    '  },',
    `  [${Placeholders.ThirdTab}],`,
    ')',
  ],
  description: 'useImperativeHandle with a ref and a dependency array',
};

const useLayoutEffect: HooksSnippet = {
  key: 'useLayoutEffect',
  prefix: 'useLayoutEffectSnippet',
  body: [
    'useLayoutEffect(() => {',
    `  ${Placeholders.FirstTab}`,
    '',
    '  return () => {',
    `    ${Placeholders.SecondTab}`,
    '  };',
    `}, [${Placeholders.ThirdTab}]);`,
  ],
  description: 'useLayoutEffect with a cleanup function and a dependency array',
};

const useId: HooksSnippet = {
  key: 'useId',
  prefix: 'useIdSnippet',
  body: [`const ${Placeholders.FirstTab} = useId();`],
  description: 'useId (React 18+)',
};

const useTransition: HooksSnippet = {
  key: 'useTransition',
  prefix: 'useTransitionSnippet',
  body: ['const [isPending, startTransition] = useTransition();'],
  description: 'useTransition (React 18+)',
};

const useDeferredValue: HooksSnippet = {
  key: 'useDeferredValue',
  prefix: 'useDeferredValueSnippet',
  body: [
    `const ${Placeholders.FirstTab} = useDeferredValue(${Placeholders.SecondTab});`,
  ],
  description: 'useDeferredValue (React 18+)',
};

const useActionState: HooksSnippet = {
  key: 'useActionState',
  prefix: 'useActionStateSnippet',
  body: [
    `const [state, submitAction, isPending] = useActionState(`,
    '  async (previousState, formData) => {',
    `    ${Placeholders.FirstTab}`,
    '  },',
    `  ${Placeholders.SecondTab},`,
    ');',
  ],
  description: 'useActionState (React 19+)',
};

const useFormStatus: HooksSnippet = {
  key: 'useFormStatus',
  prefix: 'useFormStatusSnippet',
  body: ['const { pending, data, method, action } = useFormStatus();'],
  description: 'useFormStatus (React 19+, import from react-dom)',
};

const useOptimistic: HooksSnippet = {
  key: 'useOptimistic',
  prefix: 'useOptimisticSnippet',
  body: [
    `const [optimistic${Placeholders.Capitalize}, addOptimistic] = useOptimistic(`,
    `  ${Placeholders.FirstTab},`,
    `  (state, newValue) => [...state, newValue],`,
    ');',
  ],
  description: 'useOptimistic (React 19+)',
};

const useEffectEvent: HooksSnippet = {
  key: 'useEffectEvent',
  prefix: 'useEffectEventSnippet',
  body: [
    `const ${Placeholders.FirstTab} = useEffectEvent((${Placeholders.SecondTab}) => {`,
    `  ${Placeholders.ThirdTab}`,
    '});',
  ],
  description: 'Reads the latest props and state from an effect (React 19.2+)',
};

const useSyncExternalStore: HooksSnippet = {
  key: 'useSyncExternalStore',
  prefix: 'useSyncExternalStoreSnippet',
  body: [
    `const ${Placeholders.FirstTab} = useSyncExternalStore(${Placeholders.SecondTab}, ${Placeholders.ThirdTab});`,
  ],
  description: 'Subscribes to an external store (React 18+)',
};

const useHook: HooksSnippet = {
  key: 'use',
  prefix: 'useSnippet',
  body: [`const ${Placeholders.FirstTab} = use(${Placeholders.SecondTab});`],
  description: 'Read a Promise or Context in render (React 19+)',
};

export default [
  useHook,
  useActionState,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useFormStatus,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
];
