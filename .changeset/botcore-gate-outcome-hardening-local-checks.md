---
"lushly-botcore": minor
---

### Added

- **`gate-outcome-report --by check --where local` and local checks in `Known.ids()`.** `where: local` builds check rows from the `runs` source's local `pnpm verify` runs (recording optional step durations), includes local-only steps from generated suites (`local / <name>`) in `Known.ids()` and unfiltered `--by check` reports without listing them as unobserved by CI events, and populates CI rows' `local` summary when `runs` is collected (lushly-dev/afd#3324).
- **Resumable pull request listing in `gate-outcome-collect --source reviews`.** When a collection hits `requests` or allowance limits mid-listing, a local-only two-phase continuation cursor resumes at the next unread page and sweeps the head after finishing the tail so pull requests updated during the listing are never missed (lushly-dev/afd#3324).

### Changed

- **Harden free text in the shared findings, proofs and verify record.** `added.command`, `covered_by`, `proof.check`, `proof.steps`, `proof.items[].command` and `verify.steps[].name` are resolved against checks and commands known at the default branch's tip (with `covered_by` also accepting path-shaped repository paths) and replaced with a deterministic `digest:<16hex>` token otherwise, failing closed both on collection and on report read; `checked_evidence` also enforces control-character and repository-path validation on `file` and `tests` (lushly-dev/afd#3324).
