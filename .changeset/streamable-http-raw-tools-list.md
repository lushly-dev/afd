---
"@lushly-dev/afd-client": minor
---

Add the `rawToolsList` option to `StreamableHttpTransportOptions` so hosts talking to untrusted MCP servers can fetch one raw `tools/list` page without SDK auto-pagination, tool caching, or main-thread `outputSchema` validation (#713).
