/**
 * Fixes that run `blood pkg`: they lock or fetch the packages of a project that
 * Blood refuses to read, and add one of Blood's own packages. These commands can
 * download, so each one starts with a click.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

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

import { codeOf } from './errorReference';
import {
  findMembers,
  findPackages,
  findRecords,
  isObject,
  parseObject,
  readDependencies,
  strings,
  topLevel,
  type OfficialPackages,
} from './manifestCompletion';
import type { ProjectError } from './problems';
import { runProcess } from './process';
import { maskLiterals } from './scan';
import { ERROR_SOURCE } from './serverDiagnostics';
import { isManifest } from './serverMessages';
import type { BloodSession } from './session';
import { isReadByBlood, listBloodFiles } from './sources';
import { closingBracket, type Range } from './statements';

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

const overlaps = (name: string, namespace: string): boolean =>
  `${name}.`.startsWith(`${namespace}.`) ||
  `${namespace}.`.startsWith(`${name}.`);

/**
 * The names that Blood would refuse as packages, because a source of the
 * project has a namespace there. `math.tex` also clashes with `math`.
 */
export const findTakenNames = async (
  root: string,
  names: ReadonlySet<string>,
): Promise<Set<string>> => {
  const taken = new Set<string>();
  if (names.size === 0) return taken;
  // One after another: a project can have more files than may be open at once.
  for (const file of await listBloodFiles(root, isReadByBlood)) {
    const text = (await readText(file)) ?? '';
    const clashes = Array.from(
      text.matchAll(/^[ \t]*namespace[ \t]+([\w.]+)/gm),
    ).flatMap(({ index, 1: namespace = '' }) =>
      [...names]
        .filter((name) => overlaps(name, namespace))
        .map((name) => ({ name, index })),
    );
    if (clashes.length === 0) continue;
    const code = maskLiterals(text);
    for (const { name, index } of clashes) {
      if (/^[ \t]*namespace/.test(code.slice(index))) taken.add(name);
    }
  }
  return taken;
};

const replaceRange = (
  text: string,
  { start, end }: Range,
  added: string,
): string => text.slice(0, start) + added + text.slice(end);

/** The `Grant` values of a text, each with the package that it allows. */
const readGrants = (
  text: string,
): { readonly record: Range; readonly target: string | undefined }[] => {
  const code = maskLiterals(text);
  return findRecords(code, 'Grant').map((record) => {
    const via = /\bvia\s*:\s*\[[^\]]*\]/.exec(
      code.slice(record.start, record.end),
    );
    const start = record.start + (via?.index ?? 0);
    const last = Array.from(
      code.slice(start, start + (via?.[0].length ?? 0)).matchAll(/"[^"]*"/g),
    ).at(-1);
    const name = start + (last?.index ?? 0);
    return {
      record,
      target: last && text.slice(name + 1, name + last[0].length - 1),
    };
  });
};

