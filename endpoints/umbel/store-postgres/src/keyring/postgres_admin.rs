//! Admin-role operations on [`PostgresKeyring`]: root-key rotation (`store-root-rotate`) and
//! host-key rotation (`store-rekey --host-keys`, phase 6 specification section 4.7).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::connect::PgAdminConnection;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::KeyringBackend;
use crate::keyring::pg_migrate::PERIOD_KEY_PREFIX;
use crate::keyring::postgres::{PostgresKeyring, long_lived_aad, random_label};
use crate::keyring::postgres_ops::{
    PeriodDestroyError, PeriodDestroyOutcome, alloc_intent_lock_key, period_item_lock_key,
    unlock_session_locks_or_discard,
};
use crate::keyservice::{KeyHandle, KeyState};
use crate::seal::fill_random;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

/// Outcome of [`PostgresKeyring::rotate_root_key_detailed`] (`store-root-rotate`, section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootRotateReport {
    /// Newly created active root key handle in the key service.
    pub new_handle: KeyHandle,
    /// Retired previous root key handle scheduled/destroyed in the key service.
    pub previous_handle: KeyHandle,
    /// Observed key-service state of `previous_handle` (`Some(Destroying | Destroyed | Active)`),
    /// or `None` when key-service observation failed post-commit so the old root's state is
    /// unknown (another instance may already have completed its pending destruction).
    pub previous_state: Option<KeyState>,
    /// Number of `umbel_keyring.long_lived_keys` rows rewrapped under `new_handle`.
    pub rewrapped_count: usize,
    /// New keyring generation after rotation.
    pub generation: u64,
    /// Timestamp in Unix epoch milliseconds recorded on `umbel_keyring.state.root_created_at`.
    pub rotated_at_ms: i64,
}

/// Error returned by [`PostgresKeyring::rotate_host_keys_with_partial`], preserving affected key
/// names and exact PostgreSQL commit reconciliation (`pg_xact_status`) on `COMMIT` failures.
#[derive(Debug)]
pub struct PgHostRotateError {
    /// True iff PostgreSQL definitively committed the host-key updates (`pg_xact_status == 'committed'`).
    pub committed: bool,
    /// True iff `COMMIT` was attempted and PostgreSQL transaction status could not be resolved
    /// (`'in progress'`, `NULL`, or connection failure).
    pub commit_unknown: bool,
    /// Every `host:*` key name updated inside the transaction before `COMMIT`.
    pub affected_keys: Vec<String>,
    /// Underlying database or key-service error.
    pub error: StoreError,
}

/// Error returned by [`PostgresKeyring::rotate_root_key_with_partial`] when root rotation fails.
///
/// - `committed: Some(report)` — PostgreSQL definitively committed (`pg_xact_status == 'committed'`)
///   the new active root key and `pending_key_destructions` row, then post-commit destruction,
///   bookkeeping, or `COMMIT` acknowledgement failed.
/// - `committed: None, commit_unknown: true` — `COMMIT` was sent, acknowledgement failed, and
///   `pg_xact_status` returned `'in progress'`, `NULL`, or could not be queried; `attempted_new_handle`
///   is preserved untouched and the operator must inspect live state before retrying.
/// - `committed: None, commit_unknown: false` — failed before commit or `pg_xact_status == 'aborted'`;
///   if cleaning up the unused `new_handle` also failed, `attempted_new_handle` preserves the
///   orphaned handle and `error` includes the cleanup failure.
#[derive(Debug)]
pub struct RootRotatePartialError {
    /// Present iff the PostgreSQL transaction is definitively known to have committed.
    pub committed: Option<Box<RootRotateReport>>,
    /// True iff `COMMIT` was attempted and PostgreSQL transaction status could not be resolved.
    pub commit_unknown: bool,
    /// Newly created root handle preserved when `commit_unknown` is true OR when rollback cleanup
    /// failed to destroy it in the key service.
    pub attempted_new_handle: Option<KeyHandle>,
    /// Diagnostic detail describing a secondary HSM cleanup failure when a rolled-back or aborted
    /// rotation failed to destroy `attempted_new_handle`.
    pub cleanup_error: Option<String>,
    /// Underlying error from the transaction, key service destruction, or completion bookkeeping
    /// (preserved intact without altering its [`StoreError`] variant).
    pub error: StoreError,
}

/// Insert a newly allocated `umbel_keyring.epoch_keys` row and advance
/// `umbel_keyring.state.generation` inside `tx`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_epoch_alloc_in_tx(
    tx: &tokio_postgres::Transaction<'_>,
    backend_id: &str,
    schema_name: &str,
    epoch_i64: i64,
    period_i64: i64,
    wrapped: &[u8],
    now: i64,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO umbel_keyring.epoch_keys \
         (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at) \
         VALUES ($1, $2, $3, $4, 'created', $5, $6)",
        &[
            &backend_id,
            &schema_name,
            &epoch_i64,
            &period_i64,
            &wrapped,
            &now,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let gen_updated = tx
        .execute(
            "UPDATE umbel_keyring.state \
             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if gen_updated == 0 {
        return Err(StoreError::Corrupt(
            "missing umbel_keyring.state row".to_owned(),
        ));
    }
    Ok(())
}

