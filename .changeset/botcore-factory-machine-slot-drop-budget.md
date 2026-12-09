---
"lushly-botcore": patch
---

### Fixed

- botcore-factory: a lane that validates in Loam OS machines now budgets each slot as the lower of the machine's memory limit plus 2 GB and 1.25 times the highest host free-memory drop a solo machine run has shown (`hostMeasurement.hostMemoryDropGb`). The drop only ratchets up; a larger memory limit or a slot-mode reading starts it over, and a drop below the machine's own `peakAnonGb` is not used. Until a run has read a drop, the limit plus 2 GB stands. On ghostwheel's reading this moves `suggestedSlots` from 1 to 2 (lushly-dev/afd#4761).
