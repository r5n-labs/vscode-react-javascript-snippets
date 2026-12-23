/**
 * Fixes that run `blood pkg`: they lock or fetch the packages of a project that
 * Blood refuses to read, and add one of Blood's own packages. These commands can
 * download, so each one starts with a click.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  CodeAction,
  CodeActionKind,
  commands,
  Disposable,
  languages,
  ProgressLocation,
  Uri,
  window,
  workspace,
  type Diagnostic,
  type TextDocument,
} from 'vscode';

import {
  findMembers,
  findPackages,
  parseObject,
  readDependencies,
  topLevel,
  type OfficialPackages,
} from './manifestCompletion';
import type { ProjectError } from './problems';
import { runProcess } from './process';
import { maskLiterals } from './scan';
import { ERROR_SOURCE } from './serverDiagnostics';
import { isManifest } from './serverMessages';
import type { BloodSession } from './session';
import { closingBracket } from './statements';

const REPAIR_COMMAND = 'bloodTools.package.repair';
const ADD_COMMAND = 'bloodTools.package.add';
const TIMEOUT_MS = 15 * 60_000;

type RepairCommand = 'lock' | 'fetch' | 'update';

/** Why Blood refuses to read a project, and the command that helps. */
export type PackageProblem = {
  readonly command: RepairCommand;
  readonly reason: string;
  /** The package that the message names. */
  readonly dependency: string | undefined;
};

const REPAIR_TITLES: Readonly<Record<RepairCommand, string>> = {
  lock: 'Lock Packages',
  fetch: 'Fetch Packages',
  update: 'Update Packages',
};

/** Reads a refusal of the compiler that a `blood pkg` command can solve. */
export const readPackageProblem = (
  message: string,
): PackageProblem | undefined => {
  const text = /\bpackage\.lock: (.+)$/s.exec(message)?.[1]?.trim();
  if (text === undefined) return undefined;
  const [, name, edge = ''] =
    /^`([\w.]+)` exceeds its package\.blood edge: (.+)$/s.exec(text) ?? [];
  const advice = /\b(?:run|needs) blood pkg (lock|fetch|update)\b/.exec(text);
  const command = advice?.[1] as RepairCommand | undefined;

  if (name !== undefined) {
    const problem = { command: command ?? 'lock', dependency: name } as const;
    if (command === 'update') {
      return {
        ...problem,
        reason: `\`${name}\` is locked for another version of Blood`,
      };
    }
    if (edge === 'the dep has no locked entry') {
      return { ...problem, reason: `\`${name}\` is not in package.lock yet` };
    }
    if (/^the (?:(?:ref|rev|commit|hash) pin|url|path)$/.test(edge)) {
      return {
        ...problem,
        reason: `package.lock has another \`${name}\` than the manifest`,
      };
    }
    // Usually its `Dep` was removed by hand.
    return edge.startsWith('transitive dep ')
      ? {
          ...problem,
          reason: `package.lock has \`${name}\`, but no \`Dep\` or \`Grant\` allows it`,
        }
      : undefined;
  }
  if (command === undefined) return undefined;
  if (text.startsWith('external dependency needs')) {
    return {
      command,
      reason: 'A dependency is not in package.lock yet',
      dependency: undefined,
    };
  }
  const missing = /provenance receipt for ([\w.]+)/.exec(text)?.[1];
  return {
    command,
    reason:
      missing === undefined
        ? text.replace(/[;,]? run blood pkg \w+.*$/s, '')
        : `The locked package \`${missing}\` is not on this computer`,
    dependency: missing,
  };
};

const readText = (file: string): Promise<string | undefined> =>
  readFile(file, 'utf8').catch(() => undefined);

const rootManifest = async (
  root: string,
): Promise<{ readonly file: string; readonly text: string } | undefined> => {
  for (const name of ['workspace.blood', 'package.blood']) {
    const file = join(root, name);
    const text = await readText(file);
    if (text !== undefined) return { file, text };
  }
  return undefined;
};

