/**
 * Completion and hover for `package.blood` and `workspace.blood`. Both hold one
 * value of a closed shape. No command prints that shape, so it stands here, and
 * a test asks the installed compiler about every name in it.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

import {
  CompletionItem,
  CompletionItemKind,
  Disposable,
  Hover,
  languages,
  MarkdownString,
  Position,
  Range as TextRange,
  SnippetString,
  TextEdit,
  type CancellationToken,
  type DocumentFilter,
  type TextDocument,
} from 'vscode';

import { runProcess } from './process';
import { isWorkspaceMember, parseWorkspaceMembers } from './roots';
import { maskLiterals } from './scan';
import type { ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import { isOwnSource, listBloodFiles } from './sources';
import { closingBracket, type Range } from './statements';

const PACKAGE_MANIFEST = 'package.blood';
const TIMEOUT_MS = 10_000;

const MANIFESTS: DocumentFilter = {
  language: 'blood',
  scheme: 'file',
  pattern: '**/{package,workspace}.blood',
};

type Field = {
  /** `str`, `bool`, or a name from `WORDS` or `RECORDS`; `[...]` is a list. */
  readonly type: string;
  readonly doc: string;
};
type Fields = Readonly<Record<string, Field>>;

const CAPS_OF_DEPENDENCY: Fields = {
  allow_ffi: {
    type: 'bool',
    doc: 'Whether the package may use C code. Default: `false`.',
  },
  allow_callbacks: {
    type: '[str]',
    doc: 'Names of the C functions that a package from outside the project may define. Needs `allow_ffi: true`.',
  },
};

const LINK: Field = { type: 'Link', doc: '' };

