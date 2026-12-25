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
  type TestRunProfile,
  type TextDocument,
} from 'vscode';

import { untilAborted } from './abort';
import { readSettings } from './config';
import { debugTest } from './debugTest';
import { projectPath } from './mirror';
import { isInFetchedPackage } from './packages';
import type { RunTestsByName } from './reachingTests';
import type { BloodSession } from './session';
import { isOwnSource, listBloodFiles } from './sources';
import { createTestsOnSave, readCones, type Cones } from './testsOnSave';
import {
  isProjectSource,
  LIST_TESTS_ARGS,
  locateTests,
  mergeRetry,
  namesToRetry,
  planTestCommands,
  readTestListing,
  readSnapshotNotes,
  readTestReport,
  readTrace,
  retriesAfter,
  testSignature,
  toTerminalText,
  toUtf16Column,
  type ListedTest,
  type TestFailure,
  type TestReport,
} from './testResults';
import { rejectsInput } from './testProgram';
import {
  decodeToken,
  describeReplay,
  findAssertLine,
  PLAIN_RUN,
  readReplay,
  replayArgs,
  testInputsOf,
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

export type TestingRegistration = {
  /** Runs tests of one project; returns the names that are not in the tree. */
  readonly runByName: RunTestsByName;
  readonly dispose: () => void;
};

/** Where a test, a file or a project is in the tree. */
type TestPlace = {
  readonly root: string;
  readonly file?: string;
  readonly test?: string;
};

type WatchedTests = {
  /** Undefined for all. */
  readonly include: readonly TestPlace[] | undefined;
  readonly exclude: readonly TestPlace[];
};

/**
 * Tests on save that a restart has interrupted, by the token of their request.
 * VS Code shows them as on until the user stops them, and does not ask again.
 */
export type Watches = Map<CancellationToken, WatchedTests>;

export const createWatches = (): Watches => new Map();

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
  /**
   * The test signature of each file at the last listing, also of open files
   * that blood did not list because they belong to no package.
   */
  signatures: ReadonlyMap<string, string>;
  state: 'Unlisted' | 'Listed' | 'Refused';
  /** When the current listing started. */
  listingSince: number | undefined;
};

type Selection = {
  readonly project: Project;
  readonly isWhole: boolean;
  readonly items: ReadonlyMap<string, TestItem>;
};

const isBloodFile = ({ uri, languageId }: TextDocument): boolean =>
  uri.scheme === 'file' && languageId === 'blood';