/** Places a refusal at the `Dep` that it is about, to show it as an error. */
export const findPackageProblem = async (
  message: string,
  root: string,
): Promise<ProjectError | undefined> => {
  const problem = readPackageProblem(message);
  if (!problem) return undefined;
  const { command, reason, dependency } = problem;
  const error = {
    code: 'manifest',
    message: `${reason}, so Blood cannot read this project. Run \`blood pkg ${command}\`.`,
  };
  const folders = new Set([
    root,
    ...(await findMembers(root)).map(({ folder }) => folder),
  ]);
  for (const folder of folders) {
    const file = join(folder, 'package.blood');
    const text = await readText(file);
    if (text === undefined) continue;
    const found = readDependencies(text).find(({ name, source }) =>
      dependency === undefined
        ? source === 'Blood' || source === 'Git'
        : name === dependency,
    );
    if (!found) continue;
    // The place includes the quote, and columns count Unicode scalars.
    const before = text.slice(0, found.start - 1).split('\n');
    return {
      ...error,
      file,
      line: before.length - 1,
      column: [...(before.at(-1) ?? '')].length,
    };
  }
  const manifest = await rootManifest(root);
  return manifest && { ...error, file: manifest.file, line: 0, column: 0 };
};

/** The package that the name at an offset would come from, such as `csv`. */
export const packageOfName = (
  text: string,
  offset: number,
  official: ReadonlyMap<string, string>,
): string | undefined => {
  const before = /(?:\w+\.)*$/.exec(text.slice(0, offset).slice(-300));
  const start = offset - (before?.[0].length ?? 0);
  const path = /^\w+(?:\.\w+)*/.exec(text.slice(start))?.[0].split('.') ?? [];
  // A name on its own is more likely a variable that does not exist.
  for (let length = path.length - 1; length > 0; length -= 1) {
    const name = path.slice(0, length).join('.');
    if (official.has(name)) return name;
  }
  return undefined;
};

/** Adds `Grant` values to the manifest at the root of a project. */
export const insertGrants = (
  text: string,
  grants: readonly string[],
): string | undefined => {
  const code = maskLiterals(text);
  const open = /\b(?:Package|Workspace)\s*\{/.exec(code);
  if (!open) return undefined;
  const start = open.index + open[0].length;
  const end = closingBracket(code, start - 1);
  if (end === undefined) return undefined;

  const put = (from: number, to: number, added: string): string => {
    const at = from + code.slice(from, to).trimEnd().length;
    const rest = code.slice(at, to).includes('\n')
      ? text.slice(at)
      : `\n${text.slice(at).trimStart()}`;
    return text.slice(0, at) + added + rest;
  };
  const lines = grants.map((grant) => `\n        ${grant}`).join('');
  const field = /\bgrants\s*:\s*#/.exec(topLevel(code, { start, end }));
  if (!field) return put(start, end, `\n    grants: [${lines}\n    ]`);
  const list = start + field.index + field[0].length - 1;
  const close = closingBracket(code, list);
  return close === undefined ? undefined : put(list + 1, close, lines);
};

/** What a package asks for beyond the defaults. */
export type Approval = {
  /** The names that ask, each with what it wants. */
  readonly requests: readonly string[];
  /** Arguments for `blood pkg add` that allow it for the package itself. */
  readonly flags: readonly string[];
  /** `Grant` values that allow it for the packages behind it. */
  readonly grants: readonly string[];
};

export const readApproval = (
  answer: Readonly<Record<string, unknown>>,
): Approval | undefined => {
  if (answer['code'] !== 'authority_required') return undefined;
  const { required } = answer;
  if (!Array.isArray(required) || required.length === 0) return undefined;
  const requests: string[] = [];
  const flags: string[] = [];
  const grants: string[] = [];
  for (const entry of required as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const {
      name,
      direct,
      snippet,
      caps,
      allow_ffi: usesC,
      cli_flags: allowing,
    } = entry as Readonly<Record<string, unknown>>;
    if (typeof name !== 'string' || typeof snippet !== 'string') {
      return undefined;
    }
    const wanted = [
      ...(Array.isArray(caps) ? caps.map((cap) => `.${String(cap)}`) : []),
      ...(usesC === true ? ['C code'] : []),
    ];
    requests.push(`${name}: ${wanted.join(', ')}`);
    if (direct !== true) grants.push(snippet);
    else if (typeof allowing === 'string') flags.push(...allowing.split(/\s+/));
    else return undefined;
  }
  return { requests, flags, grants };
};

type PackageAnswer =
  | { readonly _tag: 'Done' }
  | {
      readonly _tag: 'Refused';
      readonly message: string;
      readonly answer: Readonly<Record<string, unknown>>;
    }
  | { readonly _tag: 'Failed'; readonly message: string }
  | { readonly _tag: 'Cancelled' };

const isTestFile = (path: string): boolean =>
  /(?:(?:^|[\\/_])tests|_spec)\.blood$/.test(path);

const findPackageFolder = async (
  file: string,
  root: string,
): Promise<string | undefined> => {
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    if ((await readText(join(folder, 'package.blood'))) !== undefined) {
      return folder;
    }
    if (folder === root || folder === dirname(folder)) return undefined;
  }
};

