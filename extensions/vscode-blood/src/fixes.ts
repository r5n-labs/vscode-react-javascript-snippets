/**
 * Fixes for errors and lint findings, as edits of one file. Each one does what
 * the message of the compiler asks for. Ranges are offsets.
 */

import type { LintFinding } from './lintFindings';
import {
  bodyAfter,
  closingBracket,
  expressionStart,
  findBlocks,
  openBrackets,
  openingBracket,
  splitStatements,
  type Block,
  type CodeUnit,
  type Range,
} from './statements';
import {
  findDeclarations,
  fullNames,
  lastPart,
  type DeclarationSite,
} from './symbols';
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

/** Adds names at the end of a list in brackets. `list` is what they contain. */
const addToList = (
  { text, code }: Source,
  list: Range,
  names: string,
): FixEdit => {
  const written = code.slice(list.start, list.end).trimEnd();
  const end = list.start + written.length;
  if (written === '') {
    return insert(list.end, code[list.end] === '}' ? `${names} ` : names);
  }
  if (!written.endsWith(',')) return insert(end, `, ${names}`);
  if (!code.slice(end, list.end).includes('\n')) {
    return insert(end, ` ${names}`);
  }
  // Below the last entry, and below a comment behind it.
  const [rest = ''] = text.slice(end, list.end).split(/\r?\n/, 1);
  const line = text.slice(text.lastIndexOf('\n', end - 1) + 1, end);
  const indentation = /^\s*/.exec(line)?.[0] ?? '';
  return insert(end + rest.length, `\n${indentation}${names},`);
};

const AFTER_DERIVE =
  /^\)(?:\s|@[\w.]+(?:\([^()]*\))?|\b(?:pub|priv|linear|shareable|extern|default|struct|enum)\b)*$/;

/** Adds a trait to the derived ones. Blood takes only one `@derive`. */
export const addDerive = (
  source: Source,
  { start, name }: DeclarationSite,
  trait: string,
): FixEdit => {
  const { code } = source;
  const derive = code.lastIndexOf('@derive(', name.start);
  const open = derive + '@derive('.length;
  const close = code.indexOf(')', open);
  // Another declaration can stand between the attribute and this one.
  return derive >= 0 && AFTER_DERIVE.test(code.slice(close, name.start))
    ? addToList(source, { start: open, end: close }, trait)
    : insert(start, `@derive(${trait})\n`);
};

const removeFromList = (code: string, { start, end }: Range): FixEdit => {
  const after = /^\s*,\s*/.exec(code.slice(end));
  if (after) return { start, end: end + after[0].length, text: '' };
  const before = /\s*,\s*$/.exec(code.slice(0, start).slice(-200));
  return { start: start - (before?.[0].length ?? 0), end, text: '' };
};

const unitAt = ({ units }: Source, offset: number): CodeUnit | undefined =>
  units.find(({ start, end }) => start <= offset && offset < end);

const BLOCK =
  /^(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|shareable|extern)[ \t]+)*(impl|trait|service|layer)\b/gm;

/** The block around an operation or a method that belongs to a contract. */
const blockAround = (
  code: string,
  offset: number,
): { readonly kind: string; readonly header: Range } | undefined => {
  const match = Array.from(code.matchAll(BLOCK)).findLast(
    ({ index }) => index <= offset,
  );
  const body = match && bodyAfter(code, match.index + match[0].length);
  return body && body.start <= offset && offset < body.end
    ? {
        kind: match[1] ?? '',
        header: { start: match.index, end: body.start - 1 },
      }
    : undefined;
};

type Clause = {
  readonly clause: 'needs' | 'fails';
  /** Full names. */
  readonly names: readonly string[];
  /** Whether blood said itself that the list does not have them. */
  readonly areMissing: boolean;
};

/**
 * Adds names to the `needs` or `fails` list for the code at an offset. There
 * is no edit when the list has them, and undefined where none can stand.
 */
