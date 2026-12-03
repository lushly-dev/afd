//! `state_lookup_prev` retirement and PostgreSQL keyring identity helpers
//! (split out of `pg_long_lived.rs`).

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::STATE_LOOKUP_PREV_KEY;
use crate::state::query_clock_ms_tx;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::pg_long_lived::DEFAULT_STATE_LOOKUP_RETENTION_MS;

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
pub(super) struct PgKeyringDbIdentity {
    system_identifier: String,
    database_name: String,
    naming: Option<(String, Vec<u8>)>,
}

pub(super) async fn query_keyring_db_and_opt_naming_tx(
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

pub(super) fn query_keyring_db_and_opt_naming_pool(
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

/// Error returned by `state_lookup_prev` retirement when commit acknowledgement reconciliation is
/// needed (`commit_unknown == true` means PostgreSQL may have already deleted `state_lookup_prev`
/// and bumped `generation`).
#[derive(Debug)]
pub struct StateLookupRetireError {
    /// True iff `COMMIT` was attempted after deleting `state_lookup_prev` and `pg_xact_status`
    /// could not resolve whether the transaction committed or aborted.
    pub commit_unknown: bool,
    /// Underlying database, keyring, retention-window, or authority error.
    pub error: StoreError,
}

impl StateLookupRetireError {
    pub(crate) fn known(error: StoreError) -> Self {
        Self {
            commit_unknown: false,
            error,
        }
    }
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
/// Reconciles lost `COMMIT` acknowledgements via `pg_xact_status(xid8)` against `keyring_pool` so
/// callers never conceal a committed retirement.
pub(crate) fn retire_prev_state_lookup_pg(
    keyring_admin: &PgAdminConnection,
    keyring_pool: Option<&PgPool>,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StateLookupRetireError> {
    if min_retention_ms < DEFAULT_STATE_LOOKUP_RETENTION_MS {
        return Err(StateLookupRetireError::known(StoreError::invalid(format!(
            "min_retention_ms ({min_retention_ms}) must be at least DEFAULT_STATE_LOOKUP_RETENTION_MS ({DEFAULT_STATE_LOOKUP_RETENTION_MS})"
        ))));
    }
    retire_prev_state_lookup_pg_impl(
        keyring_admin,
        keyring_pool,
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
    keyring_pool: Option<&PgPool>,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StateLookupRetireError> {
    if min_retention_ms < 0 {
        return Err(StateLookupRetireError::known(StoreError::invalid(
            "min_retention_ms must not be negative",
        )));
    }
    retire_prev_state_lookup_pg_impl(
        keyring_admin,
        keyring_pool,
        min_retention_ms,
        expected_keyring,
        expected_prev,
        authority,
    )
}

fn retire_prev_state_lookup_pg_impl(
    keyring_admin: &PgAdminConnection,
    keyring_pool: Option<&PgPool>,
    min_retention_ms: i64,
    expected_keyring: &PgKeyringIdentity,
    expected_prev: &PrevStateLookupIdentity,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<bool, StateLookupRetireError> {
    let client_mutex = Arc::clone(keyring_admin.client());
    let expected = expected_keyring.clone();
    let expected_prev_owned = expected_prev.clone();
    let auth_owned = authority.cloned();
    let commit_xid: Arc<std::sync::Mutex<Option<String>>> = Arc::new(std::sync::Mutex::new(None));
    let commit_xid_tx = Arc::clone(&commit_xid);
    let tx_res: Result<bool, StoreError> = keyring_admin.runtime().block_on(async move {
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
                 SET last_verified_at = NULL, \
                     generation = generation OPERATOR(pg_catalog.+) 1, \
                     updated_at = $1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&db_now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let xid_text = crate::tx::current_xact_id_text(&tx).await?;
            *commit_xid_tx
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(xid_text);
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(removed > 0)
    });
    match tx_res {
        Ok(retired) => Ok(retired),
        Err(err) => {
            let xid_opt = commit_xid
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            let Some(xid_text) = xid_opt else {
                return Err(StateLookupRetireError::known(err));
            };
            let Some(pool) = keyring_pool else {
                return Err(StateLookupRetireError {
                    commit_unknown: true,
                    error: err,
                });
            };
            match crate::tx::query_xact_outcome(pool, &TxAccess::Admin, &xid_text) {
                crate::tx::PgXactOutcome::Committed => Ok(true),
                crate::tx::PgXactOutcome::Aborted => Err(StateLookupRetireError::known(err)),
                crate::tx::PgXactOutcome::Unknown => Err(StateLookupRetireError {
                    commit_unknown: true,
                    error: err,
                }),
            }
        }
    }
}