/** The fields of every constructor, in the order that suits a manifest. */
export const RECORDS: Readonly<Record<string, Fields>> = {
  Package: {
    name: { type: 'str', doc: 'The name of the package. Required.' },
    version: { type: 'str', doc: 'Default: `"0.1.0"`.' },
    entry: {
      type: 'str',
      doc: 'The full name of the function that starts the program, such as `"app.main"`.',
    },
    src: {
      type: 'str',
      doc: 'The folder with the sources, inside the package. Default: the folder of this file.',
    },
    deps: { type: '[Dep]', doc: 'The packages that this one uses.' },
    test_deps: {
      type: '[Dep]',
      doc: 'Packages that only the tests use. A name cannot be in `deps` as well.',
    },
    caps: {
      type: '[Cap]',
      doc: 'The most that this package may do. Without it, the package may do whatever its `needs` add up to; `[]` allows nothing.',
    },
    test_caps: {
      type: '[Cap]',
      doc: 'What the tests of this package may do in addition to `caps`.',
    },
    grants: {
      type: '[Grant]',
      doc: 'Allows indirect dependencies to do what they ask for. Only the manifest at the root of the project counts.',
    },
    ffi: { type: 'Ffi', doc: 'The C code and libraries of this package.' },
    batches: {
      type: '[Batch]',
      doc: 'Groups of files that load together. The first batch that matches a file claims it.',
    },
    unloaded: { type: '[str]', doc: 'Path patterns of files to leave out.' },
    toolchain: {
      type: 'str',
      doc: 'The exact Blood version for the project, such as `"0.0.20"`. In a workspace it belongs in `workspace.blood`.',
    },
    trust: {
      type: 'Trust',
      doc: 'What kind of package this is. Only a `workspace.blood` can vouch for more than `.User`. Default: `.User`.',
    },
  },
  Workspace: {
    members: {
      type: '[str]',
      doc: 'The folders of the packages. `libs/*` is one level and `libs/**` is all of them. Required.',
    },
    default: {
      type: '[str]',
      doc: 'The members that a command covers when it names none. Default: all members.',
    },
    grants: {
      type: '[Grant]',
      doc: 'Allows indirect dependencies to do what they ask for.',
    },
    toolchain: {
      type: 'str',
      doc: 'The exact Blood version for the project, such as `"0.0.20"`.',
    },
  },
  Dep: {
    name: { type: 'str', doc: 'The name of the package. Required.' },
    source: {
      type: 'Source',
      doc: 'Where the package comes from. Default: `.Workspace`.',
    },
    caps: {
      type: '[Cap]',
      doc: 'The most that the package may do. One from outside the project may do nothing by default.',
    },
    ...CAPS_OF_DEPENDENCY,
  },
  Grant: {
    via: {
      type: '[str]',
      doc: 'The chain of packages from a direct dependency to the one that this allows, such as `["http", "tls"]`. Required.',
    },
    caps: { type: '[Cap]', doc: 'The most that the package may do.' },
    ...CAPS_OF_DEPENDENCY,
  },
  Batch: {
    name: { type: 'str', doc: 'The name of the batch. Required.' },
    marks: { type: '[Mark]', doc: 'What is special about the batch.' },
    include: { type: '[str]', doc: 'Path patterns of its files.' },
    exclude: { type: '[str]', doc: 'Path patterns of files to leave out.' },
  },
  Path: {
    path: {
      type: 'str',
      doc: 'The folder of a workspace member, relative to this file. Required.',
    },
  },
  Git: {
    url: {
      type: 'str',
      doc: 'The address of the repository, or `github:owner/repo`. Required.',
    },
    tag: { type: 'str', doc: 'A tag. Excludes `branch` and `rev`.' },
    branch: { type: 'str', doc: 'A branch. Excludes `tag` and `rev`.' },
    rev: { type: 'str', doc: 'A commit. Excludes `tag` and `branch`.' },
    path: { type: 'str', doc: 'A folder inside the repository.' },
    version: { type: 'str', doc: 'The lowest version to accept.' },
    hash: {
      type: 'str',
      doc: 'The expected contents: `blake3:` and 64 hexadecimal digits.',
    },
  },
  Ffi: {
    symbols: {
      type: '[str]',
      doc: 'The C names that the package may use or export. A `*` at the end stands for any rest.',
    },
    common: { ...LINK, doc: 'What to compile and link on every system.' },
    macos: { ...LINK, doc: 'What to compile and link on macOS only.' },
    linux: { ...LINK, doc: 'What to compile and link on Linux only.' },
    windows: { ...LINK, doc: 'What to compile and link on Windows only.' },
  },
  Link: {
    c_sources: { type: '[str]', doc: 'C files of the package to compile.' },
    include_dirs: { type: '[str]', doc: 'Folders with C headers.' },
    c_flags: { type: '[str]', doc: 'Flags for the C compiler.' },
    libs: { type: '[str]', doc: 'Libraries to link, without `-l`.' },
    lib_dirs: { type: '[str]', doc: 'Folders with libraries.' },
    frameworks: { type: '[str]', doc: 'Apple frameworks to link.' },
    ld_flags: { type: '[str]', doc: 'Flags for the linker.' },
  },
};

const RECORD_DOCS: Readonly<Record<string, string>> = {
  Package: 'A package: its name, its dependencies and what it may do.',
  Workspace: 'A project of several packages.',
  Dep: 'A package that this one uses.',
  Grant: 'Allows an indirect dependency to do what it asks for.',
  Batch: 'A group of files that load together.',
  Ffi: 'The C code and libraries of a package.',
  Link: 'What to compile and link.',
};

const allows = (service: string, what: string): string =>
  `Allows \`${service}\`: ${what}.`;

/** The words of every closed list, written with a dot. */
export const WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> =
  {
    Cap: {
      Fs: allows('std.sys.Fs', 'files and folders'),
      Net: allows('std.sys.Net', 'network connections'),
      Process: allows('std.sys.Process', 'other programs'),
      Env: allows('std.sys.Env', 'environment variables'),
      Stdio: allows('std.sys.Stdio', 'standard input and output'),
      Tty: allows('std.sys.Tty', 'the terminal'),
      Clock: allows('std.sys.Clock', 'the time'),
      Random: allows('std.sys.Random', 'random numbers'),
      Db: allows('std.sys.Db', 'databases'),
      Scheduler: allows('std.tasks.Tasks', 'concurrent tasks'),
    },
    Trust: {
      User: 'An app, a library or a dependency.',
      Compiler: 'A package of the compiler itself.',
      Std: 'The standard library.',
    },
    Mark: {
      Early: 'Code that generates other code.',
      Group: 'Files that use each other.',
      Leaf: 'Code that no other batch needs.',
      Test: 'Code for tests; builds skip it.',
    },
    Source: {
      Workspace: 'A member of this workspace, found by its name.',
      Blood:
        "One of Blood's own packages, in the version that matches the compiler.",
      Path: 'A member of this workspace, found by its folder.',
      Git: 'A package from a Git repository.',
    },
  };

