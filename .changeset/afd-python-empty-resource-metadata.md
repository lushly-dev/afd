---
"afd-python": patch
---

### Fixed

- **A resource entry or template with an empty icon `src` or an empty `annotations.lastModified` is refused** ([#5123](https://github.com/lushly-dev/afd/issues/5123)). The MCP SDK's models accept both, so Python served them where C++ and Rust refuse. `create_server` now raises `ValueError` naming the URI or URI template and the field, for example `resource "app://x": invalid MCP resource fields: icons[0].src must be a non-empty string (a URI)`. Give the icon a URI, and leave `lastModified` out or set it to an ISO 8601 timestamp.
