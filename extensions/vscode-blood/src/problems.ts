/**
 * Makes what the compiler reports easier to read: the text of an error, the
 * code it is about, and errors that arrive only as text. Ranges are offsets.
 */

import type { LintFinding } from './lintFindings';
import { closingBracket, splitStatements, type Range } from './statements';
import type { Source } from './typedHoles';

export type Note = {
  readonly text: string;
  /** Relative to the project root. */
  readonly file: string;
  /** Zero-based. */
  readonly line: number;
  /** Zero-based, in Unicode scalars. */
  readonly column: number;
};

export type Explanation = {
  readonly message: string;
  readonly notes: readonly Note[];
};

/** Codes for which blood prints no text, or only a name. */
const MISSING_TEXTS: Partial<Record<string, (detail: string) => string>> = {
  ambiguous_provider: () =>
    'Two providers supply the same service: provide only one of them.',
  provider_cycle: () => 'These providers need each other: remove the cycle.',
  unreachable_catch_arm: () =>
    'The body cannot raise this failure: delete the arm, or fix the body.',
  for_break_value_without_else: () =>
    'A `for` that gives a value with `break` needs an `else`.',
  missing_struct_field: (name) =>
    `The field \`${name}\` is missing: write it, or give it a default.`,
  extra_struct_field: (name) => `The type has no field \`${name}\`.`,
  reserved_copy: () =>
    '`copy` and `clone` belong to the language: rename the function.',
  unbound_name: (name) => `\`${name}\` is not bound, or it is private.`,
  sealed_field_read: (name) =>
    `The field \`${name}\` is private in another package: read it with a public function of its type.`,
  sealed_field_write: (name) =>
    `The field \`${name}\` is private: only the namespace of its type can give it a value.`,
  privacy_violation: (detail) =>
    detail.includes(' ')
      ? 'Only the namespace of this type can build it or take it apart, because it has a private field or is `linear`.'
      : `Only the namespace of its type can build or match \`${detail}\`, because it has a private part or is \`linear\`.`,
  contract_violation_static: () =>
    'This breaks a rule of the type, or a `requires` or `ensures`: change the value or the rule.',
  service_wiring: (name) => `\`${name}\` uses a service that it does not hold.`,
  invalid_operator: (found) => {
    const type = found.replace(/^found /, '');
    const isOwn = /^`(?!std\.)\w+\./.test(type);
    return `The operator does not work for ${type}.${isOwn ? ' `<` and the like need `@derive(Ord)`.' : ''}`;
  },
};

/** Splits the text of an error into the message and the places it names. */
export const explain = (code: string, raw: string): Explanation => {
  const [head = '', ...rest] = raw.split(/\n(?=(?:hint|note): )/);
  const plain = head.replace(/^(?:rejected|unsupported) [\w ]+?(?:: |$)/, '');
  const missing = MISSING_TEXTS[code];
  const isBare =
    /^(?:[\w.]*|found `[^`]+`|(?:priv|linear) struct (?:literal|pattern))$/.test(
      plain,
    );
  const hint = rest.find((part) => part.startsWith('hint: '))?.slice(6);
  const message = missing && isBare ? missing(plain) : plain || (hint ?? raw);

  const notes: Note[] = [];
  const hints: string[] = [];
  for (const part of rest) {
    const text = part.slice('hint: '.length);
    const place = /^(.*?):? at (\S.*?\.blood):(\d+):(\d+)/s.exec(text);
    if (part.startsWith('note: ') && place) {
      notes.push({
        text: place[1] ?? '',
        file: place[2] ?? '',
        line: Math.max(0, Number(place[3]) - 1),
        column: Math.max(0, Number(place[4]) - 1),
      });
    } else if (!message.includes(text)) {
      // Often the hint is only the message again.
      hints.push(part);
    }
  }
  return {
    message: [message, ...hints].join('\n'),
    notes,
  };
};

const wordRange = (
  code: string,
  word: string,
  { start, end }: Range,
): Range | undefined => {
  const pattern = new RegExp(`(?<!\\w)${word.replaceAll('.', '\\.')}(?!\\w)`);
  const found = pattern.exec(code.slice(start, end));
  return found
    ? { start: start + found.index, end: start + found.index + word.length }
    : undefined;
};

const lineEnd = (code: string, offset: number): number => {
  const end = code.indexOf('\n', offset);
  return end < 0 ? code.length : end;
};

/** Long constructs are underlined on their first line only. */
const firstLine = (code: string, { start, end }: Range): Range => {
  const last = Math.min(end, lineEnd(code, start));
  const text = code.slice(start, last).replace(/\s*(?:\{\s*)?$/, '');
  return { start, end: start + Math.max(1, text.length) };
};

/** From the pattern of an arm to the end of its body on the same line. */
const armRange = (code: string, { start, end }: Range): Range => {
  const line = code.lastIndexOf('\n', start - 1) + 1;
  const before = code.slice(line, start);
  const pattern =
    /(?:^|[{,;])\s*([^{},;]*(?:\{[^{}]*\}[^{},;]*)?)=>\s*\{?\s*$/.exec(before);
  if (!pattern) return firstLine(code, { start, end });
  const from = line + before.lastIndexOf(pattern[1] ?? '');
  return firstLine(code, { start: from, end });
};

const headerEnd = (code: string, start: number): number => {
  const open = code.indexOf('{', start);
  return open < 0 ? lineEnd(code, start) : open;
};

/** The first name in backticks. */
const quotedName = (message: string): string | undefined =>
  /`(\w+)`/.exec(message)?.[1];

const focus = (
  code: string,
  message: string,
  source: string,
  range: Range,
): Range | undefined => {
  const name = quotedName(message);
  switch (code) {
    case 'unknown_field': {
      const at = name === undefined ? -1 : source.lastIndexOf(name, range.end);
      return name !== undefined && at >= range.start
        ? { start: at, end: at + name.length }
        : undefined;
    }
    case 'extra_struct_field': {
      const field = /(\w+)\s*:\s*$/.exec(source.slice(0, range.start));
      return (
        (field?.[1] !== undefined && {
          start: field.index,
          end: field.index + field[1].length,
        }) ||
        undefined
      );
    }
    case 'missing_struct_field':
      return firstLine(source, {
        start: range.start,
        end: headerEnd(source, range.start),
      });
    case 'missing_provider':
    case 'ambiguous_provider':
    case 'provider_cycle': {
      const close = closingBracket(source, source.indexOf('{', range.start));
      return close === undefined
        ? undefined
        : { start: range.start, end: close + 1 };
    }
    case 'unreachable_match_arm':
    case 'unreachable_catch_arm':
      return armRange(source, range);
    case 'linear_not_consumed': {
      const line = source.lastIndexOf('\n', range.start - 1) + 1;
      return name === undefined
        ? undefined
        : wordRange(source, name, { start: line, end: range.start });
    }
    case 'mut_place_empty':
      return name === undefined ? undefined : wordRange(source, name, range);
    case 'invalid_copy':
      return name === undefined
        ? undefined
        : wordRange(source, name, {
            start: headerEnd(source, range.start),
            end: source.length,
          });
    case 'effect_kind_mismatch': {
      const clause = /\bneeds\s*\{[^{}]*\}/.exec(
        source.slice(range.start, range.start + 1000),
      );
      return (
        (clause && {
          start: range.start + clause.index,
          end: range.start + clause.index + clause[0].length,
        }) ??
        undefined
      );
    }
    default:
      return undefined;
  }
};

/** Finds the code that an error is about when blood marks more, or nothing. */
export const narrow = (
  code: string,
  message: string,
  { code: source, text }: Source,
  range: Range,
): Range => {
  const focused = focus(code, message, source, range);
  if (focused && focused.end > focused.start) return focused;
  if (range.end <= range.start) {
    const word = /^@?[\w.]+/.exec(source.slice(range.start))?.[0].length ?? 0;
    const end = word > 0 ? range.start + word : lineEnd(text, range.start);
    return { start: range.start, end: Math.max(end, range.start + 1) };
  }
  const marked = source.slice(range.start, range.end);
  if (!/^let\b|\n/.test(marked)) return range;
  const statements = splitStatements(source, range, ';');
  const [first] = statements;
  // The type of a body is the type of its last expression.
  const last = code === 'type_mismatch' ? statements.at(-1) : first;
  return firstLine(source, last ?? range);
};

/** Codes for code that never runs, which VS Code shows faded. */
export const UNNECESSARY: ReadonlySet<string> = new Set([
  'unreachable_match_arm',
  'unreachable_catch_arm',
  'dead_provide_arena',
  'duplicate_match_arm',
  'redundant_overflow_wrap',
  'redundant_self_copy',
  'unused_closure_param',
  'unused_fails',
  'unused_local',
  'unused_needs',
]);

const ARM_RULES = new Set([
  'duplicate_match_arm',
  'empty_catch_swallow',
  'silent_catch',
  'wildcard_enum_match',
]);

/** The code that a lint finding is about, inside what blood marks. */
export const focusLint = (
  { rule, message, span }: Pick<LintFinding, 'rule' | 'message' | 'span'>,
  { code }: Source,
  range: Range,
): Range => {
  if (ARM_RULES.has(rule)) return armRange(code, range);
  if (!span) {
    // Findings about a whole definition start at its name.
    const header = { start: range.start, end: headerEnd(code, range.start) };
    const clause = /^`(needs|fails) \{ ([\w.]+)/.exec(message);
    if (!clause) return range;
    const [, keyword = '', name = ''] = clause;
    const start = code.indexOf(`${keyword} {`, header.start);
    if (start < 0 || start > header.end) return range;
    const list = {
      start,
      end: closingBracket(code, start + keyword.length + 1) ?? start,
    };
    return (
      wordRange(code, name, list) ??
      wordRange(code, name.slice(name.lastIndexOf('.') + 1), list) ??
      range
    );
  }
  const name = quotedName(message);
  const isNamed = /^(?:local binding|closure parameter) /.test(message);
  if (isNamed && name !== undefined) {
    return wordRange(code, name, range) ?? firstLine(code, range);
  }
  const marked = code.slice(range.start, range.end);
  if (!marked.startsWith('let') && !marked.includes('\n')) return range;
  const [first] = splitStatements(code, range, ';');
  return firstLine(code, first ?? range);
};

export type ProjectError = {
  readonly code: string;
  readonly message: string;
  /** Relative to the project root, or absolute for a manifest. */
  readonly file: string;
  /** Zero-based. */
  readonly line: number;
  /** Zero-based, in Unicode scalars. */
  readonly column: number;
  /** Other places that explain the error. */
  readonly notes?: readonly Note[];
};

const PLACE = /^ *--> (.+\.blood):(\d+):(\d+)$/m;
const PLACE_OF_NOTE = /^ at (.+\.blood):(\d+):(\d+) \(expr \d+\): (.+)$/gm;
/** Errors in a signature have only this. */
const PLACE_IN_HEADLINE = /^.* \(in (.+\.blood):(\d+):(\d+)\)$/;

/**
 * Reads the errors in the answer of a command that refused a project. Only
 * errors of a check: the language server shows the others in every file.
 */
export const parseCheckErrors = (
  diagnostics: readonly string[],
): ProjectError[] =>
  diagnostics.flatMap((diagnostic) => {
    const [headline = ''] = diagnostic.split('\n', 1);
    const [, raw = '', kind, name] =
      /^\[(?!load\]|syntax\])\w+\] ((rejected|unsupported) (\w+).*)$/.exec(
        headline,
      ) ?? [];
    const [, file, line = '', column = ''] =
      PLACE.exec(diagnostic) ?? PLACE_IN_HEADLINE.exec(headline) ?? [];
    if (name === undefined || file === undefined) return [];
    // `... (shop.total) at shop.blood:3:21 (expr 0)`
    const text = raw
      .slice(0, raw.lastIndexOf(`${file}:${line}:${column}`))
      .replace(/ (?:at |\(in )$/, '')
      .replace(/ \([^()]*\)$/, '');
    const hints = Array.from(
      diagnostic.matchAll(/^ +(hint: .+)$/gm),
      ([, hint = '']) => hint,
    );
    const notes = Array.from(
      diagnostic.matchAll(PLACE_OF_NOTE),
      ([, noteFile = '', noteLine, noteColumn, note = '']): Note => ({
        text: note,
        file: noteFile,
        line: Math.max(0, Number(noteLine) - 1),
        column: Math.max(0, Number(noteColumn) - 1),
      }),
    );
    // The language server gives the same codes.
    const code = kind === 'unsupported' ? `unsupported:${name}` : name;
    return [
      {
        code,
        message: explain(code, [text, ...hints].join('\n')).message,
        file,
        line: Math.max(0, Number(line) - 1),
        column: Math.max(0, Number(column) - 1),
        ...(notes.length > 0 ? { notes } : {}),
      },
    ];
  });

/** An error in `package.lock`. Its message can name a command that helps. */
export const LOCK_ERROR = 'package_lock';

/** Reads an error about dependencies, which has a file but no position. */
const parseDependencyError = (
  message: string,
  readText: (file: string) => string | undefined,
): ProjectError | undefined => {
  const [, folder = '', kind, detail = ''] =
    /^((?:[^:]*\/)?)package\.(blood|lock): (.+)$/s.exec(message) ?? [];
  if (kind === undefined) return undefined;
  const isLock = kind === 'lock';
  const file =
    ['package.blood', 'workspace.blood']
      .map((name) => `${folder}${name}`)
      .find((name) => readText(name) !== undefined) ?? `${folder}package.blood`;
  const text = readText(file) ?? '';
  const name = /^(?:[^`']*[`'])?([\w.-]+)(?:[`']| \()/.exec(detail)?.[1];
  const named =
    name === undefined
      ? null
      : new RegExp(
          `(?<=\\bname\\s*:\\s*)"${name.replaceAll('.', '\\.')}"`,
        ).exec(text);
  const offset = (named ?? /\bdeps\b/.exec(text))?.index ?? 0;
  const before = text.slice(0, offset).split('\n');
  const command = /\bblood pkg (\w+)/.exec(detail)?.[1] ?? 'lock';
  // Another lock would name the same version.
  const hint = detail.includes('the version floor')
    ? 'the locked version is lower than `version` in the manifest, so change `tag` or `version` there'
    : `run \`blood pkg ${command}\``;
  return {
    code: isLock ? LOCK_ERROR : 'manifest',
    message: isLock ? `${message}\nhint: ${hint}` : detail,
    file,
    line: before.length - 1,
    column: [...(before.at(-1) ?? '')].length,
  };
};

/** Reads an error in a manifest, in `package.lock` or in `blood-lint.json`. */
export const parseManifestError = (
  message: string,
  readText: (file: string) => string | undefined,
): ProjectError | undefined => {
  const placed =
    /^((?:[A-Za-z]:[\\/]|\/).+?\.blood|package\.lock): (\d+):(\d+): (.+)$/s.exec(
      message,
    );
  if (placed) {
    return {
      code: 'manifest',
      message: placed[4] ?? '',
      file: placed[1] ?? '',
      line: Math.max(0, Number(placed[2]) - 1),
      column: Math.max(0, Number(placed[3]) - 1),
    };
  }
  const settings = /((?:\b[A-Za-z]:[\\/]|\/).+[\\/]blood-lint\.json)/.exec(
    message,
  )?.[1];
  if (settings === undefined) return parseDependencyError(message, readText);
  const rule = /unknown lint rule (\w+)/.exec(message)?.[1];
  const lines = (readText(settings) ?? '').split('\n');
  const line =
    rule === undefined
      ? 0
      : lines.findIndex((text) => text.includes(`"${rule}"`));
  return {
    code: 'lint_settings',
    message:
      rule === undefined
        ? 'blood cannot read these settings.'
        : `blood has no lint rule \`${rule}\`.`,
    file: settings,
    line: Math.max(0, line),
    column: Math.max(0, lines[line]?.indexOf(`"${rule ?? ''}"`) ?? 0),
  };
};
