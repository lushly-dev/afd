---
"lushly-botcore": minor
---

### Changed

- **botcore-factory's cells start on a Claude or Antigravity plan, never a Codex plan, by default (#2371).** The `cells.providers` dial (default `claude,antigravity`, from `claude`, `antigravity` and `codex`) replaces `cells.claudeOnly`, which could only hold cells to Claude or admit every provider. `cell-register`, `lane-status` and `plan-list`'s `next` choose among the admitted providers' plans; with none, `cell-register` refuses `NO_CELL_PLAN` (was `NO_CLAUDE_PLAN`), whose suggestion leaves admitting another provider to the owner. A cell's record and `cell-register`'s result carry `planProvider` (`claude`, `antigravity` or `codex`), the provider to start the cell on. An Antigravity plan counts once T3 Code's usage cache for it lists a weekly window. A lane state that still sets `cells.claudeOnly` ignores it, and `dial-set` on it is `NOT_FOUND`. The unused `fable.ceiling` dial is retired.
