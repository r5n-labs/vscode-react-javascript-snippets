# Changelog

All notable changes to Blood Lang Tools are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-23

### Changed

- The repository is now [`r5n-labs/vscode-snippets`](https://github.com/r5n-labs/vscode-snippets).
- The settings for the colours in the README are folded.

## [0.1.1] - 2026-12-23

### Changed

- The extension is now called Blood Lang Tools. Its name in 0.1.0 was R5N Blood Tools. The identifier `r5n.blood-tools` and all settings stay the same.

## [0.1.0] - 2026-12-23

First release. It needs Blood 0.0.19 or newer for everything except highlighting and snippets.

### Added

- Syntax highlighting, comment and bracket rules, and a file icon for `.blood` files.
- Blood Dark, a colour theme with the colours of the code on blood-lang.org, and settings that use them in `.blood` files only.
- Diagnostics, hover, go to definition, symbols and folding through `blood lsp`, with support for several projects in one window.
- Test Explorer for Blood tests.
- `blood` tasks for `check`, `build`, `run`, `test` and `lint`.
- Lint findings shown as problems when you save a file.
- 26 snippets for declarations, tests, services, tasks and manifests.
- Commands to restart the language servers and to show the output.
- No Blood process starts before you trust the workspace, and diagnostics, the Test Explorer and lint on save never download a pinned compiler version by themselves.
