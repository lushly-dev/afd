---
"lushly-botcore": patch
---

### Security

- **The factory gateway's lane acts only on claims in its queue** (lushly-dev/afd#4634). The lane route renews or releases a claim it did not make only while that claim's branch has a `refs/factory/queue/<branch>` ref, and at merge. A direct `issue-claim` renewal or `issue-release` on any other claim, such as a session's claim on an issue outside the queue, is refused with `CLAIM_NOT_YOURS`, as for any other caller. `lane-drop` releases a cell's claims before it deletes the queue ref, so it keeps working.
