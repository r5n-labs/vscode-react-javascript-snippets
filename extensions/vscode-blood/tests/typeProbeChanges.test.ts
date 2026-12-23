import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { TextDocument } from 'vscode';

import type { BloodSession } from '../src/session';

/**
 * What happens when files change or the extension stops while blood runs. Only
 * the few parts of the editor that the probe uses are here.
 */
type Listener = (event: unknown) => void;

const createEvent = (): {
  readonly on: (listener: Listener) => { dispose: () => void };
  readonly fire: Listener;
} => {
  const listeners = new Set<Listener>();
  return {
    on: (listener) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    fire: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
};

const edited = createEvent();
const saved = createEvent();
const onDisk = createEvent();
const documents: unknown[] = [];
type Provider = {
  readonly onDidChangeInlayHints: (listener: () => void) => unknown;
  readonly provideInlayHints: (
    document: unknown,
    range: unknown,
  ) => { readonly label: string }[];
};
let provider: Provider | undefined;

const nothing = { dispose: (): void => undefined };
const createEmitter = (): object => {
  const { on, fire } = createEvent();
  return { event: on, fire, dispose: nothing.dispose };
};
mock.module('vscode', () => ({
  Disposable: {
    from: (...all: { dispose: () => void }[]) => ({
      dispose: () => {
        for (const one of all) one.dispose();
      },
    }),
  },
  EventEmitter: mock(createEmitter),
  InlayHint: mock((_position: unknown, label: string) => ({ label })),
  InlayHintKind: { Type: 1 },
  LanguageStatusSeverity: {},
  languages: {
    registerInlayHintsProvider: (_selector: unknown, added: Provider) => {
      provider = added;
      return nothing;
    },
  },
  workspace: {
    textDocuments: documents,
    onDidChangeTextDocument: edited.on,
    onDidSaveTextDocument: saved.on,
    onDidCloseTextDocument: () => nothing,
    createFileSystemWatcher: () => ({
      ...nothing,
      onDidChange: onDisk.on,
      onDidCreate: () => nothing,
      onDidDelete: () => nothing,
    }),
  },
}));
const { createTypeProbe } = await import('../src/typeProbe');
const { registerLocalTypes } = await import('../src/localTypes');

/** An open document. It has changes when its text comes from `edit`. */
type FakeDocument = ReturnType<typeof open>;
const open = (path: string, text: string) => {
  const document = {
    uri: { scheme: 'file', fsPath: path, toString: () => path },
    languageId: 'blood',
    version: 1,
    isDirty: false,
    text,
    getText: () => document.text,
    offsetAt: (offset: number) => offset,
    positionAt: (offset: number) => offset,
    edit: (changed: string) => {
      document.text = changed;
      document.version += 1;
      document.isDirty = true;
      edited.fire({ document });
    },
  };
  documents.push(document);
  return document;
};

const A = `namespace demo.a

fn good() -> u64 {
    let v = demo.b.make()
    1
}
`;
const bWith = (type: string): string =>
  `namespace demo.b\n\npub fn make() -> ${type} { 1 }\n`;

let folder = '';
let root = '';
/** Called while blood runs, after it has read the files. */
let duringRun: () => void | Promise<void> = nothing.dispose;

/** Answers each hole with what the copy says about `make`. */
const run: BloodSession['run'] = async (copy) => {
  const files = await readdir(join(copy, 'src'));
  const texts = await Promise.all(
    files.map((file) => readFile(join(copy, 'src', file), 'utf8')),
  );
  const types = texts.flatMap((text) =>
    Array.from(text.matchAll(/fn make\(\) -> (\w+)/g), ([, type]) => type),
  );
  const holes = texts.flatMap((text) =>
    Array.from(
      text.matchAll(/\$(blood_tools_(?!rest)\w+)/g),
      ([, hole]) => hole,
    ),
  );
  const action = duringRun;
  duringRun = nothing.dispose;
  await action();
  const report =
    types.length === 0
      ? {
          stage: 'load',
          diagnostics: [
            '[load] rejected unbound_name: demo.b.make (src/a.blood) at src/a.blood:4:13',
          ],
        }
      : {
          stage: 'check',
          diagnostics: holes.map(
            (hole) =>
              `[check] rejected typed_hole: $${hole} : ?0\n  move v : ${types.join(' and ')}`,
          ),
        };
  return {
    _tag: 'Exited',
    code: 1,
    stdout: JSON.stringify(report),
    stderr: '',
  } as unknown as Awaited<ReturnType<BloodSession['run']>>;
};

const start = () => {
  const session = {
    output: { warn: (text: string) => console.warn(text) },
    rootFor: async () => root,
    run,
  } as unknown as BloodSession;
  const storage = { fsPath: join(folder, 'storage') };
  const probe = createTypeProbe(
    session,
    storage as unknown as Parameters<typeof createTypeProbe>[1],
  );
  return { session, probe };
};
type Probe = ReturnType<typeof start>['probe'];

const token = {
  isCancellationRequested: false,
  onCancellationRequested: () => nothing,
};
const typeOfV = async (
  probe: Probe,
  document: FakeDocument,
): Promise<string | undefined> => {
  const offset = document.text.indexOf('v =');
  const local = await probe.localNamed(
    document as unknown as TextDocument,
    offset,
    'v',
    token,
  );
  return local?.type;
};

const writeSource = (name: string, text: string): Promise<void> =>
  writeFile(join(root, 'src', name), text);

beforeEach(async () => {
  documents.length = 0;
  duringRun = nothing.dispose;
  folder = await mkdtemp(join(tmpdir(), 'blood-probe-'));
  root = join(folder, 'project');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.blood'), 'Package { name: "demo" }\n');
  await writeSource('a.blood', A);
  await writeSource('b.blood', bWith('u64'));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

describe('an answer', () => {
  test('does not come from an open file that is gone from the disk', async () => {
    const { probe } = start();
    const a = open(join(root, 'src/a.blood'), A);
    open(join(root, 'src/b.blood'), bWith('u64'));
    expect(await typeOfV(probe, a)).toBe('u64');
    await rm(join(root, 'src/b.blood'));
    await writeSource('c.blood', bWith('str'));
    onDisk.fire({ fsPath: join(root, 'src/b.blood') });
    expect(await typeOfV(probe, a)).toBe('str');
    await probe.dispose();
  });

  test('uses text that is not saved', async () => {
    const { probe } = start();
    const a = open(join(root, 'src/a.blood'), A);
    open(join(root, 'src/b.blood'), bWith('u64')).edit(bWith('bool'));
    expect(await typeOfV(probe, a)).toBe('bool');
    await probe.dispose();
  });

  test.each(['edit', 'disk'])(
    'is not kept after a change of another file during the run: %s',
    async (how) => {
      const { probe } = start();
      const a = open(join(root, 'src/a.blood'), A);
      const path = join(root, 'src/b.blood');
      duringRun = async () => {
        if (how === 'edit') {
          open(path, bWith('u64')).edit(bWith('str'));
          return;
        }
        await writeSource('b.blood', bWith('str'));
        onDisk.fire({ fsPath: path });
      };
      await typeOfV(probe, a);
      expect(await typeOfV(probe, a)).toBe('str');
      await probe.dispose();
    },
  );
});

/** Shows the hints as an editor does, until they are the wanted ones. */
const waitForHint = async (wanted: string): Promise<string | undefined> => {
  const { session, probe } = start();
  const local = registerLocalTypes(session, probe, () => false, {
    inlayHints: true,
  });
  const a = open(join(root, 'src/a.blood'), A);
  const ask = (): string | undefined =>
    provider?.provideInlayHints(a, { start: 0, end: A.length })[0]?.label;
  const shown = [ask()];
  provider?.onDidChangeInlayHints(() => {
    shown.push(ask());
  });
  for (let wait = 0; shown.at(-1) !== wanted && wait < 80; wait += 1) {
    await Bun.sleep(50);
  }
  local.dispose();
  await probe.dispose();
  return shown.at(-1);
};

describe('hints', () => {
  test.each(['save', 'disk'])(
    'follow a change during the run: %s',
    async (how) => {
      duringRun = async () => {
        await writeSource('b.blood', bWith('str'));
        if (how === 'save') saved.fire({ languageId: 'blood' });
        else onDisk.fire({ fsPath: join(root, 'src/b.blood') });
        // The probe tells the hints only after a pause.
        await Bun.sleep(400);
      };
      expect(await waitForHint(': str')).toBe(': str');
    },
  );

  test('come back when code is repaired during the run', async () => {
    await writeSource('b.blood', 'namespace demo.b\n');
    duringRun = () =>
      open(join(root, 'src/b.blood'), 'namespace demo.b\n').edit(bWith('str'));
    expect(await waitForHint(': str')).toBe(': str');
  });
});

test('no copy stays when the probe stops before a run starts', async () => {
  const { probe } = start();
  const a = open(join(root, 'src/a.blood'), A) as unknown as TextDocument;
  const units = probe.sourceOf(a).units;
  const answer = probe.binderTypes(a, units, new AbortController().signal);
  await probe.dispose();
  expect(await answer).toBeUndefined();
  await Bun.sleep(20);
  expect(existsSync(join(folder, 'storage'))).toBe(false);
});
