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

import { readSettings } from './config';
import { allowRule, fixesForLint, type Fix, type FixEdit } from './fixes';
import {
  indexDeclarations,
  moveRange,
  parseLintReport,
  scanQualifiedDeclarations,
  spanRange,
  type LintFinding,
  type LintSeverity,
  type NamedDeclaration,
  type TextRange,
} from './lintFindings';
import {
  focusLint,
  parseCheckErrors,
  parseManifestError,
  UNNECESSARY,
  type ProjectError,
} from './problems';
import type { ProcessResult } from './process';
import { toAction, toEdit } from './quickFixes';
import { findProjectRoot } from './roots';
import { ERROR_SOURCE } from './serverDiagnostics';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import {
  findProjectFiles,
  isBloodFile,
  isManifest,
  TASK_TYPE,
  taskDirectory,
} from './tasks';
import { toUtf16Column } from './testResults';
import { readSource, type Source } from './typedHoles';

const COLLECTION = 'blood-lint';
const SOURCE = 'blood lint';
const SETTINGS = 'blood-lint.json';
const ALLOW_COMMAND = 'bloodTools.lint.allowRule';
const FIX_ALL = CodeActionKind.SourceFixAll.append('blood');
const DEBOUNCE_MS = 300;
// A lint that hangs would hold up every other command for the project.
const TIMEOUT_MS = 5 * 60_000;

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

