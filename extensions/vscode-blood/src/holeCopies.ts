/**
 * blood answers only the first hole of a function. To ask about all variables
 * in one run, each further hole goes into a copy of the function.
 */

import { COPY_NAME, isProjectRead, readDiagnostics } from './repairs';
import type { CodeUnit } from './statements';
import {
  applyEdits,
  askAboutBinders,
  findBinders,
  matchBinders,
  readHole,
  type BinderGroup,
  type Question,
  type Source,
} from './typedHoles';

type Asked = {
  readonly unit: CodeUnit;
  readonly group: BinderGroup;
  readonly hole: string;
};

export type UnitTypes = {
  /** Types by the offset of the variable. */
  readonly types: ReadonlyMap<number, string>;
  /** Whether blood answered every question about the function. */
  readonly isComplete: boolean;
};

const HEADING =
  /^(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*((?:(?:pub|priv|suspend)[ \t]+)*)(?:(fn[ \t]+(?:r#)?[A-Za-z_][\w.]*)|((?:test|prop)[ \t]+"))/;

/** The function under another name, or undefined where it cannot stand twice. */
const copyOf = (
  { text }: Source,
  { start, end }: CodeUnit,
  { edits }: BinderGroup,
  hole: string,
  number: number,
): string | undefined => {
  // Members of an `impl` or a `layer` are indented; a second one is an error.
  if (start > 0 && text[start - 1] !== '\n') return undefined;
  const code = applyEdits(
    text.slice(start, end),
    edits(hole).map((edit) => ({
      ...edit,
      start: edit.start - start,
      end: edit.end - start,
    })),
  );
  const heading = HEADING.exec(code);
  if (!heading) return undefined;
  const [whole, modifiers = '', name, test] = heading;
  const renamed =
    name === undefined
      ? `${test}${COPY_NAME}${number} `
      : `${name}_${COPY_NAME}${number}`;
  // Without its attributes: two functions cannot have one `@export` name.
  return `${modifiers}${renamed}${code.slice(whole.length)}`;
};

/** One run of the compiler: a question and the holes in it. */
type Round = { readonly question: Question; readonly asked: readonly Asked[] };

const buildRound = (source: Source, wanted: readonly Asked[]): Round => {
  const asked: Asked[] = [];
  const inPlace = new Set<CodeUnit>();
  const edits = wanted.flatMap((item, index) => {
    const { unit, group, hole } = item;
    if (!inPlace.has(unit)) {
      inPlace.add(unit);
      asked.push(item);
      return group.edits(hole);
    }
    const copy = copyOf(source, unit, group, hole, index);
    if (copy === undefined) return [];
    asked.push(item);
    return [{ start: unit.end, end: unit.end, text: `\n\n${copy}` }];
  });
  return { question: askAboutBinders(source, edits), asked };
};

const HOLE_IN_ANSWER = /^\[check\] rejected typed_hole: \$(\w+) : /;

/** Reads a report once: it can have some hundred answers. */
const answersIn = (report: string): ReadonlyMap<string, string> =>
  new Map(
    readDiagnostics(report).flatMap((diagnostic) => {
      const hole = HOLE_IN_ANSWER.exec(diagnostic)?.[1];
      return hole === undefined
        ? []
        : [[hole, JSON.stringify({ diagnostics: [diagnostic] })] as const];
    }),
  );

/**
 * Asks for the types of all variables without an annotation in some functions.
 * `ask` resolves to undefined when it was interrupted; the functions that are
 * done by then keep their types. At most `maxRounds` runs of the compiler.
 */
export const askInCopies = async (
  source: Source,
  units: readonly CodeUnit[],
  maxRounds: number,
  ask: (question: Question) => Promise<string | undefined>,
): Promise<ReadonlyMap<CodeUnit, UnitTypes>> => {
  const types = new Map(units.map((unit) => [unit, new Map<number, string>()]));
  const unanswered = new Set<CodeUnit>();
  let left = units
    .flatMap((unit) =>
      findBinders(source.code, unit).map((group) => ({ unit, group })),
    )
    .map((item, index) => ({ ...item, hole: `blood_tools_${index}` }));

  let isInterrupted = false;
  for (let round = 0; left.length > 0 && round < maxRounds; round += 1) {
    const { question, asked } = buildRound(source, left);
    const report = await ask(question);
    if (report === undefined) {
      isInterrupted = true;
      break;
    }
    const answers = answersIn(report);
    for (const { unit, group, hole } of asked) {
      const locals = readHole(answers.get(hole) ?? '', hole);
      if (!locals) unanswered.add(unit);
      const found = locals ? matchBinders(group.binders, locals) : [];
      for (const [index, type] of found.entries()) {
        const offset = group.binders[index]?.offset;
        if (offset === undefined || !type || type.includes('?')) continue;
        types.get(unit)?.set(offset, type);
      }
    }
    const done = new Set(asked);
    left = left.filter((item) => !done.has(item));
    // The next question would meet the same error.
    if (!isProjectRead(report)) break;
  }

  if (!isInterrupted) for (const { unit } of left) unanswered.add(unit);
  const open = new Set(isInterrupted ? left.map(({ unit }) => unit) : []);
  return new Map(
    [...types]
      .filter(([unit]) => !open.has(unit))
      .map(([unit, found]) => [
        unit,
        { types: found, isComplete: !unanswered.has(unit) },
      ]),
  );
};
