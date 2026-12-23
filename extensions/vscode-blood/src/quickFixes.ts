import { Disposable } from 'vscode';

import type { ServerOffers } from './serverHooks';
import type { BloodSession } from './session';

/** Quick fixes for compiler errors and lint findings. */
export const registerQuickFixes = (
  _session: BloodSession,
  _offers: ServerOffers,
): Disposable => new Disposable(() => undefined);