/** `blood pkg` reads and changes the files on disk. */
const saveManifests = async (): Promise<boolean> => {
  const saved = await Promise.all(
    workspace.textDocuments
      .filter(({ isDirty, uri }) => isDirty && isManifest(uri.fsPath))
      .map((document) => document.save()),
  );
  return saved.every(Boolean);
};

const allow = async (
  name: string,
  { requests, grants }: Approval,
): Promise<boolean> => {
  const choice = await window.showWarningMessage(
    `${name} asks for more than Blood allows a new package.`,
    {
      modal: true,
      detail: [
        ...requests,
        grants.length > 0
          ? '\nBlood Lang Tools writes this into the manifests.'
          : '\nBlood writes this into the manifest.',
      ].join('\n'),
    },
    'Allow and Add',
  );
  return choice !== undefined;
};

/** The `Dep` that adds one of Blood's own packages to a project. */
const ownerOf = async (
  root: string,
  name: string,
): Promise<
  { readonly folder: string; readonly isForTests: boolean } | undefined
> => {
  const folders = [
    root,
    ...(await findMembers(root)).map(({ folder }) => folder),
  ];
  for (const folder of folders) {
    const text = await readText(join(folder, 'package.blood'));
    const found = readDependencies(text ?? '').find(
      (dependency) => dependency.name === name && dependency.source === 'Blood',
    );
    if (found) return { folder, isForTests: found.isForTests };
  }
  return undefined;
};

