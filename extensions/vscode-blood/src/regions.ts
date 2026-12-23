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
