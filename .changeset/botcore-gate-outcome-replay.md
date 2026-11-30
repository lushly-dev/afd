---
"lushly-botcore": minor
---

### Added

- `gate-outcome-collect` collects bounded, sanitized changed repository paths per run head (`paths` lines via GitHub's compare API, never file contents or diff hunks) within the request budget and resumes across runs.
- `gate-outcome-replay` replays proposed workflow path filters, event changes, or working-tree workflow diffs (`from_branch`) over collected CI and local `pnpm verify` history, reporting `runs_skipped`, `minutes`, delayed `failures` (with `also_failed_elsewhere`), `still_ran`, `not_replayed` (omitting totals above 10%), `local` runs and quiet-in-CI warnings, standing `decisions`, and optional format-2 decision file drafting via `decision_out`.
- `gate-outcome-report --by decision` tracks full format-2 workflow/check decision outcomes (`holding`, `kept`, `contradicted` with `scheduled_failures` and `contradicted_by`, `superseded` with `superseded_by` and `supersedes`, `since` savings and `failures_elsewhere`, `due` filtering, and `undecided` workflow narrowings landed on the default branch).
