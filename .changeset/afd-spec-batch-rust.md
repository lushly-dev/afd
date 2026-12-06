---
"afd-rust": minor
---

### Added

- **Contract advertisement (`afd::contract`)** ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#contract-advertisement), [#1927](https://github.com/lushly-dev/afd/issues/1927)): `CONTRACT_META_KEY`, `RUST_SUPPORTED_PROFILES`, `ServerContract`, `ServerContractProfile`, `build_server_contract`, and `parse_server_contract`. `McpServer` attaches `_meta["dev.afd/contract"]` (core version and active profiles for the serving transport) to both `server/discover` and `initialize`.
- **Shared `http` and `streaming` vector suites** (`tests/http_vectors.rs`, `tests/streaming_vectors.rs`, [#2905](https://github.com/lushly-dev/afd/issues/2905)) verifying `spec/vectors/http.json` and `spec/vectors/streaming.json`.

### Changed

- **Structured `error.recovery` on remaining engine errors** ([`spec/recovery.md`](https://github.com/lushly-dev/afd/blob/main/spec/recovery.md), [#2612](https://github.com/lushly-dev/afd/issues/2612)): `VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED` emit the structured recovery specified for each error.
