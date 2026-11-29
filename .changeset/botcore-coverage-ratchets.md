---
"lushly-botcore": minor
---

### Added

- **`gate-discipline` coverage ratchets (v1.3.0):** Added `scripts/check-coverage-ratchets.mjs`, re-derived under MIT from Lushly's check of the same name, generic logic only. It keeps coverage floors in one config (`scripts/policy/coverage-ratchets.json`): each unit's source files are split into groups by path globs, each with a floor per metric. A file in no group or in two fails, and so does a group below a floor, a floor on a metric the report's format does not record, a file whose record carries no counters for a floored metric, a file listed twice, and a missing or stale report. The report is checked against the source files in both directions, so a runner's own coverage `exclude` cannot shrink what a floor covers. `--membership` checks the groups with no coverage run. `report-test-changes.mjs` now lists a lowered or dropped floor, a removed group or unit, and a changed `include`, `exclude`, `report` or group `paths` as `ratchet-loosened`. `report-coverage-measures.mjs` exports its parsers, and `parseCoverageFiles` gives per-file records, so both scripts read coverage through one parser (#2831).
