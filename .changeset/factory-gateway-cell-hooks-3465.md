---
"lushly-botcore": minor
---

### Added

- Factory cell read-only token helpers (`botcore_factory.cell_env`), `cell-attach` worktree/marker support (`.factory/cell.json`), `factory-gateway-admin serve --read-only-token <path>` with live `ages.readOnlyToken` reporting in `gateway-status`, and Claude Code / Codex cell hooks refusing `gh` writes and `git push` (#3465).
