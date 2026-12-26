# Changelog

All notable changes to Blood Lang Tools are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.4.2] - 2026-12-25

This version is made for Blood 0.0.23 and still works with Blood 0.0.20 to 0.0.22.

### Added

- `blood-lint.json` knows the rules `bare_interp_access` of Blood 0.0.21 and `diverging_binary_operand` of Blood 0.0.23.

### Changed

- Blood 0.0.23 refuses projects that pin an older version, but its language server starts all the same. The extension then shows the errors in your code, marks the pin, and offers to change it or to install the missing version.
- The quick fix **Add `@derive(Copy)`** is no longer the preferred one with Blood 0.0.23, which leaves the choice to you.

### Fixed

- With Blood 0.0.23, completion, hover and go to definition find the names of fetched packages again. Blood now keeps these packages in one cache for all projects.
- The names of fetched packages are up to date after `blood pkg lock`, without a change to a source file.
- Opening a source file of a fetched package from that cache no longer looks for its tests or runs lint there.

## [0.4.1] - 2026-12-25

### Fixed

- F5 starts your program again after you have debugged one of its tests. In 0.4.0 it could start an older copy, or fail to build.
- A debugged test runs with the generated input of its last failure, not only with its seed, and the output names that input.
- **Stop**, **Restart** and **Cancel** end a debugged test without a wrong result, and **Cancel** also works while the test is waiting for a build.
- Breakpoints, lines, columns and names in messages stay right for tests with a long head and for code in other test files.
- A test that a debugger cannot run as it is, for example on fibers or with the real system, is refused with the reason. See [Debugging](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-blood/README.md#debugging).
- CodeLLDB reports the result of a debugged test too.
- Go to definition works on variables and parameters in the files of the standard library.
- Go to definition, references, highlights and rename keep the variables of closures, conditions, lists and match arms apart from others with their name.
- The compiler errors of a failed task also appear when its project is below the opened folder and VS Code does not find the files in time. This needs `bloodTools.lint.onSave`.

## [0.4.0] - 2026-12-25

### Added

- Tests can be debugged: right-click the icon beside a test and choose **Debug Test**. The debugger stops at breakpoints and where an `assert` fails. A test that failed for a seed runs with that seed. See [Debugging](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-blood/README.md#debugging) for the limits.
- **Find All References** works for local variables and parameters, and the editor marks only the places of the variable at the cursor, not others with the same name.
- Go to definition works for local variables and parameters with Blood 0.0.20 too. Newer versions of Blood know them already.
- Tasks `bench`, which runs the benchmarks of a project, and `lint --fix`, which repairs what `blood lint` can repair.

## [0.3.2] - 2026-12-24

### Fixed

- On Linux, debugging starts at once. LLDB asked a server for debug symbols first, which took from a few seconds to more than a minute. To turn the lookup on again, set `"initCommands": ["settings set symbols.enable-external-lookup true"]` in `launch.json`.

## [0.3.1] - 2026-12-24

This version is made for Blood 0.0.22 and still works with Blood 0.0.20 and 0.0.21.

### Changed

- With Blood 0.0.22, the Run button appears above every public `main` without parameters, also when the main function uses services and the package names another `entry`.
- Errors about private fields, private variants and `linear` types have clear messages.
- The tests of the extension also pass on Windows. Breakpoints do not work there yet. See the README.

### Fixed

- Completion no longer offers private fields, functions and variants where Blood rejects them. Since Blood 0.0.22, only the same package can read private fields.
- The quick fix for missing `match` arms writes one `_` arm for variants that the file cannot name. The one for missing fields no longer appears for types that the file cannot build.
- Hover and go to definition also answer while the language server starts.
- On Linux, the call stack shows the names of functions in programs that Blood 0.0.22 built.
- On Windows, a project folder can be moved or deleted while its language server runs, and a task whose `root` has a capital drive letter reports its errors.

## [0.3.0] - 2026-12-24

### Added

- Rename Symbol for functions, types, constants, fields, variants, traits, services, layers and operations. Blood checks each rename in a private copy of the project first.
- Rename Symbol for variables and parameters. Blood confirms that every place still means the same variable, and otherwise the name stays.
- Tests on save: turn on continuous run for the profile Run, and each save runs the tests whose result it can change.
- Debugging with breakpoints, stepping and the call stack, through `lldb-dap` or CodeLLDB. With Blood 0.0.21 you also see the values of many variables.
- A Run button in the editor title and above every `main` that Blood can start, also in single files.
- Run Tests That Reach This, which runs every test that uses the code at the cursor.
- Go to Implementations for traits, services and their operations, and Go to Type Definition.
- An action that passes a missing `needs` or `fails` on to all callers and shows one change to review.
- Quick fixes that write missing `match` arms, operations and fields, give a number its type, replace old syntax and correct misspelt fields.
- Completion and hover in `package.blood` and `workspace.blood`, and quick fixes that lock, fetch, update or add packages.
- Completion, descriptions and warnings for `blood-lint.json`.
- Commands that create a project, open the guide of your Blood version and explain an error code, and a walkthrough for the first steps.
- Colours for Blood code blocks in Markdown files.
- A new empty `.blood` file gets the `namespace` line that its folder shares.
- First, untested support for the experimental release of Blood for Windows on x86-64. See the README for its limits.

### Changed

- The code of an error is a link to the compiler's explanation.
- A number without a type has a clearer message.
- Without the language server, the errors that appear after a save have almost all quick fixes.
- Directly after an installation or an update of Blood, completion, hover, signature help and go to definition no longer wait for the index of the standard library when they need only names of your project. A list gets the names of the library as soon as they are there.
- The quick fix for `package.lock` runs in a notification that can cancel it, instead of a task, and asks before a package gets more rights.

### Fixed

- Completion after a dot lists the operations of a `pub impl`.
- The hover of a public field no longer writes `pub` in the middle of its name.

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
