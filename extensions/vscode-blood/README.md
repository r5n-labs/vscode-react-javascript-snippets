# Blood Lang Tools

Editor support for the [Blood](https://blood-lang.org) programming language: highlighting, diagnostics, Test Explorer, tasks, lint and snippets for `.blood` files.

> This is an unofficial community extension by [r5n](https://github.com/r5n-labs). It is not affiliated with or endorsed by Anomaly, which develops Blood.

## Install

1. Open Quick Open (`⌘P` on macOS, `Ctrl+P` on Linux and Windows) and run:

   ```text
   ext install r5n.blood-tools
   ```

2. Install the Blood compiler with the [official instructions](https://github.com/anomalyco/blood#get-started). The extension does not contain or download it.
3. Open a folder that contains a `package.blood` or `workspace.blood` file, and trust the workspace when VS Code asks.

## What works

| Feature          | Details                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| Highlighting     | Works without the compiler.                                                             |
| Colour theme     | Blood Dark, with the colours of blood-lang.org. See [Colours](#colours).                |
| Snippets         | Works without the compiler. See [the list](#snippets).                                  |
| Diagnostics      | Errors for the files you have open and the code they depend on, updated while you type. |
| Hover            | Signatures of functions, types and services.                                            |
| Go to definition | Functions, methods and struct literals in your project.                                 |
| Symbols, folding | Outline, breadcrumbs, workspace symbol search and code folding.                         |
| Test Explorer    | Finds, runs and reports the tests in your project.                                      |
| Tasks            | `check`, `build`, `run`, `test` and `lint`.                                             |
| Lint on save     | Shows the findings of `blood lint` as problems.                                         |

Diagnostics, hover, go to definition, symbols and folding come from `blood lsp`, the language server inside your installed compiler.

**Nothing runs until you trust the workspace.** Before that you get highlighting and snippets only.

## What does not exist yet

- Completion, find references, rename and formatting. Blood 0.0.19 has no support for them.
- Debugging.
- Go to definition for local variables, parameters, fields and the standard library.
- VS Code for the Web.

## Requirements

- VS Code 1.100 or newer.
- Blood 0.0.19 or newer.
- macOS on Apple silicon, or Linux on x86-64 or arm64.

Blood has no ready-made release for Windows or Intel Macs. On those computers you get highlighting and snippets only.

## Settings

| Setting                      | Default | Meaning                                                                                                 |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `bloodTools.path`            | empty   | Absolute path of the `blood` binary. When empty, the extension looks on `PATH`, then in `~/.blood/bin`. |
| `bloodTools.server.enabled`  | `true`  | Run `blood lsp` for diagnostics, hover, go to definition, symbols and folding.                          |
| `bloodTools.lint.onSave`     | `true`  | Run `blood lint` for the project when you save a Blood file.                                            |
| `bloodTools.testing.enabled` | `true`  | Show Blood tests in the Test Explorer.                                                                  |
| `bloodTools.trace.server`    | `off`   | Log the messages exchanged with the language server: `off`, `messages` or `verbose`.                    |

`bloodTools.path` from a workspace has no effect until you trust that workspace.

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

**Blood is not found.** Run `blood --version` in a terminal. If that works but the extension does not find it, set `bloodTools.path` to the absolute path printed by `command -v blood`. VS Code started from the Dock or a launcher can have a different `PATH` from your terminal.

**There are no diagnostics, symbols or tests.** Blood needs a `package.blood` or `workspace.blood` file in the folder of the file or in a folder above it. A single file without one gets highlighting and snippets, and a `run` task if it has a `main` function. Create a project with `blood new NAME`. A syntax error in one file can also hide the tests and lint findings of the whole project until you fix it. A new file gets diagnostics after you save it for the first time.

**The project pins another Blood version.** When a manifest has a `toolchain` entry, `blood` normally downloads that version by itself, which is over 100 MB. The language server, the Test Explorer and lint on save never do this; they stay off until the version is installed. Accept the offer to install it, or run `blood toolchain install VERSION`, and then run **Blood Lang Tools: Restart Language Servers**. A task that you start works like `blood` in a terminal and downloads the version without asking.

**Results appear twice.** Another Blood extension is probably installed. Disable one of them, or turn off `bloodTools.server.enabled`. Two extensions can also compete for the highlighting of `.blood` files.

**The extension takes up disk space.** Lint on save keeps its own compiler cache, so that it does not interrupt your tests and checks. It can reach tens of megabytes for each project and is in the storage folder that VS Code has for the workspace. Turn off `bloodTools.lint.onSave` if you do not want it.

**The language server is slow or uses a lot of memory.** In Blood 0.0.19 an edit can take several seconds in files that use the standard library, and memory grows as you edit. In very large workspaces it can reach several gigabytes. **Blood Lang Tools: Restart Language Servers** frees the memory. You can also turn off `bloodTools.server.enabled` and use the `check` task. The Blood developers have merged improvements that are not part of 0.0.19.

For anything else, run **Blood Lang Tools: Show Output** and open an [issue](https://github.com/r5n-labs/vscode-snippets/issues). Report compiler problems to the [Blood project](https://github.com/anomalyco/blood/issues).

## Licence and credits

This extension is available under the [MIT licence](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/LICENSE). Changes are listed in the [changelog](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/CHANGELOG.md).

The highlighting grammar comes from the [Blood repository](https://github.com/anomalyco/blood/tree/dev/editors/textmate), copyright 2026 Anomaly, MIT licence. See the [third-party notices](https://github.com/r5n-labs/vscode-snippets/blob/develop/extensions/vscode-blood/THIRD_PARTY_NOTICES.md).
