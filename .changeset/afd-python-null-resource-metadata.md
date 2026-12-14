---
"afd-python": patch
---

### Fixed

- **A resource entry or template with an explicit `None` (`null`) in an optional icon or annotation field is refused** ([#5156](https://github.com/lushly-dev/afd/issues/5156)). The MCP SDK's pydantic models treated `null` in icon fields (`mimeType`, `sizes`, `theme`) and annotation fields (`audience`, `priority`, `lastModified`) as absent, so Python silently dropped them where C++ and Rust refuse. `create_server`, `check_entries`, and `check_templates` now raise `ValueError` naming the URI or URI template and the field, for example `resource "app://x": invalid MCP resource fields: annotations.lastModified must not be null`, and a provider's `list()` returning such an entry at runtime is refused with JSON-RPC `-32603`. Leave optional icon and annotation fields out rather than setting them to `None`; omitted fields remain accepted and absent on the wire.
