import { readFile, stat } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  commands,
  Disposable,
  env,
  Location,
  Position,
  Range,
  TestMessage,
  TestRunProfileKind,
  TestRunRequest,
  tests,
  TestTag,
  Uri,
  window,
  workspace,
  type CancellationToken,
  type TestItem,
  type TestRun,
  type TextDocument,
} from 'vscode';

import { readSettings } from './config';
import type { BloodSession } from './session';
import { isOwnSource, listBloodFiles } from './sources';
import {
  isProjectSource,
  LIST_TESTS_ARGS,
  locateTests,
  planTestCommands,
  readTestListing,
  readSnapshotNotes,
  readTestReport,
  readTrace,
  testSignature,
  toTerminalText,
  toUtf16Column,
  type ListedTest,
  type TestFailure,
  type TestReport,
} from './testResults';
import {
  describeReplay,
  findAssertLine,
  PLAIN_RUN,
  readTestInputs,
  testModes,
  type TestInputs,
  type TestMode,
} from './testReplay';

const MANIFESTS = new Set(['package.blood', 'workspace.blood']);
const LISTING_TIMEOUT_MS = 300_000;
const LISTING_DELAY_MS = 400;
const TYPING_DELAY_MS = 200;
/** Longer work without a pause would be felt in the whole editor. */
const MAX_BLOCK_MS = 20;

type Coalesced = {
  /** Runs the action after this call, even if it is running now. */
  readonly rerun: () => Promise<void>;
  /** Waits for the current run, or starts one. */
  readonly join: () => Promise<void>;
};

type Project = {
  readonly root: string;
  /** Shown only when there is more than one project, or to show its error. */
  readonly item: TestItem;
  readonly listing: Coalesced;
  /** File items by their path in the project. */
  files: ReadonlyMap<string, TestItem>;
  /** The test signature of each file at the last listing. */
  signatures: ReadonlyMap<string, string>;
  state: 'Unlisted' | 'Listed' | 'Refused';
  isListing: boolean;
};

type Selection = {
  readonly project: Project;
  readonly isWhole: boolean;
  readonly items: ReadonlyMap<string, TestItem>;
};

const isBloodFile = ({ uri, languageId }: TextDocument): boolean =>
  uri.scheme === 'file' && languageId === 'blood';

const isInProject = (uri: Uri): boolean => {
  if (uri.scheme !== 'file') return false;
  const folder = workspace.getWorkspaceFolder(uri);
  return !folder || isProjectSource(relative(folder.uri.fsPath, uri.fsPath));
};

const isManifest = (uri: Uri): boolean => MANIFESTS.has(basename(uri.fsPath));

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
};

const modifiedAt = async (path: string): Promise<number> => {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
};

const unsavedText = (path: string): string | undefined =>
  workspace.textDocuments
    .find(
      (document) =>
        document.isDirty &&
        isBloodFile(document) &&
        document.uri.fsPath === path,
    )
    ?.getText();

const projectLabel = (root: string): string => {
  const folder = workspace.getWorkspaceFolder(Uri.file(root));
  if (!folder) return basename(root);
  const path = relative(folder.uri.fsPath, root);
  if (path === '') return folder.name;
  return (workspace.workspaceFolders?.length ?? 0) > 1
    ? `${folder.name}/${path}`
    : path;
};

/** Runs one at a time. Reruns asked for during a run share a single one. */
const coalesce = (action: () => Promise<void>): Coalesced => {
  let current: Promise<void> | undefined;
  let next: Promise<void> | undefined;

  const start = (): Promise<void> => {
    next = undefined;
    current = action().finally(() => {
      current = undefined;
    });
    return current;
  };
  return {
    rerun: () => {
      if (next) return next;
      if (!current) return start();
      next = current.then(start, start);
      return next;
    },
    join: () => next ?? current ?? start(),
  };
};

/** The parameters of each test at the last look at its file. */
const inputsOf = new WeakMap<TestItem, TestInputs>();

const MODE_TAGS = {
  isSeeded: new TestTag('seeded'),
  hasInputs: new TestTag('inputs'),
} as const;

