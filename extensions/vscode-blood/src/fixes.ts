/**
 * Fixes for errors and lint findings, as edits of one file. Each one does what
 * the message of the compiler asks for. Ranges are offsets.
 */

import type { LintFinding } from './lintFindings';
import { closingBracket, type Range } from './statements';
import { findDeclarations, type DeclarationSite } from './symbols';
import type { Source } from './typedHoles';

export type FixEdit = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

export type Fix = {
  readonly title: string;
  readonly edits: readonly FixEdit[];
  readonly isPreferred?: boolean;
};

const insert = (offset: number, text: string): FixEdit => ({
  start: offset,
  end: offset,
  text,
});

const PATH_BEFORE = /(?:[A-Za-z_]\w*\.)*$/;

/** Adds a trait to the derived ones. Blood takes only one `@derive` line. */
export const addDerive = (
  { code }: Source,
  { start }: DeclarationSite,
  trait: string,
): FixEdit => {
  const above = code.slice(0, start);
  const derive =
    /@derive\(([^()]*)\)[^\S\n]*(?:\n(?:[^\S\n]*(?:@[^\n]*)?\n?)*)?$/.exec(
      above.slice(-1000),
    );
  if (!derive) return insert(start, `@derive(${trait})\n`);
  const open = above.length - Math.min(1000, above.length) + derive.index;
  const end = open + '@derive('.length + (derive[1]?.trimEnd().length ?? 0);
  return insert(end, derive[1]?.trim() === '' ? trait : `, ${trait}`);
};

const removeFromList = (code: string, { start, end }: Range): FixEdit => {
  const after = /^\s*,\s*/.exec(code.slice(end));
  if (after) return { start, end: end + after[0].length, text: '' };
  const before = /\s*,\s*$/.exec(code.slice(0, start).slice(-200));
  return { start: start - (before?.[0].length ?? 0), end, text: '' };
};

