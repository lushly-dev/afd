---
"afd-cpp": patch
---

### Fixed

- Grouped calls without an action now return `COMMAND_NOT_FOUND` when every action is outside the active context, even without a host filter.
