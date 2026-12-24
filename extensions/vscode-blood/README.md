# Blood Lang Tools

Editor support for the [Blood](https://blood-lang.org) programming language: errors with quick fixes, types, completion, navigation, tests with simulation, lint, tasks and snippets for `.blood` files.

> This is an unofficial community extension by [r5n](https://github.com/r5n-labs). It is not affiliated with or endorsed by Anomaly, which develops Blood.

![A Blood file in VS Code: completion after a dot, an error with a quick fix that passes the failure on, the type of a variable, and a test that passes](https://raw.githubusercontent.com/r5n-labs/vscode-snippets/develop/extensions/vscode-blood/images/demo.gif)

## Install

1. Install the Blood compiler, version 0.0.20 or newer, with the [official instructions](https://github.com/anomalyco/blood#get-started). They also list the C toolchain that Blood needs on your system. The extension does not contain or download the compiler.
2. Open Quick Open (`⌘P` on macOS, `Ctrl+P` on Linux) and run:

   ```text
   ext install r5n.blood-tools
   ```

3. Open a folder that contains a `package.blood` or `workspace.blood` file, and trust the workspace when VS Code asks. To start a new project, run `blood new NAME` in a terminal.

## What works

**Without the compiler**

| Feature      | Details                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| Highlighting | Colours, brackets and comments in `.blood` files.                        |
| Colour theme | Blood Dark, with the colours of blood-lang.org. See [Colours](#colours). |
| Snippets     | See [the list](#snippets).                                               |

**With the compiler**

| Feature          | Details                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Errors           | Updated while you type for the files you have open and the code they depend on. Closed files are checked when you open a project, after a save and after changes on disk. |
| Lint             | The findings of `blood lint`, at the same moments as the errors of closed files. Unused code is faded.                                                                    |
| Quick fixes      | For common compiler errors and lint findings, and for a missing `package.lock`. A lint rule can also be turned off in `blood-lint.json`.                                  |
| Types            | Hover shows the type of a local variable. Inlay hints show types that the code does not name.                                                                             |
| Hover            | Signatures and documentation of functions, types, fields and services, also from the standard library.                                                                    |
| Go to definition | Functions, methods, types, fields and enum variants in your project and in the standard library, which opens as read-only files.                                          |
| Completion       | Members after a dot, enum variants after a leading dot, names, also in `${...}` in strings, and the keywords that fit the place.                                          |
| Signature help   | The parameters of the function you are calling.                                                                                                                           |
| Find references  | All uses of functions, types, methods, fields, enum variants and trait operations of your project.                                                                        |
| Symbols, folding | Outline, breadcrumbs, workspace symbol search and code folding.                                                                                                           |
| Test Explorer    | Finds, runs and reports the tests in your project. See [Tests and simulation](#tests-and-simulation).                                                                     |
| Tasks            | `check`, `build`, `run`, `test` and `lint`.                                                                                                                               |

Everything in the second table comes from your installed compiler: from `blood lsp`, its language server, and from its other commands.

**Nothing runs until you trust the workspace.** Before that you get highlighting and snippets only.

## What does not exist yet

- Go to definition for local variables and parameters, and rename.
- Formatting. Blood 0.0.21 has no formatter.
- Debugging.
- VS Code for the Web.

## Requirements

- VS Code 1.100 or newer.
- Blood 0.0.20 or newer. There is no upper limit: the extension is tested every day with 0.0.20 and with the latest release. With an older version you get highlighting and snippets only, and a message that says how to update.
- macOS on Apple silicon, or Linux on x86-64 or arm64.

Blood has no ready-made release for Intel Macs, so there you get highlighting and snippets only. Its release for Windows is experimental, and this extension has not been tested with it.

## Settings

| Setting                          | Default | Meaning                                                                                                                                          |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bloodTools.path`                | empty   | Absolute path of the `blood` binary. When empty, the extension looks on `PATH`, then in `~/.blood/bin`.                                          |
| `bloodTools.server.enabled`      | `true`  | Run `blood lsp` for errors while you type, symbols and folding. Types, completion, find references and quick fixes work without it.              |
| `bloodTools.types.enabled`       | `true`  | Ask the compiler for the types of variables and expressions. Hover, inlay hints and completion after a dot need this.                            |
| `bloodTools.inlayHints.enabled`  | `true`  | Show the types of variables as inlay hints.                                                                                                      |
| `bloodTools.lint.onSave`         | `true`  | Run `blood lint` for a project when you open it, when you save a Blood file and after changes on disk. It also finds the errors of closed files. |
| `bloodTools.testing.enabled`     | `true`  | Show Blood tests in the Test Explorer.                                                                                                           |
| `bloodTools.testing.seeds`       | `200`   | Seeds for each test in the profile **Run with More Seeds**.                                                                                      |
| `bloodTools.testing.fuzzSeconds` | `10`    | Seconds for each test in the profile **Fuzz**.                                                                                                   |
| `bloodTools.trace.server`        | `off`   | Log the messages exchanged with the language server: `off`, `messages` or `verbose`.                                                             |

`bloodTools.path` from a workspace has no effect until you trust that workspace.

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

When a test fails, times out or crashes for one seed or input, the message has a menu with these commands:

- **Replay This Case** runs exactly the failing case again.
- **Replay Smallest Failing Input** first makes the input as small as possible.
- **Trace This Failure** shows the calls of your project in the last 256 steps before the failure. Tests with several tasks or long loops often need more steps than Blood keeps.
- **Copy Replay Command** copies a command for the terminal.
- **Update Expected Text** accepts the new text of a test that compares text.

Blood does not support every combination. The message of the test then says why. Blood tasks and tests use the project's own store, so a check in a terminal can interrupt a test run; the extension then starts the interrupted tests again once.

## Commands

| Command                                      | Use it to                                        |
| -------------------------------------------- | ------------------------------------------------ |
| `Blood Lang Tools: Restart Language Servers` | Start again after a problem or a Blood update.   |
| `Blood Lang Tools: Show Output`              | See what the extension runs and what went wrong. |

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

`command` is `check`, `build`, `run`, `test` or `lint`. `args` and `root` are optional. A relative `root` starts at the workspace folder.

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

**There are no diagnostics, symbols or tests.** Blood needs a `package.blood` or `workspace.blood` file in the folder of the file or in a folder above it. A single file without one gets highlighting and snippets, and a `run` task if it has a `main` function. Create a project with `blood new NAME`. A syntax error in one file can also hide the tests and lint findings of the whole project until you fix it. A new file gets diagnostics after you save it for the first time.

**The project pins another Blood version.** Blood 0.0.20 refuses a project whose manifest has a `toolchain` entry older than 0.0.20. The extension marks the entry and offers to change it; it never edits the manifest by itself. For a newer version, `blood` normally downloads the compiler, which is over 100 MB. The extension does that only when you accept its offer, but a task that you start works like `blood` in a terminal and downloads the version without asking.

**Results appear twice.** Another Blood extension is probably installed. Disable one of them. Two extensions can also compete for the highlighting of `.blood` files.

**A type, hint or completion is missing.** Types keep working while other code is unfinished. They can be missing below an open bracket or quote in the same function, and in a function whose own signature has an unknown type. The first question after you open a project takes a few seconds. When a search for references takes long, the list appears early and a message offers to continue. Another message says how many places could not be checked because of an error in the code.

**The extension takes up disk space.** Lint and types keep their own compiler caches, so that they do not interrupt your tests and checks. They can reach tens of megabytes for each project and are in the storage folder that VS Code has for the workspace. Types also need a copy of the Blood files, the lock file and the fetched packages there. Other files of your project are never copied, and the copy is removed when the extension stops. The index of the standard library takes about 13 MB for each Blood version.

**The language server is slow or uses a lot of memory.** In large projects a check can take several seconds. The server always gets the newest text only, so errors do not fall further behind while you type. **Blood Lang Tools: Restart Language Servers** frees its memory. You can also turn off `bloodTools.server.enabled`; errors then appear after a save.

For anything else, run **Blood Lang Tools: Show Output** and open an [issue](https://github.com/r5n-labs/vscode-snippets/issues). Report compiler problems to the [Blood project](https://github.com/anomalyco/blood/issues).

## Licence and credits

This extension is available under the [MIT licence](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/LICENSE). Changes are listed in the [changelog](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/CHANGELOG.md).

The highlighting grammar comes from the [Blood repository](https://github.com/anomalyco/blood/tree/dev/editors/textmate), copyright 2026 Anomaly, MIT licence. See the [third-party notices](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/THIRD_PARTY_NOTICES.md).