/** Adds a name to the `needs` or `fails` list of the function around. */
const addToClause = (
  { code, units }: Source,
  offset: number,
  clause: 'needs' | 'fails',
  name: string,
): FixEdit | undefined => {
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  if (!unit || !/^[^\n(]*\bfn\b/.test(code.slice(unit.start))) return undefined;
  const open = unit.body.start - 1;
  const header = code.slice(unit.start, open);
  const list = new RegExp(`\\b${clause}\\s*\\{([^{}]*)\\}`).exec(header);
  if (list) {
    const [whole, names = ''] = list;
    const known = names.split(',').map((item) => item.trim());
    if (known.includes(name)) return undefined;
    const close = unit.start + list.index + whole.length - 1;
    const end = close - (names.length - names.trimEnd().length);
    return insert(end, names.trim() === '' ? ` ${name} ` : `, ${name}`);
  }
  const later =
    clause === 'needs'
      ? /\b(?:fails|requires|ensures)\b/
      : /\b(?:requires|ensures)\b/;
  const next = later.exec(header);
  return next
    ? insert(unit.start + next.index, `${clause} { ${name} } `)
    : insert(unit.start + header.trimEnd().length, ` ${clause} { ${name} }`);
};

const shortName = (name: string, namespace: string | undefined): string =>
  namespace !== undefined && name.startsWith(`${namespace}.`)
    ? name.slice(namespace.length + 1)
    : name;

const isInTest = ({ code, units }: Source, offset: number): boolean => {
  const unit = units.find(({ start, end }) => start <= offset && offset < end);
  return unit !== undefined && /^[^\n(]*\btest\b/.test(code.slice(unit.start));
};

export type ErrorContext = {
  readonly code: string;
  readonly message: string;
  /** What blood marked, before it was made more exact. */
  readonly range: Range;
  readonly namespace: string | undefined;
  /** Offsets of the places in this file that the error names. */
  readonly related: readonly number[];
};

export const fixesForError = (
  source: Source,
  { code, message, range, namespace, related }: ErrorContext,
): Fix[] => {
  const { code: text } = source;
  const marked = text.slice(range.start, range.end);

  const guesses = /did you mean ([\w.]+(?: or [\w.]+)*)\?/.exec(message)?.[1];
  if (guesses !== undefined) {
    const path = PATH_BEFORE.exec(text.slice(0, range.start).slice(-300));
    const start = range.start - (path?.[0].length ?? 0);
    return guesses.split(' or ').map((guess) => ({
      title: `Change to \`${guess}\``,
      edits: [{ start, end: range.end, text: guess }],
    }));
  }

  switch (code) {
    case 'service_wiring': {
      const name = /`needs \{ ([\w.]+) \}`/.exec(message)?.[1];
      const edit =
        name === undefined
          ? undefined
          : addToClause(
              source,
              range.start,
              'needs',
              shortName(name, namespace),
            );
      return edit && name !== undefined
        ? [{ title: `Add \`${name}\` to \`needs\``, edits: [edit] }]
        : [];
    }
    case 'unhandled_failure': {
      const raised = /^`[^`]+` raises `([\w.]+)`/.exec(message)?.[1];
      const name = raised ?? /^`([\w.]+)` is not handled/.exec(message)?.[1];
      if (name === undefined) return [];
      const clause = addToClause(
        source,
        range.start,
        'fails',
        shortName(name, namespace),
      );
      const propagate = raised === undefined ? [] : [insert(range.end, '?')];
      if (propagate.length === 0 && !clause) return [];
      if (isInTest(source, range.start) && propagate.length > 0) {
        return [
          {
            title: 'Fail the test with `?`',
            edits: propagate,
            isPreferred: true,
          },
        ];
      }
      return [
        {
          title:
            propagate.length > 0
              ? `Pass \`${name}\` on with \`?\``
              : `Add \`${name}\` to \`fails\``,
          edits: [...propagate, ...(clause ? [clause] : [])],
          isPreferred: true,
        },
      ];
    }
    case 'trait_impl': {
      const [, trait, type] =
        /add `@derive\(([\w.]+)\)` on `([\w.]+)`/.exec(message) ?? [];
      const declaration = findDeclarations(source).find(
        ({ fullName }) => fullName === type,
      );
      return trait !== undefined && declaration
        ? [
            {
              title: `Add \`@derive(${trait})\` to \`${type}\``,
              edits: [addDerive(source, declaration, trait)],
              isPreferred: true,
            },
          ]
        : [];
    }
    case 'derive_attr': {
      const name = /^remove (\w+)/.exec(message)?.[1];
      if (name === undefined || marked !== name) return [];
      const line = /@derive\(\s*(\w+)\s*\)\s*$/.exec(
        text.slice(0, range.end + 1).slice(-100),
      );
      return [
        {
          title: `Remove \`${name}\``,
          edits: [
            line
              ? {
                  start: range.end + 1 - line[0].length,
                  end: range.end + 1 + (text[range.end + 1] === '\n' ? 1 : 0),
                  text: '',
                }
              : removeFromList(text, range),
          ],
          isPreferred: true,
        },
      ];
    }
    case 'convention_mismatch':
      return message.includes('write `mut` at the call')
        ? [
            {
              title: 'Pass it with `mut`',
              edits: [insert(range.start, 'mut ')],
              isPreferred: true,
            },
          ]
        : [];
    case 'use_after_move': {
      const [moved] = related;
      const name = /use of moved value `(\w+)`/.exec(message)?.[1];
      if (moved === undefined || name === undefined) return [];
      const start = text.startsWith('move ', moved) ? moved + 5 : moved;
      if (!text.startsWith(name, start)) return [];
      const move = /\bmove\s+$/.exec(text.slice(0, start).slice(-20));
      return [
        {
          title: `Clone \`${name}\` where it is moved`,
          edits: [
            {
              start: start - (move?.[0].length ?? 0),
              end: start + name.length,
              text: `${name}.clone()`,
            },
          ],
        },
      ];
    }
    case 'moved_read_param':
      return /^\w+$/.test(marked)
        ? [
            {
              title: `Clone \`${marked}\``,
              edits: [insert(range.end, '.clone()')],
            },
          ]
        : [];
    case 'syntax_error': {
      const cast = /no `as` cast operator; use `\.(to_\w+)\(\)`/.exec(
        message,
      )?.[1];
      const type = /^as\s+\w+/.exec(text.slice(range.start, range.start + 50));
      if (cast === undefined || !type) return [];
      const space = /\s*$/.exec(text.slice(0, range.start))?.[0].length ?? 0;
      const start = range.start - space;
      return /[\w)\]]$/.test(text.slice(0, start))
        ? [
            {
              title: `Change to \`.${cast}()\``,
              edits: [
                {
                  start,
                  end: range.start + type[0].length,
                  text: `.${cast}()`,
                },
              ],
              isPreferred: true,
            },
          ]
        : [];
    }
    default:
      return [];
  }
};

