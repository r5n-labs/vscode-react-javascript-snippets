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
import { bodyAfter } from './statements';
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

/** A function on one line, without attributes, comments and its body. */
const labelOf = ({ source, declaration, member }: Found): string => {
  const text = member?.text ?? signatureText(source, declaration);
  const code = maskLiterals(text);
  const line = text
    // A `//` in a string still has the closing quote behind it.
    .replaceAll(/\/\/[^\n]*/g, (comment, offset: number) =>
      code.slice(offset, offset + comment.length).trim() === '' ? '' : comment,
    )
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/(?<=\() |,? (?=\))/g, '')
    .replace(/^(?:@[\w.]+(?:\([^()]*\))? ?)+/, '');
  const parameters = parametersOf(line);
  const last = parameters.at(-1) ?? '';
  // Only what follows the parameters can be a body or `= @intrinsic(...)`.
  const end =
    line.indexOf(last, line.indexOf(parameters[0] ?? '')) + last.length;
  const rest = line.slice(end);
  const body = bodyAfter(rest, 0);
  return (
    line.slice(0, end) +
    (body ? rest.slice(0, body.start - 1) : rest.replace(/ =.*$/, '')).trimEnd()
  );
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
        const context = await lookup.contextOf(document);
        if (!context) return undefined;
        const offset = document.offsetAt(position);
        const source = closeAt(context.source, offset);
        const [inner] = placeAt(source, offset).open;
        if (inner?.bracket !== '(') return undefined;
        const called = await lookup.callee(
          { ...context, source },
          inner.offset,
          token,
        );
        if (!called || token.isCancellationRequested) return undefined;

        const { found, isMethod } = called;
        const { doc } = describeFound(found);
        const label = labelOf(found);
        const parameters = parametersOf(label);
        if (parameters.length === 0) return undefined;

        const signature = new SignatureInformation(
          label,
          doc === '' ? undefined : new MarkdownString(doc),
        );
        signature.parameters = parameters.map(
          (parameter) => new ParameterInformation(parameter),
        );
        const help = new SignatureHelp();
        help.signatures = [signature];
        help.activeSignature = 0;
        // The value before the dot is the first argument.
        help.activeParameter =
          argumentIndex(source.code, inner.offset, offset) + (isMethod ? 1 : 0);
        return help;
      },
    },
    '(',
    ',',
  );
