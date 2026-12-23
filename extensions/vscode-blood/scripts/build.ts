import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const extensionRoot = fileURLToPath(new URL('..', import.meta.url));

const main = async (): Promise<void> => {
  await rm(join(extensionRoot, 'lib'), { force: true, recursive: true });
  const processHandle = Bun.spawn({
    cmd: [
      process.execPath,
      'build',
      'src/index.ts',
      '--target=node',
      '--format=cjs',
      '--external=vscode',
      '--sourcemap=linked',
      '--outdir=lib',
      ...(process.argv.includes('--watch') ? ['--watch'] : []),
    ],
    cwd: extensionRoot,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await processHandle.exited;
  if (exitCode !== 0) {
    throw new Error(`Bundling src/index.ts exited with status ${exitCode}`);
  }
};

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Build failed: ${message}\n`);
  process.exitCode = 1;
}
