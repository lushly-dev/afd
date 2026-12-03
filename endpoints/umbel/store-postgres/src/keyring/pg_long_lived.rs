//! Long-lived key import and `state_lookup` rotation helpers for [`PostgresKeyring`]
//! (phase 6 specification, sections 5.3 and 6.4).

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{
    MAX_EXTENDED_LONG_LIVED_BYTES, STATE_LOOKUP_KEY, STATE_LOOKUP_PREV_KEY,
    decode_extended_len_header, encode_extended_len_header, is_extended_chunk_name,
    verify_extended_digest,
};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, now_ms};
use crate::seal::{KEY_BYTES, fill_random};
use crate::state::query_clock_ms_tx;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::pg_move_keys::{
    format_move_status, map_move_fn_pg_error, validate_keyring_attempt_token,
    validate_keyring_move_id,
};
use super::pg_state_authority::{StateAuthorityProof, assert_state_binding_proof_tx};

/// Default minimum retention window before `state_lookup_prev` may be retired (matches
/// `umbel_store::state::MAX_KEEP_MS`, 31 days; section 5.3).
pub const DEFAULT_STATE_LOOKUP_RETENTION_MS: i64 = umbel_store::state::MAX_KEEP_MS;

fn long_lived_aad(name: &str, version: u64) -> Vec<u8> {
    umbel_store::canonical_json(&serde_json::json!(["umbel-keyring-root/1", name, version]))
        .into_bytes()
}

