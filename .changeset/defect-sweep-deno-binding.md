---
"lushly-botcore": patch
---

### Fixed

- **The bloat-sweeper skill's `defect-sweep.mjs file` binds `deno` only to the test file** (lushly-dev/afd#4311). `deno run`, `deno test` and a bare `deno <file>` are read with their value options, and the script, or every `deno test` file, must be the test file; `deno eval`, any other subcommand, a script of `-`, and `--config`, `--import-map`, `--preload` or `--require` with a local path are refused, so a command that runs another script no longer binds through the any-argument match.
