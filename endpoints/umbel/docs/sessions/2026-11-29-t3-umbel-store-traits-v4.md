# Phase 6 step 2: store traits version 4 and embedded certification

- Date: 2026-11-29
- Area: phase 6, backends
- Issue: [#3284](https://github.com/lushly-dev/afd/issues/3284)

Work is split into three sequential pull requests following section 11's order:

1. **PR 1 (`t3/umbel-store-traits-v4-phase6`):** Extract `umbel-store-lexical` (`LexicalIndex` generic
   over tantivy `Directory` and `MetaLock`, D139), bump `STORE_TRAITS_VERSION = 4` and
   `SUITE_VERSION = 4` (under D170, because records lane B1 took version 3; D133 amended), split
   `store/src/memory.rs` under the 1,500-line ceiling, fold `ErasureOutbox` into `MemoryStore`, add
   `umbel_store::blocking`, `Backend`, `StoreAdmin`, `KeyAdmin`, `SpaceSnapshot`, archive v1 items and
   digests, `StoreError` v4 variants (`Unavailable`, `Frozen`, `Retired`, `SchemaMismatch`,
   `EpochMissing`, `EpochInUse`, `Unsupported`), `KeyStatus.epochs`, and the eight `umbel_store::state`
   traits (`NonceStore`, `LimitStore`, `PersonStore`, `EventLog`, `CursorStore`, `TaskStore`,
   `UsageStore`, `KeyStore`). Stays clear of `#1931` (D200/D213) by leaving `SCHEMA_SURFACES` and
   `store-traits-1` untouched.
2. **PR 2 (pending):** Embedded backend traits v4 (`EmbeddedBackend`, `StoreAdmin`, durable freeze/retire
   marks, snapshots/export/import, blocking guard, and all eight `umbel_store::state` implementations)
   plus host wiring (`store_blocking`, `store-show`/`store-check` via `StoreAdmin`, host state via
   `umbel_store::state`).
3. **PR 3 (pending):** Conformance suite v4 (38 groups), non-ASCII/mixed-case fixtures, `assert_certified`
   and `certification.v1.json` report builder, `store/tests/conformance_v4.rs`, and embedded backend
   certification (0 failures, 0 skips).
