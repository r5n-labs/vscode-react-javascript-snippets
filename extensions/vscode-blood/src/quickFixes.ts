import {
  CodeAction,
  CodeActionKind,
  languages,
  Range,
  WorkspaceEdit,
  type Diagnostic,
  type Disposable,
  type TextDocument,
} from 'vscode';

import { fixesForError, type Fix } from './fixes';
import { ERROR_SOURCE, originalRange } from './serverDiagnostics';
import type { ServerOffers } from './serverHooks';
import { readSource } from './typedHoles';
import { namespaceAt } from './typeText';

export const toEdit = (
  document: TextDocument,
  { edits }: Pick<Fix, 'edits'>,
): WorkspaceEdit => {
  const edit = new WorkspaceEdit();
  for (const { start, end, text } of edits) {
    const range = new Range(
      document.positionAt(start),
      document.positionAt(end),
    );
    edit.replace(document.uri, range, text);
  }
  return edit;
};

export const toAction = (
  document: TextDocument,
  diagnostic: Diagnostic,
  fix: Fix,
): CodeAction => {
  const action = new CodeAction(fix.title, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.edit = toEdit(document, fix);
  if (fix.isPreferred) action.isPreferred = true;
  return action;
};

/** Quick fixes for compiler errors. Those for lint findings are in `lint.ts`. */
export const registerQuickFixes = (offers: ServerOffers): Disposable =>
  languages.registerCodeActionsProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideCodeActions: (document, _range, { diagnostics }) => {
        const errors = diagnostics.filter(
          ({ source }) => source === ERROR_SOURCE,
        );
        if (errors.length === 0) return [];
        if (offers(document, 'codeActionProvider')) return [];
        const source = readSource(document.getText());
        return errors.flatMap((diagnostic) => {
          const original = originalRange(diagnostic, document);
          if (!original) return [];
          const range = {
            start: document.offsetAt(original.start),
            end: document.offsetAt(original.end),
          };
          const related = (diagnostic.relatedInformation ?? [])
            .filter(
              ({ location }) =>
                location.uri.toString() === document.uri.toString(),
            )
            .map(({ location }) => document.offsetAt(location.range.start));
          return fixesForError(source, {
            code: String(diagnostic.code ?? ''),
            message: diagnostic.message,
            range,
            namespace: namespaceAt(source.code, range.start),
            related,
          }).map((fix) => toAction(document, diagnostic, fix));
        });
      },
    },
    { providedCodeActionKinds: [CodeActionKind.QuickFix] },
  );
