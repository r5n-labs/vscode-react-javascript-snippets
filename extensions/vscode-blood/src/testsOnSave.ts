import type { ProcessResult } from './process';

/** Saves that follow each other within this time make one run. */
const PAUSE_MS = 250;

/**
 * What decides the result of each test, by its name: its time limit, and what
 * blood calls the cone, a hash of the test and of everything that it reaches.
 * Undefined if blood does not know it, because the test does not compile.
 */
export type Cones = ReadonlyMap<string, string | undefined>;

export type TestsOnSaveParts = {
  /** Whether blood would run the text that the editor shows. */
  readonly isSaved: (root: string) => Promise<boolean>;
  /** The chosen tests of a project; undefined if there is none any more. */
  readonly look: (
    root: string,
    signal: AbortSignal,
  ) => Promise<Cones | undefined>;
  /** Tells whether the tests have run to the end. */
  readonly run: (
    root: string,
    names: readonly string[],
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly onError: (error: unknown) => void;
  readonly pauseMs?: number;
};

export type TestsOnSave = {
  readonly saved: (root: string) => void;
  readonly stop: () => void;
};

type Row = {
  readonly name?: unknown;
  readonly cone?: unknown;
  readonly limit_ms?: unknown;
  readonly why?: unknown;
};

const rowsOf = (value: unknown): readonly Row[] =>
  Array.isArray(value)
    ? value.filter((row) => typeof row === 'object' && row !== null)
    : [];

/** Reads `blood test --list --json`. */
export const readCones = (
  result: ProcessResult,
): ReadonlyMap<string, string> => {
  const cones = new Map<string, string>();
  if (result._tag !== 'Exited') return cones;
  let answer: { readonly choices?: unknown; readonly exclusions?: unknown };
  try {
    answer = JSON.parse(result.stdout) ?? {};
  } catch {
    return cones;
  }
  for (const { name, cone, limit_ms: limit } of rowsOf(answer.choices)) {
    if (typeof name !== 'string' || typeof cone !== 'string') continue;
    // The cone does not cover `@timeout`.
    if (cone !== '') cones.set(name, `${cone} ${String(limit)}`);
  }
  // A test with `@skip` has no cone, and its result is always the same.
  for (const { name, why } of rowsOf(answer.exclusions)) {
    if (typeof name === 'string') cones.set(name, `skipped: ${String(why)}`);
  }
  return cones;
};

/**
 * Decides after each save which tests run. Only one thing happens at a time,
 * and a new save takes the place of what still goes on for an older one.
 */
export const createTestsOnSave = (
  /** The projects whose tests are chosen now. */
  roots: Iterable<string>,
  { isSaved, look, run, onError, pauseMs = PAUSE_MS }: TestsOnSaveParts,
): TestsOnSave => {
  /** The cones of the tests whose result is still right. */
  const settled = new Map<string, Map<string, string>>();
  const unseen = new Set(roots);
  const waiting = new Set<string>();
  let current = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let turn = Promise.resolve();
  let isStopped = false;

  /** Without a first look, a save runs all of the chosen tests. */
  const remember = async (root: string, signal: AbortSignal): Promise<void> => {
    const cones = await look(root, signal);
    if (signal.aborted) return;
    unseen.delete(root);
    if (!cones) return;
    settled.set(
      root,
      new Map(
        [...cones].flatMap(([name, cone]) =>
          cone === undefined ? [] : [[name, cone] as const],
        ),
      ),
    );
  };

  const runAffected = async (
    root: string,
    signal: AbortSignal,
  ): Promise<void> => {
    unseen.delete(root);
    // The next save asks again, whichever file it is.
    if (!(await isSaved(root)) || signal.aborted) return;
    const cones = await look(root, signal);
    if (signal.aborted) return;
    if (!cones) {
      waiting.delete(root);
      return;
    }
    const known = settled.get(root) ?? new Map<string, string>();
    settled.set(root, known);
    const affected = [...cones].filter(
      ([name, cone]) => cone === undefined || known.get(name) !== cone,
    );
    // A run that is stopped leaves them open for the next save.
    for (const [name] of affected) known.delete(name);
    if (affected.length === 0) {
      waiting.delete(root);
      return;
    }
    if (!(await isSaved(root)) || signal.aborted) return;
    const names = affected.map(([name]) => name);
    const isDone = await run(root, names, signal);
    if (signal.aborted) return;
    waiting.delete(root);
    if (!isDone) return;
    for (const [name, cone] of affected) {
      if (cone !== undefined) known.set(name, cone);
    }
  };

  const start = (): void => {
    const { signal } = current;
    turn = turn
      .then(async () => {
        for (const root of waiting) {
          // oxlint-disable-next-line no-await-in-loop
          if (!signal.aborted) await runAffected(root, signal);
        }
        for (const root of unseen) {
          // oxlint-disable-next-line no-await-in-loop
          if (!signal.aborted) await remember(root, signal);
        }
      })
      .catch(onError);
  };

  start();
  return {
    saved: (root) => {
      if (isStopped) return;
      waiting.add(root);
      current.abort();
      clearTimeout(timer);
      timer = setTimeout(() => {
        current = new AbortController();
        start();
      }, pauseMs);
    },
    stop: () => {
      isStopped = true;
      clearTimeout(timer);
      current.abort();
    },
  };
};
