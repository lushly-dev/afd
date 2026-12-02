---
"@lushly-dev/violet-cli": minor
---

`violet --from` reads more than one directory into one node tree, repeated or as a comma-separated list, so a project can name a parent in a shared base installed as a package. A node id defined in two directories fails with `NODE_ALREADY_EXISTS` naming both files. Every `--from` failure, reading a directory or building the tree, now prints its `CommandResult` to stdout under `--json` or `--agent` (human output stays on stderr). `violet cicd setup --tokens-dir` and the generated validate and release workflows take the same list, and each `cicd setup` validation failure carries a suggestion; a single directory works as before (#3634).
