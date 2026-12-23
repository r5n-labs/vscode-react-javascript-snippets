import { afterEach, describe, expect, mock, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Uri, WorkspaceEdit } from 'vscode';

import type { ProcessResult } from '../src/process';
import type { BloodSession } from '../src/session';

/** `at` is the zero-based line and character. */
type Edit = {
  file: string;
  at: readonly [number, number];
  text: string;
  confirm: boolean;
};
type At = { line: number; character: number };
type Offer = { title: string; names: string[] };

const applied: Edit[][] = [];
const messages: string[] = [];
/** What VS Code answers to an edit, which can be a review that stays open. */
const review: { answer: Promise<boolean> } = { answer: Promise.resolve(true) };
const registered: {
  passOn?: (uri: Uri, offer: Offer) => Promise<void>;
} = {};

const say = (message: string): Promise<undefined> => {
  messages.push(message);
  return Promise.resolve(undefined);
};

/** VS Code gives all lines of a document the same end. */
const openDocument = (uri: { fsPath: string }) => ({
  uri,
  getText: () => readFileSync(uri.fsPath, 'utf8').replaceAll('\r\n', '\n'),
});

mock.module('vscode', () => {
  class FakeEdit {
    readonly edits: Edit[] = [];
    get size(): number {
      return new Set(this.edits.map(({ file }) => file)).size;
    }
    insert(
      uri: { fsPath: string },
      { line, character }: At,
      text: string,
      { needsConfirmation: confirm }: { needsConfirmation: boolean },
    ): void {
      this.edits.push({
        file: uri.fsPath,
        at: [line, character],
        text,
        confirm,
      });
    }
    replace(
      uri: { fsPath: string },
      range: { start: At },
      text: string,
      metadata: { needsConfirmation: boolean },
    ): void {
      this.insert(uri, range.start, text, metadata);
    }
  }
  class Range {
    constructor(readonly start: At) {}
  }
  class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  }
  class Disposable {
    static readonly from = (): Disposable => new Disposable();
    dispose(): void {}
  }
  const Unused = Disposable;
  return {
    CodeAction: Unused,
    CodeActionKind: {},
    Diagnostic: Unused,
    DiagnosticRelatedInformation: Unused,
    DiagnosticTag: {},
    Disposable,
    Location: Unused,
    Position,
    ProgressLocation: {},
    Range,
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    WorkspaceEdit: FakeEdit,
    commands: {
      registerCommand: (_id: string, run: typeof registered.passOn & {}) => {
        registered.passOn = run;
        return new Disposable();
      },
    },
    languages: { registerCodeActionsProvider: () => new Disposable() },
    window: {
      showErrorMessage: say,
      showInformationMessage: say,
      showWarningMessage: say,
      withProgress: (
        _options: unknown,
        task: (progress: unknown, token: unknown) => Promise<unknown>,
      ) =>
        task(
          { report: () => {} },
          { onCancellationRequested: () => undefined },
        ),
    },
    workspace: {
      textDocuments: [],
      openTextDocument: (uri: { fsPath: string }) =>
        Promise.resolve(openDocument(uri)),
      applyEdit: (edit: WorkspaceEdit) => {
        applied.push((edit as unknown as FakeEdit).edits);
        return review.answer;
      },
    },
  };
});

const {
  addInsert,
  callEnd,
  clauseNamesAt,
  parseReport,
  passOn,
  readMissing,
  registerPropagation,
  summarise,
} = await import('../src/propagate');
const { readSource } = await import('../src/typedHoles');
type Report = NonNullable<ReturnType<typeof parseReport>>;
type Fault = Extract<Report, { _tag: 'Checked' }>['faults'][number];

type Files = Readonly<Record<string, string>>;

const lacksService = (service: string): string =>
  `rejected service_wiring: this call needs \`${service}\`, which the enclosing definition does not hold — write \`needs { ${service} }\` on it, or provide it at the root`;
