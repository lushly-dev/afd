---
"afd-rust": patch
---

### Fixed

- **`McpServer::validate`** and `resources/list` now check each `ResourceEntry`'s `icons` and `annotations` against the MCP `Resource` shape and name the offending entry's URI (`resource "<uri>": invalid MCP resource fields: ...`, as Python words it), as resource templates already were, instead of failing later in `resources/list` with an error that named no resource (#4973).
