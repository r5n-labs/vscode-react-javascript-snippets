/**
 * Turns the JSON of `blood map` and `blood test` into plain data for the Test
 * Explorer. Everything here is free of the VS Code API.
 */

import type { ProcessResult } from './process';
import {
  findNamespaces,
  matchesQualifiedName,
  scanDeclarations,
  type Declaration,
  maskSkipped,
} from './scan';
import {
  describeTrace,
  type Replay,
  type TestMode,
  type TraceEvent,
} from './testReplay';

export type ListedTest = {
  /** The full name, such as `app.math.adds`. It is unique in a project. */
  readonly name: string;
  /** Relative to the project root, with forward slashes. */
  readonly file: string;
};

export type TestListing =
  | { readonly _tag: 'Listed'; readonly tests: readonly ListedTest[] }
  | { readonly _tag: 'Refused'; readonly reason: string }
  | { readonly _tag: 'Cancelled' };

export type SourceLocation = {
  /** As blood prints it: relative to the project root. */
  readonly file: string;
  /** Zero-based. */
  readonly line: number;
  /** Zero-based and counted in Unicode scalars, or undefined for a line. */
  readonly column: number | undefined;
};

/**
 * Why another run can say more: other blood commands stopped this one, the
 * virtual machine reached a limit, or blood shortened the values.
 */
export type RetryReason = 'Superseded' | 'VmLimit' | 'Cut';

export type TestFailure = {
  readonly message: string;
  readonly location?: SourceLocation | undefined;
  readonly comparison?:
    | { readonly actual: string; readonly expected: string }
    | undefined;
  /** A generated case that can run again. */
  readonly replay?: Replay | undefined;
  /** The printed values of a failed assertion in the test without a place. */
  readonly unplaced?: string | undefined;
  /** Whether blood can write the received text into the source. */
  readonly isSnapshot?: boolean | undefined;
  readonly retry?: RetryReason | undefined;
  /** Whether the virtual machine can run the test, which a trace needs. */
  readonly isTraceable?: boolean | undefined;
};

export type TestOutcome = {
  /** What the test wrote and what blood reported about it; may be empty. */
  readonly output: string;
} & (
  | { readonly _tag: 'Passed' }
  | { readonly _tag: 'Skipped' }
  | { readonly _tag: 'Failed'; readonly failure: TestFailure }
  | { readonly _tag: 'Errored'; readonly failure: TestFailure }
);

export type TestReport = {
  /** Holds exactly the requested names. */
  readonly outcomes: ReadonlyMap<string, TestOutcome>;
  /** Refusals that belong to the request rather than to one test. */
  readonly problems: readonly TestFailure[];
};

export type TestCommand = {
  readonly args: readonly string[];
  readonly names: readonly string[];
};

type JsonRecord = Readonly<Record<string, unknown>>;

/** Without `--all`, blood prints only a summary for more than 40 tests. */
export const LIST_TESTS_ARGS: readonly string[] = [
  'map',
  '--kind',
  'test',
  '--all',
  '--json',
];

/**
 * macOS allows 1 MiB for arguments and environment together. This leaves ample
 * room for a large environment. Windows allows 32,767 characters for the whole
 * command line, in which some characters get a backslash.
 */
export const argumentLimit = (platform: string = process.platform): number =>
  platform === 'win32' ? 20_000 : 200_000;

const MAX_ERROR_OUTPUT = 4000;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textOf = (record: JsonRecord, key: string): string => {
  const value = record[key];
  return typeof value === 'string' ? value : '';
};

