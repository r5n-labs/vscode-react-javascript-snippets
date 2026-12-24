import { join } from 'node:path';

import {
  Diagnostic,
  DiagnosticRelatedInformation,
  DiagnosticTag,
  Location,
  Position,
  Range,
  Uri,
  workspace,
  type TextDocument,
} from 'vscode';

import { explainNumber } from './generate';
import { explain, narrow, UNNECESSARY, type Note } from './problems';
import { toUtf16Column } from './testResults';
import { readSource, type Source } from './typedHoles';

/** The source name of errors, whether they come from the server or not. */
export const ERROR_SOURCE = 'blood';

/** The ranges of blood itself, and the version of the text that it checked. */
const originals = new WeakMap<
  Diagnostic,
  { readonly range: Range; readonly version: number }
>();

/** What blood marked, before it was made more exact, unless the text changed. */
export const originalRange = (
  diagnostic: Diagnostic,
  { version }: TextDocument,
): Range | undefined => {
  const original = originals.get(diagnostic);
  return original?.version === version ? original.range : undefined;
};

/** Records what an error is about in the present text of a document. */
export const keepRange = (
  diagnostic: Diagnostic,
  { version }: TextDocument,
  range: Range,
): void => {
  originals.set(diagnostic, { range, version });
};

const openDocument = (uri: Uri): TextDocument | undefined =>
  workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );

/** Notes with a place, such as where a value was moved. */
export const placeNotes = (
  root: string,
  notes: readonly Note[],
): DiagnosticRelatedInformation[] =>
  notes.map(({ text, file, line, column }) => {
    const uri = Uri.file(join(root, file));
    const lineText = openDocument(uri)?.getText().split('\n')[line];
    const start = new Position(
      line,
      lineText === undefined ? column : toUtf16Column(lineText, column),
    );
    return new DiagnosticRelatedInformation(new Location(uri, start), text);
  });

const improve = (
  root: string,
  diagnostic: Diagnostic,
  document: TextDocument | undefined,
  source: Source | undefined,
  version: number | undefined,
): Diagnostic => {
  const code = String(diagnostic.code ?? '');
  const { message, notes } = explain(code, diagnostic.message);
  const range = ((): Range => {
    if (!document || !source) return diagnostic.range;
    const { start, end } = narrow(code, message, source, {
      start: document.offsetAt(diagnostic.range.start),
      end: document.offsetAt(diagnostic.range.end),
    });
    return new Range(document.positionAt(start), document.positionAt(end));
  })();

  const number =
    document &&
    source &&
    explainNumber(source, {
      code,
      message,
      range: {
        start: document.offsetAt(range.start),
        end: document.offsetAt(range.end),
      },
    });

  const improved = new Diagnostic(
    range,
    number ?? message,
    diagnostic.severity,
  );
  improved.source = diagnostic.source ?? ERROR_SOURCE;
  if (diagnostic.code !== undefined) improved.code = diagnostic.code;
  improved.tags = [
    ...(diagnostic.tags ?? []),
    ...(UNNECESSARY.has(code) ? [DiagnosticTag.Unnecessary] : []),
  ];
  improved.relatedInformation = [
    ...(diagnostic.relatedInformation ?? []),
    ...placeNotes(root, notes),
  ];
  if (version !== undefined) {
    originals.set(improved, { range: diagnostic.range, version });
  }
  return improved;
};

/**
 * Makes the errors of `blood lsp` easier to read and to act on.
 *
 * Errors come long after a change, when the document can have a newer version
 * than the one that they name. Without that version there are no quick fixes,
 * because their place would be a guess.
 */
export const improveDiagnostics = (
  root: string,
  uri: Uri,
  diagnostics: readonly Diagnostic[],
  version?: number,
): Diagnostic[] => {
  if (diagnostics.length === 0) return [];
  const document = openDocument(uri);
  const source = document && readSource(document.getText());
  return diagnostics.map((diagnostic) =>
    improve(root, diagnostic, document, source, version),
  );
};
