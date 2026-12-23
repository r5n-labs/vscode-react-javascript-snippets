/**
 * Generated test cases: which tests have them, what a replay token means and
 * how a trace reads. Everything here is free of the VS Code API.
 */

import { maskLiterals, type Declaration } from './scan';
import { findUnits } from './statements';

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

/** Reads the parameters and tags of a test from its source. */
export const readTestInputs = (
  lines: readonly string[],
  { line, endColumn }: Declaration,
): TestInputs => {
  const header = [
    lines[line]?.slice(endColumn + 1) ?? '',
    ...lines.slice(line + 1, line + 6),
  ].join('\n');
  const list = /^\s*\(([^()]*)\)/.exec(header)?.[1] ?? '';
  const parameters = list.split(',').flatMap((parameter) => {
    const match = /^\s*(?:(?:mut|move)\s+)?(\w+)\s*:\s*(\S.*?)\s*$/s.exec(
      parameter,
    );
    return match ? [{ name: match[1] ?? '', type: match[2] ?? '' }] : [];
  });

  const attributes: string[] = [];
  for (let above = line - 1; above >= 0; above -= 1) {
    const text = lines[above]?.trim() ?? '';
    if (!/^(?:@|\/\/)/.test(text)) break;
    attributes.push(text);
  }
  const own = lines[line]?.slice(0, endColumn).split(/\btest\s+"/)[0] ?? '';
  const tags = [...attributes, own].flatMap((text) =>
    Array.from(text.matchAll(/@tag\(([^()]*)\)/g)).flatMap(([, names = '']) =>
      Array.from(names.matchAll(/"([^"\\]+)"/g), ([, name = '']) => name),
    ),
  );
  return {
    isSeeded: parameters.length > 0,
    hasInputs: parameters.length > 1,
    parameters,
    tags,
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
  if (lines.length === 0)
    lines.push('These steps have no calls outside the standard library.');
  if (eventCount > history.length) {
    lines.unshift(
      `(blood keeps the last ${history.length} of ${eventCount} steps)`,
    );
  }
  return lines.join('\n');
};
