# @lushly-dev/afd-client

## 3.4.0

### Minor Changes

- [#5674](https://github.com/lushly-dev/afd/pull/5674) [`42932e3`](https://github.com/lushly-dev/afd/commit/42932e33289e1900a6e6f05cb5400b0f0e6e2e68) Thanks [@Falkicon](https://github.com/Falkicon)! - Add opt-in atomic batch execution (`options.atomic: true`, CLI `afd batch --atomic`, `atomic-batch` 1.0 contract profile, and `afd-batch` schema support) per `spec/atomic-batch.md` ([#276](https://github.com/lushly-dev/afd/issues/276)).

  - Validates all entries up front before executing sequentially (effective concurrency 1 even if `parallelism` > 1).
  - On first failure, rolls back completed mutating entries in reverse order via `undoCommand`/`undoArgs` as ordinary calls (never bypassing approval, confirmation, scope, exposure, `allow`, or context checks), skipping only entries explicitly marked read-only (`mutation: false`), stopping at the first failed or missing undo, and reporting optional `summary.atomic`, `summary.rolledBack`, and `summary.notRolledBack`.
  - Preserves timed-out or cancelled forward entries' own errors (`BATCH_TIMEOUT`/`COMMAND_CANCELLED`) while noting that the failed entry may still have taken effect (`retryable: false`).
  - Node servers (`createMcpServer` and `createMcpHandler`) support `options.atomic: true` by default across the execution engine, `afd-batch`, and `POST /batch`, advertising `"atomic-batch": { "version": "1.0" }` and `options.properties.atomic`. In-process `@lushly-dev/afd-server/direct` registries omit `atomic` from `afd-batch` and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` before any entry runs.
  - `McpClient`, `BrowserMcpClient`, and `afd batch --atomic` check host support before sending `atomic: true` and refuse locally with `UNSUPPORTED_OPTION` on older hosts.
  - Ordinary batches remain backwards-compatible, including unknown batch options and identical result shapes.

- [#5605](https://github.com/lushly-dev/afd/pull/5605) [`355688d`](https://github.com/lushly-dev/afd/commit/355688d332db255b61eef097c4ddbe5bd2bc3e2b) Thanks [@Falkicon](https://github.com/Falkicon)! - Opt into MCP forms for missing required fields with `elicitInput`. Use
  `McpClient.callWithUndo` to offer a known inverse after success. Each action
  keeps its own confirmation and approval checks.

### Patch Changes

- [#5810](https://github.com/lushly-dev/afd/pull/5810) [`bcdfc22`](https://github.com/lushly-dev/afd/commit/bcdfc220d655a54988cc3cba8e8645dc67b27dcc) Thanks [@Falkicon](https://github.com/Falkicon)! - Deliver a handoff message once when `onMessage` throws. The built-in WebSocket and `EventSource` handlers called `onMessage` again with the raw text and could lose the first error. The error now leaves the handler uncaught and does not reach `onError`. A browser reports it and the connection stays open. Node.js ends the process by default, so catch errors inside `onMessage` ([#5704](https://github.com/lushly-dev/afd/issues/5704)).

- [#6066](https://github.com/lushly-dev/afd/pull/6066) [`1ba2af9`](https://github.com/lushly-dev/afd/commit/1ba2af91e160e9017f3cc163f17ce2adfeb1765c) Thanks [@Falkicon](https://github.com/Falkicon)! - Reduce per-call context copies and host-state allocations in `DirectClient.call`, `createDirectRegistry`, MCP server admission, task context creation, and `withContextDefaults`: `DirectClient.call` and `DirectRegistry.execute` now make fewer copies per call (one on the common path, two when stripping call-only keys, `approval`, or snapshotting for `onApprovalNeeded`, while MCP lane `channels` callbacks still bind per channel), host-state updates are batched into a single frozen update (reusing an immutable token for `{ contextState: null }`), stripping call-only keys avoids V8 dictionary-mode `delete` transitions, and `withContextDefaults` copies actor fields directly without allocating `Object.entries` ([#5979](https://github.com/lushly-dev/afd/issues/5979)).
- Updated dependencies [[`9dd1d70`](https://github.com/lushly-dev/afd/commit/9dd1d706786816e3f7e256ad4a6bc22c85041c69), [`b293aa6`](https://github.com/lushly-dev/afd/commit/b293aa6433acd7c3dda318f8255143eefa5373d8), [`42932e3`](https://github.com/lushly-dev/afd/commit/42932e33289e1900a6e6f05cb5400b0f0e6e2e68), [`f3c5107`](https://github.com/lushly-dev/afd/commit/f3c5107c3e25abe4591f51d6720ad63d37743a59), [`5b9767f`](https://github.com/lushly-dev/afd/commit/5b9767f0f8305a3db3e97336e3bcc617ec511954), [`bde68cf`](https://github.com/lushly-dev/afd/commit/bde68cfea4ad3af85c048fa31f914a559d36d6ec), [`5dcf3c8`](https://github.com/lushly-dev/afd/commit/5dcf3c85a265e7b584cefcc47eead3ae8b220333), [`1ba2af9`](https://github.com/lushly-dev/afd/commit/1ba2af91e160e9017f3cc163f17ce2adfeb1765c)]:
  - @lushly-dev/afd-core@3.4.0

## 3.3.0

### Patch Changes

- [#5245](https://github.com/lushly-dev/afd/pull/5245) [`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02) Thanks [@Falkicon](https://github.com/Falkicon)! - Omit JavaScript and declaration maps that pointed to TypeScript sources missing from the npm packages. JavaScript, type declarations and public entry points stay the same.
- Updated dependencies [[`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02), [`ced9c3f`](https://github.com/lushly-dev/afd/commit/ced9c3f845bb8f3f3c16f386372e240a073963dc), [`460328c`](https://github.com/lushly-dev/afd/commit/460328c3c424a0522fd9cda4ee9d4acac912355e)]:
  - @lushly-dev/afd-core@3.3.0

## 3.2.0

### Minor Changes

- [#4295](https://github.com/lushly-dev/afd/pull/4295) [`9981f79`](https://github.com/lushly-dev/afd/commit/9981f79e7d4f124bee7505670c16853d455e227f) Thanks [@Falkicon](https://github.com/Falkicon)! - A browser-safe client, `BrowserMcpClient`, at the new `@lushly-dev/afd-client/browser` entry (and from the root): `call`, `batch` and `pipe` on MCP Streamable HTTP alone, with no `eventsource`, deprecated transport or Node.js builtin in its module graph and a 360,000-byte minified budget. Every call resolves to a result; a lost answer to a call whose tool is not positively read-only is `OUTCOME_UNKNOWN` (`retryable: false`), as `McpClient`'s is. `call()` takes `timeout`, `signal`, `idempotencyKey` and `meta`. `McpClient` and `BrowserMcpClient` now read a `tools/call` result from `structuredContent` when the server sends it, and from the JSON of its text blocks otherwise, so a server that sends a human-readable text block beside its structured result no longer turns every call into a `success` carrying the text ([#1752](https://github.com/lushly-dev/afd/issues/1752)).

- [#4424](https://github.com/lushly-dev/afd/pull/4424) [`6330f04`](https://github.com/lushly-dev/afd/commit/6330f04bd81221fd879fcb78b0a4984eef166632) Thanks [@Falkicon](https://github.com/Falkicon)! - Let an agent read the CLI's output and exit codes, opt-in through `AFD_FORMAT` until the next major release ([#1751](https://github.com/lushly-dev/afd/issues/1751)):

  - `@lushly-dev/afd-client`: `McpClientConfig.refreshToolsOnConnect` (default `true`). Set it to `false` to skip `tools/list` on connect, for a caller that makes one call and exits. Without the tool list no tool counts as read-only, so a call whose outcome is unknown returns `OUTCOME_UNKNOWN`.
  - `@lushly-dev/afd-cli`, the agent contract: `AFD_FORMAT=json` (or `text`) sets the default format and turns on exit codes that are the same for every command:
    - 0: success
    - 1: command failure
    - 2: usage
    - 3: not connected
    - 4: `OUTCOME_UNKNOWN`
    - 130: a stream stopped with Ctrl+C

    Without `AFD_FORMAT` the exit codes and the default format stay as they were: output is text, a batch with a failed command exits 2, `replay` keeps 0, 1 and 2, a stopped stream exits 130, and every other failure exits 1. The 4.0.0 release makes the new codes, and JSON when stdout is not a terminal, the default ([#4265](https://github.com/lushly-dev/afd/issues/4265)).

  - `@lushly-dev/afd-cli`, small changes for everyone:
    - Error messages are reworded as a message and a suggestion, and Commander's `error:` lines read `Error:` followed by `Suggestion:`.
    - The authentication hint after a failed connection, and `afd batch`'s expected-format help, are printed to stderr rather than stdout.
  - `@lushly-dev/afd-cli`, JSON failures: with `-f json`, every failure is a `CommandResult` on stdout with a `code` and a `suggestion`, including the ones the CLI raises itself:
    - `INVALID_COMMAND_ARGS` for a refused argument, option or subcommand;
    - `NOT_CONNECTED` when no server is saved;
    - `CONNECTION_ERROR` or `UNAUTHORIZED` when the server cannot be reached;
    - `INTERNAL_ERROR` for an unexpected exception.

    With `AFD_FORMAT` set, `-f` accepts only `json` or `text`. Without it, any other value still means text.

  - `@lushly-dev/afd-cli`, one-shot commands: `afd call`, `afd batch` and `afd stream` skip `tools/list` when they connect. When `afd call` then loses a result it lists the tools, and a read-only tool's lost result is a retryable transport error, not `OUTCOME_UNKNOWN`.
  - `@lushly-dev/afd-cli`, exports: `runCli(args)`, `EXIT_CODES`, `defaultFormat`, `requestedFormat` and `CreateCliOptions`. `createCli(args, { throwOnUsageError: true })` throws Commander's usage errors instead of printing them; without the option, `createCli()` behaves as before.
  - `@lushly-dev/afd-cli`: spinners stay silent with JSON output, and a connection error's message never shows a URL's password.

- [#4385](https://github.com/lushly-dev/afd/pull/4385) [`8dede7f`](https://github.com/lushly-dev/afd/commit/8dede7f1b133eac201e86720350fbdd2af1a8bd8) Thanks [@Falkicon](https://github.com/Falkicon)! - Reach the TypeScript server's request features from the reference client and the CLI ([#1749](https://github.com/lushly-dev/afd/issues/1749)):

  - `@lushly-dev/afd-client`: `McpClientConfig.authProvider` (the MCP SDK's `AuthProvider` shape) supplies a bearer token before every `streamable-http` request and `stream()`, so a refreshed token needs no new client; on a 401 the client awaits `onUnauthorized` and retries once. The constructor refuses `authProvider` with the `sse` and `http` transports, which take only static headers. `McpClientConfig.fetch` carries `streamable-http` requests and `stream()`. `stream()` takes `meta` (sent as the body's `_meta`) and `confirm` (sent as `Afd-Confirm`). `meta["dev.afd/context"]` runs that one stream in the named context when it has no MCP session ([#4184](https://github.com/lushly-dev/afd/issues/4184)). With `transport: 'direct'` it refuses both options instead of dropping them.
  - `@lushly-dev/afd-cli`: `afd call` takes `--meta key=value` (repeatable) and `--context <name>`; `afd stream` takes `--meta`, `--context <name>` and `--confirm <command>`.

### Patch Changes

- [#4902](https://github.com/lushly-dev/afd/pull/4902) [`157bcd0`](https://github.com/lushly-dev/afd/commit/157bcd0786590325272143788a0fb767914c81bb) Thanks [@Falkicon](https://github.com/Falkicon)! - `StreamableHttpTransport` passes `resources/templates/list` to the server, as it passes `resources/list` and `resources/read`, so a client can read the resource templates a server advertises.
- Updated dependencies [[`82c23f1`](https://github.com/lushly-dev/afd/commit/82c23f1f83de1290c4fbbbc72480868d57a224e0), [`224e5f2`](https://github.com/lushly-dev/afd/commit/224e5f2a1cbfd300490d454ad18558d74956560b), [`c5c7fcd`](https://github.com/lushly-dev/afd/commit/c5c7fcdd177421b41a0ca2bffc6a694cc73d0161), [`2d7083a`](https://github.com/lushly-dev/afd/commit/2d7083a7b8d727b993fbaa1bfa635966a4c7e927)]:
  - @lushly-dev/afd-core@3.2.0

## 3.1.1

### Patch Changes

- Updated dependencies [[`da7f53f`](https://github.com/lushly-dev/afd/commit/da7f53ff69b1a5ac9564a81743535688500a7d05)]:
  - @lushly-dev/afd-core@3.1.1

## 3.1.0

### Minor Changes

- [#3444](https://github.com/lushly-dev/afd/pull/3444) [`dfd4e2e`](https://github.com/lushly-dev/afd/commit/dfd4e2e7a23d18b85ac08f28611f331bc62e3971) Thanks [@Falkicon](https://github.com/Falkicon)! - A scenario step can send `_meta`, so a job can repeat a keyed call ([#3198](https://github.com/lushly-dev/afd/issues/3198)). A step's `meta` holds the `_meta` values for its call, such as `{ dev.afd/idempotencyKey: k1 }`, and step references resolve in it. `afd scenario run` sends it as the request's `_meta`. `InProcessExecutor` passes it to the handler as a fourth argument and sets `context.idempotencyKey` from `dev.afd/idempotencyKey`. A `retry` or `thenRetry` follow-up sends it again. `ScenarioExecutor` refuses a step that has it, because the subprocess CLI cannot send `_meta`. `expect.metadata` checks `result.metadata` the way `data` checks `result.data`, on a success or a failure, so a scenario can assert `metadata.idempotentReplay: true`. `McpClient`'s request options take `meta`, the `_meta` values a `tools/call` sends alongside `idempotencyKey`.

- [#3425](https://github.com/lushly-dev/afd/pull/3425) [`e97e410`](https://github.com/lushly-dev/afd/commit/e97e4105f1de740b55fbfc4b36a225a6573180ce) Thanks [@Falkicon](https://github.com/Falkicon)! - Add the `rawToolsList` option to `StreamableHttpTransportOptions` so hosts talking to untrusted MCP servers can fetch one raw `tools/list` page without SDK auto-pagination, tool caching, or main-thread `outputSchema` validation ([#713](https://github.com/lushly-dev/afd/issues/713)).

- [#3516](https://github.com/lushly-dev/afd/pull/3516) [`a1b5852`](https://github.com/lushly-dev/afd/commit/a1b58525c95dc80e133120c2205faa7b4b5df80f) Thanks [@Falkicon](https://github.com/Falkicon)! - Added opt-in `input_required` support for gated MCP tasks ([#2507](https://github.com/lushly-dev/afd/issues/2507) phase 1, `spec/tasks.md` "Asking a person in a task"):

  - `@lushly-dev/afd-server`: `TaskOptions.allowInput` (default `false`) allows `task: 'optional' | 'required'` commands that also declare `confirmPrompt`, `approval`, or `confirmationMode: 'host-verified'`. Tasks ask confirmation, approval, and host-verified relay questions through `status: 'input_required'` and `tasks/update`, enforce input-specific scope checks (`ScopeView.decideTaskInput`, with resolver `defer` failing closed) on creation, poll, and update, strip `details.approvalToken` for non-approver readers, and atomically gate `handler-started` against `cancel-requested`. While `allowInput` is enabled, `_meta["dev.afd/contract"]` omits `tasks` until the 1.1 profile lands across all languages.
  - `@lushly-dev/afd-client`: `McpClient` handles `status: 'input_required'` in task polling by invoking `onElicitation` and submitting answers through `updateTask()` (`tasks/update`) at most once per question key, returning an `INPUT_REQUIRED` result with `taskId` and `inputRequests` when no elicitation handler is configured.

### Patch Changes

- [#3430](https://github.com/lushly-dev/afd/pull/3430) [`a46da02`](https://github.com/lushly-dev/afd/commit/a46da02bc6a15996747f6533233748c5ebdbaf52) Thanks [@Falkicon](https://github.com/Falkicon)! - AFD-generated trace IDs are now opaque 128-bit cryptographic random values encoded as 32 lowercase hex digits (`spec/dispatch.md`, T1–T3), with no timestamps, invocation-kind prefixes or counters, and every `executeBatch` item and `executePipeline` / `DirectClient.pipe` step receives its own independent trace ID instead of `<batch>-<index>` or `<pipeline>-step-<i>` ([#3297](https://github.com/lushly-dev/afd/issues/3297), [#3406](https://github.com/lushly-dev/afd/issues/3406)). A non-empty `traceId` a trusted `createContext` hook returns is now kept and stamped on the call, as Python and Rust already do (T3), instead of being ignored; a hook that copies a request header into it lets the client choose the trace ID.
- Updated dependencies [[`5a244ef`](https://github.com/lushly-dev/afd/commit/5a244ef25d3dee303f31c3495fd93c45de347893), [`4834325`](https://github.com/lushly-dev/afd/commit/4834325382d56dd5f9451cd0ace290fb30edad0a), [`049479c`](https://github.com/lushly-dev/afd/commit/049479c36547d0f7f96a2562bbab32d8816fa01c), [`60b6422`](https://github.com/lushly-dev/afd/commit/60b6422fda4598caebdbd4da387178376138d3a3), [`a46da02`](https://github.com/lushly-dev/afd/commit/a46da02bc6a15996747f6533233748c5ebdbaf52), [`253975c`](https://github.com/lushly-dev/afd/commit/253975c2ee392241a531bfcc3f0633b0df119e42), [`cf48e3c`](https://github.com/lushly-dev/afd/commit/cf48e3c89f2333bd69ac4b8dc4beb11cc9bdf1a4)]:
  - @lushly-dev/afd-core@3.1.0

## 3.0.0

### Minor Changes

- [#3150](https://github.com/lushly-dev/afd/pull/3150) [`4add1fc`](https://github.com/lushly-dev/afd/commit/4add1fcdc3dacfd490161fd88abb4be31d5a8daa) Thanks [@Falkicon](https://github.com/Falkicon)! - Behaviour change: engine-emitted `VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED` refusals now carry structured `error.recovery` values matching `spec/recovery.md` ([#2612](https://github.com/lushly-dev/afd/issues/2612)).

  - **Contract advertisement ([#1927](https://github.com/lushly-dev/afd/issues/1927)):** `@lushly-dev/afd-core` exports `AFD_CONTRACT_META_KEY`, `TS_SUPPORTED_PROFILES`, `buildServerContract`, `parseServerContract`, `ServerContract`, and `ServerContractProfile`. `@lushly-dev/afd-server` attaches `_meta["dev.afd/contract"]` (core version and active profiles for the serving transport/instance) to both `server/discover` (2026-07-28) and `initialize` (2025). `@lushly-dev/afd-client` exposes `getServerContract()` on `McpClient` and `StreamableHttpTransport`.
  - **Remaining engine error recoveries ([#2612](https://github.com/lushly-dev/afd/issues/2612)):** Schema `VALIDATION_ERROR` carries `fix-input` with `needs` listing failing top-level fields (or `external` for root-only / unexpected-field / `_meta` validation failures), `OUTPUT_BUDGET_EXCEEDED` / `INSUFFICIENT_SCOPE` / `UNAUTHORIZED` / `TASK_TOKEN_EXPIRED` carry `external`, `TIMEOUT` carries `retry` for keyed R3 or `not-started` task deadlines and `external` for unkeyed / started deadlines, and `BATCH_TIMEOUT` / `PIPELINE_TIMEOUT` / `STREAM_TIMEOUT` / `STREAM_ERROR` / `STREAM_ENDED_UNEXPECTEDLY` carry `external`.
  - **HTTP and streaming profile vectors ([#2905](https://github.com/lushly-dev/afd/issues/2905)):** Added shared vector suites for `spec/http.json` and `spec/vectors/streaming.json`, and normalized absent command `data` to `null` in `executeStream` data chunks (S1).
  - **Scenario evaluator matchers and step context ([#2096](https://github.com/lushly-dev/afd/issues/2096)):** `@lushly-dev/afd-testing` adds `containsMatch`, `containsAll` (order-independent distinct-element matching), `notContainsMatch`, `every`, `minLength`, and `maxLength` matchers (counting Unicode code points on strings), unified bracket/dot array path lookup (`items[0].name` and `items.0.name`), and step-level `actor` and `scope` overrides with `${{ steps[...] }}` resolution, per-step isolation, and `follow` inheritance; subprocess/remote CLI executors reject unsupported per-step overrides explicitly.

- [#2334](https://github.com/lushly-dev/afd/pull/2334) [`bb791f8`](https://github.com/lushly-dev/afd/commit/bb791f81fa5b2aaf9cdf9f79c910eae0d4ff0f75) Thanks [@Falkicon](https://github.com/Falkicon)! - Add browser-safe result-state normalisation (`normalizeResultState`, `loadingResultState`) and full `DirectRegistryCommand` metadata (`confirmPrompt`, `examples`, `requires`, `tags`) across `@lushly-dev/afd-client` and `@lushly-dev/afd-server` ([#2274](https://github.com/lushly-dev/afd/issues/2274)).

  - **`@lushly-dev/afd-client` (root and `/direct`):** Export `normalizeResultState` and `loadingResultState` (plus `NormalizedResultState`, `SettledResultState`, `LoadingResultState`, `ReadyResultState`, `EmptyResultState`, `ErrorResultState`, `ResultEnvelopeFields`, `NormalizeResultOptions`, `ResultStateStatus`, `DirectCommandSummary`, and `UnknownToolFailureResult`) to map command results into `loading`, `ready`, `empty`, or `error` states without dropping any `CommandResult` field. Narrow `DirectClient.call()`'s unknown-tool failure arm to `UnknownToolFailureResult`, preserve `DirectCommandSummary[]` metadata on `DirectClient.listCommands()`, and keep `DirectTransport.listTools()` spec-compliant (`title` at top level, display-only `confirmPrompt`/`tags` excluded from `_meta`).
  - **`@lushly-dev/afd-server` (root and `/direct`):** Carry `confirmPrompt`, `examples`, `requires`, and `tags` on `DirectRegistryCommand` returned by `createDirectRegistry().listCommands()`.

- [#2539](https://github.com/lushly-dev/afd/pull/2539) [`e179b98`](https://github.com/lushly-dev/afd/commit/e179b98aff85f0ee7d17e55cdc4fca6cb13d85bc) Thanks [@Falkicon](https://github.com/Falkicon)! - The errors the engines emit carry a structured `recovery` beside their `suggestion` (`spec/recovery.md`, "Engine errors"), and a suggestion names `afd-discover`, `afd-help` or `afd-context-list` only where the caller can call it:
  - `COMMAND_NOT_FOUND` recovers with `afd-discover` over MCP, or `afd-help` in process when it is callable; the in-process `server.execute` and the HTTP `/rpc`, `/batch` and `/stream` lanes no longer suggest `afd-discover`, which they do not serve. The core registry's is `external`.
  - `COMMAND_NOT_IN_CONTEXT` and `CONTEXT_NOT_FOUND` recover with `afd-context-list`, and `CONTEXT_DEPTH_EXCEEDED` with `afd-context-exit` then a retry, each only when the caller can call it.
  - `COMMAND_NOT_EXPOSED`, `CALL_NOT_GRANTED`, `CONFIRMATION_REQUIRED`, an approval a person must give, and `APPROVAL_UNAVAILABLE`'s `no-approval-step` and `admission-mismatch` are `external`.
  - `CONFIRMATION_DECLINED` and a declined approval are `stop`, a DirectClient's `onApprovalNeeded` that answers `false` included, whose suggestion now says not to retry. A hook that throws, rejects or gives no boolean is not a decline: the call stays held, `external`, with its own suggestion.
  - `RATE_LIMITED` from the middleware and the task limit is `retry`, with `afterMs` when the window's end is known; `rateLimitError()` sets the same, rounding the wait up to a whole millisecond.
  - The default MCP instructions say what `error.recovery` is beside the prose.

- [#2864](https://github.com/lushly-dev/afd/pull/2864) [`b96288b`](https://github.com/lushly-dev/afd/commit/b96288b7e861937029f14f295c6c1484e51ee0e7) Thanks [@Falkicon](https://github.com/Falkicon)! - **Idempotency keys: a mutation a caller can safely send twice** ([#2675](https://github.com/lushly-dev/afd/issues/2675), `spec/idempotency.md`). A command declares `idempotency: 'natural'` (a repeat leaves the same state; reported as the MCP annotation `idempotentHint: true`) or `'keyed'` (a repeat with the same key and input is safe), in `_meta.idempotency`, `afd-detail` and `afd-help` (`full`). A caller sends a key in `_meta["dev.afd/idempotencyKey"]`, a meta-tool's `meta` argument, `context.idempotencyKey` in process, DirectClient's and `McpClient`'s `idempotencyKey` call option, or `afd call --idempotency-key`. Every engine validates it (1 to 200 of `A-Z a-z 0-9 . _ ~ -`, else `VALIDATION_ERROR` before confirmation, middleware or handler) and delivers it to the handler; batch items and pipeline steps run under `<key>:<i>` and `<key>:step:<i>`; a command a handler runs through the registry does not inherit it; the journal records it in `idempotencyKey` and replay restores it. `createMcpServer({ idempotency: { store, ttlMs, leaseMs } })` adds the engine's step, between the approval admission check and the handler: a repeat of a `keyed` call with a key is answered from the store with `metadata.idempotentReplay: true`, or refused with the new `IDEMPOTENCY_KEY_REUSED` (another input), `IDEMPOTENCY_IN_PROGRESS` (still running) or `OUTCOME_UNKNOWN` (the first call returned `TIMEOUT`, threw, or outlived its lease), and a `TIMEOUT` on such a call carries `recovery: { kind: 'retry' }`. A server that cannot tell its HTTP callers apart refuses such a call with `UNAUTHORIZED`, anonymous stdio connections never share keys, and `instances: 'multiple'` needs a shared `store`. A direct registry takes a step built with `createIdempotencyStep(options, { clock })`, so a host without one does not bundle it. **Behaviour changes:** the retry middleware now follows the declaration: it repeats a `natural` command, a `keyed` one only when the call carries a key, and any other unless it declares `mutation: true`; `retryMutations: true` still restores retrying everything. `idempotencyKey` is a reserved context name, so declaring a context field of that name now fails at startup, and a `context.idempotencyKey` that host code or `createContext` sets is now validated like a caller's, so a malformed one fails every call with `VALIDATION_ERROR`. A journal entry whose call carried a key hashes it as a member of `contextDigest` instead of listing its name in `keys`, so its hash differs from a recording made before. `afd validate --surface` gains `missing-idempotency`, an info finding for a `mutation: true` command that declares neither value. The three codes join the shared catalog in an `idempotency` profile.

- [#2846](https://github.com/lushly-dev/afd/pull/2846) [`7f994c7`](https://github.com/lushly-dev/afd/commit/7f994c7e4e32c94a210e90669e59824cac0b4221) Thanks [@Falkicon](https://github.com/Falkicon)! - A host can now key a record of its own by the call it describes, and record which approval admitted a held call ([`spec/dispatch.md`](https://github.com/lushly-dev/afd/blob/main/spec/dispatch.md), "The dispatch id", and [`spec/command-metadata.md`](https://github.com/lushly-dev/afd/blob/main/spec/command-metadata.md), "The approval summary").

  - **`context.dispatchId`.** `createMcpServer`, `createDirectRegistry` and the core registry give every call an id: 128 random bits from `crypto.getRandomValues`, as 22 characters of unpadded base64url, never taken from the caller. Each batch item, pipeline step and command a handler runs gets its own; a retry inside the middleware chain keeps it. It is a read-only property of the call's context: a write is ignored and it cannot be redefined, so every middleware, including each part of a `composeMiddleware`, and the handler read the same value. An app call's `callGrant` reads the id its handler will. It is not enumerable: results, journal entries and the journal's context digest are byte for byte what they were.
  - **`onApprovalAccepted(summary, dispatchId)`** on `createApprovalMiddleware`, called when the step admits a held call (a token, an answer over the MCP relay, a `HumanRelay`'s evidence, or DirectClient's private exchange), before the handler. The new `ApprovalSummary` type carries `via`, `command`, `inputDigest`, `approvalId`, and `issuedAt` and `expiresAt` when the evidence has them; it holds no token, nonce or decision id. The step waits for the hook, and a hook that throws or rejects fails the call with `COMMAND_EXECUTION_ERROR` before the handler runs.
  - **`approvalId`** on `onApprovalRequired`'s `ApprovalRequest` and on DirectClient's `DirectApprovalRequest`: the id the call's summary will carry, so the surface that asks a person can keep it beside their answer.

  Breaking for one rare case: `dispatchId` is now a reserved context name, as `spec/context-fields.md` requires from the release that sets the id. A declared context field of that name fails at registration (rename the field), and a context value a host put under it is replaced by the engine's (read the host's own value under another name). Code that builds an `ApprovalRequest` itself, such as a test's fake, now supplies `approvalId`. `spec/vectors/journal-seams.json` no longer lists TypeScript as a gap; every case runs.

- [#2442](https://github.com/lushly-dev/afd/pull/2442) [`3917a96`](https://github.com/lushly-dev/afd/commit/3917a966cff1cdef93dde68b9cef3ace0d676c19) Thanks [@Falkicon](https://github.com/Falkicon)! - Add `CommandError.recovery` (`spec/recovery.md`): the step a suggestion describes, as a `Recovery` union of `call`, `fix-input`, `retry`, `external` and `stop`, so a program can follow it and a test can check it. `error()` takes `recovery`. `isCommandRecovery()` accepts exactly what the schema's `$defs/recovery` does, and `withReadableRecovery()` returns an error as a reader sees it, with every recovery that fails that check removed (rule 7). `RECOVERY_KINDS` lists the kinds. `McpClient` drops a recovery that fails that check from the results, batch items and pipeline steps it returns, since the wire is untrusted.

### Patch Changes

- [#2641](https://github.com/lushly-dev/afd/pull/2641) [`cae3ac1`](https://github.com/lushly-dev/afd/commit/cae3ac179a4ba563024f90dfb29f55748677041d) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd validate --surface` now checks a server's skill catalog against Claude Code's limits when the server declares `io.modelcontextprotocol/skills`. It warns about a catalog of more than 100 skills, which Claude Code applies to every server, and, for the skills Claude Code scans (claude.ai Directory connectors and connectors with organization scanning), about a text file over 100 KB, a skill whose text files total over 400 KB, and a skill it would not load because it holds an archive, another binary file (such as WebP or OTF) or text under `dist/`. Each warning names the skill, the limit and Claude Code. Images, fonts, media and dependency lock files are not counted, and a KB is taken as 1,000 bytes. The check follows `skills/list` pages, counts dynamic skills toward the 100, and reports an entry or file it could not read as not checked; that, too, is a warning. The findings never fail the run unless `--strict` is set, and `--suppress <rule>` or `--suppress <rule>:<skill>` turns one off. `@lushly-dev/afd-testing` exports the check as `checkClaudeCodeSkillLimits`, with `CLAUDE_CODE_SKILL_LIMITS`. `McpClient.request` over `streamable-http` now forwards `skills/list` and `skills/get` instead of answering that the transport does not support them.

- [#2897](https://github.com/lushly-dev/afd/pull/2897) [`989f34f`](https://github.com/lushly-dev/afd/commit/989f34fbafeb19fe7ce3175e73c3cc0d89257cb6) Thanks [@Falkicon](https://github.com/Falkicon)! - **The streamable-http transport passes `resources/list` and `resources/read`.** It answered both with `-32601` ("Method not supported by the streamable-http transport"), so a client could not list or read a server's resources, such as an MCP Apps `ui://` view, over either MCP era. Both now reach the server as `skills/list` and `skills/get` do, and a server's own error comes back as a JSON-RPC error.
- Updated dependencies [[`4add1fc`](https://github.com/lushly-dev/afd/commit/4add1fcdc3dacfd490161fd88abb4be31d5a8daa), [`3f13a98`](https://github.com/lushly-dev/afd/commit/3f13a984e9857444a3ebb1bd5f58299d14050924), [`e179b98`](https://github.com/lushly-dev/afd/commit/e179b98aff85f0ee7d17e55cdc4fca6cb13d85bc), [`b96288b`](https://github.com/lushly-dev/afd/commit/b96288b7e861937029f14f295c6c1484e51ee0e7), [`7f994c7`](https://github.com/lushly-dev/afd/commit/7f994c7e4e32c94a210e90669e59824cac0b4221), [`3917a96`](https://github.com/lushly-dev/afd/commit/3917a966cff1cdef93dde68b9cef3ace0d676c19), [`0dc9bde`](https://github.com/lushly-dev/afd/commit/0dc9bde2e8da5670ce24b5b8f87d00a5a636f68f), [`67f32e8`](https://github.com/lushly-dev/afd/commit/67f32e875872c6da44205e6170bc5dd2d392a609), [`5c9ebec`](https://github.com/lushly-dev/afd/commit/5c9ebec174e8cad39e15ef4f1d99e966bbca38a8)]:
  - @lushly-dev/afd-core@3.0.0

## 2.5.0

### Minor Changes

- [#1591](https://github.com/lushly-dev/afd/pull/1591) [`8c3425d`](https://github.com/lushly-dev/afd/commit/8c3425d880a4894255264a742dc57f447e6fef49) Thanks [@Falkicon](https://github.com/Falkicon)! - App-to-app calls and the `apps` exposure flag (`spec/command-metadata.md`, "App-to-app calls"; Loam phase 5 step 0b, D30).

  - `ExposeOptions.apps` (default `false`) is a command's declaration that another app may call it, and `apps` is a new `context.interface` a host names for an app's call.
  - `createCommandRegistry({ callGrant })` and the new `createAppCallRegistry(commands, { callGrant, ...options })` (in `@lushly-dev/afd-server` and `/direct`, with the `CallGrant` type) take the host's check of the caller's grants. A call with the `apps` interface runs only when the command sets `expose.apps` and `callGrant(command, context)` returns `true`; anything else, including a missing or unexposed command and invalid input, gets one fixed `CALL_NOT_GRANTED` refusal (`ErrorCodes.CALL_NOT_GRANTED`, new in the shared catalog) before lookup, validation and middleware. `createAppCallRegistry` serves no tool surface and answers `hasCommand` for every name, so a `DirectClient` over it never lists names.
  - Everything without the grant check refuses the `apps` interface: `createDirectRegistry` throws for it (its `interface` option's type leaves it out), `DirectClient` and `DirectTransport` refuse to wrap an app-call registry, `createMcpServer`'s in-process `execute` and `executePipeline` answer `CALL_NOT_GRANTED`, and `replayJournal` replays an app call only on a registry whose interface is `apps`.
  - `@lushly-dev/afd-client`: `new DirectClient(registry)` and `new DirectTransport(registry)` throw for a registry whose `interface` is `apps`, since their `allow` option, middleware and `tools/list` would answer an app before the grant check; call an app-call registry's own `execute`.

- [#1497](https://github.com/lushly-dev/afd/pull/1497) [`8f58c33`](https://github.com/lushly-dev/afd/commit/8f58c33e2639aeebff0081921637548e9e73d12b) Thanks [@Falkicon](https://github.com/Falkicon)! - Add the browser-safe afd-client/direct entry for DirectClient, its helpers and types without loading MCP or eventsource.

- [#2308](https://github.com/lushly-dev/afd/pull/2308) [`e2766fc`](https://github.com/lushly-dev/afd/commit/e2766fc2769b331bf18f6d0233b1c56f31e9bffa) Thanks [@Falkicon](https://github.com/Falkicon)! - Fail closed on unannotated tools in `McpClient.call()` and `afd validate --execute` ([#1750](https://github.com/lushly-dev/afd/issues/1750), [#1755](https://github.com/lushly-dev/afd/issues/1755)).

  - `@lushly-dev/afd-client`: `McpClient.call()` now returns `OUTCOME_UNKNOWN` with `retryable: false` (and the underlying code in `details.cause`) when a timeout, dropped connection, HTTP 5xx, JSON-RPC `-32603`, or failed task poll leaves the outcome unknown for any tool not positively declared `_meta.mutation === false` before dispatch (without contradicting destructive or non-read-only markers). Tools declared `_meta.mutation === false` continue to return retryable `TIMEOUT`, `CONNECTION_ERROR`, `HTTP_5xx`, and `INTERNAL_ERROR` failures.
  - `@lushly-dev/afd-cli`: `afd validate --execute` now calls only tools positively marked read-only (`annotations.readOnlyHint === true` or `_meta.mutation === false`, without mutation/destructive/non-read-only markers). Tools without read-only metadata are skipped and reported as `skipped (not marked read-only)`, and combining `--surface` with `--execute` is rejected before connecting.

- [#2034](https://github.com/lushly-dev/afd/pull/2034) [`619909a`](https://github.com/lushly-dev/afd/commit/619909adbb14f7bb3115ce4e6c6ee485676d069e) Thanks [@Falkicon](https://github.com/Falkicon)! - Implement MCP Tasks (MCP 2026-07-28, SEP-2663) across TypeScript core, server and client ([#1971](https://github.com/lushly-dev/afd/issues/1971)):

  - **`@lushly-dev/afd-core`**: Add `TaskSupport` (`'never' | 'optional' | 'required'`), `CommandDefinition.task`, `CommandContext.reportProgress`, `_meta.task` emission in `commandToolMeta`, and registration refusal when `task: 'optional' | 'required'` is combined with `confirmPrompt`, `approval`, or `confirmationMode`.
  - **`@lushly-dev/afd-server`**: Add `TaskStore`, bounded `InMemoryTaskStore`, `TaskOptions`, `taskStore`/`taskOptions` on `createMcpServer` and `createMcpHandler`, `tasks/get`, `tasks/update`, and `tasks/cancel` handlers with principal-binding owner checks, caller-identification guards, scope enforcement, `TASK_TOKEN_EXPIRED` handling, cooperative cancellation, progress reporting, and `afd-detail` `task` metadata.
  - **`@lushly-dev/afd-client`**: Add `tasks?: boolean` on `McpClientConfig` and `StreamableHttpTransportOptions`, automatic `tasks/get` polling with `onTaskProgress`, `AbortSignal`/timeout cancellation, `getTask`/`cancelTask` methods, and `MISSING_CLIENT_CAPABILITY` mapping for `-32021`.

- [#2215](https://github.com/lushly-dev/afd/pull/2215) [`9c3f9f2`](https://github.com/lushly-dev/afd/commit/9c3f9f24c59c50dcd81298545f133825af2c2554) Thanks [@Falkicon](https://github.com/Falkicon)! - Implement per-command output budgets (`spec/output-budgets.md`, rules B1–B8) across TypeScript core, server, and client ([#1989](https://github.com/lushly-dev/afd/issues/1989)):

  - **`@lushly-dev/afd-core`**: Export `OutputBudget`, `AFD_OUTPUT_BUDGET_META_KEY`, and `MAX_OUTPUT_BUDGET_BYTES`; add `CommandDefinition.outputBudget`, `CommandContext.outputBudget`, `ResultMetadata["dev.afd/outputBudget"]`, and `JournalEntry.outputBudget`; validate `outputBudget` on `createCommandRegistry.register`, emit `_meta["dev.afd/outputBudget"]` in `commandToolMeta`, and include `outputBudget` in `createContextDigest` only when present.
  - **`@lushly-dev/afd-server`**: Support `outputBudget` on `defineCommand` and `defineCommandWithSchema` (browser-safe `/define` and `/direct`), validate at definition and registration, reserve `outputBudget` in `contextFields`, read `_meta["dev.afd/outputBudget"]` across MCP `/mcp` and stdio (both eras), AFD HTTP lanes (`/message`, `/rpc`, `/batch`, `/stream`), meta-tools' `meta` argument (`afd-call`, `afd-batch`, `afd-pipe`), and `createDirectRegistry` `execute(..., { outputBudget })`, run the post-handler canonical-JSON check in `runHandler` (replacing over-budget reads with `OUTPUT_BUDGET_EXCEEDED`, appending a `caution` warning on over-budget mutations, attaching `metadata["dev.afd/outputBudget"]`, skipping B5 on buffered `executeStream`), report `outputBudget` in `afd-detail`, `afd-help` (`full`), and `afd-docs`, and record/restore `outputBudget` in the journal and `replayJournal`.
  - **`@lushly-dev/afd-client`**: Add `outputBudget` call option to `DirectCallContext` and `DirectExecuteOptions`, forwarded by `DirectClient.call` and `DirectClient.pipe`.

### Patch Changes

- [#1813](https://github.com/lushly-dev/afd/pull/1813) [`902e5ee`](https://github.com/lushly-dev/afd/commit/902e5ee2cb711bc9f45bf4ffa1b74dc248a0d1eb) Thanks [@Falkicon](https://github.com/Falkicon)! - Fix P0/P1 security, reliability, and Windows compatibility bugs across TypeScript AFD packages:

  - Fail closed with `TOKEN_EXPIRED` in `createAuthMiddleware` when `afd-server`-branded credentials expire instead of falling through to the local `AuthAdapter` session, and propagate admission clock skew on the brand ([#1701](https://github.com/lushly-dev/afd/issues/1701)).
  - Enforce `requiredScopes` on `GET /sse` and post-routing on `resources/*` and `skills/*` handlers ([#1702](https://github.com/lushly-dev/afd/issues/1702)).
  - Guard `handler.admit()` and `handler.preDispatchCheck().decide()` against protocol-relative and malformed `req.url` values ([#1703](https://github.com/lushly-dev/afd/issues/1703)).
  - Bound `$input`/variable expansion nodes, characters, and combined nesting depth in `resolveVariables()` and map limit violations to `VALIDATION_ERROR` in `executePipeline()` ([#1704](https://github.com/lushly-dev/afd/issues/1704)).
  - Defer `FileJournalSink.lastSeq` assignment until `appendFile()` succeeds so failed first appends preserve unterminated/torn tail recovery ([#1705](https://github.com/lushly-dev/afd/issues/1705)).
  - Translate MCP SDK `SdkHttpError` into `HttpStatusError` in `McpClient.request()` so `call()`, `batch()`, and `pipe()` classify HTTP 4xx/5xx responses accurately ([#1706](https://github.com/lushly-dev/afd/issues/1706)).
  - Frame `PipelineResult` `isError` from step failures in `DirectTransport` on tool-surface registries ([#1707](https://github.com/lushly-dev/afd/issues/1707)).
  - Use `cwd` and normalized separators in `findScenarioFiles()` so `afd scenario run`/`validate` work on Windows and directories with glob metacharacters ([#1708](https://github.com/lushly-dev/afd/issues/1708)).

- [#1949](https://github.com/lushly-dev/afd/pull/1949) [`bb6a71b`](https://github.com/lushly-dev/afd/commit/bb6a71b4b37084b94d52d90c659358afac9389fc) Thanks [@Falkicon](https://github.com/Falkicon)! - `devMode` no longer opens a server to every browser origin. It used to turn off the Origin and `Sec-Fetch-Site` checks and turn on CORS with `Access-Control-Allow-Origin: *`; now it only adds exception details to error responses, so a page you visit cannot call your dev server. If a browser app on another origin calls your local server (such as a Vite app on port 5173), restore that by listing it and turning on CORS: `allowedOrigins: ['http://localhost:5173'], cors: true`. `cors` now defaults to `false` instead of following `devMode`, and its header echoes the accepted origin, never `*`. `allowedOrigins` entries must be exact http(s) origins (`scheme://host[:port]`); `*`, `null`, a path or a trailing slash throws when the server is built.

  HTTP sessions stay with the principal that created them. With `auth`, one issuer and subject holds at most `maxSessionsPerOwner` sessions across its client IDs (new option, default 100, never above `maxSessions`); at that quota, or at `maxSessions`, its `initialize` evicts its own least recently used session, never another subject's. Only when the store is full and the caller holds no session is `initialize` refused, with HTTP 503, `Retry-After` and JSON-RPC error `-32000` carrying the request's `id` and `data.code: "SESSION_LIMIT_REACHED"`. `@lushly-dev/afd-client` reports that as the retryable `SESSION_LIMIT_REACHED`, and `connect()` rejects with the new `SessionLimitError` (`retryAfterSeconds`). Without `auth` every caller is one owner, so session behaviour there is unchanged. The server README's "Sessions" section states the rule.

- Updated dependencies [[`ea0cd02`](https://github.com/lushly-dev/afd/commit/ea0cd0276bc784c31f9bf923a7c67a97a06cf3dd), [`d676427`](https://github.com/lushly-dev/afd/commit/d6764276fdabede07f7f9eaf33785e046829a7d4), [`67ca558`](https://github.com/lushly-dev/afd/commit/67ca558ab822145a3ec2f5403b4dc94e1425cc4d), [`8c3425d`](https://github.com/lushly-dev/afd/commit/8c3425d880a4894255264a742dc57f447e6fef49), [`eb33657`](https://github.com/lushly-dev/afd/commit/eb33657896346ece72368a362ded232abae08e36), [`0928fc9`](https://github.com/lushly-dev/afd/commit/0928fc99fa557b4e5dc5b52f25e560c096a2a61a), [`902e5ee`](https://github.com/lushly-dev/afd/commit/902e5ee2cb711bc9f45bf4ffa1b74dc248a0d1eb), [`dcabc87`](https://github.com/lushly-dev/afd/commit/dcabc87a4384dc6229608837f1fcdb1dc502773f), [`67bfdaa`](https://github.com/lushly-dev/afd/commit/67bfdaaef1cd56f30531c66597c950cfb8127eb1), [`7aacc49`](https://github.com/lushly-dev/afd/commit/7aacc498709944a0eef463ef3a10ba7930ce7184), [`619909a`](https://github.com/lushly-dev/afd/commit/619909adbb14f7bb3115ce4e6c6ee485676d069e), [`9c3f9f2`](https://github.com/lushly-dev/afd/commit/9c3f9f24c59c50dcd81298545f133825af2c2554)]:
  - @lushly-dev/afd-core@2.5.0

## 2.4.0

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@2.4.0

## 2.3.0

### Minor Changes

- [#694](https://github.com/lushly-dev/afd/pull/694) [`5917cf5`](https://github.com/lushly-dev/afd/commit/5917cf5625b316c5c67ab5941321267d1de7f01d) Thanks [@Falkicon](https://github.com/Falkicon)! - Add the `@lushly-dev/afd-client/streamable-http` entry point, the package's first for browsers. It exports `StreamableHttpTransport`, `MODERN_PROTOCOL_VERSION` and the types `StreamableHttpTransportOptions`, `StreamableHttpMode`, `Transport`, `McpInitializeResult`, `McpRequest`, `McpResponse`, `McpTool`, `McpToolCallParams`, `McpToolCallResult`, `ElicitationHandler`, `ElicitationRequest` and `ElicitationResponse`, for a browser, web worker or webview that talks to an MCP server. It loads the official MCP SDK's client, but not `McpClient`, the deprecated `sse` and `http` transports or this package's `eventsource` dependency, and its module graph has no Node.js builtin. A test bundles it for the browser and holds it to 340,000 bytes minified. Under a strict Content-Security-Policy it needs no `'unsafe-eval'`, but Zod's probe for `new Function` is reported as a violation unless `config({ jitless: true })` runs first ([#664](https://github.com/lushly-dev/afd/issues/664)). The root entry is unchanged and still exports the transport.

- [#704](https://github.com/lushly-dev/afd/pull/704) [`6c2390e`](https://github.com/lushly-dev/afd/commit/6c2390e33b45a4df11c47f8f9fc7daa9c80a4891) Thanks [@Falkicon](https://github.com/Falkicon)! - `StreamableHttpTransportOptions` gains `fetch`, the function every request goes through, for a host that does not trust the server and must limit what it reads: the SDK reads a response whole, and holds an event stream open with no deadline. Unset, requests use the global `fetch` as before.

- [#585](https://github.com/lushly-dev/afd/pull/585) [`8e2e46f`](https://github.com/lushly-dev/afd/commit/8e2e46f4283d7c9fb3cafbfd0006efbe09495c42) Thanks [@Falkicon](https://github.com/Falkicon)! - Add an optional command `title` (`spec/command-metadata.md`, "Tool titles", [#466](https://github.com/lushly-dev/afd/issues/466)). `defineCommand({ title })` and core `CommandDefinition.title` set a short display label. A command's own MCP tool (individual, and first-class under `hybrid`) carries it as the tool `title`, `afd-detail` reports it, `afd-help` reports it in the `full` format, and `DirectRegistry.listCommands()` includes it. Nothing is derived from the name, so a command without `title` lists exactly as before, and it never appears in `_meta`; grouped tools carry none. The five meta-tools now carry fixed titles from `spec/meta-tools.json`, such as `Call a command` for `afd-call`. `McpTool` gains `title`.

- [#571](https://github.com/lushly-dev/afd/pull/571) [`43c6fc7`](https://github.com/lushly-dev/afd/commit/43c6fc79e71c17eae2ed3286b1756f6543b4694d) Thanks [@Falkicon](https://github.com/Falkicon)! - Bring AFD contexts and the MCP tool surface to the in-process registry ([#527](https://github.com/lushly-dev/afd/issues/527), part 3).

  `createDirectRegistry(commands, { contexts })` takes the same context definitions as `createMcpServer`. The active context is per-call input, never registry state: `registry.execute(name, input, context, { activeContext })` scopes one call, including the commands it runs through `afd-call`, `afd-batch` and `afd-pipe`. An unknown context fails with `CONTEXT_NOT_FOUND` and a command outside it with `COMMAND_NOT_IN_CONTEXT`; without `activeContext` every command is available, as on MCP with no context selected.

  `createDirectToolSurface({ strategy?, firstClassTools?, bootstrap? })`, from `@lushly-dev/afd-server/direct` and the root, is passed as `createDirectRegistry(commands, { tools })`. The registry then gains `listTools({ strategy?, activeContext? })`, which returns the MCP server's own tool list for every strategy, and routes the meta-tools and, under `grouped`, grouped tools through the server's tool router. It registers the context tools when `contexts` is set, which behave as on the stateless MCP 2026-07-28 lane (`persisted: false`), and the bootstrap tools with `bootstrap: true`. The surface lists and routes the commands exposed to the registry's `interface`, where the server uses `expose.mcp`. Without `tools`, `listTools` throws a `TypeError`, and a host that does not import the surface does not bundle the router. Refusals from a registry without a surface no longer point to `afd-discover` or the context tools, which it does not serve.

  `DirectClient` passes a call's `activeContext` to the registry as that call option, on every `pipe()` step and on the approval retry, and never puts it in the command context. `DirectClient.listTools(options?)` forwards to `registry.listTools` with the `allow` predicate applied, and `DirectRegistry` gains the optional `listTools` and the `execute` call option.

  The confirmation gate moved out of `confirmations.ts` into an internal module, so the tool router and the tool list load no Node.js built-in. No public export changed.

### Patch Changes

- [#581](https://github.com/lushly-dev/afd/pull/581) [`2ab549a`](https://github.com/lushly-dev/afd/commit/2ab549a40614f998c9004fe8a103c62e8a8597c2) Thanks [@Falkicon](https://github.com/Falkicon)! - Enforce `DirectClient`'s `allow` on every command a routed tool runs ([#577](https://github.com/lushly-dev/afd/issues/577)).

  Before, `allow` checked only the tool name a call named. With a registry tool surface, a client that allowed `afd-call`, `afd-batch`, `afd-pipe` or a grouped tool could run every command the registry exposed, including commands `allow` refused by name, and `afd-discover` and `afd-detail` described commands the client could not call.

  `createDirectRegistry`'s `execute` takes a new, optional `allow` call option beside `activeContext`: a trusted, in-process predicate over names. When it is set, the registry refuses the name called and every command the call runs that the predicate rejects (the `afd-call` target, each `afd-batch` item, each `afd-pipe` step, a grouped tool's action, and a command a handler runs by passing its own context to `execute`) with the same `COMMAND_NOT_ALLOWED` failure `DirectClient` gives. A grouped tool resolves its action among the permitted commands only, so a refused action reads as unknown (`COMMAND_NOT_FOUND`) and cannot make another ambiguous, and a group with no permitted action is refused as a whole. A throwing predicate denies. `afd-discover`, `afd-detail` and the bootstrap tools leave refused commands out, and `registry.listTools({ allow })` lists neither those commands nor the tool names the predicate rejects. The predicate travels on the call's context as an opaque token under a private symbol, so handlers cannot read or replace it and tool arguments cannot carry one. Without `allow`, nothing changes, and the MCP server is unchanged.

  `DirectClient` passes its `allow` check as that call option on `call()`, on every `pipe()` step and on the approval retry, and to `registry.listTools`, so a grouped tool lists only the actions it permits. A client without `allow` passes nothing. `DirectExecuteOptions` gains `allow`.

  Also fixed: `afd-context-list` sorted the host's contexts array in place; it now sorts a copy. `DirectTransport` answers `tools/list` from the registry's `listTools()` when it has a tool surface, so `McpClient` with `transport: 'direct'` lists the meta-tools and grouped tools it can call, and falls back to one tool per command otherwise.

  `@lushly-dev/afd-core` adds the internal `./internal/direct-allow` subpath, which holds the one `COMMAND_NOT_ALLOWED` refusal both packages give. It is not public API.

- Updated dependencies [[`dc3e085`](https://github.com/lushly-dev/afd/commit/dc3e085a51e2a8a2e1b8b693f1ed1de69d949d65), [`8e2e46f`](https://github.com/lushly-dev/afd/commit/8e2e46f4283d7c9fb3cafbfd0006efbe09495c42), [`5f11192`](https://github.com/lushly-dev/afd/commit/5f111922eee6240e116cbb267bc4d410ba2f2743), [`2ab549a`](https://github.com/lushly-dev/afd/commit/2ab549a40614f998c9004fe8a103c62e8a8597c2), [`0c9192f`](https://github.com/lushly-dev/afd/commit/0c9192feaa7db53cb57f9be72041e784eed09007), [`c80a9b4`](https://github.com/lushly-dev/afd/commit/c80a9b4dc9078f408876ab0250d8d82c40653dc2), [`13c2a8f`](https://github.com/lushly-dev/afd/commit/13c2a8f4294518e4f9b2587206f82a88700a2303), [`7ae2bc2`](https://github.com/lushly-dev/afd/commit/7ae2bc2c08932c3fe074dd3620b53b34326cb291)]:
  - @lushly-dev/afd-core@2.3.0

## 2.2.1

### Patch Changes

- [#479](https://github.com/lushly-dev/afd/pull/479) [`2f90983`](https://github.com/lushly-dev/afd/commit/2f90983dfc41d3b302d0254a02e38b1c297b4b1e) Thanks [@Falkicon](https://github.com/Falkicon)! - Keep DirectClient approval credentials in a private exchange instead of returning them to the gated caller. Public call, pipe and DirectRegistry contexts discard caller-supplied approval evidence; only an affirmative trusted hook enables one verified retry. Preserve in-process CLI approval through the same exchange.

  Use matching client, core and server versions. Applications that submitted approval tokens directly through createDirectRegistry must migrate to DirectClient's onApprovalNeeded hook. Custom registries must support the private exchange; legacy token-in-result failures remain held and are returned without their token.

- Updated dependencies [[`2f90983`](https://github.com/lushly-dev/afd/commit/2f90983dfc41d3b302d0254a02e38b1c297b4b1e)]:
  - @lushly-dev/afd-core@2.2.1

## 2.2.0

### Minor Changes

- [#406](https://github.com/lushly-dev/afd/pull/406) [`9b79b8e`](https://github.com/lushly-dev/afd/commit/9b79b8eac07b10080a0f3b411e79ffffc56219cd) Thanks [@Falkicon](https://github.com/Falkicon)! - Add standard `actor`, `clock` and `random` fields to `CommandContext` ([#271](https://github.com/lushly-dev/afd/issues/271), [#274](https://github.com/lushly-dev/afd/issues/274)).

  - **Core:** `Actor` (`kind`: `human`, `agent`, `service`, `script` or `test`, with optional `id`, `label` and `onBehalfOf`), `Clock`, `RandomSource`, `systemClock`, `systemRandom`, `fixedClock()` (a manual clock with `set` and `advance`), `seededRandom()` (reproducible, not cryptographic) and `withContextDefaults()`. `ResultMetadata` and `TelemetryEvent` gain `actorKind`. The core registry gives handlers a clock and a random source.
  - **Server:** new `clock`, `random` and `actor` options. MCP calls run as `{ kind: 'agent' }` unless the option or `createContext` says otherwise; every context gets a clock and a random source; results carry `metadata.actorKind` (the kind only, never the id). `executionTimeMs`, the telemetry middleware and HTTP session expiry use the clock. `createDirectRegistry()` accepts the same three defaults.
  - **Client:** `DirectClient` accepts `actor` (default `{ kind: 'human' }`), `clock` and `random` (default: the registry's own); a call's own context wins.
  - **Auth:** `createAuthMiddleware` fills `context.actor` from the verified session: a human actor gets the user's `id` and `label`, other actors get `onBehalfOf`.
  - **Testing:** `createTestContext()` sets `actor: { kind: 'test' }`, a clock and a random source (`now` stops the clock); `InProcessExecutor` takes a `context` for every step and runs steps as a test actor. `fixedClock` and `seededRandom` are re-exported.

  The golden wire fixtures now include `"actorKind": "agent"` in result metadata.

  The server engine, `createDirectRegistry()` and the core registry now pass handlers a copy of the caller's context (with the defaults filled in), so changes middleware or handlers make to it no longer show on the caller's object. The CLI talks to servers over MCP, so its calls run as `agent` unless the server's `actor` option or `createContext` says otherwise; the same holds for `ScenarioExecutor`, which runs steps through the CLI.

- [#445](https://github.com/lushly-dev/afd/pull/445) [`50e17b6`](https://github.com/lushly-dev/afd/commit/50e17b60e3334b8d8ae314719e417002aa35bfd3) Thanks [@Falkicon](https://github.com/Falkicon)! - `DirectClient` handles `APPROVAL_REQUIRED` with an `onApprovalNeeded` hook ([#419](https://github.com/lushly-dev/afd/issues/419)). On `true`, the client retries the same call once with `context.approval` set to the result's `details.approvalToken`; on `false`, a hook error or without a hook, it returns the original result unchanged. `pipe()` asks when each gated step is reached. `context.timeout` bounds each attempt, the hook receives the call's `signal`, and a token that expires during the wait returns the retry's `APPROVAL_REQUIRED` (`reason: 'expired'`) without a second retry. New types: `DirectApprovalHook`, `DirectApprovalRequest`.

- [#392](https://github.com/lushly-dev/afd/pull/392) [`cf7fc58`](https://github.com/lushly-dev/afd/commit/cf7fc58dddd8b7005b50cd3a038e49849351eb63) Thanks [@Falkicon](https://github.com/Falkicon)! - Talk MCP 2026-07-28 from the client, CLI and testing tools.

  - `@lushly-dev/afd-client`: new `streamable-http` transport, built on the official MCP TypeScript SDK v2 client. It speaks MCP 2026-07-28 when the server offers it and falls back to the 2025 `initialize` handshake, so `McpClient` now talks to an AFD server's `/mcp` endpoint, the Python and Rust AFD servers, and any official MCP SDK server. It is the default for URLs that do not end in `/sse`; `protocolMode: 'auto' | 'legacy' | 'modern'` controls negotiation. `stream()` on a `/mcp` URL uses the sibling `/stream` path. The `sse` and `http` transports are deprecated and removed in 3.0.
  - `@lushly-dev/afd-cli`: `--transport` accepts `streamable-http`, and `connect`, `call --connect`, `shell` and `scenario run` infer the transport from the URL (`sse` for `/sse`, `http` for `/message`, `streamable-http` otherwise) instead of defaulting to `sse` or `http`.
  - `@lushly-dev/afd-testing`: the mock MCP servers are dual-era. `initialize` echoes a supported requested version (the newest legacy revision otherwise, instead of always `2024-11-05`), and requests carrying MCP 2026-07-28 `_meta` get `server/discover`, `resultType`, `serverInfo`, cache fields and `-32022` for unsupported versions.

- [#435](https://github.com/lushly-dev/afd/pull/435) [`0e66fdb`](https://github.com/lushly-dev/afd/commit/0e66fdb5e666f7c36037a4d126374161f563807f) Thanks [@Falkicon](https://github.com/Falkicon)! - Enforce `confirmPrompt` (`spec/command-metadata.md`, "Confirmations").

  - **Server:** `createMcpServer` and `createMcpHandler` take `confirmations` (`'off'` by default, `'enforce'` or `'require-human'`) and `confirmationKey`. A call that reaches a command with `confirmPrompt` runs only after the user accepts an MCP elicitation, through an `input_required` result on `/mcp` or a server-side elicitation on a 2025 stdio connection. Under `'enforce'` the caller can instead acknowledge: `confirm: true` on the tool, `afd-call` or a grouped tool, `confirm: [names]` on `afd-batch` and `afd-pipe`, `_meta["dev.afd/confirm"]`, or the `Afd-Confirm` header on `/rpc`, `/batch` and `/stream`. Otherwise the call fails with `CONFIRMATION_REQUIRED` or `CONFIRMATION_DECLINED` before the handler runs. Gated tools advertise the optional `confirm` argument.
  - **Client:** `McpClient` takes `onElicitation` to answer servers' form elicitations on the `streamable-http` transport. Without it, an `input_required` result becomes an `INPUT_REQUIRED` failure carrying the server's `inputRequests`.
  - **CLI:** at a terminal, the CLI asks a server's yes/no elicitation (`[y/N]`) on stderr; otherwise it declares no elicitation, so the server's error explains how to acknowledge.

### Patch Changes

- Updated dependencies [[`03e4c37`](https://github.com/lushly-dev/afd/commit/03e4c374618d5e9ebe05af96c712d5aa2b7dbef0), [`51f6f73`](https://github.com/lushly-dev/afd/commit/51f6f737cefcc5f4b818e40b39dc675811a81a60), [`f152bb9`](https://github.com/lushly-dev/afd/commit/f152bb93c62a3fe06162705b37abcd0ddfc29fc9), [`9b79b8e`](https://github.com/lushly-dev/afd/commit/9b79b8eac07b10080a0f3b411e79ffffc56219cd), [`d225fee`](https://github.com/lushly-dev/afd/commit/d225fee04831ce8c4404ce2f322a67b639efb1cd)]:
  - @lushly-dev/afd-core@2.2.0

## 2.1.0

### Patch Changes

- [#308](https://github.com/lushly-dev/afd/pull/308) [`b38a9b8`](https://github.com/lushly-dev/afd/commit/b38a9b880058fa5f310005c96593e8ecab107e95) Thanks [@Falkicon](https://github.com/Falkicon)! - Commands carry `destructive`, `confirmPrompt` and `undoable` in both definitions, and every surface reports them consistently ([#275](https://github.com/lushly-dev/afd/issues/275)). The canonical field list is in `spec/command-metadata.md`.

  - `@lushly-dev/afd-core`: `CommandDefinition` gains `destructive` and `confirmPrompt`, which only the Zod definitions had. `McpToolCommandMeta` gains `undoable`.
  - `@lushly-dev/afd-server`: `defineCommand` accepts `undoable`, and `toCommandDefinition()` now keeps `destructive`, `confirmPrompt` and `undoable` instead of dropping the first two. `undoable` is reported in the tool `_meta` (and in each grouped `_meta.actions` entry) when set, like `destructive`. It is also reported by `afd-detail`, `afd-help` with `format: 'full'` and `DirectRegistry.listCommands()`. `afd-help` full also reports `destructive`. `afd-docs` documents all three.
  - `@lushly-dev/afd-cli`: `afd tools` marks tools whose `_meta` sets `destructive` or `undoable`, for example `todo-delete (destructive, undoable)`.
  - `@lushly-dev/afd-client`: `createReconnectingHandoff` falls back to core's `defaultReconnectPolicy` (3 attempts, 1000 ms) when neither the options nor the handoff's `metadata.reconnect` set `maxAttempts` or `backoffMs`. It used to fall back to 5 attempts.

- [#367](https://github.com/lushly-dev/afd/pull/367) [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568) Thanks [@Falkicon](https://github.com/Falkicon)! - Enforce direct MCP call and stream deadlines and cancellation, preserve registry tool schemas and planning metadata, and validate/coalesce MCP session renewal before replaying requests.

- Updated dependencies [[`7277d79`](https://github.com/lushly-dev/afd/commit/7277d79b9c5c999fb0411b1f58909a3e4d721eb3), [`b38a9b8`](https://github.com/lushly-dev/afd/commit/b38a9b880058fa5f310005c96593e8ecab107e95), [`7e56bd0`](https://github.com/lushly-dev/afd/commit/7e56bd09a8ee50ec4e1a72f5a8d337eddb4d9b98), [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568), [`e136261`](https://github.com/lushly-dev/afd/commit/e1362612f12648a0ec6ab0793075f694a0b3e422)]:
  - @lushly-dev/afd-core@2.1.0

## 2.0.0

### Minor Changes

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - `McpClient.batch()` and `pipe()` honour their timeouts and no longer claim that commands failed when the outcome is unknown.

  - The request now waits for `BatchOptions.timeout` or `PipelineOptions.timeoutMs` plus a 5 second margin (exported as `SERVER_DEADLINE_MARGIN_MS`), and never less than the client `timeout`. Both used to time out at the client `timeout` (30 s by default) while the server kept running.
  - **Behavior change:** when the request times out or the connection fails after it was sent, the result is an `OUTCOME_UNKNOWN` failure with `retryable: false` and details of the cause. A batch reports no per-command `results` and zero success and failure counts (it used to report every command as failed); a pipeline carries the error on one pipeline-level step (`index: -1`) instead of marking every step as failed. The server may already have run the writes, so check their effects before retrying.
  - When nothing ran (not connected, a JSON-RPC rejection, an HTTP 4xx), the result is still a definite failure, now with the specific code (`NOT_CONNECTED`, `INVALID_INPUT`, ...) instead of `BATCH_ERROR`/`PIPELINE_ERROR`.
  - `callTool()` and `request()` take an optional `{ timeout }` (`RequestOptions`) for one request.

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Make McpClient and DirectClient return the same structured failures.

  - **JSON-RPC errors map to AFD codes** instead of a retryable `INTERNAL_ERROR` ("contact support") carrying the client stack: -32700 `PARSE_ERROR`, -32600 `INVALID_REQUEST`, -32601 `METHOD_NOT_FOUND`, -32602 `INVALID_INPUT`, -32603 `INTERNAL_ERROR` (retryable), and the AFD server's -32000 `REQUEST_REJECTED` and -32001 `SESSION_NOT_FOUND` (retryable). Other codes are `JSON_RPC_ERROR`. The server's `error.data.suggestion` is used when present, `details.jsonRpcCode` holds the code, and no stack is attached. The HTTP and SSE transports now read the JSON-RPC error body of a non-2xx response (the AFD server sends -32700, -32600, -32000 and -32001 that way) instead of throwing `HTTP error: 400`.
  - Other `call()` failures are specific too: `TIMEOUT` (with the "may still have run" caveat), `NOT_CONNECTED`, `CONNECTION_ERROR`, and `HTTP_<status>` (retryable for 5xx and 429). `request()` throws the new exported `NotConnectedError`, `RequestTimeoutError`, `JsonRpcResponseError` and `HttpStatusError`.
  - **`DirectClient.call()` no longer rejects** when a hand-written registry, a handler or client middleware throws: it returns a `COMMAND_EXECUTION_ERROR` failure without the exception text (via core's `executionFailure`), like `createDirectRegistry()` and the MCP server. `pipe()` records such a step as failed.
  - **`DirectTransport`** (now in its own module, still exported from the package root) answers an unknown tool with a proper `UNKNOWN_TOOL` `CommandResult` (with `suggestion`, `retryable: false`, and the `UnknownToolError` as `data`) instead of the raw `UnknownToolError` JSON that McpClient reported as `TOOL_ERROR`. A throwing registry gives a sanitized `COMMAND_EXECUTION_ERROR` result instead of a JSON-RPC error with the exception message; `tools/call` without a string name gets -32602. `UNKNOWN_TOOL` from `DirectClient` is now also `retryable: false`.
  - **`createReconnectingHandoff()` accepts `McpClient`**: its client parameter is the new `HandoffCommandClient` interface (`call(name, args)`), which both clients satisfy. Passing an `McpClient` used to fail with TS2345.

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Fix McpClient connection lifecycle events, support `transport: 'direct'`, and document which servers McpClient can talk to.

  - **`connected` fires after the tools list is loaded**, so `getTools()` is ready in the handler. A failed tools refresh no longer fails `connect()` (after `connected` had already fired); the list stays empty.
  - Events are delivered to a snapshot of the handlers, so a handler that unsubscribes during delivery no longer makes the next one miss the event.
  - **Less reconnect noise:** failed reconnect attempts no longer each emit `error` and flip the state to `error` and back. Each attempt emits `reconnecting`; when all fail, one `error` ("Max reconnection attempts reached", with the last failure as `cause`) is emitted. Transport errors during connecting are reported once, by `connect()`.
  - **Backoff has a cap and jitter**: `reconnectDelay * 2^(n-1)` plus up to 100 ms of jitter, capped by the new `maxReconnectDelay` option (default 30 s), as in `createReconnectingHandoff()`.
  - **`HttpTransport` detects connection loss**: after 3 consecutive requests that get no HTTP response it reports the connection as closed, so `autoReconnect` now works for the `http` transport.
  - **`transport: 'direct'`** now works instead of throwing: pass `registry` (for example `createDirectRegistry(commands)`), no URL needed. `call()`, `batch()`, `pipe()` and `stream()` run in process (batches and pipelines through core's `executeBatch()`/`executePipeline()`, streams through `executeStream()`). `McpClientConfig.transport` is now typed `'sse' | 'http' | 'direct'` (`McpTransportType`); `'websocket'` and `'stdio'`, which always threw at connect time, are rejected by the type and by the constructor with an error naming the supported transports.
  - The README and API docs now state that McpClient targets AFD servers: it does not implement the MCP Streamable HTTP transport or the legacy SSE `endpoint` event, so servers built on the official MCP SDK (which answer 406/400) need the official SDK client.

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Make `McpClient.stream()` end honestly and parse server-sent events per the spec.

  Behavior changes:

  - **A stream always ends with a `complete` or `error` chunk.** A stream that closes without one now yields a `STREAM_TRUNCATED` error chunk (`retryable: false`) instead of ending silently like a success. `[DONE]` without a `complete` chunk counts as truncated.
  - **A stream's own `timeout` is reported as `STREAM_TIMEOUT`** (`retryable: true`), no longer as `STREAM_CANCELLED`. Aborting `options.signal` is still `STREAM_CANCELLED`.
  - **`stream()` refuses to run before `connect()`**: it yields one `NOT_CONNECTED` error chunk and sends nothing.
  - **`disconnect()` aborts active streams**, which end with `STREAM_CANCELLED`.
  - **The stream URL keeps the base path**: `<base>/stream/<command>`, where `<base>` is the client URL without a trailing `/sse`, `/message` or `/messages` (the Python client's rule). `https://host/api/mcp/sse` used to stream from `https://host/stream/<command>`.
  - **One event is bounded** by the new `maxStreamEventSize` option (default 1 MiB); a larger event ends the stream with `STREAM_EVENT_TOO_LARGE` instead of buffering without limit. Parsing is linear in the stream size (the line buffer is no longer re-scanned on every read).
  - **SSE parsing follows the spec**: `data:` without a space, multi-line `data` fields (joined with `\n`), comments, and CR/CRLF line endings. Events that are not stream chunks are skipped.
  - An HTTP error whose body is an AFD failure (such as the server's `METHOD_NOT_ALLOWED`) is passed through as the error chunk.

  The built-in SSE handoff handler (`sseHandler` with credentials) uses the same parser, so its messages now follow the same rules, and an oversized event reports `SseEventTooLargeError` through `onError` and disconnects.

- [#250](https://github.com/lushly-dev/afd/pull/250) [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470) Thanks [@Falkicon](https://github.com/Falkicon)! - Enforce `DirectCallContext.timeout`, which was documented but ignored. When it passes, the signal the command receives (the caller's `signal` combined with `AbortSignal.timeout`) aborts and the call resolves to a structured `TIMEOUT` failure, even if the command ignores the signal. In `pipe()` the timeout applies per step. Values that are not positive finite numbers are ignored.

  Export an `isUnknownToolError(result)` type guard. `call<T>()` returns `CommandResult<T> | CommandResult<UnknownToolError>`, so the documented `if (result.success) result.data.id` never narrowed; after `isUnknownToolError(result)` is false, `result` is `CommandResult<T>`.

  Minor: a new export; callers that passed `timeout` now get the documented behaviour.

- [#250](https://github.com/lushly-dev/afd/pull/250) [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470) Thanks [@Falkicon](https://github.com/Falkicon)! - Add `createDirectRegistry(commands, options?)` to `@lushly-dev/afd-server`: a `DirectClient`-compatible registry that runs every call through the same execution engine as `createMcpServer` (Zod input validation, middleware, error sanitization, `onCommand`/`onError`). It lists and runs only the commands exposed to one interface (`'agent'` by default; flags a command leaves out fall back to `defaultExpose`) and returns `COMMAND_NOT_EXPOSED` or `COMMAND_NOT_FOUND` otherwise. Hand-written registries that call `command.handler(input)` skipped all of this; the todo-directclient example, the showcase pipeline demo and the `afd-directclient` skill now use `createDirectRegistry`.

  `DirectClient` gains an `allow?: (commandName) => boolean` option. Refused commands return `COMMAND_NOT_ALLOWED` without reaching the registry and are left out of `listCommands()`, `listCommandNames()` and `hasCommand()`. `UNKNOWN_TOOL` failures now carry a `suggestion`.

  Minor: new API and a new opt-in option.

### Patch Changes

- [#232](https://github.com/lushly-dev/afd/pull/232) [`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1) Thanks [@Falkicon](https://github.com/Falkicon)! - Bound fuzzy matching of unknown command names and contain exceptions thrown during input validation. `findSimilarTools` now returns no suggestions for names longer than `MAX_SIMILARITY_INPUT_LENGTH` (128), skips candidates whose length difference rules out the 0.4 threshold, and uses a two-row Levenshtein, so a large name sent to `afd-call`, `afd-detail` or `DirectClient` no longer blocks the event loop for seconds. Error messages echo at most 128 characters of an unknown name (new `truncateName` helper), and the client uses the core matcher instead of its own copy. In the server, an exception thrown by a Zod `.refine`, `.superRefine`, `.transform` or `.preprocess` callback now returns a `VALIDATION_ERROR` result, with the exception text only in `devMode`, instead of rejecting: `/batch` and `afd-batch` no longer answer HTTP 500 after earlier commands in the batch ran, and `afd-pipe` and `/stream` no longer expose raw exception text. A throwing or rejecting `onCommand` or `onError` hook no longer changes a command's result, and handler results are copied instead of mutated, so frozen results work.

- [#255](https://github.com/lushly-dev/afd/pull/255) [`77a829c`](https://github.com/lushly-dev/afd/commit/77a829c531edf4ba352bd570da8ea12bed0cb92b) Thanks [@Falkicon](https://github.com/Falkicon)! - Update the `eventsource` dependency of the SSE transport from 4.x to 5.x. The client calls the same API (the named `EventSource` export and the `fetch` option that adds headers), so its behavior is unchanged. eventsource 5 is ESM only, declares support for Node.js 22.12 or later, and fails the connection if a single SSE line exceeds 100 MB.

- [#253](https://github.com/lushly-dev/afd/pull/253) [`d091ef3`](https://github.com/lushly-dev/afd/commit/d091ef386cbbf141022b805f5382e47fcf94c95c) Thanks [@Falkicon](https://github.com/Falkicon)! - `McpClient.stream()` now runs in the client's MCP session. Over HTTP and SSE it sends the `Mcp-Session-Id` that `initialize` returned, so `/stream/<command>` sees the session's active context (`afd-context-enter`) the way `call()` does. Before, streams carried no session and ran statelessly: a command hidden by the active context could still be streamed. If the server has expired the session (HTTP 404), the client starts a new session and retries the stream once, as it already did for other requests; without a session to renew, the server's structured failure is returned as the error chunk.

  `HttpTransport` and `SseTransport` expose the session as a read-only `sessionId` and can start a new one with `renewSession()`. Both are optional members of the `Transport` interface, so custom transports keep compiling.

- [#250](https://github.com/lushly-dev/afd/pull/250) [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470) Thanks [@Falkicon](https://github.com/Falkicon)! - Make HTTP context scoping per client, add a request-context hook, and make the HTTP transport conform to JSON-RPC.

  Behavior changes in `@lushly-dev/afd-server`:

  - **Context state is per session.** `afd-context-enter`/`exit` no longer change one process-wide stack shared by every HTTP client. When `contexts` are configured, `initialize` on `/message` returns an `Mcp-Session-Id` header; requests that repeat it share that session's stack. Requests without it are stateless: they see no active context, and enter/exit return `SESSION_REQUIRED`. An unknown or expired session ID gets HTTP 404 (JSON-RPC `-32001`). Sessions expire after `sessionIdleTimeoutMs` (default 30 minutes) and are capped by `maxSessions` (default 1000, least recently used evicted). stdio keeps a single stack. Stacks hold at most 16 contexts (`CONTEXT_DEPTH_EXCEEDED`), and re-entering the active context is a no-op.
  - **JSON-RPC notifications get HTTP 202 with an empty body.** A `/message` or `/rpc` message with `"jsonrpc": "2.0"` and no `id` is never answered with a response object. `/message` does not execute such notifications; `/rpc` still runs the command. The simple `/rpc` format without `jsonrpc` is still always answered.
  - **Protocol errors are JSON-RPC error objects** on `/message` and `/rpc`, instead of `{ success: false }` bodies: `-32700` (HTTP 400), `-32600` including batch arrays (HTTP 400), `-32601`, `-32602` and `-32603` (HTTP 200, with the request `id`), and `-32000` for Host/Origin/Content-Type/size rejections (original HTTP status). Recovery guidance is in `error.data.suggestion`. `/batch` and `/stream` keep AFD error bodies.
  - **`GET /stream/<command>` is refused for `mutation: true` commands** with HTTP 405 (`Allow: POST`, code `METHOD_NOT_ALLOWED`), so link prefetchers cannot trigger writes. Use `POST /stream/<command>`.
  - **`/sse` is bounded:** at most `maxSseConnections` (default 100) concurrent connections, then HTTP 503 with `Retry-After`; a `: ping` heartbeat every 25 seconds; closed connections are removed.
  - New `createContext(req)` option: its result is merged into the `CommandContext` of every remotely executed command (`tools/call`, `afd-call`, batch items, pipeline steps, `/rpc`, `/batch`, `/stream`). `traceId`, `signal` and `interface` (now `'mcp'` for remote calls) cannot be overridden. `context.signal` now aborts when an HTTP client disconnects on every route, and stdio passes the MCP request's cancellation signal. Pipeline `$input` no longer exposes the execution context, so request values cannot be copied into step inputs. The rate-limit docs now key on a `createContext` value instead of `traceId` or an unset `userId`.
  - `start()` logs the resolved transport to stderr, because `transport: 'auto'` picks stdio whenever stdin is not a TTY (Docker without `-t`, systemd, pm2, CI) and the HTTP port then never opens. The JSDoc now states the real defaults: `toolStrategy: 'grouped'` and `cors` following `devMode`.

  `@lushly-dev/afd-client`: the HTTP and SSE transports repeat the `Mcp-Session-Id` returned by `initialize`, and when the server answers 404 for a forgotten session they start a new session and retry the request once.

- [#250](https://github.com/lushly-dev/afd/pull/250) [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470) Thanks [@Falkicon](https://github.com/Falkicon)! - Pipeline variable references now follow `spec/pipeline-variables.md` in `executePipeline`, `afd-pipe` and `DirectClient.pipe`.

  **Behavior change: `$input` is the request's own `input`.** `PipelineRequest` has a new optional `input` field (any JSON value, checked in request preflight), and `$input` / `$input.<path>` resolve only to it. Before, `$input` resolved to the executor's context: for `DirectClient.pipe` that was the caller's whole call context, so a step could copy trace IDs, auth or any custom context value into a command input. The context still reaches every command, but no reference can read it. Pass pipeline data as `pipe({ input, steps })`. `PipelineContext.pipelineInput` is now typed `unknown`.

  Other changes:

  - Only whole strings of the reference forms resolve. Other `$` strings such as `$9.99` or `$HOME` used to become `undefined` and are now passed through unchanged; `$$` escapes a literal `$` (`"$$prev"` becomes `"$prev"`); strings over 1024 characters are literals.
  - Paths follow only own keys of plain JSON objects and in-bounds array indices. `constructor.constructor` no longer reaches `Function`, and `__`-prefixed segments, prototype properties, getters and array `length` never resolve.
  - An unresolved reference is omitted from an object and becomes `null` in an array. In `when` conditions it is absent: `$exists` is false and `$eq`/`$ne`/`$gt`/`$gte`/`$lt`/`$lte` are false (`$ne` against a missing field used to be true). A condition operand that is not a reference is absent too.
  - Step inputs or a request `input` nested deeper than 64 levels are rejected with `VALIDATION_ERROR` before any step runs, instead of throwing `RangeError`. Condition evaluation and reference resolution run inside the per-step error handling.
  - Step data is copied with `structuredClone` when it is recorded and when a reference resolves it, so a handler that mutates its input no longer changes an earlier step's recorded data.
  - Resolution moved to a new `pipeline-variables` module; the public exports are unchanged. The `afd-pipe` tool schema documents `input` and the reference syntax.

- [#250](https://github.com/lushly-dev/afd/pull/250) [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470) Thanks [@Falkicon](https://github.com/Falkicon)! - Fix what agents see in `tools/list` and add opt-in bootstrap tools.

  - **`tools/list` schema change.** Command input schemas are now generated in Zod input mode (`zodToJsonSchema(schema, { io })`, default `'input'`; `output` schemas keep output mode). Fields with `.default()` are no longer listed as `required` (the todo example's `todo-list` required `sortBy`, `sortOrder`, `limit` and `offset`), `additionalProperties: false` is no longer added to non-strict objects, and a `.transform()` in an input schema no longer makes `defineCommand` throw; it is advertised by its input type. `examples` are typed as `z.input`. Core `JsonSchema.type` and the DirectClient parameter type now include `'integer'`, which Zod emits for `z.number().int()`, and DirectClient validation accepts integers for it.
  - **Grouped tools.** In the default `grouped` strategy each group tool now carries every action's command name, input schema and metadata (`requires`, `examples`, `mutation`, `outputSchema`, `contexts`) in `_meta.actions`, small groups also inline the per-action schemas as `params.anyOf` branches, and `afd-detail` is listed. Meta-tool schemas are generated from the Zod schemas the router validates, and `afd-batch` now advertises `options.parallelism`.
  - **New `bootstrap` server option** (default `false`). `bootstrap: true` registers `afd-help`, `afd-docs` and `afd-schema` as MCP-exposed tools that describe only the MCP-exposed commands in the active context. `getBootstrapCommands()` and `createAfd{Help,Docs,Schema}Command()` now return `ZodCommandDefinition`s with `expose: { mcp: true }`, so `server.execute('afd-help')` works and no `as unknown as` cast is needed. `afd-schema` with `format: 'typescript'` now returns generated TypeScript input types in `typescript` (confidence 1).
  - **Validation and names.** Invalid `afd-discover` and `afd-detail` arguments (such as `{ search: 123 }` or `{}`) return a `VALIDATION_ERROR` result instead of throwing a `TypeError` (HTTP 500 over HTTP, raw error text over stdio), and `afd-call` validates its arguments the same way; invalid batch and pipeline envelopes keep `INVALID_BATCH_REQUEST`/`INVALID_PIPELINE_REQUEST` and now include the failing paths in `details.errors`. Server creation throws on duplicate command names and on names the server handles itself (`afd-call`, `afd-batch`, `afd-pipe`, `afd-discover`, `afd-detail`; the bootstrap names with `bootstrap: true`; the `afd-context-*` names with `contexts`).

- Updated dependencies [[`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`77a829c`](https://github.com/lushly-dev/afd/commit/77a829c531edf4ba352bd570da8ea12bed0cb92b), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f943a5c`](https://github.com/lushly-dev/afd/commit/f943a5c55edfe16cc5b5e66ef1ec4948cd8cbdcc), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1)]:
  - @lushly-dev/afd-core@2.0.0

## 1.0.0

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@1.0.0

## 1.0.0

### Minor Changes

- ### Breaking Changes
  - **Node.js 22+ required** — dropped Node 20 support, CI tests on 22.x and 24.x
  - **Zod 4** — upgraded from Zod 3. `zod-to-json-schema` replaced with built-in `z.toJSONSchema()`. `ZodEffects` replaced by `ZodPipe` for transforms. Schema introspection uses `.unwrap()`/`.removeDefault()` instead of `._def.innerType`.
  - **eventsource 4** — named import (`{ EventSource }` instead of default), custom `fetch` option for headers instead of `EventSourceInitDict`. `@types/eventsource` removed (types now bundled).

  ### Other Updates
  - TypeScript target bumped to ES2024
  - All dependencies updated to latest: commander 14, conf 15, glob 13, ora 9, jsdom 28, dotenv 17, vite 8, commitlint 20
  - Replaced custom `scripts/release.mjs` with `@changesets/cli` for versioning and changelogs
  - Removed redundant eslint from React example (biome covers React hooks rules)
  - Refactored `direct.ts` — extracted `unknown-tool.ts` and `direct-validation.ts`
  - Refactored `executor.ts` — extracted `validator.ts`
  - CI now runs `pnpm check` (lefthook quality gate) to prevent local/CI desync

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@1.0.0
