/**
 * Passes a new `needs` or `fails` on to every caller in one step. The compiler
 * reports only the callers directly above the last correct function, so the
 * work is done round by round in a private copy of the project. The user gets
 * the result as one edit to review.
 */

import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import {
  CodeAction,
  CodeActionKind,
  commands,
  Disposable,
  languages,
  ProgressLocation,
  Range,
  Uri,
  window,
  workspace,
  WorkspaceEdit,
  type CancellationToken,
  type TextDocument,
} from 'vscode';

import { createMirror, type Mirror, type MirroredFile } from './mirror';
import type { ProcessResult } from './process';
import { ERROR_SOURCE } from './serverDiagnostics';
import type { BloodSession } from './session';
import { closingBracket } from './statements';
import { findDeclarations, fullNames, type DeclarationSite } from './symbols';
import { toUtf16Column } from './testResults';
import { readSource, type Source } from './typedHoles';
import { namespaceAt } from './typeText';

const COMMAND = 'bloodTools.passOn';
const TIMEOUT_MS = 2 * 60_000;
/** One round passes a name on by one level of callers, or gives up on one. */
const MAX_ROUNDS = 60;

type Clause = 'needs' | 'fails';

/** What a function lacks, in the words of the compiler. */
export type Missing = {
  readonly clause: Clause;
  /** Full names. */
  readonly names: readonly string[];
  /** The function whose call has to get a `?`. */
  readonly callee: string | undefined;
  /** The call stands in a `try`, which decides what happens to a failure. */
  readonly isInTry: boolean;
};

const NEEDS =
  /^(?:this (?:call|concurrent construct)|the `[^`]+` impl's op `[^`]+`) needs `([\w.#]+)`, which (?:the enclosing definition|this call) does not hold/;
