import { findNamespaces } from './scan';

/**
 * Writes a type as people write it: `Vec<Line>` instead of
 * `std.Vec<shop.model.Line>` in the namespace `shop.model`.
 */
export const shortType = (
  type: string,
  namespace: string | undefined,
): string =>
  type
    .replaceAll(/(?<![\w.])std\.(?=[A-Z]\w*(?![\w.]))/g, '')
    .replaceAll(/(?<![\w.])((?:\w+\.)+)(?=[A-Z])/g, (path: string) =>
      path === `${namespace}.` ? '' : path,
    );

/** The namespace that a file declares before an offset. */
export const namespaceAt = (code: string, offset: number): string | undefined =>
  findNamespaces(code.slice(0, offset)).at(-1)?.name;

/** Words that are never the name of a variable. */
const RESERVED: ReadonlySet<string> = new Set(
  'break const continue defer else enum errdefer false fn for if let loop match move mut namespace priv provide recur return struct test true try while'.split(
    ' ',
  ),
);

/** Types that blood also accepts as the name of a variable. */
const TYPE_WORD = /^(?:bool|str|f(?:32|64)|[iu](?:8|16|32|64|128))$/;

/**
 * Whether a function can have a variable with this name: a parameter, or a name
 * from a `let`, a loop, a closure or a pattern. A word that is only used, such
 * as a function, is none, and asking the compiler about it is a waste.
 */
export const bindsName = (code: string, name: string): boolean => {
  if (RESERVED.has(name)) return false;
  const word = `(?<![\\w.])${name}\\b`;
  // `u64` often stands before `,` or `)`, but seldom where a name is new.
  const places = TYPE_WORD.test(name)
    ? [`\\b(?:let|for)\\s[^=:\\n]*${word}`, `${word}\\s*:`, `${word}[^=\\n]*=>`]
    : [
        `\\b(?:let|for|mut|move)\\s+${word}`,
        `${word}\\s*(?:[:,)}|\\]]|=(?!=)|(?:in|if)\\b)`,
      ];
  return new RegExp(places.join('|')).test(code);
};
