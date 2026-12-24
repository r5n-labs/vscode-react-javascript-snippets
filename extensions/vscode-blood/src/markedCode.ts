import { callEnd } from './calls';
import type { Range } from './statements';
import type { Source } from './typedHoles';

/** `prices.total`, `"text"` or `-1`, for an error that has only a start. */
export const wordAtError = (code: string): string =>
  /^(?:-?\d[\w.]*|[\w.]+|"[^"]*"|\S)/.exec(code)?.[0] ?? '';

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
  // A chain can go on in the lines below.
  const chain = /^[^\n]*(?:\n\s*\.[^\n]*)*/.exec(code.slice(start))?.[0] ?? '';
  const [found, ...others] = chain.matchAll(
    new RegExp(`\\.\\s*${name ?? ''}(?!\\w)`, 'g'),
  );
  return name === undefined || !found || others.length > 0
    ? undefined
    : start + found.index + found[0].length;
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
        // Not the start of a longer value, such as a call.
        return /^\s*[,)}\n]/.test(code.slice(word)) ? word : undefined;
      default:
        return word;
    }
  })();
  return end === undefined ? undefined : { start, end };
};
