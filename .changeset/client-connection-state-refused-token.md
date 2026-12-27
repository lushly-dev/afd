---
"@lushly-dev/afd-client": patch
---

Keep `McpClient.connect()` from resolving in the `connected` state when the transport drops during `tools/list` (reconnecting under the normal `autoReconnect` rules when enabled, or rejecting when disabled), and map `UnauthorizedError` from a token-only `authProvider` to `HTTP_401` in `BrowserMcpClient` as `McpClient` already does (#6071).
