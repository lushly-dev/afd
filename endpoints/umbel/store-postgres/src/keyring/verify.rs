//! Verification of external keyring backup copies (`store-keyring-verify`, phase 6 specification,
//! sections 4.7, 7.1 and 7.2).
//!
//! Opens every key in a deployer-named keyring copy (a `pg_dump --format=plain` SQL file —
//! `COPY`, `--inserts`, `--column-inserts`, or `--rows-per-insert=N` — or restored PostgreSQL
//! keyring database for `postgres` keyrings, verified through [`KeyService`]; or a copied `files`
//! keyring directory for single-machine `files` keyrings), proves that every wrapped entry
//! authenticates and unwraps cleanly (or matches the live key material in constant time for
//! `files`), validates pending-destruction records, and never emits or logs any secret key
//! material.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq as _;
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::connect::PgPool;
use crate::error::{map_pg_error, map_pool_error};
use crate::file_guard::read_regular_file_capped;
use crate::keyring::dump_sql::{
    DumpEpochRow, DumpLongLivedRow, DumpPendingDestructionRow, parse_pg_keyring_dump,
};
use crate::keyring::files::FilesKeyring;
use crate::keyring::files_verify::verify_files_keyring_copy_inner;
use crate::keyring::pg_migrate::{
    KEYRING_SCHEMA_VERSION, KEYRING_TABLES, PERIOD_KEY_PREFIX, ROOT_KEY_PREFIX, VersionState,
    read_keyring_version_state,
};
use crate::keyring::postgres::{epoch_key_aad, long_lived_aad};
use crate::keyring::{
    ATTEST_KEY, EpochState, KeyringKind, NAMING_KEY, STATE_LOOKUP_KEY, StateBindingSnapshot,
    VerifiedBackupSnapshot,
};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, KeyState};
use crate::seal::KEY_BYTES;
use crate::tx::{AdvisoryNamespace, TxAccess, advisory_lock_key, begin_read_tx};

/// Maximum size of a `pg_dump` SQL file accepted by `store-keyring-verify` (64 MiB).
const MAX_DUMP_BYTES: u64 = 64 * 1024 * 1024;

/// Live epoch lifecycle state, `retired_at` timestamp, and SHA-256 unwrapped key fingerprint.
pub type LivePgEpochMeta = (EpochState, Option<i64>, [u8; 32]);

/// Consistent live PostgreSQL keyring snapshot used to validate a backup dump or restored pool.
#[derive(Debug, Clone, Default)]
pub struct LivePgVerifyContext {
    /// Live `(backend_id, schema_name, epoch) -> (EpochState, retired_at, sha256_key_digest)` inventory.
    pub live_epochs: BTreeMap<(String, String, u64), LivePgEpochMeta>,
    /// SHA-256 fingerprints of every live unwrapped long-lived key `(name -> digest)`.
    pub live_long_lived_digests: BTreeMap<String, [u8; 32]>,
    /// Live retired (`destroying` or `destroyed`) period keys `(backend_id, period_id) -> key_handle`
    /// that every verified backup must cover with a retired (`destroying`/`destroyed`) row.
    pub live_retired_periods: BTreeMap<(String, u64), String>,
    /// Live in-flight (`creating`) period reservations `(backend_id, period_id) -> key_handle`
    /// that every verified backup must cover with a matching `creating` row.
    pub live_creating_periods: BTreeMap<(String, u64), String>,
    /// All root handles recorded in live `pending_key_destructions` (`kind IN ('root', 'root_alloc')`).
    pub live_retired_roots: HashSet<String>,
    /// Unfinished root handles (`destroyed_at IS NULL`, `root_alloc` `-1` sentinel, or HSM not yet
    /// `KeyState::Destroyed`) in live `pending_key_destructions` that every verified backup must cover.
    pub live_unfinished_roots: HashSet<String>,
    /// Redacted live `umbel_keyring.move_reservations` verification status
    /// (`"<state>:<move_id>:<revision>"`, never holding `attempt_token`), `None` when absent or on
    /// v2 keyrings.
    pub live_move_reservation: Option<String>,
    /// Live `umbel_keyring.state_binding` row (`Some` when bound on a shared deployment).
    pub live_state_binding: Option<StateBindingSnapshot>,
    /// Live keyring cluster `pg_control_system().system_identifier`, verified on the exact same
    /// connection/transaction as restored-pool verification to refuse self-verification.
    pub live_system_identifier: Option<String>,
}

