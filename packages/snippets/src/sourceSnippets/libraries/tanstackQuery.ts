import { JSX_SCOPE, Placeholders, SnippetMapping } from '../../types';

type TanstackQueryMapping = {
  tanstackQueryInfiniteQuery: 'tqinf';
  tanstackQueryMutation: 'tqm';
  tanstackQueryOptions: 'tqo';
  tanstackQueryProvider: 'tqp';
  tanstackQueryQuery: 'tqq';
};

export type TanstackQuerySnippet = SnippetMapping<TanstackQueryMapping>;

const query: TanstackQuerySnippet = {
  key: 'tanstackQueryQuery',
  prefix: 'tqq',
  body: [
    'const { data, error, isPending } = useQuery({',
    `  queryKey: ['${Placeholders.FirstTab}'],`,
    `  queryFn: ${Placeholders.SecondTab},`,
    '});',
  ],
  description: 'TanStack Query: useQuery',
};

const mutation: TanstackQuerySnippet = {
  key: 'tanstackQueryMutation',
  prefix: 'tqm',
  body: [
    'const queryClient = useQueryClient();',
    `const ${Placeholders.FirstTab} = useMutation({`,
    `  mutationFn: ${Placeholders.SecondTab},`,
    `  onSuccess: () => queryClient.invalidateQueries({ queryKey: ['${Placeholders.ThirdTab}'] }),`,
    '});',
  ],
  description: 'TanStack Query: useMutation that refreshes a query',
};

const options: TanstackQuerySnippet = {
  key: 'tanstackQueryOptions',
  prefix: 'tqo',
  body: [
    "import { queryOptions } from '@tanstack/react-query';",
    '',
    `export const ${Placeholders.FirstTab}Options = queryOptions({`,
    `  queryKey: ['${Placeholders.FirstTab}'],`,
    `  queryFn: ${Placeholders.SecondTab},`,
    '});',
  ],
  description: 'TanStack Query: reusable queryOptions',
};

const infiniteQuery: TanstackQuerySnippet = {
  key: 'tanstackQueryInfiniteQuery',
  prefix: 'tqinf',
  body: [
    'const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({',
    `  queryKey: ['${Placeholders.FirstTab}'],`,
    `  queryFn: ({ pageParam }) => ${Placeholders.SecondTab}(pageParam),`,
    '  initialPageParam: 0,',
    `  getNextPageParam: (lastPage) => lastPage.${Placeholders.ThirdTab},`,
    '});',
  ],
  description: 'TanStack Query: useInfiniteQuery',
};

const provider: TanstackQuerySnippet = {
  key: 'tanstackQueryProvider',
  prefix: 'tqp',
  body: [
    "import React from 'react';",
    "import { QueryClient, QueryClientProvider } from '@tanstack/react-query';",
    '',
    'const queryClient = new QueryClient();',
    '',
    'export function App() {',
    '  return (',
    '    <QueryClientProvider client={queryClient}>',
    `      ${Placeholders.FirstTab}`,
    '    </QueryClientProvider>',
    '  );',
    '}',
  ],
  description: 'TanStack Query: QueryClientProvider setup',
  scope: JSX_SCOPE,
};

export default {
  shared: [infiniteQuery, mutation, options, provider, query],
  typescript: [],
};
