import type {
  CancellationToken,
  Definition,
  Diagnostic,
  Hover,
  LocationLink,
  Position,
  TextDocument,
  Uri,
} from 'vscode';

export type DefinitionResult = Definition | LocationLink[];

/**
 * What the extension adds to the answers of `blood lsp`. VS Code shows the
 * hovers of all providers below each other and merges definitions badly, so
 * where a server answers, additions go through the language client instead of
 * a second provider. A hook never throws; without an answer it returns
 * undefined.
 */
export type ServerHooks = {
  /**
   * Asked after the server. The hover of the server is undefined when it has
   * no answer or only describes the declaration around the position.
   */
  readonly hover: (
    document: TextDocument,
    position: Position,
    answer: Hover | undefined,
    token: CancellationToken,
  ) => Promise<Hover | undefined>;
  /** Asked only when the server knows no definition. */
  readonly definition: (
    document: TextDocument,
    position: Position,
    /** The hover of the server for the same position. */
    askHover: () => Promise<Hover | undefined>,
    token: CancellationToken,
  ) => Promise<DefinitionResult | undefined>;
  /** Improves what the server reports. It must be fast: it runs on each edit. */
  readonly diagnostics: (
    root: string,
    uri: Uri,
    diagnostics: readonly Diagnostic[],
    /** The version of the document that the server checked. */
    version: number | undefined,
  ) => Diagnostic[];
  /** Told when the server could not read a project again. */
  readonly warning: (root: string, message: string) => void;
};

/** Features that a newer `blood lsp` can have, by their protocol name. */
export type ServerCapability =
  | 'hoverProvider'
  | 'definitionProvider'
  | 'completionProvider'
  | 'inlayHintProvider'
  | 'referencesProvider'
  | 'signatureHelpProvider'
  | 'codeActionProvider'
  | 'typeDefinitionProvider'
  | 'implementationProvider'
  | 'renameProvider'
  | 'documentHighlightProvider';

/**
 * Whether the server of a document has a feature itself. The extension then
 * keeps its own version of that feature quiet. `askedAt` is the time of the
 * question by `performance.now()`, for an answer that had to wait.
 */
export type ServerOffers = (
  document: TextDocument,
  capability: ServerCapability,
  askedAt?: number,
) => boolean;

/**
 * Settles when it is known which server a document belongs to. Without this
 * wait, a document that was just opened gets the answers of both.
 */
export type ServerPlaced = (document: TextDocument) => Promise<void>;
