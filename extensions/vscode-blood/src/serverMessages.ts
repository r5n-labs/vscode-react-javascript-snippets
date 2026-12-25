import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';

import { MINIMUM_VERSION, type BinaryLookup } from './binary';
import { isInFetchedPackage } from './packages';

export type ServerExit = {
  readonly code: number | null;
  readonly signal: string | null;
  /** The last lines the server wrote to stderr. */
  readonly stderr: readonly string[];
};

export type ServerFailure =
  | { readonly _tag: 'NotStarted'; readonly message: string }
  | { readonly _tag: 'ToolchainMissing'; readonly version: string }
  /** The project asks for a version that blood no longer accepts. */
  | { readonly _tag: 'PinTooOld'; readonly message: string }
  /** The project asks for something that is no version. */
  | { readonly _tag: 'PinInvalid'; readonly message: string }
  | { readonly _tag: 'Refused'; readonly message: string }
  | { readonly _tag: 'Stopped'; readonly message: string };

/** Why blood cannot run the version that a project asks for. */
export type PinMismatch = Extract<
  ServerFailure,
  { readonly _tag: 'ToolchainMissing' | 'PinTooOld' }
>;

export type ServerState =
  | { readonly _tag: 'NoProject' }
  | { readonly _tag: 'TurnedOff' }
  | { readonly _tag: 'Starting' }
  | {
      readonly _tag: 'Running';
      /** The version the server itself reports. */
      readonly version?: string | undefined;
      readonly warning?: string | undefined;
      /** The server runs, but not in the version that the project asks for. */
      readonly mismatch?: PinMismatch | undefined;
    }
  | { readonly _tag: 'Failed'; readonly failure: ServerFailure };

export type ServerStatus = {
  readonly text: string;
  readonly detail: string;
  readonly severity: 'information' | 'warning' | 'error';
  readonly busy: boolean;
  readonly action:
    | 'restart'
    | 'lookAgain'
    | 'changePin'
    | 'showOutput'
    | undefined;
};

/**
 * `blood lsp` reads the project's own store when it finds one, and then a
 * `blood check` or `blood test` at the same moment leaves it without
 * diagnostics. With another `--db` folder it keeps a temporary store instead.
 * blood neither creates this folder nor writes to it.
 */
export const databaseFolder = (
  storage: string,
  root: string,
  owner: 'lsp' | 'lint' | 'types' | 'names' | 'rename' | 'propagate' | 'run',
): string =>
  join(
    storage,
    owner,
    createHash('sha256').update(root).digest('hex').slice(0, 16),
  );

/**
 * The full name in a hover of the server, such as `std.Vec.push` in
 * `pub fn std.Vec.push<T>(mut v: Vec<T>, item: move T)`.
 */
