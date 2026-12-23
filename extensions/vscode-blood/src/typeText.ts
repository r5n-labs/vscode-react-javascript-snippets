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
  [...code.slice(0, offset).matchAll(/^[ \t]*namespace[ \t]+([\w.]+)/gm)].at(
    -1,
  )?.[1];

/** Words that are never the name of a variable. */
const RESERVED: ReadonlySet<string> = new Set(
  'as assert bool break catch const continue defer else enum errdefer f32 f64 fail fails false fn for fork from i128 i16 i32 i64 i8 if impl in is let loop match move mut namespace needs priv provide pub race recur return scope service str struct test trait true try u128 u16 u32 u64 u8 view where while'.split(
    ' ',
  ),
);

/**
 * Whether a function can have a variable with this name: a parameter, or a name
 * from a `let`, a loop, a closure or a pattern. A word that is only used, such
 * as a function, is none, and asking the compiler about it is a waste.
 */
export const bindsName = (code: string, name: string): boolean =>
  !RESERVED.has(name) &&
  new RegExp(
    `(?<![\\w.])(?:(?:let|for|mut|move)\\s+${name}\\b|${name}\\s*(?:[:,)}|\\]]|=(?!=)|in\\b))`,
  ).test(code);
