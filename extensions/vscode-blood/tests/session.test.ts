import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LogOutputChannel } from 'vscode';

import { createSession, type BloodSession } from '../src/session';

let root = '';
let session: BloodSession;

/** Stands for blood: `<name> [--db DIR]` runs until the file `<name>` exists. */
const PROGRAM = `#!/bin/sh
echo "start $1" >> log
while [ ! -e "$1" ]; do sleep 0.02; done
echo "end $1" >> log
`;

const finish = (name: string): Promise<void> => writeFile(join(root, name), '');
const readLog = async (): Promise<string[]> =>
  (await readFile(join(root, 'log'), 'utf8')).split('\n').filter(Boolean);
const untilLogged = async (line: string): Promise<void> => {
  while (!(await readLog()).includes(line)) await Bun.sleep(10);
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'blood-session-'));
  const path = join(root, 'blood');
  await writeFile(path, PROGRAM, { mode: 0o755 });
  await appendFile(join(root, 'log'), '');
  const output = { debug: () => undefined } as unknown as LogOutputChannel;
  session = createSession({ path, version: '0.0.20' }, output);
});

afterAll(() => rm(root, { force: true, recursive: true }));

test.skipIf(process.platform === 'win32')(
  'commands wait for others of the same store only, and not once cancelled',
  async () => {
    const abort = new AbortController();
    const running = session.run(root, ['test']);
    const cancelled = session.run(root, ['replay'], { signal: abort.signal });
    const waiting = session.run(root, ['check']);
    await untilLogged('start test');

    // Lint has a store of its own, so a long test run does not hold it up.
    await finish('lint');
    const lint = await session.run(root, ['lint', '--db', join(root, 'own')]);
    expect(lint._tag).toBe('Exited');

    abort.abort();
    expect((await cancelled)._tag).toBe('Cancelled');
    expect(await readLog()).toEqual(['start test', 'start lint', 'end lint']);

    await finish('test');
    await finish('check');
    await Promise.all([running, waiting]);
    expect((await readLog()).slice(3)).toEqual([
      'end test',
      'start check',
      'end check',
    ]);
  },
);