impl PostgresKeyring {
    /// Prove `keyring_admin` and `self.pool()` reach the exact same **live running** PostgreSQL
    /// instance and database (not merely a physical backup/restore sharing `system_identifier`
    /// and `current_database()`), using a random session-level advisory-lock challenge.
    fn verify_admin_matches_pool(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<(), StoreError> {
        let mut nonce = [0u8; 8];
        fill_random(&mut nonce)?;
        let c1 = i32::from_be_bytes([nonce[0], nonce[1], nonce[2], nonce[3]]);
        let c2 = i32::from_be_bytes([nonce[4], nonce[5], nonce[6], nonce[7]]);

        // Step 1: Acquire a random session-level advisory lock on `keyring_admin` and read its
        // `(system_identifier, current_database(), pg_backend_pid())`.
        let client_mutex = Arc::clone(keyring_admin.client());
        let (admin_sys_id, admin_db, admin_pid): (String, String, i32) =
            keyring_admin.runtime().block_on(async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let row = tx
                    .query_one(
                        "SELECT system_identifier::pg_catalog.text, \
                                pg_catalog.current_database()::pg_catalog.text, \
                                pg_catalog.pg_backend_pid(), \
                                pg_catalog.pg_try_advisory_lock($1, $2) \
                         FROM pg_catalog.pg_control_system()",
                        &[&c1, &c2],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let acquired: bool = row.get(3);
                if !acquired {
                    return Err(StoreError::Unavailable { retryable: true });
                }
                Ok((row.get(0), row.get(1), row.get(2)))
            })?;

        // Step 2: While `keyring_admin` holds `(c1, c2)`, probe on `self.pool()`. On the exact
        // same live database, `pg_try_advisory_xact_lock(c1, c2)` MUST return `false`.
        let pool = self.pool().inner().clone();
        let probe: Result<(String, String, i32, bool), StoreError> =
            self.pool().runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let row = tx
                    .query_one(
                        "SELECT system_identifier::pg_catalog.text, \
                                pg_catalog.current_database()::pg_catalog.text, \
                                pg_catalog.pg_backend_pid(), \
                                pg_catalog.pg_try_advisory_xact_lock($1, $2) \
                         FROM pg_catalog.pg_control_system()",
                        &[&c1, &c2],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((row.get(0), row.get(1), row.get(2), row.get(3)))
            });

        // Step 3: Always release the challenge lock on `keyring_admin`.
        let unlock_mutex = Arc::clone(keyring_admin.client());
        let _ = keyring_admin.runtime().block_on(async move {
            let client = unlock_mutex.lock().await;
            let _ = client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&c1, &c2])
                .await;
            Ok(())
        });

        let (pool_sys_id, pool_db, pool_pid, pool_acquired_lock) = probe?;
        if pool_sys_id != admin_sys_id
            || pool_db != admin_db
            || pool_pid == admin_pid
            || pool_acquired_lock
        {
            return Err(StoreError::invalid(
                "keyring_admin connection does not match the live keyring pool database instance"
                    .to_owned(),
            ));
        }
        Ok(())
    }

    /// Verify `handle` is neither the active root key in `umbel_keyring.state` nor referenced by
    /// any row in `umbel_keyring.long_lived_keys` before calling `KeyService::destroy`.
    pub(super) fn ensure_not_active_root(&self, handle: &KeyHandle) -> Result<(), StoreError> {
        let pool = self.pool().inner().clone();
        let h_str = handle.as_str().to_owned();
        self.pool().runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let is_active_state: bool = tx
                .query_one(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM umbel_keyring.state \
                         WHERE root_key_handle OPERATOR(pg_catalog.=) $1 \
                     )",
                    &[&h_str],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let is_referenced_ll: bool = tx
                .query_one(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM umbel_keyring.long_lived_keys \
                         WHERE root_key_handle OPERATOR(pg_catalog.=) $1 \
                     )",
                    &[&h_str],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if is_active_state || is_referenced_ll {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy active or referenced root key handle `{h_str}`"
                )));
            }
            Ok(())
        })
    }

    /// Rotate the keyring root key (`store-root-rotate`, section 4.7): enforced at the database
    /// level to require the **keyring admin role** (`PgAdminConnection`).
    ///
    /// Returns `(new_root_handle, old_root_handle)`.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] / [`StoreError::Unavailable`] / [`StoreError::Invalid`].
    pub fn rotate_root_key(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<(KeyHandle, KeyHandle), StoreError> {
        let report = self.rotate_root_key_detailed(keyring_admin)?;
        Ok((report.new_handle, report.previous_handle))
    }

    /// Rotate the keyring root key under `keyring_admin`, returning the full [`RootRotateReport`].
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] / [`StoreError::Unavailable`] / [`StoreError::Invalid`].
    pub fn rotate_root_key_detailed(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<RootRotateReport, StoreError> {
        self.rotate_root_key_with_partial(keyring_admin)
            .map_err(|e| e.error)
    }

    /// Rotate the keyring root key under `keyring_admin`, preserving the committed
    /// [`RootRotateReport`] inside [`RootRotatePartialError`] if post-commit destruction or
    /// completion bookkeeping of the retired root handle fails (so operators do not re-rotate).
    ///
    /// # Errors
    /// [`RootRotatePartialError`] (with `committed: Some(...)` if the new root is already live).
    pub fn rotate_root_key_with_partial(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<RootRotateReport, RootRotatePartialError> {
        let pre_err = |error| RootRotatePartialError {
            committed: None,
            commit_unknown: false,
            attempted_new_handle: None,
            cleanup_error: None,
            error,
        };
        self.verify_admin_matches_pool(keyring_admin)
            .map_err(pre_err)?;
        // Fail closed if any previously retired root or pending destruction cannot be resumed,
        // so a subsequent rotation never silently leaves an older root key active in the HSM.
        self.resume_pending_destructions().map_err(pre_err)?;
        let ks = Arc::clone(self.key_service());
        let new_label = random_label("umbel-root").map_err(pre_err)?;
        let _ = KeyHandle::parse(&new_label).map_err(|e| pre_err(e.to_store_error()))?;
        let now = self.now_ms();
        let (ak1, ak2) = alloc_intent_lock_key(&new_label);

        // Step 1: Acquire session lock on `alloc_intent_lock_key(&new_label)` and durably record
        // the `'root_alloc'` intent in `pending_key_destructions` BEFORE calling `ks.create`, so a
        // crash or ambiguous create error can always be discovered and destroyed by
        // `resume_pending_destructions`. Error paths perform best-effort unlock (PostgreSQL also
        // releases any session lock automatically when the admin connection closes).
        {
            let client_mutex = Arc::clone(keyring_admin.client());
            let label_for_intent = new_label.clone();
            keyring_admin
                .runtime()
                .block_on(async move {
                    let mut client = client_mutex.lock().await;
                    client
                        .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&ak1, &ak2])
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let insert_res: Result<(), StoreError> = async {
                        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                        // Stamp sentinel `destroyed_at = -1` (non-NULL) so older rolling-upgrade
                        // instances running `WHERE destroyed_at IS NULL` never see or destroy an
                        // in-flight `'root_alloc'` handle; current recovery checks `destroyed_at >= 0`.
                        tx.execute(
                            "INSERT INTO umbel_keyring.pending_key_destructions \
                             (key_handle, kind, created_at, destroyed_at) \
                             VALUES ($1, 'root_alloc', $2, -1) \
                             ON CONFLICT (key_handle) DO NOTHING",
                            &[&label_for_intent, &now],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        Ok(())
                    }
                    .await;
                    if insert_res.is_err() {
                        let _ = client
                            .query_one(
                                "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                                &[&ak1, &ak2],
                            )
                            .await;
                    }
                    insert_res
                })
                .map_err(pre_err)?;
        }

        let unlock_alloc_intent = || {
            let client_mutex = Arc::clone(keyring_admin.client());
            let _ = keyring_admin.runtime().block_on(async move {
                let client = client_mutex.lock().await;
                let _ = client
                    .query_one(
                        "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                        &[&ak1, &ak2],
                    )
                    .await;
                Ok(())
            });
        };

        let delete_root_alloc_intent = |handle_str: &str| {
            let client_mutex = Arc::clone(keyring_admin.client());
            let h = handle_str.to_owned();
            let _ = keyring_admin.runtime().block_on(async move {
                let mut client = client_mutex.lock().await;
                if let Ok(tx) = begin_write_tx(&mut client, TxMode::Admin).await {
                    let _ = tx
                        .execute(
                            "DELETE FROM umbel_keyring.pending_key_destructions \
                             WHERE key_handle OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) 'root_alloc'",
                            &[&h],
                        )
                        .await;
                    let _ = tx.commit().await;
                }
                Ok(())
            });
        };

        let new_handle = match ks.create(&new_label) {
            Ok(h) => h,
            Err(e) => {
                // Keep the `'root_alloc'` intent row in `pending_key_destructions` because
                // `ks.create` can fail after creating the HSM object (e.g. PKCS#11 session loss
                // during attribute checks); `resume_pending_destructions` will confirm destruction.
                unlock_alloc_intent();
                return Err(pre_err(e.to_store_error()));
            }
        };
        if new_handle.as_str() != new_label {
            // Never destroy an unexpected handle without ownership checks — it could identify an
            // existing live key. Leave the `'root_alloc'` intent for `new_label` and report the
            // unexpected handle for operator reconciliation.
            unlock_alloc_intent();
            return Err(pre_err(StoreError::Corrupt(format!(
                "key service returned unexpected root handle `{new_handle}` for label `{new_label}`; \
                 unexpected handle preserved for operator reconciliation"
            ))));
        }

        let client_mutex = Arc::clone(keyring_admin.client());
        let new_handle_for_tx = new_handle.clone();
        let new_label_for_tx = new_label.clone();
        let ks_for_tx = Arc::clone(&ks);
        #[cfg(feature = "testkit")]
        let commit_fault_slot = Arc::clone(self.commit_fault_slot());

        // Track whether `commit()` was reached and stash `(xid8, old_handle, rewrapped_count,
        // generation)` so a lost `COMMIT` acknowledgement is reconciled definitively via
        // `pg_xact_status(xid8)` (never mistaking an in-flight commit for an abort).
        type RootCommitMeta = (String, KeyHandle, usize, u64);
        let commit_attempted = Arc::new(AtomicBool::new(false));
        let commit_flag = Arc::clone(&commit_attempted);
        let commit_meta: Arc<std::sync::Mutex<Option<RootCommitMeta>>> =
            Arc::new(std::sync::Mutex::new(None));
        let commit_meta_tx = Arc::clone(&commit_meta);
        let tx_outcome: Result<(KeyHandle, usize, u64), StoreError> =
            keyring_admin.runtime().block_on(async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let (k1, k2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                let state_row = tx
                    .query_opt(
                        "SELECT root_key_handle FROM umbel_keyring.state \
                         WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| {
                        StoreError::Corrupt("missing umbel_keyring.state row".to_owned())
                    })?;
                let old_raw: String = state_row.get(0);
                let old_handle = KeyHandle::parse(old_raw).map_err(|e| e.to_store_error())?;

                let rows = tx
                    .query(
                        "SELECT name, version, root_key_handle, wrapped_key \
                         FROM umbel_keyring.long_lived_keys ORDER BY name FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let rewrapped_count = rows.len();
                // Verify every long-lived row agrees with the locked active root handle BEFORE
                // unwrapping or modifying any row, so a mixed-root keyring fails closed without
                // leaving another root key active.
                let mut entries = Vec::with_capacity(rows.len());
                for row in rows {
                    let name: String = row.get(0);
                    let version_i64: i64 = row.get(1);
                    let version = u64::try_from(version_i64).map_err(|_| {
                        StoreError::Corrupt(format!("negative version on long_lived_keys.{name}"))
                    })?;
                    let row_root_raw: String = row.get(2);
                    let row_root =
                        KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
                    if row_root != old_handle {
                        return Err(StoreError::Corrupt(format!(
                            "long_lived_keys.{name} is wrapped under `{row_root}`, \
                             which disagrees with active state root `{old_handle}`"
                        )));
                    }
                    let wrapped: Vec<u8> = row.get(3);
                    entries.push((name, version, wrapped));
                }

                for (name, version, wrapped) in entries {
                    let aad = long_lived_aad(&name, version);
                    let secret = ks_for_tx
                        .unwrap(&old_handle, &wrapped, &aad)
                        .map_err(|e| e.to_store_error())?;
                    let rewrapped = ks_for_tx
                        .wrap(&new_handle_for_tx, &secret, &aad)
                        .map_err(|e| e.to_store_error())?;

                    tx.execute(
                        "UPDATE umbel_keyring.long_lived_keys \
                         SET root_key_handle = $1, wrapped_key = $2, updated_at = $3 \
                         WHERE name OPERATOR(pg_catalog.=) $4",
                        &[&new_handle_for_tx.as_str(), &rewrapped, &now, &name],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                // Clear `last_verified_at` in the same transaction: every backup verified before
                // this rotation was wrapped under the destroyed old root and can no longer open.
                let gen_row = tx
                    .query_one(
                        "UPDATE umbel_keyring.state \
                         SET root_key_handle = $1, root_created_at = $2, \
                             last_verified_at = NULL, \
                             generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $2 \
                         WHERE id OPERATOR(pg_catalog.=) 1 \
                         RETURNING generation",
                        &[&new_handle_for_tx.as_str(), &now],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let gen_i64: i64 = gen_row.get(0);
                let generation = u64::try_from(gen_i64)
                    .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))?;

                // Durably record the retiring root key and clear the `'root_alloc'` intent in the
                // exact same commit transaction so a crash or HSM fault after commit can always
                // finish destroying `old_handle` while `new_handle` is never treated as an orphan.
                tx.execute(
                    "INSERT INTO umbel_keyring.pending_key_destructions \
                     (key_handle, kind, created_at) VALUES ($1, 'root', $2) \
                     ON CONFLICT (key_handle) DO NOTHING",
                    &[&old_handle.as_str(), &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.execute(
                    "DELETE FROM umbel_keyring.pending_key_destructions \
                     WHERE key_handle IN ($1, $2) \
                       AND kind OPERATOR(pg_catalog.=) 'root_alloc'",
                    &[&new_handle_for_tx.as_str(), &new_label_for_tx.as_str()],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                let xid_text = crate::tx::current_xact_id_text(&tx).await?;
                #[cfg(feature = "testkit")]
                let fault = crate::tx::take_commit_fault(&commit_fault_slot);
                #[cfg(feature = "testkit")]
                let xid_text = if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown)) {
                    "0".to_owned()
                } else {
                    xid_text
                };
                *commit_meta_tx
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some((xid_text, old_handle.clone(), rewrapped_count, generation));
                commit_flag.store(true, Ordering::Release);
                #[cfg(feature = "testkit")]
                crate::tx::commit_maybe_fault(tx, fault).await?;
                #[cfg(not(feature = "testkit"))]
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((old_handle, rewrapped_count, generation))
            });

        let rollback_cleanup = |err: StoreError| -> RootRotatePartialError {
            match ks.destroy(&new_handle) {
                Ok(destroyed) => {
                    if destroyed.state == KeyState::Destroyed {
                        delete_root_alloc_intent(new_handle.as_str());
                        if new_handle.as_str() != new_label {
                            delete_root_alloc_intent(&new_label);
                        }
                    }
                    unlock_alloc_intent();
                    pre_err(err)
                }
                Err(cleanup_err) => {
                    // Keep the `'root_alloc'` intent row in `pending_key_destructions` so
                    // `resume_pending_destructions` destroys `new_handle` once HSM recovers.
                    unlock_alloc_intent();
                    RootRotatePartialError {
                        committed: None,
                        commit_unknown: false,
                        attempted_new_handle: Some(new_handle.clone()),
                        cleanup_error: Some(format!(
                            "failed to destroy rolled-back root handle `{new_handle}`: {cleanup_err}"
                        )),
                        error: err,
                    }
                }
            }
        };

        let (old_handle, rewrapped_count, generation) = match tx_outcome {
            Ok(res) => {
                unlock_alloc_intent();
                res
            }
            Err(err) => {
                if !commit_attempted.load(Ordering::Acquire) {
                    return Err(rollback_cleanup(err));
                }
                let Some((xid_text, old_handle, rewrapped_count, generation)) = commit_meta
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                else {
                    unlock_alloc_intent();
                    return Err(RootRotatePartialError {
                        committed: None,
                        commit_unknown: true,
                        attempted_new_handle: Some(new_handle),
                        cleanup_error: None,
                        error: err,
                    });
                };
                // Reconcile definitively via PostgreSQL's CLOG (`pg_xact_status`):
                // - `'committed'` -> new root is live; never destroy `new_handle`
                // - `'aborted'`   -> definitively rolled back; safe to destroy unused `new_handle`
                // - `'in progress'` / `NULL` / error -> unknown; preserve `new_handle` untouched
                match crate::tx::query_xact_outcome(
                    self.pool(),
                    &crate::tx::TxAccess::Admin,
                    &xid_text,
                ) {
                    crate::tx::PgXactOutcome::Committed => {
                        unlock_alloc_intent();
                        let observed_prev_state = ks.state(&old_handle).ok();
                        return Err(RootRotatePartialError {
                            committed: Some(Box::new(RootRotateReport {
                                new_handle,
                                previous_handle: old_handle,
                                previous_state: observed_prev_state,
                                rewrapped_count,
                                generation,
                                rotated_at_ms: now,
                            })),
                            commit_unknown: false,
                            attempted_new_handle: None,
                            cleanup_error: None,
                            error: err,
                        });
                    }
                    crate::tx::PgXactOutcome::Aborted => {
                        return Err(rollback_cleanup(err));
                    }
                    crate::tx::PgXactOutcome::Unknown => {
                        unlock_alloc_intent();
                        return Err(RootRotatePartialError {
                            committed: None,
                            commit_unknown: true,
                            attempted_new_handle: Some(new_handle),
                            cleanup_error: None,
                            error: err,
                        });
                    }
                }
            }
        };

        // Transaction committed with `new_handle` live and `old_handle` durably recorded in
        // `pending_key_destructions`; double-check `old_handle` is no longer active or referenced
        // before calling `KeyService::destroy`, then destroy it and mark it completed. If any
        // post-commit step fails, return the committed report so the operator does not re-rotate.
        if let Err(error) = self.ensure_not_active_root(&old_handle) {
            let observed_prev_state = ks.state(&old_handle).ok();
            return Err(RootRotatePartialError {
                committed: Some(Box::new(RootRotateReport {
                    new_handle,
                    previous_handle: old_handle,
                    previous_state: observed_prev_state,
                    rewrapped_count,
                    generation,
                    rotated_at_ms: now,
                })),
                commit_unknown: false,
                attempted_new_handle: None,
                cleanup_error: None,
                error,
            });
        }
        let outcome = match ks.destroy(&old_handle) {
            Ok(o) => o,
            Err(err) => {
                let observed_prev_state = ks.state(&old_handle).ok();
                return Err(RootRotatePartialError {
                    committed: Some(Box::new(RootRotateReport {
                        new_handle,
                        previous_handle: old_handle,
                        previous_state: observed_prev_state,
                        rewrapped_count,
                        generation,
                        rotated_at_ms: now,
                    })),
                    commit_unknown: false,
                    attempted_new_handle: None,
                    cleanup_error: None,
                    error: err.to_store_error(),
                });
            }
        };
        if outcome.state == KeyState::Destroyed
            && let Err(error) =
                self.mark_pending_destruction_done(&old_handle, outcome.destroyed_at_ms.max(now))
        {
            return Err(RootRotatePartialError {
                committed: Some(Box::new(RootRotateReport {
                    new_handle,
                    previous_handle: old_handle,
                    previous_state: Some(outcome.state),
                    rewrapped_count,
                    generation,
                    rotated_at_ms: now,
                })),
                commit_unknown: false,
                attempted_new_handle: None,
                cleanup_error: None,
                error,
            });
        }
        Ok(RootRotateReport {
            new_handle,
            previous_handle: old_handle,
            previous_state: Some(outcome.state),
            rewrapped_count,
            generation,
            rotated_at_ms: now,
        })
    }

    /// Rotate every `host:*` long-lived key entry in `umbel_keyring.long_lived_keys` under
    /// `keyring_admin`, reconciling lost `COMMIT` acknowledgements via `pg_xact_status` so callers
    /// never lose the affected key list or misreport committed mutations as rolled back.
    ///
    /// # Errors
    /// [`PgHostRotateError`].
    pub fn rotate_host_keys_with_partial(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<Vec<String>, PgHostRotateError> {
        self.rotate_host_keys_with_replacements_partial(keyring_admin, None)
    }

    /// Rotate every logical `host:*` key (including extended `:len` + `:pN` keys as atomic units)
    /// under `keyring_admin`, optionally using caller-supplied replacement bytes so `@state`'s
    /// authenticated `host-keys:sealed` anchor can stage the exact next generation before commit.
    pub fn rotate_host_keys_with_replacements_partial(
        &self,
        keyring_admin: &PgAdminConnection,
        replacements: Option<&std::collections::BTreeMap<String, Zeroizing<Vec<u8>>>>,
    ) -> Result<Vec<String>, PgHostRotateError> {
        if let Err(error) = self.verify_admin_matches_pool(keyring_admin) {
            return Err(PgHostRotateError {
                committed: false,
                commit_unknown: false,
                affected_keys: Vec::new(),
                error,
            });
        }
        let ks = Arc::clone(self.key_service());
        let client_mutex = Arc::clone(keyring_admin.client());
        let now = self.now_ms();
        let replacements_owned = replacements.cloned();
        type HostCommitMeta = (String, Vec<String>);
        let commit_attempted = Arc::new(AtomicBool::new(false));
        let commit_flag = Arc::clone(&commit_attempted);
        let commit_meta: Arc<std::sync::Mutex<Option<HostCommitMeta>>> =
            Arc::new(std::sync::Mutex::new(None));
        let commit_meta_tx = Arc::clone(&commit_meta);
        #[cfg(feature = "testkit")]
        let host_fault_slot = Arc::clone(self.commit_fault_slot());

        let tx_res: Result<Vec<String>, StoreError> =
            keyring_admin.runtime().block_on(async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let (k1, k2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                let state_row = tx
                    .query_opt(
                        "SELECT root_key_handle FROM umbel_keyring.state \
                         WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| {
                        StoreError::Corrupt("missing umbel_keyring.state row".to_owned())
                    })?;
                let root_raw: String = state_row.get(0);
                let root_handle = KeyHandle::parse(root_raw).map_err(|e| e.to_store_error())?;

                let rows = tx
                    .query(
                        "SELECT name, version, root_key_handle, wrapped_key \
                         FROM umbel_keyring.long_lived_keys \
                         WHERE pg_catalog.starts_with(name, 'host:') ORDER BY name FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                // Authenticate every existing `host:*` entry against the locked active root,
                // name, and version, and validate all logical keys (including extended `:len` +
                // `:pN` keys) BEFORE mutating any row.
                let mut versions = std::collections::BTreeMap::new();
                let mut raw_entries = std::collections::BTreeMap::new();
                for row in rows {
                    let name: String = row.get(0);
                    let version_i64: i64 = row.get(1);
                    let version = u64::try_from(version_i64).map_err(|_| {
                        StoreError::Corrupt(format!("negative version on long_lived_keys.{name}"))
                    })?;
                    let row_root_raw: String = row.get(2);
                    let row_root =
                        KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
                    if row_root != root_handle {
                        return Err(StoreError::Corrupt(format!(
                            "long_lived_keys.{name} is wrapped under `{row_root}`, \
                             which disagrees with active state root `{root_handle}`"
                        )));
                    }
                    let existing_wrapped: Vec<u8> = row.get(3);
                    let existing_aad = long_lived_aad(&name, version);
                    let plain = ks
                        .unwrap(&root_handle, &existing_wrapped, &existing_aad)
                        .map_err(|e| match e {
                            crate::keyservice::KeyServiceError::Unavailable(_) => {
                                e.to_store_error()
                            }
                            other => StoreError::Corrupt(format!(
                                "failed to authenticate existing long_lived_keys.{name} before rotation: {other}"
                            )),
                        })?;
                    versions.insert(name.clone(), version);
                    raw_entries.insert(name, plain);
                }

                let plans = crate::keyring::types::plan_logical_host_key_rotations(
                    &raw_entries,
                    replacements_owned.as_ref(),
                )?;
                let mut rotated = Vec::with_capacity(plans.len());
                for plan in plans {
                    for (slot_name, fresh) in plan.raw_updates {
                        let version = versions.get(&slot_name).copied().ok_or_else(|| {
                            StoreError::Corrupt(format!(
                                "missing long_lived_keys slot `{slot_name}` during rotation"
                            ))
                        })?;
                        let next_version = version.checked_add(1).ok_or_else(|| {
                            StoreError::Corrupt("long-lived key version overflow".to_owned())
                        })?;
                        let next_ver_i64 = i64::try_from(next_version).map_err(|_| {
                            StoreError::Corrupt("long-lived key version exceeds i64".to_owned())
                        })?;
                        let aad = long_lived_aad(&slot_name, next_version);
                        let wrapped = ks
                            .wrap(&root_handle, &fresh, &aad)
                            .map_err(|e| e.to_store_error())?;
                        tx.execute(
                            "UPDATE umbel_keyring.long_lived_keys \
                             SET version = $1, root_key_handle = $2, wrapped_key = $3, updated_at = $4 \
                             WHERE name OPERATOR(pg_catalog.=) $5",
                            &[&next_ver_i64, &root_handle.as_str(), &wrapped, &now, &slot_name],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }
                    rotated.push(plan.logical_name);
                }

                if !rotated.is_empty() {
                    // Clear `last_verified_at` in the same transaction: any previously verified
                    // backup holds the old `host:*` keys rotated here.
                    tx.execute(
                        "UPDATE umbel_keyring.state \
                         SET last_verified_at = NULL, \
                             generation = generation OPERATOR(pg_catalog.+) 1, \
                             updated_at = $1 \
                         WHERE id OPERATOR(pg_catalog.=) 1",
                        &[&now],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                    let xid_text = crate::tx::current_xact_id_text(&tx).await?;
                    #[cfg(feature = "testkit")]
                    let fault = crate::tx::take_commit_fault(&host_fault_slot);
                    #[cfg(feature = "testkit")]
                    let xid_text = if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown))
                    {
                        "0".to_owned()
                    } else {
                        xid_text
                    };
                    *commit_meta_tx
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some((xid_text, rotated.clone()));
                    commit_flag.store(true, Ordering::Release);
                    #[cfg(feature = "testkit")]
                    crate::tx::commit_maybe_fault(tx, fault).await?;
                    #[cfg(not(feature = "testkit"))]
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(rotated);
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(rotated)
            });

        match tx_res {
            Ok(rotated) => Ok(rotated),
            Err(error) => {
                if !commit_attempted.load(Ordering::Acquire) {
                    return Err(PgHostRotateError {
                        committed: false,
                        commit_unknown: false,
                        affected_keys: Vec::new(),
                        error,
                    });
                }
                let Some((xid_text, affected_keys)) = commit_meta
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                else {
                    return Err(PgHostRotateError {
                        committed: false,
                        commit_unknown: true,
                        affected_keys: Vec::new(),
                        error,
                    });
                };
                match crate::tx::query_xact_outcome(
                    self.pool(),
                    &crate::tx::TxAccess::Admin,
                    &xid_text,
                ) {
                    crate::tx::PgXactOutcome::Committed => Err(PgHostRotateError {
                        committed: true,
                        commit_unknown: false,
                        affected_keys,
                        error,
                    }),
                    crate::tx::PgXactOutcome::Aborted => Err(PgHostRotateError {
                        committed: false,
                        commit_unknown: false,
                        affected_keys: Vec::new(),
                        error,
                    }),
                    crate::tx::PgXactOutcome::Unknown => Err(PgHostRotateError {
                        committed: false,
                        commit_unknown: true,
                        affected_keys,
                        error,
                    }),
                }
            }
        }
    }

    /// Rotate every `host:*` long-lived key entry in `umbel_keyring.long_lived_keys` under
    /// `keyring_admin` (`store-rekey --host-keys`, section 4.7 compromise step 3), replacing each
    /// with fresh OS-random 32-byte key material wrapped under the active root key and bumping
    /// `umbel_keyring.state.generation` so running instances reload on their next generation check.
    ///
    /// Returns the rotated key names (never key bytes).
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] / [`StoreError::Unavailable`] / [`StoreError::Invalid`].
    pub fn rotate_host_keys(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<Vec<String>, StoreError> {
        self.rotate_host_keys_with_partial(keyring_admin)
            .map_err(|e| e.error)
    }

    pub(super) fn copy_epoch_keys_impl(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let backend = backend_id.to_owned();
        let src = src_schema.to_owned();
        let dst = dst_schema.to_owned();
        let eps = epochs.to_vec();
        let now = self.now_ms();

        self.pool().runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            for ep in eps {
                let ep_i64 =
                    i64::try_from(ep).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
                let probe = tx
                    .query_opt(
                        "SELECT period_id FROM umbel_keyring.epoch_keys \
                         WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                           AND schema_name OPERATOR(pg_catalog.=) $2 \
                           AND epoch OPERATOR(pg_catalog.=) $3",
                        &[&backend, &src, &ep_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or(StoreError::EpochMissing { epoch: ep })?;
                let probe_period_i64: i64 = probe.get(0);
                let (pk1, pk2) =
                    crate::keyring::postgres_ops::period_item_lock_key(&backend, probe_period_i64);
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&pk1, &pk2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let row = tx
                    .query_opt(
                        "SELECT e.period_id, e.state, e.wrapped_key, p.key_handle, p.state \
                         FROM umbel_keyring.epoch_keys e \
                         JOIN umbel_keyring.period_keys p \
                           ON p.backend_id OPERATOR(pg_catalog.=) e.backend_id \
                          AND p.period_id OPERATOR(pg_catalog.=) e.period_id \
                         WHERE e.backend_id OPERATOR(pg_catalog.=) $1 \
                           AND e.schema_name OPERATOR(pg_catalog.=) $2 \
                           AND e.epoch OPERATOR(pg_catalog.=) $3 FOR UPDATE OF p",
                        &[&backend, &src, &ep_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or(StoreError::EpochMissing { epoch: ep })?;
                let period_i64: i64 = row.get(0);
                let period_id = u64::try_from(period_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let state: String = row.get(1);
                let src_wrapped: Vec<u8> = row.get(2);
                let handle_str: String = row.get(3);
                let pk_state: String = row.get(4);
                if pk_state != "active" {
                    return Err(StoreError::EpochMissing { epoch: ep });
                }
                let handle = KeyHandle::parse(&handle_str).map_err(|e| e.to_store_error())?;

                let src_aad =
                    crate::keyring::postgres::epoch_key_aad(&backend, &src, ep, period_id);
                let raw = ks
                    .unwrap(&handle, &src_wrapped, &src_aad)
                    .map_err(|e| e.to_store_error())?;
                let dst_aad =
                    crate::keyring::postgres::epoch_key_aad(&backend, &dst, ep, period_id);
                let dst_wrapped = ks
                    .wrap(&handle, &raw, &dst_aad)
                    .map_err(|e| e.to_store_error())?;

                tx.execute(
                    "INSERT INTO umbel_keyring.epoch_keys \
                     (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7) \
                     ON CONFLICT (backend_id, schema_name, epoch) DO UPDATE SET \
                         period_id = EXCLUDED.period_id, \
                         state = EXCLUDED.state, \
                         wrapped_key = EXCLUDED.wrapped_key",
                    &[
                        &backend,
                        &dst,
                        &ep_i64,
                        &period_i64,
                        &state,
                        &dst_wrapped,
                        &now,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.execute(
                "UPDATE umbel_keyring.state SET generation = generation OPERATOR(pg_catalog.+) 1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    /// Destroy a `'destroying'` or crashed `'creating'` period key while holding the per-period
    /// session advisory lock across the DB reference check, `KeyService::destroy`, and final
    /// `state = 'destroyed'` update, so no concurrent allocation can bind to the period in flight.
    /// Reconciles lost `COMMIT` acknowledgements on the final DB update via `pg_xact_status`.
    pub(super) fn destroy_period_under_item_lock(
        &self,
        backend_id: &str,
        period_i64: i64,
        expected_handle: &KeyHandle,
        creating_only: bool,
        authority: Option<&crate::keyring::StateAuthorityProof>,
    ) -> Result<PeriodDestroyOutcome, PeriodDestroyError> {
        let known_err = |error| PeriodDestroyError {
            commit_unknown: false,
            error,
        };
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let b_id = backend_id.to_owned();
        let handle = expected_handle.clone();
        let h_str = handle.as_str().to_owned();
        let now_fn_ms = self.now_ms();
        let auth_owned = authority.cloned();
        let (pk1, pk2) = period_item_lock_key(&b_id, period_i64);
        #[cfg(feature = "testkit")]
        let finalize_fault_slot = Arc::clone(self.period_finalize_commit_fault_slot());

        enum PeriodDestroyStep {
            Done(PeriodDestroyOutcome),
            Tx2CommitFailed { xid_text: String, error: StoreError },
        }

        let step = self
            .pool()
            .runtime()
            .block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                // Strict lock order: acquire SESSION-scoped shared `umbel_keyring:root` BEFORE
                // `period_item` and hold it across proof verification, `ks.destroy`, and `tx2`
                // finalization so a concurrent `rebind_state_binding` cannot slip between proof
                // verification and irreversible HSM destruction.
                let root_shared_lock = if auth_owned.is_some() {
                    let (rk1, rk2) =
                        advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                    client
                        .query_one(
                            "SELECT pg_catalog.pg_advisory_lock_shared($1, $2)",
                            &[&rk1, &rk2],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    Some((rk1, rk2))
                } else {
                    None
                };
                let got_item_res: Result<bool, StoreError> = if creating_only {
                    client
                        .query_one(
                            "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                            &[&pk1, &pk2],
                        )
                        .await
                        .map(|r| r.get(0))
                        .map_err(|e| map_pg_error(&e))
                } else {
                    client
                        .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                        .await
                        .map(|_| true)
                        .map_err(|e| map_pg_error(&e))
                };
                let got_item = match got_item_res {
                    Ok(v) => v,
                    Err(err) => {
                        unlock_session_locks_or_discard(client, None, root_shared_lock).await;
                        return Err(err);
                    }
                };
                if !got_item {
                    unlock_session_locks_or_discard(client, None, root_shared_lock).await;
                    return Ok(PeriodDestroyStep::Done(match ks.state(&handle) {
                        Ok(KeyState::Destroyed) => PeriodDestroyOutcome::AlreadyDestroyed,
                        Ok(KeyState::Destroying) => PeriodDestroyOutcome::DelayedDestroying,
                        _ => PeriodDestroyOutcome::Contended,
                    }));
                }

                let res: Result<PeriodDestroyStep, StoreError> = async {
                    if !h_str.starts_with(PERIOD_KEY_PREFIX) {
                        return Err(StoreError::Corrupt(format!(
                            "refusing to destroy non-period handle `{h_str}`"
                        )));
                    }
                    let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                    if let Some(ref proof) = auth_owned {
                        super::pg_state_authority::assert_state_binding_proof_tx(&tx, proof)
                            .await?;
                    }
                    let row = tx
                        .query_opt(
                            "SELECT state, key_handle FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2 FOR UPDATE",
                            &[&b_id, &period_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let Some(row) = row else {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(PeriodDestroyStep::Done(match ks.state(&handle) {
                            Ok(KeyState::Destroyed) => PeriodDestroyOutcome::AlreadyDestroyed,
                            Ok(KeyState::Destroying) => PeriodDestroyOutcome::DelayedDestroying,
                            _ => PeriodDestroyOutcome::Skipped,
                        }));
                    };
                    let st: String = row.get(0);
                    let cur_h: String = row.get(1);
                    if cur_h != h_str || st == "destroyed" {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(PeriodDestroyStep::Done(match ks.state(&handle) {
                            Ok(KeyState::Destroyed) => PeriodDestroyOutcome::AlreadyDestroyed,
                            Ok(KeyState::Destroying) => PeriodDestroyOutcome::DelayedDestroying,
                            _ => PeriodDestroyOutcome::Skipped,
                        }));
                    }
                    let eligible = if creating_only {
                        st == "creating" || st == "destroying"
                    } else {
                        st == "destroying"
                    };
                    if !eligible {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(PeriodDestroyStep::Done(PeriodDestroyOutcome::Skipped));
                    }
                    let is_root: bool = tx
                        .query_one(
                            "SELECT EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle OPERATOR(pg_catalog.=) $1) \
                                 OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle OPERATOR(pg_catalog.=) $1)",
                            &[&h_str],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    if is_root {
                        return Err(StoreError::Corrupt(format!(
                            "refusing to destroy active or referenced root key handle `{h_str}`"
                        )));
                    }
                    let ref_cnt: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.count(*) FROM umbel_keyring.epoch_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2",
                            &[&b_id, &period_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    if ref_cnt > 0 {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Err(StoreError::Corrupt(format!(
                            "refusing to destroy period ({b_id}, {period_i64}): {ref_cnt} epoch_keys row(s) still reference it"
                        )));
                    }
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    let outcome = ks.destroy(&handle).map_err(|e| e.to_store_error())?;
                    if outcome.state == KeyState::Destroyed {
                        let tx2 = begin_write_tx(&mut client, TxMode::Rotation).await?;
                        if st == "creating" {
                            // Never-activated `'creating'` reservation: remove the row once the
                            // HSM confirms `Destroyed` so exact-period retries can reuse this
                            // period id.
                            tx2.execute(
                                "DELETE FROM umbel_keyring.period_keys \
                                 WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                                   AND period_id OPERATOR(pg_catalog.=) $2 \
                                   AND state OPERATOR(pg_catalog.=) 'creating'",
                                &[&b_id, &period_i64],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        } else {
                            let effective_ms = outcome.destroyed_at_ms.max(now_fn_ms);
                            tx2.execute(
                                "UPDATE umbel_keyring.period_keys \
                                 SET state = 'destroyed', destroyed_at = GREATEST(created_at, $1) \
                                 WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                                   AND period_id OPERATOR(pg_catalog.=) $3 \
                                   AND state OPERATOR(pg_catalog.=) 'destroying'",
                                &[&effective_ms, &b_id, &period_i64],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        }
                        let xid2_text = crate::tx::current_xact_id_text(&tx2).await?;
                        #[cfg(feature = "testkit")]
                        let fault = crate::tx::take_commit_fault(&finalize_fault_slot);
                        #[cfg(feature = "testkit")]
                        let xid2_text =
                            if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown)) {
                                "0".to_owned()
                            } else {
                                xid2_text
                            };
                        #[cfg(feature = "testkit")]
                        let commit_res = crate::tx::commit_maybe_fault(tx2, fault).await;
                        #[cfg(not(feature = "testkit"))]
                        let commit_res = tx2.commit().await.map_err(|e| map_pg_error(&e));
                        if let Err(error) = commit_res {
                            return Ok(PeriodDestroyStep::Tx2CommitFailed {
                                xid_text: xid2_text,
                                error,
                            });
                        }
                        Ok(PeriodDestroyStep::Done(PeriodDestroyOutcome::Destroyed))
                    } else {
                        Ok(PeriodDestroyStep::Done(
                            PeriodDestroyOutcome::DelayedDestroying,
                        ))
                    }
                }
                .await;

                unlock_session_locks_or_discard(client, Some((pk1, pk2)), root_shared_lock).await;
                res
            })
            .map_err(known_err)?;

        match step {
            PeriodDestroyStep::Done(outcome) => Ok(outcome),
            PeriodDestroyStep::Tx2CommitFailed { xid_text, error } => {
                match crate::tx::query_xact_outcome(self.pool(), &TxAccess::Rotation, &xid_text) {
                    crate::tx::PgXactOutcome::Committed => Ok(PeriodDestroyOutcome::Destroyed),
                    crate::tx::PgXactOutcome::Aborted => Err(PeriodDestroyError {
                        commit_unknown: false,
                        error,
                    }),
                    crate::tx::PgXactOutcome::Unknown => Err(PeriodDestroyError {
                        commit_unknown: true,
                        error,
                    }),
                }
            }
        }
    }

    pub(super) fn resume_pending_destructions_scoped(
        &self,
        scope: Option<(&str, &str)>,
        authority: Option<&crate::keyring::StateAuthorityProof>,
    ) -> Result<usize, crate::keyring::ResumeDestructionsError> {
        let known_err = |error| crate::keyring::ResumeDestructionsError {
            completed_epochs: Vec::new(),
            failed_epoch: None,
            commit_unknown: false,
            error,
        };
        let pool = self.pool().inner().clone();
        let scope_backend = scope.map(|(b, _)| b.to_owned());
        let auth_owned = authority.cloned();
        let pending: Vec<(String, i64, KeyHandle, String)> = self
            .pool()
            .runtime()
            .block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                if let Some(ref proof) = auth_owned {
                    crate::keyring::pg_state_authority::assert_state_binding_proof_tx(&tx, proof)
                        .await?;
                }
                let rows = match scope_backend.as_deref() {
                    Some(b_id) => {
                        tx.query(
                            "SELECT backend_id, period_id, key_handle, state \
                             FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND state IN ('destroying', 'creating')",
                            &[&b_id],
                        )
                        .await
                    }
                    None => {
                        tx.query(
                            "SELECT backend_id, period_id, key_handle, state \
                             FROM umbel_keyring.period_keys \
                             WHERE state IN ('destroying', 'creating')",
                            &[],
                        )
                        .await
                    }
                }
                .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let b_id: String = r.get(0);
                    let p_id: i64 = r.get(1);
                    let h_raw: String = r.get(2);
                    let st: String = r.get(3);
                    let handle = KeyHandle::parse(h_raw).map_err(|e| e.to_store_error())?;
                    out.push((b_id, p_id, handle, st));
                }
                Ok(out)
            })
            .map_err(known_err)?;

        let mut finished = 0usize;
        for (b_id, p_id, handle, st) in pending {
            let outcome = self
                .destroy_period_under_item_lock(&b_id, p_id, &handle, st == "creating", authority)
                .map_err(|e| crate::keyring::ResumeDestructionsError {
                    completed_epochs: Vec::new(),
                    failed_epoch: None,
                    commit_unknown: e.commit_unknown,
                    error: e.error,
                })?;
            if matches!(outcome, PeriodDestroyOutcome::Destroyed) {
                finished += 1;
            }
        }
        if scope.is_some() {
            return Ok(finished);
        }
        // Read ALL rows in `pending_key_destructions` (not only `destroyed_at IS NULL`) and verify
        // any stamped row against `key_service.state(&handle) == KeyState::Destroyed`, so a
        // runtime-role premature `UPDATE (destroyed_at)` cannot hide an undestroyed retired root.
        let pending_roots: Vec<(KeyHandle, String, Option<i64>)> = {
            let pool = self.pool().inner().clone();
            self.pool()
                .runtime()
                .block_on(async move {
                    let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                    let rows = tx
                        .query(
                            "SELECT key_handle, kind, destroyed_at \
                             FROM umbel_keyring.pending_key_destructions",
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    let mut out = Vec::with_capacity(rows.len());
                    for r in rows {
                        let h_raw: String = r.get(0);
                        let kind: String = r.get(1);
                        let destroyed_at: Option<i64> = r.get(2);
                        out.push((
                            KeyHandle::parse(h_raw).map_err(|e| e.to_store_error())?,
                            kind,
                            destroyed_at,
                        ));
                    }
                    Ok(out)
                })
                .map_err(known_err)?
        };
        for (handle, kind, destroyed_at) in pending_roots {
            if !handle
                .as_str()
                .starts_with(crate::keyring::pg_migrate::ROOT_KEY_PREFIX)
            {
                return Err(known_err(StoreError::Corrupt(format!(
                    "refusing to destroy non-root handle `{handle}` from pending_key_destructions"
                ))));
            }
            if destroyed_at.is_some_and(|ts| ts >= 0) {
                let hsm_state = self
                    .key_service()
                    .state(&handle)
                    .map_err(|e| known_err(e.to_store_error()))?;
                if hsm_state == KeyState::Destroyed {
                    continue;
                }
            }
            if kind == "root_alloc" {
                if self
                    .destroy_root_alloc_if_unheld(&handle)
                    .map_err(known_err)?
                {
                    finished += 1;
                }
                continue;
            }
            self.ensure_not_active_root(&handle).map_err(known_err)?;
            let outcome = self
                .key_service()
                .destroy(&handle)
                .map_err(|e| known_err(e.to_store_error()))?;
            if outcome.state == KeyState::Destroyed {
                self.mark_pending_destruction_done(&handle, outcome.destroyed_at_ms)
                    .map_err(known_err)?;
                finished += 1;
            }
        }
        Ok(finished)
    }
}
