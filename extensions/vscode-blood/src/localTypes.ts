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

import type { ServerHooks, ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import type { CodeUnit } from './statements';
import { findBinders } from './typedHoles';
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

/** The types of the variables in a unit, by order and name. */
type UnitTypes = readonly { readonly name: string; readonly type?: string }[];

const documentKey = ({ uri }: TextDocument): string => `${uri} `;

const unitText = (document: TextDocument, unit: CodeUnit): string =>
  `${documentKey(document)}${document.getText().slice(unit.start, unit.end)}`;
const unitName = (document: TextDocument, { symbol }: CodeUnit): string =>
  `${documentKey(document)}${symbol}`;
const bindersOf = (
  code: string,
  unit: CodeUnit,
): { readonly name: string; readonly offset: number }[] =>
  findBinders(code, unit)
    .flatMap(({ binders }) => binders)
    .toSorted((a, b) => a.offset - b.offset);

/** Types of variables: on hover, and as inlay hints. */
export const registerLocalTypes = (
  { output }: BloodSession,
  probe: TypeProbe,
  offers: ServerOffers,
  { inlayHints }: { readonly inlayHints: boolean },
): LocalTypes => {
  const changed = new EventEmitter<void>();
  /** Types by the text of a unit, so that other edits keep them. */
  const known = new Map<string, UnitTypes>();
  /** The last types of a unit while its text changes. */
  const previous = new Map<string, UnitTypes>();
  const timers = new Map<string, NodeJS.Timeout>();
  const runs = new Map<string, AbortController>();
  /** What is being loaded, because the editor asks again while it waits. */
  const loading = new Map<string, string>();

  const cancel = (uri: string): void => {
    clearTimeout(timers.get(uri));
    timers.delete(uri);
    runs.get(uri)?.abort();
    runs.delete(uri);
    loading.delete(uri);
  };

  const load = async (
    document: TextDocument,
    units: readonly CodeUnit[],
  ): Promise<void> => {
    const uri = document.uri.toString();
    const run = new AbortController();
    runs.set(uri, run);
    const { code } = probe.sourceOf(document);
    const keys = units.map((unit) => unitText(document, unit));
    const types = await probe
      .binderTypes(document, units, run.signal)
      .finally(() => {
        if (runs.get(uri) === run) loading.delete(uri);
      });
    if (runs.get(uri) !== run) return;
    runs.delete(uri);
    if (types === 'Interrupted') loadLater(document, units);
    if (types === undefined || types === 'Interrupted') return;

    const current = new Set(
      probe.sourceOf(document).units.map((unit) => unitText(document, unit)),
    );
    for (const key of known.keys()) {
      if (key.startsWith(documentKey(document)) && !current.has(key)) {
        known.delete(key);
      }
    }
    for (const [index, unit] of units.entries()) {
      const found = bindersOf(code, unit).map(({ name, offset }) => {
        const type = types.get(offset);
        return type === undefined ? { name } : { name, type };
      });
      const name = unitName(document, unit);
      const hasTypes = found.some(({ type }) => type !== undefined);
      if (hasTypes) previous.set(name, found);
      // An error in the unit hides all of its types for the moment.
      known.set(keys[index] ?? '', previous.get(name) ?? []);
    }
    changed.fire();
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
    const { code } = probe.sourceOf(document);
    const types =
      known.get(unitText(document, unit)) ??
      previous.get(unitName(document, unit)) ??
      [];
    const namespace = namespaceAt(code, unit.start);
    return bindersOf(code, unit).flatMap(({ name, offset }, index) => {
      const entry = types[index];
      if (entry?.type === undefined || entry.name !== name) return [];
      const type = shortType(entry.type, namespace);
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
      if (label !== type || type !== entry.type) hint.tooltip = entry.type;
      return [hint];
    });
  };

  const forget = (): void => {
    known.clear();
    changed.fire();
  };

  const subscriptions = Disposable.from(
    changed,
    // Another file can change what a function here returns.
    workspace.onDidSaveTextDocument(({ languageId }) => {
      if (languageId === 'blood') forget();
    }),
    workspace.onDidCloseTextDocument((document) => {
      cancel(document.uri.toString());
      for (const types of [known, previous]) {
        for (const key of types.keys()) {
          if (key.startsWith(documentKey(document))) types.delete(key);
        }
      }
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
                const units = probe
                  .sourceOf(document)
                  .units.filter((unit) => unit.start < end && start < unit.end);
                const missing = units.filter(
                  (unit) => !known.has(unitText(document, unit)),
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
      for (const uri of [...timers.keys(), ...runs.keys()]) cancel(uri);
      subscriptions.dispose();
    },
  };
};