const actionFor = (
  title: string,
  diagnostic: Diagnostic,
  command: string,
  input: readonly unknown[],
): CodeAction => {
  const action = new CodeAction(title, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.command = { command, title, arguments: [...input] };
  return action;
};

export type ManifestFixes = {
  readonly dispose: () => void;
  /** Offers the command that a refusal asks for, once per project. */
  readonly offerRepair: (root: string, message: string) => void;
};

/** `onChanged` is called after a command has changed the packages. */
export const registerManifestFixes = (
  session: Pick<BloodSession, 'binary' | 'output' | 'rootFor'>,
  official: OfficialPackages,
  onChanged: (root: string) => void,
): ManifestFixes => {
  const { binary, output, rootFor } = session;
  const offered = new Set<string>();

  const run = (
    folder: string,
    title: string,
    args: readonly string[],
  ): Promise<PackageAnswer> =>
    Promise.resolve(
      window.withProgress(
        { location: ProgressLocation.Notification, title, cancellable: true },
        async (_progress, token) => {
          const abort = new AbortController();
          const listener = token.onCancellationRequested(() => abort.abort());
          output.info(`blood pkg ${args.join(' ')} (in ${folder})`);
          // `blood pkg` opens no store, so a download need not hold up the
          // other commands for the project.
          const result = await runProcess(
            binary.path,
            ['pkg', ...args, '--json'],
            { cwd: folder, signal: abort.signal, timeoutMs: TIMEOUT_MS },
          );
          listener.dispose();
          if (result._tag === 'Cancelled') return result;
          if (result._tag !== 'Exited') {
            const message =
              result._tag === 'TimedOut' ? 'it took too long' : result.message;
            return { _tag: 'Failed', message } as const;
          }
          const answer = parseObject(result.stdout);
          if (answer?.['ok'] === true) return { _tag: 'Done' } as const;
          const error = answer?.['error'];
          const message =
            typeof error === 'string' ? error : result.stderr.trim();
          return answer
            ? ({ _tag: 'Refused', message, answer } as const)
            : ({ _tag: 'Failed', message } as const);
        },
      ),
    );

  const report = async (what: string, message: string): Promise<void> => {
    output.error(`${what}: ${message}`);
    const [, cap, name] =
      /\bCapEscalation: (\w+) in ([\w.]+)/.exec(message) ?? [];
    const reason =
      name === undefined
        ? (message.split('\n')[0] ?? '')
        : `${name} asks for ${cap}, which its Dep or Grant does not allow`;
    const show = 'Show Output';
    const choice = await window.showErrorMessage(`${what}: ${reason}`, show);
    if (choice === show) output.show();
  };

  const rootOf = async (folder: string): Promise<string> =>
    (await rootFor(Uri.file(join(folder, 'package.blood')))) ?? folder;

  const finish = (root: string): void => {
    for (const command of Object.keys(REPAIR_TITLES)) {
      offered.delete(`${command} ${root}`);
    }
    onChanged(root);
  };

  const add = async (
    folder: string,
    name: string,
    isForTests: boolean,
  ): Promise<void> => {
    const failure = `Blood cannot add ${name}`;
    const root = await rootOf(folder);
    if (!(await saveManifests())) {
      return report(failure, 'a manifest could not be saved');
    }
    const args = ['add', name, ...(isForTests ? ['--test'] : [])];
    const title = `Adding the package ${name}`;
    const first = await run(folder, title, args);
    if (first._tag === 'Cancelled') return undefined;
    if (first._tag === 'Done') return finish(root);
    const approval =
      first._tag === 'Refused' ? readApproval(first.answer) : undefined;
    if (!approval) return report(failure, first.message);
    if (!(await allow(name, approval))) return undefined;

    // `blood pkg add` checks the grants but does not write them.
    const manifest =
      approval.grants.length > 0 ? await rootManifest(root) : undefined;
    const granted = manifest && insertGrants(manifest.text, approval.grants);
    if (approval.grants.length > 0 && granted === undefined) {
      return report(failure, `write ${approval.grants.join(', ')} yourself`);
    }
    if (manifest && granted !== undefined) {
      await writeFile(manifest.file, granted);
    }
    const second = await run(folder, title, [...args, ...approval.flags]);
    if (second._tag === 'Done') return finish(root);
    if (manifest && (await readText(manifest.file)) === granted) {
      await writeFile(manifest.file, manifest.text);
    }
    return second._tag === 'Cancelled'
      ? undefined
      : report(failure, second.message);
  };

  const repair = async (
    root: string,
    command: RepairCommand,
  ): Promise<void> => {
    const failure = `Blood cannot ${command} the packages`;
    if (!(await saveManifests())) {
      return report(failure, 'a manifest could not be saved');
    }
    const title = `Running blood pkg ${command}`;
    const result = await run(root, title, [command]);
    if (result._tag === 'Cancelled') return undefined;
    if (result._tag === 'Done') return finish(root);

    // One of Blood's own packages that a `Dep` does not allow enough: adding it
    // again asks for the rest.
    const name = /\bCapEscalation: \w+ in ([\w.]+)/.exec(result.message)?.[1];
    const owner = name === undefined ? undefined : await ownerOf(root, name);
    return owner && name !== undefined
      ? add(owner.folder, name, owner.isForTests)
      : report(failure, result.message);
  };

  /** A command has nobody who would handle its error. */
  const logged =
    <Input extends readonly unknown[]>(
      action: (...input: Input) => Promise<void>,
    ) =>
    (...input: Input): Promise<void> =>
      action(...input).catch((error: unknown) =>
        output.error(`blood pkg: ${String(error)}`),
      );

  const offerRepair = async (root: string, message: string): Promise<void> => {
    const problem = readPackageProblem(message);
    if (!problem) return;
    const { command, reason } = problem;
    const key = `${command} ${root}`;
    if (offered.has(key)) return;
    offered.add(key);
    const title = REPAIR_TITLES[command];
    const choice = await window.showWarningMessage(
      `${reason}, so Blood cannot read this project. \`blood pkg ${command}\` can solve this and may download packages.`,
      title,
    );
    if (choice === title) await repair(root, command);
  };

  const repairsFor = async (
    document: TextDocument,
    diagnostics: readonly Diagnostic[],
  ): Promise<CodeAction[]> => {
    const root = await rootFor(document.uri);
    return diagnostics.flatMap((diagnostic) => {
      const command = /`blood pkg (lock|fetch|update)`/.exec(
        diagnostic.message,
      )?.[1];
      return root === undefined || command === undefined
        ? []
        : [
            actionFor(
              `Run \`blood pkg ${command}\``,
              diagnostic,
              REPAIR_COMMAND,
              [root, command],
            ),
          ];
    });
  };

  const additionsFor = async (
    document: TextDocument,
    diagnostics: readonly Diagnostic[],
  ): Promise<CodeAction[]> => {
    const root = await rootFor(document.uri);
    const folder = root && (await findPackageFolder(document.uri.fsPath, root));
    if (root === undefined || !folder) return [];
    const names = await official();
    const text = document.getText();
    const wanted = diagnostics.flatMap((diagnostic) => {
      const offset = document.offsetAt(diagnostic.range.start);
      const name = packageOfName(text, offset, names);
      return name === undefined ? [] : [{ name, diagnostic }];
    });
    if (wanted.length === 0) return [];

    const manifest = await readText(join(folder, 'package.blood'));
    const present = new Set([
      ...readDependencies(manifest ?? '').map(({ name }) => name),
      // The packages of the project itself need no `Dep`.
      ...(await findPackages(root)).map(({ name }) => name),
    ]);
    const isTest = isTestFile(document.uri.fsPath);
    return wanted
      .filter(({ name }) => !present.has(name))
      .flatMap(({ name, diagnostic }) => [
        ...(isTest
          ? [
              actionFor(
                `Add Blood's package \`${name}\` for tests`,
                diagnostic,
                ADD_COMMAND,
                [folder, name, true],
              ),
            ]
          : []),
        actionFor(`Add Blood's package \`${name}\``, diagnostic, ADD_COMMAND, [
          folder,
          name,
          false,
        ]),
      ]);
  };

  const subscriptions = Disposable.from(
    commands.registerCommand(REPAIR_COMMAND, logged(repair)),
    commands.registerCommand(ADD_COMMAND, logged(add)),
    languages.registerCodeActionsProvider(
      { language: 'blood', scheme: 'file' },
      {
        provideCodeActions: async (document, _range, { diagnostics }) => {
          const errors = diagnostics.filter(
            ({ source }) => source === ERROR_SOURCE,
          );
          const unbound = errors.filter(({ code }) => code === 'unbound_name');
          return [
            ...(errors.length > unbound.length
              ? await repairsFor(document, errors)
              : []),
            ...(unbound.length > 0
              ? await additionsFor(document, unbound)
              : []),
          ];
        },
      },
      { providedCodeActionKinds: [CodeActionKind.QuickFix] },
    ),
  );

  return {
    dispose: () => subscriptions.dispose(),
    offerRepair: (root, message) => void logged(offerRepair)(root, message),
  };
};
