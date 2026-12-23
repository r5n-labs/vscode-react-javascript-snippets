import type { ServerHooks, ServerOffers } from './serverHooks';
import type { BloodSession } from './session';
import type { TypeProbe } from './typeProbe';

export type LocalTypes = {
  readonly hover: ServerHooks['hover'];
  readonly dispose: () => void;
};

/** Types of variables: on hover, and as inlay hints. */
export const registerLocalTypes = (
  _session: BloodSession,
  _probe: TypeProbe,
  _offers: ServerOffers,
  _options: { readonly inlayHints: boolean },
): LocalTypes => ({
  hover: () => Promise.resolve(undefined),
  dispose: () => undefined,
});
