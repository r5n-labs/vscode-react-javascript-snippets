import {
  JAVASCRIPT_SCOPE,
  Placeholders,
  SnippetMapping,
  TYPESCRIPT_SCOPE,
} from '../../types';

type NextjsMapping = {
  nextAction: 'nxaction';
  nextActionTypescript: 'nxaction';
  nextError: 'nxerror';
  nextErrorTypescript: 'nxerror';
  nextLayout: 'nxlayout';
  nextLayoutTypescript: 'nxlayout';
  nextMetadata: 'nxmeta';
  nextMetadataTypescript: 'nxmeta';
  nextPage: 'nxpage';
  nextPageTypescript: 'nxpage';
  nextRoute: 'nxroute';
  nextRouteTypescript: 'nxroute';
};

export type NextjsSnippet = SnippetMapping<NextjsMapping>;

const page: NextjsSnippet = {
  key: 'nextPage',
  prefix: 'nxpage',
  body: [
    'export default async function Page({ params }) {',
    `  const { ${Placeholders.FirstTab} } = await params;`,
    '',
    `  return <h1>{${Placeholders.FirstTab}}</h1>;`,
    '}',
  ],
  description: 'Next.js 15+: page of a dynamic route',
  scope: 'javascriptreact',
  isFileTemplate: true,
};

const typescriptPage: NextjsSnippet = {
  key: 'nextPageTypescript',
  prefix: 'nxpage',
  body: [
    'type Props = {',
    `  params: Promise<{ ${Placeholders.FirstTab}: string }>;`,
    '};',
    '',
    'export default async function Page({ params }: Props) {',
    `  const { ${Placeholders.FirstTab} } = await params;`,
    '',
    `  return <h1>{${Placeholders.FirstTab}}</h1>;`,
    '}',
  ],
  description: 'Next.js 15+: page of a dynamic route',
  scope: 'typescriptreact',
  isFileTemplate: true,
};

const layout: NextjsSnippet = {
  key: 'nextLayout',
  prefix: 'nxlayout',
  body: [
    'export default function Layout({ children }) {',
    '  return <>{children}</>;',
    '}',
  ],
  description: 'Next.js: layout',
  scope: 'javascriptreact',
  isFileTemplate: true,
};

const typescriptLayout: NextjsSnippet = {
  key: 'nextLayoutTypescript',
  prefix: 'nxlayout',
  body: [
    "import type { ReactNode } from 'react';",
    '',
    'export default function Layout({ children }: { children: ReactNode }) {',
    '  return <>{children}</>;',
    '}',
  ],
  description: 'Next.js: layout',
  scope: 'typescriptreact',
  isFileTemplate: true,
};

const metadata: NextjsSnippet = {
  key: 'nextMetadata',
  prefix: 'nxmeta',
  body: [
    'export const metadata = {',
    `  title: '${Placeholders.FirstTab}',`,
    `  description: '${Placeholders.SecondTab}',`,
    '};',
  ],
  description: 'Next.js: static metadata',
  scope: JAVASCRIPT_SCOPE,
};

const typescriptMetadata: NextjsSnippet = {
  key: 'nextMetadataTypescript',
  prefix: 'nxmeta',
  body: [
    "import type { Metadata } from 'next';",
    '',
    'export const metadata: Metadata = {',
    `  title: '${Placeholders.FirstTab}',`,
    `  description: '${Placeholders.SecondTab}',`,
    '};',
  ],
  description: 'Next.js: static metadata',
  scope: TYPESCRIPT_SCOPE,
};

const route: NextjsSnippet = {
  key: 'nextRoute',
  prefix: 'nxroute',
  body: [
    'export async function GET(request, { params }) {',
    `  const { ${Placeholders.FirstTab} } = await params;`,
    '',
    `  return Response.json({ ${Placeholders.FirstTab} });`,
    '}',
  ],
  description: 'Next.js 15+: route handler of a dynamic route',
  scope: JAVASCRIPT_SCOPE,
  isFileTemplate: true,
};

const typescriptRoute: NextjsSnippet = {
  key: 'nextRouteTypescript',
  prefix: 'nxroute',
  body: [
    'export async function GET(',
    '  request: Request,',
    `  { params }: { params: Promise<{ ${Placeholders.FirstTab}: string }> },`,
    ') {',
    `  const { ${Placeholders.FirstTab} } = await params;`,
    '',
    `  return Response.json({ ${Placeholders.FirstTab} });`,
    '}',
  ],
  description: 'Next.js 15+: route handler of a dynamic route',
  scope: TYPESCRIPT_SCOPE,
  isFileTemplate: true,
};

const action: NextjsSnippet = {
  key: 'nextAction',
  prefix: 'nxaction',
  body: [
    "'use server';",
    '',
    "import { revalidatePath } from 'next/cache';",
    '',
    `export async function ${Placeholders.FirstTab}(formData) {`,
    `  ${Placeholders.SecondTab}`,
    '',
    `  revalidatePath('/${Placeholders.ThirdTab}');`,
    '}',
  ],
  description: 'Next.js: server action that refreshes a path',
  scope: JAVASCRIPT_SCOPE,
  isFileTemplate: true,
};

const typescriptAction: NextjsSnippet = {
  key: 'nextActionTypescript',
  prefix: 'nxaction',
  body: [
    "'use server';",
    '',
    "import { revalidatePath } from 'next/cache';",
    '',
    `export async function ${Placeholders.FirstTab}(formData: FormData) {`,
    `  ${Placeholders.SecondTab}`,
    '',
    `  revalidatePath('/${Placeholders.ThirdTab}');`,
    '}',
  ],
  description: 'Next.js: server action that refreshes a path',
  scope: TYPESCRIPT_SCOPE,
  isFileTemplate: true,
};

const errorBody = [
  '  return (',
  '    <div>',
  `      <h2>${Placeholders.FirstTab}</h2>`,
  '      <button onClick={() => retry()}>Try again</button>',
  '    </div>',
  '  );',
  '}',
];

const error: NextjsSnippet = {
  key: 'nextError',
  prefix: 'nxerror',
  body: [
    "'use client';",
    '',
    'export default function ErrorPage({ error, retry }) {',
    ...errorBody,
  ],
  description: 'Next.js 16.3+: error page of a route',
  scope: 'javascriptreact',
  isFileTemplate: true,
};

const typescriptError: NextjsSnippet = {
  key: 'nextErrorTypescript',
  prefix: 'nxerror',
  body: [
    "'use client';",
    '',
    'type Props = {',
    '  error: Error & { digest?: string };',
    '  retry: () => void;',
    '};',
    '',
    'export default function ErrorPage({ error, retry }: Props) {',
    ...errorBody,
  ],
  description: 'Next.js 16.3+: error page of a route',
  scope: 'typescriptreact',
  isFileTemplate: true,
};

export default {
  shared: [action, error, layout, metadata, page, route],
  typescript: [
    typescriptAction,
    typescriptError,
    typescriptLayout,
    typescriptMetadata,
    typescriptPage,
    typescriptRoute,
  ],
};
