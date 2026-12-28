---
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-core": minor
---

Serve an opt-in MCP Server Card (SEP-2127, `spec/server-card.md` profile `server-card` 1.0) with the new `serverCard` option on `createMcpServer` and `createMcpHandler`. The card answers `GET`, `HEAD` and `OPTIONS` at `<mcp-path>/server-card` with `application/mcp-server-card+json`, a SHA-256 `ETag`, `304` on a matching `If-None-Match` and `Access-Control-Allow-Origin: *` on that route only, behind `allowedHosts` and `maxBodyBytes` and without a token when `auth` is set; an invalid card throws at construction. `createServerCard`, `etagMatches` and the `SERVER_CARD_*` constants are exported, and `TS_SUPPORTED_PROFILES` now lists `server-card`, which an HTTP server with a card advertises in `_meta["dev.afd/contract"]` (#4955).
