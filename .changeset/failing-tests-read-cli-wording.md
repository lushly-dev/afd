---
"lushly-botcore": patch
---

### Fixed

- **`failing-tests-read` with no log names what a command-line caller can use.** Its `INVALID_INPUT` refusal said to pass `text` or `path`, which only an MCP or in-process caller can pass; from the CLI, a terminal with no `--file` got that same wording. The message and suggestion now also say to pipe the log to standard input or name it with `--file`.
