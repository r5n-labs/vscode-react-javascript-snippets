# Changelog

All notable changes to Blood Lang Tools are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.1] - 2026-12-24

This version repairs many errors of 0.2.0, so please update. It needs Blood 0.0.20 or newer. With an older version, highlighting and snippets still work.

### Security

- For types, 0.2.0 copied all files of a project to the storage folder of the extension, also files such as `.env`. Now it copies only Blood files, the lock file and fetched packages, and removes the copy when it stops. The copy of 0.2.0 is deleted when you open that project again.

### Added

- Completion of keywords, and of names in `${...}` in strings.
- Problems and quick fixes for a missing or outdated `package.lock`.
- An installation or update of Blood is noticed without a restart, and a missing Blood is shown in the language status.
- A message and a fix for projects that pin a Blood version older than 0.0.20.

### Changed

- New icons: a drop of blood for the extension and for `.blood` files.
- Types, hints and completion keep working while other code is unfinished.
- Find references uses unsaved text, and says when the list is not complete.
- Errors and lint findings of closed files appear when you open a project and follow changes on disk.
- The language server gets only the newest text, so errors do not fall behind while you type.
- A test run saves your open Blood files first and finds new and renamed tests.
- Lint works while a test runs, and changing a setting no longer stops a test that has nothing to do with it.
- Blood tasks with a problem matcher run with `--format=compact`. Set your own `--format` in `args` to change that.
- The `prop` snippet writes a test that the Fuzz profile can run.

### Fixed

- Quick fixes and "fix all" could change what a program does, remove arguments or put `?` in the wrong place. Fixes that are not certain are no longer offered.
- Hover and hints could show the type of another variable with the same name, or of another test.
- Commands on a failed test could replay another failure.
- The problem matchers of tasks read tests that do not compile.
- A `blood` on `PATH` that does not work no longer hides a working one.
- Moving or deleting a source folder with a dot in its name updates the errors at once.
- Enter inside a closure or after a match arm indents the next line, calls with a trailing closure have the colour of a function, and `// region` can be folded while the language server runs.

## [0.2.0] - 2026-12-23

Everything here uses the Blood compiler that you have installed, version 0.0.19 or newer.

### Added

- Types of local variables on hover, and inlay hints for types that the code does not name.
- Go to definition for fields, enum variants and the standard library, which opens as read-only files.
- Completion of members, enum variants and names, signature help, and find references.
- Quick fixes for common compiler errors and lint findings, "fix all" for lint findings, and an action that turns off a lint rule in `blood-lint.json`.
- Errors of closed files, of `package.blood` and of `blood-lint.json` after you save a file.
- Test profiles for more seeds, fuzzing, optimised builds, guard pages and sanitizers.
- Commands on a failed test that replay it, find its smallest failing input, trace it, copy the replay command or accept new expected text.
- Settings for types, inlay hints, the number of seeds and the time for fuzzing.

### Changed

- Errors and lint findings underline the code they are about instead of a whole block, and their text no longer repeats the error code.
- Unused code and code that never runs is faded.
- Lint findings stay while the project has an error.

### Fixed

- The problem matcher of tasks now reads errors about a whole definition.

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
