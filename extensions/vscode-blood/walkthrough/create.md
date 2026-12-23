# Create a project

**Blood Lang Tools: New Project** runs `blood new` for you. It never changes files that exist.

| Kind      | What you get                                      |
| --------- | ------------------------------------------------- |
| Package   | `main.blood` with a `main` function and a test    |
| Library   | `lib.blood` with a function and a test            |
| Workspace | `workspace.blood` with an empty list of `members` |

Every package also gets a `package.blood` file, which holds its name and version.
