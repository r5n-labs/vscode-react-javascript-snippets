import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

import {
  Diagnostic,
  DiagnosticSeverity,
  Disposable,
  languages,
  Range,
  tasks,
  Uri,
  workspace,
} from 'vscode';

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
import type { ProcessResult } from './process';
import { findProjectRoot } from './roots';
import { databaseFolder } from './serverMessages';
import type { BloodSession } from './session';
import {
  findProjectFiles,
  isBloodFile,
  isManifest,
  TASK_TYPE,
  taskDirectory,
} from './tasks';

const COLLECTION = 'blood-lint';
const SOURCE = 'blood lint';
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

const toDiagnostic = ({ finding, range }: PlacedFinding): Diagnostic => {
  const { message, rule, severity, suggestion } = finding;
  const diagnostic = new Diagnostic(
    new Range(
      range.startLine,
      range.startColumn,
      range.endLine,
      range.endColumn,
    ),
    suggestion === undefined ? message : `${message}\nhelp: ${suggestion}`,
    SEVERITIES[severity],
  );
  diagnostic.source = SOURCE;
  diagnostic.code = rule;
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
  /** Which project published the findings of a file. */
  const published = new Map<string, string>();
  const scans = new Map<string, ReadonlyMap<string, ScannedFile>>();
  let isDisposed = false;

  const forget = (
    isForgotten: (file: string, root: string) => boolean,
  ): void => {
    for (const [file, root] of published) {
      if (!isForgotten(file, root)) continue;
      collection.delete(Uri.file(file));
      published.delete(file);
    }
  };

  /** Also covers folders: deleting one reports only the folder itself. */
  const forgetPath = ({ fsPath }: Uri): void =>
    forget((file) => file === fsPath || file.startsWith(`${fsPath}${sep}`));

  /** A manifest decides which project a file belongs to. */
  const forgetMoved = async (): Promise<void> => {
    const entries = await Promise.all(
      Array.from(published, async ([file, owner]) => ({
        file,
        hasMoved: (await findProjectRoot(dirname(file))) !== owner,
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

  const publish = (root: string, placed: readonly PlacedFinding[]): void => {
    const byFile = new Map<string, Diagnostic[]>();
    for (const item of placed) {
      const diagnostics = byFile.get(item.file) ?? [];
      byFile.set(item.file, diagnostics);
      diagnostics.push(toDiagnostic(item));
    }
    forget((file, owner) => owner === root && !byFile.has(file));
    for (const [file, diagnostics] of byFile) {
      collection.set(Uri.file(file), diagnostics);
      published.set(file, root);
    }
  };

  /** Failures end up in the log only: the next save tries again. */
  const readFindings = (
    root: string,
    result: ProcessResult,
  ): readonly LintFinding[] => {
    if (result._tag !== 'Exited') {
      output.warn(
        `blood lint did not finish in ${root}: ${
          result._tag === 'SpawnFailed' ? result.message : result._tag
        }`,
      );
      return [];
    }
    // Exit code 1 means warnings as well as errors, so only the output counts.
    const report = parseLintReport(result.stdout);
    if (report._tag === 'Linted') return report.findings;
    if (report._tag === 'Refused') {
      output.info(`blood lint skipped ${root}: ${report.reason}`);
      return [];
    }
    output.warn(
      `blood lint exited with status ${result.code} in ${root} and ${report.reason}. ${result.stderr.trim()}`,
    );
    return [];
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
    publish(root, placed);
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

  const watcher = workspace.createFileSystemWatcher(
    '**/*.blood',
    true,
    true,
    false,
  );

  const listeners = Disposable.from(
    collection,
    watcher,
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
      if (!isBloodFile(document)) return;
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
