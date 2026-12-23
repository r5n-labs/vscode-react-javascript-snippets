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
