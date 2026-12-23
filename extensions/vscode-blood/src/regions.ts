import configuration from '../language-configuration.json';

export type Region = { readonly start: number; readonly end: number };

const { markers } = configuration.folding;
const START = new RegExp(markers.start);
const END = new RegExp(markers.end);

/** The lines from each region marker to the end marker that closes it. */
export const findRegions = (text: string): Region[] => {
  const open: number[] = [];
  return text.split(/\r\n|\r|\n/).flatMap((line, index) => {
    if (START.test(line)) open.push(index);
    if (!END.test(line)) return [];
    const start = open.pop();
    return start === undefined ? [] : [{ start, end: index }];
  });
};

/**
 * Adds the regions to the folding ranges of the server, which does not know
 * the markers. VS Code ignores them as soon as a server supplies ranges, and
 * keeps only one range per start line. A marker with a comment below it also
 * starts a comment range for the server, so that one makes way for the region.
 */
export const addRegions = <Range extends Region>(
  text: string,
  ranges: readonly Range[],
  toRange: (region: Region) => Range,
): Range[] => {
  const regions = findRegions(text);
  const starts = new Set(regions.map(({ start }) => start));
  return [
    ...ranges.filter(({ start }) => !starts.has(start)),
    ...regions.map(toRange),
  ];
};
