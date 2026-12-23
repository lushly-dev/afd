# Migrating from afd-npm 3.x to 4.0

## Overview

The nine packages in [afd-npm](https://github.com/lushly-dev/afd/issues/4446)
share a version. All nine changes below are planned. The examples describe
the intended migration while implementation and release remain pending.

## Consumer upgrade order

1. On the compatible 3.x release, check dependency pins, set CLI defaults
   explicitly and migrate registry, database and MCP callers. Test each
   integration against its current server before changing that server.
2. Verify all internal MCP clients on Streamable HTTP before removing legacy
   `/sse` and `/message` endpoints from TypeScript or Python servers.
3. Once 4.0 ships, upgrade the AFD packages you use together. Rebuild adapters,
   type-check tests and exercise scripts with redirected output and failures.

## CLI output and exit codes [#4265](https://github.com/lushly-dev/afd/issues/4265)

### Changed behavior

Pipes and files will default to JSON. Terminals keep text.

### Migration steps

To keep a text
report, change `afd status > status.txt` to `AFD_FORMAT=text afd status > status.txt`.
Set `AFD_FORMAT=json` for machine readers. Either setting also opts into the
new codes on compatible 3.x. Handle success (0), command failure including
partial batch failure (1), usage (2), disconnected (3) and unknown outcome
(4). Check the outcome before retrying a write that returned 4.

## Database defaults [#5008](https://github.com/lushly-dev/afd/issues/5008)

### Changed behavior

Without an explicit upsert list, updates will require an existing row.
HTTP adapters will use PATCH for ordinary updates and derive unmapped paths
from the encoded table name.

### Migration steps

Replace assumptions about `UPSERT_TABLES` and
`DEFAULT_PATH_MAP` with application settings. For example, change the HTTP
options from `{ includeDefaultPaths: true }` to
`{ upsertTables: ['feature_flags'], pathMap: { feature_flags: '/flags' } }`
to preserve PUT and the route for that table. Test with `includeDefaultPaths: false`
on 3.x, then remove that option in 4.0. Pass the same upsert list to memory,
IndexedDB and SQLite adapters.

## Registry execution [#5011](https://github.com/lushly-dev/afd/issues/5011)

### Changed behavior

The command registry will become a catalog. Execution methods and registry
options will leave the catalog API.

### Migration steps

Keep `createCommandRegistry()` for discovery. Move calls to `execute`,
`executeBatch` and `executeStream` off the catalog and configure validation,
middleware and limits on the execution path. Drop `CommandRegistryOptions`.
For example, replace `createTestRegistry(commands)` with
`createDirectTestRegistry(commands)`. Use `createDirectRegistry(commands)`
for direct execution or `createAppCallRegistry` for app calls. Recheck tests
that previously bypassed validation or approval.

## Pipeline streaming options [#5012](https://github.com/lushly-dev/afd/issues/5012)

### Changed behavior

Pipeline steps will lose the unused streaming and progress options.

### Migration steps

Change a step from `{ command: 'note-list', stream: false }` to
`{ command: 'note-list' }` and omit `PipelineOptions.onProgress`. The callback
never ran and `stream: true` already fails. For incremental progress, stream
a single command with its own `StreamCallbacks.onProgress`.

## MCP initialization errors [#5013](https://github.com/lushly-dev/afd/issues/5013)

### Changed behavior

MCP 2026-07-28 has no initialization handshake.

### Migration steps

Delete branches such as
`if (code === McpErrorCodes.SERVER_NOT_INITIALIZED) return initialize()`.
Let the normal error handler run instead. A handler that must interpret
legacy `-32002` responses can check `code === -32002` at the legacy boundary.

## Scenario fields and history [#5014](https://github.com/lushly-dev/afd/issues/5014)

### Changed behavior

The testing package will drop unsupported scenario fields and the status
filter. The list command keeps no run history.

### Migration steps

Remove `isolation`, `dependsOn` and `verify` from scenarios. Set up prerequisites
in steps and assert results there. For example, change
`{ ...base, isolation: 'fresh', dependsOn: ['seed'], verify, steps }` to
`{ ...base, steps: [...setup, ...steps, ...checks] }` with explicit setup and
assertion steps. Drop references to `UNSUPPORTED_SCENARIO_FIELDS`, `Verification`,
`VerificationResult` and `ScenarioReport.verification`. Change
`scenarioList({ status: 'failed' })` to `scenarioList({})` for discovery and
filter saved run reports for failures.
Remove `status` from code that reads the returned filters too.

## Typed database batches [#5015](https://github.com/lushly-dev/afd/issues/5015)

### Changed behavior

The adapter batch API will accept only typed operations.

### Migration steps

Replace REST-shaped `BatchOperation` and mixed `BatchInput` arrays with
`TypedBatchOperation` values. For example, migrate callers on 3.x with
`runBatch`, which will continue to forward typed operations in 4.0.

```ts
// Before
await adapter.batch([{ method: 'GET', path: '/notes/42' }])

// After
await runBatch(adapter, [{ op: 'get', table: 'notes', id: '42' }])
```

Adapter authors will implement `batch(operations: readonly TypedBatchOperation[])`
returning `Promise<BatchResult>`. Replace `batchTyped` and public REST conversion
helpers. The HTTP adapter will keep the existing `POST /batch` wire format.

## Legacy MCP transport [#5337](https://github.com/lushly-dev/afd/issues/5337)

### Changed behavior

The client will retire `transport: 'sse'`, `transport: 'http'`, `SseTransport`
and `HttpTransport` along with the server's dedicated SSE and message routes.

### Migration steps

Move clients off dedicated SSE and message URLs before removing server routes
or legacy transport exports. For a server mounted at the root, change
`createClient({ url: 'https://example.org/sse', transport: 'sse' })` to
`createClient({ url: 'https://example.org/mcp', transport: 'streamable-http' })`.
Verify negotiation, a command call and streamed responses. Preserve
Streamable HTTP event streams and stdio. Record migrations or confirmed
absence of callers in Lushly, Trillium, Umbel, Mechanic, the Violet service,
AFD examples and endpoints before retiring `/sse` and `/message`.

## Convex Auth 0.0.x support [#5386](https://github.com/lushly-dev/afd/issues/5386)

Planned.

## Codemods and completion

No 4.0 codemod is provided here. Review defaults, routing and retry decisions
manually. Each implementation PR must complete its section with verified
examples, deprecation version and date (or absence), and a codemod or lint
rule for mechanical edits or a reason neither works. The last PR checks the
whole guide against the shipped compatibility work and consumer migrations.
