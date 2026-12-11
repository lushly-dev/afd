---
"afd-python": minor
---

### Added

- **MCP resource templates (`spec/mcp-resources.md`, R5; [#4940](https://github.com/lushly-dev/afd/issues/4940)):** `ResourceTemplate`, `check_templates` and optional `ResourceProvider.templates` let a Python MCP server declare fixed RFC 6570 URI templates validated when the server is built and returned in order by `resources/templates/list`.
- **`resources-and-skills` profile 1.1:** `PYTHON_SUPPORTED_PROFILES["resources-and-skills"]` is `"1.1"`, so `_meta["dev.afd/contract"]` advertises `resources-and-skills` at 1.1.