/** `range` is all that blood marked, or the name of a whole definition. */
export const fixesForLint = (
  source: Source,
  { rule, message, isFixable }: LintFinding,
  range: Range,
  focused: Range,
): Fix[] => {
  const { code, text } = source;
  const marked = code.slice(range.start, range.end);
  const replace = (
    title: string,
    replacement: string,
    preferred = true,
  ): Fix[] => [
    { title, edits: [{ ...range, text: replacement }], isPreferred: preferred },
  ];

  switch (rule) {
    case 'redundant_self_copy':
    case 'needless_clone': {
      const copied = /\.(?:clone|copy|to_owned)\(\)$/.exec(marked);
      return isFixable && copied
        ? replace(
            'Remove the copy',
            text.slice(range.start, range.end - copied[0].length),
          )
        : [];
    }
    case 'needless_get_cloned':
      return isFixable && marked.includes('get_cloned')
        ? replace(
            'Use `get_view`',
            text
              .slice(range.start, range.end)
              .replace('get_cloned', 'get_view'),
          )
        : [];
    case 'dead_provide_arena': {
      const list = closingBracket(code, code.indexOf('{', range.start));
      const open = list === undefined ? -1 : code.indexOf('{', list);
      const close = open < 0 ? undefined : closingBracket(code, open);
      return isFixable && close !== undefined && close < range.end
        ? replace('Remove `provide`', text.slice(open + 1, close).trim())
        : [];
    }
    case 'unmarked_copy': {
      const declaration = findDeclarations(source).find(
        ({ name }) => name.start <= range.start && range.start < name.end,
      );
      return isFixable && declaration
        ? [
            {
              title: 'Add `@derive(Copy)`',
              edits: [addDerive(source, declaration, 'Copy')],
              isPreferred: true,
            },
          ]
        : [];
    }
    case 'unused_local':
    case 'unused_closure_param': {
      const name = code.slice(focused.start, focused.end);
      const unit = source.units.find(({ end }) => end > focused.end);
      const later = code.slice(focused.end, unit?.end);
      // A local that is only written to is unused too, but has other places.
      const isAlone = !new RegExp(`(?<!\\w)${name}(?!\\w)`).test(later);
      return /^[a-z]\w*$/.test(name) && isAlone
        ? [
            {
              title: `Rename to \`_${name}\``,
              edits: [insert(focused.start, '_')],
            },
          ]
        : [];
    }
    case 'irrefutable_let_assert': {
      const start = /^let\s+assert\s+/.exec(marked);
      return start
        ? [
            {
              title: 'Remove `assert`',
              edits: [
                {
                  start: range.start,
                  end: range.start + start[0].length,
                  text: 'let ',
                },
              ],
              isPreferred: true,
            },
          ]
        : [];
    }
    case 'unused_needs':
    case 'unused_fails': {
      const name = code.slice(focused.start, focused.end);
      if (focused.start === range.start) return [];
      const clause = rule === 'unused_needs' ? 'needs' : 'fails';
      const alone = new RegExp(`\\s*\\b${clause}\\s*\\{\\s*$`).exec(
        code.slice(0, focused.start).slice(-60),
      );
      const close = /^\s*,?\s*\}/.exec(code.slice(focused.end));
      return [
        {
          title: `Remove \`${name}\` from \`${clause}\``,
          edits: [
            alone && close
              ? {
                  start: focused.start - alone[0].length,
                  end: focused.end + close[0].length,
                  text: '',
                }
              : removeFromList(code, focused),
          ],
        },
      ];
    }
    case 'unused_pure_result':
      return message.startsWith('discarded')
        ? [
            {
              title: 'Discard it with `let _ =`',
              edits: [insert(range.start, 'let _ = ')],
            },
          ]
        : [];
    default:
      return [];
  }
};

/** The text of `blood-lint.json` with one more rule turned off. */
export const allowRule = (
  settings: string | undefined,
  rule: string,
): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settings?.trim() || '{}');
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const { allow } = parsed as { allow?: unknown };
  const rules = Array.isArray(allow) ? (allow as unknown[]) : [];
  if (rules.includes(rule)) return undefined;
  return `${JSON.stringify({ ...parsed, allow: [...rules, rule] }, undefined, 2)}\n`;
};
