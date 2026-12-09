---
"lushly-botcore": patch
---

### Fixed

- `Step.where()` and `frames_text()` in `botcore.commands.disk.steps` now stop at the first non-frame object or repeated frame instead of raising `AttributeError` when walking a running thread's stack on CPython 3.11 (#4742).