const updateTags = (item: TestItem, inputs: TestInputs): void => {
  const { isSeeded, hasInputs, tags } = inputs;
  inputsOf.set(item, inputs);
  const next = [
    ...(isSeeded ? [MODE_TAGS.isSeeded] : []),
    ...(hasInputs ? [MODE_TAGS.hasInputs] : []),
    ...tags.map((tag) => new TestTag(tag)),
  ];
  const isSame =
    next.length === item.tags.length &&
    next.every(({ id }, index) => item.tags[index]?.id === id);
  if (!isSame) item.tags = next;
};

const updatePositions = (file: TestItem, text: string): void => {
  const names = [...file.children].map(([name]) => name);
  const lines = text.split(/\r?\n/);
  for (const [name, declaration] of locateTests(text, names)) {
    const item = file.children.get(name);
    if (!item) continue;
    const { line, endColumn } = declaration;
    item.label = declaration.name;
    // VS Code runs the last test that starts before the cursor, so the range
    // has to include the start of the line.
    item.range = new Range(line, 0, line, endColumn);
    updateTags(item, readTestInputs(lines, declaration));
  }
};

/** The menu entries that make sense for a failure. */
const actionsFor = ({
  replay,
  isTraceable,
  isSnapshot,
}: TestFailure): string[] => [
  'bloodTools',
  ...(replay ? ['replay'] : []),
  ...(replay?.smallest === undefined ? [] : ['smallest']),
  ...(isTraceable ? ['trace'] : []),
  ...(isSnapshot ? ['snapshot'] : []),
];

/**
 * Shows the tests of every Blood project in the Test Explorer. The tree is
 * project > file > test; a single project is left out of it.
 */
