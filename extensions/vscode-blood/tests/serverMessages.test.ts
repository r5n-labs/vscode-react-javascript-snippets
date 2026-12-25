import { expect, test } from 'bun:test';
import { dirname, join } from 'node:path';

import { MINIMUM_VERSION } from '../src/binary';
import {
  createRestartBudget,
  databaseFolder,
  describeRejected,
  describeState,
  explainExit,
  isProjectSource,
  isSourceFolder,
  messageDocument,
  parsePinNotice,
  parseServerWarning,
} from '../src/serverMessages';

// The stderr lines below were printed by blood 0.0.20.
const NOT_INSTALLED =
  'blood: toolchain 0.0.21 is not installed; run `blood toolchain install 0.0.21` (or set BLOOD_TOOLCHAIN=local)';
const TOO_OLD =
  'blood: ./package.blood pins Blood 0.0.19, which is older than the minimum allowed checkout pin 0.0.20; raise the pin, or set BLOOD_TOOLCHAIN=0.0.19 (or BLOOD_TOOLCHAIN=local) if you trust this checkout';
const NO_VERSION =
  "blood: ./package.blood: 'toolchain' wants a version pin like \"0.0.16\" (X.Y.Z, no leading 'v')";
const BROKEN_MANIFEST =
  'blood lsp: discover failed: /work/my app/package.blood: 1:17: expected an unescaped identifier (1 to 128 bytes)';

// Since 0.0.23 the server starts in its own version instead.
const RUNS_WITHOUT =
  'blood: toolchain 0.0.24 is not installed; running 0.0.23 instead (run `blood toolchain install 0.0.24` to install it)';
const RUNS_NEWER =
  'blood: ./package.blood pins Blood 0.0.21, which is older than the minimum allowed checkout pin 0.0.23; running 0.0.23 instead';

const refused = (stderr: string) =>
  explainExit({ code: 2, signal: null, stderr: [stderr] }, false);

test('only a missing compiler leads to an offer to install it', () => {
  expect(refused(NOT_INSTALLED)).toEqual({
    _tag: 'ToolchainMissing',
    version: '0.0.21',
  });
  expect(refused('blood: no workspace here')._tag).toBe('Refused');
});

test('only a pin that is too old can be changed for the user', () => {
  const tooOld = refused(TOO_OLD);
  expect(tooOld).toEqual({
    _tag: 'PinTooOld',
    message:
      'package.blood pins Blood 0.0.19, which is older than the minimum allowed checkout pin 0.0.20',
  });
  expect(refused(NO_VERSION)._tag).toBe('PinInvalid');
  expect(
    [tooOld, refused(NO_VERSION)].map(
      (failure) => describeState('0.0.20', { _tag: 'Failed', failure }).action,
    ),
  ).toEqual(['changePin', 'restart']);
});

test('a version that is not plain X.Y.Z never reaches the install command', () => {
  expect(
    refused('blood: toolchain 0.0.21;curl is not installed; run it')._tag,
  ).toBe('Refused');
});

test('a server in another version than the pinned one says why', () => {
  const missing = parsePinNotice(RUNS_WITHOUT);
  const tooOld = parsePinNotice(RUNS_NEWER);
  expect(missing).toEqual({ _tag: 'ToolchainMissing', version: '0.0.24' });
  expect(tooOld).toEqual({
    _tag: 'PinTooOld',
    message:
      'package.blood pins Blood 0.0.21, which is older than the minimum allowed checkout pin 0.0.23',
  });
  // These end the server, and then its exit explains them.
  for (const line of [NOT_INSTALLED, TOO_OLD, NO_VERSION, BROKEN_MANIFEST]) {
    expect(parsePinNotice(line)).toBeUndefined();
  }

  const shown = [missing, tooOld].map((mismatch) =>
    describeState('0.0.23', { _tag: 'Running', version: '0.0.23', mismatch }),
  );
  expect(shown.map(({ severity, action }) => [severity, action])).toEqual([
    ['warning', 'restart'],
    ['warning', 'changePin'],
  ]);
  expect(shown[0]?.detail).toContain('0.0.24');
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
  expect(describeState('0.0.20', { _tag: 'Starting' }).text).toBe(
    'Blood 0.0.20',
  );
  expect(
    describeState('0.0.20', { _tag: 'Running', version: '0.0.21' }).text,
  ).toBe('Blood 0.0.21');
});

test('the status of an old compiler says what is there and what is needed', () => {
  const { text, detail } = describeRejected({
    _tag: 'Outdated',
    path: '/opt/blood',
    version: '0.0.19',
  });
  expect(text).toBe('Blood 0.0.19');
  expect(detail).toContain(MINIMUM_VERSION);
});

test("blood's own folder is not project source", () => {
  expect(isProjectSource('/work/app/.blood')).toBe(false);
  expect(isProjectSource('/work/app/.blood/pkgs/http/client.blood')).toBe(
    false,
  );
  // Blood 0.0.23 keeps the packages of all projects here.
  expect(
    isProjectSource(
      `/home/me/.cache/blood/v1/pkgs/${'0a'.repeat(32)}/client.blood`,
    ),
  ).toBe(false);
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
  for (const path of ['lib', 'app/lib', 'targets', 'geo.v2', 'app/v1.0']) {
    expect(isSourceFolder(path)).toBe(true);
  }
  for (const path of [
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
  expect(dirname(dirname(outer))).toBe(join('/storage'));
});
