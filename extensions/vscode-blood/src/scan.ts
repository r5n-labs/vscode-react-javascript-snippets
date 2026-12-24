/**
 * A small scanner for top-level Blood declarations. The CLI reports tests and
 * whole-definition lint findings by name without a position, so the extension
 * finds the position itself. It only has to skip comments and strings; it does
 * not parse Blood.
 */

export type DeclarationKind =
  | 'test'
  | 'prop'
  | 'fn'
  | 'struct'
  | 'enum'
  | 'trait'
  | 'type'
  | 'const'
  | 'service'
  | 'layer'
  | 'bundle';

export type Declaration = {
  readonly kind: DeclarationKind;
  /** The name as the compiler sees it: string escapes are resolved. */
  readonly name: string;
  readonly line: number;
  /** UTF-16 columns of the name, without the quotes of a test name. */
  readonly startColumn: number;
  readonly endColumn: number;
};

const NAMESPACE = /^[ \t]*namespace[ \t]+((?:r#)?\w+(?:\.(?:r#)?\w+)*)/gm;

export type NamespaceLine = {
  readonly index: number;
  /** As the compiler says it. `r#` only lets a keyword stand in the source. */
  readonly name: string;
  readonly written: string;
};

/** The `namespace` lines of a source without its comments and strings. */
export const findNamespaces = (code: string): NamespaceLine[] =>
  Array.from(code.matchAll(NAMESPACE), ({ index, 1: written = '' }) => ({
    index,
    name: written.replaceAll('r#', ''),
    written,
  }));

/** Comments and literals that end at a fixed closer. */
const SKIPPED =
  /\/\/[^\n]*|"""[ \t]*\r?\n[\s\S]*?^[ \t]*"""|(?<![A-Za-z0-9_])r(#*)"[\s\S]*?"\1|(?<![A-Za-z0-9_])[bc]"(?:\\[\s\S]|[^"\\])*"|'(?:\\(?:x[0-9a-fA-F]{2}|u\{[^}\n]*\}|.)|[^\\'\n])'/my;

const SKIPPED_START = /["'/]|(?<![A-Za-z0-9_])(?:r#*|[bc])"/g;

const DECLARATION =
  /^[ \t]*(?:@[\w.]+(?:\([^()\n]*\))?[ \t]+)*(?:(?:pub|priv|linear|shareable|extern|default|suspend)[ \t]+)*(test|prop|fn|struct|enum|trait|type|const|service|layer|bundle)[ \t]+(?:"((?:\\.|[^"\\\n])*)"|(?:r#)?([A-Za-z_][A-Za-z0-9_]*))/gm;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '0': '\0',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** The name of a test as the compiler sees it. */
export const unescapeName = (raw: string): string =>
  raw.replaceAll(
    /\\(?:x([0-9a-fA-F]{2})|u\{\+?([0-9a-fA-F]+)\}|(.))|\$\$/g,
    (whole, byte?: string, scalar?: string, simple?: string) => {
      const code = byte ?? scalar;
      if (code !== undefined) {
        const value = Number.parseInt(code, 16);
        return value <= 0x10_ff_ff ? String.fromCodePoint(value) : whole;
      }
      if (simple !== undefined) return SIMPLE_ESCAPES[simple] ?? simple;
      return '$';
    },
  );

/** The offset after the comment or literal at `offset`, if there is one. */
const skippedEnd = (text: string, offset: number): number | undefined => {
  SKIPPED.lastIndex = offset;
  if (SKIPPED.test(text)) return SKIPPED.lastIndex;
  return text[offset] === '"' ? stringEnd(text, offset) : undefined;
};

/** A `${...}` hole can hold any expression, further strings included. */
const holeEnd = (text: string, start: number): number => {
  let depth = 1;
  let offset = start;
  while (offset < text.length) {
    const end = skippedEnd(text, offset);
    if (end !== undefined) {
      offset = end;
      continue;
    }
    if (text[offset] === '{') depth += 1;
    if (text[offset] === '}') depth -= 1;
    offset += 1;
    if (depth === 0) return offset;
  }
  return offset;
};

const stringEnd = (text: string, start: number): number => {
  let offset = start + 1;
  while (offset < text.length) {
    const character = text[offset];
    if (character === '"') return offset + 1;
    if (character === '$' && text[offset + 1] === '{') {
      offset = holeEnd(text, offset + 2);
      continue;
    }
    const isPair =
      character === '\\' || (character === '$' && text[offset + 1] === '$');
    offset += isPair ? 2 : 1;
  }
  return text.length;
};

const blank = (text: string): string => text.replaceAll(/[^\n]/g, ' ');

const maskText = (
  text: string,
  maskLiteral: (literal: string) => string,
): string => {
  const parts: string[] = [];
  let copied = 0;
  SKIPPED_START.lastIndex = 0;
  for (
    let start = SKIPPED_START.exec(text);
    start;
    start = SKIPPED_START.exec(text)
  ) {
    const end = skippedEnd(text, start.index);
    if (end === undefined) {
      SKIPPED_START.lastIndex = start.index + 1;
      continue;
    }
    parts.push(
      text.slice(copied, start.index),
      (text[start.index] === '/' ? blank : maskLiteral)(
        text.slice(start.index, end),
      ),
    );
    copied = end;
    SKIPPED_START.lastIndex = end;
  }
  parts.push(text.slice(copied));
  return parts.join('');
};

/** Blanks comments and strings but keeps every offset and line break. */
export const maskSkipped = (text: string): string => maskText(text, blank);

const HOLE_NAME = /[A-Za-z_]\w*/y;

/** Blanks a literal except for its ends and the code in `${...}` and `$name`. */
const maskContent = (text: string): string => {
  if (text[0] !== '"') return `"${blank(text.slice(2))}"`;
  const parts: string[] = ['"'];
  let copied = 1;
  const keep = (start: number, end: number, code: string): void => {
    parts.push(blank(text.slice(copied, start)), code);
    copied = end;
  };
  for (let offset = 1; offset < text.length;) {
    if (text[offset] === '\\' || text.startsWith('$$', offset)) {
      offset += 2;
      continue;
    }
    if (text[offset] !== '$') {
      offset += 1;
      continue;
    }
    if (text[offset + 1] === '{') {
      const end = holeEnd(text, offset + 2);
      keep(
        offset + 2,
        end - 1,
        maskText(text.slice(offset + 2, end - 1), maskContent),
      );
      offset = end;
      continue;
    }
    HOLE_NAME.lastIndex = offset + 1;
    const name = HOLE_NAME.exec(text)?.[0];
    if (name !== undefined) keep(offset + 1, offset + 1 + name.length, name);
    offset += 1 + (name?.length ?? 0);
  }
  parts.push(blank(text.slice(copied, -1)), '"');
  return parts.join('');
};

/** Like `maskSkipped`, but a literal keeps its ends and the code inside it. */
export const maskLiterals = (text: string): string =>
  maskText(text, maskContent);

const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (let index = text.indexOf('\n'); index >= 0;) {
    starts.push(index + 1);
    index = text.indexOf('\n', index + 1);
  }
  return starts;
};

export const scanDeclarations = (text: string): Declaration[] => {
  const masked = maskSkipped(text);
  const starts = lineStarts(text);
  const declarations: Declaration[] = [];
  let line = 0;
  let depth = 0;
  let depthOffset = 0;

  for (const match of text.matchAll(DECLARATION)) {
    const [whole, kind, testName, identifier] = match;
    const keywordOffset = match.index + whole.search(/\S/);
    // The keyword is blank in the masked text when it sits in a comment or
    // string, such as Blood source embedded in a test.
    if (masked[keywordOffset] === ' ') continue;

    for (; depthOffset < keywordOffset; depthOffset += 1) {
      if (masked[depthOffset] === '{') depth += 1;
      if (masked[depthOffset] === '}') depth -= 1;
    }
    if (depth > 0) continue;

    const isTest = kind === 'test' || kind === 'prop';
    const rawName = isTest ? testName : identifier;
    if (rawName === undefined) continue;

    const nameEnd = match.index + whole.length - (isTest ? 1 : 0);
    const nameStart = nameEnd - rawName.length;
    while ((starts[line + 1] ?? Number.POSITIVE_INFINITY) <= nameStart) {
      line += 1;
    }
    const lineStart = starts[line] ?? 0;
    declarations.push({
      kind: kind as DeclarationKind,
      name: isTest ? unescapeName(rawName) : rawName,
      line,
      startColumn: nameStart - lineStart,
      endColumn: nameEnd - lineStart,
    });
  }
  return declarations;
};

/** Whether a compiler name such as `app.math.adds` refers to `adds`. */
export const matchesQualifiedName = (
  qualifiedName: string,
  name: string,
): boolean => qualifiedName === name || qualifiedName.endsWith(`.${name}`);
