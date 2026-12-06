---
"@lushly-dev/afd-client": minor
"@lushly-dev/afd-cli": minor
---

Reach the TypeScript server's request features from the reference client and the CLI ([#1749](https://github.com/lushly-dev/afd/issues/1749)):

- `@lushly-dev/afd-client`: `McpClientConfig.authProvider` (the MCP SDK's `AuthProvider` shape) supplies a bearer token before every `streamable-http` request and `stream()`, so a refreshed token needs no new client; on a 401 the client awaits `onUnauthorized` and retries once. The constructor refuses `authProvider` with the `sse` and `http` transports, which take only static headers. `McpClientConfig.fetch` carries `streamable-http` requests and `stream()`. `stream()` takes `meta` (sent as the body's `_meta`) and `confirm` (sent as `Afd-Confirm`). `meta["dev.afd/context"]` runs that one stream in the named context when it has no MCP session ([#4184](https://github.com/lushly-dev/afd/issues/4184)). With `transport: 'direct'` it refuses both options instead of dropping them.
- `@lushly-dev/afd-cli`: `afd call` takes `--meta key=value` (repeatable) and `--context <name>`; `afd stream` takes `--meta`, `--context <name>` and `--confirm <command>`.
