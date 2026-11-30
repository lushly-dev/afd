---
"lushly-botcore": minor
---

### Added

- Add Phase 3 remote cell handoff commands (`lane-handoff-status`, `lane-handoff`, `lane-handoff-watch`, and `lane-handoff-sync`) to `botcore-factory`, exposed on both `factory` and `factory-cell`, with public-safe `origin` ref status/inbox transport (machine aliases and allowlisted event metadata only, never local paths or free-form diagnostics), remote review-record verification against the base verifier, and lane-side inbox ingestion.

### Changed

- Add an optional `machine` alias parameter to `cell-register` so the foreman on the lane host can register cells assigned to another probed machine.
- Update `lane-enqueue`'s `NOT_LANE_HOST` refusal suggestion to direct non-lane hosts to `lane-handoff`.
