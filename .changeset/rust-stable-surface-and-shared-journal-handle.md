---
"afd-rust": minor
---

### Breaking changes

- **Typed domain error enums replace `Result<_, String>` across the public API** ([#1761](https://github.com/lushly-dev/afd/issues/1761)). Registration, server construction, authorization configuration, journal sinks, idempotency stores, middleware setup, canonical JSON, clocks, actor parsing, contexts, and skills now return `#[non_exhaustive]` error enums implementing `Display` and `std::error::Error`: `ActorKindParseError`, `RegistryError`, `ContextError`, `MiddlewareError`, `CanonicalJsonError`, `ClockParseError`, `IdempotencyStoreError`, `JournalError`, `server::ServerError`, `server::SkillError`, `server::auth::AuthConfigError`, and `server::auth::JwksLoadError`. `JournalSink`, `IdempotencyStore`, and `server::auth::JwksLoader` trait methods return `JournalError`, `IdempotencyStoreError`, and `JwksLoadError` respectively.
- **All public enums are now `#[non_exhaustive]`** ([#1761](https://github.com/lushly-dev/afd/issues/1761)). Adding variants in minor releases will no longer break downstream `match` expressions.
- **`McpServer::streamable_http_service` and `try_streamable_http_service` return `afd::server::McpHttpService`** ([#1761](https://github.com/lushly-dev/afd/issues/1761)), wrapping `rmcp`'s `StreamableHttpService` behind an `afd`-owned `Clone + Debug` `tower_service::Service` type. `afd::server::rmcp` is explicitly re-exported (tied to `rmcp 3.x`) for callers that need `rmcp` types directly.

### Deprecated

- **Unused TypeScript-port modules, helpers, and type guards are deprecated** (`#[deprecated(since = "0.4.0")]`) for removal in a later breaking release ([#1761](https://github.com/lushly-dev/afd/issues/1761)): `afd::connectors`, `afd::mcp`, the unused `streaming` helpers (`StreamOptions`, `StreamableCommand`, `TimeoutController`, `create_timeout_controller`, `is_*_chunk`, `is_streamable_command`), and TypeScript type-guard ports (`is_batch_*`, `is_command_error`, `is_reconnect_policy`, `is_pipeline_*`, `is_*_condition`, `is_telemetry_event`).

### Changed

- **`FileJournalSink::shared` keeps its open journal file handle between appends** ([#3097](https://github.com/lushly-dev/afd/issues/3097)). Before each append under the lock, the sink verifies the file identity at the journal path (`(dev, ino)` plus `nlink > 0` on Unix; `same-file` `Handle` identity on Windows) and drops and reopens the handle whenever the file has been rotated, atomically replaced, or deleted under the same lock, avoiding per-append `open`/`close` overhead without writing to a rotated or unlinked file. Callers rotating or deleting a shared journal file must hold the same lock file while doing so.
