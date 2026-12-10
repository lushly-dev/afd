---
"lushly-botcore": patch
---

### Fixed

- **The factory gateway's `claim-list` stays responsive through a burst of claims or label writes** (lushly-dev/afd#4844). Every write through the gateway used to drop its repository's shared issue scan, so each claim or label write sent the next `claim-list` behind a full GraphQL scan (about 18 s for 300 open issues), and callers queued behind one scan each ran another in turn until the client's 60 s timeout. A write that names one issue or pull request now has the next read re-read that number alone, and callers queued behind a scan that succeeded take its result. Other writes still drop the scan.
