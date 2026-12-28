---
"afd-python": patch
---

### Fixed

- **`validate_command_surface` applies a two-command suppression only to a finding with exactly those two commands** ([#6250](https://github.com/lushly-dev/afd/issues/6250)). Before, it also hid a `naming-collision` or `circular-prerequisite` error that involved three or more, and the result read as valid. An error hidden that way is reported again.
