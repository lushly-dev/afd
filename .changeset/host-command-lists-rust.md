---
"afd-rust": minor
---

### Added

- Rust hosts can use `McpServer::with_is_command_listed` to tailor MCP command lists to each caller. Commands omitted from lists still run by name under the usual access checks (#6487).
