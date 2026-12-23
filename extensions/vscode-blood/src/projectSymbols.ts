import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { isReadByBlood, listBloodFiles } from './sources';
import {
  createSymbolTable,
  docAbove,
  findDeclarations,
  signatureText,
  type BloodSymbol,
  type SymbolTable,
} from './symbols';
import { readSource, type Source } from './typedHoles';

/** Reading more takes too long to be of use while somebody types. */
const MAX_FILES = 3000;

type ScannedFile = {
  readonly state: string;
  readonly source: Source;
  readonly symbols: readonly BloodSymbol[];
};

export type ProjectSymbols = {
  readonly table: SymbolTable;
  /** Paths from the project root. */
  readonly files: readonly string[];
  readonly sourceOf: (file: string) => Source | undefined;
};

const IMPL = /^impl\b[^{\n]*\sfor\s[^{\n]*/gm;
const NAMESPACE = /^[ \t]*namespace[ \t]+([\w.]+)/gm;

export const scanSymbols = (source: Source, file: string): BloodSymbol[] => {
  const { text, code } = source;
  const declared = findDeclarations(source).map((declaration) => ({
    name: declaration.fullName,
    kind: declaration.kind,
    file,
    signature: signatureText(source, declaration)
      .replace(/^(?:@[\w.]+(?:\([^()]*\))?\s*)+/, '')
      .replaceAll(/\s+/g, ' '),
    doc: docAbove(text, declaration.start).split('\n')[0] ?? '',
  }));
  const impls = Array.from(code.matchAll(IMPL), (match) => {
    const before = [...code.slice(0, match.index).matchAll(NAMESPACE)];
    return {
      name: `${before.at(-1)?.[1] ?? ''}.${file}:${match.index}`,
      kind: 'impl',
      file,
      signature: match[0].trim(),
      doc: '',
    };
  });
  return [...declared, ...impls];
};

/** Packages that blood has fetched for the project. */
const listPackageFiles = async (root: string): Promise<string[]> => {
  const parent = join(root, '.blood', 'pkgs');
  const names = await readdir(parent).catch(() => []);
  const files = await Promise.all(
    names.map((name) => listBloodFiles(join(parent, name), isReadByBlood)),
  );
  return files.flat();
};

/**
 * Reads the declarations of a project from its text. Unlike `blood map` this
 * works while the code has errors and sees unsaved changes.
 */
export const createProjectReader = (
  root: string,
  unsavedText: (path: string) => string | undefined,
): (() => Promise<ProjectSymbols | undefined>) => {
  let scanned = new Map<string, ScannedFile>();

  const scan = async (path: string): Promise<ScannedFile | undefined> => {
    const file = relative(root, path);
    const known = scanned.get(file);
    const unsaved = unsavedText(path);
    if (unsaved !== undefined && known?.source.text === unsaved) return known;
    const entry =
      unsaved === undefined
        ? await stat(path).catch(() => undefined)
        : undefined;
    const state = entry ? `${entry.size} ${entry.mtimeMs}` : 'unsaved';
    if (entry && known?.state === state) return known;
    const text =
      unsaved ?? (await readFile(path, 'utf8').catch(() => undefined));
    if (text === undefined) return undefined;
    const source = readSource(text);
    return { state, source, symbols: scanSymbols(source, file) };
  };

  return async () => {
    const paths = [
      ...(await listBloodFiles(root, isReadByBlood)),
      ...(await listPackageFiles(root)),
    ];
    if (paths.length > MAX_FILES) return undefined;
    const current = new Map<string, ScannedFile>();
    // One after another, so that a first look at a project does not block.
    for (const path of paths) {
      const file = await scan(path);
      if (file) current.set(relative(root, path), file);
    }
    scanned = current;
    return {
      table: createSymbolTable(
        [...current.values()].flatMap(({ symbols }) => symbols),
      ),
      files: [...current.keys()],
      sourceOf: (file) => current.get(file)?.source,
    };
  };
};
