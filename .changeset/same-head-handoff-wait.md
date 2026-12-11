---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`'s lane host records waits and drops missing issues on same-head hand-offs** (lushly-dev/afd#4865). `_judge_issues` now returns a typed verdict distinguishing transient read failures (an unreadable issue or base trusted-author list), missing issues (`IssueNotFound`), and outside-work refusals; `_settle_same_head` records waits via `_note_waiting` (with `issue: null` when the base's list fails), drops missing-issue and outside-work same-head hand-offs with `handoff-dropped` events once their entry is dequeued and head secured, and clears any prior wait once a terminal verdict is reached or a request is taken in. Queued entries for branches with a pending intake read wait do not start validating until the read resolves, and dropping a refused or missing head invalidates that tick's cached queue-ref snapshot so another same-head request in the same tick cannot requeue it.