/** A repository is pinned in one way only. */
const SELECTORS = ['tag', 'branch', 'rev'];

const RECORD_SNIPPETS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  Dep: {
    "one of Blood's packages": 'Dep { name: "$1", source: .Blood }',
    'workspace member': 'Dep { name: "$1" }',
    'Git repository':
      'Dep { name: "$1", source: .Git { url: "$2", tag: "$3" } }',
  },
  Grant: {
    'indirect dependency': 'Grant { via: ["$1", "$2"], caps: [$3] }',
  },
  Batch: { files: 'Batch { name: "$1", include: ["$2"] }' },
};

const WORD_SNIPPETS: Readonly<Record<string, string>> = {
  Path: '.Path { path: "$1" }',
  Git: '.Git { url: "$1", tag: "$2" }',
};

const isListType = (type: string): boolean => type.startsWith('[');
const elementOf = (type: string): string => type.replaceAll(/[[\]]/g, '');

/** What can be written at an offset. */
export type Place = Range & {
  /** The constructor around it, such as `Dep`. */
  readonly record: string;
  /** What is inside the braces of that constructor. */
  readonly body: Range;
  /** The names that the constructor or the list has already. */
  readonly used: ReadonlySet<string>;
} & (
    | { readonly _tag: 'FieldName' }
    | {
        readonly _tag: 'Value';
        readonly field: string;
        readonly isInList: boolean;
        /** Whether it is inside quotes; the range is then the text in them. */
        readonly isText: boolean;
      }
  );

const quoteCount = (code: string): number => code.split('"').length - 1;

/** The code of a range with everything inside further brackets hidden. */
export const topLevel = (code: string, { start, end }: Range): string => {
  const parts: string[] = [];
  for (let offset = start; offset < end;) {
    const close = '([{'.includes(code[offset] ?? '')
      ? closingBracket(code, offset)
      : undefined;
    const next = close === undefined || close >= end ? offset : close;
    parts.push(
      next === offset ? (code[offset] ?? '') : '#'.repeat(next + 1 - offset),
    );
    offset = next + 1;
  }
  return parts.join('');
};

/** The brackets that are open at an offset, the innermost first. */
const openAt = (code: string, end: number): number[] => {
  const open: number[] = [];
  for (let offset = 0; offset < end; offset += 1) {
    const character = code[offset] ?? '';
    if ('([{'.includes(character)) open.push(offset);
    if (')]}'.includes(character)) open.pop();
  }
  return open.toReversed();
};

const isInComment = (text: string, code: string, offset: number): boolean => {
  const line = text.lastIndexOf('\n', offset - 1) + 1;
  for (
    let at = text.indexOf('//', line);
    at >= 0 && at < offset;
    at = text.indexOf('//', at + 1)
  ) {
    // An address in quotes has two slashes too.
    if (code[at] === ' ' && quoteCount(code.slice(line, at)) % 2 === 0) {
      return true;
    }
  }
  return false;
};

const STARTS_ITEM = /(?:^|[,\n])\s*$/;
const AFTER_FIELD = /\b(\w+)\s*:\s*$/;

