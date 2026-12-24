/**
 * Packages an extension, unpacks the VSIX outside the repository and runs its
 * integration suite in a real VS Code. Testing the packaged files finds
 * problems that never show in the source tree: files missing from the VSIX and
 * paths that only exist on the build machine.
 *
 *   bun run scripts/testInVsCode.ts vscode-blood [vscode-version...]
 *
 * VSCODE_TEST_CACHE changes where VS Code is downloaded to.
 */
import { cp, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTests } from '@vscode/test-electron';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

const execute = async (cmd: readonly string[], cwd: string): Promise<void> => {
  const processHandle = Bun.spawn({
    cmd: [...cmd],
    cwd,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await processHandle.exited;
  if (exitCode !== 0) {
    throw new Error(`${cmd.join(' ')} exited with status ${exitCode}`);
  }
};

const isWindows = process.platform === 'win32';

/** Windows has no unzip, but its own tar reads zip archives too. */
const unpack = async (archive: string, folder: string): Promise<void> => {
  await mkdir(folder);
  const system = join(process.env['SystemRoot'] ?? '', 'System32');
  await execute(
    isWindows
      ? [join(system, 'tar.exe'), '-xf', archive, '-C', folder]
      : ['unzip', '-q', archive, '-d', folder],
    folder,
  );
};

/** Windows keeps files that a program still uses, and that is no failure. */
const cleanUp = async (folder: string): Promise<void> => {
  try {
    await rm(folder, { force: true, recursive: true });
  } catch (error) {
    if (!isWindows) throw error;
    process.stderr.write(`${folder} stays behind: ${String(error)}\n`);
  }
};

type Package = {
  readonly extensionRoot: string;
  readonly extensionPath: string;
  readonly suitePath: string;
};

const runIn = async (
  version: string,
  folder: string,
  { extensionRoot, extensionPath, suitePath }: Package,
): Promise<void> => {
  const workspace = join(folder, 'w');
  await mkdir(workspace, { recursive: true });
  const fixture = join(extensionRoot, 'integration', 'workspace');
  const entries = await readdir(fixture).catch(() => []);
  if (entries.length > 0) await cp(fixture, workspace, { recursive: true });
  // Each editor gets its own copy, because extensions may write to their
  // installation folder.
  const installed = join(folder, 'x');
  const userData = join(folder, 'u');
  await cp(extensionPath, installed, { recursive: true });

  await runTests({
    version,
    cachePath:
      process.env['VSCODE_TEST_CACHE'] ?? join(repositoryRoot, '.vscode-test'),
    extensionDevelopmentPath: installed,
    extensionTestsPath: suitePath,
    extensionTestsEnv: { INTEGRATION_USER_DATA: userData },
    launchArgs: [
      workspace,
      '--disable-extensions',
      // Chromium slows down windows that other windows cover.
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      `--user-data-dir=${userData}`,
      `--extensions-dir=${join(folder, 'e')}`,
    ],
  });
};

const main = async (): Promise<void> => {
  const [extension, ...requested] = process.argv.slice(2);
  if (!extension) {
    throw new Error('Usage: testInVsCode.ts <extension-folder> [version...]');
  }
  const versions = requested.length > 0 ? requested : ['stable'];

  const extensionRoot = join(repositoryRoot, 'extensions', extension);
  // VS Code opens a socket inside its user data folder, and socket paths are
  // limited to about 100 characters, so the folder names stay short.
  const work = await realpath(await mkdtemp(join(tmpdir(), 'vsx-')));
  try {
    const vsix = join(work, 'extension.vsix');
    const suitePath = join(work, 'suite.cjs');
    await execute(
      // The same as bunx, which need not be a program of its own on Windows.
      [
        process.execPath,
        'x',
        'vsce',
        'package',
        '--no-dependencies',
        '--out',
        vsix,
      ],
      extensionRoot,
    );
    await unpack(vsix, join(work, 'vsix'));
    await execute(
      [
        process.execPath,
        'build',
        join(extensionRoot, 'integration', 'index.ts'),
        '--target=node',
        '--format=cjs',
        '--external=vscode',
        `--outfile=${suitePath}`,
      ],
      repositoryRoot,
    );

    const packaged = {
      extensionRoot,
      extensionPath: join(work, 'vsix', 'extension'),
      suitePath,
    };
    const results = await Promise.allSettled(
      versions.map((version, index) =>
        runIn(version, join(work, String(index)), packaged),
      ),
    );
    const failed = versions.filter(
      (_, index) => results[index]?.status === 'rejected',
    );
    if (failed.length > 0) {
      throw new Error(`${extension} failed in VS Code ${failed.join(', ')}`);
    }
    process.stdout.write(`${extension} passed in ${versions.join(', ')}\n`);
  } finally {
    await cleanUp(work);
  }
};

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
