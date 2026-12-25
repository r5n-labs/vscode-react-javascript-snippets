import { readFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import {
  CodeAction,
  CodeActionKind,
  commands,
  Diagnostic,
  DiagnosticSeverity,
  DiagnosticTag,
  Disposable,
  languages,
  Range,
  tasks,
  Uri,
  window,
  workspace,
  type TextDocument,
} from 'vscode';

import { CONFIGURATION_SECTION, readSettings } from './config';
import { hasEditor } from './editors';
import { codeOf, linkCodes, type ErrorReference } from './errorReference';
import { allowRule, fixesForLint, type FixEdit } from './fixes';
import {
  createRangeMover,
  indexDeclarations,
  parseLintReport,
  scanQualifiedDeclarations,
  spanRange,
  type LintFinding,
  type LintSeverity,
  type NamedDeclaration,
  type TextRange,
} from './lintFindings';
import { findPackageProblem } from './manifestFixes';
import { markedCode, wordAtError } from './markedCode';
import {
  focusLint,
  LOCK_ERROR,
  parseCheckErrors,
  parseManifestError,
  UNNECESSARY,
  type ProjectError,
} from './problems';
import type { ProcessResult } from './process';
import { toAction, toEdit } from './quickFixes';
import { findProjectRoot } from './roots';
import {
  ERROR_SOURCE,
  improveDiagnostics,
  keepRange,
  placeNotes,
} from './serverDiagnostics';
import { databaseFolder, isProjectSource } from './serverMessages';
import type { BloodSession } from './session';
import { findDeclarations } from './symbols';
import {
  findProjectFiles,
  isBloodFile,
  isManifest,
  TASK_TYPE,
  taskDirectory,
  taskFolder,
} from './tasks';
import { toUtf16Column } from './testResults';
import { readSource, type Source } from './typedHoles';

const COLLECTION = 'blood-lint';
const SOURCE = 'blood lint';
const SETTINGS = 'blood-lint.json';
const ALLOW_COMMAND = 'bloodTools.lint.allowRule';
const FIX_ALL = CodeActionKind.SourceFixAll.append('blood');
const DEBOUNCE_MS = 300;
/** A checkout or a tool changes many files, one after another. */
const DISK_DEBOUNCE_MS = 1000;
// A lint that hangs would hold up every other command for the project.
const TIMEOUT_MS = 5 * 60_000;

const MANIFEST_CODES = new Set(['manifest', 'lint_settings', LOCK_ERROR]);

const SEVERITIES: Readonly<Record<LintSeverity, DiagnosticSeverity>> = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  advice: DiagnosticSeverity.Information,
};

type PlacedFinding = {
  readonly file: string;
  readonly range: TextRange;
  readonly finding: LintFinding;
};

type PublishedFinding = {
  readonly finding: LintFinding;
  /** All that blood marked. */
  readonly range: TextRange;
  readonly diagnostic: Diagnostic;
};

/** What was published for a file, and the text that blood read. */
type PublishedFile = {
  readonly root: string;
  readonly text: string;
  readonly findings: readonly PublishedFinding[];
};

type PlacedError = {
  readonly file: string;
  /** The text for which the place is right. */
  readonly fileText: string;
  readonly error: ProjectError;
  readonly isInManifest: boolean;
  readonly diagnostic: Diagnostic;
};

type ScannedFile = {
  readonly version: string;
  readonly declared: readonly NamedDeclaration[];
};

type Placement = {
  readonly placed: readonly PlacedFinding[];
  /** Why a finding has no place, for the log. */
  readonly skipped: readonly string[];
};