export const placeAt = (text: string, offset: number): Place | undefined => {
  const code = maskLiterals(text);
  if (isInComment(text, code, offset)) return undefined;
  const [inner, outer] = openAt(code, offset);
  if (inner === undefined) return undefined;

  const isText = quoteCount(code.slice(inner, offset)) % 2 === 1;
  const word = /\.?\w*$/.exec(code.slice(inner + 1, offset))?.[0] ?? '';
  const start = isText
    ? code.lastIndexOf('"', offset - 1) + 1
    : offset - word.length;
  // Without a closing quote the rest of the line can be anything.
  const rest = isText ? /^[^"\n{},]*(?=")/ : /^\w*/;
  const end = offset + (rest.exec(text.slice(offset))?.[0].length ?? 0);

  const isInList = code[inner] === '[';
  const list = isInList
    ? AFTER_FIELD.exec(code.slice(0, inner).slice(-200))
    : undefined;
  const open = isInList ? outer : inner;
  if (open === undefined || code[open] !== '{') return undefined;
  const record = /(\w+)\s*$/.exec(code.slice(0, open).slice(-200))?.[1] ?? '';
  if (!Object.hasOwn(RECORDS, record)) return undefined;

  const rangeAfter = (bracket: number): Range => ({
    start: bracket + 1,
    end: closingBracket(code, bracket) ?? offset,
  });
  const around = rangeAfter(inner);
  const before = topLevel(code, {
    start: around.start,
    end: isText ? start - 1 : start,
  });
  const after = { start: Math.min(end, around.end), end: around.end };
  const place = { start, end, record, body: rangeAfter(open) };

  const field = isInList ? list?.[1] : AFTER_FIELD.exec(before)?.[1];
  if (field !== undefined) {
    if (isInList && !STARTS_ITEM.test(before)) return undefined;
    const listed = isText
      ? Array.from(code.slice(0, around.end).matchAll(/"([^"]*)"/g))
          .map(({ index, 1: content = '' }) => ({
            from: index + 1,
            to: index + 1 + content.length,
          }))
          .filter(({ from }) => from > around.start && from !== start)
          .map(({ from, to }) => text.slice(from, to))
      : `${before} ${topLevel(code, after)}`.match(/\w+/g);
    return {
      ...place,
      _tag: 'Value',
      field,
      isInList,
      isText,
      used: new Set(isInList ? listed : []),
    };
  }
  if (isInList || isText || !STARTS_ITEM.test(before)) return undefined;
  const names = `${before}\n${topLevel(code, after)}`.matchAll(/(\w+)\s*:/g);
  return {
    ...place,
    _tag: 'FieldName',
    used: new Set(Array.from(names, ([, name = '']) => name)),
  };
};

/** Every `Dep { ... }` or `Grant { ... }` in code, from its name to its brace. */
export const findRecords = (code: string, record: 'Dep' | 'Grant'): Range[] =>
  Array.from(code.matchAll(new RegExp(`\\b${record}\\s*\\{`, 'g'))).flatMap(
    ({ 0: opening, index }) => {
      const end = closingBracket(code, index + opening.length - 1);
      return end === undefined ? [] : [{ start: index, end: end + 1 }];
    },
  );

/** A `Dep` of a manifest. The range is that of the name, without quotes. */
export type Dependency = Range & {
  readonly name: string;
  /** The whole `Dep { ... }`. */
  readonly record: Range;
  /** Such as `Blood`; undefined when the manifest leaves it out. */
  readonly source: string | undefined;
  /** Whether it is in `test_deps`. */
  readonly isForTests: boolean;
};

const SOURCE = /\bsource\s*:\s*(?:DepSource)?\.(\w+)/;

export const readDependencies = (text: string): Dependency[] => {
  const code = maskLiterals(text);
  return findRecords(code, 'Dep').flatMap((record) => {
    const start = code.indexOf('{', record.start) + 1;
    const body = topLevel(code, { start, end: record.end - 1 });
    const name = /\bname\s*:\s*"([^"]*)"/.exec(body);
    if (!name) return [];
    const nameEnd = start + name.index + name[0].length - 1;
    const range = { start: nameEnd - (name[1]?.length ?? 0), end: nameEnd };
    return [
      {
        ...range,
        name: text.slice(range.start, range.end),
        record,
        source: SOURCE.exec(body)?.[1],
        isForTests: /\btest_deps\s*:\s*$/.test(
          code.slice(0, openAt(code, record.start)[0]),
        ),
      },
    ];
  });
};

export type LocalPackage = { readonly name: string; readonly folder: string };

