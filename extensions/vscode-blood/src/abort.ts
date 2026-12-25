/** Resolves early, with undefined, when the signal aborts. */
export const untilAborted = <T>(
  signal: AbortSignal,
  task: Promise<T>,
): Promise<T | undefined> =>
  new Promise((settle, fail) => {
    const stop = (): void => settle(undefined);
    signal.addEventListener('abort', stop, { once: true });
    task
      .then(settle, fail)
      .finally(() => signal.removeEventListener('abort', stop));
    if (!signal.aborted) return;
    // The event does not come again, and the task may never end.
    signal.removeEventListener('abort', stop);
    stop();
  });