const readText = async (file: string): Promise<string | undefined> => {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** When the content or the place of a file changed. */
const changeTime = async (file: string): Promise<number | undefined> => {
  try {
    return (await stat(file)).ctimeMs;
  } catch {
    return undefined;
  }
};

const readNow = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** `Map.groupBy` is missing in the Node of older remote servers. */
const groupBy = <Item>(
  items: Iterable<Item>,
  keyOf: (item: Item) => string,
): Map<string, Item[]> => {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
};

const findDocument = (file: string): TextDocument | undefined =>
  // One side of a diff has the same path, but the text of another commit.
  workspace.textDocuments.find(
    ({ uri }) => uri.scheme === 'file' && uri.fsPath === file,
  );

/** Makes errors as good as those of the language server, for quick fixes. */
const improveErrors = (
  root: string,
  document: TextDocument,
  diagnostics: readonly Diagnostic[],
): Diagnostic[] => {
  const source = readSource(document.getText());
  return improveDiagnostics(root, document.uri, diagnostics).map(
    (improved, index) => {
      const { message, range } = diagnostics[index] ?? improved;
      const marked = markedCode(
        source,
        { code: codeOf(improved), message },
        document.offsetAt(range.start),
      );
      if (!marked) return improved;
      const [start, end] = [marked.start, marked.end].map((offset) =>
        document.positionAt(offset),
      );
      if (start && end) keepRange(improved, document, new Range(start, end));
      return improved;
    },
  );
};

const placeErrors = (
  root: string,
  errors: readonly ProjectError[],
  reference: ErrorReference,
): PlacedError[] => {
  // blood can write the drive of a full path in another case than VS Code.
  const byFile = groupBy(
    errors,
    ({ file }) => Uri.file(resolve(root, file)).fsPath,
  );
  return [...byFile].flatMap(([file, inFile]) => {
    const fileText = readNow(file) ?? '';
    const lines = fileText.split('\n');
    const diagnostics = inFile.map(
      ({ code, message, line, column, notes = [] }) => {
        const text = lines[line] ?? '';
        const start = toUtf16Column(text, column);
        const length = wordAtError(text.slice(start)).length || 1;
        const diagnostic = new Diagnostic(
          new Range(line, start, line, start + length),
          message,
          DiagnosticSeverity.Error,
        );
        diagnostic.source = ERROR_SOURCE;
        diagnostic.code = code;
        diagnostic.relatedInformation = placeNotes(root, notes);
        return diagnostic;
      },
    );
    const document = findDocument(file);
    const isExact =
      document !== undefined &&
      isBloodFile(document) &&
      !isManifest(file) &&
      document.getText() === fileText;
    const improved = isExact
      ? improveErrors(root, document, diagnostics)
      : diagnostics;
    return linkCodes(reference, improved).flatMap((diagnostic, index) => {
      const error = inFile[index];
      // The server reports nothing for these files.
      const isInManifest = MANIFEST_CODES.has(error?.code ?? '');
      return error ? [{ file, fileText, error, isInManifest, diagnostic }] : [];
    });
  });
};

const scanFile = async (
  file: string,
  previous: ScannedFile | undefined,
): Promise<ScannedFile | undefined> => {
  try {
    const { mtimeMs, size } = await stat(file);
    const version = `${mtimeMs}:${size}`;
    if (previous?.version === version) return previous;
    const text = await readFile(file, 'utf8');
    return { version, declared: scanQualifiedDeclarations(text) };
  } catch {
    return undefined;
  }
};

const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (const match of text.matchAll(/\n/g)) starts.push(match.index + 1);
  return starts;
};

const toOffsets = (
  starts: readonly number[],
  { startLine, startColumn, endLine, endColumn }: TextRange,
): { readonly start: number; readonly end: number } => ({
  start: (starts[startLine] ?? 0) + startColumn,
  end: (starts[endLine] ?? 0) + endColumn,
});

const toRange = (
  starts: readonly number[],
  { start, end }: { readonly start: number; readonly end: number },
): Range => {
  const lineOf = (offset: number): number =>
    Math.max(
      0,
      starts.findLastIndex((first) => first <= offset),
    );
  const [first, last] = [lineOf(start), lineOf(end)];
  return new Range(
    first,
    start - (starts[first] ?? 0),
    last,
    end - (starts[last] ?? 0),
  );
};

/**
 * The lines of the definition around an offset, and the line above, where an
 * attribute can be. A finding is certain only while all of these stay.
 */
