---
"@lushly-dev/afd-client": minor
---

A browser-safe client, `BrowserMcpClient`, at the new `@lushly-dev/afd-client/browser` entry (and from the root): `call`, `batch` and `pipe` on MCP Streamable HTTP alone, with no `eventsource`, deprecated transport or Node.js builtin in its module graph and a 360,000-byte minified budget. Every call resolves to a result; a lost answer to a call whose tool is not positively read-only is `OUTCOME_UNKNOWN` (`retryable: false`), as `McpClient`'s is. `call()` takes `timeout`, `signal`, `idempotencyKey` and `meta`. `McpClient` and `BrowserMcpClient` now read a `tools/call` result from `structuredContent` when the server sends it, and from the JSON of its text blocks otherwise, so a server that sends a human-readable text block beside its structured result no longer turns every call into a `success` carrying the text (#1752).
