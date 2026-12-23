import { expect, test } from 'bun:test';

import { createChangeQueue } from '../src/changeQueue';

const PAUSE_MS = 5;

/** A server that works on what it gets until a test says that it is done. */
const startServer = () => {
  const received: string[] = [];
  const checks: PromiseWithResolvers<void>[] = [];
  const queue = createChangeQueue<string>({
    delayMs: PAUSE_MS,
    send: async (texts) => {
      await Bun.sleep(1);
      received.push(texts.length === 0 ? 'refresh' : texts.join(' + '));
    },
    caughtUp: () => {
      const check = Promise.withResolvers<void>();
      checks.push(check);
      return check.promise;
    },
  });
  /** Waits until the server has started this many checks. */
  const checking = async (count: number): Promise<void> => {
    while (checks.length < count) await Bun.sleep(1);
  };
  return {
    queue,
    received,
    checking,
    ask: async (question: string): Promise<void> => {
      await queue.sent();
      received.push(question);
    },
    /** Ends the present check. */
    finish: (): void => checks.at(-1)?.resolve(),
    die: (): void => checks.at(-1)?.reject(new Error('connection closed')),
  };
};

/** Long enough for a text that is sent too early to arrive. */
const pause = (): Promise<void> => Bun.sleep(PAUSE_MS * 6);

test('one text is on its way at a time, and the last one is never lost', async () => {
  const { queue, received, checking, finish } = startServer();
  queue.add('a', 'a1');
  queue.add('a', 'a2');
  await checking(1);
  queue.add('a', 'a3');
  await pause();
  queue.add('a', 'a4');
  queue.add('b', 'b1');
  await pause();
  expect(received).toEqual(['a2']);

  finish();
  await checking(2);
  finish();
  await pause();
  expect(received).toEqual(['a2', 'a4 + b1']);
});

test('a question follows the text that was there before it', async () => {
  const { queue, received, checking, ask, finish } = startServer();
  await ask('q0');
  queue.add('a', 'a1');
  // It does not wait for the pause in typing.
  await ask('q1');
  expect(received).toEqual(['q0', 'a1', 'q1']);

  await checking(1);
  queue.add('a', 'a2');
  const asked = ask('q2');
  await pause();
  expect(received).toHaveLength(3);
  queue.add('a', 'a3');
  finish();
  await asked;
  expect(received.slice(3)).toEqual(['a3', 'q2']);
});

test('a question that comes during the sending waits for its end', async () => {
  const { queue, received, ask } = startServer();
  queue.add('a', 'a1');
  void queue.sent();
  await ask('q');
  expect(received).toEqual(['a1', 'q']);
});

test('refreshes become one, and a text that waits replaces them', async () => {
  const { queue, received, checking, finish } = startServer();
  queue.refresh();
  await checking(1);
  queue.refresh();
  queue.refresh();
  finish();
  await checking(2);
  expect(received).toEqual(['refresh', 'refresh']);

  queue.refresh();
  queue.add('a', 'a1');
  finish();
  await checking(3);
  finish();
  await pause();
  expect(received).toEqual(['refresh', 'refresh', 'a1']);
});

test('a closed document sends nothing more', async () => {
  const { queue, received, ask } = startServer();
  queue.add('a', 'a1');
  queue.drop('a');
  await ask('q');
  await pause();
  expect(received).toEqual(['q']);
});

test('nobody waits for a server that has ended', async () => {
  const { queue, received, checking, ask, die } = startServer();
  queue.add('a', 'a1');
  await ask('q1');
  await checking(1);
  queue.add('a', 'a2');
  const asked = ask('q2');
  die();
  queue.dispose();
  await asked;
  queue.add('a', 'a3');
  await pause();
  expect(received).toEqual(['a1', 'q1', 'q2']);
});
