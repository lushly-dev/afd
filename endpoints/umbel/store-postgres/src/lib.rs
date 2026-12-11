//! `umbel-store-postgres`: Umbel's PostgreSQL store backend (phase 6 specification, section 4).
//!
//! - [`connect`]: verified TLS 1.2/1.3 (`verify-full` on `aws-lc-rs`), SCRAM-SHA-256 with
//!   required `tls-server-end-point` channel binding, Unix sockets with wire-level auth guard
//!   (SCRAM-only when passworded; password-challenge refusal when passwordless, with server
//!   `pg_hba.conf` distinguishing `peer` from `trust`), runtime vs admin role separation, bounded
//!   pooling, session settings, server major/EOL checks and `backends.pooling`.
//! - [`runtime`]: dedicated Tokio runtime wrapper respecting [`umbel_store::blocking::check`]
//!   and safe to drop from an async runtime context.
//! - [`schema`]: validated HMAC-derived space schema names (`us_<26 base32>`), `umbel_meta` and
//!   all 20 per-space tables (`bytea`, `text COLLATE "C"`, `bigint` times, zero `jsonb`).
//! - [`tx`]: transaction-local `search_path = pg_catalog, pg_temp`, `umbel.mode` and
//!   `umbel.reader` via `pg_catalog.set_config`, `head`-row serialisation, and advisory lock keys.
//! - [`migrate`]: admin-role-only idempotent schema v1 creation and upgrade, least-privilege
//!   runtime grants, forced per-command row-level security policies, and schema/RLS inspection.
//! - [`seal`] & [`mirrors`]: XChaCha20-Poly1305 sealing, 256/64-byte padding, HKDF-SHA256
//!   subkey derivation, domain-separated HMAC-SHA256 lookup values, canonical JSON row mirrors
//!   and tamper detection, memory D82 v1/v2 AAD, and attestation MACs.
//! - [`keyservice`]: [`KeyService`] trait with `pkcs11` (`cryptoki` 0.12.1) and `testkit`-gated
//!   in-process `TestKeyService`.
//! - [`keyring`]: `postgres` (key-service wrapped) and `files` keyrings, `pg_control_system()`
//!   cluster separation under the runtime role, 30-second generation-checked zeroizing cache,
//!   period keys and admin-role root-key rotation.
//! - [`rotation`]: crash-safe 4-step epoch rotation under a dedicated-connection advisory lock
//!   lease, `EpochInUse` reference checking across all 17 epoch-bearing tables, and [`PgKeyAdmin`].
//! - [`space`]: shared [`PgSpaceContext`] holding the pool, keyring cache, runtime, and bounded
//!   host-side UTF-8 sorted-id cache ([`SortedIdCache`]).
//! - [`documents`], [`graph`], [`index`], [`admin`]: PostgreSQL implementations of
//!   [`umbel_store::DocumentStore`], [`umbel_store::GraphStore`], [`umbel_store::SearchIndex`]
//!   (`PgIndex` over [`PgDirectory`], 1 MiB sealed chunks, CAS generation, dedicated-connection
//!   `INDEX_WRITER_LOCK`, deferred deletion, and local mode-`0700` cache), and
//!   [`umbel_store::StoreAdmin`] (including MVCC snapshot archive export/import and crash-safe
//!   space retirement).

pub mod admin;
mod archive;
pub mod archive_keys;
mod archive_stream;
pub mod clock;
pub mod connect;
mod connect_tcp;
pub mod documents;
mod documents_codec;
mod epoch_retry;
mod error;
pub mod file_guard;
pub mod graph;
mod import_items;
pub mod index;
pub mod keyring;
pub mod keyservice;
pub mod lane;
pub mod memory;
pub mod meta;
pub mod migrate;
pub mod mirrors;
pub mod move_check;
mod move_prepare;
pub mod move_stream;
pub mod move_stream_import;
pub mod moves;
mod records;
pub mod rotation;
mod rotation_destroy;
mod rotation_meta;
mod rotation_ops;
mod rotation_rows;
pub mod runtime;
pub mod schema;
pub mod seal;
#[cfg(unix)]
mod socket_guard;
pub mod space;
mod space_moves;
pub mod state;
pub mod tx;

