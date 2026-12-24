import { callEnd, chainAt } from './calls';
import type { Range } from './statements';
import type { Source } from './typedHoles';

/** `prices.total`, `"text"` or `-1e+5`, for an error that has only a start. */
export const wordAtError = (code: string): string =>
  /^(?:-?\d[\d_.]*[eE][+-]\d\w*|-?\d[\w.]*|[\w.]+|"[^"]*"|\S)/.exec(
    code,
  )?.[0] ?? '';

/** The call that can fail, unless another one has the same name. */
const failingCall = (
  code: string,
  start: number,
  message: string,
): number | undefined => {
  const callee = /^`([^`]+)` raises /.exec(message)?.[1];
  if (callee === undefined) return undefined;
  const end = callEnd(code, start, callee);
  const isOnly =
    end !== undefined &&
    callEnd(code, start, callee, (other) => other <= end) === undefined;
  return isOnly ? end : undefined;
};

/** The end of a member that a type does not have, if its place is certain. */
const wrongMember = (
  code: string,
  start: number,
  message: string,
): number | undefined => {
  const [, field, method] =
    /no (?:`(\w+)` field|method `(\w+)`) on /.exec(message) ?? [];
  const name = field ?? method;
  const [found, ...others] =
    chainAt(code, start)
      ?.slice(1)
      .filter((part) => part.name === name) ?? [];
  return others.length > 0 ? undefined : found?.nameEnd;
};

/** The end of `v` or `s[0].v`, if that is all that stands there. */
const wholePlace = (code: string, start: number): number | undefined => {
  const parts = chainAt(code, start);
  const end = parts?.at(-1)?.end;
  if (end === undefined || parts?.some(({ isCall }) => isCall)) {
    return undefined;
  }
  return /^\s*[,)}\]\n]/.test(code.slice(end)) ? end : undefined;
};

/**
 * The code that an error is about. `blood lint` and `blood check` give only the
 * start of it, unlike the language server. Undefined where a wrong end would
 * put a quick fix in the wrong place.
 */
export const markedCode = (
  { code }: Pick<Source, 'code'>,
  { code: error, message }: { readonly code: string; readonly message: string },
  start: number,
): Range | undefined => {
  const word = start + wordAtError(code.slice(start)).length;
  const end = ((): number | undefined => {
    switch (error) {
      case 'unhandled_failure':
        return / is not handled/.test(message) && !message.includes('` raises ')
          ? word
          : failingCall(code, start, message);
      case 'unknown_field':
      case 'dot_call':
        return wrongMember(code, start, message);
      case 'convention_mismatch':
      case 'moved_read_param':
        return wholePlace(code, start);
      default:
        return word;
    }
  })();
  return end === undefined ? undefined : { start, end };
};