const raises = (callee: string, error: string): string =>
  `rejected unhandled_failure: \`${callee}\` raises \`${error}\`, which is not handled here — write \`try ...\`, or handle them with \`catch\``;

/**
 * Stands in for the compiler: each line of a file is one definition, and it
 * must have the clauses of what it calls. Reports one error per definition.
 */
const fakeCheck = (
  files: Files,
  extra: (line: string) => string | undefined = () => undefined,
): string => {
  const lines = Object.entries(files).flatMap(([file, text]) =>
    text.split('\n').map((line, index) => ({ file, line, number: index + 1 })),
  );
  const services = new Set<string>();
  const errors = new Set<string>();
  for (const { line } of lines) {
    const name = /\bfn (\w+)/.exec(line)?.[1] ?? '';
    if (/needs \{[^}]*std\.sys\.Clock/.test(line)) services.add(name);
    if (/fails \{[^}]*Oops/.test(line)) errors.add(name);
  }
  const diagnostics = lines.flatMap(({ file, line, number }) => {
    const name = /\b(?:fn|test) "?(\w+)/.exec(line)?.[1] ?? '';
    const at = (column: number, message: string): string =>
      `[check] ${message} (app.${name}) at ${file}:${number}:${column + 1} (expr 1)\n more`;
    const other = extra(line);
    if (other !== undefined) return [at(0, other)];
    const start = line.indexOf('{ ', line.lastIndexOf(') ->')) + 1;
    for (const call of line.matchAll(/(\w+)\(\d*\)(\??)/g)) {
      const [, callee = '', mark] = call;
      if (call.index < start || callee === name) continue;
      if (services.has(callee) && !services.has(name)) {
        return [at(call.index, lacksService('std.sys.Clock'))];
      }
      if (errors.has(callee) && (mark === '' || !errors.has(name))) {
        return [at(call.index, raises(`app.${callee}`, 'app.Oops'))];
      }
    }
    return [];
  });
  return JSON.stringify(
    diagnostics.length === 0
      ? { ok: true }
      : { ok: false, stage: 'check', diagnostics },
  );
};

const apply = (
  text: string,
  inserts: readonly { offset: number; text: string }[],
): string =>
  inserts
    .toReversed()
    .reduce(
      (result, { offset, text: added }) =>
        result.slice(0, offset) + added + result.slice(offset),
      text,
    );

/** Passes names on in files that exist only here. */
const passOnIn = async (
  files: Files,
  names: readonly string[],
  extra?: (line: string) => string | undefined,
) => {
  const result = await passOn(names, {
    read: (file) => Promise.resolve(files[file]),
    check: (texts) =>
      Promise.resolve(
        parseReport(
          fakeCheck({ ...files, ...Object.fromEntries(texts) }, extra),
        ) as Report,
      ),
  });
  if (result._tag !== 'PassedOn') throw new Error(result._tag);
  const changed = Object.fromEntries(
    [...result.inserts].map(([file, inserts]) => [
      file,
      apply(files[file] ?? '', inserts),
    ]),
  );
  return { ...result, changed };
};

/** The signature of a caller after `std.sys.Clock` was passed on to it. */
const signatureAfter = async (
  signature: string,
): Promise<string | undefined> => {
  const text = `namespace app\nfn leaf() -> u64 needs { std.sys.Clock } { 1 }\nfn a${signature} { leaf() }`;
  const { changed } = await passOnIn(
    { 'a.blood': text },
    ['std.sys.Clock'],
    (line) =>
      line.includes('leaf() }') && !line.includes('std.sys.Clock')
        ? lacksService('std.sys.Clock')
        : undefined,
  );
  return changed['a.blood']?.split('\nfn a')[1]?.replace(' { leaf() }', '');
};

/** The code after the first call that needs a `?`. */
const afterCall = (code: string, callee: string): string | undefined => {
  const end = callEnd(code, 0, callee);
  return end === undefined ? undefined : code.slice(end);
};

