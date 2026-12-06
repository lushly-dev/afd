---
"@lushly-dev/afd-server": minor
---

`/rpc`, `/batch` and `/stream` take the active context from `_meta["dev.afd/context"]` when the request names no MCP session ([#4184](https://github.com/lushly-dev/afd/issues/4184)). The context applies to that request only; a session named by `Mcp-Session-Id` keeps its own stack, which wins over `_meta`. An unknown name fails with `CONTEXT_NOT_FOUND` before the command is looked up. Before, these routes ignored the key and ran every command as if no context were active. `afd-context-enter` and `afd-context-exit` on these routes still fail with `SESSION_REQUIRED` without a session, whatever `_meta` names, and that error's suggestion now names `_meta` on `/rpc`, `/batch` and `/stream` too.
