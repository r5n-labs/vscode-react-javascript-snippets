import type { GenerationSettings } from '../types';

const NAMED_IMPORT = /^import \{ (.+) \} from ('[^']+');$/;

/** React Router v6 exports from one package what v7 splits into two. */
const useReactRouterDom = (body: readonly string[]): string[] => {
  const lines: string[] = [];
  for (const sourceLine of body) {
    const line = sourceLine.replace(
      /'react-router(?:\/dom)?'/,
      "'react-router-dom'",
    );
    const current = NAMED_IMPORT.exec(line);
    const previous = NAMED_IMPORT.exec(lines.at(-1) ?? '');
    if (current && previous && current[2] === previous[2]) {
      lines[lines.length - 1] =
        `import { ${previous[1]}, ${current[1]} } from ${current[2]};`;
      continue;
    }
    lines.push(line);
  }
  return lines;
};

export const applyCodeStyle = (
  body: readonly string[],
  {
    quotes,
    reactRouterPackage,
    semicolons,
  }: Pick<GenerationSettings, 'quotes' | 'reactRouterPackage' | 'semicolons'>,
): string[] => {
  const lines =
    reactRouterPackage === 'react-router-dom'
      ? useReactRouterDom(body)
      : [...body];

  return lines.map((line) => {
    const terminated = semicolons ? line : line.replace(/;$/, '');
    return quotes === 'double'
      ? terminated.replaceAll(/'([^'"]*)'/g, '"$1"')
      : terminated;
  });
};
