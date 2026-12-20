---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome-report --by decision` no longer lists a proved archive move as an `undecided` narrowing** (lushly-dev/afd#5423). Dropping an archived feature's `docs/features/active/<name>/scenarios/**` glob from `pull_request` and `push` is no narrowing when git proves the whole move, as the workflow guard in `scripts/gate-decisions-base.mjs` already decides (#4961). The new `gate_outcome.archive_moves` module reads each landed commit against its first parent: every file the old folder tracked must arrive unchanged at its own new path under `docs/features/complete/<name>/scenarios/`, still be tracked at the landing commit and be selected on both events. Missing history (a shallow repository included, as the guard refuses since #5428), a partial or split move, a changed file, narrowed coverage, unmodelled filter syntax or a git failure keeps the removal undecided, and its `change` now says why (`archive move not proved: ...`). A parity test checks the Python proof against Node's on synthetic outside-trust and test-effectiveness moves.
