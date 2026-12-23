import {
  Disposable,
  EventEmitter,
  Hover,
  InlayHint,
  InlayHintKind,
  languages,
  MarkdownString,
  workspace,
  type TextDocument,
} from 'vscode';

import { createHintCache } from './hintCache';
import type { ServerHooks, ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import type { CodeUnit } from './statements';
import type { TypeProbe, VisibleLocal } from './typeProbe';
import { namespaceAt, shortType } from './typeText';

export type LocalTypes = {
  readonly hover: ServerHooks['hover'];
  readonly dispose: () => void;
};

/** Hints follow a pause in typing: each one needs a run of the compiler. */
const PAUSE_MS = 700;
const MAX_HINT_LENGTH = 60;

const HOLDING: Readonly<Record<VisibleLocal['mode'], string | undefined>> = {
  borrow: 'Borrowed: the caller keeps it.',
  mut: 'Borrowed with `mut`: changes are visible to the caller.',
  move: undefined,
};

/** Whether the source already shows the type, as in `let s = "text"`. */
const isObvious = (code: string, offset: number, type: string): boolean => {
  const line = code.slice(offset, code.indexOf('\n', offset) + 1 || undefined);
  const value = /^\w+\s*=\s*(.+)/.exec(line)?.[1];
  if (value === undefined) return false;
  if (type === 'str') return value.startsWith('"');
  if (type === 'bool') return /^(?:true|false)\b/.test(value);
  const constructed = /^(?:\w+\.)*([A-Z]\w*)\s*(?:\{|\.)/.exec(value)?.[1];
  return constructed !== undefined && type.split('.').at(-1) === constructed;
};

/** Types of variables: on hover, and as inlay hints. */
export const registerLocalTypes = (
  { output }: BloodSession,
  probe: TypeProbe,
  offers: ServerOffers,
  { inlayHints }: { readonly inlayHints: boolean },
): LocalTypes => {
  const changed = new EventEmitter<void>();
  const cache = createHintCache();
  const timers = new Map<string, NodeJS.Timeout>();
  const runs = new Map<string, AbortController>();
  /** What is being loaded, because the editor asks again while it waits. */
  const loading = new Map<string, string>();
  let retry: NodeJS.Timeout | undefined;
  let isRetryWanted = false;
  /** Counts changes of any text: blood may answer now what it refused before. */
  let edits = 0;

  const retryLater = (): void => {
    isRetryWanted = true;
    clearTimeout(retry);
    retry = setTimeout(() => {
      isRetryWanted = false;
      changed.fire();
    }, PAUSE_MS);
  };

  const cancel = (uri: string): void => {
    clearTimeout(timers.get(uri));
    timers.delete(uri);
    runs.get(uri)?.abort();
    runs.delete(uri);
    loading.delete(uri);
  };

  const cancelAll = (): void => {
    for (const uri of [...timers.keys(), ...runs.keys()]) cancel(uri);
  };

  const load = async (
    document: TextDocument,
    units: readonly CodeUnit[],
  ): Promise<void> => {
    const uri = document.uri.toString();
    const run = new AbortController();
    runs.set(uri, run);
    const source = probe.sourceOf(document);
    const asOf = edits;
    const answers = await probe
      .binderTypes(document, units, run.signal)
      .finally(() => {
        if (runs.get(uri) === run) loading.delete(uri);
      });
    if (runs.get(uri) !== run) return;
    runs.delete(uri);
    if (!answers) return;
    cache.store(uri, source, answers);
    // Somebody may have repaired the code while blood was reading it.
    if (edits !== asOf && cache.retryRefused()) retryLater();
    const interrupted = units.filter((unit) => !answers.has(unit));
    if (interrupted.length > 0) loadLater(document, interrupted);
    if (answers.size > 0) changed.fire();
  };

  const loadLater = (
    document: TextDocument,
    units: readonly CodeUnit[],
  ): void => {
    const uri = document.uri.toString();
    const wanted = [
      document.version,
      ...units.map(({ start, end }) => `${start}-${end}`),
    ].join(' ');
    if (loading.get(uri) === wanted) return;
    cancel(uri);
    loading.set(uri, wanted);
    timers.set(
      uri,
      setTimeout(() => {
        timers.delete(uri);
        load(document, units).catch((error: unknown) =>
          output.warn(`Cannot show types: ${String(error)}`),
        );
      }, PAUSE_MS),
    );
  };

  const hintsFor = (document: TextDocument, unit: CodeUnit): InlayHint[] => {
    const source = probe.sourceOf(document);
    const { code } = source;
    const namespace = namespaceAt(code, unit.start);
    const variables = cache.typesOf(document.uri.toString(), source, unit);
    return variables.flatMap(({ name, offset, type: fullType }) => {
      if (fullType === undefined) return [];
      const type = shortType(fullType, namespace);
      if (isObvious(code, offset, type)) return [];
      const label =
        type.length > MAX_HINT_LENGTH
          ? `${type.slice(0, MAX_HINT_LENGTH)}…`
          : type;
      const hint = new InlayHint(
        document.positionAt(offset + name.length),
        `: ${label}`,
        InlayHintKind.Type,
      );
      if (label !== type || type !== fullType) hint.tooltip = fullType;
      return [hint];
    });
  };

  const forget = (): void => {
    // An answer on its way belongs to the old files.
    cancelAll();
    cache.forget();
    changed.fire();
  };

  const subscriptions = Disposable.from(
    changed,
    // Another file can change what a function here returns.
    probe.onDidChangeFiles(forget),
    workspace.onDidSaveTextDocument(({ languageId }) => {
      if (languageId === 'blood') forget();
    }),
    workspace.onDidChangeTextDocument(({ document }) => {
      if (document.languageId !== 'blood') return;
      // The editor asks again for this document, but not for the others.
      edits += 1;
      if (cache.retryRefused() || isRetryWanted) retryLater();
    }),
    workspace.onDidCloseTextDocument((document) => {
      const uri = document.uri.toString();
      cancel(uri);
      cache.close(uri);
    }),
    ...(inlayHints
      ? [
          languages.registerInlayHintsProvider(
            { language: 'blood', scheme: 'file' },
            {
              onDidChangeInlayHints: changed.event,
              provideInlayHints: (document, range) => {
                if (offers(document, 'inlayHintProvider')) return [];
                const start = document.offsetAt(range.start);
                const end = document.offsetAt(range.end);
                const source = probe.sourceOf(document);
                const units = source.units.filter(
                  (unit) => unit.start < end && start < unit.end,
                );
                const missing = cache.missing(
                  document.uri.toString(),
                  source,
                  units,
                );
                if (missing.length > 0) loadLater(document, missing);
                return units.flatMap((unit) => hintsFor(document, unit));
              },
            },
          ),
        ]
      : []),
  );

  return {
    hover: async (document, position, answer, token) => {
      const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
      if (answer || !range) return undefined;
      const name = document.getText(range);
      const offset = document.offsetAt(range.start);
      const { code } = probe.sourceOf(document);
      const isName = code.startsWith(name, offset);
      const isMember = /(?<!\.)\.\s*$/.test(code.slice(0, offset).slice(-80));
      if (!isName || isMember) return undefined;

      const local = await probe.localNamed(document, offset, name, token);
      if (!local) return undefined;
      const type = shortType(local.type, namespaceAt(code, offset));
      const text = new MarkdownString();
      text.appendCodeblock(`let ${name}: ${type}`, 'blood');
      const holding = HOLDING[local.mode];
      if (holding !== undefined) text.appendMarkdown(holding);
      return new Hover(text, range);
    },
    dispose: () => {
      clearTimeout(retry);
      cancelAll();
      subscriptions.dispose();
    },
  };
};
