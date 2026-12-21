---
"lushly-botcore": minor
---

### Added

- **The gateway's operator can settle a recorded claim whose lease ended** ([#5504](https://github.com/lushly-dev/afd/issues/5504)). When GitHub recorded a claim but its answer was lost and the lease ran out before the caller's retry, `issue-claim-recover` now ends it as `state: lapsed`. It needs exactly one comment by the App with the claim's attempt, holder and lease on every issue, as well as everything the recovery already required. It gives nobody a lease, keeps the claim's comment as history and writes nothing to GitHub.

### Changed

- **`CLAIM_APPLIED` says what GitHub shows.** Beside `number`, its details list the `recorded`, `missing`, `altered` and `unclear` issues of the claim, and `leaseEnded`. A batch recorded in part stays held.
- **An edited comment is no longer read as a missing one.** `issue-claim-recover` answers `CLAIM_EVIDENCE_DELETED` when a comment by the App, or by an account GitHub does not name, was edited, as it already did when one was deleted.
