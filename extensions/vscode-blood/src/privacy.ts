/**
 * What blood lets a file do with private names. Three borders are not the same:
 *
 * - A private name can be used only in its own namespace. Outside its file it
 *   goes without the namespace: `aid()`, not `shop.aid()`.
 * - The private parts of a type can be written, built and matched only in the
 *   namespace of the type. A `linear` type is private in that sense as a whole.
 * - Its private fields can be read in the whole package, and with a Blood older
 *   than 0.0.22 in every package.
 */

import { isOlderThan } from './binary';
import {
  findMembers,
  type BloodSymbol,
  type DeclarationSite,
  type SymbolTable,
} from './symbols';
import type { Source } from './typedHoles';
import { namespaceAt } from './typeText';

/** The file that wants to use a name. */
export type Viewer = {
  /** Relative to the project root, as in a symbol; undefined for a script. */
  readonly file: string | undefined;
  readonly version: string;
  /** The folder of the package that a file belongs to. */
  readonly packageOf: (file: string) => string;
};

export type Declared = {
  readonly source: Source;
  readonly declaration: DeclarationSite;
};

/** The first Blood that keeps private fields inside their package. */
const SEALS_FIELDS = '0.0.22';
/** The first Blood in which a method is private to the namespace, not the file. */
const SHARES_METHODS = '0.0.21';

const isOwnPackage = ({ file, packageOf }: Viewer, other: string): boolean =>
  file !== undefined && packageOf(file) === packageOf(other);

/**
 * Whether a name can be used as it would be written: by its full name, or
 * without the namespace.
 */
export const canName = (
  { name, kind, file, signature }: BloodSymbol,
  namespace: string | undefined,
  viewer: Viewer,
  table: SymbolTable,
  form: 'full' | 'short',
): boolean => {
  if (!/^priv\b/.test(signature)) return true;
  const prefix = namespace === undefined ? '' : `${namespace}.`;
  if (!name.startsWith(prefix) || !isOwnPackage(viewer, file)) return false;
  const [owner = '', ...rest] = name.slice(prefix.length).split('.');
  const isMember = rest.length > 0;
  // `shop.sub.aid` is not in `shop`, but `shop.Line.total` is.
  if (isMember && !table.get(`${prefix}${owner}`)) return false;
  if (file === viewer.file) return true;
  if (form === 'full') return false;
  return (
    !isMember || (kind === 'fn' && !isOlderThan(viewer.version, SHARES_METHODS))
  );
};

/** Whether code may write, build and match the private parts of a type. */
export const isAtHome = (
  { source, declaration }: Declared,
  file: string,
  namespace: string | undefined,
  viewer: Viewer,
): boolean =>
  namespaceAt(source.code, declaration.start) === namespace &&
  isOwnPackage(viewer, file);

export const isLinear = ({ source, declaration }: Declared): boolean =>
  /\blinear\b/.test(
    source.code.slice(declaration.start, declaration.name.start),
  );

/** Whether nobody but the namespace of a type can build or match it. */
export const isSealed = (type: Declared): boolean =>
  isLinear(type) ||
  findMembers(type.source, type.declaration).some(
    ({ kind, isPrivate }) => kind === 'field' && isPrivate,
  );

/** Whether private fields can be read that a file of a project declares. */
export const canReadFields = (viewer: Viewer, file: string): boolean =>
  isOlderThan(viewer.version, SEALS_FIELDS) || isOwnPackage(viewer, file);