const recordsOf = (record: JsonRecord, key: string): readonly JsonRecord[] => {
  const value = record[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** Explains a process result that holds no usable answer. */
const describeProcess = (result: ProcessResult): string => {
  if (result._tag === 'Cancelled') return 'The command was cancelled.';
  if (result._tag === 'TimedOut') {
    return `blood did not finish within ${result.timeoutMs / 1000} seconds.`;
  }
  if (result._tag === 'SpawnFailed') {
    return `blood could not be started: ${result.message}`;
  }

  for (const stream of [result.stdout, result.stderr]) {
    const answer = parseJson(stream);
    if (!isRecord(answer)) continue;
    const diagnostics = Array.isArray(answer['diagnostics'])
      ? answer['diagnostics'].filter((entry) => typeof entry === 'string')
      : [];
    if (diagnostics.length > 0) return diagnostics.join('\n');
    const message = textOf(answer, 'message');
    if (message !== '') return message;
  }

  const errorOutput = result.stderr.trim().slice(-MAX_ERROR_OUTPUT);
  return errorOutput === ''
    ? `blood exited with status ${result.code} without a readable answer.`
    : `blood exited with status ${result.code}: ${errorOutput}`;
};

export const readTestListing = (result: ProcessResult): TestListing => {
  if (result._tag === 'Cancelled') return { _tag: 'Cancelled' };

  const answer =
    result._tag === 'Exited' ? parseJson(result.stdout) : undefined;
  if (!Array.isArray(answer)) {
    return { _tag: 'Refused', reason: describeProcess(result) };
  }
  return {
    _tag: 'Listed',
    tests: answer.filter(isRecord).flatMap((row) => {
      const name = textOf(row, 'name');
      const file = textOf(row, 'file');
      // VS Code refuses test ids with a NUL, and one would hide all others.
      const isShown =
        row['kind'] === 'test' && file !== '' && !name.includes('\0');
      return isShown ? [{ name, file }] : [];
    }),
  };
};

/** The tests of a file with the name that the `namespace` above gives them. */
const scanTests = (
  text: string,
): { readonly fullName: string; readonly declaration: Declaration }[] => {
  const declarations = scanDeclarations(text).filter(
    ({ kind }) => kind === 'test' || kind === 'prop',
  );
  if (declarations.length === 0) return [];
  // Text in a string can have a line that starts with `namespace`.
  const namespaces = maskSkipped(text)
    .split('\n')
    .flatMap((content, line) => {
      const [namespace] = findNamespaces(content);
      return namespace ? [{ name: namespace.name, line }] : [];
    });
  let passed = 0;
  return declarations.map((declaration) => {
    while ((namespaces[passed]?.line ?? Infinity) < declaration.line) {
      passed += 1;
    }
    const namespace = namespaces[passed - 1]?.name;
    return {
      fullName: [namespace, declaration.name].filter(Boolean).join('.'),
      declaration,
    };
  });
};

/**
 * Finds the declaration of each test of one file. A dotted title can match
 * more than one name, so the longest title wins: `app.b.c` is `test "b.c"`
 * before it is `test "c"`. The full name decides where a file repeats a title
 * in several namespaces.
 */
export const locateTests = (
  text: string,
  names: readonly string[],
): ReadonlyMap<string, Declaration> => {
  const tests = scanTests(text);
  const declarations = tests.map(({ declaration }) => declaration);
  const byFullName = new Map(
    tests.map(({ fullName, declaration }) => [fullName, declaration]),
  );
  const located = new Map<string, Declaration>();
  for (const name of names) {
    const exact = byFullName.get(name);
    let best = exact;
    for (const declaration of exact ? [] : declarations) {
      if (!matchesQualifiedName(name, declaration.name)) continue;
      if (best && best.name.length >= declaration.name.length) continue;
      best = declaration;
    }
    if (best) located.set(name, best);
  }
  return located;
};

/**
 * Everything in a file that decides which tests blood lists for it. While this
 * stays the same, a save needs no new listing, which matters because a listing
 * loads the whole project. It is empty for a file without tests.
 */
export const testSignature = (text: string): string => {
  const names = scanTests(text).map(({ fullName }) => fullName);
  return names.length === 0 ? '' : JSON.stringify(names);
};

/** Whether a file can belong to a project, judged by its path in a folder. */
export const isProjectSource = (relativePath: string): boolean =>
  !relativePath
    .split(/[\\/]/)
    .some(
      (segment) =>
        segment === 'target' ||
        segment === 'node_modules' ||
        (segment.startsWith('.') && segment !== '..'),
    );

/**
 * Tests are selected with `-k` and `--exact`, not as plain operands. blood
 * reads an operand as a path first, so `GET /` is refused and `parser` runs a
 * folder of that name. The joined form also accepts names that start with `-`.
 */
export const planTestCommands = (
  names: readonly string[],
  isWholeProject: boolean,
  modeArgs: readonly string[] = [],
  maxBytes: number = argumentLimit(),
): readonly TestCommand[] => {
  const start = ['test', '--json', ...modeArgs];
  if (isWholeProject) return [{ args: start, names }];

  const batches: string[][] = [];
  let size = Number.POSITIVE_INFINITY;
  for (const name of names) {
    // Besides its text, an argument costs a terminator and a pointer.
    const cost = Buffer.byteLength(name) + '-k='.length + 9;
    if (size + cost > maxBytes) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1)?.push(name);
    size += cost;
  }
  return batches.map((batch) => ({
    args: [...start, '--exact', ...batch.map((name) => `-k=${name}`)],
    names: batch,
  }));
};

const toLocation = (
  file: string | undefined,
  line: string | undefined,
  column?: string | undefined,
): SourceLocation | undefined =>
  file === undefined || line === undefined
    ? undefined
    : {
        file,
        line: Math.max(0, Number(line) - 1),
        column:
          column === undefined ? undefined : Math.max(0, Number(column) - 1),
      };

/** Reads the position of a compiler diagnostic. */
const readDiagnosticLocation = (text: string): SourceLocation | undefined => {
  const match =
    /^[ \t]*--> (.+):(\d+):(\d+)[ \t]*$/m.exec(text) ??
    / at (\S.*?\.blood):(\d+):(\d+)/.exec(text);
  return toLocation(match?.[1], match?.[2], match?.[3]);
};

/**
 * Splits `3 != 4`, which blood prints for a failed `assert 3 == 4`. Its own
 * helpers put the received value first. Shortened values and values that
 * contain the separator themselves would give a misleading diff, and `""` is
 * how `std.test.fail_msg` reports a label.
 */
const readComparison = (text: string): TestFailure['comparison'] => {
  const [actual, expected, ...rest] = text.split(' != ');
  if (!actual || !expected || rest.length > 0) return undefined;
  return expected === '""' || /…|<value not shown>|\bslice\(len=/.test(text)
    ? undefined
    : { actual, expected };
};

const describeAssert = (values: string): TestFailure =>
  values === ''
    ? { message: 'assert failed' }
    : {
        message: `assert failed: ${values}`,
        comparison: readComparison(values),
        ...(/"…? \(len \d+\)/.test(values) ? { retry: 'Cut' } : {}),
      };

const unescapeText = (text: string): string =>
  text.replaceAll(/\\([nt"\\])/g, (_, character: string) =>
    character === 'n' ? '\n' : character === 't' ? '\t' : character,
  );

/** `std.test.fail_msg("text")` prints `"text" != ""`. */
const describeLabel = (values: string): TestFailure => {
  const cut = /^"([\s\S]*)"… \(len \d+\) != ""/.exec(values);
  return cut
    ? { message: `${unescapeText(cut[1] ?? '')}…`, retry: 'Cut' }
    : { message: values.replace(/^"([\s\S]*)" != ""$/, '$1') };
};

/** Reads the text blood reports for a failed test. */
const describeFailure = (detail: string): TestFailure => {
  const vmValues = /^assertion_failed(?:: ([\s\S]*))?$/.exec(detail.trimEnd());
  if (vmValues) {
    const values = vmValues[1] ?? '';
    return { ...describeAssert(values), unplaced: values };
  }

  // The output of the test comes first, so only the last report counts.
  const start = Math.max(
    detail.lastIndexOf('blood failure: '),
    detail.lastIndexOf('blood trap: '),
  );
  const report = detail.slice(Math.max(0, start)).trimEnd();
  const [headline = ''] = report.split('\n', 1);

  const assert =
    /^blood failure: assert failed in (.+) \((?:(.+):(\d+)|site \d+)\)$/.exec(
      headline,
    );
  if (assert) {
    const [, definition = '', file, line] = assert;
    const values = report.slice(headline.length + 1);
    // The position inside an assertion helper says nothing about the test.
    if (definition.startsWith('std.test.fail_')) {
      return describeLabel(values);
    }
    if (!definition.startsWith('std.test.')) {
      return { ...describeAssert(values), location: toLocation(file, line) };
    }
    const snapshot = /^"expect: ([\s\S]*)" != "expect: ([\s\S]*)"$/.exec(
      values,
    );
    return snapshot
      ? {
          message: 'The text differs from the expected one.',
          comparison: {
            actual: unescapeText(snapshot[1] ?? ''),
            expected: unescapeText(snapshot[2] ?? ''),
          },
          isSnapshot: true,
        }
      : describeAssert(values);
  }

  const trap = /^blood trap: .+ at (\S.*?\.blood):(\d+)/.exec(headline);
  return {
    message: report
      .replace(/\nbacktrace:[\s\S]*$/, '')
      .replace(/^blood failure: /, ''),
    location: toLocation(trap?.[1], trap?.[2]),
  };
};

const describeRefusal = (why: string): TestFailure =>
  /(?:^|: )(?:superseded (?:before|K2) |source was superseded by )/.test(why)
    ? {
        message:
          'The source changed and another blood command ran before this test. Run the test again.',
        retry: 'Superseded',
      }
    : { message: why.trimEnd(), location: readDiagnosticLocation(why) };

const joinOutput = (parts: readonly string[]): string =>
  parts
    .map((part) => part.trimEnd())
    .filter((part) => part !== '')
    .join('\n');

const errored = (failure: TestFailure, output = ''): TestOutcome => ({
  _tag: 'Errored',
  failure,
  output,
});

const readObservation = (
  observation: JsonRecord,
  choice: JsonRecord,
): TestOutcome => {
  const detail = textOf(observation, 'detail');
  const rerun = textOf(observation, 'rerun');
  // `detail` already repeats what a failed test wrote.
  const streams = [
    textOf(observation, 'stdout'),
    textOf(observation, 'stderr'),
  ].filter((stream) => !detail.includes(stream));
  const output = joinOutput([
    ...streams,
    detail,
    rerun === '' ? '' : `Run again: ${rerun}`,
  ]);
  const stop = textOf(observation, 'stop');
  const isInVm = textOf(observation, 'engine') === 'vm';
  const token = textOf(observation, 'original');
  const generated =
    token === ''
      ? {}
      : {
          replay: {
            token,
            smallest: textOf(observation, 'reduced') || undefined,
            command: rerun,
          },
        };

  switch (stop) {
    case 'Complete':
      return { _tag: 'Passed', output };
    case 'Failed': {
      // With `--show-output` the whole report is here, else a short one.
      const stderr = textOf(observation, 'stderr');
      const { unplaced, ...failure } = describeFailure(
        stderr.includes('blood failure: ') ? stderr : detail,
      );
      const [frame] = recordsOf(observation, 'frames');
      const isInTest =
        frame !== undefined &&
        textOf(frame, 'symbol').endsWith(`:${textOf(choice, 'name')}`);
      return {
        _tag: 'Failed',
        output,
        failure: {
          ...failure,
          ...(isInTest && unplaced !== undefined ? { unplaced } : {}),
          ...generated,
          ...(isInVm || textOf(choice, 'tier') === 'Pure'
            ? { isTraceable: true }
            : {}),
        },
      };
    }
    case 'Timeout':
      return {
        _tag: 'Failed',
        output,
        failure: { message: detail, ...generated },
      };
    case 'Crash':
      return {
        _tag: 'Failed',
        output,
        failure: {
          message: `The test process crashed (${detail.trim().replace(/:$/, '')}).`,
          ...generated,
        },
      };
    case 'Drift':
      return {
        _tag: 'Errored',
        output,
        failure: {
          message: `The saved input no longer fits this test, because the test has changed (${detail}).`,
        },
      };
    default: {
      // `Gap` is a run without a verdict. blood counts it as refused, not as
      // failed.
      const message = `blood reached no verdict (${stop}): ${detail || 'no details'}`;
      const isLimit = isInVm && !detail.endsWith('were rejected');
      return {
        _tag: 'Errored',
        output,
        failure: isLimit
          ? {
              message: `${message}\n\nThe virtual machine of blood has limits for time, memory and recursion. This does not mean that the test fails.`,
              retry: 'VmLimit',
            }
          : { message },
      };
    }
  }
};

const settleAll = (
  names: readonly string[],
  outcome: TestOutcome,
): ReadonlyMap<string, TestOutcome> =>
  new Map(names.map((name) => [name, outcome]));

/**
 * Reads one `blood test --json` run. Every requested name gets an outcome,
 * whatever the process did, so that no test stays in the running state.
 */
export const readTestReport = (
  result: ProcessResult,
  names: readonly string[],
): TestReport => {
  if (result._tag === 'Cancelled') {
    return {
      outcomes: settleAll(names, { _tag: 'Skipped', output: '' }),
      problems: [],
    };
  }

  const answer =
    result._tag === 'Exited' ? parseJson(result.stdout) : undefined;
  if (!isRecord(answer) || !Array.isArray(answer['choices'])) {
    const failure = describeRefusal(describeProcess(result));
    return {
      outcomes: settleAll(names, errored(failure)),
      problems: [failure],
    };
  }

  const choices = recordsOf(answer, 'choices');
  const chosen = new Set(choices.map((choice) => textOf(choice, 'name')));
  const reported = new Map<string, TestOutcome>();
  for (const choice of choices) {
    const observation = choice['observation'];
    if (isRecord(observation)) {
      reported.set(
        textOf(choice, 'name'),
        readObservation(observation, choice),
      );
    }
  }
  for (const exclusion of recordsOf(answer, 'exclusions')) {
    reported.set(textOf(exclusion, 'name'), {
      _tag: 'Skipped',
      output: `Skipped: ${textOf(exclusion, 'why')}`,
    });
  }

  const requested = new Set(names);
  const problems: TestFailure[] = [];
  for (const refusal of recordsOf(answer, 'refusals')) {
    const name = textOf(refusal, 'name');
    const failure = describeRefusal(textOf(refusal, 'why'));
    if (!requested.has(name)) {
      // `--exact` also picks tests whose name ends with a requested one.
      if (!chosen.has(name)) problems.push(failure);
      continue;
    }
    // A refusal also overrules a pass, for example after an incomplete run.
    const known = reported.get(name)?._tag;
    // A skipped test is refused too when nothing else was asked for.
    if (known === undefined || known === 'Passed') {
      reported.set(name, errored(failure, failure.message));
    }
  }

  const missing = errored(
    problems[0] ?? {
      message:
        'blood reported no result for this test. It may have been renamed or removed since the tests were listed.',
    },
  );
  return {
    outcomes: new Map(
      names.map((name) => [name, reported.get(name) ?? missing]),
    ),
    problems,
  };
};

export type TestRetry = Omit<TestMode, 'label'> & {
  readonly reason: RetryReason;
};

/**
 * The runs that can say more after a run in `mode`, in the order to try them:
 * the answer to one can be the reason for the next.
 */
export const retriesAfter = ({
  args,
  environment,
  needs,
}: TestMode): readonly TestRetry[] => [
  { reason: 'Superseded', args, ...(environment ? { environment } : {}) },
  // Without the variable blood compiles the tests, which has no such limits.
  ...(environment ? [{ reason: 'VmLimit', args } as const] : []),
  // blood does not combine the option with a choice of seeds or a search.
  ...(needs
    ? []
    : [{ reason: 'Cut', args: [...args, '--show-output'] } as const]),
];

export const namesToRetry = (
  { outcomes }: TestReport,
  reason: RetryReason,
): readonly string[] =>
  [...outcomes].flatMap(([name, outcome]) =>
    'failure' in outcome && outcome.failure.retry === reason ? [name] : [],
  );

/** Puts the answers of a second run in the place of the first ones. */
export const mergeRetry = (
  first: TestReport,
  second: TestReport,
  reason: RetryReason,
): TestReport => ({
  outcomes: new Map([
    ...first.outcomes,
    // A failure with short values is better than no failure.
    ...[...second.outcomes].filter(
      ([, { _tag }]) => reason !== 'Cut' || _tag === 'Failed',
    ),
  ]),
  problems: first.problems.filter(({ retry }) => retry !== reason),
});

/** The calls of a `blood test --trace --json` run. */
export const readTrace = (result: ProcessResult): string | undefined => {
  const answer =
    result._tag === 'Exited' ? parseJson(result.stdout) : undefined;
  if (!isRecord(answer)) return undefined;
  const observation = recordsOf(answer, 'choices')[0]?.['observation'];
  if (!isRecord(observation)) return undefined;
  const history = recordsOf(observation, 'history').map(
    (event): TraceEvent => ({
      kind: event['kind'],
      symbol: textOf(event, 'symbol'),
    }),
  );
  const count = observation['events'];
  return history.length === 0
    ? undefined
    : describeTrace(history, typeof count === 'number' ? count : 0);
};

/** What `blood test --update` says about the snapshots it could not write. */
export const readSnapshotNotes = (result: ProcessResult): string[] => {
  const answer =
    result._tag === 'Exited' ? parseJson(result.stdout) : undefined;
  const notes = isRecord(answer) ? answer['expect_notes'] : undefined;
  return Array.isArray(notes)
    ? notes.filter((note) => typeof note === 'string')
    : [describeProcess(result)];
};

/** blood counts columns in Unicode scalars, VS Code in UTF-16 units. */
export const toUtf16Column = (line: string, scalarColumn: number): number => {
  let column = 0;
  let remaining = scalarColumn;
  for (const scalar of line) {
    if (remaining <= 0) break;
    column += scalar.length;
    remaining -= 1;
  }
  return column;
};

/** The Test Results view is a terminal, so a bare line feed only moves down. */
export const toTerminalText = (text: string): string =>
  text.replaceAll(/\r?\n/g, '\r\n');
