---
"afd-python": minor
---

### Added

- **`on_command` and `on_error` observer hooks** on `CommandRegistry`, `SimpleRegistry`, `DirectClientOptions`/`DirectClient`, and `create_server` (`spec/vectors/dispatch.json`, [#2788](https://github.com/lushly-dev/afd/issues/2788)): sync or async callbacks receive isolated snapshots after command execution / unhandled failures without mutating caller data or masking command results, closing the remaining Python dispatch hook gap.
- **Contract advertisement (`afd.core.contract`, `McpClient.server_contract`)** ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#contract-advertisement), [#1927](https://github.com/lushly-dev/afd/issues/1927)): `create_server` attaches `_meta["dev.afd/contract"]` (`version` and active `profiles` for the serving transport) on both `server/discover` and `initialize`, and `McpClient` parses and exposes it via `server_contract`.
- **Scenario partial list matchers and step-level `actor` / `scope`** ([`spec/scenarios.md`](https://github.com/lushly-dev/afd/blob/main/spec/scenarios.md), [#2096](https://github.com/lushly-dev/afd/issues/2096)): `afd.testing.scenarios` adds `containsMatch`, `containsAll` (distinct bipartite matching), `notContainsMatch`, `every`, `minLength`, and `maxLength`, unified array path lookup (`line-items[0].name` and `line-items.0.name`), and per-step `actor` and `scope` overrides (`StepActor`, `StepScope`) with step-reference resolution and validation, base-context isolation, and `follow` inheritance.

### Changed

- **Structured `error.recovery` on remaining engine errors** ([`spec/recovery.md`](https://github.com/lushly-dev/afd/blob/main/spec/recovery.md), [#2612](https://github.com/lushly-dev/afd/issues/2612)): `VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED` emit the structured recovery specified for each error.
- **Streamable HTTP route `GET` returns `405 Method Not Allowed` with `Allow: POST`** after Host/Origin validation (H4 before H3, scoped to `streamable_http_path`) ([`spec/http.md`](https://github.com/lushly-dev/afd/blob/main/spec/http.md), [#2905](https://github.com/lushly-dev/afd/issues/2905)), bringing Python to full `http` profile parity alongside the shared `spec/vectors/http.json` and `spec/vectors/streaming.json` suites.
