---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `check-test-discovery.mjs` counts a policy runner as invoked only where a command starts its script: as the command itself (`./scripts/run.sh`), as the script `node`, `python` (`python3.12` too), `bash`, `tsx`, `bun`, `deno run` or `source` starts, inside `bash -c`, or through `uv run`, `pnpm exec`, `pnpm dlx`, `yarn <bin>`, `npx`, `env`, `time`, `timeout`, `nice`, `xargs`, a pipeline, a compound command (`if`, `while`, `!`, `{ }`), a subshell or a command substitution (`out="$(node run.mjs)"`). A step that only names the script (`echo scripts/run.mjs`, `git diff scripts/run.mjs`), a syntax check (`node --check`, `bash -n`), standard input (`node -`, `bash -s`), a lookup (`command -v`) or inline code (`node -e`, `python -c`, `python -m`) no longer counts, so a runner nothing starts fails as uninvoked. A relative path is read from the command's directory (a `cd` inside a subshell ends with it), a `node` option's value (`--import x`) is no longer read as the script, and the options after a `node` script are its own (#4252).
