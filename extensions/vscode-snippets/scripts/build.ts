import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const extensionRoot = fileURLToPath(new URL('..', import.meta.url));
const repositoryRoot = join(extensionRoot, '..', '..');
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
  await Promise.all([
    copyFile(
      join(extensionRoot, 'src', 'snippets', snippetsArtifact),
      join(outputSnippetsDirectory, snippetsArtifact),
    ),
    // The changelog stays at the repository root because published Marketplace
    // pages link to it there. vsce only packages files inside the extension.
    copyFile(
      join(repositoryRoot, 'CHANGELOG.md'),
      join(extensionRoot, 'CHANGELOG.md'),
    ),
  ]);
  await bundle(process.argv.includes('--watch'));
};

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Build failed: ${message}\n`);
  process.exitCode = 1;
}
