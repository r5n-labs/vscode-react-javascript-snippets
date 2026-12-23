import { workspace } from 'vscode';

export const CONFIGURATION_SECTION = 'bloodTools';

export type Settings = {
  readonly binaryPath: string;
  readonly serverEnabled: boolean;
  readonly lintOnSave: boolean;
  readonly testingEnabled: boolean;
};

export const readSettings = (): Settings => {
  const configuration = workspace.getConfiguration(CONFIGURATION_SECTION);
  return {
    binaryPath: configuration.get<string>('path', '').trim(),
    serverEnabled: configuration.get<boolean>('server.enabled', true),
    lintOnSave: configuration.get<boolean>('lint.onSave', true),
    testingEnabled: configuration.get<boolean>('testing.enabled', true),
  };
};
