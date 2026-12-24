import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { moveFolder, WHOLE_FOLDER } from './files';
import type { BloodSession } from './session';
import {
  createSymbolTable,
  LIBRARY_NAMESPACES,
  parseSymbols,
  type BloodSymbol,
  type SymbolTable,
} from './symbols';

/** Changes when the saved files get another form. */
const FORMAT = 'v1';
const TIMEOUT_MS = 120_000;
/** Somebody who types must not start a compiler that fails on every key. */
const RETRY_MS = 10_000;
/** Another window can still use an index, so only its age tells. */
const UNUSED_MS = 30 * 24 * 60 * 60 * 1000;
const INDEX = 'index.json';
const SOURCES = LIBRARY_NAMESPACES.map((name) => `${name}.*`);

export type StandardLibrary = {
  readonly version: string;
  readonly symbols: SymbolTable;
  /** The text of a file such as `std/vec.blood`. */
  readonly read: (file: string) => Promise<string | undefined>;
};

type ShownItem = {
  readonly name: string;
  readonly file: string;
  readonly text: string;
};

const isShownItem = (value: unknown): value is ShownItem => {
  if (typeof value !== 'object' || value === null) return false;
  const { name, file, text } = value as Readonly<Record<string, unknown>>;
  return [name, file, text].every((part) => typeof part === 'string');
};

/**
 * Puts the files together from the definitions that `blood show` prints. Their
 * order and the comments between them are not known.
 */
