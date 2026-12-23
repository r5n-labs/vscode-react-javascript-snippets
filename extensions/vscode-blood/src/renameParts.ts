/** What the rename of a declaration and that of a variable share. */

import type { Source } from './typedHoles';

/** A word in a file, as an offset in its text. */
export type Place = { readonly file: string; readonly start: number };

/** The sources of a project, by their path from its root. */
export type Sources = ReadonlyMap<string, Source>;

export type CompileError = {
  readonly code: string;
  readonly message: string;
  readonly file: string;
  /** Zero-based; the column counts Unicode scalars. */
  readonly line: number;
  readonly column: number;
};

/** A definition as `blood show --json` lists it. */
export type Definition = {
  readonly name: string;
  readonly file: string;
  /**
   * The compiler's hash of what the definition does. Names of other
   * definitions and of local variables are not part of it, names of members
   * are.
   */
  readonly hash: string;
};

export type Meaning = {
  readonly definitions: readonly Definition[];
  /** Where the definitions start that use the symbol, as `file:line`. */
  readonly users: readonly string[];
};

export type Stopped =
  | { readonly _tag: 'Cancelled' }
  | { readonly _tag: 'Failed'; readonly message: string };

export type Checked =
  | { readonly _tag: 'Passed' }
  | {
      readonly _tag: 'Refused';
      readonly message: string;
      readonly errors: readonly CompileError[];
    }
  | Stopped;

export type TextEdit = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

export type RenameResult =
  | {
      readonly _tag: 'Renamed';
      readonly edits: ReadonlyMap<string, readonly TextEdit[]>;
      /** Derived traits whose output can contain the name. */
      readonly changedOutput: readonly string[];
      /** Files with the old name that Blood does not load. */
      readonly notLoaded: readonly string[];
    }
  | { readonly _tag: 'Refused'; readonly reason: string }
  | { readonly _tag: 'Cancelled' };

/** A name that nothing in the project can have a meaning for. */
export const freshName = (name: string, sources: Sources): string => {
  const start = /^[A-Z]/.test(name) ? 'Zq' : 'zq';
  for (let count = 1; ; count += 1) {
    const fresh = `${start}${count}renamed`;
    const isUsed = [...sources.values()].some(({ text }) =>
      text.includes(fresh),
    );
    if (!isUsed) return fresh;
  }
};

export const applyEdits = (
  text: string,
  edits: readonly TextEdit[],
): string => {
  let offset = 0;
  const parts = edits.map(({ start, end, text: added }) => {
    const part = text.slice(offset, start) + added;
    offset = end;
    return part;
  });
  return parts.join('') + text.slice(offset);
};

/** Where an offset in the changed text was before the edits. */
export const originalOffset = (
  offset: number,
  edits: readonly TextEdit[],
): number => {
  let shift = 0;
  for (const { start, end, text } of edits) {
    if (offset < start + shift) break;
    if (offset < start + shift + text.length) return start;
    shift += text.length - (end - start);
  }
  return offset - shift;
};

export const offsetAt = (
  text: string,
  { line, column }: Pick<CompileError, 'line' | 'column'>,
): number => {
  const lines = text.split('\n');
  const before = lines.slice(0, line).join('\n').length + (line > 0 ? 1 : 0);
  return before + [...(lines[line] ?? '')].slice(0, column).join('').length;
};

export const textsWith = (
  sources: Sources,
  edits: ReadonlyMap<string, readonly TextEdit[]>,
): Map<string, string> =>
  new Map(
    [...sources].map(([file, { text }]) => [
      file,
      applyEdits(text, edits.get(file) ?? []),
    ]),
  );

/** Definitions whose hash the file no longer has. */
export const changedDefinitions = (
  before: readonly Definition[],
  after: readonly Definition[],
): Definition[] => {
  const left = new Map<string, number>();
  const keyOf = ({ file, hash }: Definition): string => `${file} ${hash}`;
  for (const definition of after) {
    const key = keyOf(definition);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return before.filter((definition) => {
    const key = keyOf(definition);
    const count = left.get(key) ?? 0;
    left.set(key, count - 1);
    return count <= 0;
  });
};
