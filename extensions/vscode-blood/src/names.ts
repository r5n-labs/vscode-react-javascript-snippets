import type { Uri } from 'vscode';

import type { ServerHooks, ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import type { TypeProbe } from './typeProbe';

export type Names = {
  readonly hover: ServerHooks['hover'];
  readonly definition: ServerHooks['definition'];
  readonly dispose: () => void;
};

/**
 * Everything that works with names: the standard library as read-only files,
 * definitions, completion, signature help and references.
 */
export const registerNames = (
  _session: BloodSession,
  _globalStorage: Uri,
  _probe: TypeProbe | undefined,
  _offers: ServerOffers,
): Names => ({
  hover: () => Promise.resolve(undefined),
  definition: () => Promise.resolve(undefined),
  dispose: () => undefined,
});
