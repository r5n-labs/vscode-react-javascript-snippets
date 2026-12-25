# Change Log

All notable changes to the **ES7+ React/Redux/React-Native snippets** extension are documented here. This project adheres to [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/) conventions.

## [5.2.1] - 2026-12-25

### Fixed

- `ract`, `rvt`, `rtrsetup`, `rtrla`, `tqp`, `nxpage`, `nxlayout` and `nxerror` appear in `.js` files too, as the other snippets with JSX do.
- `rroot`, `rtrsetup`, `rtrla` and `tqp` import `React` when `importReactOnTop` is on.
- `rerrb` declares its props and state in TypeScript files with `type` or `interface`, as you chose in the settings.
- `tsuas` asks for the type of the state first.

## [5.2.0] - 2026-12-25

### Added

- `rsus`: `Suspense` with a fallback.
- `rerrb`: an error boundary, with types in TypeScript files.
- `tsuas`: `useActionState` for a form, with types.

### Changed

- Snippets with types, such as `tsrafce`, `exptp` and `expint`, appear only in TypeScript files. In JavaScript files they inserted a syntax error.
- `rxselect` imports `createSelector` from `@reduxjs/toolkit`, so you do not need `reselect` as a dependency.
- `rcontext` inserts `createContext` with a default value, and `cref` inserts `createRef`. Import both from `react` by name; before, they were `React.createContext` and `React.createRef`.
- The descriptions of all PropTypes snippets say that React 19 ignores PropTypes.

### Fixed

- `rnf`, `rnfs`, `rnfe`, `rnfes`, `tsrnf` and `tsrnfs` have an empty line below the imports again.
- The example in the README shows what `tsrafce` inserts.

## [5.1.0] - 2026-12-24

React Router snippets now import from `react-router`, which React Router v7 and v8 need. If you use v6, set `reactSnippets.settings.reactRouterPackage` to `react-router-dom`.

### Added

- `semicolons` and `quotes` settings for the style of all snippets.
- `libraries` setting that adds snippets for Next.js, TanStack Query, Vitest, Zod and Zustand.
- `legacySnippets` setting that can hide the snippets for class components, PropTypes and Redux `connect`.
- `reactRouterPackage` setting for React Router v6.
- React: `useEffectEventSnippet`, `useSyncExternalStoreSnippet`, `rroot` and `imrdc` (`createRoot`), `rlazy`, `ract` (`Activity`), `rvt` (`ViewTransition`) and `rafref` (`ref` as a prop).
- TypeScript: `tsus`, `tsuref`, `tsured`, `tsctx`, `tsrafref`, `tsrxslice`, `tsrxthunk` and `tsrxhooks`.
- Snippets that make a whole file are offered by **Snippets: Fill File with Snippet**.
- Every snippet has a description, so the search finds more of them.

### Changed

- React Router snippets import from `react-router`, and `RouterProvider` from `react-router/dom`. React Router v8 has no `react-router-dom` package.
- `stest`, `srtest`, `sntest` and `snrtest` use Testing Library, because `react-test-renderer` is deprecated.
- Test snippets are offered only in test files, such as `*.test.*`, `*.spec.*` or anything in `__tests__`, `tests` or `e2e`.
- `rnxf` takes `SafeAreaView` from `react-native-safe-area-context`, because the one in React Native is deprecated.
- VS Code asks for a reload only when the window still has the old snippets. Users with their own settings no longer see the question after every update.

### Fixed

- `stest`, `srtest`, `sntest` and `snrtest` in `user-card.test.tsx` test `UserCard` from `./user-card`. Before, they imported the invalid name `user-card.test`.
- `directoryForIndex` works on Windows; it inserted the whole path before.
- `rxslice` puts the name of the slice in quotes, and `rxselect` uses the `createSelector` that it imports.
- After a change of settings, every open window asks for a reload, not only the first one.
- `rxslice` and `useLayoutEffectSnippet` no longer have single stray semicolons.

## [5.0.5] - 2026-12-23

