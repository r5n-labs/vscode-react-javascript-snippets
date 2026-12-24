import { afterEach, expect, test } from 'bun:test';

import {
  createTestsOnSave,
  readCones,
  type TestsOnSave,
  type TestsOnSaveParts,
} from '../src/testsOnSave';

const ROOT = '/p';
let onSave: TestsOnSave | undefined;

/** A project whose tests and their cones a test can change. */
const start = (parts: Partial<TestsOnSaveParts> = {}) => {
  const state = {
    cones: new Map<string, string | undefined>([
      ['one', 'a'],
      ['two', 'b'],
    ]),
    isSaved: true,
    looks: 0,
    runs: [] as (readonly string[])[],
    errors: [] as unknown[],
  };
  onSave = createTestsOnSave([ROOT], {
    isSaved: () => Promise.resolve(state.isSaved),
    look: () => {
      state.looks += 1;
      return Promise.resolve(new Map(state.cones));
    },
    run: (_, names) => {
      state.runs.push(names);
      return Promise.resolve(true);
    },
    onError: (error) => state.errors.push(error),
    pauseMs: 10,
    ...parts,
  });
  return { state, saved: onSave.saved, stop: onSave.stop };
};

const settle = (): Promise<void> => Bun.sleep(40);

afterEach(() => onSave?.stop());

test('runs only the tests whose cone the save has changed', async () => {
  const { state, saved } = start();
  await settle();
  expect(state.runs).toEqual([]);

  state.cones.set('two', 'c').set('three', 'd');
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([['two', 'three']]);

  // Such as a changed comment.
  saved(ROOT);
  await settle();
  expect(state.runs).toHaveLength(1);
});

test('runs all chosen tests when blood cannot tell', async () => {
  const { state, saved } = start();
  await settle();
  state.cones.set('one', undefined).set('two', undefined);
  saved(ROOT);
  await settle();
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([
    ['one', 'two'],
    ['one', 'two'],
  ]);
});

test('a save before the first look has ended runs all chosen tests', async () => {
  const first = Promise.withResolvers<ReadonlyMap<string, string>>();
  const cones = new Map([['one', 'a']]);
  const answers = [first.promise, Promise.resolve(cones)];
  const { state, saved } = start({
    look: () => answers.shift() ?? Promise.resolve(cones),
  });
  await settle();
  saved(ROOT);
  first.resolve(cones);
  await settle();
  expect(state.runs).toEqual([['one']]);
});

test('saves in quick succession make one run', async () => {
  const { state, saved } = start();
  await settle();
  state.cones.set('one', 'z');
  saved(ROOT);
  saved(ROOT);
  await Bun.sleep(2);
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([['one']]);
  expect(state.looks).toBe(2);
});

test('a new save replaces the run, whose tests stay open', async () => {
  const runs: (readonly string[])[] = [];
  let running = 0;
  const { state, saved } = start({
    run: async (_, names, signal) => {
      expect(running).toBe(0);
      running += 1;
      runs.push(names);
      if (runs.length === 1) {
        await new Promise((stopped) =>
          signal.addEventListener('abort', stopped),
        );
        // The program needs a moment to end.
        await Bun.sleep(20);
      }
      running -= 1;
      return !signal.aborted;
    },
  });
  await settle();
  state.cones.set('one', 'y');
  saved(ROOT);
  await settle();
  state.cones.set('two', 'z');
  saved(ROOT);
  await Bun.sleep(80);
  expect(runs).toEqual([['one'], ['one', 'two']]);
});

test('a save elsewhere does not lose the tests of a stopped run', async () => {
  const runs: string[] = [];
  const { state, saved } = start({
    run: async (root, _, signal) => {
      runs.push(root);
      if (runs.length > 1) return true;
      await new Promise((stopped) => signal.addEventListener('abort', stopped));
      return false;
    },
  });
  await settle();
  state.cones.set('one', 'y');
  saved(ROOT);
  await settle();
  saved('/other');
  await settle();
  expect(runs).toEqual([ROOT, ROOT, '/other']);
});

test('nothing runs with unsaved text, and the next save makes up for it', async () => {
  const { state, saved } = start();
  await settle();
  state.cones.set('one', 'y');
  state.isSaved = false;
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([]);
  expect(state.looks).toBe(1);

  state.isSaved = true;
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([['one']]);
});

test('text that is typed while blood looks stops the run too', async () => {
  const answers = [true, false];
  const { state, saved } = start({
    isSaved: () => Promise.resolve(answers.shift() ?? true),
  });
  await settle();
  state.cones.set('one', 'y');
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([]);
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([['one']]);
});

test('stopping ends the run and starts nothing more', async () => {
  let isEnded = false;
  const { state, saved, stop } = start({
    run: async (_, names, signal) => {
      state.runs.push(names);
      await new Promise((stopped) => signal.addEventListener('abort', stopped));
      isEnded = true;
      return false;
    },
  });
  await settle();
  state.cones.set('one', 'y');
  saved(ROOT);
  await settle();
  saved(ROOT);
  stop();
  saved(ROOT);
  await settle();
  expect(isEnded).toBe(true);
  expect(state.runs).toHaveLength(1);
});

test('an error is reported and does not end the watch', async () => {
  const answers = [Promise.reject(new Error('gone'))];
  const { state, saved } = start({
    look: () => answers.shift() ?? Promise.resolve(new Map([['one', 'a']])),
  });
  await settle();
  expect(state.errors).toHaveLength(1);
  saved(ROOT);
  await settle();
  expect(state.runs).toEqual([['one']]);
});

const exited = (stdout: string) =>
  readCones({ _tag: 'Exited', code: 2, stdout, stderr: '' });

test('reads the cones of a listing', () => {
  const answer = {
    // Shortened from `blood test --list --json` of 0.0.20.
    choices: [
      { name: 'tt.checks.lone', cone: 'b307', limit_ms: 30_000 },
      { name: 'tt.checks.odd', cone: '' },
    ],
    exclusions: [{ name: 'tt.checks.skipped', why: 'x' }],
    refusals: [{ name: 'tt.checks.wrong', why: '[check] rejected …' }],
    ok: false,
  };
  expect([...exited(JSON.stringify(answer))]).toEqual([
    ['tt.checks.lone', 'b307 30000'],
    ['tt.checks.skipped', 'skipped: x'],
  ]);
  // The result can change with `@timeout`, but the cone does not.
  const patient = JSON.stringify(answer).replace('30000', '50000');
  expect(exited(patient).get('tt.checks.lone')).toBe('b307 50000');
  expect(exited('no JSON').size).toBe(0);
  expect(exited('null').size).toBe(0);
  expect(readCones({ _tag: 'Cancelled' }).size).toBe(0);
});