describe('passOn', () => {
  test('passes a service on through several levels and files', async () => {
    const { changed, functions, stops, hasOtherErrors } = await passOnIn(
      {
        'leaf.blood':
          'namespace app\nfn leaf() -> u64 needs { std.sys.Clock } { 1 }',
        'mid.blood':
          'namespace app\nfn b() -> u64 { a() }\nfn a() -> u64 { leaf() }',
        'top.blood': 'namespace app\nfn c() -> u64 { b() + a() }',
      },
      ['std.sys.Clock'],
    );
    expect(changed).toEqual({
      'mid.blood':
        'namespace app\nfn b() -> u64 needs { std.sys.Clock } { a() }\nfn a() -> u64 needs { std.sys.Clock } { leaf() }',
      'top.blood':
        'namespace app\nfn c() -> u64 needs { std.sys.Clock } { b() + a() }',
    });
    expect(functions.toSorted()).toEqual(['app.a', 'app.b', 'app.c']);
    expect(stops).toEqual([]);
    expect(hasOtherErrors).toBe(false);
  });

  test('marks every call that can fail now', async () => {
    const { changed } = await passOnIn(
      {
        'a.blood':
          'namespace app\nfn leaf() -> u64 fails { Oops } { 1 }\nfn a() -> u64 { leaf() + leaf() }',
      },
      ['app.Oops'],
    );
    expect(changed['a.blood']).toEndWith(
      'fn a() -> u64 fails { Oops } { leaf()? + leaf()? }',
    );
  });

  test('stops where the user has to decide', async () => {
    const files = {
      'a.blood': [
        'namespace app',
        'fn leaf() -> u64 needs { std.sys.Clock } { 1 }',
        'fn main() -> u8 { leaf() }',
        'test "one" { leaf() }',
        'impl Size for Row {',
        '    fn size() -> u64 { leaf() }',
        '}',
        'layer Count.Plain: Count {',
        '    fn count() -> u64 { leaf() }',
        '}',
      ].join('\n'),
    };
    const { changed, stops } = await passOnIn(files, ['std.sys.Clock']);
    expect(changed).toEqual({});
    expect(stops.map(({ line, reason }) => [line + 1, reason])).toEqual([
      [3, expect.stringContaining('the program starts here')],
      [4, expect.stringContaining('a test')],
      [6, expect.stringContaining('an `impl`')],
      [9, expect.stringContaining('a layer')],
    ]);
  });

  test('undoes a change that gives another error, and its callers', async () => {
    const { changed, stops } = await passOnIn(
      {
        'a.blood':
          'namespace app\nfn leaf() -> u64 fails { Oops } { 1 }\nfn bad() -> u64 { leaf() }\nfn top() -> u64 { bad() }\nfn good() -> u64 { leaf() }',
      },
      ['app.Oops'],
      (line) =>
        line.startsWith('fn bad') && line.includes('leaf()?')
          ? 'rejected linear_not_consumed: linear value `h` must be consumed'
          : undefined,
    );
    expect(changed['a.blood']).toEndWith(
      'fn bad() -> u64 { leaf() }\nfn top() -> u64 { bad() }\nfn good() -> u64 fails { Oops } { leaf()? }',
    );
    expect(stops).toEqual([
      {
        file: 'a.blood',
        line: 2,
        name: 'app.bad',
        reason:
          'after the change Blood reports here: linear value `h` must be consumed',
      },
    ]);
  });

  test('leaves errors about other names alone', async () => {
    const { changed, stops, hasOtherErrors } = await passOnIn(
      {
        'a.blood':
          'namespace app\nfn leaf() -> u64 fails { Oops } { 1 }\nfn a() -> u64 { leaf() }',
      },
      ['std.sys.Clock'],
    );
    expect(changed).toEqual({});
    expect(stops).toEqual([]);
    expect(hasOtherErrors).toBe(true);
  });

  test('undoes a clause in which the name means something else', async () => {
    const { changed, stops } = await passOnIn(
      {
        'a.blood':
          'namespace app\nfn leaf() -> u64 fails { Oops } { 1 }\nfn bad() -> u64 { leaf() }\nfn top() -> u64 { bad() }',
      },
      ['app.Oops'],
      (line) =>
        line.startsWith('fn bad') && line.includes('leaf()?')
          ? 'rejected unhandled_failure: `app.Oops` is not handled here — add `app.Oops` to this function'
          : undefined,
    );
    expect(changed).toEqual({});
    expect(stops).toMatchObject([
      { name: 'app.bad', reason: expect.stringContaining('something else') },
    ]);
  });

  test('finds the call that fails among methods of the same name', async () => {
    const line = 'fn a(w: W) -> u64 { w.get().get().get() }';
    const text = `namespace app\n${line}`;
    const right = 'fn a(w: W) -> u64 fails { Oops } { w.get().get().get()? }';
    const result = await passOn(['app.Oops'], {
      read: () => Promise.resolve(text),
      check: (texts) => {
        const now = (texts.get('a.blood') ?? text).split('\n')[1] ?? '';
        const [code, message] = now.includes('?')
          ? ['type_mismatch', 'the operand of `?` is a call that can fail']
          : [
              'unhandled_failure',
              '`app.B.get` raises `app.Oops`, which is not handled here',
            ];
        const column = now.indexOf('w.get');
        const fault = { code, message, file: 'a.blood', line: 1, column };
        return Promise.resolve({
          _tag: 'Checked',
          isLoaded: true,
          faults: now === right ? [] : [fault],
        });
      },
    });
    if (result._tag !== 'PassedOn') throw new Error(result._tag);
    expect(apply(text, result.inserts.get('a.blood') ?? [])).toEndWith(right);
    expect(result.stops).toEqual([]);
  });

  /** Passes a name on in one function, whose error depends on its text. */
  const passOnInLine = async (
    line: string,
    name: string,
    faultIn: (now: string) => Pick<Fault, 'code' | 'message'> | undefined,
  ) => {
    const text = `namespace app\n${line}`;
    const result = await passOn([name], {
      read: () => Promise.resolve(text),
      check: (texts) => {
        const now = (texts.get('a.blood') ?? text).split('\n')[1] ?? '';
        const fault = faultIn(now);
        const place = { file: 'a.blood', line: 1, column: now.indexOf('leaf') };
        return Promise.resolve({
          _tag: 'Checked',
          isLoaded: true,
          faults: fault ? [{ ...place, ...fault }] : [],
        });
      },
    });
    if (result._tag !== 'PassedOn') throw new Error(result._tag);
    const { stops } = result;
    const inserts = result.inserts.get('a.blood') ?? [];
    return { stops, line: apply(text, inserts).split('\n')[1] };
  };
  const lacksMark = {
    code: 'unhandled_failure',
    message: '`app.leaf` raises `std.NotFound`, which is not handled here',
  };

  test('does not repeat a name that the clause has in short', async () => {
    const { line } = await passOnInLine(
      'fn a() -> u64 fails { NotFound } { leaf() }',
      'std.NotFound',
      (now) => (now.includes('leaf()?') ? undefined : lacksMark),
    );
    expect(line).toBe('fn a() -> u64 fails { NotFound } { leaf()? }');
  });

  test('adds the full name when the short one means another type', async () => {
    const { line } = await passOnInLine(
      'fn a() -> u64 fails { NotFound } { leaf() }',
      'std.NotFound',
      (now) => {
        if (!now.includes('leaf()?')) return lacksMark;
        const message = '`std.NotFound` is not handled here — add it';
        return now.includes('std.NotFound')
          ? undefined
          : { code: 'unhandled_failure', message };
      },
    );
    expect(line).toBe(
      'fn a() -> u64 fails { NotFound, std.NotFound } { leaf()? }',
    );
  });

  test('takes back a `?` that did not mark the call', async () => {
    const before = 'fn a() -> u64 { leaf() }';
    const { line, stops } = await passOnInLine(
      before,
      'std.NotFound',
      () => lacksMark,
    );
    expect(line).toBe(before);
    expect(stops[0]?.reason).toContain('not clear which call');
  });

  test('says so when an error has an unknown form', async () => {
    const { stops } = await passOnIn(
      { 'a.blood': 'namespace app\nfn a() -> u64 { 1 }' },
      ['app.Oops'],
      () => 'something new',
    );
    expect(stops[0]?.reason).toContain('unknown form');
  });

  test('does nothing while a file cannot be read', async () => {
    const result = await passOn(['app.Oops'], {
      read: () => Promise.resolve('fn ('),
      check: () =>
        Promise.resolve(
          parseReport(
            '{"ok":false,"stage":"load","diagnostics":["[load] rejected syntax_error: expected a name (a.blood) at a.blood:1:4"]}',
          ) as Report,
        ),
    });
    expect(result).toEqual({
      _tag: 'Failed',
      reason: 'expected a name (a.blood:1)',
    });
  });

  test('changes the clauses that a signature has already', async () => {
    expect(await signatureAfter('()')).toBe('() needs { std.sys.Clock }');
    expect(await signatureAfter('() -> u64 needs { std.sys.Fs }')).toBe(
      '() -> u64 needs { std.sys.Fs, std.sys.Clock }',
    );
    expect(await signatureAfter('() -> u64 needs { std.sys.Fs, }')).toBe(
      '() -> u64 needs { std.sys.Fs, std.sys.Clock }',
    );
    expect(
      await signatureAfter('() -> u64 fails { Oops } ensures { r => r > 0 }'),
    ).toBe(
      '() -> u64 needs { std.sys.Clock } fails { Oops } ensures { r => r > 0 }',
    );
    expect(
      await signatureAfter('<T>(f: (T) -> u64 fails E) -> u64 fails E'),
    ).toBe('<T>(f: (T) -> u64 fails E) -> u64 needs { std.sys.Clock } fails E');
  });
});