/// Summary returned by keyring backup verification (never carries key bytes or credentials).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyringVerifyReport {
    /// Kind of keyring verified (`postgres` or `files`).
    pub keyring_kind: KeyringKind,
    /// Copy source format (`"pg_dump"`, `"postgres"`, or `"files"`).
    pub source_kind: &'static str,
    /// Schema/state version read from the copy.
    pub schema_version: u32,
    /// Active root key handle label in the copy (`None` for `files` keyrings).
    pub root_key_handle: Option<String>,
    /// Keyring generation verified in the copy (`Some` for both `postgres` and `files`).
    pub verified_generation: Option<u64>,
    /// Number of long-lived keys verified.
    pub long_lived_verified: usize,
    /// Number of epoch keys verified.
    pub epoch_keys_verified: usize,
    /// Number of period key records checked (`0` for `files` keyrings).
    pub period_keys_checked: usize,
    /// Number of `pending_key_destructions` records validated (`0` for `files` keyrings).
    pub pending_destructions_checked: usize,
    /// Whether the copy's `naming` key matched the live deployment's `naming` key.
    pub naming_matches_live: bool,
    /// Verified `(backend_id, schema_name, epoch)` inventory for conditional timestamp commits.
    pub verified_epochs: HashSet<(String, String, u64)>,
    /// Verified SHA-256 fingerprints of every unwrapped epoch key (`postgres`).
    pub verified_epoch_digests: BTreeMap<(String, String, u64), [u8; 32]>,
    /// Verified long-lived keys `(name -> version)` for conditional timestamp commits (`1` for `files`).
    pub verified_long_lived: BTreeMap<String, u64>,
    /// Verified SHA-256 fingerprints of long-lived keys for conditional timestamp commits.
    pub verified_long_lived_digests: BTreeMap<String, [u8; 32]>,
    /// Retired root handles present in the copy's `pending_key_destructions` (`kind = 'root'`).
    pub verified_pending_roots: HashSet<String>,
    /// Retired/destroying period rows `(backend_id, period_id, key_handle)` present in the copy.
    pub verified_pending_periods: HashSet<(String, u64, String)>,
    /// In-flight `creating` period rows `(backend_id, period_id, key_handle)` present in the copy.
    pub verified_creating_periods: HashSet<(String, u64, String)>,
    /// Redacted move reservation verification status verified in the copy
    /// (`"<state>:<move_id>:<revision>"`, never holding `attempt_token`).
    pub verified_move_reservation: Option<String>,
    /// Verified `umbel_keyring.state_binding` row (`Some` when bound on a shared deployment).
    pub verified_state_binding: Option<StateBindingSnapshot>,
}

impl KeyringVerifyReport {
    /// Build a [`VerifiedBackupSnapshot`] for conditional `record_backup_verified_if_current`.
    #[must_use]
    pub fn snapshot(&self) -> VerifiedBackupSnapshot {
        VerifiedBackupSnapshot {
            expected_root_handle: self.root_key_handle.clone(),
            expected_generation: self.verified_generation,
            verified_epochs: self.verified_epochs.clone(),
            verified_epoch_digests: self.verified_epoch_digests.clone(),
            verified_long_lived: self.verified_long_lived.clone(),
            verified_long_lived_digests: self.verified_long_lived_digests.clone(),
            verified_pending_roots: self.verified_pending_roots.clone(),
            verified_pending_periods: self.verified_pending_periods.clone(),
            verified_creating_periods: self.verified_creating_periods.clone(),
            expected_move_reservation: self.verified_move_reservation.clone(),
            verified_state_binding: self.verified_state_binding.clone(),
        }
    }
}

fn parse_backup_handle(raw: &str, context: &str) -> Result<KeyHandle, StoreError> {
    KeyHandle::parse(raw)
        .map_err(|_| StoreError::Corrupt(format!("invalid key handle in keyring copy ({context})")))
}

fn map_backup_ks_err(err: KeyServiceError, context: &str) -> StoreError {
    match err {
        KeyServiceError::Unavailable(_) => StoreError::Unavailable { retryable: true },
        _ => StoreError::Corrupt(format!(
            "keyring copy {context} failed key-service verification"
        )),
    }
}

fn try_col<'a, T: tokio_postgres::types::FromSql<'a>>(
    row: &'a tokio_postgres::Row,
    idx: usize,
    col_name: &str,
) -> Result<T, StoreError> {
    row.try_get(idx).map_err(|_| {
        StoreError::Corrupt(format!(
            "invalid type or unexpected NULL in restored keyring column `{col_name}`"
        ))
    })
}

/// Constant-time 32-byte key equality via `subtle::ConstantTimeEq`.
pub(crate) fn ct_eq_32(a: &[u8; KEY_BYTES], b: &[u8; KEY_BYTES]) -> bool {
    bool::from(a.ct_eq(b))
}

/// Verify every key of a `files` keyring backup directory copy against `live_keyring`, refusing to
/// verify the live keyring directory itself.
///
/// Validates every `state.epochs` map key and record through the runtime lookup path and compares
/// every live epoch key and long-lived key material against `live_keyring` in constant time.
///
/// # Errors
/// [`StoreError::Invalid`] if `copy_dir` points to `live_dir` or is not a valid directory;
/// [`StoreError::Corrupt`] if any core key, expected live epoch, map key, or key material is
/// missing, wrong size, symlinked, or differs from the live keyring.
pub fn verify_files_keyring_copy(
    copy_dir: &Path,
    live_dir: &Path,
    live_keyring: &FilesKeyring,
    live_naming_key: &[u8; KEY_BYTES],
    expected_live_epochs: &[(String, String, u64)],
) -> Result<KeyringVerifyReport, StoreError> {
    umbel_store::blocking::check()?;
    let copy_canon = fs::canonicalize(copy_dir).map_err(|e| {
        StoreError::Invalid(format!(
            "cannot resolve keyring copy `{}`: {e}",
            copy_dir.display()
        ))
    })?;
    if let Ok(live_canon) = fs::canonicalize(live_dir)
        && copy_canon == live_canon
    {
        return Err(StoreError::Invalid(
            "store-keyring-verify must inspect a backup copy, not the live state/keys/keyring directory".to_owned(),
        ));
    }
    if !copy_canon.join("state.json").is_file() {
        return Err(StoreError::Corrupt(format!(
            "keyring copy `{}` is missing state.json",
            copy_dir.display()
        )));
    }
    verify_files_keyring_copy_inner(
        &copy_canon,
        live_keyring,
        live_naming_key,
        expected_live_epochs,
    )
}

