# Phase 6 step 4e: PostgreSQL MemoryStore (`umbel-store-postgres`)

- Date: 2026-11-30
- Area: phase 6, backends
- Issue: [#3310](https://github.com/lushly-dev/afd/issues/3310)
- Pull request: [#3677](https://github.com/lushly-dev/afd/pull/3677)
- Branch: `t3/umbel-postgres-memory-store`

Implemented the production PostgreSQL `MemoryStore` (`PgMemoryStore`) in
`endpoints/umbel/store-postgres/src/memory/` alongside atomic per-record memory rotation, memory
archive export/import and `check()` verification, partition-keyed lookup tests (`memory_lookup`),
memory canary coverage (`canary`), and exit-scale recall latency measurement:

- **Per-record keys, D82 AD v1/v2, and partition-keyed lookups (`memory/codec.rs`, `codec_aux.rs`):**
  - Each memory record mints a random 256-bit `DataKey` wrapped under the space's current epoch key
    in `memory_keys` and referenced by `memory_records`, `memory_versions` and `memory_terms`.
  - Every canonical access set defines a partition in `memory_partitions` with a partition lookup
    key (`derive_partition_lookup_key`) keying `scope_*`, `content_hash`, `tags`, `terms` and
    `1..=6`-char `prefixes`; `terms` and `prefixes` arrays are padded with OS-random 32-byte values
    to the next power of 2 `>= 16` and sorted.
  - Supports both native AD v2 (mirror-bound `mirror_sha256`) and restored embedded AD v1 records
    for reads, recalls, epoch rotation, and bit-preserving re-export.
- **Writes, bitemporal mutations, reads, and bounded recall (`write.rs`, `mutate.rs`, `read.rs`,
  `recall.rs`):**
  - `write` runs pre-write purge (`PURGE_BEFORE_WRITE`) and expired erase cleanup outside the batch
    transaction, enforces idempotency replay, capture erasure refusal, observation deduplication
    with optional expiry renewal, supersession, and in-transaction quota enforcement with
    `retry_after_ms`.
  - `invalidate`, `confirm`, `get`, `history`, `list`, `left_out` (opening zero keys), `changes`,
    `head`, `usage`, and `counts` honour strict reader isolation and RLS.
  - `list`, `left_out` and `recall` chunk readable partitions at `PARTITION_CHUNK_SIZE = 512` via
    `ROWS FROM (pg_catalog.unnest(...))`, running 1 partition load plus `ceil(partitions / 512) * 3`
    core chunk statements on exact-SQL live recall with `< P` (`P = ceiling.clamp(1, 512)`)
    unindexed rows per chunk, plus batched `memory_keys` lookups per non-empty page, 1 conditional
    batched `memory_changes` author lookup when hits are returned, keyset-paginated host-only
    candidate confirmation, bounded complex-phrase DF confirmation, and `floor(U / P) + 1` bounded
    keyset page queries for `U` unindexed/pending rows per chunk, while capping live readable
    matches at `MAX_RECALL_MATCHES` (`50_000`, `QueryTooBroad`), with host-side phrase / `> 6`-char
    prefix / `-term` confirmation, FTS5-exact reader-scoped BM25, and reader-IDF snippets (`<= 32`
    tokens).
- **Forget, blind `memory-erase`, and atomic erasure outbox (`erase.rs`, `blind.rs`):**
  - `forget`, `sweep`, `reindex`, `erase_targets`, `erase`, `erase_request_{create,get,void}`,
    `erase_dry_run_{record,get}`, `erasures_after`, and `erasure_swept` commit key deletion, row
    removal, tombstones, capture erasures, `Erased` changes, and `memory_erasure_outbox` notices in
    a single PostgreSQL transaction (honouring `testkit`-gated `erasure-before-keys` and
    `forget-keys` crash points).
- **Atomic memory rotation and archives (`memory/rotation.rs`, `archive.rs`, `archive_import.rs`,
  `check.rs`, `testkit_carry.rs`):**
  - `rewrap_memory_units` rotates `memory_keys`, `memory_records`, `memory_versions` and
    `memory_terms` together per record inside one transaction — including epoch-sealed pending
    rows (with or without `memory_keys`) — and `rewrap_memory_partitions_safe` cleans up
    superseded old-epoch `memory_partitions` rows once unreferenced.
  - Native exports preserve `sealed["recordMirror"]` and `sealed["versionMirror"]` (verified
    against archive `metadata` on import, encrypted under the record key, ignored by
    `content_digest`) so AD v2 archive restore preserves bit-for-bit `archive_digest` and
    `content_digest`; readable records from retired-but-kept epochs rewrap onto `current_epoch`;
    unavailable-epoch restores stage epoch-sealed pending-mirror rows that stay rotatable, pass
    `check()`, re-export with preserved source epochs and mirrors, and remain forgettable,
    purgeable and blind-erasable.
    Cross-schema restore conformance binds pending rows through `testkit`-gated
    `carry_memory_keys_after_import` (`Hooks::carry_keys`), with production pending-row binding
    deferred to step 6 (`store-restore --keys`).
- **Conformance fix, tests, and recall measurement (`tests/it/memory_lookup.rs`, `conformance.rs`,
  `canary.rs`, `store/src/conformance/v4/rotation.rs`, `store/src/memory/tokenizer.rs`):**
  - Fixed `v4::rotation::write_more` to give each mid-rotation memory entry a distinct text
    (`written mid-rotation {n}`) so compliant observation deduplication creates `memory_id(100 + n)`
    instead of observing `memory_id(100)`, and exposed `umbel_store::memory::tokenizer::token_spans`
    so snippet highlighting shares `unicode61` character classes byte-for-byte with `tokens()`.
  - Verified on 2026-11-30 against PostgreSQL 17.11 and SoftHSM (`Pkcs11KeyService`): all 11 memory
    conformance groups (55 cases, 0 skips), memory-enabled `admin`/`archive`/`rotation` (17 cases,
    0 skips), `memory_lookup` (66 active cases including 63 independent-review regression tests and
    a golden `umbel-store-embedded`-exported AD v1 fixture with a checked-in generator in
    `store-embedded/tests/it/admin_archive.rs`), and `canary` (14 new memory canaries across
    `PGDATA`, `pg_wal`, and `pg_dump`). Follow-up revision passes hardened blind-erase completeness
    (`erase_target` markers verified by `check()`), AD v1 padded `UV1K`/`UV1E` storage envelopes
    and monotone `256*k + 41` change-byte bucketing, bounded `(record_lookup, record_version)`
    keyset pagination on recall's unindexed scan, and mirror authentication before duplicate-version
    rejection across both host-only and exact-SQL recall paths; every `check-added` defect test was
    proven `failed-as-expected` on its pre-fix tree.
  - Exit-scale recall latency (`measure_exit_scale_memory_recall_latency`, 5,000 records across 16
    partitions, release build): `rare_50` 72.03 ms, `medium_500` 83.18 ms, `phrase_50` 96.78 ms,
    `prefix_500` 97.56 ms, `broad_4450` 176.67 ms median; no host recall cache added so memory
    plaintext is never retained in host RAM past a call.
