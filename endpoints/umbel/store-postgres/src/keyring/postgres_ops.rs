//! Period/epoch allocation, destruction, recovery, and copy operations on [`PostgresKeyring`]
//! (phase 6 specification section 4.7; D138, D149).

use std::sync::Arc;

use umbel_store::StoreError;

use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::pg_migrate::{PERIOD_KEY_PREFIX, ROOT_KEY_PREFIX};
use crate::keyring::postgres::{PostgresKeyring, epoch_key_aad, random_label};
use crate::keyring::{
    DestroyEpochError, EpochAllocError, EpochAllocOutcome, FORCED_PERIOD_BASE, PeriodAllocation,
};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, KeyState};
use crate::seal::EpochKey;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

pub(super) fn period_item_lock_key(backend_id: &str, period_id: i64) -> (i32, i32) {
    advisory_lock_key(
        AdvisoryNamespace::RotationLease,
        &format!("umbel_keyring:period_item:{backend_id}:{period_id}"),
    )
}

/// Scope prefix of [`alloc_intent_lock_key`], shared with the SQL derivation in
/// `umbel_keyring.root_bootstrap_intent` so the two cannot drift.
pub(super) const ALLOC_INTENT_SCOPE_PREFIX: &str = "umbel_keyring:alloc:";

pub(super) fn alloc_intent_lock_key(handle: &str) -> (i32, i32) {
    advisory_lock_key(
        AdvisoryNamespace::Migration,
        &format!("{ALLOC_INTENT_SCOPE_PREFIX}{handle}"),
    )
}

/// Outcome of [`PostgresKeyring::destroy_period_under_item_lock`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PeriodDestroyOutcome {
    /// This call destroyed the HSM handle and finalized `period_keys` as `'destroyed'`.
    Destroyed,
    /// Another session already finalized `period_keys` as `'destroyed'` (or removed the row) and
    /// the key service confirms `KeyState::Destroyed` for the expected handle.
    AlreadyDestroyed,
    /// Key service returned `KeyState::Destroying` (delayed destruction); DB stays `'destroying'`.
    DelayedDestroying,
    /// Per-period advisory lock is currently held by another session (`creating_only`).
    Contended,
    /// Row state/handle did not match an eligible destruction target and the handle is not
    /// confirmed `Destroyed` in the key service.
    Skipped,
}

/// Error returned by [`PostgresKeyring::destroy_period_under_item_lock`], preserving whether the
/// final `period_keys` `COMMIT` acknowledgement failed with an unresolved `pg_xact_status`.
#[derive(Debug)]
pub(super) struct PeriodDestroyError {
    pub(super) commit_unknown: bool,
    pub(super) error: StoreError,
}

