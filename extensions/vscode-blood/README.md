# Blood Lang Tools

Editor support for the [Blood](https://blood-lang.org) programming language: errors with quick fixes, types, completion, navigation, rename, debugging, tests with simulation, lint, tasks and snippets for `.blood` files.

> This is an unofficial community extension by [r5n](https://github.com/r5n-labs). It is not affiliated with or endorsed by Anomaly, which develops Blood.

![A Blood file in VS Code: completion after a dot, an error with a quick fix that passes the failure on, the type of a variable, and a test that passes](https://raw.githubusercontent.com/r5n-labs/vscode-extensions/develop/extensions/vscode-blood/images/demo.gif)

## Install

1. Install the Blood compiler, version 0.0.20 or newer, with the [official instructions](https://github.com/anomalyco/blood#get-started). They also list the C toolchain that Blood needs on your system. For Windows, see [Windows](#windows). The extension does not contain or download the compiler.
2. Open Quick Open (`⌘P` on macOS, `Ctrl+P` elsewhere) and run:

   ```text
   ext install r5n.blood-tools
   ```

3. Open a folder that contains a `package.blood` or `workspace.blood` file, and trust the workspace when VS Code asks. To start a new project, run **Blood Lang Tools: New Project** from the Command Palette. The walkthrough **Get Started with Blood** leads from the installation to the first test.

## What works

**Without the compiler**

| Feature       | Details                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Highlighting  | Colours, brackets and comments in `.blood` files, and colours in the Blood code blocks of Markdown files. |
| Colour theme  | Blood Dark, with the colours of blood-lang.org. See [Colours](#colours).                                  |
| Snippets      | See [the list](#snippets).                                                                                |
| New files     | An empty `.blood` file gets the `namespace` line that the other files of its folder share.                |
| Lint settings | Completion, descriptions and warnings for misspelt keys in `blood-lint.json`.                             |

**With the compiler**

| Feature            | Details                                                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Errors             | Updated while you type for the files you have open and the code they depend on. Closed files are checked when you open a project, after a save and after changes on disk.                                               |
| Lint               | The findings of `blood lint`, at the same moments as the errors of closed files. Unused code is faded.                                                                                                                  |
| Quick fixes        | For common compiler errors and lint findings. They also write missing `match` arms, operations and fields, replace old syntax, and turn off a lint rule in `blood-lint.json`.                                           |
| Error codes        | The code of an error is a link to the compiler's explanation.                                                                                                                                                           |
| Pass on to callers | Adds a missing `needs` or `fails` to all callers. See [Changes in the whole project](#changes-in-the-whole-project).                                                                                                    |
| Types              | Hover shows the type of a local variable. Inlay hints show types that the code does not name.                                                                                                                           |
| Hover              | Signatures and documentation of functions, types, fields and services, also from the standard library.                                                                                                                  |
| Go to definition   | Functions, methods, types, fields, enum variants, variables and parameters in your project and in the standard library, which opens as read-only files.                                                                 |
| Implementations    | From a trait to its `impl` blocks and derives, from a service to its layers, and from one operation to its functions.                                                                                                   |
| Go to type         | From a variable, field, call or constant to the declaration of its type.                                                                                                                                                |
| Rename             | Checked by the compiler before anything changes. See [Changes in the whole project](#changes-in-the-whole-project).                                                                                                     |
| Completion         | Members after a dot, enum variants after a leading dot, names, also in `${...}` in strings, and the keywords that fit the place.                                                                                        |
| Signature help     | The parameters of the function you are calling.                                                                                                                                                                         |
| Find references    | All uses of functions, types, methods, fields, enum variants and trait operations of your project, and of variables and parameters. On a variable, the editor marks only its own places, not others with the same name. |
| Symbols, folding   | Outline, breadcrumbs, workspace symbol search and code folding.                                                                                                                                                         |
| Test Explorer      | Finds, runs and reports the tests in your project. See [Tests and simulation](#tests-and-simulation).                                                                                                                   |
| Run button         | In the editor title and above every `main` that Blood can start. Click it again to start the program anew.                                                                                                              |
| Debugging          | Breakpoints, stepping, the call stack and variables, in programs and in tests. See [Debugging](#debugging).                                                                                                             |
| Packages           | Completion, hover and repairs for manifests. See [Packages](#packages).                                                                                                                                                 |
| Tasks              | `check`, `build`, `run`, `test`, `lint`, `lint --fix` and `bench`.                                                                                                                                                      |

Everything in the second table comes from your installed compiler: from `blood lsp`, its language server, and from its other commands.

**Nothing runs until you trust the workspace.** Before that you get highlighting and snippets only.

## What does not exist yet

- Formatting. Blood 0.0.23 has no formatter.
- Debugging of single files without a package.
- VS Code for the Web.

## Requirements

- VS Code 1.100 or newer.
- Blood 0.0.20 or newer. There is no upper limit: the extension is tested every day with 0.0.20 and with the latest release. With an older version you get highlighting and snippets only, and a message that says how to update.
- macOS on Apple silicon, or Linux on x86-64 or arm64. Windows on x86-64 is experimental.

Blood has no ready-made release for Intel Macs and for Windows on arm64, so there you get highlighting and snippets only.

### Windows

Blood 0.0.21 is the first version with a release for Windows, and Blood calls it experimental.

The tests of the extension also run on Windows, each day and with the latest Blood, in a real VS Code. They cover the language server, hover, completion, references, rename, quick fixes, tasks, the Run button, lint on save, and running tests. Some tests run on macOS and Linux only, such as those of creating a project, of package commands and of preparing a debug session. Nobody has tested the extension on Windows by hand yet.

Breakpoints do not work on Windows. Blood 0.0.23 does not tell a debugger there which line a piece of the program belongs to. The `lldb-dap.exe` of LLVM also starts only with the version of Python that LLVM was built with, such as Python 3.10 for LLVM 20.

- Install Blood with its [guide for Windows](https://github.com/anomalyco/blood/blob/HEAD/docs/windows-bootstrap.md#install-it). It also needs LLVM and the Visual Studio Build Tools.
- The extension looks for `blood.exe` on `PATH`, then in `%LOCALAPPDATA%\Programs\Blood\bin`. `bloodTools.path` must name a program, not a script such as `blood.cmd`.
- Blood cannot update itself on Windows, nor install the version that a project pins. Run its installer again.
- Windows does not rename or delete a folder while a program runs in it, such as a terminal or a test. The language server runs elsewhere, unless the project pins another version of Blood than the installed one.

## Settings

| Setting                          | Default | Meaning                                                                                                                                                                                                                                                    |
| -------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bloodTools.path`                | empty   | Absolute path of the `blood` binary. When empty, the extension looks on `PATH`, then in the installer's folder.                                                                                                                                            |
| `bloodTools.server.enabled`      | `true`  | Run `blood lsp` for errors while you type, symbols and folding. Types, completion, find references, rename and quick fixes work without it. Errors then appear after a save if `bloodTools.lint.onSave` is on, except for syntax errors and unknown names. |
| `bloodTools.types.enabled`       | `true`  | Ask the compiler for the types of variables and expressions. Hover, inlay hints, go to type and completion after a dot need this.                                                                                                                          |
| `bloodTools.inlayHints.enabled`  | `true`  | Show the types of variables as inlay hints.                                                                                                                                                                                                                |
| `bloodTools.lint.onSave`         | `true`  | Run `blood lint` for a project when you open it, when you save a Blood file, after changes on disk and after a failed task in a project below the opened folder. It also finds the errors of closed files.                                                 |
| `bloodTools.testing.enabled`     | `true`  | Show Blood tests in the Test Explorer.                                                                                                                                                                                                                     |
| `bloodTools.testing.seeds`       | `200`   | Seeds for each test in the profile **Run with More Seeds**.                                                                                                                                                                                                |
| `bloodTools.testing.fuzzSeconds` | `10`    | Seconds for each test in the profile **Fuzz**.                                                                                                                                                                                                             |
| `bloodTools.trace.server`        | `off`   | Log the messages exchanged with the language server: `off`, `messages` or `verbose`.                                                                                                                                                                       |

`bloodTools.path` from a workspace has no effect until you trust that workspace.

## Changes in the whole project

**Rename Symbol** (F2) works for functions, types, constants, fields, variants, traits, services, layers, the operations of traits and services, and for variables and parameters. Blood checks each rename in a private copy of the project. You get the edit only if the copy compiles and still means the same, and otherwise the reason. This can take ten seconds or more. To stop it, choose **Cancel** in the notification that appears after a second.

- The project must have no errors, because an error can hide a place that uses the name.
- Comments and plain text keep the old name. Names in `${...}` change too.
- Rename an operation where its trait or service declares it.
- Blood does not check the `entry` in `package.blood`. Write a new name there first.
- Fields inside a variant cannot be renamed.
- A variable gets a new name in its own function only, and the name must start with a small letter. On a word that names a field too, as in `Line { count }`, you rename the field. Parameters of a layer, and of an operation without a body, cannot be renamed.

**Pass … on to all callers** is a quick fix for a missing `needs` or an unhandled failure, and an action in those clauses of a function. It changes the callers level by level and shows the result as one change to review. It stops at `main`, tests, layers, implementations and calls inside a `try`, and says why.

## Debugging

![A variable gets a new name in every place, and a breakpoint stops the program where the variable shows its value](https://raw.githubusercontent.com/r5n-labs/vscode-extensions/develop/extensions/vscode-blood/images/debug.gif)

Set breakpoints and press F5. Without a `launch.json`, this starts the `main` function of the open file, then the `entry` of its package, or asks you. When the program traps, for example at an index out of range, the debugger stops at that line. On macOS, a trap in a process that the program has forked ends that process with a signal while you debug.

You see the values of variables if Blood describes them to the debugger. Blood 0.0.20 describes none. Blood 0.0.21 to 0.0.23 describe numbers, truth values and structs, but not every variable: enums, for example, are missing. A list shows its length and address, and a text only its address. This works with the LLDB of Xcode. The LLDB 21 of Linux shows no variables of a program that Blood 0.0.22 built.

To debug a test, right-click its icon beside the line and choose **Debug Test**, or use the debug button in the Testing view. The debugger stops at your breakpoints and where an `assert` fails. Blood builds only functions for a debugger, so the extension builds the test as a function in a private copy of the project. This has some limits:

- You debug one test at a time.
- A test with a `seed: u64`, and a `std.Tape` after it, runs with one input: that of its last failure, or the seed 0. The extension forgets failures when the window reloads, so run the test again first. A `prop`, or a test with other generated parameters, cannot be debugged.
- A test that provides a part of the real system, such as `std.sys.SystemFs` or `std.sys.Host`, or functions of C, cannot be debugged. Blood allows that only in a test and in `main`.
- A test that runs tasks on fibers or on `std.tasks.SimClock` cannot be debugged, because only the virtual machine of `blood test` has them.
- The copy has only Blood files, the lock file and the fetched packages. No test of a package with C files or libraries of its own can be debugged.
- An error that leaves the test with `?` does not stop the debugger. The Debug Console shows it.
- If you stop the debugger before the test ends, the test has no result. The same applies if the test rejects its input with `assume`.

Debugging needs `lldb-dap`. On macOS it comes with Xcode or its Command Line Tools (`xcode-select --install`), on Linux with LLDB 18 or newer. For Windows, see [Windows](#windows). Without it, the extension uses [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb) if that is installed.

A configuration in `launch.json` can name the program and its input:

```json
{
  "type": "blood",
  "request": "launch",
  "name": "Debug app",
  "entry": "app.main",
  "root": "${workspaceFolder}/packages/app",
  "args": ["--verbose"],
  "env": { "LEVEL": "debug" }
}
```

`cwd` sets the folder in which the program runs. The output appears in the Debug Console, and the program cannot read from the keyboard. With CodeLLDB, stop and start the program after a change; Restart does not build it again.

`initCommands` lists LLDB commands to run before the program is loaded. On Linux, the extension turns off the lookup of debug symbols on the network, because it can delay the start by more than a minute. To turn it on again, add `"settings set symbols.enable-external-lookup true"` to the list.

## Packages

In `package.blood` and `workspace.blood`, completion offers fields, capabilities, sources, package names and member folders. Hover explains them, and says for a package what it may use and what needs it.

When Blood refuses a project because of its packages, a quick fix runs `blood pkg lock`, `fetch` or `update`. For a name such as `csv.parse`, another one adds Blood's own package `csv`. These commands can download packages, so they run only after a click. If a package asks for more than your manifests allow, you see what it asks for and decide.

## Tests and simulation

The Test Explorer has a profile for each way in which Blood can run a test. Open the menu next to the run button to choose one:

| Profile              | What it does                                                                         |
| -------------------- | ------------------------------------------------------------------------------------ |
| Run                  | Runs the tests once, as `blood test` does.                                           |
| Run with More Seeds  | Tries tests that depend on a seed with many seeds, 200 by default.                   |
| Fuzz                 | Searches for an input that makes the test fail, for 10 seconds per test by default.  |
| Run Optimised        | Runs the tests with `--release`.                                                     |
| Run with Guard Pages | Finds reads and writes outside of allocated memory.                                  |
| Run with …Sanitizer  | Runs the tests with AddressSanitizer, ThreadSanitizer or UndefinedBehaviorSanitizer. |

A run saves your open Blood files first, unless you turned off `testing.saveBeforeTest`.

**Tests on save:** click the eye in the Test Explorer, or beside a test, file or project, to turn on continuous run for the profile Run. Each save then runs those of the chosen tests whose result it can change. Blood decides that: it compares everything that a test reaches, and its time limit, so a new comment runs nothing. If it cannot tell, for example because of a syntax error, all of the chosen tests of the project run. A new save stops the run of the one before. Nothing runs while another Blood file of the project is unsaved. A test that reads other files does not notice when only those change.

**Run Tests That Reach This**, in the menu of the editor, runs every test that uses the function, type, constant or `impl` at the cursor, also through other functions.

When a test fails, times out or crashes for one seed or input, the message has a menu with these commands:

- **Replay This Case** runs exactly the failing case again.
- **Replay Smallest Failing Input** first makes the input as small as possible.
- **Trace This Failure** shows the calls of your project in the last 256 steps before the failure. Tests with several tasks or long loops often need more steps than Blood keeps.
- **Copy Replay Command** copies a command for the terminal.
- **Update Expected Text** accepts the new text of a test that compares text.

Blood does not support every combination. The message of the test then says why. Blood tasks and tests use the project's own store, so a check in a terminal can interrupt a test run; the extension then starts the interrupted tests again once.

## Commands

| Command                                      | Use it to                                                        |
| -------------------------------------------- | ---------------------------------------------------------------- |
| `Blood Lang Tools: Restart Language Servers` | Start again after a problem or a Blood update.                   |
| `Blood Lang Tools: Show Output`              | See what the extension runs and what went wrong.                 |
| `Blood Lang Tools: New Project`              | Create a package, a library or a workspace and open it.          |
| `Blood Lang Tools: Open Guide`               | Read the guide of your Blood version, by topic.                  |
| `Blood Lang Tools: Explain Error Code`       | See when an error appears and how to fix it.                     |
| `Blood: Run`                                 | Run the program of the open file, or the `entry` of its package. |
| `Blood: Run Tests That Reach This`           | Run the tests that use the code at the cursor.                   |

## Tasks

Run **Tasks: Run Task** and choose **blood**, or add a task to `.vscode/tasks.json`:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "type": "blood",
      "command": "test",
      "args": ["--release"],
      "root": "packages/app"
    }
  ]
}
```

`command` is `check`, `build`, `run`, `test`, `lint` or `bench`. `args` and `root` are optional. A relative `root` starts at the workspace folder.

## Colours

**Blood Dark** gives the editor the colours of the code on [blood-lang.org](https://blood-lang.org). Run **Preferences: Color Theme** and choose it. The extension never changes your theme by itself.

To keep your own dark theme and use these colours in `.blood` files only, add this to your `settings.json`:

<details>
<summary>Settings for your own theme</summary>

```json
{
  "editor.tokenColorCustomizations": {
    "textMateRules": [
      {
        "scope": [
          "keyword.operator.blood",
          "punctuation.brackets.curly.blood",
          "punctuation.brackets.round.blood",
          "punctuation.brackets.square.blood",
          "punctuation.section.embedded.begin.blood",
          "punctuation.section.embedded.end.blood",
          "punctuation.separator.blood"
        ],
        "settings": {
          "foreground": "#686868"
        }
      },
      {
        "scope": [
          "comment.line.documentation.blood",
          "comment.line.double-slash.blood",
          "comment.line.number-sign.blood"
        ],
        "settings": {
          "foreground": "#8a8a8a",
          "fontStyle": "italic"
        }
      },
      {
        "scope": [
          "entity.name.type.blood",
          "support.type.primitive.blood",
          "variable.other.constant.blood",
          "variable.other.enummember.blood"
        ],
        "settings": {
          "foreground": "#a8a195"
        }
      },
      {
        "scope": [
          "constant.character.blood",
          "constant.character.escape.blood",
          "constant.numeric.blood",
          "string.quoted.double.blood",
          "string.quoted.double.raw.blood",
          "string.quoted.triple.blood"
        ],
        "settings": {
          "foreground": "#d1bc8c"
        }
      },
      {
        "scope": [
          "constant.language.blood",
          "keyword.control.blood",
          "keyword.other.blood",
          "storage.modifier.blood",
          "storage.type.blood",
          "variable.language.blood"
        ],
        "settings": {
          "foreground": "#dc1f3a"
        }
      },
      {
        "scope": [
          "keyword.operator.propagation.blood",
          "meta.embedded.line.blood",
          "storage.type.string.blood",
          "variable.interpolation.blood",
          "variable.other.blood"
        ],
        "settings": {
          "foreground": "#e3e1dd"
        }
      },
      {
        "scope": [
          "entity.name.attribute.blood",
          "entity.name.function.blood",
          "punctuation.definition.annotation.blood"
        ],
        "settings": {
          "foreground": "#ffffff"
        }
      }
    ]
  },
  "[blood]": {
    "editor.bracketPairColorization.enabled": false
  }
}
```

</details>

## Snippets

| Prefix    | Inserts                                   |
| --------- | ----------------------------------------- |
| `ns`      | Namespace                                 |
| `main`    | `main` that writes to standard output     |
| `fn`      | Function                                  |
| `fnx`     | Function with `needs` and `fails`         |
| `test`    | Test                                      |
| `testp`   | Test with a `provide` block               |
| `prop`    | Test on generated values, once per seed   |
| `struct`  | Struct                                    |
| `enum`    | Enum                                      |
| `@derive` | Generated trait implementations           |
| `trait`   | Trait                                     |
| `impl`    | Trait implementation                      |
| `service` | Service                                   |
| `layer`   | Layer that implements a service           |
| `match`   | `match` on an `Option`                    |
| `ifis`    | `if value is .Some(item)`                 |
| `letelse` | `let .Some(item) = value else { return }` |
| `for`     | Loop over a list                          |
| `fori`    | Loop over a range                         |
| `while`   | `while` loop                              |
| `comp`    | List comprehension                        |
| `try`     | `try` with `catch`                        |
| `scope`   | Two forked tasks, joined                  |
| `race`    | First result of several tasks             |
| `pkg`     | Contents of `package.blood`               |
| `ws`      | Contents of `workspace.blood`             |

## Troubleshooting

**Blood is not found.** Run `blood --version` in a terminal. If that works but the extension does not find it, set `bloodTools.path` to the absolute path printed by `command -v blood`. VS Code started from the Dock or a launcher can have a different `PATH` from your terminal. The extension notices an installation or an update when you return to the window; you can also choose **Try Again** in the language status, next to the language name in the status bar.

**There are no diagnostics, symbols or tests.** Blood needs a `package.blood` or `workspace.blood` file in the folder of the file or in a folder above it. A single file without one gets highlighting and snippets, and a `run` task if it has a `main` function. Create a project with **Blood Lang Tools: New Project**. A syntax error in one file can also hide the tests and lint findings of the whole project until you fix it. A new file gets diagnostics after you save it for the first time.

**The project pins another Blood version.** Blood refuses a project whose manifest has a `toolchain` entry that is too old: older than 0.0.23 for Blood 0.0.23, and older than 0.0.20 for the versions before it. The extension marks the entry and offers to change it; it never edits the manifest by itself. If the project needs a version that is not installed, the extension offers to download the compiler, which is over 100 MB. A task that you start works like `blood` in a terminal: Blood 0.0.23 asks before it downloads the version, and older versions download it without asking.

Until the version is right, tests, lint and other features stay off. With Blood 0.0.23 you still see the errors in your code, but they come from the installed version, not from the one that the project names.

**There is no Run button above a `main`.** Blood starts only a public `main` without parameters that returns nothing or `u8`. If the package names an `entry`, Blood before 0.0.22 refuses its other `main` functions that use a service.

**Rename is refused.** The message says why. The most common reason is an error somewhere in the project.

**Results appear twice.** Another Blood extension is probably installed. Disable one of them. Two extensions can also compete for the highlighting of `.blood` files.

**A type, hint or completion is missing.** Types keep working while other code is unfinished. They can be missing below an open bracket or quote in the same function, and in a function whose own signature has an unknown type. The first question after you open a project takes a few seconds. When a search for references takes long, the list appears early and a message offers to continue. Another message says how many places could not be checked because of an error in the code.

**The extension takes up disk space.** Lint and types keep their own compiler caches, so that they do not interrupt your tests and checks. They can reach tens of megabytes for each project and are in the storage folder that VS Code has for the workspace. Types, find references, rename and passing on to callers also need copies of the Blood files, the lock file and the fetched packages there. Other files of your project are never copied, and the copies are removed when the extension stops. Debug builds go there too. The index of the standard library takes about 13 MB for each Blood version.

**The language server is slow or uses a lot of memory.** In large projects a check can take several seconds. The server always gets the newest text only, so errors do not fall further behind while you type. **Blood Lang Tools: Restart Language Servers** frees its memory. You can also turn off `bloodTools.server.enabled`; errors then appear after a save, except for syntax errors and unknown names.

For anything else, run **Blood Lang Tools: Show Output** and open an [issue](https://github.com/r5n-labs/vscode-extensions/issues). Report compiler problems to the [Blood project](https://github.com/anomalyco/blood/issues).

## Licence and credits

This extension is available under the [MIT licence](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-blood/LICENSE). Changes are listed in the [changelog](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-blood/CHANGELOG.md).

The highlighting grammar comes from the [Blood repository](https://github.com/anomalyco/blood/tree/dev/editors/textmate), copyright 2026 Anomaly, MIT licence. See the [third-party notices](https://github.com/r5n-labs/vscode-extensions/blob/develop/extensions/vscode-blood/THIRD_PARTY_NOTICES.md).
