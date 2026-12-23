import type { CancellationToken, Position, TextDocument, Uri } from 'vscode';

import type { BloodSession } from './session';

/** A variable that the compiler sees at a place in the code. */
export type VisibleLocal = {
  readonly name: string;
  /** How the function holds it, in the words of the compiler. */
  readonly mode: 'borrow' | 'mut' | 'move';
  /** The full type, such as `std.Vec<shop.model.Line>`. */
  readonly type: string;
};

/**
 * Asks the compiler for types with typed holes (`$name`), in a private copy of
 * the project that also has the unsaved text. Everything resolves to undefined
 * when the compiler gives no certain answer.
 */
export type TypeProbe = {
  /** The variables at a position; of two with one name only the visible one. */
  readonly localsAt: (
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ) => Promise<readonly VisibleLocal[] | undefined>;
  /**
   * The type of the expression that ends at a position, such as `cart.lines`
   * in `cart.lines.pu`. The statement around it may be unfinished.
   */
  readonly expressionType: (
    document: TextDocument,
    end: Position,
    token: CancellationToken,
  ) => Promise<string | undefined>;
  readonly dispose: () => void;
};

export const createTypeProbe = (
  _session: BloodSession,
  _storage: Uri,
): TypeProbe => ({
  localsAt: () => Promise.resolve(undefined),
  expressionType: () => Promise.resolve(undefined),
  dispose: () => undefined,
});
