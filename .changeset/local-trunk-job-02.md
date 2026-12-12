---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` Local Trunk digest-keyed unit checks and failing-change ejection** (lushly-dev/afd#3849). Adds the second form of `units` (`--commit <base>`, read strictly from the base commit), SHA-256 input digests over `git rev-parse <commit>:<path>` object ids, dependency digests, whole-workspace `shared_paths`, and check commands, SQLite digest-keyed result storage (`results.sqlite3`, T1 per-change reuse), candidate-slot unit check execution, budgeted `tree_checks` (`tree_check_budget_seconds`), `check-failed` ejections with `unit`, failing line and `logPath`, `evidence[]` on change records, and populated `units`/`reused`/`toRun` on `lane-enqueue` and `check-plan`.
