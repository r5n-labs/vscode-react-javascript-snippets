/**
 * Blood builds only functions for a debugger, not tests. So a private copy of
 * the project gets the test as a function, with a small program that runs it.
 * Everything here is free of the VS Code API.
 */

import { posix } from 'node:path';

import { isSourcePath } from './mirror';
import { findNamespaces, maskLiterals } from './scan';
import { bodyAfter, closingBracket } from './statements';
import { attributesAbove, readParameters } from './testReplay';
import { locateTests } from './testResults';

/** The test that a debug session runs. */
export type DebuggedTest = {
  /** The folder of its project. */
  readonly root: string;
  /** Its path in the project, with `/`. */
  readonly file: string;
  /** The full name, such as `app.math.adds two numbers`. */
  readonly name: string;
  /** What blood makes the input of the test from, if it has any. */
  readonly seed: string;
  /** Values that a search found. They take the place of those of the seed. */
  readonly draws: readonly string[];
};

/**
 * Where a program has the test, with lines from 1. The names of its functions
 * cannot tell: a linker can get only the first letters of them.
 */
export type TestLines = {
  readonly first: number;
  readonly last: number;
  /** What starts the test stands below the last line of the real file. */
  readonly end: number;
  /** From this column on, the code behind the head of the test has moved. */
  readonly shift: {
    readonly line: number;
    readonly from: number;
    readonly columns: number;
  };
};

export type TestProgram = {
  readonly _tag: 'TestProgram';
  /** The full name of the function to build. */
  readonly entry: string;
  readonly text: string;
  readonly lines: TestLines;
};

export type NoTestProgram = {
  readonly _tag: 'NoTestProgram';
  readonly reason: string;
};

const TEST_FUNCTION = 'blood_tools_test';
const START_FUNCTION = 'blood_tools_start';
const TAPE = 'blood_tools_tape';
const TAPE_TYPE = /^std\s*\.\s*Tape$/;
/** The names that make blood leave a file, or a folder, out of a build. */
const TEST_FILE = /(?:^tests|_tests?|_spec)(?=\.blood$)/;
const TEST_FOLDER = 'tests';
const COPY_SUFFIX = '_debugged';

/** The line at an offset, from 1. */
const lineAt = (text: string, offset: number): number =>
  text.slice(0, offset).split('\n').length;

/** The number of characters before an offset in its line. */
const columnAt = (text: string, offset: number): number =>
  offset - (text.lastIndexOf('\n', offset - 1) + 1);

/** `text` without its characters, but with its lines. */
const blank = (text: string): string => text.replaceAll(/[^\r\n]/g, ' ');

const isNumber = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{1,20}$/.test(value);

/**
 * A launch configuration carries the test as one text. VS Code replaces
 * variables such as `${command:x}` in a configuration, and the title of a test
 * can look like one.
 */
export const encodeTest = (test: DebuggedTest): string =>
  encodeURIComponent(JSON.stringify(test));

