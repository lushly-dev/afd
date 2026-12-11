---
"afd-rust": minor
---

### Added

- **MCP Server Card support (`server-card` profile `1.0`, [#4924](https://github.com/lushly-dev/afd/issues/4924)):** Added `afd::server::ServerCard`, `afd::server::ServerCardRepository`, `McpServer::with_server_card`, `McpServer::server_card`, `ServerError::InvalidServerCard`, and `BearerLayer::with_allowed_hosts` (under `server` / `server-auth`). Off by default; serves `GET`, `HEAD`, and `OPTIONS` at `<mcp-path>/server-card` with `application/mcp-server-card+json`, CORS headers, `Cache-Control: public, max-age=3600`, strong SHA-256 `ETag` / `304 Not Modified`, `Host` validation, and unauthenticated serving in `BearerLayer` / `authorized_http_service`. `RUST_SUPPORTED_PROFILES` now includes `("server-card", "1.0")` and HTTP servers with a card advertise it in `_meta["dev.afd/contract"]`.