pub use admin::PgSpaceAdmin;
#[cfg(feature = "testkit")]
pub use admin::{ShowBeforeBareCountHook, set_show_before_bare_count_hook};
pub use archive::PgSpaceSnapshot;
pub use archive_keys::{
    DestroyedMemoryKey, OpenedArchivedMemory, PgImportReport, UnwrappedArchiveKeys,
    open_archived_memory_v2, unwrap_archive_memory_keys, unwrap_archive_memory_keys_multi,
};
#[cfg(feature = "testkit")]
pub use clock::TestClock;
pub use clock::{FixedClock, MS_PER_DAY, MS_PER_HOUR, PgClock, SystemClock, system_clock};
pub use connect::{
    ConnectionAuthorityCheck, DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS, DEFAULT_LOCK_TIMEOUT_MS,
    DEFAULT_POOL_SIZE, DEFAULT_STATEMENT_TIMEOUT_MS, MIN_SUPPORTED_MAJOR, PgAdminConnection,
    PgConnectConfig, PgDedicatedConnection, PgEndpoint, PgPool, PgRole, PgRoleCredentials,
    PooledPgClient, RoleCheckReport, SUPPORTED_MAJORS, check_pooling_roundtrip,
    check_server_support, today_utc,
};
pub use documents::PgDocumentStore;
pub use file_guard::{read_regular_file_capped, read_secret_file_capped};
pub use graph::PgGraphStore;
#[cfg(feature = "testkit")]
pub use index::{
    AfterAtomicLoadHook, AfterPublishBeforeReopenHook, AfterWritePublishHook,
    BeforeAtomicCasCommitHook, OpenAfterPinHook, ReloadBeforeLockHook, UploadAfterChunkHook,
    set_after_atomic_load_hook, set_after_publish_before_reopen_hook, set_after_write_publish_hook,
    set_before_atomic_cas_commit_hook, set_open_after_pin_hook, set_reload_before_lock_hook,
    set_upload_after_chunk_hook,
};
pub use index::{
    DEFAULT_DELETE_GRACE, INDEX_CHUNK_BYTES, InstanceCacheRoot, PgDirectory, PgIndex,
    PgReadOnlyIndex, cleanup_unregistered_index_caches, cleanup_unregistered_index_caches_from_db,
    remove_space_index_cache,
};
pub use keyring::{
    ATTEST_KEY, DEFAULT_GENERATION_CHECK_INTERVAL, DEFAULT_STATE_LOOKUP_RETENTION_MS,
    EpochAllocError, EpochAllocOutcome, EpochEntryMeta, EpochState, ErasureHorizon,
    FilesHostRotateError, FilesKeyring, HOST_KEY_NAMES, KEYRING_SCHEMA, KEYRING_SCHEMA_VERSION,
    KEYRING_TABLES, Keyring, KeyringBackend, KeyringCache, KeyringCleanupFence, KeyringKind,
    KeyringSeparationReport, KeyringVerifyReport, LivePgVerifyContext,
    MAX_EXTENDED_LONG_LIVED_BYTES, NAMING_KEY, PgHostRotateError, PgKeyringIdentity,
    PostgresKeyring, RootKeyInfo, RootRotatePartialError, RootRotateReport, STATE_LOOKUP_KEY,
    STATE_LOOKUP_PREV_KEY, StateAuthorityProof, StateBindingSnapshot, StateLookupRetireError,
    StatePrimaryIdentity, StateRebindReport, VerifiedBackupSnapshot, check_keyring_separation,
    cleanup_certify_long_lived_keys, has_certify_long_lived_keys, host_key_name, migrate_keyring,
    verify_files_keyring_copy, verify_pg_keyring_dump, verify_pg_keyring_pool,
};
#[cfg(feature = "testkit")]
pub use keyservice::TestKeyService;
pub use keyservice::{
    Destroyed, KeyHandle, KeyService, KeyServiceDescriptor, KeyServiceError, KeyServiceKind,
    KeyState, Pkcs11Config, Pkcs11KeyService, finalize_pkcs11_modules,
};
pub use lane::mirrors::{
    DocStandingMirror, RecordChargeMirror, RecordDecisionMirror, RecordDecisionRowColumns,
    RecordEvidenceMirror, RecordLaneMirror, RecordLaneRowColumns, RecordVectorMirror,
};
pub use memory::PgMemoryStore;
#[cfg(feature = "testkit")]
pub use memory::testkit_carry::carry_memory_keys_after_import;
pub use memory::testkit_carry::carry_memory_keys_between_schemas;
pub use meta::{
    CRATE_NAME, CRATE_VERSION, CertifyScratchRecord, ScratchFault, SpaceEpochDiagnostics,
    StoredCertification, certify_keyring_fingerprint, cleanup_scratch_space_meta,
    delete_certify_scratch, ensure_certify_scratch_table, inspect_space_epochs,
    list_certify_scratch, load_certification, query_row_epoch_for_certify, record_certification,
    record_certify_scratch, register_space, seed_scratch_fault, space_schema_exists,
    try_acquire_certify_lock,
};
pub use migrate::{
    MigrationReport, MigrationStatus, RlsCheckReport, check_database_schemas, check_rls,
    check_schema_version, drop_space_schema, migrate_meta, migrate_space,
};
pub use mirrors::{
    ChangeMirror, ChangeRowColumns, DocumentMirror, DocumentRowColumns, GraphEdgeMirror,
    GraphNodeMirror, IndexAtomicMirror, IndexFileMirror, MemoryChangeMirror,
    MemoryEraseRequestMirror, MemoryErasureOutboxMirror, MemoryKeyMirror, MemoryMarkerMirror,
    MemoryPartitionMirror, MemoryRecordMirror, MemoryRecordRowColumns, MemoryVersionMirror,
    MemoryVersionRowColumns, RecordMirror, RecordRowColumns, composite_row_pk,
};
pub use move_check::{
    check_pg_space_streaming, check_pg_space_streaming_with_index, export_pg_move_aux,
    import_pg_move_aux_for_move,
};
#[cfg(feature = "testkit")]
pub use move_prepare::test_rollback_created_epoch_if_abandoned;
pub use move_stream::{
    PgMoveDigestMode, compute_pg_move_content_digest, stream_pg_frozen_export,
    stream_pg_frozen_export_channel,
};
pub use move_stream_import::{
    import_pg_move_stream, import_pg_move_stream_channel, reseal_archived_memory_v1_to_v2,
};
#[cfg(any(test, feature = "testkit"))]
pub use moves::{transition_move_record_cas, upsert_move_record};
/// Advisory lock key `(classid, objid)` used by [`RotationLease`] and move-record CAS transactions
/// for `schema` (exposed to testkit so tests can match the exact waiter in `pg_locks`, `#257`).
#[cfg(any(test, feature = "testkit"))]
pub fn rotation_lease_lock_key(schema: &SchemaName) -> (i32, i32) {
    tx::advisory_lock_key(tx::AdvisoryNamespace::RotationLease, schema.as_str())
}
pub use moves::{
    MoveCasAction, MoveCasClock, MoveRowAuth, PgSpaceMoveMarks, StoredMoveRecord,
    apply_pg_graph_applied_for_move, insert_aborted_move_tombstone, inspect_pg_head_fast,
    inspect_pg_space_move_marks, list_space_move_records, load_move_record,
    make_move_bound_store_id, parse_move_bound_store_id, pg_server_time_ms, prepare_pg_move_target,
    retire_pg_space_checked, space_lookup_bytes, thaw_pg_space_checked,
    transition_move_record_cas_checked, verify_pg_copying_target,
};
pub use rotation::{DEFAULT_ROTATE_HOURS, MAX_ROTATE_BATCH, PgKeyAdmin, RotationLease};
pub use rotation_ops::{
    MaintenanceCycleError, MaintenanceOutcome, RekeySpaceError, RekeySpaceOutcome,
};
pub use rotation_rows::EPOCH_BEARING_TABLES;
pub use runtime::{PgRuntime, PgWorkerGuard, enter_pg_worker, wait_for_pg_runtimes_exit};
pub use schema::{
    META_SCHEMA, META_TABLES, SCHEMA_VERSION, SPACE_ACCESS_TABLES, SPACE_PRIVILEGED_TABLES,
    SPACE_SHARED_TABLES, STATE_SPACE_NAME, SchemaName, all_space_tables,
};
pub use seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, KEY_BYTES, LookupDomain, LookupKey,
    MemoryAad, MemorySealPart, NONCE_BYTES, PaddingBucket, PartitionLookupKey, SEAL_VERSION,
    TAG_BYTES, ValueAad, access_lookups, attest_mac, canonical_access_json,
    canonical_access_tokens, data_key_wrap_aad, derive_partition_lookup_key,
    derive_space_lookup_key, derive_wrap_key, encode_hex, fill_random, lookup_value, memory_aad,
    mirror_aad, open_memory_part, open_mirror, open_value, pad, padded_len, partition_id_lookup,
    partition_lookup_value, seal_memory_part, seal_mirror, seal_value, unpad, unwrap_data_key,
    verify_attest_mac, wrap_data_key,
};
pub use space::{
    DEFAULT_ID_CACHE_CAPACITY, DEFAULT_ID_CACHE_TTL, PgSpaceContext, SortedIdCache,
    enable_certify_crash_points,
};
pub use state::person::StoredLoginRecord;
pub use state::{
    AuthorityPinnedConn, DEFAULT_INSTANCE_LIVE_TTL_MS, DeploymentInstance, EventConsistencyReport,
    HostKeyBootstrapLock, PgCursorStore, PgDeploymentRegistry, PgEventLog, PgKeyStore,
    PgLimitStore, PgNonceStore, PgPersonStore, PgStateContext, PgStateKeyAdmin, PgStateStores,
    PgTaskStore, PgUsageStore, STATE_ACCESS_TABLES, STATE_EPOCH_TABLES, STATE_SHARED_TABLES,
    StartupKeyLoadFence, StateClockMode, StateHeadRow, StateMoveAbortReport, StateMoveOpLease,
    StateMoveOwnership, all_state_tables, check_state_rls, migrate_state,
    recover_staged_unlinks_in_dir, safe_rmdir_if_empty_in_dir, safe_unlink_in_dir,
    safe_unlink_verified_in_dir, verify_migrated_keys_in_keyring_map, versions_compatible,
};
#[cfg(windows)]
pub use state::{
    WindowsFrozenSqliteSnapshot, capture_windows_sqlite_snapshot,
    safe_unlink_verified_windows_sqlite_file,
};
pub use tx::{
    AdvisoryNamespace, HeadRow, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
    check_readable_head, format_bytea_array, lock_head, next_doc_rev, next_memory_rev,
};
#[cfg(feature = "testkit")]
pub use tx::{CommitFault, begin_read_tx_with_tx_clock_ms, begin_space_write_tx};
