import { workspace } from 'vscode';

export const CONFIGURATION_SECTION = 'bloodTools';

export type Settings = {
  readonly binaryPath: string;
  readonly serverEnabled: boolean;
  readonly lintOnSave: boolean;
  readonly testingEnabled: boolean;
  readonly typesEnabled: boolean;
  readonly inlayHintsEnabled: boolean;
  readonly testSeeds: number;
  readonly fuzzSeconds: number;
};

export const readSettings = (): Settings => {
  const configuration = workspace.getConfiguration(CONFIGURATION_SECTION);
  return {
    binaryPath: configuration.get<string>('path', '').trim(),
    serverEnabled: configuration.get<boolean>('server.enabled', true),
    lintOnSave: configuration.get<boolean>('lint.onSave', true),
    testingEnabled: configuration.get<boolean>('testing.enabled', true),
    typesEnabled: configuration.get<boolean>('types.enabled', true),
    inlayHintsEnabled: configuration.get<boolean>('inlayHints.enabled', true),
    testSeeds: configuration.get<number>('testing.seeds', 200),
    fuzzSeconds: configuration.get<number>('testing.fuzzSeconds', 10),
  };
};
