# Phase 6 step 2: store traits version 4 and embedded certification

- Date: 2026-11-29
- Area: phase 6, backends
- Issue: [#3284](https://github.com/lushly-dev/afd/issues/3284)

Work is split into five sequential pull requests following section 11's order (three at first; the
fourth was split off on 2026-11-29 so that each host-state file keeps one implementation, and the
event log took its own on the owner's decision of the same day, so that its trait is amended
first):

1. **PR 1 ([#3328](https://github.com/lushly-dev/afd/pull/3328), merged 2026-11-29):** Extract `umbel-store-lexical` (`LexicalIndex` generic
   over tantivy `Directory` and `MetaLock`, D139), bump `STORE_TRAITS_VERSION = 4` and
   `SUITE_VERSION = 4` (under D170, because records lane B1 took version 3; D133 amended), split
   `store/src/memory.rs` under the 1,500-line ceiling, fold `ErasureOutbox` into `MemoryStore`, add
   `umbel_store::blocking`, `Backend`, `StoreAdmin`, `KeyAdmin`, `SpaceSnapshot`, archive v1 items and
   digests, `StoreError` v4 variants (`Unavailable`, `Frozen`, `Retired`, `SchemaMismatch`,
   `EpochMissing`, `EpochInUse`, `Unsupported`), `KeyStatus.epochs`, and the eight `umbel_store::state`
   traits (`NonceStore`, `LimitStore`, `PersonStore`, `EventLog`, `CursorStore`, `TaskStore`,
   `UsageStore`, `KeyStore`). Stays clear of `#1931` (D200/D213) by leaving `SCHEMA_SURFACES` and
   `store-traits-1` untouched.
2. **PR 2 (`t3/umbel-store-traits-v4-embedded`):** The embedded backend on traits v4:
   `EmbeddedBackend`, `StoreAdmin` (show, check, digests, snapshot, freeze and thaw, export and
   import, retire and its roll-forward; `keys` answers `Unsupported`), the blocking guard at every
   store entry, and `SqliteNonces`, `SqliteLimits`, `SqlitePerson` and `SqliteUsage`, which the host's
   `src/shared/` now delegates to. `store-show` and `store-check` go through `StoreAdmin`. Its review
   (Opus 5.5 and GPT-6.2 Astra, both `high`) changed the draft: imports all or nothing, the archive
   carries the records lane's and memory's own state, retire destroys only what its store recorded and
   never through a link, and `move.lock` waits are bounded. The draft's task, event, cursor and key
   stores were taken out: unwired, the event log wrote another format to the host's own files.
3. **PR 3 ([#3400](https://github.com/lushly-dev/afd/pull/3400), [session](2026-11-29-t3-umbel-store-traits-v4-host-state.md)):** `TaskStore`,
   `CursorStore` and `KeyStore` in `umbel-store-embedded` over the host's existing files and formats,
   with the host's `src/shared/tasks.rs`, cursor files and host keys going through them, and the
   host's own SQLite copies deleted. `EventLog` moved to a pull request of its own, before the
   suite's: its trait does not describe the host's journal and projection yet.
4. **PR 4 ([#3432](https://github.com/lushly-dev/afd/pull/3432), [session](2026-11-29-t3-umbel-event-log.md)):** `EventLog` amended to the
   host's journal and projection (the log numbers and keeps lines, the host's `Projection` says
   what they are), and `FileEventLog` in `umbel-store-embedded` over the host's journal, streams,
   indexes, locks and pending marks, their one implementation.
5. **PR 5 ([#3513](https://github.com/lushly-dev/afd/pull/3513), [session](2026-11-29-t3-umbel-conformance-suite-v4.md)):** Conformance
   suite version 4 (38 groups), non-ASCII and mixed-case fixture ids, `assert_certified` and the
   signed `certification.v1.json` report, fault detection in `store/tests/it/conformance_v4.rs` and
   `store-embedded/tests/it/suite_v4_detects/`, and the embedded backend certified (244 cases, no
   failure, no skip). It closes #3284.
