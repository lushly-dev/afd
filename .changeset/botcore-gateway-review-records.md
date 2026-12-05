---
"lushly-botcore": minor
---

### Added

- **The factory lane can read a head's review from the factory gateway** (#3470, gateway G2). A new adapter key, `review_source`, is `evidence` (the default, which runs `review_evidence` as before) or `gateway`. With `gateway`, `lane-enqueue` refuses `REVIEW_MISSING` and the lane ejects `review-unverified` unless the gateway's `review-get` holds a passing record of that exact head. No verifier from the branch or the base runs. If the gateway cannot answer, `lane-enqueue` refuses `GATEWAY_UNAVAILABLE` (or `READ_FAILED` when the lookup cannot be made at all) and the lane pauses rather than ejecting.
- **`factory-cell call review-record {worktree, lanes, session?}`** records the review of the worktree's clean, committed head through the gateway. A cell records on the `cell` route, and an interactive session passing `"session": true` on its own route. The gateway's `session` route now serves `review-record`.

### Changed

- **One rule decides whether a gateway review passes.** It applies when `review-record` records a review, when a push publishes `factory/review` and when the lane reads one: every lane passes, no lane appears twice and at least one lane is not a self-review. The gateway refuses a passing self-review alone (`REVIEW_NOT_INDEPENDENT`), a lane named twice in any case, its name trimmed as `scripts/review-record.mjs` trims it (`LANE_REPEATED`), and a lane, model or effort that is blank, longer than 100 characters or more than one line. `factory/review` follows the rule rather than a record's stored verdict, and its summary gives the rule's reason.
- **The gateway keeps reviews per repository.** A record made before this release was keyed by SHA alone, so it is no longer found and must be recorded again.
