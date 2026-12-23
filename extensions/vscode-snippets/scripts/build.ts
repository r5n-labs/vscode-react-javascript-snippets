import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const extensionRoot = fileURLToPath(new URL('..', import.meta.url));
const outputDirectory = join(extensionRoot, 'lib');
const outputSnippetsDirectory = join(outputDirectory, 'snippets');
const snippetsArtifact = 'generated.code-snippets';

const bundle = async (watch: boolean): Promise<void> => {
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
      ...(watch ? ['--watch'] : []),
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

const main = async (): Promise<void> => {
  await rm(outputDirectory, { force: true, recursive: true });
  await mkdir(outputSnippetsDirectory, { recursive: true });
  await copyFile(
    join(extensionRoot, 'src', 'snippets', snippetsArtifact),
    join(outputSnippetsDirectory, snippetsArtifact),
  );
  await bundle(process.argv.includes('--watch'));
};

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Build failed: ${message}\n`);
  process.exitCode = 1;
}