/** The one error of an answer. */
const readHeadline = (headline: string): unknown => {
  const report = parseReport(
    JSON.stringify({ ok: false, stage: 'check', diagnostics: [headline] }),
  );
  return report?._tag === 'Checked' ? report.faults[0] : report;
};

test('reads places in folders with parentheses', () => {
  const place = { file: 'old (copy)/b.blood', line: 3, column: 0 };
  expect(
    readHeadline(
      '[check] rejected invalid_call: no (such) call (app.up) at old (copy)/b.blood:4:1 (expr 0)',
    ),
  ).toEqual({ ...place, code: 'invalid_call', message: 'no (such) call' });
  expect(
    readHeadline(
      '[load] rejected duplicate_definition: app.up (first declared at old (copy)/b.blood:3:1, duplicate at old (copy)/b.blood:4:1) (old (copy)/b.blood) at old (copy)/b.blood:4:1',
    ),
  ).toMatchObject({ ...place, message: expect.stringMatching(/4:1\)$/) });
  expect(
    readHeadline(
      '[contract] rejected invalid_copy: field `x` holds text (P) (in old (copy)/b.blood:4:1)',
    ),
  ).toEqual({
    ...place,
    code: 'invalid_copy',
    message: 'field `x` holds text',
  });
});

test('does not call the work done while other errors can hide a caller', () => {
  const nothing = { functions: [], stops: [] };
  expect(summarise({ ...nothing, hasOtherErrors: false })).toContain(
    'every caller has these names already',
  );
  expect(summarise({ ...nothing, hasOtherErrors: true })).toContain(
    'other errors that can hide some',
  );
  expect(
    summarise({ functions: ['app.a'], stops: [], hasOtherErrors: true }),
  ).toBe(
    'This changes 1 function. The project has other errors, which can hide more callers.',
  );
});

