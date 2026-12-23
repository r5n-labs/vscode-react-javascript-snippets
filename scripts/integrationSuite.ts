import { deepStrictEqual } from 'node:assert/strict';

/**
 * A minimal runner for suites that run inside VS Code. The editor calls the
 * exported `run` function and treats a rejection as a failed run.
 */
export type IntegrationTest = {
  readonly name: string;
  readonly run: () => Promise<void>;
};

const POLL_INTERVAL_MS = 100;
const TEST_TIMEOUT_MS = 90_000;

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

/** Polls until `read` returns a value, because editor state changes later. */
export const eventually = async <Value>(
  what: string,
  read: () => Value | undefined | Promise<Value | undefined>,
  timeoutMs = 45_000,
): Promise<Value> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    }
    await delay(POLL_INTERVAL_MS);
  }
};

export const assertEqual = (actual: unknown, expected: unknown): void =>
  deepStrictEqual(actual, expected);

/** Some editor events never arrive, and the suite would then wait forever. */
const withTimeout = async (run: () => Promise<void>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`No result after ${TEST_TIMEOUT_MS} ms`)),
      TEST_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

export const runSuite = async (
  tests: readonly IntegrationTest[],
): Promise<void> => {
  const failures: string[] = [];
  for (const { name, run } of tests) {
    const startedAt = Date.now();
    try {
      await withTimeout(run);
      console.log(`  pass  ${name} (${Date.now() - startedAt} ms)`);
    } catch (error) {
      const detail =
        error instanceof Error ? (error.stack ?? error.message) : String(error);
      failures.push(name);
      console.error(`  FAIL  ${name}\n${detail}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} of ${tests.length} tests failed`);
  }
  console.log(`${tests.length} tests passed`);
};