async fn try_load_existing_epoch_in_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ks: &Arc<dyn KeyService>,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
    epoch_i64: i64,
) -> Result<Option<EpochAllocOutcome>, StoreError> {
    let Some(existing) = tx
        .query_opt(
            "SELECT e.period_id, e.wrapped_key, p.key_handle, p.state \
             FROM umbel_keyring.epoch_keys e \
             JOIN umbel_keyring.period_keys p \
               ON p.backend_id OPERATOR(pg_catalog.=) e.backend_id \
              AND p.period_id OPERATOR(pg_catalog.=) e.period_id \
             WHERE e.backend_id OPERATOR(pg_catalog.=) $1 \
               AND e.schema_name OPERATOR(pg_catalog.=) $2 \
               AND e.epoch OPERATOR(pg_catalog.=) $3",
            &[&backend_id, &schema_name, &epoch_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    else {
        return Ok(None);
    };
    let row_period_i64: i64 = existing.get(0);
    let row_period = u64::try_from(row_period_i64)
        .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
    let wrapped: Vec<u8> = existing.get(1);
    let handle_raw: String = existing.get(2);
    let pstate: String = existing.get(3);
    if pstate != "active" {
        return Err(StoreError::EpochMissing { epoch });
    }
    let handle = KeyHandle::parse(handle_raw).map_err(|e| e.to_store_error())?;
    let aad = epoch_key_aad(backend_id, schema_name, epoch, row_period);
    let plain = ks.unwrap(&handle, &wrapped, &aad).map_err(|e| match e {
        KeyServiceError::KeyDestroyed(_) => StoreError::EpochMissing { epoch },
        other => other.to_store_error(),
    })?;
    Ok(Some(EpochAllocOutcome {
        key: EpochKey::from_zeroizing(plain),
        period_id: row_period,
        created: false,
        published: false,
        metadata_recovered: false,
    }))
}

/// Release a session-level advisory lock on a pooled connection; if unlocking fails or returns
/// `false`, discard the connection from the pool so a locked session is never recycled.
pub(super) async fn unlock_session_or_discard(
    client: crate::connect::PooledPgClient,
    k1: i32,
    k2: i32,
) {
    unlock_session_locks_or_discard(client, Some((k1, k2)), None).await;
}

/// Release optional exclusive and shared session advisory locks on a pooled connection; if any
/// unlock fails or returns `false`, discard the connection so a locked session is never recycled.
pub(super) async fn unlock_session_locks_or_discard(
    client: crate::connect::PooledPgClient,
    exclusive: Option<(i32, i32)>,
    shared: Option<(i32, i32)>,
) {
    let mut ok = true;
    if let Some((k1, k2)) = exclusive {
        ok &= client
            .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
            .await
            .ok()
            .is_some_and(|r| r.get::<_, bool>(0));
    }
    if let Some((sk1, sk2)) = shared {
        ok &= client
            .query_one(
                "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                &[&sk1, &sk2],
            )
            .await
            .ok()
            .is_some_and(|r| r.get::<_, bool>(0));
    }
    if !ok {
        let _ = crate::connect::PooledPgClient::take(client);
    }
}

/// Clean up a `'creating'` period reservation on failure before Phase 2 commits, destroying the
/// unused HSM handle and deleting the never-activated `'creating'` row while the caller still
/// holds the per-period session advisory lock (leaving `'creating'` intact if delayed destruction
/// is pending so recovery deletes it once `KeyState::Destroyed` completes).
async fn cleanup_creating_period(
    client: &mut crate::connect::PooledPgClient,
    ks: &Arc<dyn crate::keyservice::KeyService>,
    backend_id: &str,
    period_i64: i64,
    _now: i64,
    err: StoreError,
    created: Option<KeyHandle>,
) -> EpochAllocError {
    let known = |error| EpochAllocError {
        commit_unknown: false,
        allocated: false,
        intent_recorded: false,
        metadata_recovered: false,
        cleanup_failed: false,
        orphaned_handle: None,
        cleanup_error: None,
        error,
    };
    if let Some(h) = created {
        match ks.destroy(&h) {
            Ok(outcome) => {
                if outcome.state == KeyState::Destroyed
                    && let Ok(tx_d) = begin_write_tx(client, TxMode::Rotation).await
                {
                    let _ = tx_d
                        .execute(
                            "DELETE FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2 \
                               AND state OPERATOR(pg_catalog.=) 'creating'",
                            &[&backend_id, &period_i64],
                        )
                        .await;
                    let _ = tx_d.commit().await;
                }
                known(err)
            }
            Err(cleanup_err) => EpochAllocError {
                commit_unknown: false,
                allocated: false,
                intent_recorded: false,
                metadata_recovered: false,
                cleanup_failed: true,
                orphaned_handle: Some(h.as_str().to_owned()),
                cleanup_error: Some(format!(
                    "failed to destroy rolled-back period key handle `{h}`: {cleanup_err}"
                )),
                error: err,
            },
        }
    } else {
        // Leave the never-activated row in `'creating'` so `resume_pending_destructions` confirms
        // destruction in the HSM and deletes the reservation.
        known(err)
    }
}

async fn assert_authority_if_bound(
    tx: &tokio_postgres::Transaction<'_>,
    authority: Option<&super::StateAuthorityProof>,
) -> Result<(), StoreError> {
    if let Some(proof) = authority {
        let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&rk1, &rk2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        super::pg_state_authority::assert_state_binding_proof_tx(tx, proof).await?;
    }
    Ok(())
}

impl PostgresKeyring {
    pub(super) fn ensure_epoch_key_impl(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
        authority: Option<&super::StateAuthorityProof>,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        let known_err = |error| EpochAllocError {
            commit_unknown: false,
            allocated: false,
            intent_recorded: false,
            metadata_recovered: false,
            cleanup_failed: false,
            orphaned_handle: None,
            cleanup_error: None,
            error,
        };
        if epoch == 0 {
            return Err(known_err(StoreError::invalid("epoch must be >= 1")));
        }
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch)
            .map_err(|_| known_err(StoreError::invalid("epoch exceeds i64")))?;
        let now = self.now_ms();
        let auth_owned = authority.cloned();

        // Record `(xid8, created_period_info, epoch_key, period_id)` immediately before `COMMIT`
        // so a lost `COMMIT` acknowledgement is reconciled via `pg_xact_status(xid8)` and never
        // leaves an orphaned active period key or destroys a committed one.
        type EpochCommitMeta = (String, Option<(String, i64, KeyHandle)>, EpochKey, u64);
        let commit_meta: Arc<std::sync::Mutex<Option<EpochCommitMeta>>> =
            Arc::new(std::sync::Mutex::new(None));
        let commit_meta_tx = Arc::clone(&commit_meta);
        let reservation_xid: Arc<std::sync::Mutex<Option<String>>> =
            Arc::new(std::sync::Mutex::new(None));
        let reservation_xid_tx = Arc::clone(&reservation_xid);
        #[cfg(feature = "testkit")]
        let commit_fault_slot = Arc::clone(self.commit_fault_slot());
        #[cfg(feature = "testkit")]
        let reservation_fault_slot = Arc::clone(self.reservation_commit_fault_slot());

        let tx_res: Result<EpochAllocOutcome, EpochAllocError> = self
            .pool()
            .runtime()
            .block_on(async move {
                let inner: Result<EpochAllocOutcome, EpochAllocError> = async {
                    let mut client = pool
                        .get()
                        .await
                        .map_err(|e| known_err(map_pool_error(&e)))?;

                    enum AllocPlan {
                        Done(EpochAllocOutcome),
                        ReloadConflict,
                        NewPeriod {
                            period_id: u64,
                            period_i64: i64,
                            label: String,
                            lock_keys: (i32, i32),
                        },
                    }

                    let plan: AllocPlan = {
                        let tx = begin_write_tx(&mut client, TxMode::Rotation)
                            .await
                            .map_err(known_err)?;
                        assert_authority_if_bound(&tx, auth_owned.as_ref())
                            .await
                            .map_err(known_err)?;
                        let lock_scope = format!("umbel_keyring:period:{backend_id}");
                        let (k1, k2) =
                            advisory_lock_key(AdvisoryNamespace::RotationLease, &lock_scope);
                        tx.query_one(
                            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                            &[&k1, &k2],
                        )
                        .await
                        .map_err(|e| known_err(map_pg_error(&e)))?;

                        if let Some(outcome) = try_load_existing_epoch_in_tx(
                            &tx,
                            &ks,
                            &backend_id,
                            &schema_name,
                            epoch,
                            epoch_i64,
                        )
                        .await
                        .map_err(known_err)?
                        {
                            tx.commit().await.map_err(|e| known_err(map_pg_error(&e)))?;
                            AllocPlan::Done(outcome)
                        } else {
                            let forced_base_i64 =
                                i64::try_from(FORCED_PERIOD_BASE).map_err(|_| {
                                    known_err(StoreError::Corrupt(
                                        "forced period base exceeds i64".to_owned(),
                                    ))
                                })?;
                            let allocate_forced =
                                async |tx: &tokio_postgres::Transaction<'_>| -> Result<u64, StoreError> {
                                    let max_row: Option<i64> = tx
                                        .query_one(
                                            "SELECT pg_catalog.max(period_id) FROM umbel_keyring.period_keys \
                                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                                               AND period_id OPERATOR(pg_catalog.>=) $2",
                                            &[&backend_id, &forced_base_i64],
                                        )
                                        .await
                                        .map_err(|e| map_pg_error(&e))?
                                        .get(0);
                                    match max_row {
                                        None => Ok(FORCED_PERIOD_BASE),
                                        Some(v) => {
                                            let max_forced = u64::try_from(v).map_err(|_| {
                                                StoreError::Corrupt(
                                                    "negative period_id".to_owned(),
                                                )
                                            })?;
                                            max_forced
                                                .checked_add(1)
                                                .filter(|&next| i64::try_from(next).is_ok())
                                                .ok_or_else(|| {
                                                    StoreError::Corrupt(
                                                        "forced period_id overflow".to_owned(),
                                                    )
                                                })
                                        }
                                    }
                                };
                            let period_id = match allocation {
                                PeriodAllocation::Exact(p) => p,
                                PeriodAllocation::FreshNext => {
                                    allocate_forced(&tx).await.map_err(known_err)?
                                }
                                PeriodAllocation::ActiveOrNext {
                                    scheduled,
                                    window_start_ms,
                                } => {
                                    if scheduled >= FORCED_PERIOD_BASE {
                                        return Err(known_err(StoreError::invalid(
                                            "scheduled period_id exceeds scheduled range",
                                        )));
                                    }
                                    let sched_i64 = i64::try_from(scheduled).map_err(|_| {
                                        known_err(StoreError::invalid(
                                            "scheduled period exceeds i64",
                                        ))
                                    })?;
                                    // Serialize against any in-flight destruction of `scheduled`.
                                    let (sk1, sk2) = period_item_lock_key(&backend_id, sched_i64);
                                    tx.query_one(
                                        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                                        &[&sk1, &sk2],
                                    )
                                    .await
                                    .map_err(|e| known_err(map_pg_error(&e)))?;
                                    let sched_row = tx
                                        .query_opt(
                                            "SELECT state, created_at, key_handle \
                                             FROM umbel_keyring.period_keys \
                                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                                               AND period_id OPERATOR(pg_catalog.=) $2",
                                            &[&backend_id, &sched_i64],
                                        )
                                        .await
                                        .map_err(|e| known_err(map_pg_error(&e)))?;
                                    match sched_row {
                                        None => scheduled,
                                        Some(row) => {
                                            let state: String = row.get(0);
                                            let created_at: i64 = row.get(1);
                                            let h_raw: String = row.get(2);
                                            let h_active = KeyHandle::parse(h_raw)
                                                .ok()
                                                .and_then(|h| ks.state(&h).ok())
                                                == Some(KeyState::Active);
                                            if state == "active"
                                                && created_at >= window_start_ms
                                                && h_active
                                            {
                                                scheduled
                                            } else {
                                                allocate_forced(&tx).await.map_err(known_err)?
                                            }
                                        }
                                    }
                                }
                            };
                            let period_i64 = i64::try_from(period_id).map_err(|_| {
                                known_err(StoreError::invalid("period_id exceeds i64"))
                            })?;
                            let (pk1, pk2) = period_item_lock_key(&backend_id, period_i64);
                            tx.query_one(
                                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                                &[&pk1, &pk2],
                            )
                            .await
                            .map_err(|e| known_err(map_pg_error(&e)))?;

                            // Re-check `epoch_keys` after acquiring `period_item`: another caller
                            // may have been in Phase 2 creating this exact period + epoch while we
                            // waited for the per-period lock.
                            if let Some(outcome) = try_load_existing_epoch_in_tx(
                                &tx,
                                &ks,
                                &backend_id,
                                &schema_name,
                                epoch,
                                epoch_i64,
                            )
                            .await
                            .map_err(known_err)?
                            {
                                tx.commit().await.map_err(|e| known_err(map_pg_error(&e)))?;
                                AllocPlan::Done(outcome)
                            } else {
                            match tx
                                .query_opt(
                                    "SELECT key_handle, state FROM umbel_keyring.period_keys \
                                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                                       AND period_id OPERATOR(pg_catalog.=) $2 FOR UPDATE",
                                    &[&backend_id, &period_i64],
                                )
                                .await
                                .map_err(|e| known_err(map_pg_error(&e)))?
                            {
                                Some(row) => {
                                    let h: String = row.get(0);
                                    let st: String = row.get(1);
                                    if st != "active" {
                                        return Err(known_err(StoreError::invalid(format!(
                                            "period {period_id} for backend `{backend_id}` is `{st}`, not active"
                                        ))));
                                    }
                                    let handle = KeyHandle::parse(h)
                                        .map_err(|e| known_err(e.to_store_error()))?;
                                    // One-way destruction enforcement: refuse to bind an epoch to a
                                    // period whose HSM handle is no longer `Active`.
                                    let hsm_state = ks
                                        .state(&handle)
                                        .map_err(|e| known_err(e.to_store_error()))?;
                                    if hsm_state != KeyState::Active {
                                        return Err(known_err(StoreError::Corrupt(format!(
                                            "period {period_id} handle `{handle}` is `{hsm_state:?}` in key service, not active"
                                        ))));
                                    }
                                    let epoch_key = EpochKey::generate().map_err(known_err)?;
                                    let aad =
                                        epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
                                    let wrapped = ks
                                        .wrap(&handle, epoch_key.as_bytes(), &aad)
                                        .map_err(|e| known_err(e.to_store_error()))?;
                                    match crate::keyring::postgres_admin::insert_epoch_alloc_in_tx(
                                        &tx,
                                        &backend_id,
                                        &schema_name,
                                        epoch_i64,
                                        period_i64,
                                        &wrapped,
                                        now,
                                    )
                                    .await
                                    {
                                        Ok(()) => {
                                            let xid_text = crate::tx::current_xact_id_text(&tx)
                                                .await
                                                .map_err(known_err)?;
                                            #[cfg(feature = "testkit")]
                                            let fault =
                                                crate::tx::take_commit_fault(&commit_fault_slot);
                                            #[cfg(feature = "testkit")]
                                            let xid_text = if matches!(
                                                fault,
                                                Some(crate::tx::CommitFault::LostAckUnknown)
                                            ) {
                                                "0".to_owned()
                                            } else {
                                                xid_text
                                            };
                                            *commit_meta_tx
                                                .lock()
                                                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                                                Some((
                                                    xid_text,
                                                    None,
                                                    epoch_key.clone(),
                                                    period_id,
                                                ));
                                            #[cfg(feature = "testkit")]
                                            crate::tx::commit_maybe_fault(tx, fault)
                                                .await
                                                .map_err(known_err)?;
                                            #[cfg(not(feature = "testkit"))]
                                            tx.commit()
                                                .await
                                                .map_err(|e| known_err(map_pg_error(&e)))?;
                                            AllocPlan::Done(EpochAllocOutcome {
                                                key: epoch_key,
                                                period_id,
                                                created: true,
                                                published: true,
                                                metadata_recovered: false,
                                            })
                                        }
                                        Err(StoreError::Conflict { .. }) => {
                                            let _ = tx.rollback().await;
                                            AllocPlan::ReloadConflict
                                        }
                                        Err(err) => return Err(known_err(err)),
                                    }
                                }
                                None => {
                                    // Persist the `'creating'` period intent BEFORE calling
                                    // `ks.create`, while acquiring the per-period session lock
                                    // (ordered `period` -> `period_item`, strictly acyclic) so
                                    // crash recovery destroys any handle left behind if this
                                    // process exits before Phase 2 commits.
                                    let label =
                                        random_label(&format!("umbel-p-{backend_id}-{period_id}"))
                                            .map_err(known_err)?;
                                    // Validate the derived handle BEFORE inserting the `'creating'`
                                    // intent so an overlong or malformed `backend_id` can never
                                    // write an unparseable row that blocks subsequent recovery.
                                    let _ = KeyHandle::parse(&label)
                                        .map_err(|e| known_err(e.to_store_error()))?;
                                    tx.query_one(
                                        "SELECT pg_catalog.pg_advisory_lock($1, $2)",
                                        &[&pk1, &pk2],
                                    )
                                    .await
                                    .map_err(|e| known_err(map_pg_error(&e)))?;
                                    let pk_ins = tx
                                        .execute(
                                            "INSERT INTO umbel_keyring.period_keys \
                                             (backend_id, period_id, key_handle, state, created_at) \
                                             VALUES ($1, $2, $3, 'creating', $4)",
                                            &[&backend_id, &period_i64, &label, &now],
                                        )
                                        .await
                                        .map_err(|e| known_err(map_pg_error(&e)));
                                    match pk_ins {
                                        Ok(1) => {}
                                        Ok(n) => {
                                            drop(tx);
                                            unlock_session_or_discard(client, pk1, pk2).await;
                                            return Err(known_err(StoreError::Corrupt(format!(
                                                "period key intent expected to insert 1 row, inserted {n}"
                                            ))));
                                        }
                                        Err(err) => {
                                            drop(tx);
                                            unlock_session_or_discard(client, pk1, pk2).await;
                                            return Err(err);
                                        }
                                    }
                                    let res_xid_text = match crate::tx::current_xact_id_text(&tx).await {
                                        Ok(x) => x,
                                        Err(err) => {
                                            drop(tx);
                                            unlock_session_or_discard(client, pk1, pk2).await;
                                            return Err(known_err(err));
                                        }
                                    };
                                    #[cfg(feature = "testkit")]
                                    let fault =
                                        crate::tx::take_commit_fault(&reservation_fault_slot);
                                    #[cfg(feature = "testkit")]
                                    let res_xid_text = if matches!(
                                        fault,
                                        Some(crate::tx::CommitFault::LostAckUnknown)
                                    ) {
                                        "0".to_owned()
                                    } else {
                                        res_xid_text
                                    };
                                    *reservation_xid_tx
                                        .lock()
                                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                                        Some(res_xid_text);
                                    #[cfg(feature = "testkit")]
                                    let res_commit = crate::tx::commit_maybe_fault(tx, fault).await;
                                    #[cfg(not(feature = "testkit"))]
                                    let res_commit =
                                        tx.commit().await.map_err(|e| map_pg_error(&e));
                                    if let Err(e) = res_commit {
                                        unlock_session_or_discard(client, pk1, pk2).await;
                                        return Err(known_err(e));
                                    }
                                    *reservation_xid_tx
                                        .lock()
                                        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                                    AllocPlan::NewPeriod {
                                        period_id,
                                        period_i64,
                                        label,
                                        lock_keys: (pk1, pk2),
                                    }
                                }
                            }
                            }
                        }
                    };

                    let (period_id, period_i64, label, (pk1, pk2)) = match plan {
                        AllocPlan::Done(out) => return Ok(out),
                        AllocPlan::ReloadConflict => {
                            let read_tx = begin_read_tx(&mut client, &TxAccess::Rotation, false)
                                .await
                                .map_err(known_err)?;
                            if let Some(existing) = try_load_existing_epoch_in_tx(
                                &read_tx,
                                &ks,
                                &backend_id,
                                &schema_name,
                                epoch,
                                epoch_i64,
                            )
                            .await
                            .map_err(known_err)?
                            {
                                read_tx
                                    .commit()
                                    .await
                                    .map_err(|e| known_err(map_pg_error(&e)))?;
                                return Ok(existing);
                            }
                            let _ = read_tx.commit().await;
                            return Err(known_err(StoreError::Conflict { current: None }));
                        }
                        AllocPlan::NewPeriod {
                            period_id,
                            period_i64,
                            label,
                            lock_keys,
                        } => (period_id, period_i64, label, lock_keys),
                    };

                    // Phase 2 (holding session lock `period_item`): create HSM key, wrap epoch
                    // key, activate the `'creating'` row and insert `epoch_keys` atomically.
                    let phase2_res: Result<EpochAllocOutcome, EpochAllocError> = async {
                        let label_handle = KeyHandle::parse(&label).ok();
                        let handle = match ks.create(&label) {
                            Ok(h) => h,
                            Err(e) => {
                                // `ks.create` can fail after the HSM created the token object
                                // (e.g. PKCS#11 session loss during attribute verification):
                                // attempt immediate destruction and keep `'destroying'` until
                                // recovery confirms destruction in the HSM.
                                return Err(cleanup_creating_period(
                                    &mut client,
                                    &ks,
                                    &backend_id,
                                    period_i64,
                                    now,
                                    e.to_store_error(),
                                    label_handle,
                                )
                                .await);
                            }
                        };
                        if handle.as_str() != label {
                            // Never destroy an unexpected handle without ownership checks — it
                            // could identify an existing live key. Clean up only the recorded
                            // allocation intent (`label`) and report the unexpected handle.
                            return Err(cleanup_creating_period(
                                &mut client,
                                &ks,
                                &backend_id,
                                period_i64,
                                now,
                                StoreError::Corrupt(format!(
                                    "key service returned unexpected period handle `{handle}` for \
                                     label `{label}`; unexpected handle preserved for reconciliation"
                                )),
                                label_handle,
                            )
                            .await);
                        }
                        let epoch_key = match EpochKey::generate() {
                            Ok(k) => k,
                            Err(err) => {
                                return Err(cleanup_creating_period(
                                    &mut client,
                                    &ks,
                                    &backend_id,
                                    period_i64,
                                    now,
                                    err,
                                    Some(handle),
                                )
                                .await);
                            }
                        };
                        let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
                        let wrapped = match ks.wrap(&handle, epoch_key.as_bytes(), &aad) {
                            Ok(w) => w,
                            Err(err) => {
                                return Err(cleanup_creating_period(
                                    &mut client,
                                    &ks,
                                    &backend_id,
                                    period_i64,
                                    now,
                                    err.to_store_error(),
                                    Some(handle),
                                )
                                .await);
                            }
                        };

                        let tx2_err: Result<EpochAllocOutcome, (StoreError, bool)> = async {
                            let tx2 = begin_write_tx(&mut client, TxMode::Rotation)
                                .await
                                .map_err(|e| (e, false))?;
                            assert_authority_if_bound(&tx2, auth_owned.as_ref())
                                .await
                                .map_err(|e| (e, false))?;
                            let n = tx2
                                .execute(
                                    "UPDATE umbel_keyring.period_keys \
                                     SET key_handle = $1, state = 'active' \
                                     WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                                       AND period_id OPERATOR(pg_catalog.=) $3 \
                                       AND state OPERATOR(pg_catalog.=) 'creating'",
                                    &[&handle.as_str(), &backend_id, &period_i64],
                                )
                                .await
                                .map_err(|e| (map_pg_error(&e), false))?;
                            if n != 1 {
                                return Err((
                                    StoreError::Corrupt(format!(
                                        "period key activation expected 1 row, updated {n}"
                                    )),
                                    false,
                                ));
                            }
                            if let Err(err) =
                                crate::keyring::postgres_admin::insert_epoch_alloc_in_tx(
                                    &tx2,
                                    &backend_id,
                                    &schema_name,
                                    epoch_i64,
                                    period_i64,
                                    &wrapped,
                                    now,
                                )
                                .await
                            {
                                let _ = tx2.rollback().await;
                                return Err((err, false));
                            }

                            let xid_text = crate::tx::current_xact_id_text(&tx2)
                                .await
                                .map_err(|e| (e, false))?;
                            #[cfg(feature = "testkit")]
                            let fault = crate::tx::take_commit_fault(&commit_fault_slot);
                            #[cfg(feature = "testkit")]
                            let xid_text = if matches!(
                                fault,
                                Some(crate::tx::CommitFault::LostAckUnknown)
                            ) {
                                "0".to_owned()
                            } else {
                                xid_text
                            };
                            *commit_meta_tx
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((
                                xid_text,
                                Some((backend_id.clone(), period_i64, handle.clone())),
                                epoch_key.clone(),
                                period_id,
                            ));
                            #[cfg(feature = "testkit")]
                            crate::tx::commit_maybe_fault(tx2, fault)
                                .await
                                .map_err(|e| (e, true))?;
                            #[cfg(not(feature = "testkit"))]
                            tx2.commit()
                                .await
                                .map_err(|e| (map_pg_error(&e), true))?;
                            Ok(EpochAllocOutcome {
                                key: epoch_key,
                                period_id,
                                created: true,
                                published: true,
                                metadata_recovered: false,
                            })
                        }
                        .await;

                        match tx2_err {
                            Ok(outcome) => Ok(outcome),
                            Err((err, commit_attempted)) => {
                                if commit_attempted {
                                    Err(known_err(err))
                                } else {
                                    let is_conflict = matches!(err, StoreError::Conflict { .. });
                                    let cleaned = cleanup_creating_period(
                                        &mut client,
                                        &ks,
                                        &backend_id,
                                        period_i64,
                                        now,
                                        err,
                                        Some(handle),
                                    )
                                    .await;
                                    // Two concurrent `FreshNext` callers for the same new epoch can
                                    // allocate distinct forced periods; if the loser hit PK conflict
                                    // on `epoch_keys` and cleanly destroyed its unused period,
                                    // return the winner's published epoch key.
                                    if is_conflict && !cleaned.cleanup_failed {
                                        let read_tx = begin_read_tx(
                                            &mut client,
                                            &TxAccess::Rotation,
                                            false,
                                        )
                                        .await
                                        .map_err(known_err)?;
                                        if let Some(existing) = try_load_existing_epoch_in_tx(
                                            &read_tx,
                                            &ks,
                                            &backend_id,
                                            &schema_name,
                                            epoch,
                                            epoch_i64,
                                        )
                                        .await
                                        .map_err(known_err)?
                                        {
                                            read_tx
                                                .commit()
                                                .await
                                                .map_err(|e| known_err(map_pg_error(&e)))?;
                                            return Ok(existing);
                                        }
                                        let _ = read_tx.commit().await;
                                    }
                                    Err(cleaned)
                                }
                            }
                        }
                    }
                    .await;

                    unlock_session_or_discard(client, pk1, pk2).await;
                    phase2_res
                }
                .await;
                Ok(inner)
            })
            .unwrap_or_else(|e| Err(known_err(e)));

        match tx_res {
            Ok(res) => Ok(res),
            Err(pre_or_commit_err) => {
                if let Some(res_xid) = reservation_xid
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                {
                    let commit_err = pre_or_commit_err.error;
                    return match crate::tx::query_xact_outcome(
                        self.pool(),
                        &TxAccess::Admin,
                        &res_xid,
                    ) {
                        crate::tx::PgXactOutcome::Committed => Err(EpochAllocError {
                            commit_unknown: false,
                            allocated: false,
                            intent_recorded: true,
                            metadata_recovered: false,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error: commit_err,
                        }),
                        crate::tx::PgXactOutcome::Aborted => Err(known_err(commit_err)),
                        crate::tx::PgXactOutcome::Unknown => Err(EpochAllocError {
                            commit_unknown: true,
                            allocated: false,
                            intent_recorded: false,
                            metadata_recovered: false,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error: StoreError::Invalid(format!(
                                "period reservation COMMIT outcome unknown: {commit_err}"
                            )),
                        }),
                    };
                }
                let Some((xid_text, created_info, epoch_key, period_id)) = commit_meta
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                else {
                    return Err(pre_or_commit_err);
                };
                let commit_err = pre_or_commit_err.error;
                match crate::tx::query_xact_outcome(self.pool(), &TxAccess::Admin, &xid_text) {
                    crate::tx::PgXactOutcome::Committed => Ok(EpochAllocOutcome {
                        key: epoch_key,
                        period_id,
                        created: true,
                        published: true,
                        metadata_recovered: false,
                    }),
                    crate::tx::PgXactOutcome::Aborted => {
                        if let Some((b_id, p_i64, h)) = created_info {
                            #[cfg(feature = "testkit")]
                            self.run_before_abort_cleanup_hook();
                            match self.destroy_period_under_item_lock(&b_id, p_i64, &h, true, None)
                            {
                                Ok(
                                    PeriodDestroyOutcome::Destroyed
                                    | PeriodDestroyOutcome::AlreadyDestroyed
                                    | PeriodDestroyOutcome::DelayedDestroying,
                                ) => {}
                                Ok(outcome) => {
                                    return Err(EpochAllocError {
                                        commit_unknown: false,
                                        allocated: false,
                                        intent_recorded: false,
                                        metadata_recovered: false,
                                        cleanup_failed: true,
                                        orphaned_handle: Some(h.as_str().to_owned()),
                                        cleanup_error: Some(format!(
                                            "aborted period key handle `{h}` could not be destroyed immediately ({outcome:?}); pending recovery"
                                        )),
                                        error: commit_err,
                                    });
                                }
                                Err(cleanup_err) => {
                                    return Err(EpochAllocError {
                                        commit_unknown: cleanup_err.commit_unknown,
                                        allocated: false,
                                        intent_recorded: false,
                                        metadata_recovered: false,
                                        cleanup_failed: true,
                                        orphaned_handle: Some(h.as_str().to_owned()),
                                        cleanup_error: Some(format!(
                                            "failed to destroy aborted period key handle `{h}`: {}",
                                            cleanup_err.error
                                        )),
                                        error: commit_err,
                                    });
                                }
                            }
                        }
                        Err(known_err(commit_err))
                    }
                    crate::tx::PgXactOutcome::Unknown => {
                        let error = if let Some((_b, _p, h)) = created_info {
                            StoreError::Invalid(format!(
                                "epoch key COMMIT outcome unknown (newly allocated period handle `{h}` preserved): {commit_err}"
                            ))
                        } else {
                            StoreError::Invalid(format!(
                                "epoch key COMMIT outcome unknown: {commit_err}"
                            ))
                        };
                        Err(EpochAllocError {
                            commit_unknown: true,
                            allocated: false,
                            intent_recorded: false,
                            metadata_recovered: false,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error,
                        })
                    }
                }
            }
        }
    }

    /// Reconcile a crashed `'root_alloc'` intent in `umbel_keyring.pending_key_destructions`.
    pub(super) fn destroy_root_alloc_if_unheld(
        &self,
        handle: &KeyHandle,
    ) -> Result<bool, StoreError> {
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let handle = handle.clone();
        let h_str = handle.as_str().to_owned();
        let now_fn_ms = self.now_ms();
        let (ak1, ak2) = alloc_intent_lock_key(&h_str);

        self.pool().runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let got: bool = client
                .query_one(
                    "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                    &[&ak1, &ak2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if !got {
                return Ok(false);
            }

            let res: Result<bool, StoreError> = async {
                if !h_str.starts_with(ROOT_KEY_PREFIX) {
                    return Err(StoreError::Corrupt(format!(
                        "refusing to destroy non-root handle `{h_str}` from pending_key_destructions"
                    )));
                }
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                let (rk1, rk2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&rk1, &rk2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let still_pending: bool = tx
                    .query_one(
                        "SELECT EXISTS ( \
                             SELECT 1 FROM umbel_keyring.pending_key_destructions \
                             WHERE key_handle OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) 'root_alloc' \
                         )",
                        &[&h_str],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                if !still_pending {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
                let is_active: bool = tx
                    .query_one(
                        "SELECT EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle OPERATOR(pg_catalog.=) $1) \
                             OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle OPERATOR(pg_catalog.=) $1)",
                        &[&h_str],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                if is_active {
                    return Err(StoreError::Corrupt(format!(
                        "refusing to destroy active or referenced root key handle `{h_str}`"
                    )));
                }

                let outcome = ks.destroy(&handle).map_err(|e| e.to_store_error())?;
                if outcome.state == KeyState::Destroyed {
                    let effective_ms = outcome.destroyed_at_ms.max(now_fn_ms);
                    let tx2 = begin_write_tx(&mut client, TxMode::Rotation).await?;
                    tx2.execute(
                        "UPDATE umbel_keyring.pending_key_destructions \
                         SET destroyed_at = GREATEST(created_at, $1, 0) \
                         WHERE key_handle OPERATOR(pg_catalog.=) $2",
                        &[&effective_ms, &h_str],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx2.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(true)
                } else {
                    Ok(false)
                }
            }
            .await;

            unlock_session_or_discard(client, ak1, ak2).await;
            res
        })
    }

    /// Authenticate and delete an epoch key under the per-period session advisory lock, bump
    /// `generation`, and transition + destroy its period key under that exact same session lock
    /// once no remaining epoch key references it. Reconciles lost `COMMIT` acknowledgements via
    /// `pg_xact_status(xid8)` so committed deletions are never reported as definitively aborted.
    pub(super) fn destroy_epoch_key_impl_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: Option<&super::StateAuthorityProof>,
    ) -> Result<u64, DestroyEpochError> {
        let known_err = |error| DestroyEpochError {
            epoch_deleted: false,
            commit_unknown: false,
            error,
        };
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let backend_id_owned = backend_id.to_owned();
        let schema_name_owned = schema_name.to_owned();
        let epoch_i64 =
            i64::try_from(epoch).map_err(|_| known_err(StoreError::EpochMissing { epoch }))?;
        let now = self.now_ms();
        let auth_owned = authority.cloned();
        #[cfg(feature = "testkit")]
        let commit_fault_slot = Arc::clone(self.commit_fault_slot());

        enum DestroyAttempt {
            Retry,
            Done(u64),
            Tx1CommitFailed {
                xid_text: String,
                new_gen: u64,
                should_destroy_hsm: bool,
                period_i64: i64,
                pk_handle: KeyHandle,
                error: StoreError,
            },
            Tx2CommitFailed {
                xid_text: String,
                new_gen: u64,
                error: StoreError,
            },
            PostDeleteFailed(StoreError),
        }

        let attempt = self.pool().runtime().block_on(async move {
            let backend_id = backend_id_owned;
            let schema_name = schema_name_owned;
            for _attempt in 0..4 {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let probe_tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                assert_authority_if_bound(&probe_tx, auth_owned.as_ref()).await?;
                let probe_row = probe_tx
                    .query_opt(
                        "SELECT period_id FROM umbel_keyring.epoch_keys \
                         WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                           AND schema_name OPERATOR(pg_catalog.=) $2 \
                           AND epoch OPERATOR(pg_catalog.=) $3",
                        &[&backend_id, &schema_name, &epoch_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                probe_tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let Some(probe_row) = probe_row else {
                    return Err(StoreError::EpochMissing { epoch });
                };
                let target_period_i64: i64 = probe_row.get(0);
                let (pk1, pk2) = period_item_lock_key(&backend_id, target_period_i64);
                client
                    .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let locked_res: Result<DestroyAttempt, StoreError> = async {
                    let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                    assert_authority_if_bound(&tx, auth_owned.as_ref()).await?;
                    let ep_row = tx
                        .query_opt(
                            "SELECT period_id, wrapped_key FROM umbel_keyring.epoch_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND schema_name OPERATOR(pg_catalog.=) $2 \
                               AND epoch OPERATOR(pg_catalog.=) $3 FOR UPDATE",
                            &[&backend_id, &schema_name, &epoch_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .ok_or(StoreError::EpochMissing { epoch })?;
                    let actual_period_i64: i64 = ep_row.get(0);
                    if actual_period_i64 != target_period_i64 {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(DestroyAttempt::Retry);
                    }
                    let period_u64 = u64::try_from(actual_period_i64)
                        .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                    let wrapped_key: Vec<u8> = ep_row.get(1);

                    let pk_row = tx
                        .query_opt(
                            "SELECT key_handle, state FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2 FOR UPDATE",
                            &[&backend_id, &actual_period_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .ok_or_else(|| {
                            StoreError::Corrupt(format!(
                                "missing period_keys row ({backend_id}, {actual_period_i64}) for epoch {epoch}"
                            ))
                        })?;
                    let pk_handle_raw: String = pk_row.get(0);
                    let pk_state: String = pk_row.get(1);
                    let pk_handle =
                        KeyHandle::parse(pk_handle_raw).map_err(|e| e.to_store_error())?;

                    // Authenticate the locked `epoch_keys` row against its period handle and
                    // `period_id`-bound AAD BEFORE deleting, so a runtime-role rewrite of
                    // `period_id` (including to an already-destroyed period) cannot bypass AEAD
                    // authentication or leave the original period key alive.
                    let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_u64);
                    match ks.unwrap(&pk_handle, &wrapped_key, &aad) {
                        Ok(_) => {}
                        Err(KeyServiceError::CryptoFailed(_) | KeyServiceError::KeyDestroyed(_)) => {
                            return Err(StoreError::Corrupt(format!(
                                "epoch ({backend_id}, {schema_name}, {epoch}) failed AEAD authentication \
                                 against period {period_u64} before destruction"
                            )));
                        }
                        Err(other) => return Err(other.to_store_error()),
                    }
                    // `ks.unwrap` just proved the HSM period handle is still `Active`. Refuse to
                    // delete the epoch row if `period_keys.state` disagrees (e.g. runtime role
                    // prematurely marked it `'destroyed'`), which would otherwise skip HSM
                    // destruction when `remaining == 0`.
                    if pk_state != "active" {
                        return Err(StoreError::Corrupt(format!(
                            "period ({backend_id}, {period_u64}) has state `{pk_state}` while HSM \
                             handle `{pk_handle}` is still active for epoch {epoch}"
                        )));
                    }

                    let deleted = tx
                        .execute(
                            "DELETE FROM umbel_keyring.epoch_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND schema_name OPERATOR(pg_catalog.=) $2 \
                               AND epoch OPERATOR(pg_catalog.=) $3",
                            &[&backend_id, &schema_name, &epoch_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if deleted != 1 {
                        return Err(StoreError::EpochMissing { epoch });
                    }

                    let gen_row = tx
                        .query_one(
                            "UPDATE umbel_keyring.state \
                             SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
                             WHERE id OPERATOR(pg_catalog.=) 1 \
                             RETURNING generation",
                            &[&now],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let gen_i64: i64 = gen_row.get(0);
                    let new_gen = u64::try_from(gen_i64).map_err(|_| {
                        StoreError::Corrupt("negative keyring generation".to_owned())
                    })?;

                    let remaining: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.count(*) FROM umbel_keyring.epoch_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2",
                            &[&backend_id, &actual_period_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);

                    let should_destroy_hsm = if remaining == 0 {
                        tx.execute(
                            "UPDATE umbel_keyring.period_keys \
                             SET state = 'destroying' \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2 \
                               AND state OPERATOR(pg_catalog.=) 'active'",
                            &[&backend_id, &actual_period_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                        if !pk_handle.as_str().starts_with(PERIOD_KEY_PREFIX) {
                            return Err(StoreError::Corrupt(format!(
                                "refusing to destroy non-period handle `{pk_handle}`"
                            )));
                        }
                        let is_root: bool = tx
                            .query_one(
                                "SELECT EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle OPERATOR(pg_catalog.=) $1) \
                                     OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle OPERATOR(pg_catalog.=) $1)",
                                &[&pk_handle.as_str()],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        if is_root {
                            return Err(StoreError::Corrupt(format!(
                                "refusing to destroy active or referenced root key handle `{pk_handle}`"
                            )));
                        }
                        true
                    } else {
                        false
                    };

                    let xid_text = crate::tx::current_xact_id_text(&tx).await?;
                    #[cfg(feature = "testkit")]
                    let fault = crate::tx::take_commit_fault(&commit_fault_slot);
                    #[cfg(feature = "testkit")]
                    let xid_text = if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown))
                    {
                        "0".to_owned()
                    } else {
                        xid_text
                    };
                    #[cfg(feature = "testkit")]
                    let commit_res = crate::tx::commit_maybe_fault(tx, fault).await;
                    #[cfg(not(feature = "testkit"))]
                    let commit_res = tx.commit().await.map_err(|e| map_pg_error(&e));
                    if let Err(error) = commit_res {
                        return Ok(DestroyAttempt::Tx1CommitFailed {
                            xid_text,
                            new_gen,
                            should_destroy_hsm,
                            period_i64: actual_period_i64,
                            pk_handle,
                            error,
                        });
                    }

                    if should_destroy_hsm {
                        let outcome = match ks.destroy(&pk_handle) {
                            Ok(o) => o,
                            Err(e) => {
                                return Ok(DestroyAttempt::PostDeleteFailed(e.to_store_error()));
                            }
                        };
                        if outcome.state == KeyState::Destroyed {
                            let effective_ms = outcome.destroyed_at_ms.max(now);
                            let tx2 = match begin_write_tx(&mut client, TxMode::Rotation).await {
                                Ok(t) => t,
                                Err(e) => return Ok(DestroyAttempt::PostDeleteFailed(e)),
                            };
                            if let Err(e) = tx2
                                .execute(
                                    "UPDATE umbel_keyring.period_keys \
                                     SET state = 'destroyed', destroyed_at = GREATEST(created_at, $1) \
                                     WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                                       AND period_id OPERATOR(pg_catalog.=) $3 \
                                       AND state OPERATOR(pg_catalog.=) 'destroying'",
                                    &[&effective_ms, &backend_id, &actual_period_i64],
                                )
                                .await
                            {
                                return Ok(DestroyAttempt::PostDeleteFailed(map_pg_error(&e)));
                            }
                            let xid2_text = match crate::tx::current_xact_id_text(&tx2).await {
                                Ok(x) => x,
                                Err(e) => return Ok(DestroyAttempt::PostDeleteFailed(e)),
                            };
                            if let Err(e) = tx2.commit().await {
                                return Ok(DestroyAttempt::Tx2CommitFailed {
                                    xid_text: xid2_text,
                                    new_gen,
                                    error: map_pg_error(&e),
                                });
                            }
                        }
                    }

                    Ok(DestroyAttempt::Done(new_gen))
                }
                .await;

                unlock_session_or_discard(client, pk1, pk2).await;
                match locked_res? {
                    DestroyAttempt::Retry => {}
                    outcome => return Ok(outcome),
                }
            }
            Err(StoreError::Corrupt(format!(
                "epoch ({backend_id}, {schema_name}, {epoch}) period_id changed repeatedly during destruction"
            )))
        })
        .map_err(known_err)?;

        match attempt {
            DestroyAttempt::Done(new_gen) => Ok(new_gen),
            DestroyAttempt::PostDeleteFailed(error) => Err(DestroyEpochError {
                epoch_deleted: true,
                commit_unknown: false,
                error,
            }),
            DestroyAttempt::Tx2CommitFailed {
                xid_text,
                new_gen,
                error,
            } => match crate::tx::query_xact_outcome(self.pool(), &TxAccess::Rotation, &xid_text) {
                crate::tx::PgXactOutcome::Committed => Ok(new_gen),
                crate::tx::PgXactOutcome::Aborted => Err(DestroyEpochError {
                    epoch_deleted: true,
                    commit_unknown: false,
                    error,
                }),
                crate::tx::PgXactOutcome::Unknown => Err(DestroyEpochError {
                    epoch_deleted: true,
                    commit_unknown: true,
                    error,
                }),
            },
            DestroyAttempt::Tx1CommitFailed {
                xid_text,
                new_gen,
                should_destroy_hsm,
                period_i64,
                pk_handle,
                error,
            } => match crate::tx::query_xact_outcome(self.pool(), &TxAccess::Rotation, &xid_text) {
                crate::tx::PgXactOutcome::Committed => {
                    if !should_destroy_hsm {
                        return Ok(new_gen);
                    }
                    match self.destroy_period_under_item_lock(
                        backend_id, period_i64, &pk_handle, false, authority,
                    ) {
                        Ok(
                            PeriodDestroyOutcome::Destroyed
                            | PeriodDestroyOutcome::AlreadyDestroyed
                            | PeriodDestroyOutcome::DelayedDestroying,
                        ) => Ok(new_gen),
                        Ok(other) => Err(DestroyEpochError {
                            epoch_deleted: true,
                            commit_unknown: false,
                            error: StoreError::Corrupt(format!(
                                "period ({backend_id}, {period_i64}) could not be finalized after \
                                 committed epoch {epoch} delete ({other:?})"
                            )),
                        }),
                        Err(err) => Err(DestroyEpochError {
                            epoch_deleted: true,
                            commit_unknown: err.commit_unknown,
                            error: err.error,
                        }),
                    }
                }
                crate::tx::PgXactOutcome::Aborted => Err(DestroyEpochError {
                    epoch_deleted: false,
                    commit_unknown: false,
                    error,
                }),
                crate::tx::PgXactOutcome::Unknown => Err(DestroyEpochError {
                    epoch_deleted: false,
                    commit_unknown: true,
                    error,
                }),
            },
            DestroyAttempt::Retry => Err(known_err(StoreError::Corrupt(format!(
                "epoch ({backend_id}, {schema_name}, {epoch}) retry exited unexpectedly"
            )))),
        }
    }
}
