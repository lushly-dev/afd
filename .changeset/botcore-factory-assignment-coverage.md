---
"lushly-botcore": minor
---

### Added

- **`botcore-factory`'s `lane_status` and `compact_status` can explain active batch assignments** (lushly-dev/afd#5038). Both take an optional trusted, read-only `AssignmentSource` and rank with the same `intake.rank`. When verified active coverage covers the first dispatchable issue, both report `canStartCell: false` and give the covering assignment, the remaining order and the next uncovered issue as hypothetical only. Coverage ends only through an explicit release or supersession at a newer generation. A missing, stale, partial, conflicting or failed snapshot gives an explained unknown, never a skip. With no source configured, the output is unchanged. Nothing provisions a source yet.