const isInProject = (uri: Uri): boolean => {
  // Go to definition opens files of packages that blood has fetched.
  if (uri.scheme !== 'file' || isInFetchedPackage(uri.fsPath)) return false;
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

/**
 * When a file changed, in whole milliseconds like `Date.now()`. A file that
 * was copied or unpacked can keep its old modification time.
 */
const changedAt = async (path: string): Promise<number> => {
  try {
    const { mtimeMs, ctimeMs } = await stat(path);
    return Math.floor(Math.max(mtimeMs, ctimeMs));
  } catch {
    return 0;
  }
};

/** The test signatures of the saved files that are open below a folder. */
const readOpenSignatures = async (
  root: string,
): Promise<ReadonlyMap<string, string>> => {
  const paths = workspace.textDocuments
    .filter(isBloodFile)
    .map(({ uri }) => uri.fsPath)
    .filter((path) => path.startsWith(`${root}${sep}`));
  return new Map(
    await Promise.all(
      paths.map(async (path) => {
        const text = (await readText(path)) ?? '';
        return [projectPath(root, path), testSignature(text)] as const;
      }),
    ),
  );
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
  const path = projectPath(folder.uri.fsPath, root);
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

const NO_TESTS = 'There is no test here that Blood can debug.';

/** The parameters of each test at the last look at its file. */
const inputsOf = new WeakMap<TestItem, TestInputs>();

/** The user's own tags have no prefix. */
const MODE_TAGS = {
  isSeeded: new TestTag('bloodTools.seeded'),
  hasInputs: new TestTag('bloodTools.inputs'),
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
  const readInputs = testInputsOf(text);
  for (const [name, declaration] of locateTests(text, names)) {
    const item = file.children.get(name);
    if (!item) continue;
    const { line, endColumn } = declaration;
    item.label = declaration.name;
    // VS Code runs the last test that starts before the cursor, so the range
    // has to include the start of the line.
    item.range = new Range(line, 0, line, endColumn);
    updateTags(item, readInputs(declaration));
  }
};

/**
 * The item of a test after a new listing. A renamed test has a new item: the
 * only new one of the file, or the one where the old one stood.
 */
const findCurrent = (
  file: TestItem,
  { id, range }: TestItem,
  known: ReadonlySet<string>,
): TestItem | undefined => {
  const same = file.children.get(id);
  if (same) return same;
  const added = [...file.children].flatMap(([name, item]) =>
    known.has(name) ? [] : [item],
  );
  return added.length === 1
    ? added[0]
    : added.find((item) => item.range?.start.line === range?.start.line);
};

/** A test that somebody chose, so that it is found after a new listing. */
type Choice = {
  readonly item: TestItem;
  /** The file of a test. */
  readonly file: TestItem | undefined;
  /** The tests that the file had then. */
  readonly known: ReadonlySet<string>;
};

const currentItem = ({ item, file, known }: Choice): TestItem | undefined =>
  file ? findCurrent(file, item, known) : item;

const saveDocument = async (document: TextDocument): Promise<void> => {
  // A document that cannot be saved stays dirty, which is checked later.
  await document.save().then(undefined, () => false);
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
export const registerTesting = (
  session: BloodSession,
  watches: Watches,
): TestingRegistration => {
  const { output } = session;
  const controller = tests.createTestController('bloodTools', 'Blood Tests');
  const lifetime = new AbortController();
  const projects = new Map<string, Project>();
  /** The project of each project and file item. A test asks its parent. */
  const owners = new WeakMap<TestItem, Project>();
  const timers = new Map<string, NodeJS.Timeout>();
  /**
   * Failures by the text of their message. VS Code offers the menu on every
   * message that it still shows, not only on the last one of a test.
   */
  const failures = new WeakMap<TestItem, Map<string, TestFailure>>();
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

  const listingKey = ({ root }: Pick<Project, 'root'>): string =>
    `list ${root}`;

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
    openSignatures: ReadonlyMap<string, string>,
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
        // blood may have read the file before a later change. It starts more
        // than a millisecond after this time.
        const isCertain = (await changedAt(path)) <= startedAt;
        return { file, names, path, saved, isCertain };
      }),
    );
    if (lifetime.signal.aborted) return;

    const files = new Map<string, TestItem>();
    const signatures = new Map(
      [...openSignatures].filter(([file]) => !namesByFile.has(file)),
    );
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
    // Read before blood reads, so that a later change still counts as one.
    const openSignatures = await readOpenSignatures(project.root);
    const listing = readTestListing(
      await session.run(project.root, LIST_TESTS_ARGS, {
        signal: lifetime.signal,
        timeoutMs: LISTING_TIMEOUT_MS,
      }),
    );
    if (lifetime.signal.aborted) return;

    if (listing._tag === 'Listed') {
      await applyListing(project, listing.tests, startedAt, openSignatures);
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
    project.listingSince = Date.now();
    project.item.busy = true;
    try {
      await readTests(project);
    } finally {
      project.listingSince = undefined;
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
      listingSince: undefined,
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

  const checkFile = async (uri: Uri, isNew: boolean): Promise<void> => {
    if (!isInProject(uri)) return;
    if (isManifest(uri)) {
      later('projects', LISTING_DELAY_MS, reloadProjects);
      return;
    }
    const [root, text] = await Promise.all([
      session.rootFor(uri),
      readText(uri.fsPath),
    ]);
    const project = root === undefined ? undefined : projects.get(root);
    if (!project || lifetime.signal.aborted) return;

    const file = projectPath(project.root, uri.fsPath);
    const item = project.files.get(file);
    if (item) updatePositions(item, unsavedText(uri.fsPath) ?? text ?? '');
    const isSeen =
      project.listingSince === undefined
        ? project.state === 'Unlisted' ||
          (project.state === 'Listed' &&
            testSignature(text ?? '') === (project.signatures.get(file) ?? ''))
        : // The times of a file do not tell when its folder was moved here.
          !isNew &&
          text !== undefined &&
          (await changedAt(uri.fsPath)) <= project.listingSince;
    if (isSeen) return;
    later(listingKey(project), LISTING_DELAY_MS, project.listing.rerun);
  };

  const openSources = async ({ root }: Project): Promise<TextDocument[]> => {
    const documents = workspace.textDocuments.filter(
      (document) => isBloodFile(document) && isInProject(document.uri),
    );
    const roots = await Promise.all(
      documents.map(({ uri }) => session.rootFor(uri)),
    );
    return documents.filter((_, index) => roots[index] === root);
  };

  /**
   * Saves the open sources of a project, because blood reads the files. VS Code
   * saves them too, but only after it has called a run handler, and not before
   * the commands of a message. Returns the open sources.
   */
  const saveSources = async (project: Project): Promise<TextDocument[]> => {
    const sources = await openSources(project);
    const isWanted = workspace
      .getConfiguration('testing')
      .get<boolean>('saveBeforeTest', true);
    if (isWanted) {
      await Promise.all(
        sources.filter(({ isDirty }) => isDirty).map(saveDocument),
      );
    }
    return sources;
  };

  const unsavedFiles = (
    { root }: Project,
    sources: readonly TextDocument[],
  ): string[] =>
    sources
      .filter(({ isDirty }) => isDirty)
      .map(({ uri }) => projectPath(root, uri.fsPath));

  const warnAboutUnsaved = (
    run: TestRun,
    project: Project,
    sources: readonly TextDocument[],
  ): void => {
    const files = unsavedFiles(project, sources);
    if (files.length === 0) return;
    run.appendOutput(
      toTerminalText(
        `Not saved, so blood runs the old text: ${files.join(', ')}\n\n`,
      ),
    );
  };

  /** Lists the tests again if a change is not in the tree yet. */
  const catchUp = async (
    project: Project,
    sources: readonly TextDocument[],
  ): Promise<void> => {
    if (project.listingSince !== undefined) await project.listing.join();
    // blood reads the files, and an open one can be unsaved or deleted.
    const saved = await Promise.all(
      sources.map(async ({ uri: { fsPath } }) => ({
        file: projectPath(project.root, fsPath),
        signature: testSignature((await readText(fsPath)) ?? ''),
      })),
    );
    const key = listingKey(project);
    const isBehind =
      timers.has(key) ||
      saved.some(
        ({ file, signature }) =>
          signature !== (project.signatures.get(file) ?? ''),
      );
    if (!isBehind) return;
    clearTimeout(timers.get(key));
    timers.delete(key);
    await project.listing.rerun();
  };

  const choiceOf = (item: TestItem): Choice => {
    const file = owners.has(item) ? undefined : item.parent;
    const known = new Set(Array.from(file?.children ?? [], ([name]) => name));
    return { item, file, known };
  };

  const ownerOf = ({ item, file }: Choice): Project | undefined =>
    owners.get(file ?? item);

  /**
   * Prepares the projects of a request and returns the items to run, or
   * undefined for all. It can outlive a cancelled run, whose output is closed.
   */
  const prepare = async (
    run: TestRun,
    { include }: TestRunRequest,
    signal: AbortSignal,
  ): Promise<readonly TestItem[] | undefined> => {
    if (projects.size === 0) await findProjects.join();
    // A listing can detach an item from its file.
    const wanted = include?.map(choiceOf);
    const affected = wanted ? new Set(wanted.map(ownerOf)) : projects.values();
    await Promise.all(
      Array.from(affected, async (project) => {
        if (!project) return;
        const sources = await saveSources(project);
        if (signal.aborted) return;
        warnAboutUnsaved(run, project, sources);
        await catchUp(project, sources);
      }),
    );
    if (signal.aborted) return [];
    return wanted?.flatMap((choice) => {
      const current = currentItem(choice);
      if (current) return [current];
      run.appendOutput(
        toTerminalText(`${choice.item.id} no longer exists.\n\n`),
      );
      return [];
    });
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
      later(listingKey({ root }), LISTING_DELAY_MS, listing.rerun);
    }
  };

  const followTyping = (document: TextDocument): void => {
    if (!isBloodFile(document)) return;
    const path = document.uri.fsPath;
    for (const { root, files } of projects.values()) {
      const item = files.get(projectPath(root, path));
      if (!item) continue;
      later(`type ${path}`, TYPING_DELAY_MS, () =>
        updatePositions(item, document.getText()),
      );
      return;
    }
  };

  const select = async (
    include: readonly TestItem[] | undefined,
    exclude: readonly TestItem[] | undefined,
    { needs }: TestMode,
  ): Promise<Selection[]> => {
    const included = include ?? [...projects.values()].map(({ item }) => item);
    const excluded = new Set(exclude);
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
      if (item) {
        const known = failures.get(item) ?? new Map<string, TestFailure>();
        // The last one has to be at the end, also when it is not new.
        known.delete(text);
        failures.set(item, known.set(text, failure));
      }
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

  /** Runs the tests again for which another run can say more. */
  const complete = async (
    { root }: Project,
    first: TestReport,
    mode: TestMode,
    signal: AbortSignal,
  ): Promise<TestReport> => {
    let report = first;
    for (const { reason, args: modeArgs, environment } of retriesAfter(mode)) {
      const names = namesToRetry(report, reason);
      for (const command of planTestCommands(names, false, modeArgs)) {
        // oxlint-disable-next-line no-await-in-loop
        const result = await session.run(root, command.args, {
          signal,
          environment,
        });
        const second = readTestReport(result, command.names);
        report = mergeRetry(report, second, reason);
      }
    }
    return report;
  };

  const runSelection = async (
    run: TestRun,
    selection: Selection,
    mode: TestMode,
    signal: AbortSignal,
  ): Promise<void> => {
    const { project, items, isWhole } = selection;
    if (items.size === 0 && project.state === 'Listed') return;

    for (const { args, names } of planTestCommands(
      [...items.keys()],
      isWhole,
      mode.args,
    )) {
      for (const name of names) {
        const item = items.get(name);
        if (item) run.started(item);
      }
      // One command at a time: they share the store of the project.
      // oxlint-disable-next-line no-await-in-loop
      const result = await session.run(project.root, args, {
        signal,
        environment: mode.environment,
      });
      const first = readTestReport(result, names);
      // oxlint-disable-next-line no-await-in-loop
      const report = await complete(project, first, mode, signal);
      // oxlint-disable-next-line no-await-in-loop
      await publish(run, selection, report);
    }
  };

  /** Tells whether the tests have run to the end. */
  const runSelections = async (
    request: TestRunRequest,
    stopped: AbortSignal,
    mode: TestMode,
    selectionsFor: (
      run: TestRun,
      signal: AbortSignal,
    ) => Promise<readonly Selection[]>,
  ): Promise<boolean> => {
    const run = controller.createTestRun(request);
    const cancellation = new AbortController();
    const listener = run.token.onCancellationRequested(() =>
      cancellation.abort(),
    );
    const signal = AbortSignal.any([
      lifetime.signal,
      stopped,
      cancellation.signal,
    ]);

    try {
      // A listing can take long. It goes on without a cancelled run, because
      // the tree needs it anyway.
      const selections = await untilAborted(signal, selectionsFor(run, signal));
      if (!selections || signal.aborted) return false;
      for (const { items } of selections) {
        for (const item of items.values()) run.enqueued(item);
      }
      for (const selection of selections) {
        // blood already uses every core for one project.
        // oxlint-disable-next-line no-await-in-loop
        await runSelection(run, selection, mode, signal);
      }
      return !signal.aborted;
    } finally {
      listener.dispose();
      run.end();
    }
  };

  const runTests = async (
    request: TestRunRequest,
    token: CancellationToken | undefined,
    mode: TestMode,
  ): Promise<void> => {
    const cancellation = new AbortController();
    const cancel = (): void => cancellation.abort();
    const listener = token?.onCancellationRequested(cancel);
    if (token?.isCancellationRequested) cancel();
    try {
      await runSelections(
        request,
        cancellation.signal,
        mode,
        async (run, signal) =>
          select(await prepare(run, request, signal), request.exclude, mode),
      );
    } finally {
      listener?.dispose();
    }
  };

  /** Asks blood what the results of the tests depend on. */
  const conesOf = async (
    { project, items, isWhole }: Selection,
    signal: AbortSignal,
  ): Promise<Cones> => {
    const names = [...items.keys()];
    const cones = new Map<string, string>();
    for (const { args } of planTestCommands(names, isWhole, ['--list'])) {
      // oxlint-disable-next-line no-await-in-loop
      const result = await session.run(project.root, args, {
        signal,
        timeoutMs: LISTING_TIMEOUT_MS,
      });
      for (const [name, cone] of readCones(result)) cones.set(name, cone);
    }
    return new Map(names.map((name) => [name, cones.get(name)]));
  };

  const placeOf = (item: TestItem): TestPlace[] => {
    const file = owners.has(item) ? item : item.parent;
    const project = file && owners.get(file);
    if (!project) return [];
    const { root } = project;
    if (project.item === item) return [{ root }];
    return file === item
      ? [{ root, file: item.id }]
      : [{ root, file: file.id, test: item.id }];
  };

  const itemAt = ({ root, file, test }: TestPlace): TestItem | undefined => {
    const project = projects.get(root);
    if (file === undefined) return project?.item;
    const fileItem = project?.files.get(file);
    return test === undefined ? fileItem : fileItem?.children.get(test);
  };

  /**
   * Runs the chosen tests after each save that can change their results. The
   * open places wait until blood can list the tests of their project.
   */
  const runOnSave = async (
    { include, exclude, profile }: TestRunRequest,
    token: CancellationToken,
    open: WatchedTests = { include: undefined, exclude: [] },
  ): Promise<void> => {
    let choices = include?.map(choiceOf);
    let excluded = exclude ?? [];
    let openChoices = open.include ?? [];
    let openExcluded = open.exclude;
    const keep = (): void => {
      if (token.isCancellationRequested) return;
      watches.set(token, {
        include: choices && [
          ...choices.flatMap((choice) =>
            placeOf(currentItem(choice) ?? choice.item),
          ),
          ...openChoices,
        ],
        exclude: [...excluded.flatMap(placeOf), ...openExcluded],
      });
    };
    lifetime.signal.addEventListener('abort', keep, { once: true });
    if (projects.size === 0) await findProjects.join();
    if (token.isCancellationRequested || lifetime.signal.aborted) {
      lifetime.signal.removeEventListener('abort', keep);
      return;
    }
    const selected = new Map<string, Selection>();

    /** Tells whether it is certain which tests of a project are chosen. */
    const settleIn = async (project: Project): Promise<boolean> => {
      const isHere = ({ root }: TestPlace): boolean => root === project.root;
      const isOther = (place: TestPlace): boolean => !isHere(place);
      if (![...openChoices, ...openExcluded].some(isHere)) return true;
      if (project.state !== 'Listed') await project.listing.rerun();
      if (project.state !== 'Listed') return false;
      const itemsAt = (places: readonly TestPlace[]): TestItem[] =>
        places.filter(isHere).flatMap((place) => itemAt(place) ?? []);
      choices = choices && [...choices, ...itemsAt(openChoices).map(choiceOf)];
      excluded = [...excluded, ...itemsAt(openExcluded)];
      openChoices = openChoices.filter(isOther);
      openExcluded = openExcluded.filter(isOther);
      return true;
    };

    const selectIn = async (
      project: Project,
    ): Promise<Selection | undefined> => {
      if (!(await settleIn(project))) return undefined;
      choices = choices?.map((choice) => {
        const current = currentItem(choice);
        return current ? choiceOf(current) : choice;
      });
      const items = choices
        ?.filter((choice) => ownerOf(choice) === project)
        .map(({ item }) => item);
      const [selection] = await select(
        items ?? [project.item],
        excluded,
        PLAIN_RUN,
      );
      return selection;
    };
    const onSave = createTestsOnSave(
      choices
        ? new Set([
            ...choices.flatMap((choice) => ownerOf(choice)?.root ?? []),
            ...openChoices.map(({ root }) => root),
          ])
        : [...projects.keys()],
      {
        // blood reads the files, so a result would belong to an older text.
        isSaved: async (root) => {
          const project = projects.get(root);
          if (!project) return true;
          const files = unsavedFiles(project, await openSources(project));
          if (files.length === 0) return true;
          output.info(
            `Tests on save wait for unsaved text: ${files.join(', ')}`,
          );
          return false;
        },
        look: async (root, stopped) => {
          const signal = AbortSignal.any([lifetime.signal, stopped]);
          const project = projects.get(root);
          if (!project) return undefined;
          const catchingUp = openSources(project).then((sources) =>
            catchUp(project, sources),
          );
          await untilAborted(signal, catchingUp);
          if (signal.aborted) return undefined;
          const selection = await untilAborted(signal, selectIn(project));
          if (!selection) return undefined;
          selected.set(root, selection);
          return conesOf(selection, signal);
        },
        run: async (root, names, stopped) => {
          const selection = selected.get(root);
          if (!selection) return false;
          const { project, isWhole } = selection;
          const wanted = new Set(names);
          const items = new Map(
            [...selection.items].filter(([name]) => wanted.has(name)),
          );
          return runSelections(
            new TestRunRequest([...items.values()], undefined, profile, true),
            stopped,
            PLAIN_RUN,
            () =>
              Promise.resolve([
                {
                  project,
                  items,
                  isWhole: isWhole && items.size === selection.items.size,
                },
              ]),
          );
        },
        onError: (error) => {
          output.error(error instanceof Error ? error : String(error));
        },
      },
    );
    const listener = workspace.onDidSaveTextDocument((document) => {
      if (!isBloodFile(document) || !isInProject(document.uri)) return;
      const save = async (): Promise<void> => {
        const root = await session.rootFor(document.uri);
        const project = root === undefined ? undefined : projects.get(root);
        const isChosen =
          !choices ||
          choices.some((choice) => ownerOf(choice) === project) ||
          openChoices.some((place) => place.root === root);
        if (project && isChosen) onSave.saved(project.root);
      };
      background(save());
    });
    const stop = (): void => {
      listener.dispose();
      onSave.stop();
      lifetime.signal.removeEventListener('abort', keep);
      lifetime.signal.removeEventListener('abort', stop);
    };
    token.onCancellationRequested(stop);
    lifetime.signal.addEventListener('abort', stop, { once: true });
  };

  /** Goes on with tests on save after the extension has started again. */
  const resume = async (
    token: CancellationToken,
    { include, exclude }: WatchedTests,
    profile: TestRunProfile,
  ): Promise<void> => {
    await findProjects.join();
    const places = [...(include ?? []), ...exclude];
    await Promise.all(
      [...projects.values()]
        .filter(
          ({ root, state }) =>
            state === 'Unlisted' && places.some((place) => place.root === root),
        )
        .map(({ listing }) => listing.join()),
    );
    // The next start tries again.
    if (lifetime.signal.aborted) return;
    watches.delete(token);
    if (token.isCancellationRequested) return;
    // Without a listing nobody knows whether an item still exists.
    const isOpen = (place: TestPlace): boolean => {
      const project = projects.get(place.root);
      return !!project && project.state !== 'Listed' && !itemAt(place);
    };
    const items = include?.flatMap((place) => itemAt(place) ?? []);
    const open = {
      include: include?.filter(isOpen),
      exclude: exclude.filter(isOpen),
    };
    if (items?.length === 0 && open.include?.length === 0) {
      output.info('Tests on save have ended: the chosen tests are gone.');
      return;
    }
    await runOnSave(
      new TestRunRequest(
        items,
        exclude.flatMap((place) => itemAt(place) ?? []),
        profile,
        true,
      ),
      token,
      open,
    );
  };

  const runByName: RunTestsByName = async (root, names) => {
    if (lifetime.signal.aborted) return [];
    const project = addProject(root);
    const findItems = (): ReadonlyMap<string, TestItem> =>
      new Map(
        [...project.files.values()].flatMap(({ children }) => [...children]),
      );
    let items = findItems();
    // A save just before this can have added tests.
    if (names.some((name) => !items.has(name))) {
      await project.listing.rerun();
      items = findItems();
    }
    const known = names.flatMap((name) => items.get(name) ?? []);
    if (known.length > 0) {
      await runTests(new TestRunRequest(known), undefined, PLAIN_RUN);
    }
    return names.filter((name) => !items.has(name));
  };

  for (const { label, needs } of testModes(readSettings())) {
    const profile = controller.createRunProfile(
      label,
      TestRunProfileKind.Run,
      (request, token) => {
        if (request.continuous) return runOnSave(request, token);
        // The numbers in the settings can have changed since then.
        const mode = testModes(readSettings()).find(
          (candidate) => candidate.label === label,
        );
        return runTests(request, token, mode ?? PLAIN_RUN);
      },
      label === PLAIN_RUN.label,
      needs && MODE_TAGS[needs],
      label === PLAIN_RUN.label,
    );
    if (label !== PLAIN_RUN.label) continue;
    for (const [token, watched] of watches) {
      background(resume(token, watched, profile));
    }
  }

  /** The smallest input with which a test failed last, so that it fails again. */
  const failedInput = (
    item: TestItem,
  ): { seed: string; draws: readonly string[] } | undefined => {
    const last = [...(failures.get(item)?.values() ?? [])].findLast(
      ({ replay }) => replay,
    );
    if (!last?.replay) return undefined;
    const { smallest, token } = last.replay;
    return decodeToken(smallest ?? token);
  };

  /** A program does not know that a test rejects its input, but blood does. */
  const rejectsSeed = async (
    root: string,
    item: TestItem,
    seed: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    // Only a tape can reject something.
    if (inputsOf.get(item)?.hasInputs !== true) return false;
    const args = ['test', `-k=${item.id}`, '--exact', '--seed', seed, '--json'];
    const result = await session.run(root, args, { signal });
    return result._tag === 'Exited' && rejectsInput(result.stdout, item.id);
  };

  const debugItem = async (
    run: TestRun,
    { root }: Project,
    item: TestItem,
    file: string,
    signal: AbortSignal,
  ): Promise<void> => {
    const failed = failedInput(item);
    const { seed, draws } = failed ?? { seed: '0', draws: [] };
    const isSeeded = inputsOf.get(item)?.isSeeded === true;
    if (isSeeded) {
      const input = [
        `seed ${seed}`,
        ...(draws.length > 0 ? [`draws ${draws.join(', ')}`] : []),
      ].join(', ');
      run.appendOutput(
        toTerminalText(
          failed
            ? `Debugging the last failure of this test: ${input}\n`
            : `Debugging this test with ${input}. To debug a failure with another seed, run the test first.\n`,
        ),
        undefined,
        item,
      );
    }
    run.started(item);
    const ended = await debugTest(
      {
        root,
        file: projectPath(root, file),
        name: item.id,
        seed,
        draws,
      },
      run,
      signal,
    );
    if (ended._tag !== 'Exited') return run.skipped(item);
    if (ended.code !== 0) {
      if (!failed && (await rejectsSeed(root, item, seed, signal))) {
        run.appendOutput(
          toTerminalText(
            `The test itself rejects the input of seed ${seed}, for example with \`assume\`. So its failure in the debugger does not count.\n`,
          ),
          undefined,
          item,
        );
        return run.skipped(item);
      }
      return run.failed(
        item,
        new TestMessage(
          `The test failed in the debugger (exit status ${ended.code}). The debug console has its output.`,
        ),
      );
    }
    // One seed says nothing about the others.
    if (isSeeded) run.skipped(item);
    else run.passed(item);
  };

  const debugSelected = async (
    request: TestRunRequest,
    token: CancellationToken,
  ): Promise<void> => {
    const run = controller.createTestRun(request, 'Debug');
    const cancellation = new AbortController();
    const cancel = (): void => cancellation.abort();
    const listeners = Disposable.from(
      token.onCancellationRequested(cancel),
      // Stop and Restart of the debugger cancel only the run.
      run.token.onCancellationRequested(cancel),
    );
    if (token.isCancellationRequested) cancel();
    const signal = AbortSignal.any([lifetime.signal, cancellation.signal]);
    try {
      const selections = await untilAborted(
        signal,
        prepare(run, request, signal).then((chosen) =>
          select(chosen, request.exclude, PLAIN_RUN),
        ),
      );
      if (!selections || signal.aborted) return;
      const [first, ...others] = selections.flatMap(({ project, items }) =>
        [...items.values()].map((item) => ({ project, item })),
      );
      if (!first?.item.uri) {
        const refused = selections
          .map(({ project }) => project.item)
          .find(({ error }) => error !== undefined);
        // The item of the only project is not in the tree.
        if (refused?.error !== undefined && !isFlat) {
          run.errored(refused, new TestMessage(refused.error));
          return;
        }
        void window.showInformationMessage(
          typeof refused?.error === 'string'
            ? `Blood cannot list the tests: ${refused.error}`
            : NO_TESTS,
        );
        return;
      }
      if (others.length > 0) {
        void window.showInformationMessage(
          'Blood debugs one test at a time. Choose a single test.',
        );
        return;
      }
      const { project, item } = first;
      await debugItem(run, project, item, first.item.uri.fsPath, signal);
    } finally {
      listeners.dispose();
      run.end();
    }
  };
  controller.createRunProfile(
    'Debug',
    TestRunProfileKind.Debug,
    debugSelected,
    true,
  );

  /** Runs one test with other arguments and shows the result as usual. */
  const runAgain = async (
    project: Project,
    item: TestItem,
    label: string,
    args: readonly string[],
  ): Promise<void> => {
    const request = new TestRunRequest([item]);
    const run = controller.createTestRun(request, label);
    const cancellation = new AbortController();
    const listener = run.token.onCancellationRequested(() =>
      cancellation.abort(),
    );
    const signal = AbortSignal.any([lifetime.signal, cancellation.signal]);
    try {
      run.started(item);
      warnAboutUnsaved(run, project, await saveSources(project));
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

  const updateSnapshot = async (
    project: Project,
    item: TestItem,
  ): Promise<void> => {
    await saveSources(project);
    if (item.uri && unsavedText(item.uri.fsPath) !== undefined) {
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

  /**
   * VS Code passes the test and the message that a menu was opened on. The
   * message can be older than this extension host, and then only its text
   * tells which case failed.
   */
  const registerAction = (
    name: string,
    act: (
      project: Project,
      item: TestItem,
      failure: TestFailure,
    ) => Promise<void> | undefined,
  ): Disposable =>
    commands.registerCommand(
      `bloodTools.test.${name}`,
      async ({
        test: item,
        message,
      }: {
        readonly test?: TestItem;
        readonly message?: TestMessage;
      } = {}) => {
        if (!item || !message) return;
        const text =
          typeof message.message === 'string'
            ? message.message
            : message.message.value;
        const failure = failures.get(item)?.get(text) ?? {
          message: text,
          replay: readReplay(text),
        };
        const project = item.parent && owners.get(item.parent);
        const action = project && act(project, item, failure);
        if (action) await action;
        else {
          void window.showWarningMessage(
            `Run "${item.label}" again first: this result is from an earlier session or the test has changed.`,
          );
        }
      },
    );
  const actions = Disposable.from(
    registerAction(
      'replay',
      (project, item, { replay }) =>
        replay &&
        runAgain(project, item, 'Replay', replayArgs(replay, replay.token)),
    ),
    registerAction('replaySmallest', (project, item, { replay }) =>
      replay?.smallest === undefined
        ? undefined
        : runAgain(
            project,
            item,
            'Replay Smallest Input',
            replayArgs(replay, replay.smallest),
          ),
    ),
    registerAction('trace', (project, item, { replay }) =>
      runAgain(
        project,
        item,
        'Trace',
        replay
          ? ['--replay', replay.smallest ?? replay.token, '--trace']
          : ['--trace', item.id],
      ),
    ),
    registerAction(
      'copyReplay',
      (_project, _item, { replay }) =>
        replay && Promise.resolve(env.clipboard.writeText(replay.command)),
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
  const checkSaved = (uri: Uri): void => background(checkFile(uri, false));
  const checkCreated = (uri: Uri): void => background(checkFile(uri, true));
  // A folder that was moved here is one event, without its files.
  const checkCreatedFolder = async (uri: Uri): Promise<void> => {
    if (!isInProject(uri)) return;
    for (const file of await listBloodFiles(uri.fsPath, isOwnSource)) {
      checkCreated(Uri.file(file));
    }
  };
  for (const document of workspace.textDocuments) {
    background(showDocument(document));
  }

  const subscriptions = Disposable.from(
    actions,
    watcher,
    watcher.onDidCreate(checkCreated),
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
  return { runByName, dispose: () => subscriptions.dispose() };
};
