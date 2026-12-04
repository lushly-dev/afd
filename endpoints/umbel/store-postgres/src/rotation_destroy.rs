//! Epoch destruction and remaining-row counting helpers for [`PgKeyAdmin`].

use std::sync::Arc;

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::map_pg_error;
use crate::migrate::verify_space_rotation_rls;
use crate::rotation::PgKeyAdmin;
use crate::rotation_ops::{DestroyEpochPartialError, RotationLease, ensure_space_rotatable};
use crate::rotation_rows::{count_rows_below_epoch, count_rows_on_epoch};
use crate::tx::{
    TxAccess, TxMode, begin_read_tx, begin_write_tx, ensure_not_unswitched_move_target, lock_head,
};

impl PgKeyAdmin {
    pub(crate) fn destroy_epoch_locked(
        &self,
        lease: &RotationLease,
        epoch: u64,
    ) -> Result<(), StoreError> {
        self.destroy_epoch_locked_detailed(lease, epoch)
            .map_err(|e| e.error)
    }

    pub(crate) fn destroy_epoch_locked_detailed(
        &self,
        lease: &RotationLease,
        epoch: u64,
    ) -> Result<(), DestroyEpochPartialError> {
        let known_err = |error| DestroyEpochPartialError {
            destroy_attempted: false,
            commit_unknown: false,
            error,
        };
        // Verify retired/bound/move state BEFORE touching the keyring or replaying destructions.
        let head = self
            .read_head_checked_move_on(lease.conn())
            .map_err(known_err)?;
        if head.retired_move_id.is_some() {
            return Err(known_err(StoreError::Retired {
                to: head.retired_target,
            }));
        }
        self.verify_bound_store_id(&head).map_err(known_err)?;
        let _ = self.keyring.force_refresh().map_err(known_err)?;
        let finished_target_marker = self
            .keyring
            .backend()
            .finish_pending_epoch_destruction(&self.backend_id, self.schema.as_str(), epoch)
            .map_err(|error| DestroyEpochPartialError {
                destroy_attempted: true,
                commit_unknown: false,
                error,
            })?;
        let _ = self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
            .map_err(|e| DestroyEpochPartialError {
                destroy_attempted: e.failed_epoch.as_ref().is_some_and(|(b, s, ep)| {
                    b == &self.backend_id && s == self.schema.as_str() && *ep == epoch
                }),
                commit_unknown: e.commit_unknown,
                error: e.error,
            })?;
        let replayed = self
            .reconcile_keyring_epochs_from_meta_detailed(lease.conn(), head.current_epoch, None)
            .map_err(|err| DestroyEpochPartialError {
                destroy_attempted: err.uncertain_epoch == Some(epoch),
                commit_unknown: err.commit_unknown,
                error: err.error,
            })?;
        if finished_target_marker || replayed.contains(&epoch) {
            let _ = self.keyring.force_refresh().map_err(known_err)?;
            return Ok(());
        }

        // Check whether the keyring still holds this epoch; if absent, EpochMissing.
        let entries = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())
            .map_err(known_err)?;
        if !entries.iter().any(|e| e.epoch == epoch) {
            return Err(known_err(StoreError::EpochMissing { epoch }));
        }

        // Section 4.7: in one locked transaction, verify rotation RLS visibility and count every
        // row on `epoch` across all 17 tables; any count > 0 refuses with `EpochInUse`.
        let schema = self.schema.clone();
        let now = self.now_ms();
        let bound_sid = self.bound_store_id_owned();
        let destroy_xid: Arc<std::sync::Mutex<Option<String>>> =
            Arc::new(std::sync::Mutex::new(None));
        let destroy_xid_tx = Arc::clone(&destroy_xid);
        let content_res = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let head = lock_head(&tx, &schema).await?;
            ensure_space_rotatable(&head)?;
            if let Some(expected) = bound_sid.as_deref()
                && head.store_id != expected
            {
                return Err(StoreError::Busy);
            }
            ensure_not_unswitched_move_target(&tx, &head).await?;
            let rows = count_rows_on_epoch(&tx, &schema, epoch).await?;
            if rows > 0 {
                return Err(StoreError::EpochInUse { epoch, rows });
            }
            if epoch == head.current_epoch {
                return Err(StoreError::EpochInUse { epoch, rows: 1 });
            }

            let s = schema.as_str();
            let ep_i64 =
                i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
            let kept_live: Vec<i64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|&e| e != epoch)
                .map(|e| i64::try_from(e).unwrap_or(i64::MAX))
                .collect();
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET live_epochs = $1 WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&kept_live],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.execute(
                "INSERT INTO umbel_meta.epochs \
                 (schema_name, epoch, state, created_at, destroyed_at) \
                 VALUES ($1, $2, 'destroyed', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'destroyed', destroyed_at = COALESCE(umbel_meta.epochs.destroyed_at, $3)",
                &[&s, &ep_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let xid_text = crate::tx::current_xact_id_text(&tx).await?;
            *destroy_xid_tx
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(xid_text);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });
        if let Err(error) = content_res {
            let xid = destroy_xid
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            match xid {
                Some(ref x) => {
                    match crate::tx::query_xact_outcome(&self.content_pool, &TxAccess::Rotation, x)
                    {
                        crate::tx::PgXactOutcome::Committed => {}
                        crate::tx::PgXactOutcome::Aborted => return Err(known_err(error)),
                        crate::tx::PgXactOutcome::Unknown => {
                            return Err(DestroyEpochPartialError {
                                destroy_attempted: true,
                                commit_unknown: true,
                                error,
                            });
                        }
                    }
                }
                None => return Err(known_err(error)),
            }
        }

        // Delete the keyring entry, bump generation, destroy the period key if unreferenced,
        // and immediately evict & zeroize from this instance's cache.
        self.keyring
            .destroy_epoch_key_detailed(&self.backend_id, self.schema.as_str(), epoch)
            .map(|_| ())
            .map_err(|e| DestroyEpochPartialError {
                destroy_attempted: true,
                commit_unknown: e.commit_unknown,
                error: e.error,
            })
    }

    /// Count rows across all epoch-bearing tables with `epoch < current_epoch` under RLS check.
    pub(crate) fn count_rows_below_epoch_on(
        &self,
        conn: &PgDedicatedConnection,
        current_epoch: u64,
    ) -> Result<u64, StoreError> {
        let schema = self.schema.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let remaining = count_rows_below_epoch(&tx, &schema, current_epoch).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(remaining)
        })
    }
}
