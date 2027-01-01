---
"afd-python": patch
---

### Fixed

- **`server.execute`** now limits `afd-help`, `afd-docs` and `afd-schema` to the active context when `is_command_listed` is set, matching MCP (#6649).
