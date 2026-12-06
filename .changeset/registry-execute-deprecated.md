---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-testing": minor
---

### Added

- **`createDirectTestRegistry(commands, options?)`** in `@lushly-dev/afd-testing` (#1747): a test registry that runs the production server engine. It is `createDirectRegistry` with `createDirectToolSurface()`, so a test runs what production runs. That covers exposure to the registry's interface whatever the call's context names (`agent` by default; pass `{ interface: 'mcp' }` for another), input validation for `defineCommand` and `defineCommandWithSchema` definitions, middleware, contexts, approval and result metadata. `afd-call`, `afd-batch` and `afd-pipe` route as on an MCP server. `DirectTestRegistryOptions` is `createDirectRegistry`'s options less `tools`. It accepts `defineCommand` (classic Zod) and `defineCommandWithSchema` (Zod Mini or classic) definitions and core ones; as on `MockMcpServer`, core definitions' input passes through unvalidated. Per-command deadlines (`context.timeout`) are not enforced in process: they belong to `createMcpServer` and `DirectClient`.

### Deprecated

- **`createTestRegistry`** in `@lushly-dev/afd-testing` (#1747). It is unchanged: it still returns core's `createCommandRegistry` with the mocks registered. Its `execute` runs none of the server engine's steps, so a test can pass where production fails. Move to `createDirectTestRegistry`:
  - Pass every command up front instead of calling `register`, and choose the interface in the options instead of `context.interface`.
  - Use `hasCommand(name)` in place of `has`, and `listCommands()` (summaries with `category` and `tags`), `listCommandNames()` or `listTools()` in place of `get`, `list`, `listByCategory` and `listByTags`.
  - Run batches with `execute('afd-batch', { commands })`.
  - The new registry has no `executeStream`; test streaming against `createMcpServer`.
  - Meta-tool names (`afd-call`, `afd-batch`, `afd-pipe`, `afd-discover`, `afd-detail`) are reserved for commands.

- **`createCommandRegistry`'s `execute`, `executeBatch` and `executeStream`** (#1747). They run none of the server engine's steps (input validation, middleware, contexts, approval and result metadata) and skip the exposure check when the context names no interface, so their results can differ from production. Run commands with `createDirectRegistry` from `@lushly-dev/afd-server` (or `/direct`), adding `tools: createDirectToolSurface()` for the MCP tool surface and running batches with `execute('afd-batch', { commands })`; app-to-app calls go through `createAppCallRegistry(commands, { callGrant })`, so `CommandRegistryOptions.callGrant` is deprecated with them. Registering and listing are not deprecated, and the deprecated methods behave as before.
