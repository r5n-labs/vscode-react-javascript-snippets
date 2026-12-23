import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { runProcess } from '../src/process';

const node = process.execPath;
const cwd = tmpdir();

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('returns output and the exit status', async () => {
  expect(
    await runProcess(
      node,
      ['-e', 'console.log("out"); console.error("err"); process.exit(3)'],
      { cwd },
    ),
  ).toEqual({ _tag: 'Exited', code: 3, stdout: 'out\n', stderr: 'err\n' });
});

test('a program that cannot start is a value, not a rejection', async () => {
  const missing = await runProcess('/no/such/program', [], { cwd });
  const invalid = await runProcess(node, ['\0'], { cwd });

  expect([missing._tag, invalid._tag]).toEqual(['SpawnFailed', 'SpawnFailed']);
});

test.skipIf(process.platform === 'win32')(
  'cancelling also stops the processes that the program started',
  async () => {
    const abort = new AbortController();
    const script = `
      const child = require('node:child_process').spawn('sleep', ['30']);
      require('node:fs').writeFileSync(process.argv[1], String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const pidFile = `${cwd}/blood-tools-${process.pid}-${Date.now()}.pid`;
    const running = runProcess(node, ['-e', script, pidFile], {
      cwd,
      signal: abort.signal,
    });
    while (!(await Bun.file(pidFile).exists())) await Bun.sleep(20);
    await Bun.sleep(50);
    const childPid = Number(await Bun.file(pidFile).text());
    abort.abort();

    expect((await running)._tag).toBe('Cancelled');
    await Bun.sleep(100);
    expect(isAlive(childPid)).toBe(false);
    await Bun.file(pidFile).delete();
  },
);

test('a program that runs too long is stopped', async () => {
  const result = await runProcess('sleep', ['30'], { cwd, timeoutMs: 100 });

  expect(result).toEqual({ _tag: 'TimedOut', timeoutMs: 100 });
});
