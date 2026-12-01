# Phase 6 step 4d: PostgreSQL lexical index (`umbel-store-postgres`)

- Date: 2026-11-30
- Area: phase 6, backends
- Issue: [#3309](https://github.com/lushly-dev/afd/issues/3309)
- Pull request: [#3668](https://github.com/lushly-dev/afd/pull/3668)
- Branch: `t3/umbel-pg-lexical-index`

Implemented the PostgreSQL lexical search index (`PgDirectory` and `PgIndex` over
`umbel-store-lexical`) in `endpoints/umbel/store-postgres/` (`umbel-store-postgres`), wired it into
`PgSpaceAdmin` and `canary.rs`, passed the `index`, `exactness`, and
`access::the_index_honours_the_reader_filter` conformance cases (zero skips across all 11
step-4c/4d groups) against separate PostgreSQL content/keyring clusters and SoftHSM, and measured
prefix-walk timing on the eval and hosted-exit corpora:

- **`PgDirectory` and PostgreSQL storage (`index/{directory,storage,storage_gc,codec,locks}.rs`):**
  - Sealed 1 MiB `index_chunks` streamed one row at a time via server-side portals (`tx.bind` +
    `tx.query_portal(1)`) on cold reads and in `store-check` (ordered O(1)-state verification that
    also checks every committed live segment filename exists in `index_files`), verifying
    split-epoch header agreement, per-chunk `epoch == parent.epoch`, contiguous `0..chunk_count`,
    AEAD tags, and exact decrypted byte length before publishing.
  - Segment uploads stream 1 MiB chunks from the retained staging descriptor without holding
    `head FOR UPDATE` across the upload, acquiring `SELECT … FROM head WHERE id = 1 FOR SHARE`
    right before `tx.commit()` to confirm the sealing epoch remains in `live_epochs` and the space
    is neither frozen nor retired.
  - Atomic compare-and-set on `index_meta.generation` for `meta.json` and `.managed.json` (seeding
    `.managed.json = []` at generation 0→1, rejecting duplicate names across live epochs, and
    cross-checking `meta.json`'s `applied` revision against `index_meta.applied_rev` at every
    `generation > 0`).
  - Dedicated-connection `INDEX_WRITER_LOCK` (`AdvisoryNamespace::IndexWriter`, reusing one standby
    dedicated connection across 50 ms contention polls), in-process `META_LOCK`, creation-pin refresh
    under the writer lock, orphan uncommitted segment reconciliation (normalizing hyphenated
    tantivy UUIDs) on aborted drop and next lock acquisition, thread-pinned immutable
    `(generation, files)` snapshots, and monotonic reader generations (`search_epoch_lock`).
  - Deferred deletion using PostgreSQL's `clock_timestamp()` (default 10-minute grace), fail-closed
    purge deleting strictly by verified `name_lookup` keys, a `Drop`-stopped background idle purge
    maintenance thread on `PgIndex` (syncing generation before purging), and reader-side local
    cache pruning on reload.
- **Local plaintext cache (`index/cache.rs`):**
  - Mode-`0700` `<cache_root>/<backend>/<schema>/` and mode-`0600` immutable segment files anchored
    on Unix to validated `rustix::fs` directory descriptors (`NOFOLLOW | DIRECTORY`, `fstat`
    regular-file + `0600` checks), served via a file-backed `CachedFileHandle` (`read_exact_at` on
    Unix) cached in a `Weak<dyn FileHandle>` map.
  - Shared `index_cache_gate` (one global lock order: `index_cache_gate` → `handle_cache` →
    `cache.lifecycle`) serializes cache publication against space retirement so in-flight cold
    reads cannot recreate plaintext or deadlock, bare `PgSpaceAdmin::new(ctx).retire()` removes
    every cache root registered on `ctx`, and cleanup failures surface for retry.
  - `LocalIndexCache::open` sweeps unlocked abandoned `.tmp-*` staging files (coordinated via
    `.cache-sweep.lock`); `PgIndex::open` automatically sweeps unregistered/retired sibling schema
    directories when `ctx.schema()` is registered in `umbel_meta.spaces`.
- **Admin, conformance, canary, and cache tests (`admin.rs`, `tests/it/{cache,cache_hardening,conformance,canary}.rs`):**
  - `PgSpaceAdmin::show()` captures `index_meta` and validated `index_atomic` in its `REPEATABLE READ`
    snapshot so `index`, `totals.chunks`, and reader-filtered `counts.chunks` all come from one
    generation; bare `PgSpaceAdmin::new(ctx).show()` uses a registered section-4.8 cache root under
    `ctx.index_cache_gate` when present, or a pure in-memory snapshot directory (zero `$TMPDIR`
    plaintext) otherwise. `PgIndex::check()` validates every managed live file and required segment
    component derived from `meta.json` incrementally in 1 MiB IEEE CRC-32 ranges.
  - `tests/it/cache.rs` (8 tests) and `tests/it/cache_hardening.rs` (10 tests) cover cross-instance
    reload, multi-chunk > 1 MiB segments, `0700`/`0600` permissions, writer-lock contention, CAS
    conflict, freeze refusal, deferred deletion + idle maintenance purge + fail-closed purge tamper,
    4 tamper vectors (0 bytes written to cache) + missing `meta.json`, mid-rotation `rotate_step(2)`
    + `destroy_epoch(1)`, retired + automatic startup cleanup, orphan reconciliation + remote
    `check()` + bare `show()` + deterministic upload/epoch-switch overlap, concurrent first-open,
    concurrent reads racing `retire()`, missing required `.store` in both `.managed.json` and PG,
    monotonic concurrent + out-of-order reloads, corrupted `generation = 0` refusal, bare filtered
    `show()` snapshot consistency without `$TMPDIR`, superseded `.del` pruning on idle readers when
    a sibling wins DB purge, and prefix-timing vs `TantivyIndex`.
  - `canary.rs` adds `index_title` and `index_body` canaries (zero plaintext in `PGDATA`, `pg_wal`,
    or `pg_dump`).
- **Prefix-timing measurement and decision (section 4.8):**
  - Measured on the real `eval::fixture` corpus (seed `20261101`, 1,050 files, 10 prefixes from
    `spaces/alpha/eval/queries.jsonl`, release build), the pure 4-doc hosted-exit handbook corpus
    (`body:roll*`), and the 1,000-doc augmented run (`body:plat*`) in `tests/it/cache.rs` across
    0 → 500 → 2,000 → 10,000 hidden colliding terms on both `umbel_store_embedded::TantivyIndex`
    (`MmapDirectory`) and `PgIndex`.
  - Both backends inherit D232's per-segment, per-access-token bounded prefix vocabularies from
    `umbel-store-lexical/src/prefix.rs`: zero hidden terms visited (`50 == 50` on `eval::fixture`
    and pure 4-doc hosted-exit; `2050 == 2050` on augmented 1,000-doc) and flat cold/warm latencies
    across 10,000 hidden terms. Decision: no additional per-filter term lists needed in step 4d.
