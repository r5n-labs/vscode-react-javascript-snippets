/** Reads what the compiler says about a copy with a new name. */

import type { Checked, CompileError, Definition } from './renameParts';

/** Reads one entry of `diagnostics` in the answer of `blood check --json`. */
export const parseCompileError = (
  diagnostic: string,
): CompileError | undefined => {
  const [headline = ''] = diagnostic.split('\n', 1);
  const match =
    /^(?:\[\w+\] )?((?:rejected|unsupported) (\w+).*) \([^()]*\) at (.+\.blood):(\d+):(\d+)/.exec(
      headline,
    );
  if (!match) return undefined;
  const [, message = '', code = '', file = '', line, column] = match;
  return {
    code,
    message,
    file,
    line: Number(line) - 1,
    column: Number(column) - 1,
  };
};

const jsonOf = (text: string): Readonly<Record<string, unknown>> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null
      ? (value as Readonly<Record<string, unknown>>)
      : {};
  } catch {
    return {};
  }
};

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? '';

/**
 * The error that explains the others. A file with a syntax error is not loaded,
 * so all of its names are unbound in other files, and blood 0.0.21 can list
 * those errors first.
 */
const mainError = (
  texts: readonly string[],
  changed: ReadonlySet<string>,
): string | undefined => {
  const errors = texts.map((text) => ({ text, ...parseCompileError(text) }));
  const main =
    errors.find(({ code }) => code === 'syntax_error') ??
    errors.find(({ file }) => file !== undefined && changed.has(file));
  return main?.text ?? texts[0];
};

/** Reads the answer of `blood check --json` about a copy with changed files. */
export const parseCheck = (
  stdout: string,
  stderr: string,
  changed: ReadonlySet<string> = new Set(),
): Checked => {
  const { ok, diagnostics } = jsonOf(stdout);
  if (ok === true) return { _tag: 'Passed' };
  const texts = Array.isArray(diagnostics)
    ? diagnostics.filter((item) => typeof item === 'string')
    : [];
  const main = mainError(texts, changed);
  if (main === undefined) {
    return {
      _tag: 'Failed',
      message: firstLine(stderr) || 'Blood did not check the project.',
    };
  }
  return {
    _tag: 'Refused',
    message: firstLine(main)
      .replace(/^(?:\[\w+\] )?(?:(?:rejected|unsupported) )?/, '')
      .replace(/ \([^()]*\) at (.+?)(?: \(expr \d+\))?$/, ' at $1'),
    errors: texts.flatMap((text) => parseCompileError(text) ?? []),
  };
};

const isDefinition = (value: unknown): value is Definition => {
  if (typeof value !== 'object' || value === null) return false;
  const { name, file, hash } = value as Partial<Definition>;
  return [name, file, hash].every((part) => typeof part === 'string');
};

/** Reads `blood show --json`; undefined unless every hash is known. */
export const parseDefinitions = (stdout: string): Definition[] | undefined => {
  const { ok, items, count, missing } = jsonOf(stdout);
  // A namespace that only files outside the build have is `missing`.
  const isComplete = ok === true || Array.isArray(missing);
  if (!isComplete || !Array.isArray(items)) return undefined;
  const definitions = items.filter(isDefinition);
  return definitions.length === count ? definitions : undefined;
};

/** Reads `blood show --callers --json` for one symbol. */
export const parseUsers = (stdout: string): string[] | undefined => {
  const { callers, count } = jsonOf(stdout);
  if (!Array.isArray(callers) || callers.length !== count) return undefined;
  return callers
    .map(({ file, line }: { file?: unknown; line?: unknown }) =>
      // Edits never move a line, so this names the same definition later.
      [file, line].join(':'),
    )
    .toSorted();
};
