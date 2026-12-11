---
"afd-spec": patch
---

Introduce the optional `server-card` profile (`1.0`, [`spec/server-card.md`](./server-card.md), [#4924](https://github.com/lushly-dev/afd/issues/4924)):

- **New profile.** Adds `server-card` (`1.0`) with capability `mcp.server-card`, specification-authored vectors [`vectors/server-card.json`](./vectors/server-card.json), and the vendored SEP-2127 schema [`schema/server-card.schema.json`](./schema/server-card.schema.json) (`ext-server-card` commit `28db12c9`, SHA-256 `8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128`).
- **Contract.** Off by default; serves `GET`, `HEAD` and `OPTIONS` at `<mcp-path>/server-card` with `application/mcp-server-card+json`, CORS headers (`Access-Control-Allow-Origin: *`), `Cache-Control: public, max-age=3600`, strong SHA-256 `ETag` and RFC 9110 §13.1.2 `If-None-Match` (`304`), `405` on other methods without CORS, `Host` validation before serving, and unauthenticated access alongside protected-resource metadata when `authorization` is active.
- **What stays.** The core `VERSION` (`1.0`) and all existing profile versions are unchanged.
