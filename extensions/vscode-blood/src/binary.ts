import { access, constants, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { runProcess } from './process';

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

export type PlatformSupport = 'Supported' | 'Experimental' | 'None';

/**
 * The platforms with a release archive (Blood 0.0.21). The one for Windows is
 * experimental, in Blood and here.
 */
export const platformSupport = (
  platform: string = process.platform,
  arch: string = process.arch,
): PlatformSupport => {
  switch (`${platform}-${arch}`) {
    case 'darwin-arm64':
    case 'linux-arm64':
    case 'linux-x64':
      return 'Supported';
    case 'win32-x64':
      return 'Experimental';
    default:
      return 'None';
  }
};

/** The page of Blood that explains the installation. */
export const installGuide = (platform: string = process.platform): string =>
  platform === 'win32'
    ? 'https://github.com/anomalyco/blood/blob/HEAD/docs/windows-bootstrap.md#install-it'
    : 'https://github.com/anomalyco/blood#get-started';

/** Where the search for `blood` begins. */
export type SearchPlaces = {
  readonly platform: string;
  /** The variable PATH. */
  readonly path: string;
  readonly home: string;
  /** The variable LOCALAPPDATA of Windows. */
  readonly localAppData: string;
};

const searchPlaces = (): SearchPlaces => ({
  platform: process.platform,
  path: process.env['PATH'] ?? '',
  home: homedir(),
  localAppData: process.env['LOCALAPPDATA'] ?? '',
});

/**
 * The folders of the installers are searched as well: the one for macOS and
 * Linux prints the PATH line but does not apply it, and the one for Windows
 * changes PATH only for programs that start later.
 */
export const binaryCandidates = (
  configuredPath: string,
  { platform, path, home, localAppData }: SearchPlaces = searchPlaces(),
): string[] => {
  if (configuredPath !== '') return [configuredPath];
  const isWindows = platform === 'win32';
  const { delimiter, isAbsolute, join } = isWindows ? win32 : posix;
  const directories = [
    ...path
      .split(delimiter)
      // Windows allows quotes around a folder.
      .map((entry) => (isWindows ? entry.replaceAll('"', '') : entry)),
    ...(isWindows
      ? [join(localAppData, 'Programs', 'Blood', 'bin')]
      : [join(home, '.blood', 'bin')]),
    // A relative entry would resolve inside the opened project.
  ].filter((entry) => isAbsolute(entry));
  const name = isWindows ? 'blood.exe' : 'blood';
  return [...new Set(directories)].map((entry) => join(entry, name));
};

/** Why a path from the settings cannot work, whatever is there. */
export const refusePath = (
  configuredPath: string,
  platform: string = process.platform,
): string | undefined => {
  const isWindows = platform === 'win32';
  if (!(isWindows ? win32 : posix).isAbsolute(configuredPath)) {
    return 'bloodTools.path must be an absolute path';
  }
  // Without a shell, Windows starts no scripts such as `blood.cmd`.
  return isWindows && !/\.exe$/i.test(configuredPath)
    ? 'on Windows, bloodTools.path must name a program such as blood.exe'
    : undefined;
};

export const parseVersion = (output: string): string | undefined =>
  /^blood (\d+\.\d+\.\d+\S*)/m.exec(output)?.[1];

export const isOlderThan = (version: string, other: string): boolean =>
  version.localeCompare(other, 'en', { numeric: true }) < 0;

const isOutdated = (version: string): boolean =>
  isOlderThan(version, MINIMUM_VERSION);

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
  const reason = configuredPath === '' ? undefined : refusePath(configuredPath);
  if (reason !== undefined) {
    return { _tag: 'Unusable', path: configuredPath, reason };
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
