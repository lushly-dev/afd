---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` live slot-capacity cap (#3595):** cap validation admissions in `start_validations` at `min(lane.slots, suggestedSlots)` (using both the published host record and any lower dynamically computed local `hostMeasurement` on the lane host, falling back cleanly on transient host-record fetch errors) while letting running jobs finish and keeping retired slots swept for disk hygiene, and report the effective slot count in `lane-status` (`slots.total`, with `slots.configured` when capped).
- **`botcore-factory` available-memory slot budgeting (#3596):** record `availableMemoryGb` alongside `peakMemoryGb` on solo validations, budget `suggestedSlots` from the latest solo start's available memory less `host.minFreeGb` instead of total physical RAM, and wait before admitting additional concurrent local validation slots when live free memory is below `host.minFreeGb + max(12 GiB, peakMemoryGb)`.
