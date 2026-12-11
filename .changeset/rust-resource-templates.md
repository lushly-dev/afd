---
"afd-rust": minor
---

### Added

- **MCP resource templates (`spec/mcp-resources.md`, R5; [#4941](https://github.com/lushly-dev/afd/issues/4941)):** `afd::server::ResourceTemplate` and `ResourceProvider::templates` let a Rust MCP server declare fixed RFC 6570 URI templates frozen when attached to `McpServer::with_resources`, validated by `McpServer::validate`, and returned in order by `resources/templates/list`.
- **`resources-and-skills` profile 1.1:** `RUST_SUPPORTED_PROFILES` lists `("resources-and-skills", "1.1")`, so `_meta["dev.afd/contract"]` advertises `resources-and-skills` at 1.1.
