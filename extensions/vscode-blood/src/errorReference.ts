import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  commands,
  Disposable,
  Uri,
  window,
  workspace,
  type Diagnostic,
} from 'vscode';

import type { BloodBinary } from './binary';
import { requireCompiler, type FindCompiler } from './newProject';
import { runProcess } from './process';

/** Pages that the extension builds from what the compiler ships. */
const SCHEME = 'blood-docs';
const EXPLAIN_COMMAND = 'bloodTools.explainError';
const REFERENCE = join('skill', 'references', 'errors.md');
const TABLE_HEADER = '| Code | Raised when | Fix |';
const TIMEOUT_MS = 30_000;

export type ErrorExplanation = {
  readonly raisedWhen: string;
  readonly fix: string;
};

/** What the compiler says about its error codes, by code. */
export type ErrorReference = ReadonlyMap<string, ErrorExplanation>;

/** Reads the table of codes. A table with other columns gives no entries. */
export const parseErrorReference = (markdown: string): ErrorReference => {
  const lines = markdown.split(/\r?\n/);
  const header = lines.indexOf(TABLE_HEADER);
  const reference = new Map<string, ErrorExplanation>();
  if (header < 0) return reference;
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const [, code, raisedWhen, fix, ...rest] = line
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replaceAll('\\|', '|'));
    const name = /^`(\w+)`$/.exec(code ?? '')?.[1];
    // An unescaped `|` inside a cell would put half a sentence on the page.
    if (name === undefined || !raisedWhen || !fix || rest.length !== 1) {
      continue;
    }
    reference.set(name, { raisedWhen, fix });
  }
  return reference;
};

/** Empty if the installation has no reference. */
export const loadErrorReference = async ({
  path,
}: Pick<BloodBinary, 'path'>): Promise<ErrorReference> => {
  try {
    // `~/.blood/bin/blood` is a link into the folder of the toolchain.
    const folder = dirname(await realpath(path));
    const text = await readFile(join(folder, 'share', REFERENCE), 'utf8').catch(
      // The archive for Windows has the program in a `bin` folder.
      () => readFile(join(folder, '..', 'share', 'blood', REFERENCE), 'utf8'),
    );
    return parseErrorReference(text);
  } catch {
    return new Map();
  }
};

/** The code of an error, whether or not it is a link. */
export const codeOf = ({ code }: Pick<Diagnostic, 'code'>): string =>
  String(typeof code === 'object' ? code.value : (code ?? ''));

/** Turns the codes that the reference explains into links to their page. */
export const linkCodes = (
  reference: ErrorReference,
  diagnostics: Diagnostic[],
): Diagnostic[] => {
  for (const diagnostic of diagnostics) {
    const code = codeOf(diagnostic);
    if (!reference.has(code)) continue;
    const query = encodeURIComponent(JSON.stringify([code]));
    diagnostic.code = {
      value: code,
      target: Uri.parse(`command:${EXPLAIN_COMMAND}?${query}`),
    };
  }
  return diagnostics;
};

export const explanationPage = (
  code: string,
  { raisedWhen, fix }: ErrorExplanation,
): string => `# ${code}\n\n**Raised when:** ${raisedWhen}\n\n**Fix:** ${fix}\n`;

export type GuideTopic = {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
};

const readJson = (text: string): object | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Reads `blood --json guide list`. */
export const parseGuideTopics = (output: string): GuideTopic[] => {
  const answer = readJson(output);
  if (!answer || !('topics' in answer) || !Array.isArray(answer.topics)) {
    return [];
  }
  return answer.topics.flatMap((topic: Partial<GuideTopic> | null) =>
    typeof topic?.id === 'string'
      ? [
          {
            id: topic.id,
            title: String(topic.title ?? topic.id),
            summary: String(topic.summary ?? ''),
          },
        ]
      : [],
  );
};

const askGuide = async (
  { path }: BloodBinary,
  topic: string,
): Promise<string> => {
  const result = await runProcess(path, ['--json', 'guide', topic], {
    // A manifest in the working directory can pin another compiler.
    cwd: homedir(),
    timeoutMs: TIMEOUT_MS,
  });
  return result._tag === 'Exited' && result.code === 0 ? result.stdout : '';
};

const readGuide = async (
  binary: BloodBinary,
  topic: string,
): Promise<string | undefined> => {
  const answer = readJson(await askGuide(binary, topic));
  return answer && 'text' in answer && typeof answer.text === 'string'
    ? answer.text
    : undefined;
};

/** VS Code can ask for a page again later, so its address says all of it. */
const pageUri = (kind: 'errors' | 'guide', name: string, type = 'md'): Uri =>
  Uri.from({ scheme: SCHEME, path: `/${kind}/${name}.${type}` });

const readPage = async (
  binary: BloodBinary,
  { path }: Uri,
): Promise<string | undefined> => {
  const [, kind, name] = /^\/(errors|guide)\/(\w+)\.\w+$/.exec(path) ?? [];
  if (name === undefined) return undefined;
  if (kind === 'guide') return readGuide(binary, name);
  const explanation = (await loadErrorReference(binary)).get(name);
  return explanation && explanationPage(name, explanation);
};

const explainError = async (
  findCompiler: FindCompiler,
  requested: unknown,
): Promise<void> => {
  const binary = await requireCompiler(findCompiler);
  if (!binary) return;
  const reference = await loadErrorReference(binary);
  if (reference.size === 0) {
    await window.showInformationMessage(
      'This installation of Blood has no reference of error codes.',
    );
    return;
  }
  const code =
    typeof requested === 'string'
      ? requested
      : (
          await window.showQuickPick(
            Array.from(reference, ([label, { raisedWhen }]) => ({
              label,
              detail: raisedWhen,
            })),
            { placeHolder: 'Error code', matchOnDetail: true },
          )
        )?.label;
  if (code === undefined || !reference.has(code)) return;
  // The code with the error stays visible beside the page.
  await commands.executeCommand(
    'markdown.showPreviewToSide',
    pageUri('errors', code),
  );
};

const openGuide = async (findCompiler: FindCompiler): Promise<void> => {
  const binary = await requireCompiler(findCompiler);
  if (!binary) return;
  const topics = parseGuideTopics(await askGuide(binary, 'list'));
  if (topics.length === 0) {
    await window.showInformationMessage(
      'This installation of Blood has no guide.',
    );
    return;
  }
  const topic = await window.showQuickPick(
    topics.map(({ id, title, summary }) => ({
      id,
      label: title,
      detail: summary,
    })),
    { placeHolder: 'Topic of the guide', matchOnDetail: true },
  );
  if (!topic) return;
  // Two topics are plain text. As Markdown they would lose their line breaks.
  if ((await readGuide(binary, topic.id))?.startsWith('#')) {
    await commands.executeCommand(
      'markdown.showPreview',
      pageUri('guide', topic.id),
    );
    return;
  }
  await window.showTextDocument(pageUri('guide', topic.id, 'txt'));
};

/** The commands that show what the compiler says about itself. */
export const registerDocs = (findCompiler: FindCompiler): Disposable =>
  Disposable.from(
    workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: async (uri) => {
        // VS Code restores pages by itself, which is no time for messages.
        const lookup = workspace.isTrusted ? await findCompiler() : undefined;
        return lookup?._tag === 'Found'
          ? readPage(lookup.binary, uri)
          : undefined;
      },
    }),
    commands.registerCommand(EXPLAIN_COMMAND, (code: unknown) =>
      explainError(findCompiler, code),
    ),
    commands.registerCommand('bloodTools.openGuide', () =>
      openGuide(findCompiler),
    ),
  );
