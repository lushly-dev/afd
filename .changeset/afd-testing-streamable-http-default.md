---
"@lushly-dev/afd-testing": patch
"@lushly-dev/afd-server": patch
"@lushly-dev/afd-cli": patch
---

`CliWrapper` and `ScenarioExecutor` now omit `--transport` by default instead of forcing `--transport http`: the AFD CLI now decides the transport from `serverUrl` (connecting over Streamable HTTP for `/mcp`, `sse` for `/sse`, `http` for `/message`, and letting the CLI choose for any URL that isn't `/mcp` or `/sse`). Explicit `transport: 'http'` and `'sse'` values continue to pass through, and passing `{ transport: undefined }` to `configure()` clears an explicit override back to CLI inference. Updated `afd-context-enter` / `afd-context-exit` `SESSION_REQUIRED` recovery advice to point at MCP 2026-07-28 on `/mcp` and `stdio` instead of `/message`, and updated CLI shell usage text and examples to `/mcp` (#6119).
