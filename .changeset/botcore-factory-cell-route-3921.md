---
"lushly-botcore": patch
---

### Fixed

- **`factory-cell` runs a cell on the gateway's `cell` route whatever route it inherited** (#3921). A cell started by T3 Code inherits the service's environment, which carries the foreman's route on the lane host and `session` on an agent runner. `factory-cell` now clears that route's token and points `FACTORY_GATEWAY_TOKEN_FILE` at `FACTORY_GATEWAY_CELL_TOKEN_FILE` or `~/.config/factory-gateway/cell.token`, refusing when that token is missing rather than sending the inherited token.
  - It keeps a credential already on `cell`, as `build_cell_env` leaves it.
  - It keeps a `session` or `owner` route for an interactive session's `"session": true` hand-off, and on a machine with no cell token file, but never in a worktree with `.factory/cell.json` or under `FACTORY_CELL`.
