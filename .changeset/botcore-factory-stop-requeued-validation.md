---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` (`queue._admit`, `handoff.ingest_inbox`, `lane_machine.poll_validation`)**: re-queueing or handing off a newer head for a validating branch now stops its old job or Loam OS run, destroys its machine, and releases its host validation lock slot hold via `lane-drop`'s path before reusing the slot; if stopping or destroying the old validation cannot be confirmed, the old entry and its slot hold stay intact so no other branch takes that slot (#5960).
