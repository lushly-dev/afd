---
"lushly-botcore": patch
---

### Fixed

- End pre-close issue claim leases on reopened issues using GitHub's authoritative `ClosedEvent` timestamp so `issue-claim` and `claim-list` do not treat pre-close claims as active after off-tailnet closed-issue cleanup.
- Record and restore an issue's prior `status:*` disposition (`status:planned`, `status:deferred`, or `status:triage`) across `issue-claim` and `issue-release`, including retries after a failed label write.

### Changed

- Updated `botcore-factory` docs to name the factory gateway commands for claims, branches, verification, and pull requests.
