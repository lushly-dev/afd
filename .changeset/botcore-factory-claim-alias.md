---
"lushly-botcore": patch
---

### Changed

- **`botcore-factory` claim comments name the machine by an alias:** `cell-register`'s claim comment no longer carries the machine's host name. It names the machine by `FACTORY_MACHINE_ALIAS` when the operator set it, else by a random `host-` alias kept in `~/.config/factory/machine-alias`, written on first use (`claims.machine_alias`, also `Machine.alias()`); AFD's `scripts/issue-claim.mjs` reads and writes the same file. The cell's own record keeps the name. The gateway guide tells an `issue-claim` caller to pass the alias as `holder.machine` (#2472).