/** The packages below a folder, members of a workspace or not. */
export const findPackages = async (root: string): Promise<LocalPackage[]> => {
  const files = await listBloodFiles(root, isOwnSource);
  const packages = await Promise.all(
    files
      .filter((file) => basename(file) === PACKAGE_MANIFEST)
      .map(async (file) => {
        const text = await readFile(file, 'utf8').catch(() => '');
        const code = maskLiterals(text);
        const open = /\bPackage\s*\{/.exec(code);
        if (!open) return [];
        const start = open.index + open[0].length;
        const body = topLevel(code, { start, end: code.length });
        const name = /\bname\s*:\s*"([^"]*)"/.exec(body);
        if (!name) return [];
        const end = start + name.index + name[0].length - 1;
        return [
          {
            name: text.slice(end - (name[1]?.length ?? 0), end),
            folder: dirname(file),
          },
        ];
      }),
  );
  return packages.flat();
};

const pathFrom = (from: string, to: string): string =>
  relative(from, to).split(sep).join('/');

/** The members of the workspace at a root; none in a single package. */
export const findMembers = async (root: string): Promise<LocalPackage[]> => {
  const manifest = await readFile(join(root, 'workspace.blood'), 'utf8').catch(
    () => undefined,
  );
  const members =
    manifest === undefined ? undefined : parseWorkspaceMembers(manifest);
  if (members === undefined) return [];
  return (await findPackages(root)).filter(({ folder }) =>
    isWorkspaceMember(members, pathFrom(root, folder)),
  );
};

const readLockedNames = async (root: string): Promise<string[]> => {
  const lock = await readFile(join(root, 'package.lock'), 'utf8').catch(
    () => '',
  );
  return Array.from(
    lock.matchAll(/\bLockedDep\s*\{\s*name\s*:\s*"([^"]+)"/g),
    ([, name = '']) => name,
  );
};

/** Reads the list of packages in `blood guide packages`. */
export const parseOfficialPackages = (guide: string): Map<string, string> => {
  const list = guide.split('\n# Blood packages\n')[1] ?? '';
  const lines = list.matchAll(/^- (`[\w.]+`(?:, `[\w.]+`)*): (.+)$/gm);
  return new Map(
    Array.from(lines).flatMap(([, names = '', description = '']) =>
      Array.from(
        names.matchAll(/[\w.]+/g),
        ([name]) => [name, description] as const,
      ),
    ),
  );
};

