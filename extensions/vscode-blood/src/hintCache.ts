import type { UnitTypes } from './holeCopies';
import { findItems } from './repairs';
import type { CodeUnit } from './statements';
import { findBinders, type Binder, type Source } from './typedHoles';

/** A variable of a function. Its type is missing while nobody knows it. */
export type TypedBinder = Binder & { readonly type?: string };

type Types = readonly { readonly name: string; readonly type?: string }[];

type FileTypes = {
  /** Types by the text of a function, so that other edits keep them. */
  readonly known: Map<string, Types>;
  /** The last types of a function, for while its text changes. */
  readonly previous: Map<string, Types>;
  /** Functions about which blood said nothing, or not all. */
  readonly refused: Set<string>;
};

export type HintCache = {
  /** The variables of a function with the types that are known now. */
  readonly typesOf: (
    file: string,
    source: Source,
    unit: CodeUnit,
  ) => readonly TypedBinder[];
  /** The functions that blood has to be asked about. */
  readonly missing: (
    file: string,
    source: Source,
    units: readonly CodeUnit[],
  ) => readonly CodeUnit[];
  readonly store: (
    file: string,
    source: Source,
    answers: ReadonlyMap<CodeUnit, UnitTypes>,
  ) => void;
  /**
   * A text changed, so blood may now answer what it refused before. Returns
   * whether there is something to ask again.
   */
  readonly retryRefused: () => boolean;
  /** Types can be others now, but the old ones stay until blood answers. */
  readonly forget: () => void;
  readonly close: (file: string) => void;
};

const bindersOf = (code: string, unit: CodeUnit): Binder[] =>
  findBinders(code, unit)
    .flatMap(({ binders }) => binders)
    .toSorted((a, b) => a.offset - b.offset);

/**
 * Names for the functions of a file that survive an edit inside them. Tests and
 * members of an `impl` have no symbol, so their heading and what stands around
 * them has to do. A name that fits two functions is no name.
 */
export const nameUnits = (source: Source): ReadonlyMap<CodeUnit, string> => {
  const items = findItems(source);
  const names = source.units.map((unit) => {
    const heading = source.text.slice(unit.start, unit.body.start);
    const around = items.findLast(({ head }) => head <= unit.start);
    const namespace = items.findLast(
      ({ head, keyword }) => keyword === 'namespace' && head <= unit.start,
    );
    const parts = [namespace, around].map((item) =>
      item && item.head < unit.start
        ? source.text.slice(item.head, item.end).split(/[{\n]/, 1)[0]
        : '',
    );
    return unit.symbol ?? [...parts, heading].join('\n');
  });
  return new Map(
    source.units.flatMap((unit, index) => {
      const name = names[index] ?? '';
      const isUnique = names.indexOf(name) === names.lastIndexOf(name);
      return isUnique ? [[unit, name] as const] : [];
    }),
  );
};

/** Remembers the types of variables while the code around them changes. */
export const createHintCache = (): HintCache => {
  const files = new Map<string, FileTypes>();
  const names = new WeakMap<Source, ReadonlyMap<CodeUnit, string>>();

  const typesIn = (file: string): FileTypes => {
    const found = files.get(file) ?? {
      known: new Map(),
      previous: new Map(),
      refused: new Set(),
    };
    files.set(file, found);
    return found;
  };
  const nameOf = (source: Source, unit: CodeUnit): string | undefined => {
    const found = names.get(source) ?? nameUnits(source);
    names.set(source, found);
    return found.get(unit);
  };
  /** The same text in two places can have other types. */
  const keyOf = (source: Source, unit: CodeUnit): string =>
    `${nameOf(source, unit) ?? ''}\n${source.text.slice(unit.start, unit.end)}`;

  const typesOf: HintCache['typesOf'] = (file, source, unit) => {
    const { known, previous } = typesIn(file);
    const types =
      known.get(keyOf(source, unit)) ??
      previous.get(nameOf(source, unit) ?? '') ??
      [];
    return bindersOf(source.code, unit).map((binder, index) => {
      const entry = types[index];
      return entry?.type === undefined || entry.name !== binder.name
        ? binder
        : { ...binder, type: entry.type };
    });
  };

  return {
    typesOf,
    missing: (file, source, units) => {
      const { known, refused } = typesIn(file);
      return units.filter((unit) => {
        const key = keyOf(source, unit);
        return !known.has(key) && !refused.has(key);
      });
    },
    store: (file, source, answers) => {
      const { known, previous, refused } = typesIn(file);
      for (const [unit, { types, isComplete }] of answers) {
        const key = keyOf(source, unit);
        // An error in a function hides the types below it for the moment.
        const found = typesOf(file, source, unit).map(
          ({ name, offset, type }) => {
            const last = types.get(offset) ?? (isComplete ? undefined : type);
            return last === undefined ? { name } : { name, type: last };
          },
        );
        const name = nameOf(source, unit);
        if (name !== undefined) previous.set(name, found);
        if (isComplete) known.set(key, found);
        else refused.add(key);
      }
      const present = new Set(source.units.map((unit) => keyOf(source, unit)));
      for (const keys of [known, refused]) {
        for (const key of keys.keys()) if (!present.has(key)) keys.delete(key);
      }
    },
    retryRefused: () => {
      const waiting = [...files.values()].filter(({ refused }) => refused.size);
      for (const { refused } of waiting) refused.clear();
      return waiting.length > 0;
    },
    forget: () => {
      for (const { known, refused } of files.values()) {
        known.clear();
        refused.clear();
      }
    },
    close: (file) => files.delete(file),
  };
};
