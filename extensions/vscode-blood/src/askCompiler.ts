/**
 * Puts one question to blood until there is an answer: when unfinished code
 * hides it, the question is repaired and asked again.
 */

import {
  hasAnswer,
  isAboutOnePlace,
  isProjectRead,
  offsetOf,
  readRefusals,
  repairFile,
  repairQuestion,
  swapPieces,
  TYPE_LIST,
  withoutUnknown,
  type Refusal,
  type Repair,
  type Swap,
} from './repairs';
import type { Question } from './typedHoles';

/** Answers that need more runs than this come too late. */
const MAX_RUNS = 8;
const MAX_EMPTIED = 40;

export type AskedFile = {
  /** Relative to the project root. */
  readonly path: string;
  readonly question: Question;
  /**
   * Names of types that the question can use, the best list first. blood
   * refuses a whole list for one name that the file cannot see.
   */
  readonly typeNames: readonly (readonly string[])[];
  /** Texts that replace those on the disk: this file and unsaved ones. */
  readonly openTexts: ReadonlyMap<string, string>;
  /** Texts of open files without changes, as the disk had them. */
  readonly savedTexts: ReadonlyMap<string, string>;
  /**
   * Checks a symbol or a file of the project with some texts replaced.
   * Resolves to undefined when it was cancelled.
   */
  readonly check: (
    texts: ReadonlyMap<string, string>,
    target: string,
  ) => Promise<string | undefined>;
};

export type CompilerQuestions = {
  /**
   * The report with the answer, or the last one without. `budget` counts the
   * runs of questions that belong together.
   */
  readonly ask: (
    file: AskedFile,
    budget: { runs: number },
  ) => Promise<string | undefined>;
  /** Forgets what was refused, after a change on disk. */
  readonly forget: () => void;
};

export const newBudget = (): { runs: number } => ({ runs: MAX_RUNS });

/** Whether blood refused one of the names in the list of types. */
const refusesTypeName = (text: string, refusals: readonly Refusal[]): boolean =>
  refusals.some((refusal) => {
    if (refusal.stage !== 'load') return false;
    const offset = offsetOf(text, refusal);
    const start = text.lastIndexOf(TYPE_LIST, offset);
    // At the start blood refuses the place of the hole, not a name.
    return start >= 0 && start < offset && offset < text.indexOf(';', start);
  });

/**
 * What to repair first. Below unreadable code blood knows no names, and then it
 * also refuses correct code that uses them.
 */
const firstOf = (refusals: readonly Refusal[]): readonly Refusal[] => {
  const unreadable = refusals.filter(({ code }) => code !== 'unbound_name');
  return unreadable.length > 0 ? unreadable : refusals;
};

const byFile = (
  refusals: readonly Refusal[],
): ReadonlyMap<string, readonly Refusal[]> =>
  Map.groupBy(refusals, ({ file }) => file);

type Closed = {
  /** The text of the whole file, without a question in it. */
  readonly live: string;
  readonly swaps: readonly Swap[];
};

