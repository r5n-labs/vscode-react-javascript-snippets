/**
 * Renames a variable or a parameter. The places come from the text, and the
 * compiler proves them: the hash of a function does not contain the names of
 * its variables, so it stays the same if and only if every place still means
 * the same variable.
 */

import { nameStart } from './nameText';
import { isShortField, type LocalVariable } from './localVariables';
import {
  applyEdits,
  changedDefinitions,
  freshName,
  offsetAt,
  originalOffset,
  textsWith,
  type Checked,
  type Definition,
  type RenameResult,
  type Sources,
  type Stopped,
  type TextEdit,
} from './renameParts';
import type { SymbolTable } from './symbols';
import { findWords } from './uses';

/** Each check reports one forgotten place of a function. */
const MAX_CHECKS = 10;

export type VariableCompiler = {
  /** Checks the project with these texts in place of its files. */
  readonly check: (texts: ReadonlyMap<string, string>) => Promise<Checked>;
  /** What the last checked copy declares. */
  readonly definitions: () => Promise<
    | { readonly _tag: 'Known'; readonly definitions: readonly Definition[] }
    | Stopped
  >;
};

type Attempt =
  | { readonly _tag: 'Same' }
  /** It compiles, but a name there now means something else. */
  | { readonly _tag: 'Different' }
  | Extract<Checked, { readonly _tag: 'Refused' }>
  | Stopped;

const refuse = (reason: string): RenameResult => ({ _tag: 'Refused', reason });

/** Why the new name cannot work, as far as the name alone tells. */
export const whyNotVariable = (
  name: string,
  newName: string,
): string | undefined => {
  if (!/^[A-Za-z_]\w*$/.test(newName) || newName === '_') {
    return `\`${newName}\` is not a name in Blood.`;
  }
  if (/^[A-Z]/.test(newName)) {
    return `\`${newName}\` starts with a capital, so Blood can take it for a variant. Start the name of a variable with a small letter.`;
  }
  return newName === name ? 'This is already the name.' : undefined;
};

export const renameVariable = async (
  { name, declared, places: proposed }: LocalVariable,
  newName: string,
  {
    file,
    selected,
    sources,
    table,
    compiler,
    changedOutput,
  }: {
    readonly file: string;
    /** The word that the user wants to rename, by its offset. */
    readonly selected: number;
    readonly sources: Sources;
    readonly table: SymbolTable;
    readonly compiler: VariableCompiler;
    /** Derived traits whose output can contain the name. */
    readonly changedOutput: readonly string[];
  },
): Promise<RenameResult> => {
  const reason = whyNotVariable(name, newName);
  if (reason !== undefined) return refuse(reason);
  const source = sources.get(file);
  if (!source) return refuse('This file does not belong to the project.');
  const { code, text } = source;

  const original = await compiler.check(textsWith(sources, new Map()));
  if (original._tag === 'Cancelled') return original;
  if (original._tag !== 'Passed') {
    return refuse(
      `Blood can only check a new name in a project without errors. ${original.message}`,
    );
  }
  const before = await compiler.definitions();
  if (before._tag === 'Cancelled') return before;
  if (before._tag === 'Failed') return refuse(before.message);
  if (!before.definitions.some((definition) => definition.file === file)) {
    return refuse(
      `Blood does not load ${file}, so it cannot check a new name there.`,
    );
  }

  const editsFor = (places: readonly number[], to: string): TextEdit[] =>
    places
      .toSorted((a, b) => a - b)
      .map((place) => {
        const start = nameStart(code, place);
        const end = place + name.length;
        const label = isShortField(source, place, table)
          ? `${text.slice(start, end)}: `
          : '';
        return { start, end, text: `${label}${to}` };
      });

  const attempt = async (edits: readonly TextEdit[]): Promise<Attempt> => {
    const checked = await compiler.check(
      textsWith(sources, new Map([[file, edits]])),
    );
    if (checked._tag !== 'Passed') return checked;
    const after = await compiler.definitions();
    if (after._tag !== 'Known') return after;
    const isSame =
      after.definitions.length === before.definitions.length &&
      changedDefinitions(before.definitions, after.definitions).length === 0;
    return { _tag: isSame ? 'Same' : 'Different' };
  };

  /** Corrects the places by the names that Blood does not find. */
  const correct = (
    places: readonly number[],
    { errors }: Extract<Attempt, { readonly _tag: 'Refused' }>,
    edits: readonly TextEdit[],
    fresh: string,
  ): readonly number[] => {
    const changed = applyEdits(text, edits);
    return errors.reduce<readonly number[]>((current, error) => {
      const missing = /\bunbound_name: ([A-Za-z_]\w*)/.exec(error.message)?.[1];
      if (error.file !== file) return current;
      const offset = originalOffset(offsetAt(changed, error), edits);
      if (missing === name) {
        const next = findWords(code, name).find(
          (start) => start >= offset && !current.includes(start),
        );
        return next === undefined ? current : [...current, next];
      }
      if (missing !== fresh) return current;
      const wrong = current
        .toSorted((a, b) => a - b)
        .find((start) => start >= offset && !declared.includes(start));
      return current.filter((start) => start !== wrong);
    }, places);
  };

  const settle = (places: readonly number[], to: string): RenameResult =>
    places.includes(selected)
      ? {
          _tag: 'Renamed',
          edits: new Map([[file, editsFor(places, to)]]),
          changedOutput,
          notLoaded: [],
        }
      : refuse(`The selected word is not the variable \`${name}\`.`);

  const direct = await attempt(editsFor(proposed, newName));
  if (direct._tag === 'Same') return settle(proposed, newName);
  if (direct._tag === 'Cancelled') return direct;
  if (direct._tag === 'Failed') return refuse(direct.message);

  // Either the places or the new name are wrong. A name that exists nowhere
  // else tells which.
  const fresh = freshName(name, sources);
  let places: readonly number[] = proposed;
  let answer = '';
  for (let count = 0; count < MAX_CHECKS; count += 1) {
    const edits = editsFor(places, fresh);
    // oxlint-disable-next-line no-await-in-loop
    const result = await attempt(edits);
    if (result._tag === 'Cancelled') return result;
    if (result._tag === 'Failed') return refuse(result.message);
    if (result._tag === 'Same') {
      if (places === proposed) {
        return refuse(
          direct._tag === 'Refused'
            ? `\`${newName}\` does not work here. ${direct.message}`
            : `\`${newName}\` has another meaning in this function, so the code would do something else.`,
        );
      }
      // oxlint-disable-next-line no-await-in-loop
      const last = await attempt(editsFor(places, newName));
      if (last._tag === 'Same') return settle(places, newName);
      if (last._tag === 'Cancelled') return last;
      return refuse(
        last._tag === 'Different'
          ? `\`${newName}\` has another meaning in this function, so the code would do something else.`
          : `\`${newName}\` does not work here. ${last.message}`,
      );
    }
    if (result._tag === 'Different') {
      answer = `the code would do something else.`;
      break;
    }
    answer = result.message.replaceAll(fresh, name);
    const next = correct(places, result, edits, fresh);
    if (next === places) break;
    places = next;
  }
  return refuse(
    `Blood does not confirm which places mean this \`${name}\`, so it keeps its name. It says: ${answer}`,
  );
};
