---
"lushly-botcore": patch
---

### Fixed

- **`factory-cell` reaches GitHub only with the cells' read-only token** (#4007). Its own `gh` and `git` subprocesses ran on whatever credential the cell inherited: the T3 Code service's `GH_TOKEN`, or the account's `gh` sign-in. Every call on the `cell` route, and any `factory` or `factory-cell` call in a worktree with `.factory/cell.json`, now clears inherited GitHub credentials and uses the read-only token, and refuses `READ_ONLY_TOKEN_UNAVAILABLE` when there is none. So a machine that runs cells needs `~/.config/factory-gateway/read-only.token` (mode `0600`) or `FACTORY_CELL_READ_ONLY_TOKEN_FILE` before upgrading. A `.netrc` that signs git in to `github.com` is refused the same way, since git asks it first. An interactive session's `"session": true` hand-off keeps its own sign-in when the route it inherited is `session` or `owner`; on another route, set `FACTORY_GATEWAY_ROUTE=session`. `build_cell_env` also keeps a cell's `git` off the account's credential helpers and SSH keys.

- **A cell whose token cannot read Actions variables can enqueue** (#4006). When GitHub refuses the token `FACTORY_LANE_HOST`, `lane-enqueue`, the `lane-handoff` commands and `lane-status` take the lane host from the status the lane publishes on origin. That status makes this machine the lane host only while its lane is running here.
