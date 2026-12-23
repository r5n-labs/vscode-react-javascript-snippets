/**
 * Reads the output of `blood lint --json` and works out where each finding
 * belongs. Lines and columns in this module are zero-based and columns count
 * UTF-16 units, like VS Code positions, unless a name says otherwise.
 */

import { scanDeclarations } from './scan';

export type LintSeverity = 'error' | 'warning' | 'advice';

export type LintSpan = {
  /** Relative to the project root, with forward slashes. */
  readonly file: string;
  /** One-based. */
  readonly line: number;
  /** One-based, counted in code points: neither bytes nor UTF-16 units. */
  readonly codePointColumn: number;
  readonly byteLength: number;
};

export type LintFinding = {
  readonly rule: string;
  readonly severity: LintSeverity;
  readonly message: string;
  readonly suggestion?: string | undefined;
  /** The qualified name of the definition the finding is about. */
  readonly definition: string;
  /** Missing when the finding is about the whole definition. */
  readonly span?: LintSpan | undefined;
  /** Whether `blood lint --fix` would fix it. */
  readonly isFixable?: boolean;
};

export type LintReport =
  | { readonly _tag: 'Linted'; readonly findings: readonly LintFinding[] }
  /** The project has errors, so blood did not lint it. */
  | {
      readonly _tag: 'Refused';
      readonly reason: string;
      /** The errors, as blood prints them. */
      readonly errors: readonly string[];
    }
  | { readonly _tag: 'Unreadable'; readonly reason: string };

export type TextRange = {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
};

export type NamedDeclaration = {
  readonly name: string;
  readonly range: TextRange;
};

export type DeclarationPlace = {
  readonly file: string;
  readonly range: TextRange;
};

type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readSpan = (value: unknown): LintSpan | undefined => {
  if (!isObject(value)) return undefined;
  const { file, line, col, byte_lo: byteStart, byte_hi: byteEnd } = value;
  if (typeof file !== 'string' || typeof line !== 'number') return undefined;
  return {
    file,
    line,
    codePointColumn: typeof col === 'number' ? col : 1,
    byteLength:
      typeof byteStart === 'number' && typeof byteEnd === 'number'
        ? byteEnd - byteStart
        : 0,
  };
};

const readFinding = (value: unknown): LintFinding | undefined => {
  if (!isObject(value)) return undefined;
  const { rule, severity, message, suggestion, def_name: definition } = value;
  if (typeof rule !== 'string' || typeof message !== 'string') return undefined;
  return {
    rule,
    severity:
      severity === 'error' || severity === 'advice' ? severity : 'warning',
    message,
    suggestion: typeof suggestion === 'string' ? suggestion : undefined,
    definition: typeof definition === 'string' ? definition : '',
    span: readSpan(value['span']),
    ...(value['fixable'] === true ? { isFixable: true } : {}),
  };
};

export const parseLintReport = (output: string): LintReport => {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return { _tag: 'Unreadable', reason: 'the output is not JSON' };
  }
  if (!isObject(json)) {
    return { _tag: 'Unreadable', reason: 'the output is not an object' };
  }
  if (json['ok'] === false) {
    // A broken manifest gives a message, broken sources give a stage.
    const { message, stage, diagnostics } = json;
    return {
      _tag: 'Refused',
      reason:
        typeof message === 'string'
          ? message
          : `errors at stage ${String(stage)}`,
      errors: Array.isArray(diagnostics)
        ? diagnostics.filter((entry) => typeof entry === 'string')
        : [],
    };
  }
  const rows = json['findings'];
  if (!Array.isArray(rows)) {
    return { _tag: 'Unreadable', reason: 'the output has no findings list' };
  }
  const findings = rows.flatMap((row: unknown) => readFinding(row) ?? []);
  return findings.length === rows.length
    ? { _tag: 'Linted', findings }
    : {
        _tag: 'Unreadable',
        reason: 'a finding has no rule or message',
      };
};

/** Finds a span in the text blood read, or nothing if the text is another. */
export const spanRange = (
  text: string,
  span: LintSpan,
): TextRange | undefined => {
  const lines = text.split('\n');
  const startLine = span.line - 1;
  const lineText = lines[startLine];
  if (lineText === undefined) return undefined;

  const before = [...lineText].slice(0, span.codePointColumn - 1);
  const startColumn = before.join('').length;
  const rest = [lineText.slice(startColumn), ...lines.slice(startLine + 1)];

  let bytesLeft = span.byteLength;
  for (const [index, line] of rest.entries()) {
    const offset = index === 0 ? startColumn : 0;
    const lineBytes = Buffer.byteLength(line);
    if (bytesLeft <= lineBytes) {
      const covered = Buffer.from(line).subarray(0, bytesLeft).toString();
      return {
        startLine,
        startColumn,
        endLine: startLine + index,
        endColumn: offset + covered.length,
      };
    }
    bytesLeft -= lineBytes + 1;
  }
  return undefined;
};

