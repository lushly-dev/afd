---
"@lushly-dev/afd-server": minor
---

Add an optional `authorize` hook on `createMcpHandler` and `createMcpServer` (requiring `auth`) that runs inside `resources.ts`'s shared `guarded(...)` wrapper across all six resource and skill handlers (`resources/list`, `resources/templates/list`, `resources/read`, `skills/list`, `skills/get`, and `resources/directory/read`) after bearer verification and scope checks, and add the browser-safe `@lushly-dev/afd-server/direct-skills` subpath implementing `spec/mcp-resources.md` S2–S8 over WebCrypto (`crypto.subtle.digest`) with zero `node:*`, MCP SDK, or Zod imports while keeping `@lushly-dev/afd-server/direct` budgets unchanged.
