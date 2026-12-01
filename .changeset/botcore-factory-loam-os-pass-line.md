---
"lushly-botcore": minor
---

### Added

- **`botcore-factory`'s `machine_step_pass_lines`** sends a step's `passLine` to Loam OS, so the host takes a machine step's exit of 0 for a pass only when the step printed that line, such as `validate = "[verify] summary"` (#3475).
