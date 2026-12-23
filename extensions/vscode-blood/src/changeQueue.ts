export type ChangeQueue<Document> = {
  /** Notes that a document has new text. Repeating it replaces the older one. */
  readonly add: (uri: string, document: Document) => void;
  readonly has: (uri: string) => boolean;
  /** Forgets the text of a document that the server no longer has open. */
  readonly drop: (uri: string) => void;
  /** Makes the server read the disk again, together with waiting changes. */
  readonly refresh: () => void;
  /** Resolves when all changes so far are on their way to the server. */
  readonly sent: () => Promise<void>;
  /** Drops what waits and lets everybody go who waits for it. */
  readonly dispose: () => void;
};

type Server<Document> = {
  /** The pause in typing after which the server gets the text. */
  readonly delayMs: number;
  /** Sends the newest texts, or only asks for a refresh if there are none. */
  readonly send: (documents: readonly Document[]) => Promise<unknown>;
  /** Settles when the server has worked through everything it was sent. */
  readonly caughtUp: () => Promise<unknown>;
};

const settled = (work: Promise<unknown>): Promise<void> =>
  work.then(
    () => undefined,
    // The end of the server has its own handling; only the order counts here.
    () => undefined,
  );

/**
 * blood checks the project for each change it gets, one after another, so a
 * long queue of old texts delays the answer to the last one. This sends one
 * batch at a time. What arrives during a check waits here, where a newer text
 * replaces an older one.
 */
export const createChangeQueue = <Document>({
  delayMs,
  send,
  caughtUp,
}: Server<Document>): ChangeQueue<Document> => {
  const waiting = new Map<string, Document>();
  /** Who waits for the changes that are waiting. */
  let listeners: (() => void)[] = [];
  let sending: Promise<void> = Promise.resolve();
  let isDue = false;
  let needsRefresh = false;
  let isWorking = false;
  let isDisposed = false;
  let timer: NodeJS.Timeout | undefined;

  /** Those who ask from now on wait for the next batch. */
  const takeListeners = (): (() => void) => {
    const taken = listeners;
    listeners = [];
    return () => taken.forEach((resolve) => resolve());
  };

  const work = async (): Promise<void> => {
    if (isWorking) return;
    isWorking = true;
    while (needsRefresh || (isDue && waiting.size > 0)) {
      clearTimeout(timer);
      isDue = false;
      needsRefresh = false;
      const documents = [...waiting.values()];
      waiting.clear();
      sending = settled(send(documents)).then(takeListeners());
      await sending;
      await settled(caughtUp());
    }
    isWorking = false;
  };
  const workNow = (): void => {
    isDue = true;
    void work();
  };

  return {
    add: (uri, document) => {
      if (isDisposed) return;
      waiting.set(uri, document);
      clearTimeout(timer);
      timer = setTimeout(workNow, delayMs);
    },
    has: (uri) => waiting.has(uri),
    drop: (uri) => {
      waiting.delete(uri);
      if (waiting.size === 0) takeListeners()();
    },
    refresh: () => {
      if (isDisposed) return;
      needsRefresh = true;
      void work();
    },
    sent: () => {
      if (waiting.size === 0) return sending;
      return new Promise((resolve) => {
        listeners.push(resolve);
        workNow();
      });
    },
    dispose: () => {
      isDisposed = true;
      clearTimeout(timer);
      needsRefresh = false;
      waiting.clear();
      sending = Promise.resolve();
      takeListeners()();
    },
  };
};
