---
"lushly-botcore": patch
---

### Fixed

- **The seeded portability check fails closed where Lushly's copy did (lushly-dev/lushly#3105).** In a git work tree that git cannot list, such as with `git` missing from `PATH`, `scripts/check-portability.mjs` now fails with the reason instead of walking the folder, where it would scan ignored build output or pass a tree it never listed. It runs git without the caller's location variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the like), so a hook's environment cannot redirect the listing, while `GIT_CONFIG_*` settings such as `safe.directory` still reach it, and a named file that is not there is a bad argument (exit 2) rather than an empty scan that passes. Outside git it still walks the folder.
