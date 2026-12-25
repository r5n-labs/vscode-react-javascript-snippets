/**
 * Generated test cases: which tests have them, what a replay token means and
 * how a trace reads. Everything here is free of the VS Code API.
 */

import { maskLiterals, type Declaration } from './scan';
import {
  closingBracket,
  findUnits,
  openingBracket,
  splitStatements,
  type Range,
} from './statements';

export type TestInputs = {
  /** Whether blood runs the test with several seeds. */
  readonly isSeeded: boolean;
  /** Whether it draws more than a seed, so that a search makes sense. */
  readonly hasInputs: boolean;
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
  }[];
  /** From `@tag("slow")`. */
  readonly tags: readonly string[];
};

export type Replay = {
  readonly token: string;
  /** The token of the smallest input that still fails, if blood found one. */
  readonly smallest: string | undefined;
  readonly command: string;
};

export type TestMode = {
  readonly label: string;
  readonly args: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  /** The mode makes sense only for these tests. */
  readonly needs?: 'isSeeded' | 'hasInputs';
};

export const PLAIN_RUN: TestMode = { label: 'Run', args: [] };

export const testModes = ({
  testSeeds,
  fuzzSeconds,
}: {
  readonly testSeeds: number;
  readonly fuzzSeconds: number;
}): readonly TestMode[] => [
  PLAIN_RUN,
  {
    label: 'Run with More Seeds',
    args: ['--seeds', String(testSeeds)],
    // Many seeds are much faster without compiling each test first.
    environment: { BLOOD_TEST_VM: '1' },
    needs: 'isSeeded',
  },
  {
    label: 'Fuzz',
    args: ['--fuzz', `${fuzzSeconds}s`],
    needs: 'hasInputs',
  },
  { label: 'Run Optimised', args: ['--release'] },
  { label: 'Run with Guard Pages', args: ['--guard'] },
  { label: 'Run with AddressSanitizer', args: ['--asan'] },
  { label: 'Run with ThreadSanitizer', args: ['--tsan'] },
  { label: 'Run with UndefinedBehaviorSanitizer', args: ['--ubsan'] },
];

/** Longer than any name of an attribute with the space after it. */
const MAX_ATTRIBUTE_NAME = 500;

type Parameter = {
  /** `mut`, `move` or empty. */
  readonly mode: string;
  readonly name: string;
  readonly type: string;
};

