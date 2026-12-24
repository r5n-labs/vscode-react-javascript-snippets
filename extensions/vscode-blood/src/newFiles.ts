import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  Disposable,
  Position,
  SnippetString,
  window,
  workspace,
  type TextEditor,
} from 'vscode';

import { maskSkipped } from './scan';

const NAMESPACE = /^[ \t]*namespace[ \t]+([^;\n]*)/gm;
/** `r#` makes a name of a keyword, as in `std.r#test`. */
const NAMESPACE_NAME = /^(?:r#)?\w+(?:\.(?:r#)?\w+)*$/;
const MANIFEST = /^(?:package|workspace)\.blood$/;

export type SiblingFile = { readonly name: string; readonly text: string };

const isSource = (name: string): boolean =>
  name.endsWith('.blood') && !MANIFEST.test(name);

const isTestFile = (name: string): boolean => name.endsWith('_tests.blood');

/**
 * The namespace that all other files of the folder share. Without a clear
 * answer there is none: a wrong namespace is worse than a missing one.
 */
export const sharedNamespace = (
  fileName: string,
  siblings: readonly SiblingFile[],
): string | undefined => {
  // Tests often have a namespace of their own, such as `cli.parse_tests`.
  // That says nothing about a new file with code.
  const compared = siblings.filter(
    ({ name, text }) =>
      isSource(name) &&
      name !== fileName &&
      text.trim() !== '' &&
      (isTestFile(fileName) || !isTestFile(name)),
  );
  const found = new Set(
    compared.flatMap(({ text }) => {
      const names = Array.from(
        maskSkipped(text).matchAll(NAMESPACE),
        ([, name = '']) => name.trim(),
      );
      return names.length === 0 ? [undefined] : names;
    }),
  );
  const [name] = found;
  return found.size === 1 && name !== undefined && NAMESPACE_NAME.test(name)
    ? name
    : undefined;
};

/** An open file can have changes that are not on the disk yet. */
const readSource = async (path: string): Promise<string> => {
  const open = workspace.textDocuments.find(
    ({ uri }) => uri.scheme === 'file' && uri.fsPath === path,
  );
  // A file that cannot be read has no namespace, so there is no answer.
  return open?.getText() ?? readFile(path, 'utf8').catch(() => '?');
};

const readSiblings = async (file: string): Promise<SiblingFile[]> => {
  const folder = dirname(file);
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    () => [],
  );
  return Promise.all(
    entries
      // The store of blood is a folder with the name `.blood`.
      .filter((entry) => entry.isFile())
      .map(({ name }) => name)
      .filter((name) => isSource(name) && name !== basename(file))
      .map(async (name) => ({
        name,
        text: await readSource(join(folder, name)),
      })),
  );
};

/**
 * Writes the `namespace` line into a new file. blood accepts a file without
 * one, but its functions then do not belong to the files beside it.
 *
 * It waits until the user sees the empty file. A tool that creates files and
 * fills them afterwards would otherwise get a line that it does not expect.
 */
export const registerNewFiles = (): Disposable => {
  const created = new Set<string>();

  const fill = async (editor: TextEditor | undefined): Promise<void> => {
    if (!editor) return;
    const { document } = editor;
    if (!created.delete(document.uri.toString())) return;
    const file = document.uri.fsPath;
    const namespace = sharedNamespace(basename(file), await readSiblings(file));
    if (namespace === undefined || document.getText() !== '') return;
    // A snippet puts the cursor below the line, and one undo removes it.
    await editor
      .insertSnippet(
        new SnippetString(`namespace ${namespace}\n\n$0`),
        new Position(0, 0),
      )
      // The user can close the editor in the meantime.
      .then(undefined, () => false);
  };

  return Disposable.from(
    workspace.onDidCreateFiles(({ files }) => {
      for (const uri of files) {
        if (uri.scheme !== 'file' || !isSource(basename(uri.fsPath))) continue;
        created.add(uri.toString());
      }
      // The editor can already be open when this event arrives.
      void fill(window.activeTextEditor);
    }),
    window.onDidChangeActiveTextEditor((editor) => void fill(editor)),
  );
};
