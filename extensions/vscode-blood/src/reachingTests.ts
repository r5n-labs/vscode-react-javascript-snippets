import { relative, sep } from 'node:path';

import {
  commands,
  Disposable,
  ProgressLocation,
  window,
  workspace,
  type CancellationToken,
} from 'vscode';

import type { ProcessResult } from './process';
import type { BloodSession } from './session';
import { bodyAfter } from './statements';
import { findDeclarations, parseSymbols, type BloodSymbol } from './symbols';
import { readTestListing } from './testResults';
import { readSource, type Source } from './typedHoles';

const COMMAND = 'bloodTools.test.runReaching';
/** Set while the command exists, for `when` clauses. */
const IS_AVAILABLE = 'bloodTools.canRunReachingTests';
const TIMEOUT_MS = 300_000;
/** blood itself asks before it runs more tests than this for one name. */
const MANY_TESTS = 500;

/**
 * Runs tests of a project in the Test Explorer. Returns the names that the
 * explorer does not know.
 */
export type RunTestsByName = (
  root: string,
  names: readonly string[],
) => Promise<readonly string[]>;

export type Definition =
  | { readonly _tag: 'Named'; readonly name: string }
  /** Its name is made up by blood, so blood has to say it. */
  | { readonly _tag: 'Impl'; readonly header: string };

export type ReachingTests =
  | {
      readonly _tag: 'Found';
      readonly names: readonly string[];
      /** Why more tests than these can reach the definition. */
      readonly gap: string | undefined;
    }
  | { readonly _tag: 'None' }
  | { readonly _tag: 'Refused'; readonly reason: string }
  | { readonly _tag: 'Cancelled' };

const IMPL = /^(?:(?:pub|priv)[ \t]+)*impl\b/gm;
/** Attributes on a line of their own. */
const ATTRIBUTES = /^\s*(?:@[\w.]+(?:\([^()]*\))?\s*)+$/;

const lineEnd = (text: string, offset: number): number => {
  const end = text.indexOf('\n', offset);
  return end < 0 ? text.length : end;
};

/**
 * The end of a definition that no brace closes, such as a `const`. All of its
 * lines after the first are indented or start with a closing bracket.
 */
const looseEnd = (code: string, offset: number): number => {
  const next = code.slice(offset).search(/\n[^\s)\]}]/);
  const end = next < 0 ? code.length : offset + next;
  return code.slice(0, end).trimEnd().length;
};

/** Below the documentation and the attributes that an offset is in. */
const belowAttributes = ({ text, code }: Source, offset: number): number => {
  let start = text.lastIndexOf('\n', offset - 1) + 1;
  while (start < text.length) {
    const end = lineEnd(text, start);
    const isAbove =
      text.slice(start, end).trimStart().startsWith('///') ||
      ATTRIBUTES.test(code.slice(start, end));
    if (!isAbove) break;
    start = end + 1;
  }
  return Math.max(offset, start);
};

const definitionAround = (
  source: Source,
  offset: number,
): Definition | undefined => {
  const { code } = source;
  const declaration = findDeclarations(source).findLast(
    ({ start }) => start <= offset,
  );
  if (declaration) {
    const { name, body, kind, fullName } = declaration;
    // A `type` ends without a sign, so braces after it can belong to others.
    const end =
      body && kind !== 'type' ? body.end + 1 : looseEnd(code, name.end);
    if (offset <= end) return { _tag: 'Named', name: fullName };
  }
  for (const { 0: start, index } of code.matchAll(IMPL)) {
    const body = bodyAfter(code, index + start.length);
    if (!body || offset < index || offset > body.end + 1) continue;
    const header = code.slice(index, body.start - 1).replaceAll(/\s+/g, ' ');
    return { _tag: 'Impl', header: header.trim() };
  }
  return undefined;
};

/**
 * The top-level definition around an offset, with its documentation and
 * attributes. A test is none.
 */
export const definitionAt = (
  source: Source,
  offset: number,
): Definition | undefined =>
  definitionAround(source, offset) ??
  definitionAround(source, belowAttributes(source, offset));

/** blood prints the header as it is written, but can add a namespace. */
const withoutPaths = (header: string): string =>
  header.replaceAll(/\b(?:\w+\.)+/g, '').replaceAll(/\s+/g, '');

/** The name that blood gives to an `impl`, if only one in the file fits. */
export const findImplName = (
  symbols: readonly BloodSymbol[],
  file: string,
  header: string,
): string | undefined => {
  const fitting = symbols.filter(
    (symbol) =>
      symbol.kind === 'impl' &&
      symbol.file === file &&
      withoutPaths(symbol.signature) === withoutPaths(header),
  );
  return fitting.length === 1 ? fitting[0]?.name : undefined;
};

type Row = { readonly name: string; readonly why: string };

const rowsOf = (value: unknown): Row[] =>
  Array.isArray(value)
    ? value.flatMap((row: Partial<Row> | null) =>
        typeof row?.name === 'string'
          ? [{ name: row.name, why: String(row.why ?? '') }]
          : [],
      )
    : [];