test('reads what a function lacks', () => {
  expect(
    readMissing(
      'unhandled_failure',
      '`lib.load` raises `std.sys.IoError`, `std.Malformed`, which are not handled here — write `try ...`',
    ),
  ).toMatchObject({
    names: ['std.sys.IoError', 'std.Malformed'],
    callee: 'lib.load',
    isInTry: false,
  });
  expect(
    readMissing(
      'unhandled_failure',
      '`app.Oops` is not handled here — add `app.Oops` to this function’s `fails { ... }` clause',
    ),
  ).toMatchObject({ names: ['app.Oops'], callee: undefined });
  // A longer signature does not help against these.
  expect(
    readMissing(
      'service_wiring',
      'cannot provide `std.sys.Fs` inside a closure: host capabilities cannot be wired',
    ),
  ).toBeUndefined();
  expect(
    readMissing(
      'unhandled_failure',
      "the callee forwards its caller's failures, so `?` lets them escape",
    ),
  ).toBeUndefined();
});

test('finds the end of the call that fails', () => {
  expect(afterCall('w.plain().next().plain()', 'app.W.next')).toBe('.plain()');
  expect(afterCall('w.next()?.next().n', 'app.W.next')).toBe('.n');
  expect(afterCall('w\n    .plain()\n    .next()\n', 'app.W.next')).toBe('\n');
  expect(afterCall('risky(\n  f(1),\n) + 1', 'app.risky')).toBe(' + 1');
  expect(afterCall('app.gen<Vec<u64>>(n) }', 'app.gen')).toBe(' }');
  expect(afterCall('each(n) { x => x + 1 } }', 'app.each')).toBe(' }');
  // The braces belong to the `if` around the call.
  expect(afterCall('risky(n) { 1 } else { 2 }', 'app.risky')).toBe(
    ' { 1 } else { 2 }',
  );
  expect(afterCall('W { n: 1 }.next().n', 'app.W.next')).toBe('.n');
  // Those after the value of a `match` hold its arms, whatever they start with.
  for (const arm of ['true => 1', '0 => 1', 'k => k + 1', '(a, b) => a']) {
    for (const before of ['match ', 'let x = match ', 'match 1 + ']) {
      const code = `${before}risky(n) { ${arm} }`;
      const end = callEnd(code, before.length, 'app.risky');
      expect(code.slice(end)).toBe(` { ${arm} }`);
    }
  }
  const inBrackets = 'match f(risky(n) { x => x }) { 0 => 1 }';
  const inside = callEnd(inBrackets, 'match f('.length, 'app.risky');
  expect(inBrackets.slice(inside)).toBe(') { 0 => 1 }');
  expect(afterCall('a + risky(n)', 'app.risky')).toBeUndefined();
});