export const hoverSubject = (markdown: string): string | undefined =>
  /^(?:[a-z]+ )*?(?:fn|struct|enum|trait|type|const|service|layer|bundle|impl)(?:<[^>\n]*>)? ([\w.#]+)/m.exec(
    markdown,
  )?.[1];

/** Allows `limit` restarts within any period of `windowMs`. */
export const createRestartBudget = (
  limit: number,
  windowMs: number,
): ((now: number) => boolean) => {
  let restarts: readonly number[] = [];
  return (now) => {
    restarts = restarts.filter((time) => now - time < windowMs);
    if (restarts.length >= limit) return false;
    restarts = [...restarts, now];
    return true;
  };
};

/** Reads what blood prints when it refuses to start. */
const readRefusal = (stderr: readonly string[]): ServerFailure | undefined => {
  const version = /toolchain (\d+\.\d+\.\d+) is not installed/.exec(
    stderr.join('\n'),
  )?.[1];
  if (version !== undefined) return { _tag: 'ToolchainMissing', version };

  const reason = stderr
    .findLast((line) => line.startsWith('blood: '))
    ?.slice('blood: '.length);
  if (reason === undefined) return undefined;
  // What follows the semicolon is advice for the command line.
  const message = (reason.split('; ')[0] ?? reason).replace(/^\.\//, '');
  const _tag = / pins Blood \S+, which is older than /.test(message)
    ? 'PinTooOld'
    : message.includes("'toolchain' wants a version")
      ? 'PinInvalid'
      : 'Refused';
  return { _tag, message };
};

/**
 * Since Blood 0.0.23 the server starts in its own version when it cannot run
 * the one of the project, and says so. All other commands still refuse.
 */
export const parsePinNotice = (line: string): PinMismatch | undefined => {
  if (!/; running \d+\.\d+\.\d+\S* instead\b/.test(line)) return undefined;
  const reason = readRefusal([line]);
  return reason?._tag === 'ToolchainMissing' || reason?._tag === 'PinTooOld'
    ? reason
    : undefined;
};

/** Finds out why a server process ended when nobody asked it to. */
export const explainExit = (
  { code, signal, stderr }: ServerExit,
  wasReady: boolean,
): ServerFailure => {
  const refusal = wasReady ? undefined : readRefusal(stderr);
  if (refusal) return refusal;
  const how = signal === null ? `with status ${code}` : `by ${signal}`;
  return {
    _tag: 'Stopped',
    message: wasReady
      ? `The language server stopped ${how}`
      : `The language server stopped ${how} before it was ready`,
  };
};

export const describeFailure = (failure: ServerFailure): string =>
  failure._tag === 'ToolchainMissing'
    ? `This project needs Blood ${failure.version}, which is not installed`
    : failure.message;

/**
 * The server reports a refresh it could not finish on stderr only. The editor
 * then keeps the previous diagnostics, or none.
 */
export const parseServerWarning = (line: string): string | undefined => {
  const message = /^blood lsp: (.+)$/.exec(line.trimEnd())?.[1];
  if (message === undefined) return undefined;
  const discovery = /^discover failed: (.+)$/.exec(message)?.[1];
  if (discovery !== undefined) {
    // The full path of the manifest would hide what is wrong with it.
    const reason = discovery.replace(
      /^.*[\\/](?=(?:package|workspace)\.blood:)/,
      '',
    );
    return `The project could not be read: ${reason}`;
  }
  return message.startsWith('pin checkout failed')
    ? 'Diagnostics are out of date because the store was busy. Save the file to try again'
    : `Diagnostics are out of date: ${message}`;
};

/** The status while there is no compiler to work with. */
export const describeRejected = (
  lookup: Exclude<BinaryLookup, { _tag: 'Found' }>,
): ServerStatus => {
  const status = { busy: false, action: 'lookAgain' } as const;
  switch (lookup._tag) {
    case 'NotFound':
      return {
        ...status,
        text: 'Blood not found',
        detail: 'Install Blood or set bloodTools.path',
        severity: 'warning',
      };
    case 'Outdated':
      return {
        ...status,
        text: `Blood ${lookup.version}`,
        detail: `Needs Blood ${MINIMUM_VERSION} or newer: run blood update`,
        severity: 'error',
      };
    case 'Unusable':
      return {
        ...status,
        text: 'Blood does not start',
        detail: `${lookup.path}: ${lookup.reason}`,
        severity: 'error',
      };
  }
};

/** With a pin that is too old, the next start would end in the same way. */
const actionFor = ({ _tag }: ServerFailure): 'changePin' | 'restart' =>
  _tag === 'PinTooOld' ? 'changePin' : 'restart';

export const describeState = (
  installedVersion: string,
  state: ServerState,
): ServerStatus => {
  const version = state._tag === 'Running' ? state.version : undefined;
  const status = {
    text: `Blood ${version ?? installedVersion}`,
    severity: 'information',
    busy: false,
    action: 'restart',
  } as const;

  switch (state._tag) {
    case 'NoProject':
      return {
        ...status,
        detail: 'No project: language features need a package.blood',
        action: undefined,
      };
    case 'TurnedOff':
      return {
        ...status,
        detail: 'Language server is turned off in the settings',
        action: undefined,
      };
    case 'Starting':
      return {
        ...status,
        detail: 'Language server is starting',
        busy: true,
        action: 'showOutput',
      };
    case 'Running':
      if (state.warning !== undefined) {
        return {
          ...status,
          detail: state.warning,
          severity: 'warning',
          action: 'showOutput',
        };
      }
      return state.mismatch === undefined
        ? { ...status, detail: 'Language server is running' }
        : {
            ...status,
            detail: describeFailure(state.mismatch),
            severity: 'warning',
            action: actionFor(state.mismatch),
          };
    case 'Failed':
      return {
        ...status,
        detail: describeFailure(state.failure),
        severity: 'error',
        action: actionFor(state.failure),
      };
  }
};

/** The document a protocol message is about, if it is about one. */
export const messageDocument = (params: unknown): string | undefined => {
  if (typeof params !== 'object' || params === null) return undefined;
  if (!('textDocument' in params)) return undefined;
  const { textDocument } = params;
  if (typeof textDocument !== 'object' || textDocument === null) {
    return undefined;
  }
  return 'uri' in textDocument && typeof textDocument.uri === 'string'
    ? textDocument.uri
    : undefined;
};

/**
 * Whether a change on disk can change diagnostics. A `*.blood` watcher also
 * reports the `.blood` folder, where older versions of blood keep their store
 * and fetched packages.
 */
export const isProjectSource = (path: string): boolean =>
  !/(?:^|[\\/])\.blood(?:[\\/]|$)/.test(path) && !isInFetchedPackage(path);

/**
 * Whether a path, relative to its workspace folder, can be a folder that the
 * user writes sources in. VS Code reports a new folder without its files.
 */
export const isSourceFolder = (path: string): boolean =>
  !/(?:^|[\\/])(?:\.|(?:target|node_modules)(?:[\\/]|$))/.test(path);

export const MANIFESTS: readonly string[] = [
  'package.blood',
  'workspace.blood',
];

export const isManifest = (path: string): boolean =>
  MANIFESTS.includes(basename(path));
