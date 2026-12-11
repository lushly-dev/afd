---
"afd-cpp": minor
---

### Added

- **MCP resource templates (`spec/mcp-resources.md`, R5; [#4942](https://github.com/lushly-dev/afd/issues/4942)):** `afd::mcp::ResourceTemplate` and `afd::mcp::ResourceProvider::templates` let `afd::mcp_stdio` declare fixed RFC 6570 URI templates validated at `StdioServer::create` and returned in order by `resources/templates/list`.
- **`resources-and-skills` profile 1.1:** `afd::cpp_supported_profiles` lists `{"resources-and-skills", "1.1"}`, so `_meta["dev.afd/contract"]` advertises `resources-and-skills` at 1.1.
