import {
  languages,
  MarkdownString,
  ParameterInformation,
  SignatureHelp,
  SignatureInformation,
  type Disposable,
} from 'vscode';

import { describeFound, type NameLookup } from './nameLookup';
import type { ServerOffers } from './serverHooks';
import { openBrackets } from './statements';
import { parametersOf } from './symbols';

/** The number of commas between an open bracket and an offset. */
export const argumentIndex = (
  code: string,
  bracket: number,
  offset: number,
): number => {
  let depth = 0;
  let commas = 0;
  for (const character of code.slice(bracket + 1, offset)) {
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
    if (depth === 0 && character === ',') commas += 1;
  }
  return commas;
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
        const { code, units } = context.source;
        const offset = document.offsetAt(position);
        const unit = units.find(
          ({ start, end }) => start <= offset && offset <= end,
        );
        const [inner] = unit ? openBrackets(code, unit.start, offset) : [];
        if (inner?.bracket !== '(') return undefined;
        const called = await lookup.callee(context, inner.offset, token);
        if (!called || token.isCancellationRequested) return undefined;

        const { found, isMethod } = called;
        const { doc } = describeFound(found);
        const label = (found.member?.text ?? found.symbol.signature)
          .replaceAll(/\s+/g, ' ')
          .replace(/ (?:\{[^{}]*|=.*)$/, '');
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
          argumentIndex(code, inner.offset, offset) + (isMethod ? 1 : 0);
        return help;
      },
    },
    '(',
    ',',
  );
