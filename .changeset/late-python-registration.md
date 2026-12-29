---
"afd-python": patch
---

### Fixed

- Registering commands after MCP startup now defers rebuilding the SDK input schemas until they are needed. The next request sees the new commands.
