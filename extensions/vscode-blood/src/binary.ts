import { access, constants, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

import { runProcess } from './process';

const EXECUTABLE = process.platform === 'win32' ? 'blood.exe' : 'blood';
const VERSION_TIMEOUT_MS = 10_000;

export type BloodBinary = {
  readonly path: string;
  readonly version: string;
};

export type BinaryLookup =
  | { readonly _tag: 'Found'; readonly binary: BloodBinary }
  | { readonly _tag: 'NotFound'; readonly searched: readonly string[] }
  | {
      readonly _tag: 'Unusable';
      readonly path: string;
      readonly reason: string;
    };

const isExecutable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    // Folders are executable too.
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

/** Release archives exist for these platforms only (Blood 0.0.19). */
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
  return [
    ...environmentPath
      .split(delimiter)
      // A relative PATH entry would resolve inside the opened project.
      .filter((directory) => isAbsolute(directory))
      .map((directory) => join(directory, EXECUTABLE)),
    join(home, '.blood', 'bin', EXECUTABLE),
  ];
};

export const parseVersion = (output: string): string | undefined =>
  /^blood (\d+\.\d+\.\d+\S*)/m.exec(output)?.[1];

const inspectBinary = async (path: string): Promise<BinaryLookup> => {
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
  return version === undefined
    ? {
        _tag: 'Unusable',
        path,
        reason: `blood --version exited with status ${result.code} and printed no version`,
      }
    : { _tag: 'Found', binary: { path, version } };
};

export const findBinary = async (
  configuredPath: string,
): Promise<BinaryLookup> => {
  const candidates = binaryCandidates(configuredPath);
  if (configuredPath !== '' && !isAbsolute(configuredPath)) {
    return {
      _tag: 'Unusable',
      path: configuredPath,
      reason: 'bloodTools.path must be an absolute path',
    };
  }
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return inspectBinary(candidate);
  }
  return configuredPath === ''
    ? { _tag: 'NotFound', searched: candidates }
    : {
        _tag: 'Unusable',
        path: configuredPath,
        reason: 'the file does not exist or is not executable',
      };
};