export const isObject = (
  value: unknown,
): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseObject = (
  json: string,
): Readonly<Record<string, unknown>> | undefined => {
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Blood's own packages with a description, by name. */
export type OfficialPackages = () => Promise<ReadonlyMap<string, string>>;

export const createOfficialPackages = ({
  binary,
  output,
}: Pick<BloodSession, 'binary' | 'output'>): OfficialPackages => {
  let known: Promise<ReadonlyMap<string, string>> | undefined;
  const load = async (): Promise<ReadonlyMap<string, string>> => {
    // Opens no store, so it need not wait for the commands of a project.
    const result = await runProcess(
      binary.path,
      ['guide', 'packages', '--json'],
      { cwd: homedir(), timeoutMs: TIMEOUT_MS },
    );
    const guide =
      result._tag === 'Exited' ? parseObject(result.stdout)?.['text'] : '';
    const packages = parseOfficialPackages(
      typeof guide === 'string' ? guide : '',
    );
    if (packages.size === 0) {
      output.warn('Cannot read the list of packages from blood guide');
      known = undefined;
    }
    return packages;
  };
  return () => (known ??= load());
};

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

const codeList = (names: readonly string[]): string =>
  names.map((name) => `\`${name}\``).join(', ');

/** The answer of `blood pkg why NAME --json` as Markdown. */
export const describePackage = (
  answer: Readonly<Record<string, unknown>>,
  description: string | undefined,
): string | undefined => {
  const { ok, name, version, source, caps, chains } = answer;
  if (ok !== true || typeof name !== 'string') return undefined;
  const from = isObject(source) ? source : {};
  const pin = [from['tag'], from['branch'], from['rev']].find(
    (value) => typeof value === 'string' && value !== '',
  );
  const place = [
    typeof from['url'] === 'string' ? `<${from['url']}>` : 'this workspace',
    typeof from['path'] === 'string' && from['path'] !== ''
      ? `folder \`${from['path']}\``
      : undefined,
    pin === undefined
      ? undefined
      : `at \`${String(pin).replace(/^([0-9a-f]{12})[0-9a-f]{28}$/, '$1')}\``,
  ];
  const allowed = [
    ...strings(caps).map((cap) => `.${cap.replace(/^\./, '')}`),
    ...(answer['allow_ffi'] === true ? ['allow_ffi'] : []),
  ];
  const indirect = (Array.isArray(chains) ? chains : [])
    .map((chain) => (isObject(chain) ? strings(chain['nodes']) : []))
    .filter((nodes) => nodes.length > 2);
  return [
    `**${name}** ${typeof version === 'string' ? version : ''}`,
    description,
    `From ${place.filter((part) => part !== undefined).join(', ')}`,
    `May use: ${allowed.length > 0 ? codeList(allowed) : 'nothing special'}`,
    indirect.length > 0
      ? `Also needed through ${indirect
          .slice(0, 5)
          .map((nodes) => `\`${nodes.join(' > ')}\``)
          .join(', ')}`
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join('\n\n');
};

const describeField = (name: string, { type, doc }: Field): string =>
  `\`${name}: ${type}\`\n\n${doc}`;

type Suggestion = {
  readonly label: string;
  readonly kind: CompletionItemKind;
  readonly detail?: string | undefined;
  readonly doc?: string | undefined;
  /** Text shown after the label, to tell equal labels apart. */
  readonly variant?: string;
  readonly insert?: string | SnippetString;
  /** Whether the next choice should open at once. */
  readonly opensNext?: boolean;
  readonly alsoEdit?: TextEdit;
};

const toItem = (
  range: TextRange,
  suggestion: Suggestion,
  index: number,
): CompletionItem => {
  const { label, kind, detail, doc, variant, insert } = suggestion;
  const item = new CompletionItem(
    variant === undefined ? label : { label, description: variant },
    kind,
  );
  item.range = range;
  item.filterText = label;
  item.insertText = insert ?? label;
  // The order of the lists above is the useful one.
  item.sortText = String(index).padStart(4, '0');
  if (detail !== undefined) item.detail = detail;
  if (doc !== undefined) item.documentation = new MarkdownString(doc);
  if (suggestion.alsoEdit) item.additionalTextEdits = [suggestion.alsoEdit];
  if (suggestion.opensNext) {
    item.command = {
      command: 'editor.action.triggerSuggest',
      title: 'Suggest',
    };
  }
  return item;
};

const fieldSnippet = (name: string, { type }: Field): string => {
  const element = elementOf(type);
  if (type === 'str') return `${name}: "$1"`;
  if (type === 'bool') return `${name}: true`;
  if (type === '[str]') return `${name}: ["$1"]`;
  if (isListType(type)) return `${name}: [$1]`;
  return Object.hasOwn(WORDS, element)
    ? `${name}: $1`
    : `${name}: ${element} { $1 }`;
};

const suggestFields = (
  { record, used, end, body }: Place,
  text: string,
): Suggestion[] => {
  const written = topLevel(maskLiterals(text), body);
  const source = SOURCE.exec(written)?.[1];
  const isForeign =
    record === 'Grant' || source === 'Blood' || source === 'Git';
  const allowsCallbacks = isForeign && /\ballow_ffi\s*:\s*true\b/.test(written);
  // Blood refuses these together with, or without, another field.
  const isRefused = (name: string): boolean =>
    (record === 'Git' &&
      SELECTORS.includes(name) &&
      SELECTORS.some((selector) => used.has(selector))) ||
    (name === 'allow_callbacks' && !allowsCallbacks);
  // Renaming a field must not add a second value.
  const isNameOnly = /^\s*:/.test(text.slice(end));
  return Object.entries(RECORDS[record] ?? {})
    .filter(([name]) => !used.has(name) && !isRefused(name))
    .map(([label, field]) => ({
      label,
      kind: CompletionItemKind.Field,
      detail: field.type,
      doc: field.doc,
      ...(isNameOnly
        ? {}
        : {
            insert: new SnippetString(fieldSnippet(label, field)),
            opensNext: field.type !== 'bool',
          }),
    }));
};

const suggestValues = (
  { used }: Place,
  { type }: Field,
  text: string,
  end: number,
): Suggestion[] => {
  const element = elementOf(type);
  const hasBody = /^\s*\{/.test(text.slice(end));
  if (element === 'bool') {
    return ['true', 'false'].map((label) => ({
      label,
      kind: CompletionItemKind.Keyword,
    }));
  }
  const words = Object.entries(WORDS[element] ?? {})
    .filter(([word]) => !used.has(word))
    .map(([word, doc]) => {
      const snippet = hasBody ? undefined : WORD_SNIPPETS[word];
      return {
        label: `.${word}`,
        kind: CompletionItemKind.EnumMember,
        doc,
        ...(snippet === undefined
          ? {}
          : {
              insert: new SnippetString(snippet),
              opensNext: word === 'Path',
            }),
      };
    });
  if (words.length > 0) return words;
  if (!Object.hasOwn(RECORDS, element)) return [];
  const snippets = RECORD_SNIPPETS[element] ?? { '': `${element} { $1 }` };
  return Object.entries(snippets).map(([variant, snippet]) => ({
    label: element,
    kind: CompletionItemKind.Struct,
    doc: RECORD_DOCS[element],
    variant,
    ...(hasBody ? {} : { insert: new SnippetString(snippet), opensNext: true }),
  }));
};

/** Registers completion and hover; both only where the server has no own. */
export const registerManifestLanguage = (
  { binary, rootFor }: Pick<BloodSession, 'binary' | 'rootFor'>,
  official: OfficialPackages,
  offers: ServerOffers,
): Disposable => {
  const lifetime = new AbortController();

  const suggestDependencies = async (
    document: TextDocument,
    root: string,
    { body, end, start }: Place,
  ): Promise<Suggestion[]> => {
    const text = document.getText();
    const source = SOURCE.exec(topLevel(maskLiterals(text), body))?.[1];
    const taken = new Set(
      readDependencies(text)
        .filter((dependency) => dependency.start !== start)
        .map(({ name }) => name),
    );
    const isLocal = source === undefined || source !== 'Blood';
    const isOfficial = source === undefined || source === 'Blood';
    const own = dirname(document.uri.fsPath);
    const members =
      isLocal && source !== 'Git'
        ? (await findMembers(root)).filter(({ folder }) => folder !== own)
        : [];
    const names = new Set(members.map(({ name }) => name));
    // Without a source, Blood looks for a member of the workspace.
    const quote = document.positionAt(end + 1);
    const addSource =
      source === undefined && text[end] === '"'
        ? { alsoEdit: TextEdit.insert(quote, ', source: .Blood') }
        : {};
    return [
      ...members.map(({ name, folder }) => ({
        label: name,
        kind: CompletionItemKind.Module,
        detail: pathFrom(root, folder),
      })),
      ...Array.from(isOfficial ? await official() : [])
        .filter(([name]) => !names.has(name))
        .map(([label, doc]) => ({
          label,
          kind: CompletionItemKind.Module,
          detail: "Blood's own package",
          doc,
          ...addSource,
        })),
    ].filter(({ label }) => !taken.has(label));
  };

  const suggestTexts = async (
    document: TextDocument,
    place: Place & { readonly _tag: 'Value' },
  ): Promise<Suggestion[]> => {
    const { record, field, used } = place;
    const folder = dirname(document.uri.fsPath);
    if (field === 'toolchain') {
      return [{ label: binary.version, kind: CompletionItemKind.Value }];
    }
    const toFolders = (
      packages: readonly LocalPackage[],
    ): readonly Suggestion[] =>
      packages
        .map(({ name, folder: other }) => ({
          label: pathFrom(folder, other),
          kind: CompletionItemKind.Folder,
          detail: name,
        }))
        .filter(({ label }) => label !== '');
    if (record === 'Workspace') {
      const members = parseWorkspaceMembers(document.getText()) ?? [];
      return toFolders(await findPackages(folder)).filter(({ label }) =>
        field === 'default'
          ? isWorkspaceMember(members, label) && !used.has(label)
          : !isWorkspaceMember([...used], label),
      );
    }
    const root = (await rootFor(document.uri)) ?? folder;
    if (record === 'Path') return [...toFolders(await findMembers(root))];
    if (record === 'Dep' && field === 'name') {
      return suggestDependencies(document, root, place);
    }
    if (record === 'Grant' && field === 'via') {
      const direct = readDependencies(document.getText())
        .filter(({ source }) => source === 'Blood' || source === 'Git')
        .map(({ name }) => name);
      const names = new Set([...direct, ...(await readLockedNames(root))]);
      return Array.from(names)
        .filter((name) => !used.has(name))
        .map((label) => ({ label, kind: CompletionItemKind.Module }));
    }
    return [];
  };

  const suggest = async (
    document: TextDocument,
    offset: number,
  ): Promise<CompletionItem[]> => {
    const text = document.getText();
    const place = placeAt(text, offset);
    if (!place) return [];
    const range = new TextRange(
      document.positionAt(place.start),
      document.positionAt(place.end),
    );
    const toItems = (suggestions: readonly Suggestion[]): CompletionItem[] =>
      suggestions.map((entry, index) => toItem(range, entry, index));
    if (place._tag === 'FieldName') return toItems(suggestFields(place, text));

    const field = RECORDS[place.record]?.[place.field];
    if (!field) return [];
    const isString = elementOf(field.type) === 'str';
    if (place.isText) {
      return isString ? toItems(await suggestTexts(document, place)) : [];
    }
    if (isListType(field.type) !== place.isInList) return [];
    return toItems(suggestValues(place, field, text, place.end));
  };

  const describeName = async (
    document: TextDocument,
    name: string,
    token: CancellationToken,
  ): Promise<string | undefined> => {
    const root = await rootFor(document.uri);
    const description = (await official()).get(name);
    if (root === undefined || name.startsWith('-')) return description;
    const abort = new AbortController();
    const listener = token.onCancellationRequested(() => abort.abort());
    const result = await runProcess(
      binary.path,
      ['pkg', 'why', name, '--json'],
      {
        cwd: root,
        signal: AbortSignal.any([abort.signal, lifetime.signal]),
        timeoutMs: TIMEOUT_MS,
      },
    );
    listener.dispose();
    const answer =
      result._tag === 'Exited' ? parseObject(result.stdout) : undefined;
    return (answer && describePackage(answer, description)) ?? description;
  };

  const hoverAt = async (
    document: TextDocument,
    offset: number,
    token: CancellationToken,
  ): Promise<Hover | undefined> => {
    const text = document.getText();
    const end = offset + (/^\w*/.exec(text.slice(offset))?.[0].length ?? 0);
    const word = /\w*$/.exec(text.slice(0, end))?.[0] ?? '';
    const place = placeAt(text, end);
    const isCode = maskLiterals(text).slice(0, end).endsWith(word);
    const hover = (
      markdown: string | undefined,
      { start, end: last }: Range,
    ): Hover | undefined =>
      markdown === undefined || markdown === ''
        ? undefined
        : new Hover(
            new MarkdownString(markdown),
            new TextRange(
              document.positionAt(start),
              document.positionAt(last),
            ),
          );

    const isRecord =
      Object.hasOwn(RECORD_DOCS, word) && /^\s*\{/.test(text.slice(end));
    if (isRecord && isCode) {
      return hover(RECORD_DOCS[word], { start: end - word.length, end });
    }
    if (!place) return undefined;
    const written = text.slice(place.start, place.end);
    if (place._tag === 'FieldName') {
      const field = RECORDS[place.record]?.[written];
      return hover(field && describeField(written, field), place);
    }
    const { record, field: name, isText } = place;
    if (!isText) {
      const element = elementOf(RECORDS[record]?.[name]?.type ?? '');
      return hover(WORDS[element]?.[written.replace('.', '')], place);
    }
    const isPackage =
      (record === 'Dep' && name === 'name') ||
      (record === 'Grant' && name === 'via');
    return isPackage && written !== ''
      ? hover(await describeName(document, written, token), place)
      : undefined;
  };

  return Disposable.from(
    { dispose: () => lifetime.abort() },
    languages.registerCompletionItemProvider(
      MANIFESTS,
      {
        provideCompletionItems: (document, position: Position) =>
          offers(document, 'completionProvider')
            ? []
            : suggest(document, document.offsetAt(position)),
      },
      '.',
      '"',
    ),
    languages.registerHoverProvider(MANIFESTS, {
      provideHover: (document, position: Position, token) =>
        hoverAt(document, document.offsetAt(position), token),
    }),
  );
};