/** `readSaved` reads a file of the project from the disk. */
export const createCompilerQuestions = (
  readSaved: (path: string) => Promise<string | undefined>,
): CompilerQuestions => {
  /** Functions that blood could not read, by file and text. */
  const emptied = new Map<string, Map<string, Swap>>();
  /** Repairs of open brackets and quotes, for one text of a file each. */
  const closed = new Map<string, Closed>();
  /** The last texts of open files that blood could read. */
  const readable = new Map<string, string>();
  /** How many lists of type names blood refused for a file. */
  const refusedLists = new Map<string, number>();

  const remember = (path: string, live: string, repair: Repair): void => {
    const known = emptied.get(path) ?? new Map<string, Swap>();
    if (known.size > MAX_EMPTIED) known.clear();
    for (const swap of repair.emptied) known.set(swap.piece, swap);
    emptied.set(path, known);
    if (repair.closed.length === 0) return;
    const last = closed.get(path);
    const swaps = last?.live === live ? last.swaps : [];
    closed.set(path, { live, swaps: [...swaps, ...repair.closed] });
  };
  /** `live` is the text of the file, `text` can have a question in it. */
  const withoutRefused = (path: string, text: string, live: string): string => {
    const guesses = closed.get(path);
    return swapPieces(text, [
      ...(guesses?.live === live ? guesses.swaps : []),
      ...(emptied.get(path)?.values() ?? []),
    ]);
  };

  const repairOther = async (
    path: string,
    text: string,
    live: string | undefined,
    refusals: readonly Refusal[],
  ): Promise<Repair | undefined> => {
    const saved = live === undefined ? undefined : await readSaved(path);
    const lastRead = readable.get(path) ?? saved;
    return repairFile(text, refusals, lastRead);
  };

  const ask: CompilerQuestions['ask'] = async (
    { path: asked, question, typeNames, openTexts, savedTexts, check },
    budget,
  ) => {
    const texts = new Map(openTexts);
    /** The files without repairs, all as they were for this question. */
    const lives = new Map(openTexts);
    const liveText = async (path: string): Promise<string | undefined> => {
      const text = lives.get(path) ?? (await readSaved(path));
      if (text !== undefined) lives.set(path, text);
      return text;
    };
    for (const path of emptied.keys()) {
      if (path === asked) continue;
      const text = await liveText(path);
      if (text !== undefined) texts.set(path, withoutRefused(path, text, text));
    }
    const textWithNames = (): string =>
      withoutRefused(
        asked,
        question.textWith(typeNames[refusedLists.get(asked) ?? 0] ?? []),
        openTexts.get(asked) ?? '',
      );
    texts.set(asked, textWithNames());
    let hasUnknown = false;
    const shown = (report: string): string =>
      hasUnknown ? withoutUnknown(report) : report;

    for (;;) {
      budget.runs -= 1;
      const report = await check(texts, question.symbol ?? asked);
      if (report === undefined) return undefined;
      const text = texts.get(asked) ?? '';
      const refusals = readRefusals(report);
      const isRead = isProjectRead(report);
      if (isRead) {
        for (const [path, open] of openTexts) {
          if (texts.get(path) === open) readable.set(path, open);
        }
        for (const [path, saved] of savedTexts) {
          if (!texts.has(path)) readable.set(path, saved);
        }
      }
      const isOver = isRead && (hasAnswer(report) || !isAboutOnePlace(text));
      if (isOver || budget.runs <= 0) return shown(report);

      const files = byFile(firstOf(refusals));
      const own = refusals.filter(({ file }) => file === asked);
      if (refusesTypeName(text, own)) {
        const refused = (refusedLists.get(asked) ?? 0) + 1;
        if (refused >= typeNames.length) return report;
        refusedLists.set(asked, refused);
        texts.set(asked, textWithNames());
        hasUnknown = false;
        continue;
      }
      const repairs = await Promise.all(
        [...files].map(async ([path, found]) => {
          if (path === asked) {
            return [path, repairQuestion(text, found)] as const;
          }
          const other = texts.get(path) ?? (await liveText(path));
          return [
            path,
            isRead || other === undefined
              ? undefined
              : await repairOther(path, other, openTexts.get(path), found),
          ] as const;
        }),
      );
      const useful = repairs.flatMap(([path, repair]) =>
        repair && repair.text !== texts.get(path) ? [{ path, repair }] : [],
      );
      if (useful.length === 0) return shown(report);
      for (const { path, repair } of useful) {
        texts.set(path, repair.text);
        hasUnknown ||= repair.hasUnknown;
        remember(path, lives.get(path) ?? '', repair);
      }
    }
  };

  return {
    ask,
    forget: () => {
      emptied.clear();
      closed.clear();
      refusedLists.clear();
    },
  };
};
