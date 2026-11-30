---
"lushly-botcore": patch
---

### Changed

- **`botcore-factory` readiness records and the lane host go by the machine's alias:** `lane-host-probe` publishes `refs/factory/hosts/<alias>` (the alias claim comments use: `FACTORY_MACHINE_ALIAS`, else `~/.config/factory/machine-alias`), then deletes the machine's record under its host name and, when `FACTORY_LANE_HOST` holds that name, rewrites it to the alias; its result says what it moved (`moved`). Every lane-host check accepts any name the machine answers to (`Machine.names()`), so a lane host set before the change keeps working until its next probe. `lane-host-set <alias>` over the same machine's old name is a rename. A set `FACTORY_MACHINE_ALIAS` is also written to the alias file, so every process on the machine goes by it, and the alias it replaces is kept in `machine-alias.previous` (`claims.previous_aliases`) for the next probe to move off and then forget (`Machine.forget_previous_aliases`). Host records are fetched with `--prune`, and `Git.delete_host_record` is new. The wake webhook's `host` is the alias (#3288).
