import { expect, test } from 'bun:test';

import {
  createRestartBudget,
  databaseFolder,
  describeState,
  explainExit,
  isProjectSource,
  isSourceFolder,
  messageDocument,
  parseServerWarning,
} from '../src/serverMessages';

// The stderr lines below were printed by blood 0.0.19.
const NOT_INSTALLED =
  'blood: toolchain 0.0.18 is not installed; run `blood toolchain install 0.0.18` (or set BLOOD_TOOLCHAIN=local)';
const TOO_OLD =
  'blood: ./package.blood pins Blood 0.0.1, which is older than the minimum allowed checkout pin 0.0.18; raise the pin, or set BLOOD_TOOLCHAIN=0.0.1 (or BLOOD_TOOLCHAIN=local) if you trust this checkout';
const BROKEN_MANIFEST =
  'blood lsp: discover failed: /work/my app/package.blood: 1:17: expected an unescaped identifier (1 to 128 bytes)';

const refused = (stderr: string) =>
  explainExit({ code: 2, signal: null, stderr: [stderr] }, false);

test('only a missing compiler leads to an offer to install it', () => {
  expect(refused(NOT_INSTALLED)).toEqual({
    _tag: 'ToolchainMissing',
    version: '0.0.18',
  });
  expect(refused(TOO_OLD)).toEqual({
    _tag: 'Refused',
    message:
      './package.blood pins Blood 0.0.1, which is older than the minimum allowed checkout pin 0.0.18',
  });
});

test('a version that is not plain X.Y.Z never reaches the install command', () => {
  expect(
    refused('blood: toolchain 0.0.18;curl is not installed; run it')._tag,
  ).toBe('Refused');
});

test('a server that was ready is not explained by its earlier output', () => {
  expect(
    explainExit({ code: null, signal: 'SIGKILL', stderr: [TOO_OLD] }, true),
  ).toEqual({
    _tag: 'Stopped',
    message: 'The language server stopped by SIGKILL',
  });
});

test('the restart budget refills when crashes are far apart', () => {
  const mayRestart = createRestartBudget(2, 1000);
  expect([0, 100, 200].map(mayRestart)).toEqual([true, true, false]);
  // The restart at 0 has left the window; the one at 100 has not.
  expect([1050, 1060].map(mayRestart)).toEqual([true, false]);
});

test('failed refreshes become warnings and other output does not', () => {
  expect(parseServerWarning(BROKEN_MANIFEST)).toBe(
    'The project could not be read: package.blood: 1:17: expected an unescaped identifier (1 to 128 bytes)',
  );
  expect(
    parseServerWarning(
      'blood lsp: pin checkout failed: the compiler query engine is unavailable',
    ),
  ).toContain('out of date');
  expect(parseServerWarning(NOT_INSTALLED)).toBeUndefined();
});

test('the status shows the compiler that a pinned project really runs', () => {
  expect(describeState('0.0.19', { _tag: 'Starting' }).text).toBe(
    'Blood 0.0.19',
  );
  expect(
    describeState('0.0.19', { _tag: 'Running', version: '0.0.18' }).text,
  ).toBe('Blood 0.0.18');
});

test("blood's own folder is not project source", () => {
  expect(isProjectSource('/work/app/.blood')).toBe(false);
  expect(isProjectSource('/work/app/.blood/pkgs/http/client.blood')).toBe(
    false,
  );
  expect(isProjectSource('/work/app/main.blood')).toBe(true);
  expect(isProjectSource('/work/my.blood/main.blood')).toBe(true);
});

test('finds the document of a message and passes everything else', () => {
  const uri = 'file:///work/app/main.blood';
  expect(messageDocument({ textDocument: { uri }, position: {} })).toBe(uri);
  expect(messageDocument({ query: 'main' })).toBeUndefined();
  expect(messageDocument(undefined)).toBeUndefined();
});

test('only folders that can hold sources make a server read again', () => {
  for (const path of ['lib', 'app/lib', 'targets']) {
    expect(isSourceFolder(path)).toBe(true);
  }
  for (const path of [
    'notes.txt',
    'app/main.blood',
    '.blood/store',
    'app/.b2-link-1',
    'target/debug',
    'node_modules',
  ]) {
    expect(isSourceFolder(path)).toBe(false);
  }
});

test('nested roots and other commands do not share a database folder', () => {
  const outer = databaseFolder('/storage', '/work/app', 'lsp');
  expect(outer).not.toBe(databaseFolder('/storage', '/work/app/tools', 'lsp'));
  expect(outer).not.toBe(databaseFolder('/storage', '/work/app', 'lint'));
  expect(outer).toBe(databaseFolder('/storage', '/work/app', 'lsp'));
  expect(outer).toStartWith('/storage/');
});
