---
"afd-rust": patch
---

### Fixed

- **Resource entries and templates refuse these MCP field values, as C++ does** (#5103): an annotation `priority` outside 0 to 1, an icon with an empty `src`, an empty `lastModified`, and a null in `icons`, `annotations` or a field MCP defines inside them. rmcp's types read such a null as absent, and accept the others. `McpServer::validate` names the entry's URI or the template's URI template, and so do `resources/list` for an entry and `resources/templates/list` for a template. A template's shape errors now carry the same `invalid MCP resource template fields:` prefix as these rules.