/** What was published for a file, and the text that it is about. */
type PublishedFile = {
  readonly root: string;
  readonly text: string;
  readonly findings: readonly {
    readonly finding: LintFinding;
    /** All that blood marked. */
    readonly range: TextRange;
    readonly diagnostic: Diagnostic;
  }[];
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

const readNow = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

const findDocument = (file: string): TextDocument | undefined =>
  workspace.textDocuments.find(({ uri }) => uri.fsPath === file);

/** The server reports nothing for these files. */
const isInManifest = ({ code }: ProjectError): boolean =>
  code === 'manifest' || code === 'lint_settings';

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

const followEdits = async (
  placed: readonly PlacedFinding[],
): Promise<readonly PlacedFinding[]> => {
  const edited = new Map(
    workspace.textDocuments
      .filter((document) => document.isDirty && isBloodFile(document))
      .map((document) => [document.uri.fsPath, document] as const),
  );
  if (edited.size === 0) return placed;

  const texts = await readTexts(edited.keys());
  return placed.flatMap((item) => {
    const document = edited.get(item.file);
    const saved = texts.get(item.file);
    if (!document || saved === undefined) return [item];
    const range = moveRange(item.range, saved, document.getText());
    return range ? [{ ...item, range }] : [];
  });
};

/**
 * Runs `blood lint` for a project after a save and publishes its findings.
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
): Disposable => {
  const { output } = session;
  const collection = languages.createDiagnosticCollection(COLLECTION);
  const timers = new Map<string, NodeJS.Timeout>();
  const runs = new Map<string, AbortController>();
  const published = new Map<string, PublishedFile>();
  const errorCollection = languages.createDiagnosticCollection('blood-errors');
  /** Errors of the last run, by project. */
  const errors = new Map<string, readonly ProjectError[]>();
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
      const kept = found.filter(({ file }) => !isInside(resolve(root, file)));
      errors.set(root, kept);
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
    const byFile = Map.groupBy(placed, ({ file }) => file);
    const saved = await readTexts(byFile.keys());
    if (signal.aborted) return;
    forget((file, owner) => owner === root && !byFile.has(file));
    for (const [file, items] of byFile) {
      const text = findDocument(file)?.getText() ?? saved.get(file) ?? '';
      const source = readSource(text);
      const starts = lineStarts(text);
      const findings = items.map((item) => ({
        finding: item.finding,
        range: item.range,
        diagnostic: toDiagnostic(item, source, starts),
      }));
      collection.set(
        Uri.file(file),
        findings.map(({ diagnostic }) => diagnostic),
      );
      published.set(file, { root, text, findings });
    }
  };

  /** The server shows the errors of open files, so these are the others. */
  const showErrors = (): void => {
    errorCollection.clear();
    const { serverEnabled } = readSettings();
    for (const [root, found] of errors) {
      const closed = Map.groupBy(found, ({ file }) => resolve(root, file));
      for (const [file, inFile] of closed) {
        const isShown =
          serverEnabled && findDocument(file) && !inFile.some(isInManifest);
        if (isShown) continue;
        const lines = (readNow(file) ?? '').split('\n');
        errorCollection.set(
          Uri.file(file),
          inFile.map(({ code, message, line, column }) => {
            const text = lines[line] ?? '';
            const start = toUtf16Column(text, column);
            const word = /^(?:[\w.]+|"[^"]*"|\S)/.exec(text.slice(start))?.[0];
            const diagnostic = new Diagnostic(
              new Range(line, start, line, start + (word?.length ?? 1)),
              message,
              DiagnosticSeverity.Error,
            );
            diagnostic.source = ERROR_SOURCE;
            diagnostic.code = code;
            return diagnostic;
          }),
        );
      }
    }
  };

  /** Without an answer the last findings stay: the next save tries again. */
  const readFindings = (
    root: string,
    result: ProcessResult,
  ): readonly LintFinding[] | undefined => {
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
      const inManifest = parseManifestError(report.reason, readNow);
      errors.set(root, [
        ...(inManifest ? [inManifest] : []),
        ...parseCheckErrors(report.errors),
      ]);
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

    const findings = readFindings(root, result);
    showErrors();
    if (!findings) return;
    const [spans, names] = await Promise.all([
      placeSpans(root, findings),
      placeNames(root, findings),
    ]);
    const placed = await followEdits([...spans.placed, ...names.placed]);
    // A newer save makes this result outdated.
    if (signal.aborted) return;

    for (const reason of [...spans.skipped, ...names.skipped]) {
      output.info(`blood lint cannot place a finding: ${reason}`);
    }
    await publish(root, placed, signal);
  };

  const cancel = (root: string): void => {
    clearTimeout(timers.get(root));
    timers.delete(root);
    runs.get(root)?.abort();
    runs.delete(root);
  };

  const schedule = (root: string): void => {
    // Finding the root takes time, in which the session can end.
    if (isDisposed) return;
    cancel(root);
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
      }, DEBOUNCE_MS),
    );
  };

  /** The present findings of a document, moved along with later edits. */
  const findingsIn = (
    document: TextDocument,
  ): {
    readonly fixes: readonly Fix[];
    readonly diagnostic: Diagnostic;
    readonly range: Range;
  }[] => {
    const file = published.get(document.uri.fsPath);
    if (!file) return [];
    const text = document.getText();
    const source = readSource(text);
    const starts = lineStarts(text);
    return file.findings.flatMap(({ finding, range, diagnostic }) => {
      const moved = moveRange(range, file.text, text);
      if (!moved) return [];
      const marked = toOffsets(starts, moved);
      const focused = focusLint(finding, source, marked);
      const fixes = fixesForLint(source, finding, marked, focused);
      return [{ fixes, diagnostic, range: toRange(starts, focused) }];
    });
  };

  const actionsFor = (
    document: TextDocument,
    diagnostics: readonly Diagnostic[],
    isFixAll: boolean,
  ): CodeAction[] => {
    const found = findingsIn(document);
    if (isFixAll) {
      const edits: FixEdit[] = [];
      for (const fix of found.flatMap(({ fixes }) => fixes)) {
        const isFree = fix.edits.every(({ start, end }) =>
          edits.every((edit) => end < edit.start || edit.end < start),
        );
        if (fix.isPreferred && isFree) edits.push(...fix.edits);
      }
      if (edits.length === 0) return [];
      const action = new CodeAction('Fix all lint findings', FIX_ALL);
      action.edit = toEdit(document, { edits });
      return [action];
    }
    return diagnostics.flatMap((diagnostic) => {
      const { code, message, source } = diagnostic;
      if (source !== SOURCE) return [];
      const same = found.find(
        ({ diagnostic: own, range }) =>
          own.code === code &&
          own.message === message &&
          range.start.isEqual(diagnostic.range.start),
      );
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
      return [
        ...(same?.fixes ?? []).map((fix) =>
          toAction(document, diagnostic, fix),
        ),
        allow,
      ];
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
    '**/*.blood',
    true,
    true,
    false,
  );

  const listeners = Disposable.from(
    collection,
    errorCollection,
    commands.registerCommand(ALLOW_COMMAND, allow),
    languages.registerCodeActionsProvider(
      { language: 'blood', scheme: 'file' },
      {
        provideCodeActions: (document, _range, { diagnostics, only }) =>
          actionsFor(document, diagnostics, only?.contains(FIX_ALL) === true),
      },
      { providedCodeActionKinds: [CodeActionKind.QuickFix, FIX_ALL] },
    ),
    watcher,
    workspace.onDidOpenTextDocument(showErrors),
    workspace.onDidCloseTextDocument(showErrors),
    watcher.onDidDelete(forgetPath),
    // The watcher reports neither folders nor files outside the workspace.
    workspace.onDidDeleteFiles(({ files }) => files.forEach(forgetPath)),
    workspace.onDidRenameFiles(({ files }) =>
      files.forEach(({ oldUri }) => forgetPath(oldUri)),
    ),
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
    // A lint task has no matcher for its findings while lint on save is on.
    tasks.onDidEndTaskProcess(async ({ execution: { task } }) => {
      const { type, command } = task.definition;
      if (type !== TASK_TYPE || command !== 'lint') return;
      const directory = taskDirectory(task);
      const root = directory && (await findProjectRoot(directory));
      if (root) schedule(root);
    }),
  );

  return new Disposable(() => {
    isDisposed = true;
    for (const root of [...timers.keys(), ...runs.keys()]) cancel(root);
    listeners.dispose();
  });
};
