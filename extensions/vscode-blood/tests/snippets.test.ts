import { afterAll, describe, expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import manifest from '../package.json';
import snippets from '../snippets/blood.json';
import { findBinary } from '../src/binary';
import { runProcess, type ProcessResult } from '../src/process';

type Expansion = { readonly text: string; readonly end: number };

/**
 * Expands a snippet the way VS Code does when every default is accepted. It
 * throws on anything VS Code would not insert as written, most importantly an
 * unescaped Blood `$name` or `${expression}`.
 */
const expandSnippet = (body: string): string => {
  const defaults = new Map<string, string>();

  const expandUntil = (start: number, nested: boolean): Expansion => {
    let text = '';
    let index = start;
    while (index < body.length) {
      const rest = body.slice(index);
      if (nested && rest.startsWith('}')) return { text, end: index + 1 };

      const escaped = /^\\([\\$}])/.exec(rest)?.[1];
      if (escaped !== undefined) {
        text += escaped;
        index += 2;
        continue;
      }
      if (!rest.startsWith('$')) {
        text += rest.charAt(0);
        index += 1;
        continue;
      }

      const [stop, bare, braced, separator] =
        /^\$(?:(\d+)|\{(\d+)([:}]))/.exec(rest) ?? [];
      const id = bare ?? braced;
      if (stop === undefined || id === undefined) {
        throw new Error(`Unescaped $ at offset ${index} of:\n${body}`);
      }
      index += stop.length;
      if (separator !== ':') {
        text += defaults.get(id) ?? '';
        continue;
      }
      const placeholder = expandUntil(index, true);
      defaults.set(id, placeholder.text);
      text += placeholder.text;
      index = placeholder.end;
    }
    if (nested) throw new Error(`Unclosed placeholder in:\n${body}`);
    return { text, end: index };
  };

  return expandUntil(0, false).text.replaceAll('\t', '    ');
};

const expanded = new Map(
  Object.values(snippets).map(({ prefix, body }) => [
    prefix,
    expandSnippet(body.join('\n')),
  ]),
);

const take = (prefix: string): string => {
  const code = expanded.get(prefix);
  if (code === undefined)
    throw new Error(`No snippet has the prefix ${prefix}`);
  return code;
};

const TASKS = `
fn first() -> u64 { 1 }
fn second() -> u64 { 2 }
`;

/**
 * The code around a snippet that cannot stand alone. It declares the names the
 * placeholders mention. Snippets missing here are complete declarations.
 */
const SURROUNDINGS: Readonly<Record<string, (code: string) => string>> = {
  '@derive': (code) => `${code}\nstruct Point { x: i64 }`,
  test: (code) => `${take('fn')}\n${code}`,
  impl: (code) => `${take('trait')}\nstruct Square { side: u64 }\n${code}`,
  layer: (code) => `${take('service')}\n${code}`,
  match: (code) => `fn use(value: Option<u64>) -> u64 {\n${code}\n}`,
  ifis: (code) => `fn use(value: Option<u64>) {\n${code}\n}`,
  letelse: (code) => `fn use(value: Option<u64>) -> u64 {\n${code}\nitem\n}`,
  for: (code) => `fn use(items: [str]) {\n${code}\n}`,
  fori: (code) => `fn use(items: [str]) {\n${code}\n}`,
  while: (code) => `fn use() -> u64 {\nlet count: u64 = 0\n${code}\ncount\n}`,
  comp: (code) => `fn use(items: [str]) -> Vec<str> {\n${code}\n}`,
  try: (code) => `
struct NotFound { id: u64 }
fn load() -> u64 fails { NotFound } { fail NotFound { id: 1 } }
fn use() -> u64 {\n${code}\n}`,
  scope: (code) =>
    `${TASKS}fn use() -> (u64, u64) needs { std.tasks.Tasks } {\n${code}\n}`,
  race: (code) =>
    `${TASKS}fn use() -> u64 needs { std.tasks.Tasks } {\n${code}\n}`,
};

/** These snippets make up the project the other snippets are checked in. */
const PROJECT_PREFIXES = new Set(['ws', 'pkg', 'ns', 'main']);

const projectFiles = (): Map<string, string> => {
  const files = new Map([
    ['workspace.blood', take('ws')],
    ['app/package.blood', take('pkg')],
    ['app/main.blood', `${take('ns')}\n${take('main')}\n`],
  ]);
  let index = 0;
  for (const [prefix, code] of expanded) {
    if (PROJECT_PREFIXES.has(prefix)) continue;
    index += 1;
    const name = `${prefix.replaceAll(/\W/g, '')}_${index}`;
    const source = SURROUNDINGS[prefix]?.(code) ?? code;
    files.set(`app/${name}.blood`, `namespace app.${name}\n\n${source}\n`);
  }
  return files;
};

const lookup = await findBinary('');
const binary = lookup._tag === 'Found' ? lookup.binary : undefined;
const temporary: string[] = [];

afterAll(() =>
  Promise.all(
    temporary.map((path) => rm(path, { force: true, recursive: true })),
  ),
);

const createProject = async (
  files: ReadonlyMap<string, string>,
): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'blood-snippets-')));
  temporary.push(root);
  await mkdir(join(root, 'app'));
  await Promise.all(
    [...files].map(([path, content]) => writeFile(join(root, path), content)),
  );
  return root;
};

test('no two snippets share a prefix', () => {
  expect(expanded.size).toBe(Object.keys(snippets).length);
});

test('the expansion helper follows the snippet rules', () => {
  expect(expandSnippet('let ${1:a} = ${2:$1 + 1}\n\t$1$0')).toBe(
    'let a = a + 1\n    a',
  );
  expect(expandSnippet('"\\$name \\${n}" ${1:{ x \\}}')).toBe(
    '"$name ${n}" { x }',
  );
  expect(() => expandSnippet('"hello, $name"')).toThrow('Unescaped $');
  expect(() => expandSnippet('"${name}"')).toThrow('Unescaped $');
});

test('the README lists exactly the existing prefixes and settings', async () => {
  const readme = await readFile(join(import.meta.dir, '../README.md'), 'utf8');
  const listed = (heading: string): string[] => {
    const section = readme.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0];
    return [...(section ?? '').matchAll(/^\| `([^`]+)`/gm)].flatMap(
      ([, name]) => name ?? [],
    );
  };
  expect(listed('Snippets').toSorted()).toEqual(
    [...expanded.keys()].toSorted(),
  );
  expect(listed('Settings').toSorted()).toEqual(
    Object.keys(manifest.contributes.configuration.properties).toSorted(),
  );
});

describe.skipIf(binary === undefined)('with an installed blood', () => {
  test('every snippet compiles and every test snippet passes', async () => {
    if (binary === undefined) return;
    const cwd = await createProject(projectFiles());
    const run = (...args: readonly string[]): Promise<ProcessResult> =>
      runProcess(binary.path, [...args, '--no-color'], {
        cwd,
        timeoutMs: 60_000,
      });

    // `check` accepts some tests that `test` then refuses to run, so both are
    // needed. They share the project store, so they run one after the other.
    expect(await run('check')).toMatchObject({ _tag: 'Exited', code: 0 });
    expect(await run('test')).toMatchObject({ _tag: 'Exited', code: 0 });

    // Fuzzing skips a test that does not take its random values from blood.
    const name = /^test "([^"]+)"/.exec(take('prop'))?.[1] ?? '';
    expect(await run('test', '-k', name, '--fuzz', '1s')).toMatchObject({
      _tag: 'Exited',
      code: 0,
      stdout: expect.stringContaining('passed=1 failed=0 skipped=0'),
    });
  }, 190_000);
});