const addToClause = (
  source: Source,
  offset: number,
  { clause, names, areMissing }: Clause,
  namespace: string | undefined,
): FixEdit[] | undefined => {
  const { code } = source;
  const unit = unitAt(source, offset);
  const block = blockAround(code, offset);
  // A layer states once, in its header, what all its operations need.
  const isLayer = block?.kind === 'layer' && clause === 'needs';
  const isFunction = unit && /^[^\n(]*\bfn\b/.test(code.slice(unit.start));
  if (!isLayer && !isFunction) return undefined;
  const header =
    isLayer || !unit
      ? block?.header
      : { start: unit.start, end: unit.body.start - 1 };
  if (!header) return undefined;

  // The type of a parameter can have such a list as well.
  const parameters = code.indexOf('(', header.start);
  const start =
    parameters < 0 || parameters > header.end
      ? header.start
      : (closingBracket(code, parameters) ?? header.start);
  const rest = code.slice(start, header.end);
  const list = new RegExp(`\\b${clause}\\s*\\{([^{}]*)\\}`).exec(rest);
  // `fails E` hands on what the caller chooses.
  if (!list && new RegExp(`\\b${clause}\\b`).test(rest)) return undefined;

  const declared = new Set(
    findDeclarations(source).map(({ fullName }) => fullName),
  );
  const listed = new Set(
    (list?.[1] ?? '').split(/[,\n]/).flatMap((entry) => {
      const meanings = fullNames(entry.trim(), namespace);
      // A type of this file hides one of the library with the same name.
      const own = meanings.find((name) => declared.has(name));
      return own === undefined ? meanings : [own];
    }),
  );
  const missing = areMissing
    ? names
    : names.filter((name) => !listed.has(name));
  if (missing.length === 0) return [];
  // The trait or the service would have to change as well.
  if (block && !isLayer) return undefined;

  const added = missing.map((name) => shortName(name, namespace)).join(', ');
  if (list) {
    const end = start + list.index + list[0].length - 1;
    const entries = { start: end - (list[1] ?? '').length, end };
    return [addToList(source, entries, added)];
  }
  const later =
    clause === 'needs'
      ? /\b(?:fails|requires|ensures)\b/
      : /\b(?:requires|ensures)\b/;
  const next = later.exec(rest);
  return [
    next
      ? insert(start + next.index, `${clause} { ${added} } `)
      : insert(start + rest.trimEnd().length, ` ${clause} { ${added} }`),
  ];
};

const shortName = (name: string, namespace: string | undefined): string =>
  namespace !== undefined && name.startsWith(`${namespace}.`)
    ? name.slice(namespace.length + 1)
    : name;

/**
 * Whether the name at an offset certainly is a variable that the function owns.
 * A `let` in a block that has ended does not count, and neither does one with
 * code behind it that may bind the name again.
 */
const isOwnedAt = (
  source: Source,
  offset: number,
  variable: string,
): boolean => {
  const { code } = source;
  const unit = unitAt(source, offset);
  if (!unit) return false;
  const { body } = unit;
  const name = `(?<![\\w.])${variable}(?!\\w)`;
  const blocksAt = (place: number): number[] =>
    openBrackets(code, unit.start, place)
      .filter(({ bracket }) => bracket === '{')
      .map((open) => open.offset);
  const visible = new Set(blocksAt(offset));
  const local = Array.from(
    code
      .slice(body.start, offset)
      .matchAll(new RegExp(`\\blet\\s+${name}`, 'g')),
    ({ 0: declaration, index }) => ({
      start: body.start + index,
      end: body.start + index + declaration.length,
    }),
  ).findLast(({ start }) => visible.has(blocksAt(start)[0] ?? -1));
  const isOwned =
    local !== undefined ||
    new RegExp(`\\b(?:mut|move)\\s+${name}\\s*:`).test(
      code.slice(unit.start, body.start),
    );
  const bindsAgain = new RegExp(
    `\\b(?:is|let)\\b[^\\n=]*[^\\n=\\w]${name}|${name}[^\\n]*(?:=>|\\bin\\b)|\\|[^|\\n]*${name}[^|\\n]*\\|`,
  );
  // `let v = p` cannot take the value of a parameter that is only read.
  const takesOther = /^[^=\n]*=\s*[\w.#]+\s*(?:[;}\n]|$)/;
  const between = code.slice(local?.end ?? body.start, offset);
  return isOwned && !takesOther.test(between) && !bindsAgain.test(between);
};

const isInTest = (source: Source, offset: number): boolean => {
  const unit = unitAt(source, offset);
  return (
    unit !== undefined &&
    /^[^\n(]*\b(?:test|prop)\b/.test(source.code.slice(unit.start))
  );
};

/** Whether the code at an offset may belong to `|x| ...` or `{ x => ... }`. */
const isInClosure = (source: Source, offset: number): boolean => {
  const { code } = source;
  const unit = unitAt(source, offset);
  if (!unit) return false;
  return openBrackets(code, unit.start, offset).some((open) => {
    const inside = code.slice(open.offset + 1, offset);
    return open.bracket === '{'
      ? open.isBlock && /^[^{}\n]*=>/.test(inside)
      : /(?:^|,)\s*(?:move\s+)?\|/.test(inside);
  });
};

/** The name that an error is about, as the code at an offset writes it. */
const writtenName = (
  code: string,
  offset: number,
  name: string,
): Range | undefined => {
  const pattern = name
    .split('.')
    .map((part) => `(?:r#)?${part}`)
    .join('\\s*\\.\\s*');
  const found = new RegExp(`^${pattern}(?!\\w)`).exec(code.slice(offset));
  return found ? { start: offset, end: offset + found[0].length } : undefined;
};

/** Changes a name to one that the compiler knows. */
const renameFixes = (
  { code, text }: Source,
  message: string,
  offset: number,
): Fix[] => {
  const [, name = '', guesses = ''] =
    /^([\w.]+) is not bound; did you mean ([\w.]+(?: or [\w.]+)*)\?/.exec(
      message,
    ) ?? [];
  // `$name` in a string takes no path, so it becomes `${path.name}`.
  const isInString = text[offset] === '$';
  const written = writtenName(code, isInString ? offset + 1 : offset, name);
  if (name === '' || !written) return [];
  const isCalled = /^[(<]/.test(code.slice(written.end));
  const isType = /^[A-Z]/.test(lastPart(name));
  // For a misspelt variable, blood guesses functions of the library.
  const isLikely = (guess: string): boolean =>
    isCalled ||
    (isType
      ? /^[A-Z]/.test(lastPart(guess))
      : name.startsWith('std.') || !guess.startsWith('std.'));
  return guesses
    .split(' or ')
    .filter(isLikely)
    .map((guess) => ({
      title: `Change to \`${guess}\``,
      edits: [
        {
          start: offset,
          end: written.end,
          text: isInString ? `\${${guess}}` : guess,
        },
      ],
    }));
};

/** Copies a variable, or one of its fields, where it is moved. */
const cloneAt = (
  source: Source,
  offset: number,
  name: string,
): FixEdit | undefined => {
  const { code } = source;
  const written = writtenName(code, offset, name);
  const unit = unitAt(source, offset);
  if (!written || !unit) return undefined;
  const value = code.slice(written.start, written.end);
  const before = code.slice(0, offset).trimEnd();
  const after = code.slice(written.end);
  const isEntry =
    /[{,]$/.test(before) ||
    (/\n\s*$/.test(code.slice(before.length, offset)) &&
      !/[=>:(+\-*/&|]$/.test(before));
  const [around] = openBrackets(code, unit.start, offset);
  const isField =
    around?.bracket === '{' &&
    !around.isBlock &&
    isEntry &&
    /^[^\S\n]*(?:[,}\r\n]|$)/.test(after);
  if (!isField) return insert(written.end, '.clone()');
  // Only after the name of a type do braces hold fields for certain.
  const owner = code.slice(0, around.offset);
  const isLiteral =
    /(?:^|[^\w.])(?:[\w#]*\.)*[A-Z]\w*(?:<[^{}\n]*>)?\s*$/.test(owner) &&
    !/->[^{}\n]*$/.test(owner);
  return isLiteral && /^[\w#]+$/.test(value)
    ? { ...written, text: `${value}: ${value}.clone()` }
    : undefined;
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

  switch (code) {
    case 'unbound_name':
      return renameFixes(source, message, range.start);
    case 'service_wiring': {
      // Only a root can hold the whole machine.
      if (message.includes('only a program root grants it')) return [];
      const names = /\badd `needs \{ ([\w., ]+) \}`/.exec(message)?.[1];
      const edits =
        names === undefined
          ? undefined
          : addToClause(
              source,
              range.start,
              {
                clause: 'needs',
                names: names.split(', '),
                areMissing: false,
              },
              namespace,
            );
      return edits?.length
        ? [{ title: `Add \`${names}\` to \`needs\``, edits }]
        : [];
    }
    case 'unhandled_failure': {
      const [, raised] =
        /^`[^`]+` raises (`[\w.]+`(?:, `[\w.]+`)*)/.exec(message) ?? [];
      const listed = raised ?? /^(`[\w.]+`) is not handled/.exec(message)?.[1];
      if (listed === undefined) return [];
      const propagate = insert(range.end, '?');
      const isPreferred = !isInClosure(source, range.start);
      if (message.includes('`try { ... }` only catches')) {
        const title = 'Add `?` so that `try` catches it';
        return [{ title, edits: [propagate], isPreferred }];
      }
      if (raised !== undefined && isInTest(source, range.start)) {
        const title = 'Fail the test with `?`';
        return [{ title, edits: [propagate], isPreferred }];
      }
      const names = listed.replaceAll('`', '').split(', ');
      const clause = addToClause(
        source,
        range.start,
        { clause: 'fails', names, areMissing: raised === undefined },
        namespace,
      );
      if (!clause) return [];
      if (raised !== undefined) {
        const title = `Pass ${listed} on with \`?\``;
        return [{ title, edits: [propagate, ...clause], isPreferred }];
      }
      return clause.length > 0
        ? [{ title: `Add ${listed} to \`fails\``, edits: clause, isPreferred }]
        : [];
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
      if (name === undefined || lastPart(marked) !== name) return [];
      const title = `Remove \`${name}\``;
      const attribute = /@derive\(\s*$/.exec(text.slice(0, range.start));
      const close = /^\s*,?\s*\)/.exec(text.slice(range.end));
      if (!attribute || !close) {
        const edits = [removeFromList(text, range)];
        return [{ title, edits, isPreferred: true }];
      }
      const { index: start } = attribute;
      const end = range.end + close[0].length;
      const isLineStart = start === 0 || text[start - 1] === '\n';
      const rest = isLineStart
        ? /^[^\S\n]*\n?/.exec(source.text.slice(end))?.[0]
        : undefined;
      const edits = [{ start, end: end + (rest?.length ?? 0), text: '' }];
      return [{ title, edits, isPreferred: true }];
    }
    case 'convention_mismatch': {
      if (!message.includes('write `mut` at the call')) return [];
      // What the callee writes into a value without a place is lost.
      const [, move = '', variable] =
        /^(move\s+)?((?:r#)?[a-z_]\w*)(?:\.[\w#]+|\[[^[\]\n]*\])*$/.exec(
          marked,
        ) ?? [];
      if (variable === undefined) return [];
      const before = /\bmove\s+$/.exec(text.slice(0, range.start))?.[0] ?? '';
      return [
        {
          title: 'Pass it with `mut`',
          edits: [
            {
              start: range.start - before.length,
              end: range.start + move.length,
              text: 'mut ',
            },
          ],
          isPreferred: isOwnedAt(source, range.start, variable),
        },
      ];
    }
    case 'use_after_move': {
      const [moved] = related;
      const [, name, field] =
        /use of moved value `(\w+)`(?:: its field `(\w+)` was moved)?/.exec(
          message,
        ) ?? [];
      if (moved === undefined || name === undefined) return [];
      const move = /^move\s+/.exec(text.slice(moved))?.[0] ?? '';
      const path = field === undefined ? name : `${name}.${field}`;
      const clone = cloneAt(source, moved + move.length, path);
      return clone
        ? [
            {
              title: `Clone \`${path}\` where it is moved`,
              edits: [clone],
            },
          ]
        : [];
    }
    case 'moved_read_param': {
      const clone = /^\w+$/.test(marked)
        ? cloneAt(source, range.start, marked)
        : undefined;
      return clone ? [{ title: `Clone \`${marked}\``, edits: [clone] }] : [];
    }
    case 'syntax_error': {
      const cast = /no `as` cast operator; use `\.(to_\w+)\(\)`/.exec(
        message,
      )?.[1];
      const type = /^as\s+\w+/.exec(text.slice(range.start, range.start + 50));
      if (cast === undefined || !type) return [];
      const end = text.slice(0, range.start).trimEnd().length;
      const start = expressionStart(text, end);
      // `-x as i32` converts the result, and a number takes its type itself.
      const isWhole =
        start !== undefined &&
        !/^\d/.test(text.slice(start)) &&
        !/(?:[^\w)\]}"'\s]|\breturn)\s*[-!~]\s*$/.test(text.slice(0, start));
      return isWhole
        ? [
            {
              title: `Change to \`.${cast}()\``,
              edits: [
                {
                  start: end,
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

const isBlank = (text: string): boolean => text.trim() === '';

/** The block that has a range as one of its statements. */
const blockWith = (
  { code }: Source,
  unit: CodeUnit,
  { start, end }: Range,
): Block | undefined =>
  findBlocks(code, unit).find(
    ({ isBare, statements }) =>
      !isBare &&
      statements.some((item) => item.start === start && item.end === end),
  );

/**
 * What stands for `provide { Arena } { ... }` when nothing in it needs the
 * arena. The braces stay wherever they can matter: they end the life of a
 * variable, run a `defer`, and hold an expression together.
 */
const withoutProvide = (
  source: Source,
  { start, end }: Range,
): string | undefined => {
  const { text, code } = source;
  const unit = unitAt(source, start);
  const list = code.indexOf('{', start);
  const listEnd = closingBracket(code, list) ?? end;
  const open = code.indexOf('{', listEnd);
  const close = open < 0 ? undefined : closingBracket(code, open);
  // Another service in the list can still be of use.
  const isArena = /^\s*(?:std\.mem\.)?Arena\s*$/.test(
    code.slice(list + 1, listEnd),
  );
  if (!unit || !isArena || close === undefined || close >= end) {
    return undefined;
  }

  const inside = { start: open + 1, end: close };
  const content = text.slice(inside.start, inside.end);
  const braces = text.slice(open, close + 1);
  const block = blockWith(source, unit, { start, end });
  if (block?.statements.length === 1) {
    // A comment at the end would hide what follows on the line.
    const endsInComment = isBlank(code[open + content.trimEnd().length] ?? '');
    const isLineEnd = /^\s*?(?:\n|$)/.test(code.slice(end));
    return endsInComment && !isLineEnd ? braces : content.trim();
  }

  const [statement, ...others] = splitStatements(code, inside, ';');
  const only =
    statement !== undefined &&
    others.length === 0 &&
    isBlank(text.slice(inside.start, statement.start)) &&
    isBlank(text.slice(statement.end, inside.end))
      ? text.slice(statement.start, statement.end)
      : '';
  if (block) {
    return /^(?!(?:let|defer|errdefer)\b)\w/.test(only) ? only : braces;
  }
  const value =
    /^(?!(?:let|defer|errdefer|return|break|continue|fail|for|while|loop)\b)./.test(
      only,
    )
      ? only
      : braces;
  const isAlone =
    /(?:[([{,;:]|=>|[^=!<>]=)$/.test(text.slice(0, start).trimEnd()) &&
    (/^[)\]},;]/.test(text.slice(end).trimStart()) ||
      findBlocks(code, unit).some(({ statements }) =>
        statements.some((item) => item.end === end),
      ));
  return isAlone ? value : `(${value})`;
};

/** `range` is all that blood marked, or the name of a whole definition. */
export const fixesForLint = (
  source: Source,
  { rule, isFixable }: LintFinding,
  range: Range,
  focused: Range,
): Fix[] => {
  const { code, text } = source;
  const marked = code.slice(range.start, range.end);
  const replace = (title: string, replacement: string): Fix[] => [
    { title, edits: [{ ...range, text: replacement }], isPreferred: true },
  ];

  switch (rule) {
    case 'redundant_self_copy':
    case 'needless_clone': {
      const copied = /\.(?:clone|to_owned)\(\)$/.exec(marked);
      // Without the copy, the callee would write into the original.
      const isWritten = /\bmut\s+$/.test(code.slice(0, range.start));
      return isFixable && copied && !isWritten
        ? replace(
            'Remove the copy',
            text.slice(range.start, range.end - copied[0].length),
          )
        : [];
    }
    case 'needless_get_cloned': {
      const open = openingBracket(code, range.end - 1) ?? 0;
      const name = 'get_cloned';
      return isFixable && code.slice(0, open).endsWith(`.${name}`)
        ? [
            {
              title: 'Use `get_view`',
              edits: [
                { start: open - name.length, end: open, text: 'get_view' },
              ],
              isPreferred: true,
            },
          ]
        : [];
    }
    case 'dead_provide_arena': {
      const body = isFixable ? withoutProvide(source, range) : undefined;
      return body === undefined ? [] : replace('Remove `provide`', body);
    }
    case 'unmarked_copy': {
      const declaration = findDeclarations(source).find(
        ({ name }) => name.start <= range.start && range.start < name.end,
      );
      return declaration
        ? [
            {
              title: 'Add `@derive(Copy)`',
              edits: [addDerive(source, declaration, 'Copy')],
              // Since Blood 0.0.23 this is a choice: the type can also stay
              // one that moves.
              isPreferred: isFixable === true,
            },
          ]
        : [];
    }
    case 'unused_local':
    case 'unused_closure_param': {
      const name = code.slice(focused.start, focused.end);
      const { start, end } = unitAt(source, focused.start) ?? {
        start: 0,
        end: text.length,
      };
      // A local that is only written to is unused too, but has other places.
      const isAlone = !new RegExp(`(?<!\\w)${name}(?!\\w)`).test(
        code.slice(focused.end, end),
      );
      // The new name would hide another variable, also one in a string.
      const isFree = !new RegExp(`(?<!\\w)_${name}(?!\\w)`).test(
        text.slice(start, end),
      );
      return /^[a-z]\w*$/.test(name) && isAlone && isFree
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
    // Not for `unused_fails`: a caller in another file may use `?` or `catch`.
    case 'unused_needs': {
      const name = code.slice(focused.start, focused.end);
      if (focused.start === range.start) return [];
      const alone = /\s*\bneeds\s*\{\s*$/.exec(
        code.slice(0, focused.start).slice(-60),
      );
      const close = /^\s*,?\s*\}/.exec(code.slice(focused.end));
      return [
        {
          title: `Remove \`${name}\` from \`needs\``,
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
    case 'unused_pure_result': {
      const unit = unitAt(source, range.start);
      return unit && blockWith(source, unit, range)
        ? [
            {
              title: 'Discard it with `let _ =`',
              edits: [insert(range.start, 'let _ = ')],
            },
          ]
        : [];
    }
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