const RAISES =
  /^`([^`]+)` raises (`[\w.#]+`(?:, `[\w.#]+`)*), which (?:is|are) not handled here/;
const UNDECLARED = /^`([\w.#]+)` is not handled here — add /;

/** Undefined for errors that a longer signature does not solve. */
export const readMissing = (
  code: string,
  message: string,
): Missing | undefined => {
  if (code === 'service_wiring') {
    const service = NEEDS.exec(message)?.[1];
    return service === undefined
      ? undefined
      : {
          clause: 'needs',
          names: [service],
          callee: undefined,
          isInTry: false,
        };
  }
  if (code !== 'unhandled_failure') return undefined;
  const [, callee, raised] = RAISES.exec(message) ?? [];
  const names = raised?.replaceAll('`', '').split(', ');
  const undeclared = UNDECLARED.exec(message)?.[1];
  if (names === undefined && undeclared === undefined) return undefined;
  return {
    clause: 'fails',
    names: names ?? [undeclared ?? ''],
    callee,
    isInTry: message.includes('so `try` catches it'),
  };
};

/** An error of `blood check`. */
export type Fault = {
  readonly code: string;
  readonly message: string;
  /** Relative to the project root. */
  readonly file: string;
  /** Zero-based. */
  readonly line: number;
  /** Zero-based, in Unicode scalars. */
  readonly column: number;
};

export type Report = {
  readonly _tag: 'Checked';
  /** Blood checks no function while a file cannot be read. */
  readonly isLoaded: boolean;
  readonly faults: readonly Fault[];
};

type Failure =
  | { readonly _tag: 'Cancelled' }
  | { readonly _tag: 'Failed'; readonly reason: string };

/** Reads `blood check --json`; undefined when blood gave no such answer. */
export const parseReport = (stdout: string): Report | Failure | undefined => {
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof answer !== 'object' || answer === null) return undefined;
  const {
    ok,
    stage,
    diagnostics,
    message: refusal,
  } = answer as Record<string, unknown>;
  if (ok === true) return { _tag: 'Checked', isLoaded: true, faults: [] };
  if (typeof refusal === 'string') return { _tag: 'Failed', reason: refusal };
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return undefined;
  const faults = diagnostics.map((diagnostic): Fault => {
    const [headline = ''] = String(diagnostic).split('\n', 1);
    const [, code = '', message = '', file = '', line, column] =
      /^\[\w+\] (?:rejected|unsupported) (\w+):? ?(.*) \(.*\) (?:at |\(in )([^()]+\.blood):(\d+):(\d+)/.exec(
        headline,
      ) ?? [];
    return {
      code,
      // Some errors have only a name for a text.
      message: /\s/.test(message)
        ? message
        : `${code} ${message}`.trim() || headline,
      file,
      line: Number(line ?? 1) - 1,
      column: Number(column ?? 1) - 1,
    };
  });
  return { _tag: 'Checked', isLoaded: stage !== 'load', faults };
};

export type Insert = { readonly offset: number; readonly text: string };

const applyInserts = (text: string, inserts: readonly Insert[]): string =>
  inserts
    .toSorted((a, b) => b.offset - a.offset)
    .reduce(
      (result, { offset, text: added }) =>
        result.slice(0, offset) + added + result.slice(offset),
      text,
    );

/**
 * Adds an insertion at an offset of the changed text to insertions that have
 * offsets of the original text. It can fall into text that was added before.
 */
export const addInsert = (
  inserts: readonly Insert[],
  { offset, text }: Insert,
): Insert[] => {
  let added = 0;
  for (const [index, known] of inserts.entries()) {
    const inside = offset - known.offset - added;
    if (inside < 0) {
      return inserts.toSpliced(index, 0, { offset: offset - added, text });
    }
    if (inside <= known.text.length) {
      const joined =
        known.text.slice(0, inside) + text + known.text.slice(inside);
      return inserts.with(index, { offset: known.offset, text: joined });
    }
    added += known.text.length;
  }
  return [...inserts, { offset: offset - added, text }];
};

type FunctionSite = DeclarationSite & {
  readonly body: NonNullable<DeclarationSite['body']>;
};

const functionAt = (
  source: Source,
  offset: number,
): FunctionSite | undefined => {
  // An error about an attribute belongs to the function below it.
  const isAbove = source.code[offset] === '@';
  const site = findDeclarations(source).find(
    ({ start, body }) =>
      body && (isAbove || start <= offset) && offset <= body.end,
  );
  return site?.kind === 'fn' && site.body
    ? { ...site, body: site.body }
    : undefined;
};

/** The part of a signature that follows the parameters and the body's `{`. */
const clausesOf = (
  { code }: Source,
  { name, body }: FunctionSite,
): { readonly start: number; readonly text: string } | undefined => {
  const open = body.start - 1;
  let depth = 0;
  for (let offset = name.end; offset < open; offset += 1) {
    const character = code[offset];
    if (character === '<') depth += 1;
    if (character === '>' && code[offset - 1] !== '-') depth -= 1;
    if (character !== '(') continue;
    const close = closingBracket(code, offset);
    if (close === undefined) return undefined;
    offset = close;
    if (depth === 0) {
      return { start: close + 1, text: code.slice(close + 1, open) };
    }
  }
  return undefined;
};

const listIn = (clauses: string, clause: Clause): RegExpExecArray | null =>
  new RegExp(`\\b${clause}\\s*\\{([^{}]*)\\}`).exec(clauses);

const addToClause = (
  source: Source,
  site: FunctionSite,
  clause: Clause,
  names: readonly string[],
): Insert[] | undefined => {
  const clauses = clausesOf(source, site);
  if (!clauses) return undefined;
  const { start, text } = clauses;
  const list = listIn(text, clause);
  if (list) {
    const [whole, items = ''] = list;
    const known = new Set(items.split(/[,\n]/).map((item) => item.trim()));
    const added = names.filter((name) => !known.has(name)).join(', ');
    if (added === '') return [];
    const written = items.trimEnd();
    const offset =
      start + list.index + whole.length - 1 - items.length + written.length;
    if (written === '') return [{ offset, text: ` ${added}` }];
    const separator = written.endsWith(',') ? ' ' : ', ';
    return [{ offset, text: separator + added }];
  }
  const joined = names.join(', ');
  // `fails E` hands on what a callback raises, and can stand in a list too.
  const open = clause === 'fails' ? /\bfails\s+(?=E\b)/.exec(text) : undefined;
  if (open) {
    const offset = start + open.index + open[0].length;
    return [
      { offset, text: '{ ' },
      { offset: offset + 1, text: `, ${joined} }` },
    ];
  }
  // Blood wants the clauses in this order.
  const later = (
    clause === 'needs'
      ? /\b(?:fails|requires|ensures)\b/
      : /\b(?:requires|ensures)\b/
  ).exec(text);
  return later
    ? [{ offset: start + later.index, text: `${clause} { ${joined} } ` }]
    : [
        {
          offset: start + text.trimEnd().length,
          text: ` ${clause} { ${joined} }`,
        },
      ];
};

const NAME = /(?:r#)?\w+/y;
const TYPES = /<[\w\s.,<>()[\]#]*>(?=\()/y;
/** The next call of a chain can stand on a line of its own. */
const DOT = /\s*\.(?!\.)\s*/y;
/** The closure of a call, such as `each(n) { x => ... }`. */
const CLOSURE = /\s*\{\s*(?:\([^(){}]*\)|[\w\s,]*)=>/y;
/** A value with fields, such as `Point { x: 1 }`. */
const FIELDS = /\s*\{/y;

/** The end of a match that starts exactly at an offset. */
const endOf = (
  pattern: RegExp,
  code: string,
  offset: number,
): number | undefined => {
  pattern.lastIndex = offset;
  return pattern.test(code) ? pattern.lastIndex : undefined;
};

const afterBrackets = (code: string, from: number, bracket = ''): number => {
  const open = bracket === '' ? from : code.indexOf(bracket, from);
  return (closingBracket(code, open) ?? code.length) + 1;
};

/**
 * Where the first call of a function without a `?` ends. Blood marks only the
 * start of the whole expression, such as `cart` in `cart.first().price()`.
 */
export const callEnd = (
  code: string,
  start: number,
  callee: string,
): number | undefined => {
  const wanted = callee.slice(callee.lastIndexOf('.') + 1);
  let offset = start;
  while (offset < code.length) {
    const nameEnd = endOf(NAME, code, offset) ?? offset;
    const name = code.slice(offset, nameEnd).replace('r#', '');
    offset = endOf(TYPES, code, nameEnd) ?? nameEnd;
    const hasList = code[offset] === '(';
    if (hasList) offset = afterBrackets(code, offset);
    const hasClosure = endOf(CLOSURE, code, offset) !== undefined;
    if (hasClosure) offset = afterBrackets(code, offset, '{');
    const isCall = hasList || hasClosure;
    if (isCall && name === wanted && code[offset] !== '?') return offset;
    if (!isCall && name !== '' && endOf(FIELDS, code, offset) !== undefined) {
      offset = afterBrackets(code, offset, '{');
    }
    while (/[[(?]/.test(code[offset] ?? '')) {
      offset = code[offset] === '?' ? offset + 1 : afterBrackets(code, offset);
    }
    const next = endOf(DOT, code, offset);
    if (next === undefined) return undefined;
    offset = next;
  }
  return undefined;
};

const shorten = (name: string, namespace: string | undefined): string =>
  namespace !== undefined && name.startsWith(`${namespace}.`)
    ? name.slice(namespace.length + 1)
    : name;

/** Why a name is not passed on where a declaration is no plain function. */
const REASONS: Readonly<Record<string, string>> = {
  test: 'a test provides services and handles failures itself',
  prop: 'a test provides services and handles failures itself',
  layer: 'a layer follows the signatures of its service',
  impl: 'an `impl` follows the signatures of its trait',
  trait: 'a new clause in a trait changes everything that implements it',
  service: 'a new clause in a service changes all of its layers',
  const: 'a constant can neither need a service nor fail',
};

const reasonAt = ({ code }: Source, offset: number): string => {
  // Members of a block are indented, so this line opens the declaration.
  const header = code
    .slice(0, offset + 1)
    .split('\n')
    .findLast((line) => /^[@A-Za-z]/.test(line) && !/^@\S*\s*$/.test(line));
  const keyword = /\b(?:test|prop|layer|impl|trait|service|const)\b/.exec(
    header ?? '',
  )?.[0];
  return REASONS[keyword ?? ''] ?? 'this is no plain function';
};

export type Stop = {
  /** Relative to the project root. */
  readonly file: string;
  /** Zero-based, in the text before the change. */
  readonly line: number;
  /** The function, if there is one. */
  readonly name: string | undefined;
  readonly reason: string;
};

export type PassedOn = {
  readonly _tag: 'PassedOn';
  /** Insertions by file, with offsets of the text before the change. */
  readonly inserts: ReadonlyMap<string, readonly Insert[]>;
  /** The full names of the changed functions. */
  readonly functions: readonly string[];
  /** Where the user has to decide. */
  readonly stops: readonly Stop[];
  /** Whether the whole project checks after the change. */
  readonly isClean: boolean;
};

/** The private copy in which the names are passed on. */
export type Workbench = {
  /** Checks the project with the changed texts of some files. */
  readonly check: (
    texts: ReadonlyMap<string, string>,
  ) => Promise<Report | Failure>;
  /** The text of a file before any change. */
  readonly read: (file: string) => Promise<string | undefined>;
  readonly onProgress?: (functions: number) => void;
};

type Step =
  | { readonly _tag: 'Insert'; readonly inserts: readonly Insert[] }
  | { readonly _tag: 'Stop'; readonly reason: string }
  /** An error that has nothing to do with the names. */
  | { readonly _tag: 'Other' };

type PlacedFault = {
  readonly fault: Fault;
  readonly missing: Missing | undefined;
  readonly source: Source | undefined;
  readonly offset: number;
  readonly site: FunctionSite | undefined;
  /** The same in every round, unlike the position. */
  readonly id: string;
};

const placeFault = (fault: Fault, source: Source | undefined): PlacedFault => {
  const { code, message, file, line, column } = fault;
  const lines = source?.text.split('\n').slice(0, line + 1) ?? [];
  const last = lines.pop() ?? '';
  const offset =
    lines.reduce((sum, { length }) => sum + length + 1, 0) +
    toUtf16Column(last, column);
  const site = source && functionAt(source, offset);
  return {
    fault,
    missing: readMissing(code, message),
    source,
    offset,
    site,
    id: `${file} ${site?.fullName ?? line}`,
  };
};

const stopWith = (reason: string): Step => ({ _tag: 'Stop', reason });

const stepFor = (
  { fault, missing, source, offset, site }: PlacedFault,
  wanted: ReadonlySet<string>,
): Step => {
  if (!missing?.names.some((name) => wanted.has(name))) {
    return { _tag: 'Other' };
  }
  if (fault.file.startsWith('.blood/')) {
    return stopWith('this belongs to an installed package');
  }
  if (!source) return stopWith('this file cannot be read');
  if (!site) return stopWith(reasonAt(source, offset));
  const namespace = namespaceAt(source.code, site.start);
  if (shorten(site.fullName, namespace) === 'main') {
    return stopWith(
      missing.clause === 'needs'
        ? 'the program starts here, so provide the service here'
        : 'the program starts here, so handle the failure here',
    );
  }
  if (missing.isInTry) {
    return stopWith(
      'a `try` stands around this call, so decide what it catches',
    );
  }
  const end =
    missing.callee === undefined
      ? undefined
      : callEnd(source.code, offset, missing.callee);
  const clause = addToClause(
    source,
    site,
    missing.clause,
    missing.names.map((name) => shorten(name, namespace)),
  );
  const isUnclear = missing.callee !== undefined && end === undefined;
  if (!clause || isUnclear) return stopWith(fault.message);
  const inserts = [
    ...clause,
    ...(end === undefined ? [] : [{ offset: end, text: '?' }]),
  ];
  return inserts.length === 0
    ? stopWith(fault.message)
    : { _tag: 'Insert', inserts };
};

/** Where an error is, for a message. */
const placeName = ({ file, line }: Fault | Stop): string =>
  file === '' ? 'project' : `${file}:${line + 1}`;

type PlacedStep = { readonly place: PlacedFault; readonly step: Step };

const reasonFor = (step: Step, { message }: Fault): string => {
  switch (step._tag) {
    case 'Stop':
      return step.reason;
    case 'Insert':
      return 'not finished yet, so do the same again after this change';
    case 'Other':
      return message;
  }
};

/** What is left for the user, without the errors that were there before. */
const stopsIn = (
  steps: readonly PlacedStep[],
  before: ReadonlySet<string>,
): Stop[] =>
  steps.flatMap(({ place: { fault, id, site }, step }): Stop[] => {
    const isKnown = before.has(`${id} ${fault.code}`);
    if (step._tag === 'Other' && isKnown) return [];
    // Added text has no line breaks, so the line is right before it too.
    const { file, line } = fault;
    return [
      { file, line, name: site?.fullName, reason: reasonFor(step, fault) },
    ];
  });

/** Repeats check and change until nothing is left to pass on. */
export const passOn = async (
  names: readonly string[],
  { check, read, onProgress }: Workbench,
): Promise<PassedOn | Failure> => {
  let wanted = new Set(names);
  /** Functions that got another error from the change, by their id. */
  const refused = new Map<string, string>();
  const changed = new Map<string, string>();
  let inserts = new Map<string, Insert[]>();
  let before: ReadonlySet<string> | undefined;

  for (let round = 1; ; round += 1) {
    const texts = new Map<string, string>();
    for (const [file, added] of inserts) {
      texts.set(file, applyInserts((await read(file)) ?? '', added));
    }
    const report = await check(texts);
    if (report._tag !== 'Checked') return report;

    const placed: PlacedFault[] = [];
    const sources = new Map<string, Source>();
    for (const fault of report.faults) {
      const { file } = fault;
      const text = texts.get(file) ?? (await read(file));
      const source =
        sources.get(file) ??
        (text === undefined ? undefined : readSource(text));
      if (source) sources.set(file, source);
      placed.push(placeFault(fault, source));
    }
    if (!before && !report.isLoaded) {
      const [fault] = report.faults;
      const reason = fault
        ? `${fault.message} (${placeName(fault)})`
        : 'blood cannot read the project';
      return { _tag: 'Failed', reason };
    }
    before ??= new Set(placed.map(({ id, fault }) => `${id} ${fault.code}`));

    // A function that a change breaks in another way stays as it was. Its
    // callers may have been changed because of it, so everything starts again.
    const broken = placed.filter(
      ({ id, missing }) => changed.has(id) && !missing,
    );
    if (broken.length > 0 && round < MAX_ROUNDS) {
      for (const { id, fault } of broken) {
        refused.set(
          id,
          `the change gives another error here: ${fault.message}`,
        );
      }
      inserts = new Map();
      wanted = new Set(names);
      changed.clear();
      continue;
    }
    if (broken.length > 0 || !report.isLoaded) {
      const [fault] = report.faults;
      return {
        _tag: 'Failed',
        reason: fault?.message ?? 'blood refuses the change',
      };
    }

    const steps = placed.map((place): PlacedStep => {
      const reason = refused.get(place.id);
      const step = stepFor(place, wanted);
      const isRefused = step._tag === 'Insert' && reason !== undefined;
      return { place, step: isRefused ? stopWith(reason) : step };
    });
    const next = steps.flatMap(({ place, step }) =>
      step._tag === 'Insert' && round < MAX_ROUNDS ? [{ place, step }] : [],
    );
    if (next.length === 0) {
      return {
        _tag: 'PassedOn',
        inserts,
        functions: [...changed.values()],
        isClean: report.faults.length === 0,
        stops: stopsIn(steps, before),
      };
    }

    const done = new Set<string>();
    const added = new Map<string, Insert[]>();
    for (const { place, step } of next) {
      // A second error of a function has an old position after the first.
      if (done.has(place.id)) continue;
      done.add(place.id);
      changed.set(place.id, place.site?.fullName ?? '');
      for (const name of place.missing?.names ?? []) wanted.add(name);
      const { file } = place.fault;
      added.set(file, [...(added.get(file) ?? []), ...step.inserts]);
    }
    for (const [file, list] of added) {
      // From the end, so that the offsets before stay right.
      inserts.set(
        file,
        list
          .toSorted((a, b) => b.offset - a.offset)
          .reduce(addInsert, inserts.get(file) ?? []),
      );
    }
    onProgress?.(changed.size);
  }
};

const unsavedTexts = (root: string): Map<string, string> =>
  new Map(
    workspace.textDocuments
      .filter(
        ({ isDirty, languageId, uri }) =>
          isDirty &&
          languageId === 'blood' &&
          uri.scheme === 'file' &&
          uri.fsPath.startsWith(`${root}${sep}`),
      )
      .map((document) => [
        relative(root, document.uri.fsPath),
        document.getText(),
      ]),
  );

type Snapshot = ReadonlyMap<string, MirroredFile>;

/** Saving a file changes its state, but not what the result is based on. */
const isUnchanged = async (
  root: string,
  before: Snapshot,
  now: Snapshot,
): Promise<boolean> => {
  if (before.size !== now.size) return false;
  for (const [file, old] of before) {
    const current = now.get(file);
    if (current === undefined) return false;
    if (typeof old === 'string') {
      const text =
        typeof current === 'string'
          ? current
          : await readFile(join(root, file), 'utf8');
      if (text !== old) return false;
      continue;
    }
    const isSame =
      typeof current === 'object' &&
      current.size === old.size &&
      current.mtimeMs === old.mtimeMs;
    if (!isSame) return false;
  }
  return true;
};

const describeFailure = (
  result: Exclude<ProcessResult, { _tag: 'Cancelled' }>,
): string => {
  switch (result._tag) {
    case 'TimedOut':
      return `blood did not finish within ${result.timeoutMs / 1000} seconds`;
    case 'SpawnFailed':
      return `blood could not be started: ${result.message}`;
    case 'Exited':
      return (
        result.stderr.trim().split('\n', 1)[0] ||
        `blood exited with status ${result.code} without an answer`
      );
  }
};

const CHANGED: Failure = {
  _tag: 'Failed',
  reason: 'a file changed in the meantime. Try again',
};

/** Runs the whole work for a project. `texts` are those before the change. */
const passOnInCopy = async (
  session: BloodSession,
  root: string,
  mirror: Mirror,
  database: string,
  names: readonly string[],
  signal: AbortSignal,
  onProgress: (functions: number) => void,
): Promise<
  Failure | (PassedOn & { readonly texts: ReadonlyMap<string, string> })
> => {
  const unsaved = unsavedTexts(root);
  const before = await mirror.update(unsaved);
  if (!before) {
    return { _tag: 'Failed', reason: 'the project is too big to copy' };
  }
  const texts = new Map(unsaved);
  const read = async (file: string): Promise<string | undefined> => {
    const known = texts.get(file);
    if (known !== undefined || !before.has(file)) return known;
    // Asked before the first change of the file, so the copy still has it.
    const text = await readFile(join(mirror.folder, file), 'utf8');
    texts.set(file, text);
    return text;
  };
  const result = await passOn(names, {
    read,
    onProgress,
    check: async (changed) => {
      await mirror.update(new Map([...unsaved, ...changed]));
      const answer = await session.run(
        mirror.folder,
        ['check', '--json', '--all-errors', '--db', database],
        { signal, timeoutMs: TIMEOUT_MS },
      );
      if (answer._tag === 'Cancelled') return answer;
      const report =
        answer._tag === 'Exited'
          ? // The user does not know the copy.
            parseReport(answer.stdout.replaceAll(`${mirror.folder}${sep}`, ''))
          : undefined;
      return report ?? { _tag: 'Failed', reason: describeFailure(answer) };
    },
  });
  if (result._tag !== 'PassedOn') return result;
  if (signal.aborted) return { _tag: 'Cancelled' };
  const now = await mirror.update(unsavedTexts(root));
  return now && (await isUnchanged(root, before, now))
    ? { ...result, texts }
    : CHANGED;
};

/** One edit for all files, or undefined if a file is not as it was. */
const toWorkspaceEdit = async (
  root: string,
  inserts: PassedOn['inserts'],
  texts: ReadonlyMap<string, string>,
  title: string,
): Promise<WorkspaceEdit | undefined> => {
  const edit = new WorkspaceEdit();
  for (const [file, added] of inserts) {
    // VS Code refuses the edit if an open document changes during the review.
    const document = await workspace.openTextDocument(
      Uri.file(join(root, file)),
    );
    if (document.getText() !== texts.get(file)) return undefined;
    if (edit.size === 0) {
      // One edit that needs a confirmation opens the review. Such edits start
      // without a tick, and a partly applied change is a broken one, so this
      // one is empty and the real ones start with a tick.
      const start = document.positionAt(0);
      edit.replace(document.uri, new Range(start, start), '', {
        label: 'Review the changes, then apply all of them',
        needsConfirmation: true,
      });
    }
    for (const { offset, text } of added) {
      edit.insert(document.uri, document.positionAt(offset), text, {
        label: title,
        needsConfirmation: false,
      });
    }
  }
  return edit;
};

const inCode = (names: readonly string[]): string =>
  names.map((name) => `\`${name}\``).join(', ');

const describeStop = (stop: Stop): string =>
  stop.name === undefined
    ? `${placeName(stop)}: ${stop.reason}`
    : `\`${stop.name}\` (${placeName(stop)}): ${stop.reason}`;

/** What the user has to know next to the review. */
export const summarise = ({
  functions,
  stops,
  isClean,
}: Pick<PassedOn, 'functions' | 'stops' | 'isClean'>): string => {
  const { length } = functions;
  const [first, ...others] = stops;
  const changes =
    length === 0
      ? 'No function can be changed.'
      : `This changes ${length} function${length === 1 ? '' : 's'}.`;
  if (first) {
    const rest = others.length === 0 ? '' : ` (and ${others.length} more)`;
    return `${changes} You have to decide about ${describeStop(first)}${rest}`;
  }
  return isClean
    ? `${changes} The project then has no errors.`
    : `${changes} Other errors of the project remain.`;
};

type Offer = { readonly title: string; readonly names: readonly string[] };

/** The names in the clauses of a signature when an offset is in a clause. */
export const clauseNamesAt = (
  source: Source,
  offset: number,
): string[] | undefined => {
  const site = functionAt(source, offset);
  const clauses = site && clausesOf(source, site);
  if (!site || !clauses) return undefined;
  const lists = (['needs', 'fails'] as const).flatMap((clause) => {
    const list = listIn(clauses.text, clause);
    if (!list) return [];
    const start = clauses.start + list.index;
    return [{ start, end: start + list[0].length, items: list[1] ?? '' }];
  });
  if (!lists.some(({ start, end }) => start <= offset && offset <= end)) {
    return undefined;
  }
  const names = lists
    .flatMap(({ items }) => items.split(/[,\n]/))
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return names.length === 0 ? undefined : names;
};

const canChangeAt = (source: Source, offset: number): boolean => {
  const site = functionAt(source, offset);
  const namespace = site && namespaceAt(source.code, site.start);
  return site !== undefined && shorten(site.fullName, namespace) !== 'main';
};

const signalOf = (token: CancellationToken): AbortSignal => {
  const controller = new AbortController();
  if (token.isCancellationRequested) controller.abort();
  token.onCancellationRequested(() => controller.abort());
  return controller.signal;
};

/**
 * Offers to pass on what an error misses, or the clauses at the cursor.
 * `folderFor` gives a folder of the extension's own for a project root.
 */
export const registerPropagation = (
  session: BloodSession,
  folderFor: (root: string) => string,
): Disposable => {
  const { output } = session;
  const lifetime = new AbortController();
  const mirrors = new Map<string, Mirror>();
  let isRunning = false;

  const run = async (uri: Uri, { title, names }: Offer): Promise<void> => {
    const root = await session.rootFor(uri);
    if (root === undefined) {
      void window.showInformationMessage(
        'This file belongs to no Blood project, so nothing else calls it.',
      );
      return;
    }
    const folder = folderFor(root);
    const mirror =
      mirrors.get(root) ?? createMirror(root, join(folder, 'project'));
    mirrors.set(root, mirror);
    const result = await window.withProgress(
      { location: ProgressLocation.Notification, title, cancellable: true },
      (progress, token) =>
        passOnInCopy(
          session,
          root,
          mirror,
          join(folder, 'store'),
          names,
          AbortSignal.any([lifetime.signal, signalOf(token)]),
          (functions) =>
            progress.report({ message: `functions to change: ${functions}` }),
        ),
    );
    if (result._tag === 'Cancelled') return;
    if (result._tag === 'Failed') {
      void window.showWarningMessage(`Nothing was changed: ${result.reason}.`);
      return;
    }
    const { inserts, stops, texts } = result;
    if (inserts.size === 0 && stops.length === 0) {
      void window.showInformationMessage(
        'Nothing to pass on: every caller has these names already.',
      );
      return;
    }
    const edit = await toWorkspaceEdit(root, inserts, texts, title);
    if (!edit) {
      void window.showWarningMessage(`Nothing was changed: ${CHANGED.reason}.`);
      return;
    }
    for (const stop of stops) {
      output.info(`${title}: ${describeStop(stop)}`);
    }
    const summary = summarise(result);
    // Waiting for an answer would hold back the review.
    void (
      stops.length > 1
        ? window.showWarningMessage(summary, 'Show All')
        : window.showInformationMessage(summary)
    ).then((answer) => (answer ? output.show() : undefined));
    if (edit.size > 0) {
      await workspace.applyEdit(edit, { isRefactoring: true });
    }
  };

  const command = commands.registerCommand(
    COMMAND,
    async (uri: Uri, offer: Offer) => {
      if (isRunning) {
        void window.showInformationMessage(
          'Blood Lang Tools is still passing on other names.',
        );
        return;
      }
      isRunning = true;
      try {
        await run(uri, offer);
      } catch (error) {
        output.error(`${offer.title}: ${String(error)}`);
        void window.showErrorMessage(
          `Blood Lang Tools could not finish this: ${String(error)}`,
        );
      } finally {
        isRunning = false;
      }
    },
  );

  const toAction = (
    { uri }: TextDocument,
    kind: CodeActionKind,
    offer: Offer,
  ): CodeAction => {
    const action = new CodeAction(offer.title, kind);
    action.command = {
      command: COMMAND,
      title: offer.title,
      arguments: [uri, offer],
    };
    return action;
  };

  const actions = languages.registerCodeActionsProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideCodeActions: (document, range, { diagnostics }) => {
        const source = readSource(document.getText());
        const fixes = diagnostics.flatMap((diagnostic) => {
          if (diagnostic.source !== ERROR_SOURCE) return [];
          const { code, message } = diagnostic;
          const missing = readMissing(String(code ?? ''), message);
          const offset = document.offsetAt(diagnostic.range.start);
          if (!missing || missing.isInTry || !canChangeAt(source, offset)) {
            return [];
          }
          const { names } = missing;
          const title = `Pass ${inCode(names)} on to all callers`;
          const action = toAction(document, CodeActionKind.QuickFix, {
            title,
            names,
          });
          action.diagnostics = [diagnostic];
          return [action];
        });
        if (fixes.length > 0) return fixes;
        const offset = document.offsetAt(range.start);
        const written = clauseNamesAt(source, offset);
        if (!written) return [];
        const namespace = namespaceAt(source.code, offset);
        return [
          toAction(document, CodeActionKind.Refactor, {
            title: `Pass ${inCode(written)} on to all callers`,
            names: written.flatMap((name) => fullNames(name, namespace)),
          }),
        ];
      },
    },
    {
      providedCodeActionKinds: [
        CodeActionKind.QuickFix,
        CodeActionKind.Refactor,
      ],
    },
  );

  return Disposable.from(
    command,
    actions,
    new Disposable(() => lifetime.abort()),
  );
};
