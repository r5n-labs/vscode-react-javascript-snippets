import { GenerationSettings, Mappings, Placeholders } from '../types';

const propsPlaceholders = {
  generic: {
    type: Mappings.TypeProps,
    interface: Mappings.InterfaceProps,
  },
  component: {
    type: Mappings.ComponentTypeProps,
    interface: Mappings.ComponentInterfaceProps,
  },
} as const;

const componentNamePlaceholders = {
  filename: Mappings.ComponentFileName,
  directoryForIndex: Mappings.ComponentDirectoryNameForIndex,
} as const;

const FILE_PLACEHOLDERS = [
  Placeholders.ComponentName,
  Placeholders.SliceName,
  Placeholders.TestedComponentName,
];

/** A snippet named after its file is meant to fill that file. */
export const usesFileName = (body: readonly string[]): boolean =>
  body.some((line) =>
    FILE_PLACEHOLDERS.some((placeholder) => line.includes(placeholder)),
  );

export const replaceSnippetPlaceholders = (
  snippetString: string,
  settings: GenerationSettings,
): string => {
  const {
    componentNameSource,
    componentWrapper,
    typescriptPropsNaming,
    typescriptPropsStatePrefix,
  } = settings;
  const propsPlaceholder =
    propsPlaceholders[typescriptPropsNaming][typescriptPropsStatePrefix];
  const componentNamePlaceholder =
    componentNamePlaceholders[componentNameSource];
  const propsName =
    typescriptPropsNaming === 'component'
      ? Mappings.ComponentProps
      : Mappings.Props;
  const statePlaceholder =
    typescriptPropsStatePrefix === 'type'
      ? Mappings.TypeState
      : Mappings.InterfaceState;
  const componentWrapperPlaceholder =
    componentWrapper === 'fragment'
      ? Mappings.FragmentComponentWrapper
      : Mappings.DivComponentWrapper;

  // Replacers are functions because `$` has a meaning in replacement strings.
  return snippetString
    .replaceAll(Placeholders.TypeProps, () => propsPlaceholder)
    .replaceAll(Placeholders.TypeState, () => statePlaceholder)
    .replaceAll(Placeholders.ComponentProps, () => propsName)
    .replaceAll(
      Placeholders.ComponentWrapper,
      () => componentWrapperPlaceholder,
    )
    .replaceAll(Placeholders.ComponentName, () => componentNamePlaceholder)
    .replaceAll(Placeholders.SliceName, () => Mappings.SliceFileName)
    .replaceAll(
      Placeholders.TestedComponentName,
      () => Mappings.TestedComponentName,
    )
    .replaceAll(
      Placeholders.TestedComponentPath,
      () => Mappings.TestedComponentPath,
    )
    .replaceAll(Placeholders.FirstTab, () => Mappings.FirstTab)
    .replaceAll(Placeholders.SecondTab, () => Mappings.SecondTab)
    .replaceAll(Placeholders.ThirdTab, () => Mappings.ThirdTab)
    .replaceAll(Placeholders.Capitalize, () => Mappings.Capitalize)
    .replaceAll(
      Placeholders.FourthTabCapitalize,
      () => Mappings.FourthTabCapitalize,
    );
};
