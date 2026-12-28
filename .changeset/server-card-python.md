---
"afd-python": minor
---

### Added

- **`create_server(server_card=ServerCard(...))`** serves an opt-in MCP Server Card (SEP-2127, `spec/server-card.md` profile `server-card` 1.0) from `streamable_http_app` at `<mcp-path>/server-card`: `GET`, `HEAD` and `OPTIONS` with `application/mcp-server-card+json`, a SHA-256 `ETag`, `304` on a matching `If-None-Match` and `Access-Control-Allow-Origin: *` on that route only, behind the transport security `allowed_hosts` (the loopback hosts when DNS rebinding protection is off) and `max_request_body_size`, and without a token when `auth` is set. `ServerCard`, `ServerCardRepository`, `InvalidServerCardError` and `etag_matches` are exported, and an HTTP server with a card advertises `server-card` in `_meta["dev.afd/contract"]` (#4955).
