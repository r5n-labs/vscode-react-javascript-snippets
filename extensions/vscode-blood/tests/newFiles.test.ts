import { afterAll, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Listener = (event: unknown) => void;

let onCreate: Listener = () => {};
let onActivate: Listener = () => {};
let openDocuments: object[] = [];

await mock.module('vscode', () => ({
  Disposable: { from: () => undefined },
  Position: class {
    constructor(readonly line: number) {}
  },
  SnippetString: class {
    constructor(readonly value: string) {}
  },
  window: {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: (listener: Listener) => {
      onActivate = listener;
    },
  },
  workspace: {
    get textDocuments() {
      return openDocuments;
    },
    onDidCreateFiles: (listener: Listener) => {
      onCreate = listener;
    },
  },
}));

const { registerNewFiles, sharedNamespace } = await import('../src/newFiles');

const folder = await mkdtemp(join(tmpdir(), 'blood-files-'));
afterAll(() => rm(folder, { recursive: true, force: true }));

test('needs one namespace that all files of the folder agree on', () => {
  const shop = { name: 'shop.blood', text: '// namespace old\nnamespace shop' };
  const other = { name: 'other.blood', text: 'namespace other;' };
  const script = { name: 'script.blood', text: 'fn main() {}' };
  const empty = { name: 'empty.blood', text: '\n' };
  const manifest = { name: 'package.blood', text: 'Package {}' };

  expect(sharedNamespace('new.blood', [shop, empty, manifest])).toBe('shop');
  expect(sharedNamespace('new.blood', [shop, other])).toBeUndefined();
  expect(sharedNamespace('new.blood', [shop, script])).toBeUndefined();
  expect(sharedNamespace('new.blood', [manifest])).toBeUndefined();
});

const namespaceFrom = (line: string): string | undefined =>
  sharedNamespace('new.blood', [{ name: 'a.blood', text: `${line}\n` }]);

test('keeps the raw names of a namespace and accepts only whole ones', () => {
  expect(namespaceFrom('namespace std.r#test;')).toBe('std.r#test');
  expect(namespaceFrom('namespace r#fn.app // code\r')).toBe('r#fn.app');
  expect(namespaceFrom('namespace app; fn f() {}')).toBe('app');
  expect(namespaceFrom('namespace app.new-name')).toBeUndefined();
  expect(namespaceFrom('namespace app.')).toBeUndefined();
});

test('leaves tests with their own namespace out for code only', () => {
  const siblings = [
    { name: 'cli.blood', text: 'namespace cli' },
    { name: 'cli_tests.blood', text: 'namespace cli.cli_tests' },
  ];
  expect(sharedNamespace('parse.blood', siblings)).toBe('cli');
  expect(sharedNamespace('parse_tests.blood', siblings)).toBeUndefined();
});

test('writes the line once, into an empty file that the user opens', async () => {
  await writeFile(join(folder, 'shop.blood'), 'namespace old\n');
  // The store that blood keeps in the root of every project.
  await mkdir(join(folder, '.blood'));
  // The old side of a comparison has the same path as the file.
  openDocuments = [
    ['git', 'namespace old'],
    ['file', 'namespace shop'],
  ].map(([scheme, text]) => ({
    uri: { scheme, fsPath: join(folder, 'shop.blood') },
    getText: () => text,
  }));
  const inserted: string[] = [];
  const editorOf = (name: string, text = '') => ({
    document: {
      uri: {
        fsPath: join(folder, name),
        scheme: 'file',
        toString: () => name,
      },
      getText: () => text,
    },
    insertSnippet: ({ value }: { value: string }) => {
      inserted.push(`${name}: ${value}`);
      return Promise.resolve(true);
    },
  });
  const created = editorOf('created.blood');
  const filled = editorOf('filled.blood', 'fn a() {}');
  registerNewFiles();

  onCreate({ files: [created.document.uri, filled.document.uri] });
  await Bun.sleep(20);
  expect(inserted).toEqual([]);
  for (const editor of [editorOf('older.blood'), filled, created, created]) {
    onActivate(editor);
  }
  await Bun.sleep(100);
  expect(inserted).toEqual(['created.blood: namespace shop\n\n$0']);
});
