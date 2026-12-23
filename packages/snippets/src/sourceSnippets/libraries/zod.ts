import { Placeholders, SnippetMapping, TYPESCRIPT_SCOPE } from '../../types';

type ZodMapping = {
  zodImport: 'zimp';
  zodInfer: 'zinf';
  zodObject: 'zobj';
  zodObjectTypescript: 'zobjt';
  zodSafeParse: 'zsp';
};

export type ZodSnippet = SnippetMapping<ZodMapping>;

const zodImport: ZodSnippet = {
  key: 'zodImport',
  prefix: 'zimp',
  body: ["import { z } from 'zod';"],
  description: 'Zod: import',
};

const object: ZodSnippet = {
  key: 'zodObject',
  prefix: 'zobj',
  body: [
    `const ${Placeholders.FirstTab}Schema = z.object({`,
    `  ${Placeholders.SecondTab}: z.${Placeholders.ThirdTab}(),`,
    '});',
  ],
  description: 'Zod: object schema',
};

const safeParse: ZodSnippet = {
  key: 'zodSafeParse',
  prefix: 'zsp',
  body: [
    `const result = ${Placeholders.FirstTab}Schema.safeParse(${Placeholders.SecondTab});`,
    'if (!result.success) {',
    `  ${Placeholders.ThirdTab}`,
    '}',
  ],
  description: 'Zod: safeParse with a branch for invalid data',
};

const infer: ZodSnippet = {
  key: 'zodInfer',
  prefix: 'zinf',
  body: [
    `type ${Placeholders.Capitalize} = z.infer<typeof ${Placeholders.FirstTab}Schema>;`,
  ],
  description: 'Zod: type of a schema',
  scope: TYPESCRIPT_SCOPE,
};

const objectWithType: ZodSnippet = {
  key: 'zodObjectTypescript',
  prefix: 'zobjt',
  body: [
    `export const ${Placeholders.FirstTab}Schema = z.object({`,
    `  ${Placeholders.SecondTab}: z.${Placeholders.ThirdTab}(),`,
    '});',
    '',
    `export type ${Placeholders.Capitalize} = z.infer<typeof ${Placeholders.FirstTab}Schema>;`,
  ],
  description: 'Zod: exported object schema with its type',
  scope: TYPESCRIPT_SCOPE,
};

export default {
  shared: [object, safeParse, zodImport],
  typescript: [infer, objectWithType],
};
