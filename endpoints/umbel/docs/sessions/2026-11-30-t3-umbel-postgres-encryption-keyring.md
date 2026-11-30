# Phase 6 step 4b: PostgreSQL encryption, keyring, key service and key rotation (`umbel-store-postgres`)

- Date: 2026-11-30
- Area: phase 6, backends
- Issue: [#3307](https://github.com/lushly-dev/afd/issues/3307)
- Pull request: [#3638](https://github.com/lushly-dev/afd/pull/3638)
- Branch: `t3/umbel-postgres-encryption-keyring`

Extended `endpoints/umbel/store-postgres/` (`umbel-store-postgres`) to implement phase 6
specification sections 4.6 and 4.7 (owner decisions D138 and D149) and run `#3513`'s conformance
`rotation` group against real PostgreSQL and SoftHSM:

- **Dependencies:** added `cryptoki` `0.12.1` (pulling `cryptoki-sys` `0.5.0` and `libloading`
  `0.8.9`), `hkdf` `0.13.0`, `secrecy` `0.10.3`, and Unix `rustix` `1` (`fs` feature, already in
  `endpoints/umbel/Cargo.lock`). Audited all 5 newly added crates in `endpoints/umbel/Cargo.lock`:
  zero crates younger than the 3-day release age limit (newest is `cryptoki` `0.12.1` from
  2026-09-16), all permissive licenses, MSRV <= 1.85. Added a `testkit` feature gating
  `TestKeyService` and the extractable-key test helper (absent from default builds).
- **Sealing and canonical row mirrors (`seal.rs`, `mirrors.rs`):**
  - XChaCha20-Poly1305 sealing (`[version=1 || 24-byte nonce || ct+tag]`), `PaddingBucket`
    (256-byte `Content`, 64-byte `Identifier`, 4-byte BE length prefix with zero-byte pad check),
    HKDF-SHA256 subkeys (`derive_wrap_key`, `derive_space_lookup_key`,
    `derive_partition_lookup_key`), domain-separated HMAC-SHA256 lookups (`LookupDomain`),
    two-layer AAD binding (`wrapped_key` binds `(space_id, table, row_pk_hex, epoch)`,
    `sealed_mirror` binds `(space_id, table, aad_version)` and carries plaintext `row_id` + all
    plain/lookup columns, value columns bind `(space_id, table, plaintext_row_id, rev, column)`
    without `epoch` so rotation skips re-encrypting large blobs), D82 v1 + mirror-bound v2 memory
    part AAD, and `attest` HMAC-SHA256 helpers.
  - Canonical JSON mirrors with `.verify(...)` for all 15 mirrored space tables (`documents`,
    `records`, `changes`, `graph_nodes`, `graph_edges`, `index_atomic`, `index_files`,
    `memory_partitions`, `memory_keys`, `memory_records`, `memory_versions`, `memory_changes`,
    `memory_markers`, `memory_erase_requests`, `memory_erasure_outbox`).
- **Key service (`keyservice/{mod,pkcs11,test_service}.rs`):**
  - `KeyService` trait (`create`, `wrap`, `unwrap`, `destroy`, `state`, `descriptor`) with
    `Pkcs11KeyService` over `cryptoki` `0.12.1` (verifying `CKM_AES_KEY_GEN` and `CKM_AES_GCM` on
    open, generating non-extractable sensitive AES-256 token keys, checking
    `CKA_NEVER_EXTRACTABLE` / `CKA_EXTRACTABLE` / `CKA_SENSITIVE` / `CKA_ALWAYS_SENSITIVE` on every
    operation, serializing the provider-returned `pIv`, matching objects uniquely by
    `(SECRET_KEY, AES, label, id)`, separating crypto auth failures from transient HSM/session
    errors with session reconnect, and pinning loaded PKCS#11 modules process-wide so OpenSSL/Botan
    TSD destructors never `SIGSEGV` on thread exit while closing sessions on drop) and
    `TestKeyService` under `#[cfg(feature = "testkit")]`.
- **Keyring (`keyring/{mod,cache,pg_migrate,postgres,files}.rs`):**
  - `PostgresKeyring` + admin-only idempotent `migrate_keyring` (`umbel_keyring` schema v1 with
    forced per-command RLS, column-level runtime `GRANT`s enforcing admin-only root rotation at
    the database engine level, and disjoint `umbel-root-` / `umbel-p-` handle prefix `CHECK`
    constraints), epoch keys wrapped under per-period keys and long-lived keys (`naming`, `attest`,
    `state_lookup`, `host:*`) wrapped under the root key, boxed generation-guarded 30-second cache
    (`KeyringCache`) with an exact-deadline `Drop`-stopped idle-expiry reaper (disabling caching if
    the reaper thread cannot spawn), `check_keyring_separation` via `pg_control_system()` under the
    runtime role (failing closed with a `GRANT EXECUTE` hint when revoked), admin-role
    `rotate_root_key` with durable `pending_key_destructions` + commit-uncertainty safety +
    shared/exclusive lock serialization, destruction-boundary root-handle guards, and
    crash-resumable `resume_pending_destructions` for both period and root keys.
  - `FilesKeyring` with cross-process `keyring.lock`, Unix `rustix::fs` component-walked retained
    root-dir fd + anchored `openat`/`mkdirat`/`linkat`/`renameat`/`unlinkat`
    (`O_NOFOLLOW | O_DIRECTORY`, zero TOCTOU), bijective lowercase-hex long-lived filenames,
    two-phase `pending_create` / `destroying` intent markers in `state.json` (resumable via
    `ensure_epoch_key` and `resume_pending_destructions`), create-once hard-link key publication +
    parent directory `fsync`, verified-descriptor zero-overwrite on destruction, and strict
    regular-file `0600` permission checks.
- **Key rotation and RLS amendment (`rotation.rs`, `rotation_rows.rs`, `migrate.rs`):**
  - `PgKeyAdmin` implementing `umbel_store::admin::KeyAdmin`, `RotationLease` on a dedicated
    non-pooled connection (`StoreError::Busy` on contention), safe `initialize_epoch` /
    uncached `verify_current_epoch` separation, atomic period selection under the backend period
    lock (`ensure_epoch_key_for_schedule`, never reusing a `destroying`/`destroyed` period), step
    4b RLS readiness verification before counting or destroying epochs, keyring-from-meta state
    reconciliation across every lease entry point (failing closed on missing/retired current epoch
    and validating committed `destroyed` intents under `head FOR UPDATE` + 17-table reference
    counts before replaying deletion), preloading live epoch keys before `head FOR UPDATE`,
    four-step crash-safe rotation across the 14 self-mirrored epoch-bearing tables (moving
    `index_chunks` incrementally within `batch_limit`), and zero-reference verification across all
    17 epoch-bearing tables in `destroy_epoch` (with explicit `Unsupported` if dependent
    `memory_records`/`memory_versions`/`memory_terms` rows exist before step 4e).
  - Amended section 4.5 RLS so `SPACE_PRIVILEGED_TABLES` (`memory_markers`,
    `memory_erase_requests`, `memory_erasure_outbox`) admit `umbel.mode = 'rotation'` alongside
    `derivation`, `admin` and `erase` (while `read` remains closed) so `KeyAdmin` can rotate and
    reference-count their `epoch`/`wrapped_key` columns.
- **Tests:** added `tests/it/{keyring,tamper,rotation,rotation_docs}.rs` to the single integration
  test binary (`#1774`), covering SoftHSM lifecycle + non-extractable refusal, `pg_control_system()`
  separation, root-key rotation + generation eviction + period destruction, `FilesKeyring`
  permissions/symlinks, all section 4.6 row/memory tamper vectors (including `rotate_step` refusing
  tampered rows), auxiliary index/memory rotation + lease contention + `EpochInUse`, and `#3513`'s
  conformance `rotation` group (5 cases, `Hooks::begin_epoch`, `Hooks::sealed_under`, multi-process
  `SIGKILL` `rotate_child`) against PostgreSQL + SoftHSM with zero skips.
