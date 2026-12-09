---
"lushly-botcore": patch
---

### Fixed

- botcore-factory: a lane that validates in Loam OS machines no longer lets one host free-memory drop that counted other work pin its slot budget. A run reads no drop while a GitHub Actions runner job (`Runner.Worker`, seen in `/proc` on Linux) runs on the host, and a slot-mode run measures nothing then; a drop above the machine's limit plus 2 GB, or a carried rerun's, is not used; and the budget is 1.25 times the highest of the latest 10 usable drops (`hostMeasurement.hostMemoryDrops`) rather than the all-time high, so an inflated reading ages out while a higher solo drop still raises it at once. A stored drop above the limit drops out on the next passed machine run; the budget comes back down from limit + 2 GB once a run with no runner job beside it reads a drop (lushly-dev/afd#4804).