const insertGrant = (text: string, grant: string): string | undefined => {
  // Blood accepts one `Grant` for a package, and its proposal includes what
  // the present one allows.
  const target = readGrants(grant)[0]?.target;
  const present = readGrants(text).find(
    (other) => target !== undefined && other.target === target,
  );
  if (present) return replaceRange(text, present.record, grant);

  const code = maskLiterals(text);
  const open = /\b(?:Package|Workspace)\s*\{/.exec(code);
  if (!open) return undefined;
  const start = open.index + open[0].length;
  const end = closingBracket(code, start - 1);
  if (end === undefined) return undefined;

  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const put = (from: number, to: number, lines: readonly string[]): string => {
    const last = from + code.slice(from, to).trimEnd().length;
    // A comment on the same line belongs to the value before it.
    const line = /^[^\r\n]*(?=\r?\n)/.exec(text.slice(last, to))?.[0];
    const at = last + (line?.length ?? 0);
    const rest =
      line === undefined
        ? newline + text.slice(at).trimStart()
        : text.slice(at);
    return (
      text.slice(0, at) + lines.map((added) => newline + added).join('') + rest
    );
  };
  const value = `        ${grant}`;
  const field = /\bgrants\s*:\s*#/.exec(topLevel(code, { start, end }));
  if (!field) return put(start, end, ['    grants: [', value, '    ]']);
  const list = start + field.index + field[0].length - 1;
  const close = closingBracket(code, list);
  return close === undefined ? undefined : put(list + 1, close, [value]);
};

/** Writes `Grant` values into the manifest at the root of a project. */
export const insertGrants = (
  text: string,
  grants: readonly string[],
): string | undefined =>
  grants.reduce<string | undefined>(
    (current, grant) =>
      current === undefined ? undefined : insertGrant(current, grant),
    text,
  );

type PackageInManifest = {
  readonly name: string;
  /** The path of the manifest from the root of the project, with `/`. */
  readonly manifest: string;
};

/** What packages ask for beyond the defaults. */
export type Approval = {
  /** The names that ask, each with what it wants. */
  readonly requests: readonly string[];
  /** Arguments for `blood pkg add` that allow it for the new package. */
  readonly flags: readonly string[];
  /** Other `Dep` values that must allow more, each with its new text. */
  readonly dependencies: readonly (PackageInManifest & {
    readonly snippet: string;
  })[];
  /** `Grant` values that allow it for indirect dependencies. */
  readonly grants: readonly string[];
};

/**
 * Reads what must be approved. Blood lists every package of the project that
 * asks for more, not only the `added` one.
 */
export const readApproval = (
  answer: Readonly<Record<string, unknown>>,
  added?: PackageInManifest,
): Approval | undefined => {
  if (answer['code'] !== 'authority_required') return undefined;
  const { required } = answer;
  if (!Array.isArray(required) || required.length === 0) return undefined;
  const requests: string[] = [];
  const flags: string[] = [];
  const dependencies: Approval['dependencies'][number][] = [];
  const grants: string[] = [];
  for (const entry of required as unknown[]) {
    if (!isObject(entry)) return undefined;
    const { name, direct, manifest, snippet, cli_flags: allowing } = entry;
    if (typeof name !== 'string' || typeof snippet !== 'string') {
      return undefined;
    }
    const wanted = [
      ...strings(entry['caps']).map((cap) => `.${cap}`),
      ...(entry['allow_ffi'] === true ? ['C code'] : []),
      ...strings(entry['allow_callbacks']).map((c) => `C callback ${c}`),
    ].join(', ');
    if (direct !== true) {
      requests.push(`${name}: ${wanted}`);
      grants.push(snippet);
      continue;
    }
    if (typeof manifest !== 'string') return undefined;
    if (name === added?.name && manifest === added.manifest) {
      if (typeof allowing !== 'string') return undefined;
      requests.push(`${name}: ${wanted}`);
      flags.push(...allowing.split(/\s+/));
      continue;
    }
    requests.push(`${name} in ${manifest}: ${wanted}`);
    dependencies.push({ name, manifest, snippet });
  }
  return { requests, flags, dependencies, grants };
};

/** Replaces the `Dep` of a package, as `blood pkg add` does. */
export const replaceDependency = (
  text: string,
  name: string,
  snippet: string,
): string | undefined => {
  const found = readDependencies(text).find((other) => other.name === name);
  return found && replaceRange(text, found.record, snippet);
};

type Edit = {
  readonly file: string;
  readonly before: string;
  readonly after: string;
};

/** What an approval changes in the manifests, or the text without a place. */
const planEdits = async (
  root: string,
  { dependencies, grants }: Approval,
): Promise<
  | { readonly _tag: 'Edits'; readonly edits: readonly Edit[] }
  | { readonly _tag: 'NoPlace'; readonly snippet: string }
> => {
  const edits = new Map<string, Edit>();
  const change = (
    file: string,
    text: string,
    edit: (text: string) => string | undefined,
  ): boolean => {
    const known = edits.get(file) ?? { file, before: text, after: text };
    const after = edit(known.after);
    if (after === undefined) return false;
    edits.set(file, { ...known, after });
    return true;
  };
  for (const { name, manifest, snippet } of dependencies) {
    const file = join(root, manifest);
    const text = await readText(file);
    const isPlaced =
      text !== undefined &&
      change(file, text, (now) => replaceDependency(now, name, snippet));
    if (!isPlaced) return { _tag: 'NoPlace', snippet };
  }
  const top = grants.length > 0 ? await rootManifest(root) : undefined;
  const isGranted =
    grants.length === 0 ||
    (top && change(top.file, top.text, (now) => insertGrants(now, grants)));
  return isGranted
    ? { _tag: 'Edits', edits: [...edits.values()] }
    : { _tag: 'NoPlace', snippet: grants.join(', ') };
};

const writeEdits = async (edits: readonly Edit[]): Promise<void> => {
  await Promise.all(edits.map(({ file, after }) => writeFile(file, after)));
};

/** Leaves a file alone that somebody else has changed since. */
const undoEdits = async (edits: readonly Edit[]): Promise<void> => {
  await Promise.all(
    edits.map(async ({ file, before, after }) => {
      if ((await readText(file)) === after) await writeFile(file, before);
    }),
  );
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

/** The rule of the compiler, for a path from the package folder with `/`. */
export const isTestFile = (path: string): boolean =>
  /(?:^|\/)tests\/|(?:^|[/_])tests\.blood$|_(?:test|spec)\.blood$/.test(path);

const pathFrom = (folder: string, file: string): string =>
  relative(folder, file).split(sep).join('/');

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

const allow = async (
  message: string,
  { requests }: Approval,
): Promise<boolean> => {
  const allowed = 'Allow';
  const choice = await window.showWarningMessage(
    message,
    {
      modal: true,
      detail: [...requests, '\nThe manifests will allow this.'].join('\n'),
    },
    allowed,
  );
  return choice === allowed;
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

/** `onChanged` is called when no command runs any more and one has succeeded. */
export const registerManifestFixes = (
  session: Pick<BloodSession, 'binary' | 'output' | 'rootFor'>,
  official: OfficialPackages,
  onChanged: () => void,
): ManifestFixes => {
  const { binary, output, rootFor } = session;
  const offered = new Set<string>();
  const lifetime = new AbortController();

  const run = async (
    folder: string,
    title: string,
    args: readonly string[],
  ): Promise<PackageAnswer> => {
    if (lifetime.signal.aborted) return { _tag: 'Cancelled' };
    return window.withProgress(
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
          {
            cwd: folder,
            signal: AbortSignal.any([abort.signal, lifetime.signal]),
            timeoutMs: TIMEOUT_MS,
          },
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
    );
  };

  /** Does not wait for an answer, which may never come. */
  const report = (what: string, message: string): void => {
    output.error(`${what}: ${message}`);
    const show = 'Show Output';
    void window
      .showErrorMessage(`${what}: ${message.split('\n')[0] ?? ''}`, show)
      .then((choice) => {
        if (choice === show) output.show();
      });
  };

  /** `blood pkg` reads and changes the files on disk. */
  const saveManifests = async (root: string): Promise<boolean> => {
    const saved = await Promise.all(
      workspace.textDocuments
        .filter(({ isDirty, uri }) => isDirty && isManifest(uri.fsPath))
        .map(async (document) =>
          (await rootFor(document.uri)) === root ? document.save() : true,
        ),
    );
    return saved.every(Boolean);
  };

  /** The command that runs for each project root. */
  const running = new Map<string, string>();
  let hasChanged = false;

  /**
   * Runs one command at a time for a project. All of it counts, also the time
   * until the user answers.
   */
  const exclusively = async (
    root: string,
    key: string,
    failure: string,
    action: () => Promise<boolean>,
  ): Promise<void> => {
    if (lifetime.signal.aborted) return;
    const current = running.get(root);
    // Probably a double click.
    if (current === key) return;
    if (current !== undefined) {
      report(failure, 'another blood pkg command still runs for this project');
      return;
    }
    running.set(root, key);
    try {
      if (await action()) hasChanged = true;
    } finally {
      running.delete(root);
      // The features start again after a change, which stops every command.
      if (hasChanged && running.size === 0 && !lifetime.signal.aborted) {
        hasChanged = false;
        onChanged();
      }
    }
  };

  /** Runs a command, and again if the user approves what packages ask for. */
  const change = async (
    root: string,
    failure: string,
    title: string,
    args: readonly string[],
    added?: PackageInManifest,
  ): Promise<boolean> => {
    if (!(await saveManifests(root))) {
      report(failure, 'a manifest could not be saved');
      return false;
    }
    const folder = added ? dirname(join(root, added.manifest)) : root;
    const first = await run(folder, title, args);
    if (first._tag === 'Done') return true;
    if (first._tag === 'Cancelled') return false;

    // `lock` and `fetch` name only the first package that asks for more. A dry
    // run of `update` lists all of them, and what would allow it.
    const isUnclear =
      /\bCapEscalation\b|exceeds its package\.blood edge/.test(first.message) &&
      args[0] !== 'update';
    const asked = isUnclear
      ? await run(root, title, ['update', '--dry-run'])
      : first;
    if (asked._tag === 'Cancelled') return false;
    const approval =
      asked._tag === 'Refused' ? readApproval(asked.answer, added) : undefined;
    if (!approval) {
      report(failure, first.message);
      return false;
    }
    const message =
      added && approval.dependencies.length === 0
        ? `${added.name} asks for more than Blood allows a new package.`
        : 'Packages ask for more than the manifests of this project allow.';
    if (!(await allow(message, approval)) || lifetime.signal.aborted) {
      return false;
    }
    const plan = await planEdits(root, approval);
    if (plan._tag === 'NoPlace') {
      report(failure, `write ${plan.snippet} into the manifest yourself`);
      return false;
    }
    let isDone = false;
    try {
      await writeEdits(plan.edits);
      const second = await run(folder, title, [...args, ...approval.flags]);
      isDone = second._tag === 'Done';
      if (second._tag !== 'Done' && second._tag !== 'Cancelled') {
        report(failure, second.message);
      }
    } finally {
      if (!isDone) await undoEdits(plan.edits);
    }
    return isDone;
  };

  const add = async (
    folder: string,
    name: string,
    isForTests: boolean,
  ): Promise<void> => {
    const manifest = join(folder, 'package.blood');
    const root = (await rootFor(Uri.file(manifest))) ?? folder;
    const failure = `Blood cannot add ${name}`;
    await exclusively(root, `add ${name} ${folder}`, failure, () =>
      change(
        root,
        failure,
        `Adding the package ${name}`,
        ['add', name, ...(isForTests ? ['--test'] : [])],
        { name, manifest: pathFrom(root, manifest) },
      ),
    );
  };

  const repair = (root: string, command: RepairCommand): Promise<void> => {
    const failure = `Blood cannot ${command} the packages`;
    return exclusively(root, command, failure, () =>
      change(root, failure, `Running blood pkg ${command}`, [command]),
    );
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
    const taken = await findTakenNames(
      root,
      new Set(wanted.map(({ name }) => name)),
    );
    if (wanted.every(({ name }) => taken.has(name))) return [];

    const manifest = await readText(join(folder, 'package.blood'));
    const present = new Set([
      ...taken,
      ...readDependencies(manifest ?? '').map(({ name }) => name),
      // The packages of the project itself need no `Dep`.
      ...(await findPackages(root)).map(({ name }) => name),
    ]);
    const isTest = isTestFile(pathFrom(folder, document.uri.fsPath));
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
          const unbound = errors.filter(
            (error) => codeOf(error) === 'unbound_name',
          );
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
    dispose: () => {
      lifetime.abort();
      subscriptions.dispose();
    },
    offerRepair: (root, message) => void logged(offerRepair)(root, message),
  };
};
