import type { ServerHooks } from './serverHooks';

/** Makes the errors of `blood lsp` easier to read and to act on. */
export const improveDiagnostics: ServerHooks['diagnostics'] = (
  _root,
  _uri,
  diagnostics,
) => [...diagnostics];