test('puts later text into text that was added before', () => {
  // `ab[XY]cd`, then Z between X and Y and Q after c.
  const first = addInsert([], { offset: 2, text: 'XY' });
  const second = addInsert(first, { offset: 3, text: 'Z' });
  expect(second).toEqual([{ offset: 2, text: 'XZY' }]);
  expect(addInsert(second, { offset: 6, text: 'Q' })).toEqual([
    { offset: 2, text: 'XZY' },
    { offset: 3, text: 'Q' },
  ]);
  expect(addInsert(second, { offset: 1, text: 'P' })).toEqual([
    { offset: 1, text: 'P' },
    { offset: 2, text: 'XZY' },
  ]);
});

test('takes the names from the clauses at the cursor', () => {
  const source = readSource(
    'namespace app\nfn a(n: u64) -> u64 needs { std.sys.Fs } fails { Oops } { n }',
  );
  const at = (text: string): string[] | undefined =>
    clauseNamesAt(source, source.text.indexOf(text));
  expect(at('Oops')).toEqual(['std.sys.Fs', 'Oops']);
  expect(at('n: u64')).toBeUndefined();
  expect(at('n }')).toBeUndefined();
});

const passClockOn = async (root: string): Promise<void> => {
  await registered.passOn?.({ fsPath: join(root, 'leaf.blood') } as Uri, {
    title: 'Pass it on',
    names: ['std.sys.Clock'],
  });
};