export const registerTesting = (session: BloodSession): Disposable => {
  const { output } = session;
  const controller = tests.createTestController('bloodTools', 'Blood Tests');
  const lifetime = new AbortController();
  const projects = new Map<string, Project>();
  /** The project of each project and file item. A test asks its parent. */
  const owners = new WeakMap<TestItem, Project>();
  const timers = new Map<string, NodeJS.Timeout>();
  const failures = new WeakMap<TestItem, TestFailure>();
  let isFlat = true;

  const background = (task: Promise<void>): void => {
    task.catch((error: unknown) => {
      output.error(error instanceof Error ? error : String(error));
    });
  };

  const later = (
    key: string,
    delayMs: number,
    action: () => Promise<void> | void,
  ): void => {
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        background(Promise.resolve(action()));
      }, delayMs),
    );
  };

  const arrange = (): void => {
    const all = [...projects.values()];
    const single = all.length === 1 ? all[0] : undefined;
    const flat = single !== undefined && single.item.error === undefined;
    if (flat !== isFlat) {
      // File items move to another parent, so detach them first.
      controller.items.replace([]);
      for (const { item } of all) item.children.replace([]);
      isFlat = flat;
    }
    if (single && flat) {
      controller.items.replace([...single.files.values()]);
      return;
    }
    for (const { item, files } of all) {
      item.children.replace([...files.values()]);
    }
    controller.items.replace(all.map(({ item }) => item));
  };

  const applyListing = async (
    project: Project,
    listed: readonly ListedTest[],
    startedAt: number,
  ): Promise<void> => {
    const namesByFile = new Map<string, string[]>();
    for (const { name, file } of listed) {
      const names = namesByFile.get(file);
      if (names) names.push(name);
      else namesByFile.set(file, [name]);
    }
    const unsaved = new Map(
      workspace.textDocuments
        .filter((document) => document.isDirty && isBloodFile(document))
        .map((document) => [document.uri.fsPath, document]),
    );
    const sources = await Promise.all(
      [...namesByFile].map(async ([file, names]) => {
        const path = join(project.root, file);
        const saved = await readText(path);
        // blood may have read the file before this change.
        const isCertain = (await modifiedAt(path)) < startedAt;
        return { file, names, path, saved, isCertain };
      }),
    );
    if (lifetime.signal.aborted) return;

    const files = new Map<string, TestItem>();
    const signatures = new Map<string, string>();
    let pausedAt = Date.now();
    for (const { file, names, path, saved, isCertain } of sources) {
      if (Date.now() - pausedAt > MAX_BLOCK_MS) {
        await nextTurn();
        if (lifetime.signal.aborted) return;
        pausedAt = Date.now();
      }
      const uri = Uri.file(path);
      const item =
        project.files.get(file) ?? controller.createTestItem(file, file, uri);
      owners.set(item, project);
      item.children.replace(
        names.map(
          (name) =>
            item.children.get(name) ??
            controller.createTestItem(name, name, uri),
        ),
      );
      updatePositions(item, unsaved.get(path)?.getText() ?? saved ?? '');
      files.set(file, item);
      // blood read the saved file, so an unsaved edit must not count here.
      if (isCertain) signatures.set(file, testSignature(saved ?? ''));
    }
    project.files = files;
    project.signatures = signatures;
  };

  const readTests = async (project: Project): Promise<void> => {
    const startedAt = Date.now();
    const listing = readTestListing(
      await session.run(project.root, LIST_TESTS_ARGS, {
        signal: lifetime.signal,
        timeoutMs: LISTING_TIMEOUT_MS,
      }),
    );
    if (lifetime.signal.aborted) return;

    if (listing._tag === 'Listed') {
      await applyListing(project, listing.tests, startedAt);
      project.state = 'Listed';
      project.item.error = undefined;
    } else if (listing._tag === 'Refused') {
      // Usually a syntax error during an edit. The previous tests stay.
      output.info(
        `The tests of ${project.root} could not be listed: ${listing.reason}`,
      );
      project.state = 'Refused';
      project.item.error =
        project.files.size === 0 ? listing.reason : undefined;
    }
    project.item.canResolveChildren = project.state !== 'Listed';
    if (projects.get(project.root) === project) arrange();
  };

  const listTests = async (project: Project): Promise<void> => {
    project.isListing = true;
    project.item.busy = true;
    try {
      await readTests(project);
    } finally {
      project.isListing = false;
      project.item.busy = false;
    }
  };

  const addProject = (root: string): Project => {
    const known = projects.get(root);
    if (known) return known;

    const item = controller.createTestItem(
      root,
      projectLabel(root),
      Uri.file(root),
    );
    item.canResolveChildren = true;
    const project: Project = {
      root,
      item,
      listing: coalesce(() => listTests(project)),
      files: new Map(),
      signatures: new Map(),
      state: 'Unlisted',
      isListing: false,
    };
    owners.set(item, project);
    projects.set(root, project);
    return project;
  };

  const findProjects = coalesce(async () => {
    const manifests = await workspace.findFiles(
      '**/{package,workspace}.blood',
      '**/{.*,target,node_modules}/**',
    );
    const candidates = [
      ...manifests.filter(isInProject),
      // An opened folder can also be part of a project above it.
      ...(workspace.workspaceFolders ?? []).map(({ uri }) =>
        Uri.joinPath(uri, 'package.blood'),
      ),
      ...workspace.textDocuments.filter(isBloodFile).map(({ uri }) => uri),
    ];
    const roots = new Set(await Promise.all(candidates.map(session.rootFor)));
    if (lifetime.signal.aborted) return;

    for (const root of projects.keys()) {
      if (!roots.has(root)) projects.delete(root);
    }
    for (const root of roots) {
      if (root !== undefined) addProject(root);
    }
    arrange();
  });

  /** Leaves projects alone that nobody has looked at yet. */
  const refreshShown = async (): Promise<void> => {
    await Promise.all(
      [...projects.values()]
        .filter(({ state }) => projects.size === 1 || state !== 'Unlisted')
        .map(({ listing }) => listing.rerun()),
    );
  };

  const reloadProjects = async (): Promise<void> => {
    await findProjects.rerun();
    await refreshShown();
    await Promise.all(workspace.textDocuments.map(showDocument));
  };

  const showDocument = async (document: TextDocument): Promise<void> => {
    if (!isBloodFile(document) || !isInProject(document.uri)) return;
    const root = await session.rootFor(document.uri);
    if (root === undefined || lifetime.signal.aborted) return;
    const project = addProject(root);
    if (project.state !== 'Unlisted') return;
    arrange();
    await project.listing.join();
  };

  const checkFile = async (
    uri: Uri,
    read: () => Promise<string | undefined>,
  ): Promise<void> => {
    if (!isInProject(uri)) return;
    if (isManifest(uri)) {
      later('projects', LISTING_DELAY_MS, reloadProjects);
      return;
    }
    const [root, text] = await Promise.all([session.rootFor(uri), read()]);
    const project = root === undefined ? undefined : projects.get(root);
    if (!project || lifetime.signal.aborted) return;

    const file = relative(project.root, uri.fsPath).split(sep).join('/');
    const item = project.files.get(file);
    if (item) updatePositions(item, unsavedText(uri.fsPath) ?? text ?? '');
    const isCurrent =
      project.state === 'Listed' &&
      !project.isListing &&
      testSignature(text ?? '') === (project.signatures.get(file) ?? '');
    const isUnseen = project.state === 'Unlisted' && !project.isListing;
    if (isCurrent || isUnseen) return;
    later(`list ${project.root}`, LISTING_DELAY_MS, project.listing.rerun);
  };

  /** A deleted or renamed folder is one event, without its files. */
  const checkDeletedFolder = ({ fsPath }: Uri): void => {
    const inside = `${fsPath}${sep}`;
    for (const { root, files, listing } of projects.values()) {
      if (`${root}${sep}`.startsWith(inside)) {
        later('projects', LISTING_DELAY_MS, reloadProjects);
        return;
      }
      if (
        ![...files.keys()].some((file) => join(root, file).startsWith(inside))
      )
        continue;
      later(`list ${root}`, LISTING_DELAY_MS, listing.rerun);
    }
  };

  const followTyping = (document: TextDocument): void => {
    if (!isBloodFile(document)) return;
    const path = document.uri.fsPath;
    for (const { root, files } of projects.values()) {
      const item = files.get(relative(root, path).split(sep).join('/'));
      if (!item) continue;
      later(`type ${path}`, TYPING_DELAY_MS, () =>
        updatePositions(item, document.getText()),
      );
      return;
    }
  };

  const select = async (
    request: TestRunRequest,
    { needs }: TestMode,
  ): Promise<Selection[]> => {
    if (projects.size === 0) await findProjects.join();
    const included =
      request.include ?? [...projects.values()].map(({ item }) => item);
    const excluded = new Set(request.exclude);
    const wholeProjects = included.flatMap((item) => {
      const project = owners.get(item);
      return project?.item === item ? [project] : [];
    });
    await Promise.all(
      wholeProjects
        .filter(({ state }) => state === 'Unlisted')
        .map(({ listing }) => listing.join()),
    );

    const selected = new Map<Project, Map<string, TestItem>>();
    const incomplete = new Set<Project>();
    const visit = (item: TestItem, project: Project): void => {
      if (excluded.has(item)) {
        incomplete.add(project);
        return;
      }
      if (owners.has(item)) {
        for (const [, child] of item.children) visit(child, project);
        return;
      }
      if (needs && !inputsOf.get(item)?.[needs]) return;
      selected.get(project)?.set(item.id, item);
    };
    for (const item of included) {
      const project =
        owners.get(item) ?? (item.parent && owners.get(item.parent));
      if (!project) continue;
      if (!selected.has(project)) selected.set(project, new Map());
      // A single project has no visible item, so its files are not below it.
      const isHidden = item === project.item && isFlat;
      for (const start of isHidden ? project.files.values() : [item]) {
        visit(start, project);
      }
    }
    return [...selected].map(([project, items]) => ({
      project,
      items,
      isWhole: wholeProjects.includes(project) && !incomplete.has(project),
    }));
  };

  const publish = async (
    run: TestRun,
    { project, items }: Selection,
    { outcomes, problems }: TestReport,
  ): Promise<void> => {
    const sources = new Map<string, Promise<string | undefined>>();
    const readOnce = (path: string): Promise<string | undefined> => {
      const source = sources.get(path) ?? readText(path);
      sources.set(path, source);
      return source;
    };
    const locate = async (
      { location, unplaced }: TestFailure,
      item: TestItem | undefined,
    ): Promise<Location | undefined> => {
      const fallback =
        item?.uri && item.range
          ? new Location(item.uri, item.range)
          : undefined;
      if (!location) {
        if (unplaced === undefined || !item?.uri || !item.range) {
          return fallback;
        }
        const source = await readOnce(item.uri.fsPath);
        const line =
          source === undefined
            ? undefined
            : findAssertLine(source, item.range.start.line, unplaced);
        const column = source?.split('\n')[line ?? -1]?.search(/\S/) ?? 0;
        return line === undefined
          ? fallback
          : new Location(item.uri, new Position(line, column));
      }

      const path = resolve(project.root, location.file);
      const text = await readOnce(path);
      // A failure inside `std` names a file that is not on this computer.
      if (text === undefined) return fallback;
      const line = text.split('\n')[location.line] ?? '';
      const column =
        location.column === undefined
          ? Math.max(0, line.search(/\S/))
          : toUtf16Column(line, location.column);
      return new Location(Uri.file(path), new Position(location.line, column));
    };
    const toMessage = async (
      failure: TestFailure,
      item: TestItem | undefined,
    ): Promise<TestMessage> => {
      const { comparison, replay } = failure;
      const parameters = (item && inputsOf.get(item)?.parameters) ?? [];
      const text = replay
        ? `${failure.message}\n\n${describeReplay(replay, parameters)}`
        : failure.message;
      const message = comparison
        ? TestMessage.diff(text, comparison.expected, comparison.actual)
        : new TestMessage(text);
      const location = await locate(failure, item);
      if (location) message.location = location;
      message.contextValue = actionsFor(failure).join(' ');
      return message;
    };
    const write = (text: string, item?: TestItem): void => {
      if (text !== '') {
        run.appendOutput(toTerminalText(`${text}\n\n`), undefined, item);
      }
    };

    for (const { message } of problems) write(message);
    const [problem] = problems;
    if (problem && items.size === 0 && !isFlat) {
      run.errored(project.item, await toMessage(problem, undefined));
    }

    const totals = { Passed: 0, Failed: 0, Errored: 0, Skipped: 0 };
    const settled = await Promise.all(
      [...outcomes].map(async ([name, outcome]) => {
        const item = items.get(name);
        const message =
          outcome._tag === 'Failed' || outcome._tag === 'Errored'
            ? await toMessage(outcome.failure, item)
            : undefined;
        return { name, outcome, item, message };
      }),
    );
    for (const { name, outcome, item, message } of settled) {
      if (!item) continue;
      totals[outcome._tag] += 1;
      if (outcome._tag === 'Failed') failures.set(item, outcome.failure);
      else failures.delete(item);
      write(outcome.output && `${name}\n${outcome.output}`, item);
      if (outcome._tag === 'Passed') run.passed(item);
      else if (outcome._tag === 'Skipped' || !message) run.skipped(item);
      else if (outcome._tag === 'Failed') run.failed(item, message);
      else run.errored(item, message);
    }
    write(
      `${project.root}: ${totals.Passed} passed, ${totals.Failed} failed, ${totals.Errored} not run, ${totals.Skipped} skipped`,
    );
  };

  /** blood shortens long messages unless it shows all output. */
  const completeMessages = async (
    { root }: Project,
    report: TestReport,
    signal: AbortSignal,
  ): Promise<TestReport> => {
    const cut = [...report.outcomes].flatMap(([name, outcome]) =>
      outcome._tag === 'Failed' && outcome.failure.isCut ? [name] : [],
    );
    const [command] = planTestCommands(cut, false, ['--show-output']);
    if (!command) return report;
    const full = readTestReport(
      await session.run(root, command.args, { signal }),
      command.names,
    );
    const failed = [...full.outcomes].filter(
      ([, outcome]) => outcome._tag === 'Failed',
    );
    return { ...report, outcomes: new Map([...report.outcomes, ...failed]) };
  };

  const runSelection = async (
    run: TestRun,
    selection: Selection,
    { args: modeArgs, environment }: TestMode,
    signal: AbortSignal,
  ): Promise<void> => {
    const { project, items, isWhole } = selection;
    if (items.size === 0 && project.state === 'Listed') return;

    for (const { args, names } of planTestCommands(
      [...items.keys()],
      isWhole,
      modeArgs,
    )) {
      for (const name of names) {
        const item = items.get(name);
        if (item) run.started(item);
      }
      // One command at a time: they share the store of the project.
      // oxlint-disable-next-line no-await-in-loop
      const result = await session.run(project.root, args, {
        signal,
        environment,
      });
      const report = readTestReport(result, names);
      const complete =
        modeArgs.length === 0
          ? // oxlint-disable-next-line no-await-in-loop
            await completeMessages(project, report, signal)
          : report;
      // oxlint-disable-next-line no-await-in-loop
      await publish(run, selection, complete);
    }
  };

  const runTests = async (
    request: TestRunRequest,
    token: CancellationToken | undefined,
    mode: TestMode,
  ): Promise<void> => {
    const run = controller.createTestRun(request);
    const cancellation = new AbortController();
    const cancel = (): void => cancellation.abort();
    const listeners = [token, run.token].flatMap((source) =>
      source ? [source.onCancellationRequested(cancel)] : [],
    );
    if (token?.isCancellationRequested) cancel();
    const signal = AbortSignal.any([lifetime.signal, cancellation.signal]);

    try {
      const selections = await select(request, mode);
      for (const { items } of selections) {
        for (const item of items.values()) run.enqueued(item);
      }
      for (const selection of selections) {
        // blood already uses every core for one project.
        // oxlint-disable-next-line no-await-in-loop
        await runSelection(run, selection, mode, signal);
      }
    } finally {
      for (const listener of listeners) listener.dispose();
      run.end();
    }
  };

  for (const { label, needs } of testModes(readSettings())) {
    controller.createRunProfile(
      label,
      TestRunProfileKind.Run,
      (request, token) => {
        // The numbers in the settings can have changed since then.
        const mode = testModes(readSettings()).find(
          (candidate) => candidate.label === label,
        );
        return runTests(request, token, mode ?? PLAIN_RUN);
      },
      label === PLAIN_RUN.label,
      needs && MODE_TAGS[needs],
    );
  }

  /** Runs one test with other arguments and shows the result as usual. */
  const runAgain = async (
    item: TestItem,
    label: string,
    args: readonly string[],
  ): Promise<void> => {
    const project = item.parent && owners.get(item.parent);
    if (!project) return;
    const request = new TestRunRequest([item]);
    const run = controller.createTestRun(request, label);
    const cancellation = new AbortController();
    const listener = run.token.onCancellationRequested(() =>
      cancellation.abort(),
    );
    const signal = AbortSignal.any([lifetime.signal, cancellation.signal]);
    try {
      run.started(item);
      const result = await session.run(
        project.root,
        ['test', '--json', ...args],
        { signal },
      );
      const calls = readTrace(result);
      if (calls !== undefined) {
        run.appendOutput(
          toTerminalText(`Calls in ${item.label}:\n${calls}\n\n`),
        );
      }
      const selection = {
        project,
        isWhole: false,
        items: new Map([[item.id, item]]),
      };
      await publish(run, selection, readTestReport(result, [item.id]));
    } finally {
      listener.dispose();
      run.end();
    }
  };

  const updateSnapshot = async (item: TestItem): Promise<void> => {
    const project = item.parent && owners.get(item.parent);
    if (!project || !item.uri) return;
    if (unsavedText(item.uri.fsPath) !== undefined) {
      void window.showWarningMessage(
        'Save the file first: blood writes the new text into it.',
      );
      return;
    }
    const [command] = planTestCommands([item.id], false, ['--update']);
    const result = await session.run(project.root, command?.args ?? [], {
      signal: lifetime.signal,
    });
    const notes = readSnapshotNotes(result);
    const skipped = notes.filter((note) => note.includes('skipped: '));
    for (const note of notes) output.info(note);
    if (skipped.length > 0) {
      void window.showWarningMessage(skipped.join('\n'));
    }
    await runTests(new TestRunRequest([item]), undefined, PLAIN_RUN);
  };

  /** VS Code passes the test and the message that a menu was opened on. */
  const registerAction = (
    name: string,
    act: (item: TestItem, failure: TestFailure) => Promise<void> | undefined,
  ): Disposable =>
    commands.registerCommand(
      `bloodTools.test.${name}`,
      async ({ test: item }: { readonly test?: TestItem } = {}) => {
        const failure = item && failures.get(item);
        if (item && failure) await act(item, failure);
      },
    );
  const actions = Disposable.from(
    registerAction(
      'replay',
      (item, { replay }) =>
        replay && runAgain(item, 'Replay', ['--replay', replay.token]),
    ),
    registerAction('replaySmallest', (item, { replay }) =>
      replay?.smallest === undefined
        ? undefined
        : runAgain(item, 'Replay Smallest Input', [
            '--replay',
            replay.smallest,
          ]),
    ),
    registerAction('trace', (item, { replay }) =>
      runAgain(
        item,
        'Trace',
        replay
          ? ['--replay', replay.smallest ?? replay.token, '--trace']
          : ['--trace', item.id],
      ),
    ),
    registerAction(
      'copyReplay',
      async (_, { replay }) =>
        replay && env.clipboard.writeText(replay.command),
    ),
    registerAction('updateSnapshot', updateSnapshot),
  );

  controller.resolveHandler = async (item) => {
    if (!item) await findProjects.join();
    const [first, ...others] = projects.values();
    const single = others.length === 0 ? first : undefined;
    const project = item ? owners.get(item) : single;
    if (!project || (item && project.item !== item)) return;
    if (project.state !== 'Listed') await project.listing.join();
  };
  controller.refreshHandler = async () => {
    await findProjects.rerun();
    await refreshShown();
  };

  const watcher = workspace.createFileSystemWatcher('**/*.blood');
  const folderWatcher = workspace.createFileSystemWatcher('**', false, true);
  const checkSaved = (uri: Uri): void =>
    background(checkFile(uri, () => readText(uri.fsPath)));
  // A folder that was moved here is one event, without its files.
  const checkCreatedFolder = async (uri: Uri): Promise<void> => {
    if (!isInProject(uri)) return;
    for (const file of await listBloodFiles(uri.fsPath, isOwnSource)) {
      checkSaved(Uri.file(file));
    }
  };
  for (const document of workspace.textDocuments) {
    background(showDocument(document));
  }

  return Disposable.from(
    actions,
    watcher,
    watcher.onDidCreate(checkSaved),
    watcher.onDidChange(checkSaved),
    watcher.onDidDelete(checkSaved),
    folderWatcher,
    folderWatcher.onDidCreate((uri) => background(checkCreatedFolder(uri))),
    folderWatcher.onDidDelete(checkDeletedFolder),
    // The watcher does not see files outside the workspace folders.
    workspace.onDidSaveTextDocument((document) => {
      if (isBloodFile(document)) checkSaved(document.uri);
    }),
    workspace.onDidOpenTextDocument((document) => {
      // The watcher does not report changes outside the workspace folders.
      followTyping(document);
      background(showDocument(document));
    }),
    workspace.onDidChangeTextDocument(({ document }) => followTyping(document)),
    workspace.onDidChangeWorkspaceFolders(() => {
      later('projects', LISTING_DELAY_MS, reloadProjects);
    }),
    {
      dispose: () => {
        lifetime.abort();
        for (const timer of timers.values()) clearTimeout(timer);
        controller.dispose();
      },
    },
  );
};
