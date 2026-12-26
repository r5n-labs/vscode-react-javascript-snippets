# Contributing

Open a pull request against `develop`. CI runs the checks below and the integration tests on every push.

## Repository layout

| Path                         | Contents                                                           |
| ---------------------------- | ------------------------------------------------------------------ |
| `extensions/vscode-snippets` | ES JS Snippets for VS Code                                         |
| `extensions/vscode-blood`    | Blood Lang Tools for VS Code                                       |
| `packages/snippets`          | Snippet sources and the compiler that turns them into editor files |
| `scripts`                    | Tools shared by the extensions                                     |

## Development

You need [Bun](https://bun.sh) 1.5 or newer.

```shell
git clone https://github.com/r5n-labs/vscode-extensions
cd vscode-extensions
bun install
bun run audit           # high-severity dependency audit
bun run typescript      # type-check every package
bun run lint            # oxlint + oxfmt checks
bun test                # unit tests
bun run compile         # build every extension into its lib folder
```

Press `F5` in VS Code and pick an extension to try a local build.

`bun run test:vscode vscode-blood` packages an extension, unpacks the VSIX outside the repository and runs its integration tests in a real VS Code. Add a version such as `1.100.0` to test an older editor. The Blood tests need the [`blood` compiler](https://github.com/anomalyco/blood#get-started). On GitHub they also run on Windows, where a failure informs but does not block.

### Adding a snippet

Snippets live in `packages/snippets/src/sourceSnippets`. Write them with single quotes and with semicolons at the end of statements; the compiler removes or changes both to match the settings. Take tab stops and names from `Placeholders`, then run `bun run generate` and add the prefix to `extensions/vscode-snippets/docs/Snippets.md`.

## Releasing (maintainers)

Each extension has its own version, tag and GitHub Release. Tags look like `vscode-blood-v0.1.1`; the older `v5.x.y` tags belong to ES JS Snippets.

1. Set the new version in the `package.json` and the changelog of the extension, and push both to `develop`. Then run the [**Release**](https://github.com/r5n-labs/vscode-extensions/actions/workflows/release.yml) workflow there and pick the extension. The other inputs can stay as they are: `current` releases the version in `package.json`, and `both` publishes to the VS Code Marketplace and to Open VSX. The workflow can also raise the version itself, with `patch`, `minor`, `major` or an explicit version such as `5.0.5`. Marketplace versions cannot have suffixes such as `-beta`.
2. Use the **prerelease** input for the prerelease channel. Every prerelease needs its own, higher version number.
3. The workflow checks the credentials of the selected registries, runs all checks, packages one VSIX with a SHA-256 checksum, pushes the release commit and tag, publishes that file to the selected registries and creates the GitHub Release. If one registry fails, the other still gets the file. The `dry-run` target stops before anything leaves the runner.
4. Do not merge into `develop` until the run has finished. If a registry fails, start a **new** run instead of re-running jobs. Leave the version at `current`, not `patch`, and keep the other inputs the same; versions that already exist are skipped.

Both registries use trusted publishing, so there are no stored tokens. Each one has to know `r5n-labs/vscode-extensions` and `release.yml`; renaming the repository or the workflow file means updating both.

- **VS Code Marketplace** needs one [policy](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) at the [`r5n` publisher](https://marketplace.visualstudio.com/manage/publishers/r5n). It covers every extension released from here.
- **Open VSX** needs one [trusted publisher](https://open-vsx.org/user-settings/trusted-publishers) for each extension.

The Marketplace refuses an upload if the icon is larger than 1024 × 1024 pixels or looks like the icon of another extension, or if another publisher already uses the repository address.
