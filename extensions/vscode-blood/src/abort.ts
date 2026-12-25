/** Resolves early, with undefined, when the signal aborts. */
export const untilAborted = <T>(
  signal: AbortSignal,
  task: Promise<T>,
): Promise<T | undefined> =>
  new Promise((settle, fail) => {
    const stop = (): void => settle(undefined);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    task
      .then(settle, fail)
      .finally(() => signal.removeEventListener('abort', stop));
  });
