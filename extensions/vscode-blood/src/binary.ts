import { access, constants, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

import { runProcess } from './process';

const EXECUTABLE = process.platform === 'win32' ? 'blood.exe' : 'blood';
const VERSION_TIMEOUT_MS = 10_000;

/** The oldest Blood that every feature works with. */
export const MINIMUM_VERSION = '0.0.20';

export type BloodBinary = {
  readonly path: string;
  readonly version: string;
};

/** A `blood` that the extension cannot work with. */
export type RejectedBinary =
  | {
      readonly _tag: 'Unusable';
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly _tag: 'Outdated';
      readonly path: string;
      readonly version: string;
    };

export type BinaryLookup =
  | {
      readonly _tag: 'Found';
      readonly binary: BloodBinary;
      /** Earlier candidates, which a terminal can prefer. */
      readonly rejected: readonly RejectedBinary[];
    }
  | { readonly _tag: 'NotFound'; readonly searched: readonly string[] }
  | RejectedBinary;

export const describeBinary = (rejected: RejectedBinary): string =>
  rejected._tag === 'Outdated'
    ? `${rejected.path} is Blood ${rejected.version}, but Blood Lang Tools needs Blood ${MINIMUM_VERSION} or newer`
    : `Blood Lang Tools cannot use ${rejected.path}: ${rejected.reason}`;

const isExecutable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    // Folders are executable too.
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

/** Release archives exist for these platforms only (Blood 0.0.20). */
export const isSupportedPlatform = (
  platform: string = process.platform,
  arch: string = process.arch,
): boolean =>
  (platform === 'darwin' && arch === 'arm64') ||
  (platform === 'linux' && (arch === 'arm64' || arch === 'x64'));

/**
 * The installer prints the PATH line but does not apply it, so `~/.blood/bin`
 * is searched as well.
 */
export const binaryCandidates = (
  configuredPath: string,
  environmentPath: string = process.env['PATH'] ?? '',
  home: string = homedir(),
): string[] => {
  if (configuredPath !== '') return [configuredPath];
  const directories = [
    // A relative PATH entry would resolve inside the opened project.
    ...environmentPath.split(delimiter).filter((entry) => isAbsolute(entry)),
    join(home, '.blood', 'bin'),
  ];
  return [...new Set(directories)].map((entry) => join(entry, EXECUTABLE));
};

export const parseVersion = (output: string): string | undefined =>
  /^blood (\d+\.\d+\.\d+\S*)/m.exec(output)?.[1];

const isOutdated = (version: string): boolean =>
  version.localeCompare(MINIMUM_VERSION, 'en', { numeric: true }) < 0;

const inspectBinary = async (
  path: string,
): Promise<BloodBinary | RejectedBinary> => {
  const result = await runProcess(path, ['--version'], {
    // A manifest in the working directory can pin another compiler.
    cwd: homedir(),
    timeoutMs: VERSION_TIMEOUT_MS,
  });
  if (result._tag !== 'Exited') {
    return {
      _tag: 'Unusable',
      path,
      reason:
        result._tag === 'SpawnFailed'
          ? result.message
          : 'blood --version did not finish',
    };
  }
  const version = parseVersion(result.stdout);
  if (version === undefined) {
    return {
      _tag: 'Unusable',
      path,
      reason: `blood --version exited with status ${result.code} and printed no version`,
    };
  }
  return isOutdated(version)
    ? { _tag: 'Outdated', path, version }
    : { path, version };
};

/**
 * Finds the first `blood` that works. The shim of a version manager can fail
 * outside of the folders it is set up for, and then a later one counts.
 */
export const findBinary = async (
  configuredPath: string,
): Promise<BinaryLookup> => {
  if (configuredPath !== '' && !isAbsolute(configuredPath)) {
    return {
      _tag: 'Unusable',
      path: configuredPath,
      reason: 'bloodTools.path must be an absolute path',
    };
  }
  const candidates = binaryCandidates(configuredPath);
  const rejected: RejectedBinary[] = [];
  for (const candidate of candidates) {
    if (!(await isExecutable(candidate))) continue;
    const found = await inspectBinary(candidate);
    if (!('_tag' in found)) return { _tag: 'Found', binary: found, rejected };
    rejected.push(found);
  }
  const [first] = rejected;
  if (first) return first;
  return configuredPath === ''
    ? { _tag: 'NotFound', searched: candidates }
    : {
        _tag: 'Unusable',
        path: configuredPath,
        reason: 'the file does not exist or is not executable',
      };
};

/**
 * Describes the files that `findBinary` looks at, without starting one. It
 * differs after Blood was installed, updated or removed. The link in
 * `~/.blood/bin` stays the same then, so this looks at the file behind it.
 */
export const installedFiles = async (
  configuredPath: string,
): Promise<string> => {
  const files = await Promise.all(
    binaryCandidates(configuredPath).map(async (path) => {
      const file = await stat(path).catch(() => undefined);
      return file && `${path} ${file.ino} ${file.size} ${file.mtimeMs}`;
    }),
  );
  return files.filter((file) => file !== undefined).join('\n');
};