describe('the command', () => {
  const folders: string[] = [];
  let propagation: ReturnType<typeof registerPropagation> | undefined;
  afterEach(() => {
    applied.length = 0;
    messages.length = 0;
    review.answer = Promise.resolve(true);
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  const leaf = 'namespace app\nfn leaf() -> u64 needs { std.sys.Clock } { 1 }';
  const caller = 'namespace app\nfn a() -> u64 { leaf() }';

  const start = async (
    whileChecking: (root: string) => void,
    text = caller,
  ) => {
    const folder = mkdtempSync(join(tmpdir(), 'blood-propagate-'));
    folders.push(folder);
    const root = join(folder, 'project');
    mkdirSync(root);
    writeFileSync(join(root, 'leaf.blood'), leaf);
    writeFileSync(join(root, 'a.blood'), text);
    const session = {
      output: { info: () => {}, error: () => {} },
      rootFor: () => Promise.resolve(root),
      run: (cwd: string): Promise<ProcessResult> => {
        whileChecking(root);
        const files = Object.fromEntries(
          readdirSync(cwd).map((file) => [
            file,
            readFileSync(join(cwd, file), 'utf8'),
          ]),
        );
        const stdout = fakeCheck(files);
        return Promise.resolve({ _tag: 'Exited', code: 0, stdout, stderr: '' });
      },
    };
    propagation = registerPropagation(session as unknown as BloodSession, () =>
      join(folder, 'own'),
    );
    await passClockOn(root);
    return root;
  };

  test('leaves no copy behind and starts nothing after its end', async () => {
    let checks = 0;
    let stopping: Promise<void> | undefined;
    const root = await start(() => {
      checks += 1;
      stopping ??= propagation?.dispose();
    });
    await stopping;
    const copy = join(root, '..', 'own', 'project');
    expect(existsSync(copy)).toBe(false);
    await passClockOn(root);
    expect(checks).toBe(1);
    expect(applied).toEqual([]);
    expect(existsSync(copy)).toBe(false);
  });

  test('offers one edit and writes nothing itself', async () => {
    const root = await start(() => {});
    const file = join(root, 'a.blood');
    expect(readFileSync(file, 'utf8')).toBe(caller);
    expect(applied).toEqual([
      [
        // Opens the review, in which the real edit is ticked already.
        { file, at: [0, 0], text: '', confirm: true },
        {
          file,
          at: [1, 'fn a() -> u64'.length],
          text: ' needs { std.sys.Clock }',
          confirm: false,
        },
      ],
    ]);
  });

  test('places the edit in a file with mixed line ends', async () => {
    await start(() => {}, `// one\r\n// two\n${caller}`);
    expect(applied[0]?.[1]?.at).toEqual([3, 'fn a() -> u64'.length]);
  });

  test('can start again while a review is open', async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    review.answer = promise;
    const roots: string[] = [];
    const first = start((root) => roots.push(root));
    while (applied.length === 0) await Bun.sleep(1);
    const second = passClockOn(roots[0] ?? '');
    while (applied.length === 1 && messages.length < 2) await Bun.sleep(1);
    resolve(true);
    await Promise.all([first, second]);
    expect(applied).toHaveLength(2);
  });

  test('refuses when any file changed in the meantime', async () => {
    await start((root) =>
      writeFileSync(join(root, 'leaf.blood'), `${leaf}\n// more`),
    );
    expect(applied).toEqual([]);
    expect(messages).toEqual([
      expect.stringContaining('a file changed in the meantime'),
    ]);
  });
});