const definitionAround = (
  source: Source,
  starts: readonly number[],
  offset: number,
): TextRange => {
  const { start, end } = [
    ...findDeclarations(source).map(({ start: from, name, body }) => ({
      start: from,
      end: body?.end ?? name.end,
    })),
    ...source.units,
  ].find((range) => range.start <= offset && offset <= range.end) ?? {
    start: offset,
    end: offset,
  };
  const range = toRange(starts, { start, end });
  return {
    startLine: Math.max(0, range.start.line - 1),
    startColumn: 0,
    endLine: range.end.line,
    endColumn: range.end.character,
  };
};

const toDiagnostic = (
  { finding, range }: PlacedFinding,
  source: Source,
  starts: readonly number[],
): Diagnostic => {
  const { message, rule, severity, suggestion } = finding;
  const diagnostic = new Diagnostic(
    toRange(starts, focusLint(finding, source, toOffsets(starts, range))),
    suggestion === undefined ? message : `${message}\nhelp: ${suggestion}`,
    SEVERITIES[severity],
  );
  diagnostic.source = SOURCE;
  diagnostic.code = rule;
  if (UNNECESSARY.has(rule)) diagnostic.tags = [DiagnosticTag.Unnecessary];
  return diagnostic;
};

const readTexts = async (
  files: Iterable<string>,
): Promise<ReadonlyMap<string, string | undefined>> =>
  new Map(
    await Promise.all(
      [...new Set(files)].map(
        async (file) => [file, await readText(file)] as const,
      ),
    ),
  );

const placeSpans = async (
  root: string,
  findings: readonly LintFinding[],
): Promise<Placement> => {
  const located = findings.flatMap((finding) =>
    finding.span
      ? [
          {
            finding,
            span: finding.span,
            file: resolve(root, finding.span.file),
          },
        ]
      : [],
  );
  const texts = await readTexts(located.map(({ file }) => file));
  const placed: PlacedFinding[] = [];
  const skipped: string[] = [];
  for (const { finding, span, file } of located) {
    const text = texts.get(file);
    const range = text === undefined ? undefined : spanRange(text, span);
    if (range) placed.push({ file, range, finding });
    else skipped.push(`${finding.rule}: ${file} changed or is gone`);
  }
  return { placed, skipped };
};

/**
 * Runs `blood lint` for a project and publishes its findings: when its first
 * file is opened, after a save, after something else changed its files, and
 * after a failed task whose errors VS Code may not show.
 *
 * Findings stay while the user types. VS Code moves them along with the text,
 * and most edits do not touch the code they are about, so removing them would
 * only make them flicker until the next save. If the user typed while blood
 * was running, the findings are moved to the new text, except those on the
 * edited lines.
 */
