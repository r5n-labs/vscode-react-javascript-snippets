import {
  Disposable,
  EventEmitter,
  FilePermission,
  FileSystemError,
  FileType,
  Uri,
  workspace,
  type FileSystemProvider,
} from 'vscode';

import type { StandardLibrary } from './standardLibrary';

export const STANDARD_SCHEME = 'blood-std';

export const standardUri = (version: string, file: string): Uri =>
  Uri.from({ scheme: STANDARD_SCHEME, path: `/${version}/${file}` });

export const parseStandardUri = ({
  path,
}: Uri): { readonly version: string; readonly file: string } | undefined => {
  const match = /^\/([^/]+)\/(.+)$/.exec(path);
  return match ? { version: match[1] ?? '', file: match[2] ?? '' } : undefined;
};

const refuse = (uri: Uri): never => {
  throw FileSystemError.NoPermissions(uri);
};

/** Shows the standard library as read-only files. */
export const registerStandardFiles = (
  libraryOf: (version: string) => Promise<StandardLibrary | undefined>,
): Disposable => {
  const changed = new EventEmitter<never>();
  const read = async (uri: Uri): Promise<Uint8Array> => {
    const place = parseStandardUri(uri);
    const library = place && (await libraryOf(place.version));
    const text = place && (await library?.read(place.file));
    if (text === undefined) throw FileSystemError.FileNotFound(uri);
    return Buffer.from(text);
  };
  const files: FileSystemProvider = {
    onDidChangeFile: changed.event,
    watch: () => new Disposable(() => undefined),
    stat: async (uri) => ({
      type: FileType.File,
      ctime: 0,
      mtime: 0,
      size: (await read(uri)).byteLength,
      permissions: FilePermission.Readonly,
    }),
    readFile: read,
    readDirectory: () => [],
    createDirectory: refuse,
    writeFile: refuse,
    delete: refuse,
    rename: refuse,
  };
  return Disposable.from(
    changed,
    workspace.registerFileSystemProvider(STANDARD_SCHEME, files, {
      isReadonly: true,
      isCaseSensitive: true,
    }),
  );
};
