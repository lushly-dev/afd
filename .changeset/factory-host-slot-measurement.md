---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` host validation capacity measurement:** solo validations track host free-memory dips (`peakMemoryGb` on `validated` records), compute `suggestedSlots` from host cores, total memory, `host.minFreeGb`, and the highest observed solo peak (with conservative per-slot floors), persist local `hostMeasurement`, and republish the host readiness record (`measured: true`) when `suggestedSlots` changes (#3485).
