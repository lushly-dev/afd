---
"afd-spec": patch
---

[`contexts.md`](./contexts.md#the-active-context) says how AFD's HTTP routes (`/rpc`, `/batch` and `/stream`, served by TypeScript only) take the active context: from the MCP session named by `Mcp-Session-Id`, whose stack wins, and without one from `_meta["dev.afd/context"]` for that request only ([#4184](https://github.com/lushly-dev/afd/issues/4184)). The context tools there still fail with `SESSION_REQUIRED`. [`http.md`](./http.md#afds-own-http-routes) points to it, and `CONTEXT_NOT_FOUND` in [`error-codes.md`](./error-codes.md) and [`recovery.md`](./recovery.md) names the new case. [`protocol-conformance.json`](./protocol-conformance.json) gains six `streamCases` (the context allowing and refusing a command, an unknown context, a declared context field, and `Afd-Confirm` required and given), and a stream case may now set `headers` and `expect.errorCode`. No other language serves these routes, so no profile version changes.
