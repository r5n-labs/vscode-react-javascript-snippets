import {
  languages,
  MarkdownString,
  ParameterInformation,
  SignatureHelp,
  SignatureInformation,
  type Disposable,
} from 'vscode';

import { closeAt, placeAt } from './cursor';
import { describeFound, type Found, type NameLookup } from './nameLookup';
import { maskLiterals } from './scan';
import type { ServerOffers } from './serverHooks';
import { bodyAfter, closingBracket, type Range } from './statements';
import { parametersOf, signatureText } from './symbols';

/** The types in `Map.new<str, u64>()`; a comparison has a space before `<`. */
const TYPE_ARGUMENTS = /(?<=\w)<[\w\s.,<>()[\]]*?>(?=\s*[({.])/g;

/** The number of commas between an open bracket and an offset. */
const argumentIndex = (
  code: string,
  bracket: number,
  offset: number,
): number => {
  let depth = 0;
  let commas = 0;
  const written = code.slice(bracket + 1, offset);
  for (const character of written.replaceAll(TYPE_ARGUMENTS, '')) {
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
    if (depth === 0 && character === ',') commas += 1;
  }
  return commas;
};

const withoutComments = (text: string): string => {
  const code = maskLiterals(text).split('\n');
  return text
    .split('\n')
    .map((line, index) => {
      // The ends of a literal stay in the code, so a comment is behind them.
      const comment = line.indexOf('//', code[index]?.trimEnd().length);
      return comment < 0 ? line : line.slice(0, comment);
    })
    .join('\n');
};

/** A function on one line, without attributes, comments and its body. */
const labelOf = ({
  source,
  declaration,
  member,
}: Found): { readonly label: string; readonly parameters: Range[] } => {
  const line = withoutComments(
    member?.text ?? signatureText(source, declaration),
  )
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/(?<=\() |,? (?=\))/g, '')
    .replace(/^(?:@[\w.]+(?:\([^()]*\))? ?)+/, '');
  // Text in a default value can look like brackets and commas.
  const code = maskLiterals(line);
  const written = parametersOf(code);
  // Types in `<...>` before can have brackets too, but no names in them.
  const open = code.indexOf(`(${written[0]}`);
  const close = open < 0 ? undefined : closingBracket(code, open);
  if (close === undefined) return { label: line, parameters: [] };

  let end = open;
  const parameters = written.map((parameter) => {
    const start = code.indexOf(parameter, end);
    end = start + parameter.length;
    return { start, end };
  });
  // Only what follows the parameters can be a body or `= @intrinsic(...)`.
  const body = bodyAfter(code, close + 1)?.start;
  const rest = code.slice(close, body === undefined ? undefined : body - 1);
  const label = line.slice(
    0,
    close + rest.replace(/ = .*$/, '').trimEnd().length,
  );
  return { label, parameters };
};

/** Shows the parameters of a function while its arguments are written. */
export const registerSignatureHelp = (
  lookup: NameLookup,
  offers: ServerOffers,
): Disposable =>
  languages.registerSignatureHelpProvider(
    { language: 'blood', scheme: 'file' },
    {
      provideSignatureHelp: async (document, position, token) => {
        if (offers(document, 'signatureHelpProvider')) return undefined;
        const call = await lookup.answer(document, async (context) => {
          const offset = document.offsetAt(position);
          const source = closeAt(context.source, offset);
          const [inner] = placeAt(source, offset).open;
          if (inner?.bracket !== '(') return undefined;
          const { offset: bracket } = inner;
          const called = await lookup.callee(
            { ...context, source },
            bracket,
            token,
          );
          return (
            called && {
              ...called,
              index: argumentIndex(source.code, bracket, offset),
            }
          );
        });
        if (!call || token.isCancellationRequested) return undefined;

        const { found, isMethod, index } = call;
        const { doc } = describeFound(found);
        const { label, parameters } = labelOf(found);
        if (parameters.length === 0) return undefined;

        const signature = new SignatureInformation(
          label,
          doc === '' ? undefined : new MarkdownString(doc),
        );
        signature.parameters = parameters.map(
          ({ start, end }) => new ParameterInformation([start, end]),
        );
        const help = new SignatureHelp();
        help.signatures = [signature];
        help.activeSignature = 0;
        // The value before the dot is the first argument.
        help.activeParameter = index + (isMethod ? 1 : 0);
        return help;
      },
    },
    '(',
    ',',
  );
