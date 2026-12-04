---
"lushly-botcore": minor
---

### Added

- **The factory gateway files a cell's follow-up and closes an issue** (#4043). The `cell` route serves `issue-create` for a keyed follow-up only (a `dedupe_key`, and a `parent` or the `needs:repro` label; `NOT_A_FOLLOW_UP` otherwise), and the `foreman` and `owner` routes serve `issue-state`, which closes an issue with a reason (`completed`, `not_planned`, `duplicate`) or reopens it.
- **`evidence-publish` publishes an issue's UX captures** (#3963) to `refs/evidence/issue-<n>` from an uploaded bundle, on the `cell`, `session` and `owner` routes, for the holder of that issue's claim. The gateway reads the commit from its mirror and accepts only a flat folder of PNG, JPEG, WebP and GIF captures matching their type (5 MiB each, 20 MiB in all) and an optional `README.md`, whose only parent is the ref's tip, so a recapture keeps earlier links working.

### Changed

- **A machine's host record goes through the gateway** (#3851). `ref-publish` and `ref-delete` take `refs/factory/hosts/<alias>` (`host.json`, whose `id` is the alias) on the `session`, `foreman`, `lane` and `owner` routes, each record bound to the machine its first writer's token names, and `lane-host-probe` and the lane's capacity measurement write it there instead of with `git push`, failing closed with `GATEWAY_UNAVAILABLE`. Update the gateway before a machine runs this version: an older gateway refuses the record (`REF_NOT_ALLOWED`) and the probe stops.
