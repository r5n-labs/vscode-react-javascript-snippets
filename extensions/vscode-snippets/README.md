# ES JS Snippets

Snippets for React, React Native, Redux, JavaScript and TypeScript. Type a short prefix, press `Tab`, and you have a component, a hook, an import or a test.

For example, `tsrafce` in a file called `user-card.tsx` gives you:

<!-- prettier-ignore -->
```tsx
type Props = {}

const UserCard = (props: Props) => {
  return (
    <>first</>
  )
}

export default UserCard
```

## Install

Open Quick Open (`⌘P` on macOS, `Ctrl+P` on Linux and Windows) and run:

```text
ext install r5n.es-js-snippets
```

Do you still have `dsznajder.es7-react-js-snippets`? See [how to move](#moving-from-the-es7-extension).

## Popular snippets

| Prefix             | Inserts                                                    |
| ------------------ | ---------------------------------------------------------- |
| `rafce`            | Arrow function component with a default export             |
| `rafc`             | Arrow function component with a named export               |
| `rfce`             | Function component with a default export                   |
| `tsrafce`          | `rafce` with a type for the props                          |
| `rnfes`            | React Native component with a `StyleSheet`                 |
| `useStateSnippet`  | `const [state, setState] = useState()`                     |
| `useEffectSnippet` | `useEffect` with a cleanup function and a dependency array |
| `rxslice`          | Redux Toolkit slice                                        |
| `imp`              | `import … from '…'`                                        |
| `rroot`            | A file that renders your app with `createRoot`             |
| `rerrb`, `rsus`    | An error boundary, and `Suspense` with a fallback          |
| `clg`              | `console.log()`                                            |
| `desc`, `test`     | `describe` and `test` blocks, in test files                |
| `stest`            | A test of a component with Testing Library, in test files  |

There are more than 200 in total. See [the full list](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-snippets/docs/Snippets.md), or press `⇧⌘R` (macOS) or `Ctrl+Alt+R` (Linux and Windows) to search them by prefix or description.

To start an empty file, run **Snippets: Fill File with Snippet** from the Command Palette and pick a component, a slice or a test.

### Next.js, TanStack Query, Vitest, Zod and Zustand

These are off, so that they do not crowd your suggestions. Turn on the ones you use:

```json
"reactSnippets.settings.libraries": ["nextjs", "tanstack-query", "vitest", "zod", "zustand"]
```

## Settings

All settings start with `reactSnippets.settings.` and apply to every window. VS Code reads snippets once per window, so it may ask you to reload after a change.

| Setting                      | Default             | Meaning                                                                                                                       |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `importReactOnTop`           | `false`             | Add `import React from 'react'` to components, for projects from before React 17.                                             |
| `typescript`                 | `true`              | Include the snippets with types, such as `ts*`, `exptp` and `expint`, in TypeScript files.                                    |
| `languageScopes`             | all four, see below | Languages that get the snippets, separated by commas.                                                                         |
| `typescriptPropsStatePrefix` | `type`              | Declare props and state with `type` or `interface`.                                                                           |
| `typescriptPropsNaming`      | `generic`           | Name the props type `Props` (`generic`) or after the component, such as `ButtonProps` (`component`).                          |
| `componentNameSource`        | `filename`          | Name a component after its file. With `directoryForIndex`, an `index.*` file uses its folder: `Button/index.tsx` is `Button`. |
| `componentWrapper`           | `fragment`          | Wrap the content of web components in a `fragment` or a `div`.                                                                |
| `semicolons`                 | `false`             | End statements with semicolons.                                                                                               |
| `quotes`                     | `single`            | Use `single` or `double` quotes.                                                                                              |
| `reactRouterPackage`         | `react-router`      | Package of the React Router imports. Use `react-router-dom` for React Router v6.                                              |
| `legacySnippets`             | `true`              | Include the snippets for class components, PropTypes and Redux `connect`. React 19 ignores PropTypes.                         |
| `libraries`                  | `[]`                | Add snippets for `nextjs`, `tanstack-query`, `vitest`, `zod` and `zustand`.                                                   |

The default of `languageScopes` is `typescript,typescriptreact,javascript,javascriptreact`.

Component names are always in PascalCase, so `delete-modal.tsx` becomes `DeleteModal`. Redux slices keep the name of the file when it is a valid identifier; otherwise `user-slice.ts` becomes `userSlice`.

## Moving from the ES7+ extension

This extension continues `dsznajder.es7-react-js-snippets`, which gets no more updates. VS Code cannot switch between the two by itself:

1. Install `r5n.es-js-snippets`.
2. Uninstall `dsznajder.es7-react-js-snippets`. With both installed you see every snippet twice, and the old extension can keep the search command.
3. Reload VS Code when it asks you to.

Your `reactSnippets.settings.*` values in the User settings keep working. Values in a workspace no longer count, so move them to the User settings. `prettierEnabled` is gone; use `semicolons` and `quotes` instead.

## Vim and Neovim

The snippets also work with [coc.nvim](https://github.com/neoclide/coc.nvim). The build needs [Bun](https://bun.sh).

With vim-plug, add this to `init.vim` and run `:PlugInstall`:

```vim
Plug 'r5n-labs/vscode-extensions', {
  \ 'rtp': 'extensions/vscode-snippets',
  \ 'do': 'bun install --frozen-lockfile && bun run compile' }
```

With Packer:

```lua
use {
  'r5n-labs/vscode-extensions',
  rtp = 'extensions/vscode-snippets',
  run = 'bun install --frozen-lockfile && bun run compile'
}
```

## Help and changes

- [Questions and bug reports](https://github.com/r5n-labs/vscode-extensions/issues)
- [Changelog](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-snippets/CHANGELOG.md)
- [Contributing](https://github.com/r5n-labs/vscode-extensions/blob/develop/CONTRIBUTING.md)

[MIT licence](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-snippets/LICENSE), maintained by [r5n](https://github.com/r5n-labs).
