---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` gateway `ref-publish` and `ref-delete`** route queue-ref deletion (`refs/factory/queue/*`, leased on `expected_head`), hand-off inbox publication (`refs/factory/inbox/*`), hand-off status/ejection publication (`refs/factory/handoff/*`), and ejection branch pushes (`refs/factory/handoff/branches/*`) through the factory gateway with caller-scoped route rules and secret scanning (#3608).
