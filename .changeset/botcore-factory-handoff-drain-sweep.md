---
"lushly-botcore": patch
---

### Fixed

- **`lane-handoff` no longer loses a branch when the lane has published no status** (#3966). With no `refs/factory/handoff/status` on origin, a hand-off from a machine that is not the lane host admitted the branch into that machine's own state, then deleted the inbox request that was the lane host's only copy, and reported it queued. It now reads nothing from this machine's store: an interactive `session` hand-off leaves the request on origin for the lane host to ingest and answers `state: "sent"`, `position: null` and `statusPublished: false`, and a fleet cell's, whose cell is on the lane host, refuses `STATUS_NOT_PUBLISHED` until the lane publishes. `lane-handoff-status` off the lane host with nothing published says so (`statusPublished: false`, the lane's fields null and its lists empty) instead of showing this machine's state as the lane's; otherwise it carries `statusPublished: true`. `lane-handoff-watch` there waits for the lane to publish rather than delivering this machine's own events, polling origin at the remote interval (5 s, backing off to 15 s) instead of every 0.25 s.

- **`lane-host-set` with `drain` refuses `NOT_LANE_HOST` off the lane host** (#3937). Only the lane on the current host acts on a drain, so run elsewhere it reported `draining: true` while that lane kept starting cells, and left the calling machine marked draining. The refusal names the host to run it on and changes nothing.

- **`scripts/record_provenance.py` writes non-ASCII text as raw UTF-8** (#3503), as `scripts/provenance-merge.mjs` does, so a reason holding a character such as `✖` no longer fails that script's serialization test.
