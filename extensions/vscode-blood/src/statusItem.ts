import {
  languages,
  LanguageStatusSeverity,
  type Command,
  type LanguageStatusItem,
} from 'vscode';

import type { ServerStatus } from './serverMessages';

const SEVERITIES: Readonly<
  Record<ServerStatus['severity'], LanguageStatusSeverity>
> = {
  information: LanguageStatusSeverity.Information,
  warning: LanguageStatusSeverity.Warning,
  error: LanguageStatusSeverity.Error,
};

const ACTIONS: Readonly<Record<NonNullable<ServerStatus['action']>, Command>> =
  {
    restart: { title: 'Restart', command: 'bloodTools.restart' },
    lookAgain: { title: 'Try Again', command: 'bloodTools.restart' },
    changePin: { title: 'Change Version', command: 'bloodTools.changePin' },
    showOutput: { title: 'Show Output', command: 'bloodTools.showOutput' },
  };

export type StatusItem = {
  readonly show: (status: ServerStatus) => void;
  readonly hide: () => void;
  readonly dispose: () => void;
};

/** An entry in the language status of Blood files, hidden until it says something. */
export const createStatusItem = (id: string): StatusItem => {
  let item: LanguageStatusItem | undefined;
  const hide = (): void => {
    item?.dispose();
    item = undefined;
  };
  return {
    show: ({ text, detail, severity, busy, action }) => {
      item ??= languages.createLanguageStatusItem(id, { language: 'blood' });
      item.name = 'Blood Lang Tools';
      item.text = text;
      item.detail = detail;
      item.severity = SEVERITIES[severity];
      item.busy = busy;
      item.command = action && ACTIONS[action];
    },
    hide,
    dispose: hide,
  };
};
