---
"lushly-botcore": patch
---

### Fixed

- **The factory lane closes the recovery and ingest races left by #4343** (lushly-dev/afd#4673).
  - A hand-off request for a head that a recovery already queued is no longer dropped as a duplicate before its issues are judged. Issues it adds join the entry if the author rule accepts them. If the rule refuses them, the entry and its queue ref go, as for any refused hand-off.
  - Recovery reads issues only from requests that ingest itself would take with their issues. A session's request on a fleet cell's branch, or one without the session route, can no longer make recovery refuse a valid ref.
  - An open PR's closing reference to another repository's issue is kept apart (`PullRequest.foreign_closes`), so neither recovery nor intake reads it as this repository's issue of that number.
  - Recovery writes `FACTORY_LANE_HOST` before it dequeues PRs or deletes refs. If that write fails, origin is left as it was. A refused ref that recovery has to keep is recorded on the lane host. Ingest holds that head, and `lane-host-set <this host> recover`, run on the lane host, judges that exact head again and takes it out. Run from any other machine, it is refused (`NOT_LANE_HOST`).
  - Ingest drops a session's request when its branch's queue ref no longer names its head: a later hand-off replaced the ref, or a lane host (possibly another one) deleted it on refusing the head. It no longer orders session requests by the sender's clock. A fleet hand-off sent before the one its cell last took (compared as parsed times) is dropped, so a delayed older hand-off cannot replace a newer head.
