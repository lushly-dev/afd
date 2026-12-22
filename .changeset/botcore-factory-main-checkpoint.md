---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` can start branch validations from a Loam OS checkpoint of main** (#4878). The feature defaults to off. With `machine_checkpoints = true`, the lane shares main's machine between coverage and checkpoint builds. Branches start cold when a checkpoint is missing or stale. Overlapping a build with validation requires measured memory headroom and capacity for the extra machine.
