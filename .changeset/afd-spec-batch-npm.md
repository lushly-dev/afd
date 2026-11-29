---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-client": minor
"@lushly-dev/afd-testing": minor
"@lushly-dev/afd-cli": patch
---

Behaviour change: engine-emitted `VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED` refusals now carry structured `error.recovery` values matching `spec/recovery.md` (#2612).

- **Contract advertisement (#1927):** `@lushly-dev/afd-core` exports `AFD_CONTRACT_META_KEY`, `TS_SUPPORTED_PROFILES`, `buildServerContract`, `parseServerContract`, `ServerContract`, and `ServerContractProfile`. `@lushly-dev/afd-server` attaches `_meta["dev.afd/contract"]` (core version and active profiles for the serving transport/instance) to both `server/discover` (2026-07-28) and `initialize` (2025). `@lushly-dev/afd-client` exposes `getServerContract()` on `McpClient` and `StreamableHttpTransport`.
- **Remaining engine error recoveries (#2612):** Schema `VALIDATION_ERROR` carries `fix-input` with `needs` listing failing top-level fields (or `external` for root-only / unexpected-field / `_meta` validation failures), `OUTPUT_BUDGET_EXCEEDED` / `INSUFFICIENT_SCOPE` / `UNAUTHORIZED` / `TASK_TOKEN_EXPIRED` carry `external`, `TIMEOUT` carries `retry` for keyed R3 or `not-started` task deadlines and `external` for unkeyed / started deadlines, and `BATCH_TIMEOUT` / `PIPELINE_TIMEOUT` / `STREAM_TIMEOUT` / `STREAM_ERROR` / `STREAM_ENDED_UNEXPECTEDLY` carry `external`.
- **HTTP and streaming profile vectors (#2905):** Added shared vector suites for `spec/http.json` and `spec/vectors/streaming.json`, and normalized absent command `data` to `null` in `executeStream` data chunks (S1).
- **Scenario evaluator matchers and step context (#2096):** `@lushly-dev/afd-testing` adds `containsMatch`, `containsAll` (order-independent distinct-element matching), `notContainsMatch`, `every`, `minLength`, and `maxLength` matchers (counting Unicode code points on strings), unified bracket/dot array path lookup (`items[0].name` and `items.0.name`), and step-level `actor` and `scope` overrides with `${{ steps[...] }}` resolution, per-step isolation, and `follow` inheritance; subprocess/remote CLI executors reject unsupported per-step overrides explicitly.