const NAMESPACE_KEYWORD = /^([ \t]*)namespace(?=[ \t])/gm;
const LEADING_ATTRIBUTES = /^[ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)+/gm;
const DOTTED_NAME = /^\w+(?:\.\w+)*/;

/**
 * Lists declarations under the names the compiler reports: `ns.Type.method`,
 * or `ns.` and the text of a test. A `namespace` line applies up to the next
 * one.
 */
export const scanQualifiedDeclarations = (text: string): NamedDeclaration[] => {
  const lines = text.split('\n');
  // The scanner knows what is code and what is a comment or a string, but not
  // namespaces or attributes in front of a declaration. Both are replaced with
  // something it does know, of the same length so that positions stay right.
  const declarations = scanDeclarations(
    text
      .replaceAll(LEADING_ATTRIBUTES, (match) => ' '.repeat(match.length))
      .replaceAll(NAMESPACE_KEYWORD, '$1const    '),
  );
  const named: NamedDeclaration[] = [];
  let namespace = '';

  for (const { kind, name, line, startColumn, endColumn } of declarations) {
    const lineText = lines[line] ?? '';
    // The scanner stops at the first dot of `fn Pair.show`.
    const fullName =
      kind === 'test'
        ? name
        : (DOTTED_NAME.exec(lineText.slice(startColumn))?.[0] ?? name);
    if (lineText.slice(0, startColumn).trim() === 'namespace') {
      namespace = `${fullName}.`;
      continue;
    }
    named.push({
      name: `${namespace}${fullName}`,
      range: {
        startLine: line,
        startColumn,
        endLine: line,
        endColumn: kind === 'test' ? endColumn : startColumn + fullName.length,
      },
    });
  }
  return named;
};

/**
 * Collects every place that declares a name. More than one place means the
 * name is ambiguous: two packages of a workspace may each have a private
 * definition with that name, and blood reports both under the same one.
 */
export const indexDeclarations = (
  files: Iterable<
    readonly [file: string, declared: readonly NamedDeclaration[]]
  >,
): Map<string, DeclarationPlace[]> => {
  const index = new Map<string, DeclarationPlace[]>();
  for (const [file, declared] of files) {
    for (const { name, range } of declared) {
      const places = index.get(name);
      if (places) places.push({ file, range });
      else index.set(name, [{ file, range }]);
    }
  }
  return index;
};

/**
 * Moves ranges from one text to another one, such as from the saved text to
 * the text in the editor. A range gets no new place when the edit touched its
 * lines.
 */
export const createRangeMover = (
  from: string,
  to: string,
): ((range: TextRange) => TextRange | undefined) => {
  if (from === to) return (range) => range;
  const before = from.split(/\r?\n/);
  const after = to.split(/\r?\n/);
  const shortest = Math.min(before.length, after.length);

  let same = 0;
  while (same < shortest && before[same] === after[same]) same += 1;
  let sameAtEnd = 0;
  while (
    sameAtEnd < shortest - same &&
    before.at(-1 - sameAtEnd) === after.at(-1 - sameAtEnd)
  ) {
    sameAtEnd += 1;
  }

  const shift = after.length - before.length;
  return (range) => {
    if (range.endLine < same) return range;
    if (range.startLine < before.length - sameAtEnd) return undefined;
    return {
      ...range,
      startLine: range.startLine + shift,
      endLine: range.endLine + shift,
    };
  };
};

const reverse = (path: string): string => [...path].toReversed().join('');

/**
 * Whether a problem matcher with `"fileLocation": "search"` would open the
 * right file for every path blood can print. VS Code walks the workspace
 * folder and takes the first file whose full path ends with the printed text,
 * so `main.blood` can open `other/main.blood` or even `domain.blood`.
 *
 * Paths use forward slashes. `folderFiles` are the files VS Code would see.
 */
export const isSearchReliable = (
  root: string,
  projectFiles: readonly string[],
  folderFiles: readonly string[],
): boolean => {
  // In sorted reversed paths, all files with one ending are neighbours.
  const reversed = folderFiles.map((file) => reverse(file)).toSorted();
  const inFolder = new Set(folderFiles);

  return projectFiles.every((file) => {
    // VS Code would open the printed path as an absolute one.
    if (!inFolder.has(file)) return false;
    const ending = reverse(file.slice(root.length + 1));
    let low = 0;
    let high = reversed.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((reversed[middle] ?? '') < ending) low = middle + 1;
      else high = middle;
    }
    const unwanted = reversed[low + 1];
    return unwanted?.startsWith(ending) !== true;
  });
};
