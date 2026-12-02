---
"lushly-botcore": minor
---

### Added

- **Local Trunk landing core in `botcore-factory` (T1 job 01, #3848)**: opt-in per-repository trunk landing (`landing = "trunk"`, `trunk_repo`), bare-repository `merge-tree` + `commit-tree` candidate folding and atomic `update-ref` compare-and-swap (`Trunk`, `BareTrunk`, `FixtureTrunk`, `land_candidate`), SQLite-backed permanent change record store (`ChangeStore` in `changes.sqlite3`), `check-plan` and `change-get` commands (served on both `factory` and `factory-cell`), `CONFLICT` refusal at hand-over, `trunk { main, green }` in `lane-status`, and `change` ids on lane events.