/** The parameters after the name of a test. */
export const readParameters = (code: string, nameEnd: number): Parameter[] => {
  const open = nameEnd + code.slice(nameEnd).search(/\S/);
  if (code[open] !== '(') return [];
  const end = closingBracket(code, open);
  if (end === undefined) return [];
  return splitStatements(code, { start: open + 1, end }, ',').flatMap(
    (range) => {
      const match = /^(?:(mut|move)\s+)?((?:r#)?\w+)\s*:\s*(\S.*)$/s.exec(
        code.slice(range.start, range.end),
      );
      if (!match) return [];
      const [, mode = '', name = '', type = ''] = match;
      return [{ mode, name, type: type.trimEnd() }];
    },
  );
};

/** Comments are blank in `code`, so the space can be of any length. */
const skipSpaceBefore = (code: string, offset: number): number => {
  let end = offset;
  while (end > 0 && /\s/.test(code[end - 1] ?? '')) end -= 1;
  return end;
};

type Attribute = {
  readonly name: string;
  readonly start: number;
  /** The content of its brackets, if it has any. */
  readonly content: Range | undefined;
};

/**
 * Walks up through the attributes that end at `end`, over comments too. The
 * nearest one comes first.
 */
export const attributesAbove = (code: string, end: number): Attribute[] => {
  const attributes: Attribute[] = [];
  let offset = skipSpaceBefore(code, end);
  while (offset > 0) {
    const close = offset - 1;
    const open = code[close] === ')' ? openingBracket(code, close) : undefined;
    const nameEnd = open ?? offset;
    const name = /@([\w.]+)\s*$/.exec(
      code.slice(Math.max(0, nameEnd - MAX_ATTRIBUTE_NAME), nameEnd),
    );
    if (!name) break;
    const start = nameEnd - name[0].length;
    attributes.push({
      name: name[1] ?? '',
      start,
      content: open === undefined ? undefined : { start: open + 1, end: close },
    });
    offset = skipSpaceBefore(code, start);
  }
  return attributes;
};

const readTags = (text: string, code: string, end: number): string[] =>
  attributesAbove(code, end).flatMap(({ name, content }) => {
    if (name !== 'tag' || !content) return [];
    const { start } = content;
    return Array.from(
      code.slice(start, content.end).matchAll(/"[^"]+"/g),
      ({ 0: literal, index }) =>
        text.slice(start + index + 1, start + index + literal.length - 1),
    );
  });

/** Reads the parameters and tags of the tests of one file. */
export const testInputsOf = (
  text: string,
): ((declaration: Declaration) => TestInputs) => {
  const code = maskLiterals(text);
  const starts = [0, ...Array.from(code.matchAll(/\n/g), (m) => m.index + 1)];
  return ({ line, startColumn, endColumn }) => {
    const start = starts[line] ?? 0;
    const parameters = readParameters(code, start + endColumn + 1);
    const keyword = /(?:\bsuspend\s+)?\b(?:test|prop)\s*$/.exec(
      code.slice(start, start + startColumn - 1),
    );
    return {
      isSeeded: parameters.length > 0,
      hasInputs: parameters.length > 1,
      parameters,
      tags: readTags(text, code, start + (keyword?.index ?? 0)),
    };
  };
};

/** `bt1_<bytes in the name>_<name>_<seed>[_<draw>...]`. */
export const decodeToken = (
  token: string,
):
  | {
      readonly test: string;
      readonly seed: string;
      readonly draws: readonly string[];
    }
  | undefined => {
  const head = /^bt1_(\d+)_/.exec(token);
  if (!head) return undefined;
  const bytes = Buffer.from(token.slice(head[0].length), 'utf8');
  const length = Number(head[1]);
  const rest = bytes.subarray(length).toString('utf8');
  if (!/^(?:_\d+)+$/.test(rest)) return undefined;
  const [seed = '', ...draws] = rest.slice(1).split('_');
  return { test: bytes.subarray(0, length).toString('utf8'), seed, draws };
};

/**
 * The arguments that run a case again. An error that only a sanitizer or an
 * optimised build shows needs the options of the failing run.
 */
export const replayArgs = (
  { command }: Replay,
  token: string,
): readonly string[] => {
  const flags =
    /^ --engine \w+((?: --(?:release|asan|tsan|ubsan|guard(?:=\w+)?)\b)*)/.exec(
      command.slice(Math.max(0, command.lastIndexOf(' --engine '))),
    )?.[1];
  return ['--replay', token, ...(flags?.split(' ').filter(Boolean) ?? [])];
};

/**
 * Reads a case from the text of `describeReplay`. VS Code keeps messages
 * longer than the extension runs.
 */
export const readReplay = (message: string): Replay | undefined => {
  const command = Array.from(message.matchAll(/^Replay: (.+)$/gm)).at(-1)?.[1];
  if (command === undefined) return undefined;
  const argument = /^blood test --replay ('(?:[^']|'\\'')*'|[^\s']+)/.exec(
    command,
  )?.[1];
  const token = argument
    ?.replace(/^'([\s\S]*)'$/, '$1')
    .replaceAll("'\\''", "'");
  return token === undefined || !decodeToken(token)
    ? undefined
    : { token, smallest: undefined, command };
};

const describeInput = (
  token: string,
  parameters: TestInputs['parameters'],
): { readonly seed: string; readonly input: string } | undefined => {
  const witness = decodeToken(token);
  if (!witness) return undefined;
  const { seed, draws } = witness;
  if (draws.length === 0) return { seed, input: '' };

  const inputs = parameters.slice(1);
  // Only for these types is a draw the value itself.
  const isPlain =
    inputs.length === draws.length &&
    inputs.every(({ type }) => /^(?:u\d+|bool)$/.test(type));
  if (!isPlain) return { seed, input: `draws ${draws.join(', ')}` };
  const values = inputs.map(({ name, type }, index) => {
    const draw = draws[index] ?? '';
    return `${name} = ${type === 'bool' ? String(draw !== '0') : draw}`;
  });
  return { seed, input: values.join(', ') };
};

/** Tells which generated case failed and how to run it again. */
export const describeReplay = (
  { token, smallest, command }: Replay,
  parameters: TestInputs['parameters'],
): string => {
  const failed = describeInput(token, parameters);
  const least =
    smallest === undefined ? undefined : describeInput(smallest, parameters);
  return [
    ...(failed
      ? [[`Seed ${failed.seed}`, failed.input].filter(Boolean).join(', ')]
      : []),
    ...(least?.input ? [`Smallest failing input: ${least.input}`] : []),
    `Replay: ${command}`,
  ].join('\n');
};

/** blood prints the comparison that held instead of the one that was asked. */
const OPPOSITES: Readonly<Record<string, string>> = {
  '!=': '==',
  '==': '!=',
  '<': '>=',
  '>=': '<',
  '>': '<=',
  '<=': '>',
};

/**
 * The line of a failed assertion in a test, zero-based. The virtual machine
 * reports no position, so this answers only when a single assertion of the
 * test can have printed the values.
 */
export const findAssertLine = (
  text: string,
  testLine: number,
  values: string,
): number | undefined => {
  const code = maskLiterals(text);
  const lines = code.split('\n');
  const start = lines.slice(0, testLine).join('\n').length;
  const unit = findUnits(code).find(({ end }) => end > start + 1);
  if (!unit) return undefined;
  const last = code.slice(0, unit.end).split('\n').length - 1;
  const printed = / (!=|==|<=|>=|<|>) /.exec(values)?.[1];
  const hits: number[] = [];
  for (let line = testLine; line <= last; line += 1) {
    for (const [, asked = ''] of (lines[line] ?? '').matchAll(
      /\bassert\b([^;]*)/g,
    )) {
      const compares = / (!=|==|<=|>=|<|>) /.exec(asked)?.[1];
      const canPrint =
        printed === undefined
          ? compares === undefined
          : asked.includes(` ${OPPOSITES[printed]} `);
      if (canPrint) hits.push(line);
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
};

export type TraceEvent = { readonly kind: unknown; readonly symbol: string };

/** The calls in a trace as an indented tree, without the library inside. */
export const describeTrace = (
  history: readonly TraceEvent[],
  eventCount: number,
): string => {
  const lines: string[] = [];
  const open: boolean[] = [];
  for (const { kind, symbol } of history) {
    if (kind === 'Return') open.pop();
    if (kind !== 'Call') continue;
    const name = symbol.replace(/^[\w-]+:/, '').replace(/#[0-9a-f]+$/, '');
    const isShown = !/^(?:std|entry)\./.test(name);
    const depth = open.filter(Boolean).length;
    if (isShown) lines.push(`${'  '.repeat(depth)}${name}`);
    open.push(isShown);
  }
  const isCut = eventCount > history.length;
  if (lines.length === 0) {
    return isCut
      ? `blood keeps only the last ${history.length} of ${eventCount} steps, and none of them calls a function of your project. A test with several fibers or a long loop usually needs more steps than that.`
      : 'These steps have no calls outside the standard library.';
  }
  return [
    ...(isCut
      ? [`(blood keeps the last ${history.length} of ${eventCount} steps)`]
      : []),
    ...lines,
  ].join('\n');
};