/// Import `key` under `name` into `umbel_keyring.long_lived_keys` wrapped under the active root
/// key. If `name` already exists with identical bytes this is a no-op; if it exists with different
/// bytes, returns [`StoreError::Conflict`].
pub(crate) fn import_long_lived_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    name: &str,
    key: &[u8; KEY_BYTES],
) -> Result<(), StoreError> {
    let inner = pool.inner().clone();
    let ks = Arc::clone(key_service);
    let name_owned = name.to_owned();
    let key_owned = Zeroizing::new(*key);
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        if name_owned.starts_with("host:")
            && let Some(active_status) = tx
                .query_one("SELECT umbel_keyring.move_status()", &[])
                .await
                .map_err(|e| map_move_fn_pg_error(&e))?
                .get::<_, Option<String>>(0)
        {
            let active_desc = format_move_status(&active_status)?;
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_desc}`; refusing to import host key `{name_owned}`"
                )),
            });
        }

        if let Some(row) = tx
            .query_opt(
                "SELECT version, root_key_handle, wrapped_key \
                 FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1",
                &[&name_owned],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let version_i64: i64 = row.get(0);
            let version = u64::try_from(version_i64)
                .map_err(|_| StoreError::Corrupt("negative long-lived key version".to_owned()))?;
            let row_root_raw: String = row.get(1);
            let row_root = KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
            let row_wrapped: Vec<u8> = row.get(2);
            let existing = ks
                .unwrap(
                    &row_root,
                    &row_wrapped,
                    &long_lived_aad(&name_owned, version),
                )
                .map_err(|e| e.to_store_error())?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if *existing == *key_owned {
                return Ok(());
            }
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "long-lived key `{name_owned}` already exists with different material"
                )),
            });
        }

        let state_row = tx
            .query_opt(
                "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
        let root_raw: String = state_row.get(0);
        let root_handle = KeyHandle::parse(root_raw).map_err(|e| e.to_store_error())?;
        let wrapped = ks
            .wrap(&root_handle, &key_owned, &long_lived_aad(&name_owned, 1))
            .map_err(|e| e.to_store_error())?;
        let now = now_ms();
        tx.execute(
            "INSERT INTO umbel_keyring.long_lived_keys \
             (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
             VALUES ($1, 1, $2, $3, $4, $4)",
            &[&name_owned, &root_handle.as_str(), &wrapped, &now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.execute(
            "UPDATE umbel_keyring.state \
             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Pair of `(new_key, previous_key)` returned by `state_lookup` rotation.
pub(crate) type RotatedKeyPair = (Zeroizing<[u8; KEY_BYTES]>, Zeroizing<[u8; KEY_BYTES]>);

/// Atomically rotate `state_lookup`: moves the current `state_lookup` key material into
/// `state_lookup_prev` (so in-flight nonces, rate limits, person logins, and tasks remain
/// findable until they expire), installs a fresh random 32-byte `state_lookup`, and bumps
/// `umbel_keyring.state.generation` (section 5.3).
///
/// Verifies under the root lock that `keyring_admin` points to the same cluster/database identity
/// `(system_identifier, current_database())` (and `naming` row, when present) as `keyring_pool`
/// so a restored logical copy in another database cannot accept a rotation intended for the live
/// keyring (Astra B4).
pub(crate) fn rotate_state_lookup_pg(
    keyring_pool: &PgPool,
    keyring_admin: &PgAdminConnection,
    key_service: &Arc<dyn KeyService>,
) -> Result<RotatedKeyPair, StoreError> {
    let expected_db = query_keyring_db_and_opt_naming_pool(keyring_pool)?;
    let client_mutex = Arc::clone(keyring_admin.client());
    let ks = Arc::clone(key_service);
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let actual_db = query_keyring_db_and_opt_naming_tx(&tx).await?;
        if actual_db != expected_db {
            return Err(StoreError::invalid(
                "keyring_admin does not match the PostgresKeyring database; refusing to rotate state_lookup",
            ));
        }

        let state_row = tx
            .query_opt(
                "SELECT root_key_handle FROM umbel_keyring.state \
                 WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
        let root_handle =
            KeyHandle::parse(state_row.get::<_, String>(0)).map_err(|e| e.to_store_error())?;

        let cur_row = tx
            .query_opt(
                "SELECT version, root_key_handle, wrapped_key \
                 FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1 FOR UPDATE",
                &[&STATE_LOOKUP_KEY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| {
                StoreError::Corrupt("state_lookup key missing during rotation".to_owned())
            })?;
        let cur_ver = u64::try_from(cur_row.get::<_, i64>(0))
            .map_err(|_| StoreError::Corrupt("negative state_lookup version".to_owned()))?;
        let cur_root =
            KeyHandle::parse(cur_row.get::<_, String>(1)).map_err(|e| e.to_store_error())?;
        let cur_wrapped: Vec<u8> = cur_row.get(2);
        let old_key = ks
            .unwrap(
                &cur_root,
                &cur_wrapped,
                &long_lived_aad(STATE_LOOKUP_KEY, cur_ver),
            )
            .map_err(|e| e.to_store_error())?;

        let prev_exists: Option<i64> = tx
            .query_opt(
                "SELECT version FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1 FOR UPDATE",
                &[&STATE_LOOKUP_PREV_KEY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));
        if prev_exists.is_some() {
            return Err(StoreError::Conflict {
                current: Some(
                    "state_lookup_prev is still active; retire it after its retention window before rotating state_lookup again"
                        .to_owned(),
                ),
            });
        }
        let prev_ver: u64 = 1;
        let next_cur_ver = cur_ver
            .checked_add(1)
            .ok_or_else(|| StoreError::Corrupt("state_lookup version overflow".to_owned()))?;

        let mut new_key = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *new_key)?;
        let wrapped_prev = ks
            .wrap(
                &root_handle,
                &old_key,
                &long_lived_aad(STATE_LOOKUP_PREV_KEY, prev_ver),
            )
            .map_err(|e| e.to_store_error())?;
        let wrapped_new = ks
            .wrap(
                &root_handle,
                &new_key,
                &long_lived_aad(STATE_LOOKUP_KEY, next_cur_ver),
            )
            .map_err(|e| e.to_store_error())?;

        let now = query_clock_ms_tx(&tx).await?;
        let prev_ver_i64 = i64::try_from(prev_ver)
            .map_err(|_| StoreError::Corrupt("state_lookup_prev version exceeds i64".to_owned()))?;
        let next_ver_i64 = i64::try_from(next_cur_ver)
            .map_err(|_| StoreError::Corrupt("state_lookup version exceeds i64".to_owned()))?;

        tx.execute(
            "INSERT INTO umbel_keyring.long_lived_keys \
             (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $5)",
            &[
                &STATE_LOOKUP_PREV_KEY,
                &prev_ver_i64,
                &root_handle.as_str(),
                &wrapped_prev,
                &now,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        tx.execute(
            "UPDATE umbel_keyring.long_lived_keys \
             SET version = $1, root_key_handle = $2, wrapped_key = $3, updated_at = $4 \
             WHERE name OPERATOR(pg_catalog.=) $5",
            &[
                &next_ver_i64,
                &root_handle.as_str(),
                &wrapped_new,
                &now,
                &STATE_LOOKUP_KEY,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        tx.execute(
            "UPDATE umbel_keyring.state \
             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((new_key, old_key))
    })
}

/// Identity of the PostgreSQL keyring database backing a `PgStateContext`, combining cluster and
/// database identity (`system_identifier`, `current_database()`) with the `naming` row's
/// `(root_key_handle, wrapped_key)`. Separates distinct clusters, distinct databases on the same
/// cluster, and logically copied keyrings (physical `pg_basebackup`/PITR restores that preserve
/// both `system_identifier` and database name share these fields).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgKeyringIdentity {
    pub(crate) system_identifier: String,
    pub(crate) database_name: String,
    pub(crate) naming_handle: String,
    pub(crate) naming_wrapped_key: Vec<u8>,
}

/// Cluster/database identity plus optional `naming` row fingerprint, used by `rotate_state_lookup`
/// which may run before `naming` is provisioned while still pinning the exact database.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PgKeyringDbIdentity {
    system_identifier: String,
    database_name: String,
    naming: Option<(String, Vec<u8>)>,
}

async fn query_keyring_db_and_opt_naming_tx(
    tx: &Transaction<'_>,
) -> Result<PgKeyringDbIdentity, StoreError> {
    let db_row = tx
        .query_one(
            "SELECT system_identifier::text, pg_catalog.current_database()::text \
             FROM pg_catalog.pg_control_system()",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let system_identifier: String = db_row.get(0);
    let database_name: String = db_row.get(1);
    if system_identifier.trim().is_empty() || database_name.trim().is_empty() {
        return Err(StoreError::Invalid(
            "PostgreSQL returned an empty system_identifier or current_database()".to_owned(),
        ));
    }
    let naming = tx
        .query_opt(
            "SELECT root_key_handle, wrapped_key FROM umbel_keyring.long_lived_keys \
             WHERE name OPERATOR(pg_catalog.=) $1",
            &[&super::NAMING_KEY],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .map(|r| (r.get::<_, String>(0), r.get::<_, Vec<u8>>(1)));
    Ok(PgKeyringDbIdentity {
        system_identifier,
        database_name,
        naming,
    })
}

fn query_keyring_db_and_opt_naming_pool(
    keyring_pool: &PgPool,
) -> Result<PgKeyringDbIdentity, StoreError> {
    let inner = keyring_pool.inner().clone();
    keyring_pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let id = query_keyring_db_and_opt_naming_tx(&tx).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(id)
    })
}

/// Exact identity of the `state_lookup_prev` row inspected before reindexing so the final delete
/// refuses if a concurrent rotation replaced `state_lookup_prev` (Astra B3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PrevStateLookupIdentity {
    pub(crate) root_key_handle: String,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) updated_at: i64,
}

pub(super) async fn query_keyring_identity_tx(
    tx: &Transaction<'_>,
) -> Result<Option<PgKeyringIdentity>, StoreError> {
    let db = query_keyring_db_and_opt_naming_tx(tx).await?;
    let Some((naming_handle, naming_wrapped_key)) = db.naming else {
        return Ok(None);
    };
    Ok(Some(PgKeyringIdentity {
        system_identifier: db.system_identifier,
        database_name: db.database_name,
        naming_handle,
        naming_wrapped_key,
    }))
}

/// Pre-check that `min_retention_ms` meets [`DEFAULT_STATE_LOOKUP_RETENTION_MS`] and that
/// `state_lookup_prev` exists and has aged past `min_retention_ms` before paying the cost of
/// reindexing `usage_events`. Returns `Ok(None)` if `state_lookup_prev` is absent, or
/// `Ok(Some(identity))` pinning the exact `state_lookup_prev` generation to retire.
pub(crate) fn check_prev_state_lookup_retirable_pg(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<Option<PrevStateLookupIdentity>, StoreError> {
    if min_retention_ms < DEFAULT_STATE_LOOKUP_RETENTION_MS {
        return Err(StoreError::invalid(format!(
            "min_retention_ms ({min_retention_ms}) must be at least DEFAULT_STATE_LOOKUP_RETENTION_MS ({DEFAULT_STATE_LOOKUP_RETENTION_MS})"
        )));
    }
    check_prev_state_lookup_retirable_impl(
        keyring_admin,
        min_retention_ms,
        expected_keyring,
        authority,
    )
}

/// Test-only pre-check variant allowing shorter retention windows before reindexing `usage_events`.
#[cfg(any(test, feature = "testkit"))]
pub(crate) fn check_prev_state_lookup_retirable_pg_unchecked(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<Option<PrevStateLookupIdentity>, StoreError> {
    if min_retention_ms < 0 {
        return Err(StoreError::invalid("min_retention_ms must not be negative"));
    }
    check_prev_state_lookup_retirable_impl(
        keyring_admin,
        min_retention_ms,
        expected_keyring,
        authority,
    )
}

fn check_prev_state_lookup_retirable_impl(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<Option<PrevStateLookupIdentity>, StoreError> {
    let client_mutex = Arc::clone(keyring_admin.client());
    let expected = expected_keyring.clone();
    let auth_owned = authority.cloned();
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let Some(actual) = query_keyring_identity_tx(&tx).await? else {
            return Err(StoreError::invalid(
                "keyring_admin database is missing `naming` key; refusing to retire state_lookup_prev",
            ));
        };
        if actual != expected {
            return Err(StoreError::invalid(
                "keyring_admin does not match the PgStateContext's keyring; refusing to retire state_lookup_prev",
            ));
        }
        if let Some(ref proof) = auth_owned {
            super::pg_state_authority::assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let Some(prev_row) = tx
            .query_opt(
                "SELECT root_key_handle, wrapped_key, updated_at \
                 FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1",
                &[&STATE_LOOKUP_PREV_KEY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        else {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(None);
        };
        let prev = PrevStateLookupIdentity {
            root_key_handle: prev_row.get(0),
            wrapped_key: prev_row.get(1),
            updated_at: prev_row.get(2),
        };
        let db_now = query_clock_ms_tx(&tx).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let age_ms = db_now.saturating_sub(prev.updated_at).max(0);
        if age_ms < min_retention_ms {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "state_lookup_prev is {age_ms}ms old; must retain at least {min_retention_ms}ms before retirement"
                )),
            });
        }
        Ok(Some(prev))
    })
}

/// Read the cluster/database identity and `naming` row fingerprint from the runtime keyring pool
/// to bind admin-connection operations to the exact PostgreSQL keyring backing a
/// [`PgStateContext`].
pub(crate) fn pg_naming_key_fingerprint(
    keyring_pool: &PgPool,
) -> Result<Option<PgKeyringIdentity>, StoreError> {
    let inner = keyring_pool.inner().clone();
    keyring_pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let identity = query_keyring_identity_tx(&tx).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(identity)
    })
}

/// Remove `state_lookup_prev` once `min_retention_ms` has elapsed since it was rotated out
/// (measured on the keyring cluster's `clock_timestamp()`; section 5.3), verifying under the
/// keyring root lock that `keyring_admin` points to the exact keyring database matching
/// `expected_keyring` and that `state_lookup_prev` still matches `expected_prev`.
///
/// Production callers are always bounded below by [`DEFAULT_STATE_LOOKUP_RETENTION_MS`] (31 days);
/// shorter retention intervals are confined to `testkit`/tests via
/// [`retire_prev_state_lookup_pg_unchecked`].
///
/// Refuses with [`StoreError::Conflict`] if `state_lookup_prev` is still within retention or was
/// replaced by a concurrent rotation after pre-check, ensuring live rows keyed under a newer
/// generation cannot become unfindable.
pub(crate) fn retire_prev_state_lookup_pg(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StoreError> {
    if min_retention_ms < DEFAULT_STATE_LOOKUP_RETENTION_MS {
        return Err(StoreError::invalid(format!(
            "min_retention_ms ({min_retention_ms}) must be at least DEFAULT_STATE_LOOKUP_RETENTION_MS ({DEFAULT_STATE_LOOKUP_RETENTION_MS})"
        )));
    }
    retire_prev_state_lookup_pg_impl(
        keyring_admin,
        min_retention_ms,
        expected_keyring,
        expected_prev,
        authority,
    )
}

/// Test-only helper allowing shorter retention windows when exercising `state_lookup_prev`
/// retirement in integration tests.
#[cfg(any(test, feature = "testkit"))]
pub(crate) fn retire_prev_state_lookup_pg_unchecked(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StoreError> {
    if min_retention_ms < 0 {
        return Err(StoreError::invalid("min_retention_ms must not be negative"));
    }
    retire_prev_state_lookup_pg_impl(
        keyring_admin,
        min_retention_ms,
        expected_keyring,
        expected_prev,
        authority,
    )
}

fn retire_prev_state_lookup_pg_impl(
    keyring_admin: &PgAdminConnection,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StoreError> {
    let client_mutex = Arc::clone(keyring_admin.client());
    let expected = expected_keyring.clone();
    let expected_prev_owned = expected_prev.clone();
    let auth_owned = authority.cloned();
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let Some(actual) = query_keyring_identity_tx(&tx).await? else {
            return Err(StoreError::invalid(
                "keyring_admin database is missing `naming` key; refusing to retire state_lookup_prev",
            ));
        };
        if actual != expected {
            return Err(StoreError::invalid(
                "keyring_admin does not match the PgStateContext's keyring; refusing to retire state_lookup_prev",
            ));
        }
        if let Some(ref proof) = auth_owned {
            super::pg_state_authority::assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let Some(prev_row) = tx
            .query_opt(
                "SELECT root_key_handle, wrapped_key, updated_at \
                 FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1 FOR UPDATE",
                &[&STATE_LOOKUP_PREV_KEY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        else {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(false);
        };
        let actual_prev = PrevStateLookupIdentity {
            root_key_handle: prev_row.get(0),
            wrapped_key: prev_row.get(1),
            updated_at: prev_row.get(2),
        };
        if actual_prev != expected_prev_owned {
            return Err(StoreError::Conflict {
                current: Some(
                    "state_lookup_prev changed during reindexing; retry retirement".to_owned(),
                ),
            });
        }
        let db_now = query_clock_ms_tx(&tx).await?;
        let age_ms = db_now.saturating_sub(actual_prev.updated_at).max(0);
        if age_ms < min_retention_ms {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "state_lookup_prev is {age_ms}ms old; must retain at least {min_retention_ms}ms before retirement"
                )),
            });
        }
        let removed = tx
            .execute(
                "DELETE FROM umbel_keyring.long_lived_keys \
                 WHERE name OPERATOR(pg_catalog.=) $1",
                &[&STATE_LOOKUP_PREV_KEY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if removed > 0 {
            tx.execute(
                "UPDATE umbel_keyring.state \
                 SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&db_now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(removed > 0)
    })
}

pub(super) async fn unwrap_long_lived_row_tx(
    tx: &Transaction<'_>,
    ks: &Arc<dyn KeyService>,
    name: &str,
) -> Result<Result<Option<Zeroizing<[u8; KEY_BYTES]>>, KeyServiceError>, StoreError> {
    let Some(row) = tx
        .query_opt(
            "SELECT version, root_key_handle, wrapped_key \
             FROM umbel_keyring.long_lived_keys \
             WHERE name OPERATOR(pg_catalog.=) $1",
            &[&name],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    else {
        return Ok(Ok(None));
    };
    let version = u64::try_from(row.get::<_, i64>(0))
        .map_err(|_| StoreError::Corrupt("negative long-lived key version".to_owned()))?;
    let row_root = KeyHandle::parse(row.get::<_, String>(1)).map_err(|e| e.to_store_error())?;
    let row_wrapped: Vec<u8> = row.get(2);
    match ks.unwrap(&row_root, &row_wrapped, &long_lived_aad(name, version)) {
        Ok(plain) => Ok(Ok(Some(plain))),
        Err(err) => Ok(Err(err)),
    }
}

pub(super) async fn assemble_extended_tx(
    tx: &Transaction<'_>,
    ks: &Arc<dyn KeyService>,
    base: &str,
    first: &[u8; KEY_BYTES],
) -> Result<Result<Zeroizing<Vec<u8>>, KeyServiceError>, StoreError> {
    let len_name = format!("{base}:len");
    let len_block = match unwrap_long_lived_row_tx(tx, ks, &len_name).await? {
        Ok(Some(b)) => b,
        Ok(None) => {
            // Never silently truncate an extended key to 32 bytes if canonical numeric
            // continuation chunks (`{base}:p1`..=`:p127`) exist without a `:len` header.
            let part_prefix = format!("{base}:p");
            let rows = tx
                .query(
                    "SELECT name FROM umbel_keyring.long_lived_keys \
                     WHERE pg_catalog.starts_with(name, $1)",
                    &[&part_prefix],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in rows {
                let chunk_name: String = row.get(0);
                if is_extended_chunk_name(base, &chunk_name) {
                    return Err(StoreError::Corrupt(format!(
                        "extended host key `{base}` is missing `{len_name}` while continuation chunk `{chunk_name}` exists"
                    )));
                }
            }
            return Ok(Ok(Zeroizing::new(first.to_vec())));
        }
        Err(err) => return Ok(Err(err)),
    };
    let (total_len, tag) = decode_extended_len_header(base, &len_block)?;
    let mut out = Zeroizing::new(Vec::with_capacity(total_len));
    out.extend_from_slice(first);
    let chunks = (total_len - KEY_BYTES).div_ceil(KEY_BYTES);
    for idx in 1..=chunks {
        let part_name = format!("{base}:p{idx}");
        let chunk = match unwrap_long_lived_row_tx(tx, ks, &part_name).await? {
            Ok(Some(c)) => c,
            Ok(None) => {
                return Err(StoreError::Corrupt(format!(
                    "missing extended host key chunk `{part_name}`"
                )));
            }
            Err(err) => return Ok(Err(err)),
        };
        let take = (total_len - out.len()).min(KEY_BYTES);
        out.extend_from_slice(&chunk[..take]);
    }
    verify_extended_digest(base, &out, &tag)?;
    Ok(Ok(out))
}

async fn check_no_extended_orphans_tx(tx: &Transaction<'_>, base: &str) -> Result<(), StoreError> {
    let len_name = format!("{base}:len");
    let part_prefix = format!("{base}:p");
    let rows = tx
        .query(
            "SELECT name FROM umbel_keyring.long_lived_keys \
             WHERE name OPERATOR(pg_catalog.=) $1 \
                OR pg_catalog.starts_with(name, $2)",
            &[&len_name, &part_prefix],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in rows {
        let candidate: String = row.get(0);
        if candidate == len_name || is_extended_chunk_name(base, &candidate) {
            return Err(StoreError::Corrupt(format!(
                "orphaned extended host key entry `{candidate}` exists without base key `{base}`"
            )));
        }
    }
    Ok(())
}

async fn insert_long_lived_row_tx(
    tx: &Transaction<'_>,
    ks: &Arc<dyn KeyService>,
    root_handle: &KeyHandle,
    name: &str,
    plain: &[u8; KEY_BYTES],
    now: i64,
) -> Result<(), StoreError> {
    let wrapped = ks
        .wrap(root_handle, plain, &long_lived_aad(name, 1))
        .map_err(|e| e.to_store_error())?;
    tx.execute(
        "INSERT INTO umbel_keyring.long_lived_keys \
         (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
         VALUES ($1, 1, $2, $3, $4, $4)",
        &[&name, &root_handle.as_str(), &wrapped, &now],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Atomically import a 32..=65536-byte extended long-lived key (`base` plus `:len` and `:p1..:pk`
/// when longer than 32 bytes) inside one root-locked transaction.
pub(crate) fn import_extended_long_lived_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    base: &str,
    bytes: &[u8],
    required_move: Option<(&str, &str, Option<&StateAuthorityProof>)>,
) -> Result<(), StoreError> {
    if bytes.len() < KEY_BYTES || bytes.len() > MAX_EXTENDED_LONG_LIVED_BYTES {
        return Err(StoreError::invalid(format!(
            "extended long-lived key `{base}` must be between {KEY_BYTES} and {MAX_EXTENDED_LONG_LIVED_BYTES} bytes (got {})",
            bytes.len()
        )));
    }
    if let Some((req_id, req_tok, req_auth)) = required_move {
        #[cfg(not(any(test, feature = "testkit")))]
        if req_auth.is_none() {
            return Err(StoreError::Conflict {
                current: Some(
                    "importing host keys for a PostgreSQL keyring state-move requires an authoritative @state proof"
                        .to_owned(),
                ),
            });
        }
        #[cfg(any(test, feature = "testkit"))]
        let _ = req_auth;
        validate_keyring_move_id(req_id)?;
        validate_keyring_attempt_token(req_tok)?;
    }
    let inner = pool.inner().clone();
    let ks = Arc::clone(key_service);
    let base_owned = base.to_owned();
    let bytes_owned = Zeroizing::new(bytes.to_vec());
    let req_move =
        required_move.map(|(id, tok, auth)| (id.to_owned(), tok.to_owned(), auth.cloned()));
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        if let Some((ref req_id, ref req_tok, ref req_auth)) = req_move {
            if let Some(proof) = req_auth {
                assert_state_binding_proof_tx(&tx, proof).await?;
            }
            let open_match: bool = tx
                .query_one(
                    "SELECT umbel_keyring.move_check_open($1, $2)",
                    &[req_id, req_tok],
                )
                .await
                .map_err(|e| map_move_fn_pg_error(&e))?
                .get(0);
            if !open_match {
                let status: Option<String> = tx
                    .query_one("SELECT umbel_keyring.move_status()", &[])
                    .await
                    .map_err(|e| map_move_fn_pg_error(&e))?
                    .get(0);
                let detail = match status {
                    None => format!(
                        "keyring move reservation `{req_id}` is not active; refusing to import host key `{base_owned}`"
                    ),
                    Some(st) => {
                        let desc = format_move_status(&st)?;
                        format!(
                            "keyring move reservation is `{desc}` (or superseded attempt), not open attempt `{req_id}`; refusing to import host key `{base_owned}`"
                        )
                    }
                };
                return Err(StoreError::Conflict {
                    current: Some(detail),
                });
            }
        } else if base_owned.starts_with("host:")
            && let Some(active_status) = tx
                .query_one("SELECT umbel_keyring.move_status()", &[])
                .await
                .map_err(|e| map_move_fn_pg_error(&e))?
                .get::<_, Option<String>>(0)
        {
            let active_desc = format_move_status(&active_status)?;
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_desc}`; refusing un-fenced import of host key `{base_owned}`"
                )),
            });
        }

        if let Some(first) = unwrap_long_lived_row_tx(&tx, &ks, &base_owned)
            .await?
            .map_err(|e| e.to_store_error())?
        {
            let existing = assemble_extended_tx(&tx, &ks, &base_owned, &first)
                .await?
                .map_err(|e| e.to_store_error())?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if existing.as_slice() == bytes_owned.as_slice() {
                return Ok(());
            }
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "long-lived key `{base_owned}` already exists with different material ({} vs {} bytes)",
                    existing.len(),
                    bytes_owned.len()
                )),
            });
        }

        check_no_extended_orphans_tx(&tx, &base_owned).await?;

        let state_row = tx
            .query_opt(
                "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
        let root_handle =
            KeyHandle::parse(state_row.get::<_, String>(0)).map_err(|e| e.to_store_error())?;
        let now = now_ms();

        if bytes_owned.len() > KEY_BYTES {
            for (idx, chunk) in bytes_owned[KEY_BYTES..].chunks(KEY_BYTES).enumerate() {
                let mut block = Zeroizing::new([0u8; KEY_BYTES]);
                block[..chunk.len()].copy_from_slice(chunk);
                let part_name = format!("{base_owned}:p{}", idx + 1);
                insert_long_lived_row_tx(&tx, &ks, &root_handle, &part_name, &block, now).await?;
            }
            let len_block = encode_extended_len_header(&bytes_owned);
            let len_name = format!("{base_owned}:len");
            insert_long_lived_row_tx(&tx, &ks, &root_handle, &len_name, &len_block, now).await?;
        }
        let mut first = Zeroizing::new([0u8; KEY_BYTES]);
        first.copy_from_slice(&bytes_owned[..KEY_BYTES]);
        insert_long_lived_row_tx(&tx, &ks, &root_handle, &base_owned, &first, now).await?;

        tx.execute(
            "UPDATE umbel_keyring.state \
             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Atomically load an existing extended long-lived key or create a fresh 32-byte key in one
/// root-locked transaction.
pub(crate) fn get_or_create_extended_long_lived_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    base: &str,
) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let inner = pool.inner().clone();
    let ks = Arc::clone(key_service);
    let base_owned = base.to_owned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        if let Some(first) = unwrap_long_lived_row_tx(&tx, &ks, &base_owned)
            .await?
            .map_err(|e| e.to_store_error())?
        {
            let full = assemble_extended_tx(&tx, &ks, &base_owned, &first)
                .await?
                .map_err(|e| e.to_store_error())?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(full);
        }

        if base_owned.starts_with("host:")
            && let Some(active_status) = tx
                .query_one("SELECT umbel_keyring.move_status()", &[])
                .await
                .map_err(|e| map_move_fn_pg_error(&e))?
                .get::<_, Option<String>>(0)
        {
            let active_desc = format_move_status(&active_status)?;
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_desc}`; refusing to create host key `{base_owned}`"
                )),
            });
        }

        check_no_extended_orphans_tx(&tx, &base_owned).await?;

        let state_row = tx
            .query_opt(
                "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
        let root_handle =
            KeyHandle::parse(state_row.get::<_, String>(0)).map_err(|e| e.to_store_error())?;
        let mut fresh = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *fresh)?;
        let now = now_ms();
        insert_long_lived_row_tx(&tx, &ks, &root_handle, &base_owned, &fresh, now).await?;
        tx.execute(
            "UPDATE umbel_keyring.state \
             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(Zeroizing::new(fresh.to_vec()))
    })
}

/// Atomically load an existing extended long-lived key (`Ok(None)` if absent) from one shared
/// root-locked read transaction.
pub(crate) fn load_extended_long_lived_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    base: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
    for attempt in 0..2 {
        let inner = pool.inner().clone();
        let ks = Arc::clone(key_service);
        let base_owned = base.to_owned();
        let outcome: Result<Option<Zeroizing<Vec<u8>>>, KeyServiceError> =
            pool.runtime().block_on(async move {
                let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let (k1, k2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let res = match unwrap_long_lived_row_tx(&tx, &ks, &base_owned).await? {
                    Ok(None) => Ok(None),
                    Ok(Some(first)) => {
                        match assemble_extended_tx(&tx, &ks, &base_owned, &first).await? {
                            Ok(full) => Ok(Some(full)),
                            Err(ks_err) => Err(ks_err),
                        }
                    }
                    Err(ks_err) => Err(ks_err),
                };
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(res)
            })?;
        match outcome {
            Ok(v) => return Ok(v),
            Err(KeyServiceError::KeyDestroyed(_)) if attempt == 0 => continue,
            Err(ks_err) => return Err(ks_err.to_store_error()),
        }
    }
    Err(StoreError::Unavailable { retryable: true })
}

/// Load an existing 32-byte long-lived key (`Ok(None)` if absent) under the shared root lock.
pub(crate) fn load_long_lived_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    name: &str,
) -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError> {
    for attempt in 0..2 {
        let inner = pool.inner().clone();
        let ks = Arc::clone(key_service);
        let name_owned = name.to_owned();
        let outcome: Result<Option<Zeroizing<[u8; KEY_BYTES]>>, KeyServiceError> =
            pool.runtime().block_on(async move {
                let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let (k1, k2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let res = unwrap_long_lived_row_tx(&tx, &ks, &name_owned).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(res)
            })?;
        match outcome {
            Ok(v) => return Ok(v),
            Err(KeyServiceError::KeyDestroyed(_)) if attempt == 0 => continue,
            Err(ks_err) => return Err(ks_err.to_store_error()),
        }
    }
    Err(StoreError::Unavailable { retryable: true })
}

/// Remove scratch `certify:<namespace>:*` long-lived keys created during a `store-certify` run.
///
/// # Errors
/// [`StoreError`] on invalid namespace or database failure.
pub fn cleanup_certify_long_lived_keys(
    keyring_admin: &PgAdminConnection,
    namespace: &str,
) -> Result<u64, StoreError> {
    if namespace.is_empty()
        || !namespace
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(StoreError::invalid("invalid certify key namespace"));
    }
    let prefix = format!("certify:{namespace}:");
    let client_mutex = Arc::clone(keyring_admin.client());
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let removed = tx
            .execute(
                "DELETE FROM umbel_keyring.long_lived_keys \
                 WHERE pg_catalog.starts_with(name, $1)",
                &[&prefix],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(removed)
    })
}

/// Return whether any scratch `certify:<namespace>:*` long-lived keys exist in the PostgreSQL
/// keyring (used to establish ownership of legacy `certify_scratch` rows lacking identity columns).
///
/// # Errors
/// [`StoreError`] on invalid namespace or database failure.
pub fn has_certify_long_lived_keys(
    keyring_admin: &PgAdminConnection,
    namespace: &str,
) -> Result<bool, StoreError> {
    if namespace.is_empty()
        || !namespace
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(StoreError::invalid("invalid certify key namespace"));
    }
    let prefix = format!("certify:{namespace}:");
    let client_mutex = Arc::clone(keyring_admin.client());
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let exists: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM umbel_keyring.long_lived_keys \
                     WHERE pg_catalog.starts_with(name, $1) \
                 )",
                &[&prefix],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(exists)
    })
}

/// Return the lexicographically first long-lived key name starting with `prefix` (if any).
pub(crate) fn find_long_lived_with_prefix_pg(
    pool: &PgPool,
    prefix: &str,
) -> Result<Option<String>, StoreError> {
    let inner = pool.inner().clone();
    let pref = prefix.to_owned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let found: Option<String> = tx
            .query_opt(
                "SELECT name FROM umbel_keyring.long_lived_keys \
                 WHERE pg_catalog.starts_with(name, $1) \
                 ORDER BY name ASC LIMIT 1",
                &[&pref],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(found)
    })
}

/// Atomically reserve `umbel_keyring.move_reservations` under `"umbel_keyring:root"` via
/// `umbel_keyring.move_reserve` (Class B).
pub(crate) fn reserve_host_key_move_pg(
    pool: &PgPool,
    move_id: &str,
    attempt_token: &str,
    expected_sealed_token: Option<&str>,
    authority: Option<&StateAuthorityProof>,
) -> Result<bool, StoreError> {
    #[cfg(not(any(test, feature = "testkit")))]
    if authority.is_none() {
        return Err(StoreError::Conflict {
            current: Some(
                "reserving a PostgreSQL keyring state-move requires an authoritative @state proof"
                    .to_owned(),
            ),
        });
    }
    validate_keyring_move_id(move_id)?;
    validate_keyring_attempt_token(attempt_token)?;
    if attempt_token.is_empty() {
        return Err(StoreError::invalid(
            "state-move attempt token must not be empty",
        ));
    }
    if let Some(tok) = expected_sealed_token {
        validate_keyring_attempt_token(tok)?;
        if tok.is_empty() {
            return Err(StoreError::invalid(
                "expected current attempt token must not be empty when specified",
            ));
        }
    }
    let inner = pool.inner().clone();
    let id = move_id.to_owned();
    let tok = attempt_token.to_owned();
    let expected_sealed = expected_sealed_token.map(str::to_owned);
    let auth_owned = authority.cloned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        if let Some(ref proof) = auth_owned {
            assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let now = now_ms();
        let resumed: bool = tx
            .query_one(
                "SELECT umbel_keyring.move_reserve($1, $2, $3, $4)",
                &[&id, &tok, &expected_sealed, &now],
            )
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(resumed)
    })
}

/// Return the active `store-move --state` reservation `move_id` (prefixed `sealed:` or `cleaning:`
/// when sealed/cleaning, without exposing the secret attempt token), or `None` if absent.
pub(crate) fn active_host_key_move_pg(pool: &PgPool) -> Result<Option<String>, StoreError> {
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let status: Option<String> = tx
            .query_one("SELECT umbel_keyring.move_status()", &[])
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        status.as_deref().map(format_move_status).transpose()
    })
}

/// Atomically verify `authority` against `umbel_keyring.state_binding`, read the active move
/// reservation status (token-redacted), and check whether any `host:*` keys exist in one shared
/// root-locked keyring transaction (Astra #2).
pub(crate) fn inspect_move_status_bound_pg(
    pool: &PgPool,
    authority: &StateAuthorityProof,
) -> Result<(Option<String>, bool), StoreError> {
    let inner = pool.inner().clone();
    let auth_owned = authority.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        assert_state_binding_proof_tx(&tx, &auth_owned).await?;
        let status: Option<String> = tx
            .query_one("SELECT umbel_keyring.move_status()", &[])
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        let has_host_keys: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM umbel_keyring.long_lived_keys \
                     WHERE pg_catalog.starts_with(name, 'host:') \
                 )",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let formatted = status.as_deref().map(format_move_status).transpose()?;
        Ok((formatted, has_host_keys))
    })
}

/// Release an **open** `umbel_keyring.move_reservations` row for `move_id` via
/// `umbel_keyring.move_release_open` (Class B / B1). ALWAYS requires a proven attempt token
/// (`expected_open_token`, plus optional `alt_expected_open_token` for in-flight resume pending
/// token), refuses `sealed:`/`cleaning:` reservations, and refuses releasing while `host:*` keys
/// exist.
pub(crate) fn release_host_key_move_pg(
    pool: &PgPool,
    move_id: &str,
    require_empty_host_keys: bool,
    expected_open_token: &str,
    alt_expected_open_token: Option<&str>,
    authority: Option<&StateAuthorityProof>,
) -> Result<bool, StoreError> {
    #[cfg(not(any(test, feature = "testkit")))]
    if authority.is_none() {
        return Err(StoreError::Conflict {
            current: Some(
                "releasing a PostgreSQL keyring state-move requires an authoritative @state proof"
                    .to_owned(),
            ),
        });
    }
    validate_keyring_move_id(move_id)?;
    validate_keyring_attempt_token(expected_open_token)?;
    if expected_open_token.is_empty() {
        return Err(StoreError::invalid(
            "releasing an open keyring reservation requires an authenticated attempt token",
        ));
    }
    if let Some(tok) = alt_expected_open_token {
        validate_keyring_attempt_token(tok)?;
        if tok.is_empty() {
            return Err(StoreError::invalid(
                "alternate expected attempt token must not be empty when specified",
            ));
        }
    }
    let inner = pool.inner().clone();
    let id = move_id.to_owned();
    let expected_tok = expected_open_token.to_owned();
    let alt_tok = alt_expected_open_token.map(str::to_owned);
    let auth_owned = authority.cloned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        if let Some(ref proof) = auth_owned {
            assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let released: bool = tx
            .query_one(
                "SELECT umbel_keyring.move_release_open($1, $2, $3, $4)",
                &[&id, &require_empty_host_keys, &expected_tok, &alt_tok],
            )
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(released)
    })
}