### Changed

- New icon: the `Tab` key that expands a snippet, with a JS badge.
- The changelog and the list of snippets are now in the folder of the extension, and all links point there.

The snippets are the same as in 5.0.4.

## [5.0.4] - 2026-12-23

### Changed

- The extension moved to `extensions/vscode-snippets` in a monorepo. If you install it from Git in coc.nvim, set `rtp` to that folder; see the README.
- The extension ships as one bundled file.
- The repository is now [`r5n-labs/vscode-snippets`](https://github.com/r5n-labs/vscode-snippets) and also contains other extensions. Old links redirect to it.
- Shorter README with examples of the most used snippets. The Marketplace badges are gone because their service was retired.
- Updated development dependencies: Bun 1.5.0, TypeScript 7.1.2, ovsx 1.5.0, oxlint 1.99, oxfmt 0.84, `@types/node` 26.6.12.

The snippets are the same as in 5.0.3.

## [5.0.3] - 2026-12-23

### Fixed

- Activation no longer fails when the legacy `dsznajder.es7-react-js-snippets` extension already provides `reactSnippets.search`; snippets are still generated from the current settings.

### Changed

- New icon.
- Updated development dependencies: `@vscode/vsce` 4.1.1, ovsx 1.4.0, oxlint 1.97, oxfmt 0.82, `@types/node` 26.6.11.
- Raised the `brace-expansion` override to 5.1.4, added a `qs` 6.17.1 override, and removed overrides for packages no longer in the dependency tree. The high-severity dependency audit passes again.
- Removed the outdated v5.0.1 release-candidate instructions from the README.
- The README no longer describes the legacy deprecation as pending.

## [5.0.2] - 2026-08-03

### Added

- `reactSnippets.settings.componentWrapper` selects whether component snippets wrap their content in a React fragment or a `div`.
- `reactSnippets.settings.typescriptPropsNaming` derives the props type name from the component, for example `ButtonProps`, instead of the generic `Props`.
- `reactSnippets.settings.componentNameSource` uses the parent directory name for `index.*` files so index components are no longer named `Index`.

### Fixed

- `rmc` and `rmcp` resolve a component name instead of emitting an anonymous `memo` component.
- Component names derived from filenames of any casing now produce valid JavaScript identifiers.

### Changed

- Updated development dependencies: TypeScript 7.0.2, oxlint 1.76, oxfmt 0.61, `@types/node` 26.1.2, ovsx 1.1.0.
- Raised the `brace-expansion` override to 5.0.8.

## [5.0.1] - 2026-07-21 (Pre-release)

### Added

- Deterministic snippet compiler, generated-artifact drift check, and Bun integration tests.
- Strict TypeScript React Router v6.4+ loader/action variant under the existing `rtrla` prefix.
- Read-only dependency audit, lint, formatting, type-check, and test release gates.

### Changed

- Snippets are contributed through one global `.code-snippets` artifact so `languageScopes` is honored.
- Generation-backed settings are application-scoped and reconciled during activation.
- Release prereleases use numeric Marketplace versions plus a separate prerelease channel flag.
- Registry publishing reuses one VSIX and supports duplicate-safe recovery.
- Added explicit opt-in and legacy-extension migration guidance for the v5 release candidate.
- `rfcreduxp` remains available as a deprecated React 17-18 compatibility snippet; React 19 ignores function-component PropTypes.

### Fixed

- Preserved the explicit `imr` import and intentional body spacing under the React 17+ default.
- Removed linked filename/content tabstop collisions across component, Redux, and router snippets.
- Fixed `tsrafc` artifact drift, `rxslicex` punctuation, RTK Query hook export, and snippet-search cancellation/placeholder handling.
- Applied persisted settings on startup and made generated artifact replacement atomic.
- Corrected tag/manifest version validation, prerelease packaging, release ordering, and retry behavior.

## [5.0.0] - 2026-04-28

First release under the **r5n** publisher (`r5n.es-js-snippets`) with full React 17–19 support and a new tooling stack.

### Added

- React 17–19 component snippets (no implicit `import React` for projects on the new JSX transform).
- React Router v6 imports/snippets aligned with the current API.
- Redux Toolkit (`@reduxjs/toolkit`) snippets, including RTK Query API slice scaffolds.
- Search command keybinding documented up front (`Ctrl+Alt+R` / `⇧⌘R`).
- New `package`, `publish:vsce`, `publish:ovsx` npm scripts.
- `@vscode/vsce` and `ovsx` added as `devDependencies` for reproducible packaging.
- GitHub Actions release workflow with `workflow_dispatch` and tag-push triggers, publishing to **VS Code Marketplace** and **Open VSX**.
- Automatic GitHub Release creation with attached `.vsix` artifact.
- Prerelease channel handling uses Marketplace-compatible numeric versions and `--pre-release` metadata.
- `bugs` and `homepage` fields in `package.json`.

### Changed

- **Publisher migrated** to `r5n`. The legacy listing is a separate installation whose formal Marketplace deprecation is still pending; new installs should use `r5n.es-js-snippets`.
- Repository URL corrected to `https://github.com/r5n-labs/vscode-react-javascript-snippets`.
- Toolchain migrated from **yarn → bun** for installs, scripts, and CI.
- CI workflow rewritten on `oven-sh/setup-bun@v2` + `actions/checkout@v6`; deprecated `actions/cache@v2` and Node 16 are gone.
- **Linter and formatter migrated to oxc**: replaced ESLint + `@typescript-eslint/*` + Prettier with [`oxlint`](https://oxc.rs/docs/guide/usage/linter) and [`oxfmt`](https://oxc.rs/docs/guide/usage/formatter). Lint runs in milliseconds; format remains Prettier-compatible.
- TypeScript bumped to 6.0.3.
- Snippet generation no longer mutates the snippet source on settings reload (fixes stale snippets after switching `importReactOnTop`/`typescript`).
- `languageScopes` is validated and applied to both editor completions and snippet search.
- README rewritten with current configuration table, dev workflow on bun, and r5n maintenance notice.

### Fixed

- `tsrafc` now emits its intended named export (regression from v4).
- `useStateSnippet` works correctly when invoked through snippet search.
- `activationEvents` casing aligned with VS Code's expectations.

### Removed

- ESLint, `@typescript-eslint/*`, Prettier, and all `eslint-plugin-*` devDependencies (replaced by oxlint + oxfmt).
- Babel/Jest ESLint plugins and `@babel/eslint-parser` (unused by the current Bun test suite).
- Legacy `@babel/cli`, `@babel/preset-typescript` devDependencies.

## [4.4.0] - 2020-12-18

- Enable extension after startup finish to respect and parse snippets on settings change.

## [4.3.0] - 2020-12-18

- BREAKING CHANGES:
  - From now on snippets have options for Language, React 17+ support, typescript and more.
  - Added experimental prettier support, for now it's kinda buggy and needs some work.
  - Refactored the codebase, moved snippets to ts files.

## [3.1.0] - 2020-12-18

- Add couple of snippets and React 17 components.

## [3.0.0] - 2020-09-11

- Enable extension on workspaces (i.e. GitHub codespaces).

## [2.8.0] - 2020-06-06

- Add few snippets for React-Native & Typescript.

## [2.7.0] - 2020-03-11

- Add few snippets for react-router.

## [2.6.0] - 2020-02-23

- Add `rnfs`.

## [2.5.0] - 2019-12-19

- Add `imrs` and `imrse` to imports for functional components. Removed `tsrafc`.

## [2.4.5] - 2019-12-19

- Change `cmmb` to be more compliant with jsdocs.

## [2.3.0] - 2019-05-21

- Use `\t` instead of hard space for indent.

## [2.2.2] - 2019-05-03

- Set `"extensionKind": "ui"` to support remote development.

## [2.2.0] - 2019-04-06

- Add `rnf` for React-Native functional component, use TS for extension.

## [2.1.0] - 2019-03-08

- Added hooks snippets.

## [2.0.0] - 2019-01-31

- Add search engine for snippets with `ES7 snippet search` command.

## [1.9.4] - 2018-12-21

- Remove unnecessary bracket.

## [1.9.3] - 2018-12-18

- Add `clo`, `ctm` and `cte` for easier debugging.

## [1.9.0] - 2018-11-03

- Add `rpce`, remove unnecessary setups for tests.

## [1.8.7] - 2018-10-16

- Add option for functional and anonymous functional components.

## [1.8.6] - 2018-08-26

- Fix `rfcp`, remove duplication on `rfep`, rename `rncstyle` to `rncs`.

## [1.8.4] - 2018-07-20

- Add `imrd`.

## [1.8.3] - 2018-06-16

- Use properly snippet variables, add `scrtest`.

## [1.8.2] - 2018-06-12

- Fix typo in `rcredux`.

## [1.8.1] - 2018-06-11

- Restore filename selection on components.

## [1.8.0] - 2018-06-11

- Use filename when creating component.

## [1.7.1] - 2018-06-08

- Add `impt` for PropTypes.

## [1.7.0] - 2018-06-01

- Add `cp`, `cs` destruct and react component test `sctest`.

## [1.6.0] - 2018-05-05

- Add support for `ts` and `tsx` extensions.

## [1.5.2] - 2018-04-30

- Add `bnd`.

## [1.5.1] - 2018-04-20

- Add `gdsfp`, `gsbu`, `rcontext`, `cref`, `fref` from React 16.3, deprecations for `cwup`, `cwm`, `cwr`.

## [1.4.0] - 2018-04-12

- Add `ptany`, add PureComponent and styles for React-Native.

## [1.3.3] - 2018-02-01

- Create `snrtest`, fix `sntest`, little change for `ptypes`.

## [1.3.2] - 2018-01-20

- Add `ptypes` for static propTypes snippet.

## [1.3.1] - 2018-01-15

- Add `rncredux` for ReactNative component with Redux.

## [1.3.0] - 2017-12-13

- GraphQL snippets for React Apollo.

## [1.2.0] - 2017-11-04

- Add some export snippets.

## [1.1.3] - 2017-10-07

- Add `sntest` for ReactNative components test.

## [1.1.2] - 2017-09-28

- Fix `rfc`/`rfcp` with export default.

## [1.1.1] - 2017-09-27

- Refactor to const arrow functions stateless components.

## [1.1.0] - 2017-08-28

- Add stateless components & comment block.

## [1.0.0] - 2017-08-23

- Refactor snippets, add hoc components.

## [0.5.5] - 2017-08-21

- Add redux selector.

## [0.5.4] - 2017-08-20

- Improve README readability.

## [0.5.3] - 2017-08-15

- Add basic spec setup with global setup pattern.

## [0.5.2] - 2017-07-17

- Add redux action, constant, reducer.

## [0.5.0] - 2017-07-10

- Add components for React Native.

## [0.4.2] - 2017-06-30

- Add specific imports for React and redux.

## [0.4.1] - 2017-06-23

- Add additional React Components with export propTypes and React PureComponents.

## [0.4.0] - 2017-06-20

- Add additional React Component with export at the end. Change `tdesc` into `desc`.

## [0.3.3] - 2017-06-15

- Add visual version, installs and rating.

## [0.3.2] - 2017-06-13

- Update README, add proper keywords.

## [0.3.0] - 2017-06-12

- Add logo.

## [0.2.2] - 2017-06-12

- Add test snippets, update description.

## [0.1.3] - 2017-06-10

- Specify React Components snippets, improve mapping `componentNames` and add static prop.

## [0.1.2] - 2017-06-08

- Update README with basic knowledge of snippets.

## [0.1.0] - 2017-06-07

- Console snippets.
- React components snippets.
- Import and functions snippets.
- PropTypes snippets.
