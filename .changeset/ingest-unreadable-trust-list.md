---
"lushly-botcore": patch
---

### Fixed

- **The factory lane keeps a hand-off while its trusted-author list cannot be read** (lushly-dev/afd#4813). A list that cannot be read or parsed trusts no one, so ingest used to refuse the owner's own work, delete the branch's queue ref and drop the request for good. It now leaves the request and the ref for a later tick and records the list's problem. Recovery and the same-head path already refused to judge with a broken list.