/** Reads `blood test NAME --list --json`. */
export const readReachingTests = (result: ProcessResult): ReachingTests => {
  if (result._tag === 'Cancelled') return { _tag: 'Cancelled' };

  let answer: Readonly<Record<string, unknown>> | null = null;
  try {
    answer = result._tag === 'Exited' ? JSON.parse(result.stdout) : null;
  } catch {
    // The listing below explains the output.
  }
  if (!Array.isArray(answer?.['choices'])) {
    const listing = readTestListing(result);
    return {
      _tag: 'Refused',
      reason: listing._tag === 'Refused' ? listing.reason : 'unexpected answer',
    };
  }

  // blood takes a name for a folder of the project first, if there is one.
  if (answer['scope'] === 'Local') {
    return {
      _tag: 'Refused',
      reason:
        'a folder of the project has the same name, so blood would run the tests of that folder. Rename one of them',
    };
  }

  // A test with `@skip` reaches the definition too. The run then says why it
  // was skipped.
  const names = [
    ...rowsOf(answer['choices']),
    ...rowsOf(answer['exclusions']),
  ].map(({ name }) => name);
  const refusals = rowsOf(answer['refusals']);
  if (names.length > 0) {
    const gap = refusals.find(({ why }) => why.startsWith('incomplete reach'));
    return { _tag: 'Found', names: [...new Set(names)], gap: gap?.why };
  }
  const reason = refusals.find(({ why }) => why !== 'no matching tests')?.why;
  return reason === undefined ? { _tag: 'None' } : { _tag: 'Refused', reason };
};

const firstLine = (text: string): string => text.split('\n', 1)[0] ?? '';

/** Runs every test that uses the definition at the cursor, however far away. */
export const registerReachingTests = (
  session: BloodSession,
  runTests: RunTestsByName,
): Disposable => {
  const { output } = session;
  const lifetime = new AbortController();

  const ask = async (
    root: string,
    args: readonly string[],
    token: CancellationToken,
  ): Promise<ProcessResult> => {
    const cancellation = new AbortController();
    const listener = token.onCancellationRequested(() => cancellation.abort());
    try {
      return await session.run(root, args, {
        signal: AbortSignal.any([lifetime.signal, cancellation.signal]),
        timeoutMs: TIMEOUT_MS,
      });
    } finally {
      listener.dispose();
    }
  };

  const findTests = async (
    root: string,
    path: string,
    definition: Definition,
    token: CancellationToken,
  ): Promise<ReachingTests> => {
    let name = definition._tag === 'Named' ? definition.name : undefined;
    if (definition._tag === 'Impl') {
      const file = relative(root, path).split(sep).join('/');
      const args = ['map', '--kind', 'impl', '--all', '--json', file];
      const result = await ask(root, args, token);
      if (result._tag !== 'Exited') return readReachingTests(result);
      const symbols = parseSymbols(result.stdout);
      if (!symbols) return readReachingTests(result);
      name = findImplName(symbols, file, definition.header);
    }
    if (name === undefined) {
      return { _tag: 'Refused', reason: 'blood does not name this impl' };
    }
    return readReachingTests(
      await ask(root, ['test', '--list', '--json', name], token),
    );
  };

  const run = async (): Promise<void> => {
    const editor = window.activeTextEditor;
    const document = editor?.document;
    if (document?.languageId !== 'blood' || document.uri.scheme !== 'file') {
      void window.showInformationMessage(
        'Put the cursor in a function or type of a Blood file.',
      );
      return;
    }
    const definition = definitionAt(
      readSource(document.getText()),
      document.offsetAt(editor?.selection.active ?? document.positionAt(0)),
    );
    if (!definition) {
      void window.showInformationMessage(
        'There is no function or type at the cursor. A test runs with the button beside it.',
      );
      return;
    }
    const root = await session.rootFor(document.uri);
    if (root === undefined) {
      void window.showInformationMessage(
        'This file belongs to no package, so it has no tests.',
      );
      return;
    }

    const label =
      definition._tag === 'Named' ? definition.name : definition.header;
    // blood reads the saved files. Test runs of VS Code save them as well.
    const testing = workspace.getConfiguration('testing');
    if (testing.get<boolean>('saveBeforeTest', true)) {
      await workspace.saveAll(false);
    }
    const found = await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: `Looking for the tests that reach ${label}`,
        cancellable: true,
      },
      (_, token) => findTests(root, document.uri.fsPath, definition, token),
    );
    if (found._tag === 'Cancelled') return;
    if (found._tag === 'None') {
      void window.showInformationMessage(`No test reaches ${label}.`);
      return;
    }
    if (found._tag === 'Refused') {
      output.warn(`Tests that reach ${label}: ${found.reason}`);
      void window.showWarningMessage(
        `Cannot find the tests that reach ${label}: ${firstLine(found.reason)}`,
      );
      return;
    }

    const { names, gap } = found;
    if (names.length > MANY_TESTS) {
      const answer = await window.showWarningMessage(
        `${names.length} tests reach ${label}.`,
        { modal: true },
        'Run All',
      );
      if (answer !== 'Run All') return;
    }
    if (gap !== undefined) {
      output.warn(`Tests that reach ${label}: ${gap}`);
      void window.showWarningMessage(
        `The project has errors, so more tests can reach ${label} than the ${names.length} that run now.`,
      );
    }
    const unknown = await runTests(root, names);
    if (unknown.length > 0) {
      output.warn(`Not in the Test Explorer: ${unknown.join(', ')}`);
      void window.showWarningMessage(
        `${unknown.length} of ${names.length} tests that reach ${label} did not run, because the Test Explorer does not know them.`,
      );
    }
  };

  void commands.executeCommand('setContext', IS_AVAILABLE, true);
  return Disposable.from(commands.registerCommand(COMMAND, run), {
    dispose: () => {
      lifetime.abort();
      void commands.executeCommand('setContext', IS_AVAILABLE, false);
    },
  });
};
