import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import schema from '../schemas/blood-lint.schema.json';
import { findBinary, isOlderThan } from '../src/binary';
import { runProcess } from '../src/process';
import findings from './fixtures/lint/findings.json';

const [known] = schema.properties.allow.items.anyOf;
const rules = known?.enum ?? [];
/** The first versions with the rules that Blood 0.0.20 does not have. */
const ADDED: Readonly<Record<string, string>> = {
  bare_interp_access: '0.0.21',
  diverging_binary_operand: '0.0.23',
};

test('every rule has its own description', () => {
  // VS Code pairs the two lists by position.
  expect(known?.markdownEnumDescriptions).toHaveLength(rules.length);
  expect(new Set(known?.markdownEnumDescriptions).size).toBe(rules.length);
});

test('the schema knows the rules that Blood reports', () => {
  for (const { rule } of findings.findings) expect(rules).toContain(rule);
});

const lookup = await findBinary('');
const binary = lookup._tag === 'Found' ? lookup.binary : undefined;
const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-schema-')));
afterAll(() => rm(root, { force: true, recursive: true }));

test.skipIf(binary === undefined)(
  'Blood accepts settings with everything that the schema has',
  async () => {
    if (binary === undefined) return;
    const lint = async (settings: unknown): Promise<unknown> => {
      await writeFile(join(root, 'blood-lint.json'), JSON.stringify(settings));
      return runProcess(
        binary.path,
        ['lint', '--no-color', '--db', join(root, 'db')],
        { cwd: root, timeoutMs: 60_000 },
      );
    };
    await writeFile(join(root, 'package.blood'), 'Package { name: "app" }\n');
    await writeFile(
      join(root, 'main.blood'),
      'namespace app\n\nfn main() {}\n',
    );
    const settings = {
      $schema: 'any',
      allow: rules.filter(
        (rule) => !isOlderThan(binary.version, ADDED[rule] ?? '0'),
      ),
      affine: ['app.Cursor'],
      lexicon: true,
    };
    expect(Object.keys(settings)).toEqual(Object.keys(schema.properties));
    expect(await lint(settings)).toMatchObject({ _tag: 'Exited', code: 0 });
    // Blood does check the names, so the result above means something.
    expect(await lint({ allow: ['no_such_rule'] })).not.toMatchObject({
      code: 0,
    });
  },
  130_000,
);
