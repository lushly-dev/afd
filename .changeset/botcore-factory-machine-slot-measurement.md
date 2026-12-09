---
"lushly-botcore": patch
---

### Fixed

- botcore-factory: a lane that validates in Loam OS machines now measures the host from them. Each passed machine run budgets a slot as the machine's memory limit plus a 2 GB overhead allowance, so `suggestedSlots` no longer stays at the value an earlier slot-mode run recorded. A reading from the other mode no longer keeps its peak in force; `hostMeasurement` records its `mode`, and a passed machine run's `validated` record carries `memoryLimitGb` and, for a solo run, `hostMemoryDropGb` (lushly-dev/afd#4716).
