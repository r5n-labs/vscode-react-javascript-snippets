/**
 * Blood builds only functions for a debugger, not tests. So a private copy of
 * the project gets the test as a function, with a small program that runs it.
 * Everything here is free of the VS Code API.
 */

import { isSourcePath } from './mirror';
import { findNamespaces, maskLiterals } from './scan';
import { bodyAfter } from './statements';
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
/** The part of a file name that makes blood leave the file out of a build. */
const TEST_FILE = /_tests\.blood$/;

/** `text` without its characters, but with its lines. */
const blank = (text: string): string => text.replaceAll(/[^\r\n]/g, ' ');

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
    const { root, file, name, seed }: Record<string, unknown> = JSON.parse(
      decodeURIComponent(encoded),
    );
    const isValid =
      typeof root === 'string' &&
      typeof file === 'string' &&
      typeof name === 'string' &&
      typeof seed === 'string' &&
      /^\d{1,20}$/.test(seed) &&
      isSourcePath(file);
    return isValid ? { root, file, name, seed } : undefined;
  } catch {
    return undefined;
  }
};

/** Where the changed source of a test belongs in the copy of its project. */
export const copiedTestFile = (file: string): string =>
  file.replace(TEST_FILE, '_tests_debugged.blood');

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
    if (index === 0) return name === 'seed' && type === 'u64' ? [seed] : [];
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
  { file, name, seed }: Omit<DebuggedTest, 'root'>,
  failures: readonly string[],
): TestProgram | NoTestProgram => {
  const test = locateTests(text, [name]).get(name);
  if (!test) return refuse(`${file} no longer has the test ${name}`);

  const code = maskLiterals(text);
  let line = 0;
  let lineStart = 0;
  for (; line < test.line; line += 1) {
    lineStart = code.indexOf('\n', lineStart) + 1;
  }
  const nameEnd = lineStart + test.endColumn + 1;
  const keyword = code.lastIndexOf('test', lineStart + test.startColumn - 1);
  const body = bodyAfter(code, nameEnd);
  if (!body || keyword < lineStart) {
    return refuse(`the brackets of ${name} do not match`);
  }
  const parameters = readParameters(code, nameEnd);
  const values = argumentsFor(parameters, seed);
  if (values === undefined) {
    return refuse(
      `blood makes the input of ${name} in a way that a debugger cannot repeat. Only the parameters "seed: u64" and, after it, "std.Tape" are possible`,
    );
  }

  const namespace = findNamespaces(code.slice(0, keyword)).at(-1);
  const start = attributesAbove(code, keyword).at(-1)?.start ?? keyword;
  const errors =
    failures.length === 0 ? '' : ` fails { ${failures.join(', ')} }`;
  const list = parameters.length === 0 ? '()' : '';
  const tape =
    parameters.length > 1
      ? `let ${TAPE}: std.Tape = std.tape.fresh(${seed}); `
      : '';
  const call = `${TEST_FUNCTION}(${values})${errors === '' ? '' : '?'}`;
  return {
    _tag: 'TestProgram',
    entry: [namespace?.name, START_FUNCTION].filter(Boolean).join('.'),
    lines: {
      first: test.line + 1,
      last: text.slice(0, body.end).split('\n').length,
      end: text.split('\n').length,
    },
    text: [
      text.slice(0, start),
      blank(text.slice(start, keyword)),
      `fn ${TEST_FUNCTION}${list}`,
      text.slice(nameEnd, body.start - 1).trimEnd(),
      ` needs { std.r#test.Asserts }${errors} `,
      text.slice(body.start - 1),
      // A namespace goes on to the next one, so this can stand at the end.
      namespace ? `\n\nnamespace ${namespace.written}` : '',
      // In a test of its own, blood provides this service.
      `\n\nfn ${START_FUNCTION}()${errors} { provide { std.r#test.RecordAsserts } { ${tape}${call} } }\n`,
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