export const joinSources = (
  output: string,
  version: string,
): Map<string, string> | undefined => {
  let items: unknown;
  try {
    items = (JSON.parse(output) as { items?: unknown }).items;
  } catch {
    return undefined;
  }
  if (!Array.isArray(items)) return undefined;

  const files = new Map<string, string[]>();
  const namespaces = new Map<string, string>();
  for (const { file, text } of items.filter(isShownItem)) {
    // Blood puts a line such as `namespace std;` before each definition.
    const [, namespace = '', source = text] =
      /^namespace ([\w.#]+);\n([\s\S]*)$/.exec(text) ?? [];
    const parts = files.get(file) ?? [
      `// The standard library of Blood ${version}, as \`blood show\` prints it. Read-only.`,
    ];
    files.set(file, parts);
    if (namespaces.get(file) !== namespace && namespace !== '') {
      parts.push(`namespace ${namespace}`);
      namespaces.set(file, namespace);
    }
    parts.push(source.trim());
  }
  return new Map(
    [...files].map(([file, parts]) => [file, `${parts.join('\n\n')}\n`]),
  );
};

const isPublic = ({ kind, signature }: BloodSymbol): boolean =>
  kind === 'impl' || !/^priv\b/.test(signature);

const isInside = (file: string): boolean =>
  /^std\/[\w./-]+\.blood$/.test(file) && !file.includes('..');

const readIndex = async (
  folder: string,
): Promise<BloodSymbol[] | undefined> => {
  try {
    const rows: unknown = JSON.parse(
      await readFile(join(folder, INDEX), 'utf8'),
    );
    return Array.isArray(rows) ? (rows as BloodSymbol[]) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Asks the compiler for its standard library once per version. The questions
 * go to a tiny project of their own, so that errors in the user's code do not
 * matter.
 */
export const createLibraries = (
  session: BloodSession,
  storage: string,
): {
  readonly get: (version: string) => Promise<StandardLibrary | undefined>;
  /** Resolves when no listing uses the shared folder any more. */
  readonly dispose: () => Promise<void>;
} => {
  const { output } = session;
  const parent = join(storage, 'standard-library');
  const lifetime = new AbortController();
  const libraries = new Map<
    string,
    {
      readonly library: Promise<StandardLibrary | undefined>;
      retryAt: number;
    }
  >();
  const reported = new Set<string>();
  const folderOf = (version: string): string =>
    join(parent, `${version.replaceAll(/[^\w.-]/g, '_')}-${FORMAT}`);

  const build = async (
    version: string,
    folder: string,
  ): Promise<BloodSymbol[] | undefined> => {
    const work = `${folder}-${process.pid}`;
    await rm(work, WHOLE_FOLDER);
    await mkdir(join(work, 'project'), { recursive: true });
    const isDefault = version === session.binary.version;
    const pin = isDefault ? '' : `, toolchain: "${version}"`;
    await writeFile(
      join(work, 'project', 'package.blood'),
      `Package { name: "library_index"${pin} }\n`,
    );
    await writeFile(
      join(work, 'project', 'main.blood'),
      'namespace library_index\n\nfn main() -> u8 { 0 }\n',
    );
    const ask = async (args: readonly string[]): Promise<string> => {
      const result = await session.run(
        join(work, 'project'),
        [...args, '--db', join(work, 'store')],
        { signal: lifetime.signal, timeoutMs: TIMEOUT_MS },
      );
      return result._tag === 'Exited' ? result.stdout : '';
    };
    try {
      const all = parseSymbols(
        await ask(['map', '--json', '--all', '--limit', '1000000']),
      );
      const files =
        all && joinSources(await ask(['show', '--json', ...SOURCES]), version);
      if (lifetime.signal.aborted) return undefined;
      if (!all || !files) {
        if (!reported.has(version)) {
          output.warn(`Blood ${version} did not list its standard library.`);
        }
        reported.add(version);
        return undefined;
      }
      const symbols = all.filter(
        (symbol) => isInside(symbol.file) && isPublic(symbol),
      );
      for (const [file, text] of files) {
        if (!isInside(file)) continue;
        await mkdir(dirname(join(work, file)), { recursive: true });
        await writeFile(join(work, file), text);
      }
      await writeFile(join(work, INDEX), JSON.stringify(symbols));
      await rm(join(work, 'project'), WHOLE_FOLDER);
      await rm(join(work, 'store'), WHOLE_FOLDER);
      // Another window can have finished the same index in the meantime.
      const finished = await readIndex(folder);
      if (finished) return finished;
      await rm(folder, WHOLE_FOLDER);
      await moveFolder(work, folder);
      return symbols;
    } finally {
      await rm(work, WHOLE_FOLDER);
    }
  };

  /** Libraries of compilers that no longer exist are only in the way. */
  const removeOld = async (): Promise<void> => {
    const names = await readdir(parent).catch(() => []);
    await Promise.all(
      names.map(async (name) => {
        const path = join(parent, name);
        const used = (await stat(path).catch(() => undefined))?.mtimeMs;
        if (used === undefined || Date.now() - used < UNUSED_MS) return;
        await rm(path, WHOLE_FOLDER);
      }),
    );
  };

  const load = async (
    version: string,
  ): Promise<StandardLibrary | undefined> => {
    const folder = folderOf(version);
    const symbols = (await readIndex(folder)) ?? (await build(version, folder));
    if (!symbols) return undefined;
    const now = new Date();
    await utimes(folder, now, now).catch(() => undefined);
    await removeOld();
    return {
      version,
      symbols: createSymbolTable(symbols),
      read: async (file) =>
        isInside(file)
          ? readFile(join(folder, file), 'utf8').catch(() => undefined)
          : undefined,
    };
  };

  return {
    get: (version) => {
      const known = libraries.get(version);
      if (known && Date.now() < known.retryAt) return known.library;
      const library = load(version).catch((error: unknown) => {
        output.warn(`Cannot read the standard library: ${String(error)}`);
        return undefined;
      });
      const entry = { library, retryAt: Number.POSITIVE_INFINITY };
      libraries.set(version, entry);
      // The compiler can be installed later, or the failure was a chance.
      void library.then((found) => {
        if (!found) entry.retryAt = Date.now() + RETRY_MS;
      });
      return library;
    },
    dispose: async () => {
      lifetime.abort();
      await Promise.all([...libraries.values()].map(({ library }) => library));
    },
  };
};
