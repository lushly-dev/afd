---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`'s lane host says when a hand-off waits on an issue read, and drops one that closes an issue GitHub does not have** (lushly-dev/afd#4166). When the lane host judges a hand-off from another machine by the author rule and reading an issue it closes fails in a way that may pass, the request stays in the inbox for the next tick, as before, and is now listed in `lane-status` as `handoffsWaiting[]` (with the issue, the failure, since when and for how many ticks) and in the sender's `lane-handoff-status`; after 12 ticks the lane raises one `handoff-waiting` event for it, not one per tick, closed when the request is taken in or leaves the inbox. A request closing an issue that does not exist or was deleted is dropped with a `handoff-dropped` event (`reason` `issue-not-found`) that names the request and the issue and reaches the sending machine through `lane-handoff-watch`, instead of waiting for good. The github port's `get_issue` raises the new `IssueNotFound` (a `WorldError`) when the gateway answers `NOT_FOUND`, and the fixture world raises it for a number it has no issue for; `outcomes.getIssue` scripts a failed read.