export const decodeTest = (encoded: unknown): DebuggedTest | undefined => {
  if (typeof encoded !== 'string') return undefined;
  try {
    const { root, file, name, seed, draws }: Record<string, unknown> =
      JSON.parse(decodeURIComponent(encoded));
    const isValid =
      typeof root === 'string' &&
      typeof file === 'string' &&
      typeof name === 'string' &&
      isNumber(seed) &&
      Array.isArray(draws) &&
      draws.every(isNumber) &&
      isSourcePath(file);
    return isValid ? { root, file, name, seed, draws } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Where a source belongs in the copy of its project, so that a build loads it.
 * `directory` is the folder of its package in the project, and keeps its name.
 */
export const copiedTestFile = (file: string, directory = ''): string => {
  const isBelow = directory !== '' && file.startsWith(`${directory}/`);
  const base = isBelow ? `${directory}/` : '';
  const folders = file.slice(base.length).split('/');
  const name = folders.pop() ?? '';
  return (
    base +
    [
      ...folders.map((folder) =>
        folder === TEST_FOLDER ? TEST_FOLDER + COPY_SUFFIX : folder,
      ),
      name.replace(TEST_FILE, `$&${COPY_SUFFIX}`),
    ].join('/')
  );
};

/** Puts the names of the project into a text that has those of the copy. */
export const withRealNames = (text: string, name: string): string => {
  const files = text.replaceAll(
    /(tests|_test|_spec)_debugged(?=\.blood\b|[\\/])/g,
    '$1',
  );
  if (!files.includes(TEST_FUNCTION)) return files;
  return files.replaceAll(
    // The linker writes `blood$app_app.blood_tools_test$` and a hash.
    /(?<![\w.#$])(?:blood\$)?[\w.#]*\bblood_tools_test(?:[#_][\da-f]+)*(?:\$[\da-f]{32})?/g,
    // A title can contain `$&`.
    () => name,
  );
};

/** Leaves out what the library writes for `blood test` and not for people. */
export const withoutMarks = (output: string): string =>
  output
    .replaceAll(/"\\x1eBLOOD_FAIL_MSG_V1\\x1f(.*?)\\x1e" != ""/gs, '$1')
    // oxlint-disable-next-line no-control-regex
    .replaceAll(/[^\n]*\x1eBLOOD_EXPECT_[^\n]*\x1e\n/g, '');

/** Takes back the shift of a test's first line in the errors of a build. */
export const withRealColumns = (
  output: string,
  file: string,
  { line, from, columns }: TestLines['shift'],
): string =>
  output.replaceAll(
    /([^\s\\/()]+\.blood):(\d+):(\d+)/g,
    (place, name: string, at: string, column: string) =>
      name === posix.basename(file) &&
      Number(at) === line &&
      Number(column) >= from
        ? `${name}:${at}:${Number(column) - columns}`
        : place,
  );

const refuse = (reason: string): NoTestProgram => ({
  _tag: 'NoTestProgram',
  reason,
});

/**
 * The arguments of the test. blood draws the values of other types in a way of
 * its own, and a session with other values than the failure would mislead.
 */
const argumentsFor = (
  parameters: ReturnType<typeof readParameters>,
  seed: string,
): string | undefined => {
  const values = parameters.flatMap(({ mode, name, type }, index) => {
    if (index === 0) {
      return mode === '' && name === 'seed' && type === 'u64' ? [seed] : [];
    }
    const isTape = index === 1 && TAPE_TYPE.test(type);
    return isTape ? [`${mode} ${TAPE}`.trim()] : [];
  });
  return values.length === parameters.length ? values.join(', ') : undefined;
};

/**
 * Writes the test as a function on the same lines, so that every position in
 * the program is also the one in the real file. `failures` are the errors that
 * can leave the test: a test may fail with any, and a function has to name them.
 */
export const writeTestProgram = (
  text: string,
  { file, name, seed, draws }: Omit<DebuggedTest, 'root'>,
  failures: readonly string[],
): TestProgram | NoTestProgram => {
  const test = locateTests(text, [name]).get(name);
  if (!test) return refuse(`the test ${name} was not found in ${file}`);

  const code = maskLiterals(text);
  let line = 0;
  let lineStart = 0;
  for (; line < test.line; line += 1) {
    lineStart = code.indexOf('\n', lineStart) + 1;
  }
  const nameEnd = lineStart + test.endColumn + 1;
  const keyword = /\b(?:(?:pub|priv)\s+)?(test|prop)\s*$/.exec(
    code.slice(lineStart, lineStart + test.startColumn - 1),
  );
  const body = bodyAfter(code, nameEnd);
  if (!body || !keyword) return refuse(`the brackets of ${name} do not match`);

  if (keyword[1] === 'prop') {
    return refuse(
      `${name} is a \`prop\`. blood draws all its input, also \`seed\`, in a way that a debugger cannot repeat`,
    );
  }

  const parameters = readParameters(code, nameEnd);
  const values = argumentsFor(parameters, seed);
  if (values === undefined) {
    return refuse(
      `blood makes the input of ${name} in a way that a debugger cannot repeat. Only the parameters "seed: u64" and, after it, "std.Tape" are possible`,
    );
  }
  const list = nameEnd + code.slice(nameEnd).search(/\S/);
  const hasList = code[list] === '(';
  const headEnd = hasList ? (closingBracket(code, list) ?? list) + 1 : nameEnd;
  const clause = code.slice(headEnd, body.start - 1).trim();

  const keywordStart = lineStart + keyword.index;
  const namespace = findNamespaces(code.slice(0, keywordStart)).at(-1);
  if (!namespace && findNamespaces(code.slice(body.end)).length > 0) {
    return refuse(
      `${name} stands above the first \`namespace\` of its file. Write a \`namespace\` line above it`,
    );
  }
  const start = attributesAbove(code, keywordStart).at(-1)?.start;
  const errors =
    failures.length === 0 ? '' : ` fails { ${failures.join(', ')} }`;
  // `test "x" provide { … } { … }` has no such form for a function.
  const hasLayers = clause.startsWith('provide');
  const head = [
    text.slice(0, start ?? keywordStart),
    blank(text.slice(start ?? keywordStart, keywordStart)),
    `fn ${TEST_FUNCTION}`,
    hasList ? text.slice(nameEnd, headEnd) : '()',
    // What follows stays as it is, because a comment can stand before the body.
    ` needs { std.r#test.Asserts }${errors}`,
    hasLayers ? ' {' : '',
  ].join('');
  const tape =
    draws.length === 0
      ? `std.tape.fresh(${seed})`
      : `std.Tape.replaying([${draws.join(', ')}])`;
  const input =
    parameters.length > 1 ? `let ${TAPE}: std.Tape = ${tape}; ` : '';
  const call = `${TEST_FUNCTION}(${values})${errors === '' ? '' : '?'}`;
  return {
    _tag: 'TestProgram',
    entry: [namespace?.name, START_FUNCTION].filter(Boolean).join('.'),
    lines: {
      first: test.line + 1,
      last: lineAt(text, body.end),
      end: lineAt(text, text.length),
      shift: {
        line: lineAt(text, headEnd),
        from: columnAt(head, head.length),
        columns: columnAt(head, head.length) - columnAt(text, headEnd),
      },
    },
    text: [
      head,
      text.slice(headEnd, body.end + 1),
      hasLayers ? ' }' : '',
      text.slice(body.end + 1),
      // A namespace goes on to the next one, so this can stand at the end.
      namespace ? `\n\nnamespace ${namespace.written}` : '',
      // In a test of its own, blood provides this service.
      `\n\nfn ${START_FUNCTION}()${errors} { provide { std.r#test.RecordAsserts } { ${input}${call} } }\n`,
    ].join(''),
  };
};

/**
 * The errors that blood wants a function to name, from the output of a build.
 * It names them one at a time, or all of them with `--all-errors`.
 */
export const missingFailures = (output: string): string[] => [
  ...new Set(
    Array.from(
      output.matchAll(/\bunhandled_failure: `([^`\n]+)` is not handled here/g),
      ([, name = '']) => name,
    ),
  ),
];

type TestList = {
  readonly choices?: readonly {
    readonly name?: unknown;
    readonly fibers?: unknown;
  }[];
  readonly refusals?: readonly {
    readonly name?: unknown;
    readonly why?: unknown;
  }[];
};

const readTestList = (listing: string): TestList => {
  try {
    return Object(JSON.parse(listing));
  } catch {
    return {};
  }
};

/** Whether a test has rejected its input itself, with `Tape.assume`. */
export const rejectsInput = (report: string, name: string): boolean =>
  readTestList(report).refusals?.some(
    (refusal) =>
      refusal.name === name && String(refusal.why).endsWith('were rejected'),
  ) === true;

/**
 * What `blood test --list --json` says about one test. Without a refusal and
 * without the test, for example after a timeout, nothing is known about it.
 */
export const readListedTest = (
  listing: string,
  name: string,
): { readonly isOnFibers: boolean; readonly refusal: string | undefined } => {
  const { choices = [], refusals = [] } = readTestList(listing);
  const test = choices.find((choice) => choice.name === name);
  const why = refusals[0]?.why;
  return {
    isOnFibers: test?.fibers === true,
    refusal: !test && typeof why === 'string' ? why.split('\n')[0] : undefined,
  };
};

/**
 * Says why a test of a correct project does not build as a function. What
 * blood says then is about a function that the user has never seen.
 */
export const explainRefusal = (
  output: string,
  text: string,
): string | undefined => {
  if (/service_wiring: .*(?:non-entry function|a program root)/.test(output)) {
    return 'it provides a part of the real system, such as std.sys.SystemFs, or a layer that needs one. Blood allows that only in a test and in `main`, and a debugger can run only functions';
  }
  const service = /service_wiring: this call needs `(?:[^`]*\.)?(\w+)`/.exec(
    output,
  )?.[1];
  // Without the `provide`, the test itself is wrong, and blood says it best.
  if (
    service !== undefined &&
    new RegExp(`\\bprovide\\s*\\{[^{}]*\\b${service}\\b`).test(text)
  ) {
    return `it provides ${service}, whose functions are not written in Blood. Blood allows that only in a test and in \`main\`, and a debugger can run only functions`;
  }
  if (output.includes('native link failed')) {
    return 'its package has C files or libraries of its own. They are not in the private copy of the project that is built for the debugger, so none of its tests can be debugged';
  }
  if (output.includes('exactly one build entry')) {
    return 'Blood leaves its file out of every program, for example because of `batches` or `unloaded` in package.blood';
  }
  return undefined;
};