export const registerLint = (
  session: BloodSession,
  storage: Uri,
  reference: ErrorReference,
): Disposable => {
  const { output } = session;
  const collection = languages.createDiagnosticCollection(COLLECTION);
  const timers = new Map<string, NodeJS.Timeout>();
  const runs = new Map<string, AbortController>();
  const published = new Map<string, PublishedFile>();
  const errorCollection = languages.createDiagnosticCollection('blood-errors');
  /** Errors of the last run, by project. */
  const errors = new Map<string, readonly PlacedError[]>();
  const shownErrors = new Map<string, readonly PlacedError[]>();
  /** All errors from here, to know them among those of other sources. */
  const ownErrors = new WeakSet<Diagnostic>();
  /** When the last run was planned. It reads all that was written before. */
  const planned = new Map<string, number>();
  const scans = new Map<string, ReadonlyMap<string, ScannedFile>>();
  let isDisposed = false;

  const forget = (
    isForgotten: (file: string, root: string) => boolean,
  ): void => {
    for (const [file, { root }] of published) {
      if (!isForgotten(file, root)) continue;
      collection.delete(Uri.file(file));
      published.delete(file);
    }
  };

  /** Also covers folders: deleting one reports only the folder itself. */
  const forgetPath = ({ fsPath }: Uri): void => {
    const isInside = (file: string): boolean =>
      file === fsPath || file.startsWith(`${fsPath}${sep}`);
    forget(isInside);
    for (const [root, found] of errors) {
      errors.set(
        root,
        found.filter(({ file }) => !isInside(file)),
      );
    }
    showErrors();
  };

  /** A manifest decides which project a file belongs to. */
  const forgetMoved = async (): Promise<void> => {
    const entries = await Promise.all(
      Array.from(published, async ([file, { root }]) => ({
        file,
        hasMoved: (await findProjectRoot(dirname(file))) !== root,
      })),
    );
    const moved = new Set(
      entries.filter(({ hasMoved }) => hasMoved).map(({ file }) => file),
    );
    forget((file) => moved.has(file));
  };

  const scanProject = async (
    root: string,
  ): Promise<ReadonlyMap<string, ScannedFile>> => {
    const previous = scans.get(root);
    const scanned = new Map<string, ScannedFile>();
    // One file after another, so that a big project does not block the
    // extension host. Later runs only read the files that changed.
    for (const file of await findProjectFiles(root)) {
      const scan = await scanFile(file, previous?.get(file));
      if (scan) scanned.set(file, scan);
    }
    scans.set(root, scanned);
    return scanned;
  };

  const placeNames = async (
    root: string,
    findings: readonly LintFinding[],
  ): Promise<Placement> => {
    const named = findings.filter(({ span }) => !span);
    if (named.length === 0) return { placed: [], skipped: [] };

    const declarations = [...(await scanProject(root))].map(
      ([file, { declared }]) => [file, declared] as const,
    );
    const index = indexDeclarations(declarations);
    const placed: PlacedFinding[] = [];
    const skipped: string[] = [];
    for (const finding of named) {
      const places = index.get(finding.definition) ?? [];
      const [place] = places;
      if (place && places.length === 1) placed.push({ ...place, finding });
      else {
        const reason = place
          ? `declared in ${places.map(({ file }) => file).join(', ')}`
          : 'no declaration found';
        skipped.push(`${finding.rule} on ${finding.definition}: ${reason}`);
      }
    }
    return { placed, skipped };
  };

  const publish = async (
    root: string,
    placed: readonly PlacedFinding[],
    signal: AbortSignal,
  ): Promise<void> => {
    const byFile = groupBy(placed, ({ file }) => file);
    const texts = await readTexts(byFile.keys());
    if (signal.aborted) return;
    forget((file, owner) => owner === root && !byFile.has(file));
    for (const [file, items] of byFile) {
      const document = findDocument(file);
      const saved = texts.get(file) ?? document?.getText() ?? '';
      const text = document?.getText() ?? saved;
      const source = readSource(text);
      const starts = lineStarts(text);
      // The user can have typed while blood was running.
      const move = createRangeMover(saved, text);
      const findings = items.flatMap(({ finding, range }) => {
        const moved = move(range);
        if (!moved) return [];
        const placement = { file, finding, range: moved };
        const diagnostic = toDiagnostic(placement, source, starts);
        return [{ finding, range, diagnostic }];
      });
      collection.set(
        Uri.file(file),
        findings.map(({ diagnostic }) => diagnostic),
      );
      published.set(file, { root, text: saved, findings });
    }
  };

  /** Whether another source shows an error, with other words or another end. */
  const isReported = ({ file, diagnostic }: PlacedError): boolean =>
    languages
      .getDiagnostics(Uri.file(file))
      .some(
        (other) =>
          !ownErrors.has(other) &&
          other.source === ERROR_SOURCE &&
          codeOf(other) === codeOf(diagnostic) &&
          other.range.start.line === diagnostic.range.start.line,
      );

  /**
   * The server shows the errors of open files and of the code that they use,
   * so these are the others.
   */
  const showErrors = (): void => {
    const { serverEnabled } = readSettings();
    // The server gets only documents that the user has open in an editor.
    const isServed = (file: string): boolean => {
      const document = serverEnabled ? findDocument(file) : undefined;
      return document !== undefined && hasEditor(document);
    };
    const visible = groupBy(
      [...errors.values()]
        .flat()
        .filter(
          (error) =>
            error.isInManifest || !(isServed(error.file) || isReported(error)),
        ),
      ({ file }) => file,
    );
    for (const file of new Set([...shownErrors.keys(), ...visible.keys()])) {
      const [before = [], after = []] = [
        shownErrors.get(file),
        visible.get(file),
      ];
      // Each change here is reported back as a change of the problems.
      const isSame =
        before.length === after.length &&
        before.every((error, index) => error === after[index]);
      if (isSame) continue;
      errorCollection.set(
        Uri.file(file),
        after.map(({ diagnostic }) => diagnostic),
      );
      if (after.length > 0) shownErrors.set(file, after);
      else shownErrors.delete(file);
    }
  };

  const setErrors = (root: string, found: readonly ProjectError[]): void => {
    const placed = placeErrors(root, found, reference);
    for (const { diagnostic } of placed) ownErrors.add(diagnostic);
    errors.set(root, placed);
  };

  /** Quick fixes need the document, which can open after the errors came. */
  const improveOpened = (document: TextDocument): void => {
    const { fsPath } = document.uri;
    for (const [root, found] of errors) {
      const isWaiting = found.some(
        ({ file, fileText }) =>
          file === fsPath && fileText === document.getText(),
      );
      if (!isWaiting) continue;
      const isUnchanged = found.every(
        ({ file, fileText }) => readNow(file) === fileText,
      );
      if (isUnchanged)
        setErrors(
          root,
          found.map(({ error }) => error),
        );
    }
  };

  /** Without an answer the last findings stay: the next save tries again. */
  const readFindings = async (
    root: string,
    result: ProcessResult,
    signal: AbortSignal,
  ): Promise<readonly LintFinding[] | undefined> => {
    if (result._tag !== 'Exited') {
      output.warn(
        `blood lint did not finish in ${root}: ${
          result._tag === 'SpawnFailed' ? result.message : result._tag
        }`,
      );
      return undefined;
    }
    // Exit code 1 means warnings as well as errors, so only the output counts.
    const report = parseLintReport(result.stdout);
    if (report._tag === 'Linted') {
      errors.delete(root);
      return report.findings;
    }
    if (report._tag === 'Refused') {
      output.info(`blood lint skipped ${root}: ${report.reason}`);
      const inManifest =
        (await findPackageProblem(report.reason, root)) ??
        parseManifestError(report.reason, (file) =>
          readNow(resolve(root, file)),
        );
      if (signal.aborted) return undefined;
      setErrors(root, [
        ...(inManifest ? [inManifest] : []),
        ...parseCheckErrors(report.errors),
      ]);
      return undefined;
    }
    // The server shows a refused version of blood in the manifest already.
    const refusal = /^blood: (.+)$/m.exec(result.stderr)?.[1];
    if (refusal !== undefined && result.stdout.trim() === '') {
      output.info(`blood lint skipped ${root}: ${refusal}`);
      return undefined;
    }
    output.warn(
      `blood lint exited with status ${result.code} in ${root} and ${report.reason}. ${result.stderr.trim()}`,
    );
    return undefined;
  };

  const lint = async (root: string, run: AbortController): Promise<void> => {
    const { signal } = run;
    // With the store of the project, a lint of newer source would end a running
    // `blood test`, and a newer check would end this lint.
    const database = databaseFolder(storage.fsPath, root, 'lint');
    const result = await session.run(
      root,
      ['lint', '--json', '--db', database],
      { signal, timeoutMs: TIMEOUT_MS },
    );
    if (signal.aborted) return;

    const findings = await readFindings(root, result, signal);
    if (signal.aborted) return;
    showErrors();
    if (!findings) return;
    const [spans, names] = await Promise.all([
      placeSpans(root, findings),
      placeNames(root, findings),
    ]);
    // A newer save makes this result outdated.
    if (signal.aborted) return;

    for (const reason of [...spans.skipped, ...names.skipped]) {
      output.info(`blood lint cannot place a finding: ${reason}`);
    }
    await publish(root, [...spans.placed, ...names.placed], signal);
  };

  const cancel = (root: string): void => {
    clearTimeout(timers.get(root));
    timers.delete(root);
    runs.get(root)?.abort();
    runs.delete(root);
  };

  const schedule = (root: string, delay = DEBOUNCE_MS): void => {
    // Finding the root takes time, in which the session can end.
    if (isDisposed) return;
    cancel(root);
    planned.set(root, Date.now());
    timers.set(
      root,
      setTimeout(() => {
        timers.delete(root);
        const run = new AbortController();
        runs.set(root, run);
        lint(root, run)
          .catch((error: unknown) => {
            output.error(`blood lint failed in ${root}: ${String(error)}`);
          })
          .finally(() => {
            if (runs.get(root) === run) runs.delete(root);
          });
      }, delay),
    );
  };

  /** The errors of closed files are of interest from the first open one. */
  const startProject = async (document: TextDocument): Promise<void> => {
    if (!isBloodFile(document)) return;
    // Go to definition opens files of packages that blood has fetched.
    if (!isProjectSource(document.uri.fsPath)) return;
    const root = await session.rootFor(document.uri);
    if (root !== undefined && !planned.has(root)) {
      schedule(root, DISK_DEBOUNCE_MS);
    }
  };

  /** Such as a checkout or a tool in a terminal. */
  const followDisk = async (uri: Uri): Promise<void> => {
    if (planned.size === 0 || !isProjectSource(uri.fsPath)) return;
    const root = await session.rootFor(uri);
    const last = root === undefined ? undefined : planned.get(root);
    if (root === undefined || last === undefined) return;
    // A save arrives here too, after its own run was planned.
    const changed = await changeTime(uri.fsPath);
    if (changed !== undefined && Math.floor(changed) <= last) return;
    if (isManifest(uri.fsPath)) await forgetMoved();
    schedule(root, DISK_DEBOUNCE_MS);
  };

  const fixAll = (document: TextDocument): CodeAction[] => {
    const file = published.get(document.uri.fsPath);
    const text = document.getText();
    // A new line anywhere can be the reason why a clone is needed after all.
    if (!file || file.text !== text) return [];
    const source = readSource(text);
    const starts = lineStarts(text);
    const edits: FixEdit[] = [];
    for (const { finding, range } of file.findings) {
      const marked = toOffsets(starts, range);
      const focused = focusLint(finding, source, marked);
      for (const fix of fixesForLint(source, finding, marked, focused)) {
        const isFree = fix.edits.every(({ start, end }) =>
          edits.every((edit) => end < edit.start || edit.end < start),
        );
        if (fix.isPreferred && isFree) edits.push(...fix.edits);
      }
    }
    if (edits.length === 0) return [];
    const action = new CodeAction('Fix all lint findings', FIX_ALL);
    action.edit = toEdit(document, { edits });
    return [action];
  };

  /** Reads the texts once for all findings that a request is about. */
  const createFixer = (
    document: TextDocument,
  ): ((diagnostic: Diagnostic) => CodeAction[]) => {
    const file = published.get(document.uri.fsPath);
    if (!file) return () => [];
    const text = document.getText();
    const source = readSource(text);
    const starts = lineStarts(text);
    const move = createRangeMover(file.text, text);
    const linted = file.text === text ? source : readSource(file.text);
    const lintedStarts = lineStarts(file.text);
    return (diagnostic) => {
      for (const { finding, range, diagnostic: own } of file.findings) {
        if (own.code !== diagnostic.code) continue;
        if (own.message !== diagnostic.message) continue;
        const moved = move(range);
        if (!moved) continue;
        const marked = toOffsets(starts, moved);
        const focused = focusLint(finding, source, marked);
        const { start } = toRange(starts, focused);
        if (!start.isEqual(diagnostic.range.start)) continue;
        const { start: offset } = toOffsets(lintedStarts, range);
        return move(definitionAround(linted, lintedStarts, offset))
          ? fixesForLint(source, finding, marked, focused).map((fix) =>
              toAction(document, diagnostic, fix),
            )
          : [];
      }
      return [];
    };
  };

  const fixesFor = (
    document: TextDocument,
    diagnostics: readonly Diagnostic[],
  ): CodeAction[] => {
    const found = diagnostics.filter(({ source }) => source === SOURCE);
    if (found.length === 0) return [];
    const fixesOf = createFixer(document);
    return found.flatMap((diagnostic) => {
      const { code } = diagnostic;
      const allow = new CodeAction(
        `Turn off \`${String(code)}\` in ${SETTINGS}`,
        CodeActionKind.QuickFix,
      );
      allow.diagnostics = [diagnostic];
      allow.command = {
        command: ALLOW_COMMAND,
        title: allow.title,
        arguments: [document.uri, code],
      };
      return [...fixesOf(diagnostic), allow];
    });
  };

  const allow = async (uri: Uri, rule: string): Promise<void> => {
    const root = await session.rootFor(uri);
    if (root === undefined) return;
    const file = join(root, SETTINGS);
    const settings = allowRule(await readText(file), rule);
    if (settings === undefined || findDocument(file)?.isDirty) {
      void window.showWarningMessage(
        `Cannot change ${file}. Add "${rule}" to "allow" in it.`,
      );
      return;
    }
    await writeFile(file, settings);
    schedule(root);
  };

  const watcher = workspace.createFileSystemWatcher(
    `**/{*.blood,package.lock,${SETTINGS}}`,
  );

  const listeners = Disposable.from(
    collection,
    errorCollection,
    commands.registerCommand(ALLOW_COMMAND, allow),
    languages.registerCodeActionsProvider(
      { language: 'blood', scheme: 'file' },
      {
        provideCodeActions: (document, _range, { diagnostics, only }) =>
          only?.contains(FIX_ALL)
            ? fixAll(document)
            : fixesFor(document, diagnostics),
      },
      { providedCodeActionKinds: [CodeActionKind.QuickFix, FIX_ALL] },
    ),
    watcher,
    languages.onDidChangeDiagnostics(({ uris }) => {
      const files = new Set(uris.map(({ fsPath }) => fsPath));
      const isKnown = [...errors.values()]
        .flat()
        .some(({ file }) => files.has(file));
      if (isKnown) showErrors();
    }),
    workspace.onDidOpenTextDocument((document) => {
      improveOpened(document);
      showErrors();
      void startProject(document);
    }),
    workspace.onDidCloseTextDocument(showErrors),
    window.tabGroups.onDidChangeTabs(showErrors),
    watcher.onDidCreate(followDisk),
    watcher.onDidChange(followDisk),
    watcher.onDidDelete((uri) => {
      forgetPath(uri);
      void followDisk(uri);
    }),
    // The watcher reports neither folders nor files outside the workspace.
    workspace.onDidDeleteFiles(({ files }) => files.forEach(forgetPath)),
    workspace.onDidRenameFiles(({ files }) =>
      files.forEach(({ oldUri }) => forgetPath(oldUri)),
    ),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIGURATION_SECTION}.server.enabled`))
        showErrors();
    }),
    workspace.onDidChangeWorkspaceFolders(({ removed }) =>
      removed.forEach(({ uri }) => forgetPath(uri)),
    ),
    workspace.onDidSaveTextDocument(async (document) => {
      const isSettings = basename(document.fileName) === SETTINGS;
      if (!isBloodFile(document) && !isSettings) return;
      const root = await session.rootFor(document.uri);
      if (isManifest(document.fileName)) await forgetMoved();
      if (root !== undefined) schedule(root);
    }),
    tasks.onDidEndTaskProcess(async ({ execution: { task }, exitCode }) => {
      const { definition } = task;
      const directory = taskDirectory(task);
      if (definition['type'] !== TASK_TYPE || !directory) return;
      const root = await findProjectRoot(directory);
      if (root === undefined) return;
      // A lint task has no matcher for its findings while lint on save is on.
      const isLint = definition['command'] === 'lint';
      // For a project in a folder below the opened one, VS Code searches for
      // each file with an error. It loses all that it has not found a third of
      // a second after the task. Later errors come from the lint after each
      // change, so one run is enough. Above the opened folder it searches for
      // nothing, and an error would stay, because no change there is reported.
      const folder = taskFolder(task)?.uri.fsPath;
      const isSearched =
        folder !== undefined && root.startsWith(`${folder}${sep}`);
      const mayMissErrors =
        Boolean(exitCode) && isSearched && !planned.has(root);
      if (isLint || mayMissErrors) schedule(root);
    }),
  );

  for (const document of workspace.textDocuments) void startProject(document);

  return new Disposable(() => {
    isDisposed = true;
    for (const root of [...timers.keys(), ...runs.keys()]) cancel(root);
    listeners.dispose();
  });
};
