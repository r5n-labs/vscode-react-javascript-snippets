import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';

import { projectPath } from './mirror';
import { findPackageFolders } from './packages';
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
import { namespaceAt } from './typeText';

/** Reading more takes too long to be of use while somebody types. */
export const MAX_FILES = 3000;

type ScannedFile = {
  readonly state: string;
  readonly source: Source;
  readonly symbols: readonly BloodSymbol[];
};

export type ProjectSymbols = {
  /**
   * The names as a file sees them. Packages of a workspace can each have a
   * private `tools.helper`, and Blood then takes the one of the same package.
   */
  readonly tableFor: (file: string) => SymbolTable;
  /** The folder of the package that a file belongs to, or `.`. */
  readonly packageOf: (file: string) => string;
  /** Paths from the project root, as blood writes them. */
  readonly files: readonly string[];
  readonly sourceOf: (file: string) => Source | undefined;
  /** Where a file is on this computer. Packages can be outside the project. */
  readonly pathOf: (file: string) => string;
};

const IMPL = /^(?:(?:pub|priv)[ \t]+)*impl\b[^{\n]*\sfor\s[^{\n]*/gm;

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
    const namespace = namespaceAt(code, match.index);
    // Like the names of `blood map`: the namespace, and then one word.
    const name = `impl_${match.index}`;
    return {
      name: namespace === undefined ? name : `${namespace}.${name}`,
      kind: 'impl',
      file,
      signature: match[0].trim(),
      doc: '',
    };
  });
  return [...declared, ...impls];
};

const findPackages = (
  files: readonly string[],
): ProjectSymbols['packageOf'] => {
  const packages = files
    .filter((file) => basename(file) === 'package.blood')
    .map(dirname)
    .toSorted((a, b) => b.length - a.length);
  return (file) =>
    packages.find((folder) => file.startsWith(`${folder}/`)) ?? '.';
};

const createTables = (
  symbols: readonly BloodSymbol[],
  packageOf: ProjectSymbols['packageOf'],
): ProjectSymbols['tableFor'] => {
  const owners = new Map<string, Set<string>>();
  const byName = new Map<string, BloodSymbol>();
  for (const symbol of symbols) {
    const { name, file, kind } = symbol;
    if (kind === 'impl') continue;
    const first = byName.get(name);
    if (!first) byName.set(name, symbol);
    if (!first || first.file === file) continue;
    const known = owners.get(name) ?? new Set([packageOf(first.file)]);
    owners.set(name, known.add(packageOf(file)));
  }

  const shared = createSymbolTable(symbols);
  const tables = new Map<string, SymbolTable>();
  return (file) => {
    const own = packageOf(file);
    const known = tables.get(own);
    if (known) return known;
    const isHidden = (symbol: BloodSymbol): boolean =>
      owners.get(symbol.name)?.has(own) === true &&
      packageOf(symbol.file) !== own;
    const table = symbols.some(isHidden)
      ? createSymbolTable(symbols.filter((symbol) => !isHidden(symbol)))
      : shared;
    tables.set(own, table);
    return table;
  };
};

/** All files that a project is made of, by the paths that blood gives them. */
const listFiles = async (root: string): Promise<Map<string, string>> => {
  const packages = await findPackageFolders(root);
  const lists = await Promise.all(
    [{ name: '', path: root }, ...packages].map(async ({ name, path }) =>
      (await listBloodFiles(path, isReadByBlood)).map(
        (file) => [posix.join(name, projectPath(path, file)), file] as const,
      ),
    ),
  );
  return new Map(lists.flat());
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

  const scan = async (
    file: string,
    path: string,
  ): Promise<ScannedFile | undefined> => {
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
    const paths = await listFiles(root);
    if (paths.size > MAX_FILES) return undefined;
    const current = new Map<string, ScannedFile>();
    // One after another, so that a first look at a project does not block.
    for (const [file, path] of paths) {
      const found = await scan(file, path);
      if (found) current.set(file, found);
    }
    scanned = current;
    const files = [...current.keys()];
    const symbols = [...current.values()].flatMap((file) => file.symbols);
    const packageOf = findPackages(files);
    return {
      tableFor: createTables(symbols, packageOf),
      packageOf,
      files,
      sourceOf: (file) => current.get(file)?.source,
      pathOf: (file) => paths.get(file) ?? join(root, file),
    };
  };
};