/// Verify every key and pending-destruction record of a restored PostgreSQL keyring database
/// through `key_service`.
///
/// # Errors
/// [`StoreError::SchemaMismatch`] / [`StoreError::Corrupt`] / [`StoreError::Unavailable`] /
/// [`StoreError::Invalid`].
pub fn verify_pg_keyring_pool(
    copy_pool: &PgPool,
    key_service: &dyn KeyService,
    live_naming_key: &[u8; KEY_BYTES],
    expected_live_epochs: &[(String, String, u64)],
    live_ctx: &LivePgVerifyContext,
) -> Result<KeyringVerifyReport, StoreError> {
    umbel_store::blocking::check()?;
    let live_sys_id = live_ctx
        .live_system_identifier
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            StoreError::Invalid(
                "verify_pg_keyring_pool requires a non-empty live_ctx.live_system_identifier \
                 (obtain LivePgVerifyContext via PostgresKeyring::live_verify_context)"
                    .to_owned(),
            )
        })?
        .to_owned();
    let pool = copy_pool.inner().clone();
    let (
        schema_version,
        state_generation,
        root_handle_raw,
        periods,
        long_lived,
        epochs,
        pending_destructions,
        move_reservation,
        copy_state_binding,
    ) = copy_pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let copy_id_row = tx
            .query_one(
                "SELECT system_identifier::text FROM pg_catalog.pg_control_system()",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let copy_id: String =
            try_col::<String>(&copy_id_row, 0, "pg_control_system.system_identifier")?
                .trim()
                .to_owned();
        if copy_id.is_empty() {
            return Err(StoreError::Corrupt(
                "restored keyring cluster reported an empty system_identifier".to_owned(),
            ));
        }
        if copy_id == live_sys_id {
            return Err(StoreError::Invalid(
                "refusing to verify the live keyring cluster against itself; \
                 point `from` at a pg_dump file or a separately restored keyring cluster"
                    .to_owned(),
            ));
        }
        // Acquire the shared `"umbel_keyring:root"` advisory lock BEFORE reading
        // `umbel_keyring.schema_version` (and before `move_verification_status()`, which also
        // takes the same shared root lock) so a concurrent `migrate_keyring_tx` on the restored
        // database (`KEYRING_SCHEMA -> umbel_keyring:root -> keyring tables`) cannot deadlock on
        // `schema_version`.
        let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.execute(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&rk1, &rk2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let version = match read_keyring_version_state(&tx).await? {
            VersionState::MissingTable => {
                return Err(StoreError::SchemaMismatch {
                    found: 0,
                    supported: KEYRING_SCHEMA_VERSION,
                });
            }
            VersionState::EmptyTable => {
                return Err(StoreError::Corrupt(
                    "keyring copy schema_version table is empty".to_owned(),
                ));
            }
            VersionState::Version(v) if v != 2 && v != KEYRING_SCHEMA_VERSION => {
                return Err(StoreError::SchemaMismatch {
                    found: v,
                    supported: KEYRING_SCHEMA_VERSION,
                });
            }
            VersionState::Version(v) => v,
        };
        let move_reservation: Option<String> = if version >= 3 {
            tx.query_one("SELECT umbel_keyring.move_verification_status()", &[])
                .await
                .map_err(|e| crate::keyring::pg_move_keys::map_move_fn_pg_error(&e))?
                .get(0)
        } else {
            None
        };

        let sv_rows = tx
            .query("SELECT id FROM umbel_keyring.schema_version", &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        if sv_rows.len() != 1 || try_col::<i16>(&sv_rows[0], 0, "schema_version.id")? != 1 {
            return Err(StoreError::Corrupt(
                "keyring copy schema_version table must contain exactly one row with id = 1"
                    .to_owned(),
            ));
        }

        let state_rows = tx
            .query(
                "SELECT id, root_key_handle, generation FROM umbel_keyring.state",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if state_rows.is_empty() {
            return Err(StoreError::Corrupt(
                "keyring copy is missing umbel_keyring.state row".to_owned(),
            ));
        }
        if state_rows.len() > 1 || try_col::<i16>(&state_rows[0], 0, "state.id")? != 1 {
            return Err(StoreError::Corrupt(
                "keyring copy umbel_keyring.state table must contain exactly one row with id = 1"
                    .to_owned(),
            ));
        }
        let root_handle_raw: String = try_col(&state_rows[0], 1, "state.root_key_handle")?;
        let gen_i64: i64 = try_col(&state_rows[0], 2, "state.generation")?;
        let state_generation =
            u64::try_from(gen_i64)
                .ok()
                .filter(|&g| g >= 1)
                .ok_or_else(|| {
                    StoreError::Corrupt("invalid state.generation in keyring copy".to_owned())
                })?;

        let period_rows = tx
            .query(
                "SELECT backend_id, period_id, key_handle, state FROM umbel_keyring.period_keys",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut periods = HashMap::with_capacity(period_rows.len());
        let mut period_handles = HashSet::with_capacity(period_rows.len());
        for row in period_rows {
            let backend_id: String = try_col(&row, 0, "period_keys.backend_id")?;
            let period_i64: i64 = try_col(&row, 1, "period_keys.period_id")?;
            let period_id = u64::try_from(period_i64).map_err(|_| {
                StoreError::Corrupt("negative period_id in keyring copy".to_owned())
            })?;
            let handle: String = try_col(&row, 2, "period_keys.key_handle")?;
            let state: String = try_col(&row, 3, "period_keys.state")?;
            if !period_handles.insert(handle.clone()) {
                return Err(StoreError::Corrupt(
                    "duplicate period_keys.key_handle in restored keyring copy".to_owned(),
                ));
            }
            if periods
                .insert((backend_id, period_id), (handle, state))
                .is_some()
            {
                return Err(StoreError::Corrupt(
                    "duplicate umbel_keyring.period_keys primary key in restored keyring copy"
                        .to_owned(),
                ));
            }
        }

        let ll_rows = tx
            .query(
                "SELECT name, version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys ORDER BY name",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut long_lived = Vec::with_capacity(ll_rows.len());
        let mut ll_names = HashSet::with_capacity(ll_rows.len());
        for row in ll_rows {
            let name: String = try_col(&row, 0, "long_lived_keys.name")?;
            if !ll_names.insert(name.clone()) {
                return Err(StoreError::Corrupt(
                    "duplicate umbel_keyring.long_lived_keys primary key in restored keyring copy"
                        .to_owned(),
                ));
            }
            let ver_i64: i64 = try_col(&row, 1, "long_lived_keys.version")?;
            let version = u64::try_from(ver_i64)
                .ok()
                .filter(|&v| v >= 1)
                .ok_or_else(|| {
                    StoreError::Corrupt("invalid version in restored long_lived_keys".to_owned())
                })?;
            let root_h: String = try_col(&row, 2, "long_lived_keys.root_key_handle")?;
            let wrapped: Vec<u8> = try_col(&row, 3, "long_lived_keys.wrapped_key")?;
            long_lived.push(DumpLongLivedRow {
                name,
                version,
                root_key_handle: root_h,
                wrapped_key: wrapped,
            });
        }

        let ep_rows = tx
            .query(
                "SELECT backend_id, schema_name, epoch, period_id, state, wrapped_key, retired_at \
                     FROM umbel_keyring.epoch_keys ORDER BY backend_id, schema_name, epoch",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut epochs = Vec::with_capacity(ep_rows.len());
        let mut epoch_keys_seen = HashSet::with_capacity(ep_rows.len());
        for row in ep_rows {
            let backend_id: String = try_col(&row, 0, "epoch_keys.backend_id")?;
            let schema_name: String = try_col(&row, 1, "epoch_keys.schema_name")?;
            let ep_i64: i64 = try_col(&row, 2, "epoch_keys.epoch")?;
            let epoch = u64::try_from(ep_i64)
                .ok()
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    StoreError::Corrupt("invalid epoch in restored keyring copy".to_owned())
                })?;
            if !epoch_keys_seen.insert((backend_id.clone(), schema_name.clone(), epoch)) {
                return Err(StoreError::Corrupt(
                    "duplicate umbel_keyring.epoch_keys primary key in restored keyring copy"
                        .to_owned(),
                ));
            }
            let p_i64: i64 = try_col(&row, 3, "epoch_keys.period_id")?;
            let period_id = u64::try_from(p_i64).map_err(|_| {
                StoreError::Corrupt("negative period_id in keyring copy".to_owned())
            })?;
            let state: String = try_col(&row, 4, "epoch_keys.state")?;
            let wrapped: Vec<u8> = try_col(&row, 5, "epoch_keys.wrapped_key")?;
            let retired_at: Option<i64> = try_col(&row, 6, "epoch_keys.retired_at")?;
            epochs.push(DumpEpochRow {
                backend_id,
                schema_name,
                epoch,
                period_id,
                state,
                wrapped_key: wrapped,
                retired_at,
            });
        }

        let pd_rows = tx
            .query(
                "SELECT key_handle, kind, created_at, destroyed_at \
                     FROM umbel_keyring.pending_key_destructions ORDER BY key_handle",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut pending_destructions = Vec::with_capacity(pd_rows.len());
        let mut pending_handles_seen = HashSet::with_capacity(pd_rows.len());
        for row in pd_rows {
            let key_handle: String = try_col(&row, 0, "pending_key_destructions.key_handle")?;
            if !pending_handles_seen.insert(key_handle.clone()) {
                return Err(StoreError::Corrupt(
                    "duplicate umbel_keyring.pending_key_destructions primary key in restored keyring copy"
                        .to_owned(),
                ));
            }
            pending_destructions.push(DumpPendingDestructionRow {
                key_handle,
                kind: try_col(&row, 1, "pending_key_destructions.kind")?,
                created_at: try_col(&row, 2, "pending_key_destructions.created_at")?,
                destroyed_at: try_col(&row, 3, "pending_key_destructions.destroyed_at")?,
            });
        }
        let sb_rows = tx
            .query(
                "SELECT id, state_system_identifier, state_database, state_endpoint, \
                        state_timeline_id, fence_seq, fence_nonce, bound_at \
                     FROM umbel_keyring.state_binding",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if sb_rows.len() > 1 {
            return Err(StoreError::Corrupt(
                "keyring copy umbel_keyring.state_binding must contain at most one row".to_owned(),
            ));
        }
        let copy_state_binding = if let Some(row) = sb_rows.first() {
            if try_col::<i16>(row, 0, "state_binding.id")? != 1 {
                return Err(StoreError::Corrupt(
                    "keyring copy umbel_keyring.state_binding.id must equal 1".to_owned(),
                ));
            }
            let state_system_identifier =
                try_col::<String>(row, 1, "state_binding.state_system_identifier")?;
            let state_database = try_col::<String>(row, 2, "state_binding.state_database")?;
            let state_endpoint = try_col::<String>(row, 3, "state_binding.state_endpoint")?;
            let state_timeline_id = try_col::<i32>(row, 4, "state_binding.state_timeline_id")?;
            if state_timeline_id < 1 {
                return Err(StoreError::Corrupt(
                    "keyring copy umbel_keyring.state_binding.state_timeline_id must be >= 1"
                        .to_owned(),
                ));
            }
            let fence_seq = try_col::<i64>(row, 5, "state_binding.fence_seq")?;
            if fence_seq < 1 {
                return Err(StoreError::Corrupt(
                    "keyring copy umbel_keyring.state_binding.fence_seq must be >= 1".to_owned(),
                ));
            }
            let fence_nonce = try_col::<String>(row, 6, "state_binding.fence_nonce")?;
            let bound_at = try_col::<i64>(row, 7, "state_binding.bound_at")?;
            Some(StateBindingSnapshot {
                state_system_identifier,
                state_database,
                state_endpoint,
                state_timeline_id,
                fence_seq,
                fence_nonce,
                bound_at,
            })
        } else {
            None
        };
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((
            version,
            state_generation,
            root_handle_raw,
            periods,
            long_lived,
            epochs,
            pending_destructions,
            move_reservation,
            copy_state_binding,
        ))
    })?;

    verify_pg_keyring_rows(
        "postgres",
        schema_version,
        state_generation,
        &root_handle_raw,
        &periods,
        &long_lived,
        &epochs,
        &pending_destructions,
        move_reservation.as_deref(),
        copy_state_binding,
        key_service,
        live_naming_key,
        expected_live_epochs,
        live_ctx,
    )
}

/// Verify every key and pending-destruction record of a `pg_dump --format=plain` SQL backup file
/// of `umbel_keyring` through `key_service`.
///
/// Supports `COPY umbel_keyring.<table> (...) FROM stdin;`, `pg_dump --inserts`,
/// `pg_dump --column-inserts`, and multi-line `pg_dump --rows-per-insert=N`.
///
/// # Errors
/// [`StoreError::Invalid`] / [`StoreError::Corrupt`] / [`StoreError::SchemaMismatch`] /
/// [`StoreError::Unavailable`].
pub fn verify_pg_keyring_dump(
    dump_path: &Path,
    key_service: &dyn KeyService,
    live_naming_key: &[u8; KEY_BYTES],
    expected_live_epochs: &[(String, String, u64)],
    live_ctx: &LivePgVerifyContext,
) -> Result<KeyringVerifyReport, StoreError> {
    umbel_store::blocking::check()?;
    let bytes = read_regular_file_capped(dump_path, MAX_DUMP_BYTES, "keyring dump")?;
    let text = String::from_utf8(bytes).map_err(|e| {
        StoreError::Corrupt(format!(
            "keyring dump `{}` is not valid UTF-8 SQL: {e}",
            dump_path.display()
        ))
    })?;
    let parsed = parse_pg_keyring_dump(&text)?;
    let schema_version = parsed.schema_version.ok_or_else(|| {
        StoreError::Corrupt("keyring dump is missing umbel_keyring.schema_version row".to_owned())
    })?;
    if schema_version != 2 && schema_version != KEYRING_SCHEMA_VERSION {
        return Err(StoreError::SchemaMismatch {
            found: schema_version,
            supported: KEYRING_SCHEMA_VERSION,
        });
    }
    if schema_version == 2 && parsed.saw_tables.contains("move_reservations") {
        return Err(StoreError::Corrupt(
            "schema_version 2 keyring dump unexpectedly contains v3 table `umbel_keyring.move_reservations`"
                .to_owned(),
        ));
    }
    let required_sections: Vec<&str> = if parsed.saw_create_table || parsed.saw_copy {
        KEYRING_TABLES
            .iter()
            .copied()
            .filter(|&t| schema_version >= 3 || t != "move_reservations")
            .collect()
    } else {
        // Pure `--data-only --inserts` / `--column-inserts` dumps omit SQL statements for
        // legitimately empty tables (e.g. `pending_key_destructions` before the first root
        // rotation). Singleton/core tables are still required here, and `verify_pg_keyring_rows`
        // enforces every expected live epoch, live/destroyed period, pending root, and active
        // move reservation against live state.
        vec!["schema_version", "state", "long_lived_keys"]
    };
    for table in required_sections {
        if !parsed.saw_tables.contains(table) {
            return Err(StoreError::Corrupt(format!(
                "keyring dump is missing table section `umbel_keyring.{table}`"
            )));
        }
    }
    let root_handle_raw = parsed.root_key_handle.ok_or_else(|| {
        StoreError::Corrupt("keyring dump is missing umbel_keyring.state row".to_owned())
    })?;
    let state_generation = parsed.state_generation.ok_or_else(|| {
        StoreError::Corrupt("keyring dump is missing umbel_keyring.state.generation".to_owned())
    })?;

    verify_pg_keyring_rows(
        "pg_dump",
        schema_version,
        state_generation,
        &root_handle_raw,
        &parsed.periods,
        &parsed.long_lived,
        &parsed.epochs,
        &parsed.pending_destructions,
        parsed.move_reservation.as_deref(),
        parsed.state_binding,
        key_service,
        live_naming_key,
        expected_live_epochs,
        live_ctx,
    )
}

#[allow(clippy::too_many_arguments)]
fn verify_pg_keyring_rows(
    source_kind: &'static str,
    schema_version: u32,
    state_generation: u64,
    root_handle_raw: &str,
    periods: &HashMap<(String, u64), (String, String)>,
    long_lived: &[DumpLongLivedRow],
    epochs: &[DumpEpochRow],
    pending_destructions: &[DumpPendingDestructionRow],
    backup_move_reservation: Option<&str>,
    copy_state_binding: Option<StateBindingSnapshot>,
    key_service: &dyn KeyService,
    live_naming_key: &[u8; KEY_BYTES],
    expected_live_epochs: &[(String, String, u64)],
    live_ctx: &LivePgVerifyContext,
) -> Result<KeyringVerifyReport, StoreError> {
    if backup_move_reservation != live_ctx.live_move_reservation.as_deref() {
        return Err(StoreError::Corrupt(
            "keyring copy move_reservations state does not match live keyring".to_owned(),
        ));
    }
    if copy_state_binding != live_ctx.live_state_binding {
        let msg = match (&live_ctx.live_state_binding, &copy_state_binding) {
            (Some(_), None) => {
                "keyring copy is missing the live deployment's umbel_keyring.state_binding row"
            }
            (None, Some(_)) => {
                "keyring copy contains an unexpected umbel_keyring.state_binding row absent from live keyring"
            }
            _ => {
                "keyring copy umbel_keyring.state_binding does not match the live deployment's @state authority binding or fence"
            }
        };
        return Err(StoreError::Corrupt(msg.to_owned()));
    }
    if !root_handle_raw.starts_with(ROOT_KEY_PREFIX) {
        return Err(StoreError::Corrupt(format!(
            "keyring copy root key handle lacks required `{ROOT_KEY_PREFIX}` prefix"
        )));
    }
    let root_handle = parse_backup_handle(root_handle_raw, "state.root_key_handle")?;
    let root_state = key_service
        .state(&root_handle)
        .map_err(|e| map_backup_ks_err(e, "state.root_key_handle"))?;
    if root_state != KeyState::Active {
        return Err(StoreError::Corrupt(format!(
            "keyring copy root key is not active in key service ({root_state:?})"
        )));
    }

    let mut saw_naming = false;
    let mut saw_attest = false;
    let mut saw_state_lookup = false;
    let mut naming_matches_live = false;
    let mut verified_long_lived = BTreeMap::new();
    let mut verified_long_lived_digests = BTreeMap::new();
    for row in long_lived {
        let handle = parse_backup_handle(&row.root_key_handle, "long_lived_keys.root_key_handle")?;
        if handle != root_handle {
            return Err(StoreError::Corrupt(
                "keyring copy long_lived_keys row is wrapped under a handle other than the active root"
                    .to_owned(),
            ));
        }
        let aad = long_lived_aad(&row.name, row.version);
        let unwrapped: Zeroizing<[u8; KEY_BYTES]> = key_service
            .unwrap(&handle, &row.wrapped_key, &aad)
            .map_err(|e| map_backup_ks_err(e, "long_lived_keys row"))?;
        let digest: [u8; 32] = Sha256::digest(*unwrapped).into();
        if let Some(live_digest) = live_ctx.live_long_lived_digests.get(&row.name)
            && !ct_eq_32(&digest, live_digest)
        {
            return Err(StoreError::Corrupt(
                "keyring copy long_lived_keys key material does not match live keyring".to_owned(),
            ));
        }
        if row.name == NAMING_KEY {
            saw_naming = true;
            naming_matches_live = ct_eq_32(&unwrapped, live_naming_key);
        } else if row.name == ATTEST_KEY {
            saw_attest = true;
        } else if row.name == STATE_LOOKUP_KEY {
            saw_state_lookup = true;
        }
        verified_long_lived.insert(row.name.clone(), row.version);
        verified_long_lived_digests.insert(row.name.clone(), digest);
    }
    if !saw_naming || !saw_attest || !saw_state_lookup {
        return Err(StoreError::Corrupt(
            "keyring copy is missing required core long-lived keys (`naming`, `attest`, and/or `state_lookup`)"
                .to_owned(),
        ));
    }
    if !naming_matches_live {
        return Err(StoreError::Corrupt(
            "keyring copy `naming` key does not match the live deployment's keyring".to_owned(),
        ));
    }
    for live_name in live_ctx.live_long_lived_digests.keys() {
        if !verified_long_lived.contains_key(live_name) {
            return Err(StoreError::Corrupt(
                "keyring copy is missing a live long_lived_keys entry".to_owned(),
            ));
        }
    }

    // Validate every period row's handle prefix, state, and key-service consistency before
    // unwrapping epochs:
    // - `destroying` rows will be handed to `key_service.destroy()` by recovery, so they MUST
    //   match a retired (`destroying`/`destroyed`) period handle in the live `period_keys` table.
    // - `destroyed` rows MUST already report `KeyState::Destroyed` in `key_service` so a forged
    //   copy cannot hide an unfinished destruction.
    // - Every unfinished live `destroying` period MUST be covered by the copy.
    let mut verified_pending_periods = HashSet::new();
    let verified_creating_periods = HashSet::new();
    for ((backend_id, period_id), (p_handle_raw, p_state)) in periods {
        if !p_handle_raw.starts_with(PERIOD_KEY_PREFIX) {
            return Err(StoreError::Corrupt(format!(
                "keyring copy period_keys row lacks required `{PERIOD_KEY_PREFIX}` prefix"
            )));
        }
        let p_handle = parse_backup_handle(p_handle_raw, "period_keys.key_handle")?;
        match p_state.as_str() {
            "active" => {}
            "creating" => {
                // Refuse to verify/stamp any copy containing an unresolved `creating` period
                // reservation: if that allocation subsequently commits on the live cluster,
                // recovery on an independently restored copy would treat the live handle as an
                // orphan and destroy it on the shared key service.
                return Err(StoreError::Conflict {
                    current: Some(
                        "keyring copy contains an unresolved `creating` period allocation; \
                         wait for the allocation to settle and take a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }
            "destroying" => {
                if live_ctx
                    .live_retired_periods
                    .get(&(backend_id.clone(), *period_id))
                    .map(String::as_str)
                    != Some(p_handle_raw.as_str())
                {
                    return Err(StoreError::Corrupt(
                        "keyring copy destroying period_keys row does not match any retired period in the live keyring"
                            .to_owned(),
                    ));
                }
                verified_pending_periods.insert((
                    backend_id.clone(),
                    *period_id,
                    p_handle_raw.clone(),
                ));
            }
            "destroyed" => {
                let ks_state = key_service
                    .state(&p_handle)
                    .map_err(|e| map_backup_ks_err(e, "period_keys.key_handle"))?;
                if ks_state != KeyState::Destroyed {
                    return Err(StoreError::Corrupt(format!(
                        "keyring copy period_keys row is marked `destroyed` but key service reports {ks_state:?}"
                    )));
                }
                verified_pending_periods.insert((
                    backend_id.clone(),
                    *period_id,
                    p_handle_raw.clone(),
                ));
            }
            _ => {
                return Err(StoreError::Corrupt(
                    "keyring copy period_keys row has invalid state".to_owned(),
                ));
            }
        }
    }
    for ((backend_id, period_id), live_handle) in &live_ctx.live_creating_periods {
        if !verified_creating_periods.contains(&(
            backend_id.clone(),
            *period_id,
            live_handle.clone(),
        )) {
            return Err(StoreError::Corrupt(
                "keyring copy is missing a live creating period_keys reservation".to_owned(),
            ));
        }
    }
    for ((backend_id, period_id), live_handle) in &live_ctx.live_retired_periods {
        if !verified_pending_periods.contains(&(
            backend_id.clone(),
            *period_id,
            live_handle.clone(),
        )) {
            return Err(StoreError::Corrupt(
                "keyring copy is missing a retired/destroyed live period_keys row".to_owned(),
            ));
        }
    }

    let mut checked_periods = HashSet::new();
    let mut verified_epochs = HashSet::with_capacity(epochs.len());
    let mut verified_epoch_digests = BTreeMap::new();
    for ep in epochs {
        let copy_state = EpochState::parse(&ep.state).map_err(|_| {
            StoreError::Corrupt("keyring copy epoch_keys row has invalid state".to_owned())
        })?;
        match copy_state {
            EpochState::Created | EpochState::Current => {
                if ep.retired_at.is_some() {
                    return Err(StoreError::Corrupt(
                        "keyring copy non-retired epoch_keys row must not carry a retired_at timestamp"
                            .to_owned(),
                    ));
                }
            }
            EpochState::Retired => {
                if ep.retired_at.is_none() {
                    return Err(StoreError::Corrupt(
                        "keyring copy retired epoch_keys row is missing retired_at timestamp"
                            .to_owned(),
                    ));
                }
            }
        }
        let identity = (ep.backend_id.clone(), ep.schema_name.clone(), ep.epoch);
        let live_entry = live_ctx.live_epochs.get(&identity);
        if let Some(&(live_state, live_retired_at, _)) = live_entry {
            if matches!(live_state, EpochState::Created | EpochState::Current)
                && copy_state == EpochState::Retired
            {
                return Err(StoreError::Corrupt(format!(
                    "keyring copy epoch_keys row is marked `retired` but live keyring marks it `{live_state:?}`"
                )));
            }
            if live_state == EpochState::Retired
                && copy_state == EpochState::Retired
                && ep.retired_at != live_retired_at
            {
                return Err(StoreError::Corrupt(
                    "keyring copy retired epoch_keys row retired_at does not match live keyring"
                        .to_owned(),
                ));
            }
        }
        let (p_handle_raw, p_state) = periods
            .get(&(ep.backend_id.clone(), ep.period_id))
            .ok_or_else(|| {
                StoreError::Corrupt(
                    "keyring copy epoch_keys row references missing period_keys row".to_owned(),
                )
            })?;
        if p_state != "active" {
            return Err(StoreError::Corrupt(
                "keyring copy epoch_keys row references non-active period_keys row".to_owned(),
            ));
        }
        let p_handle = parse_backup_handle(p_handle_raw, "period_keys.key_handle")?;
        let aad = epoch_key_aad(&ep.backend_id, &ep.schema_name, ep.epoch, ep.period_id);
        let unwrapped: Zeroizing<[u8; KEY_BYTES]> = key_service
            .unwrap(&p_handle, &ep.wrapped_key, &aad)
            .map_err(|e| map_backup_ks_err(e, "epoch_keys row"))?;
        let ep_digest: [u8; 32] = Sha256::digest(*unwrapped).into();
        if let Some(&(_, _, live_digest)) = live_entry
            && !ct_eq_32(&ep_digest, &live_digest)
        {
            return Err(StoreError::Corrupt(
                "keyring copy epoch_keys key material does not match live keyring".to_owned(),
            ));
        }
        checked_periods.insert((ep.backend_id.clone(), ep.period_id));
        verified_epoch_digests.insert(identity.clone(), ep_digest);
        verified_epochs.insert(identity);
    }

    // Active period rows not referenced by any `epoch_keys` row (e.g. a legacy empty period left
    // behind by `copy_epoch_keys` on older builds before step 8) are still valid if their HSM key
    // is active.
    for ((backend_id, period_id), (p_handle_raw, p_state)) in periods {
        if p_state == "active" && !checked_periods.contains(&(backend_id.clone(), *period_id)) {
            let p_handle = parse_backup_handle(p_handle_raw, "period_keys.key_handle")?;
            let ks_state = key_service
                .state(&p_handle)
                .map_err(|e| map_backup_ks_err(e, "period_keys.key_handle"))?;
            if ks_state != KeyState::Active {
                return Err(StoreError::Corrupt(format!(
                    "keyring copy unreferenced active period_keys row is not active in key service ({ks_state:?})"
                )));
            }
        }
    }

    // Validate every `pending_key_destructions` row (both dumps and restored databases).
    // Align with `resume_pending_destructions`: both retired `root` handles and pre-create
    // `root_alloc` intents belong in `pending_key_destructions`. An in-flight `root_alloc` uses
    // the `-1` sentinel in `destroyed_at` and may not yet exist in the HSM (`KeyNotFound`).
    // Completed records require `destroyed_at >= 0 && >= created_at` and HSM `Destroyed` (or
    // `KeyNotFound` for a `root_alloc` recovered before `ks.create` succeeded).
    let mut verified_pending_roots = HashSet::with_capacity(pending_destructions.len());
    for pd in pending_destructions {
        let handle = parse_backup_handle(&pd.key_handle, "pending_key_destructions.key_handle")?;
        if pd.kind != "root" && pd.kind != "root_alloc" {
            return Err(StoreError::Corrupt(
                "pending_key_destructions row has unsupported kind (only `root` and `root_alloc` are allowed)"
                    .to_owned(),
            ));
        }
        if !handle.as_str().starts_with(ROOT_KEY_PREFIX) {
            return Err(StoreError::Corrupt(format!(
                "pending_key_destructions root row lacks `{ROOT_KEY_PREFIX}` prefix"
            )));
        }
        if handle == root_handle {
            return Err(StoreError::Corrupt(
                "pending_key_destructions references active root key".to_owned(),
            ));
        }
        let is_inflight_alloc = pd.kind == "root_alloc" && pd.destroyed_at.is_none_or(|ts| ts < 0);
        if is_inflight_alloc {
            // Refuse to verify/stamp any copy containing an unresolved `root_alloc` intent: if
            // that root rotation subsequently commits on the live cluster, recovery on an
            // independently restored copy would treat the live root handle as an orphan and
            // destroy it on the shared key service.
            return Err(StoreError::Conflict {
                current: Some(
                    "keyring copy contains an unresolved `root_alloc` allocation intent; \
                     wait for root rotation to settle and take a fresh keyring backup"
                        .to_owned(),
                ),
            });
        }
        if pd.destroyed_at.is_none() {
            match key_service.state(&handle) {
                Ok(_) => {}
                Err(e) => {
                    return Err(map_backup_ks_err(e, "pending_key_destructions.key_handle"));
                }
            }
            if !live_ctx.live_retired_roots.contains(handle.as_str()) {
                return Err(StoreError::Corrupt(
                    "unfinished pending_key_destructions row does not match any retired root key recorded on the live keyring"
                        .to_owned(),
                ));
            }
        } else if let Some(destroyed_at) = pd.destroyed_at {
            if destroyed_at < 0 || destroyed_at < pd.created_at {
                return Err(StoreError::Corrupt(
                    "pending_key_destructions row has invalid destroyed_at timestamp".to_owned(),
                ));
            }
            match key_service.state(&handle) {
                Ok(KeyState::Destroyed) => {}
                Err(KeyServiceError::KeyDestroyed(_)) if pd.kind == "root_alloc" => {}
                Ok(other) => {
                    return Err(StoreError::Corrupt(format!(
                        "pending_key_destructions row is marked destroyed but key service reports {other:?}"
                    )));
                }
                Err(e) => {
                    return Err(map_backup_ks_err(e, "pending_key_destructions.key_handle"));
                }
            }
        }
        verified_pending_roots.insert(handle.as_str().to_owned());
    }
    for unfinished in &live_ctx.live_unfinished_roots {
        if !verified_pending_roots.contains(unfinished) {
            return Err(StoreError::Corrupt(
                "keyring copy is missing unfinished pending_key_destructions row for a retired root"
                    .to_owned(),
            ));
        }
    }

    // Every live epoch expected from the live keyring must be present and verified in the copy.
    for expected in expected_live_epochs {
        if !verified_epochs.contains(expected) {
            return Err(StoreError::Corrupt(
                "keyring copy is missing an expected live epoch_keys row".to_owned(),
            ));
        }
    }

    Ok(KeyringVerifyReport {
        keyring_kind: KeyringKind::Postgres,
        source_kind,
        schema_version,
        root_key_handle: Some(root_handle.as_str().to_owned()),
        verified_generation: Some(state_generation),
        long_lived_verified: long_lived.len(),
        epoch_keys_verified: epochs.len(),
        period_keys_checked: periods.len(),
        pending_destructions_checked: pending_destructions.len(),
        naming_matches_live,
        verified_epochs,
        verified_epoch_digests,
        verified_long_lived,
        verified_long_lived_digests,
        verified_pending_roots,
        verified_pending_periods,
        verified_creating_periods,
        verified_move_reservation: backup_move_reservation.map(str::to_owned),
        verified_state_binding: copy_state_binding,
    })
}

#[cfg(test)]
#[path = "verify_tests.rs"]
mod tests;
