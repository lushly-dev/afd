//! `@state` epoch lifecycle ([`PgStateKeyAdmin`]) (phase 6 specification, sections 4.7, 5.3, and 5.4).

use std::collections::HashMap;

use umbel_store::StoreError;
use umbel_store::admin::{KeyEpochStatus, RotateStepResult};

use crate::connect::{PgAdminConnection, PgDedicatedConnection};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{EpochState, PeriodAllocation};
use crate::keyservice::now_ms;
use crate::rotation::{MAX_ROTATE_BATCH, RotationLease};
use crate::seal::{EpochKey, LookupKey};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::rotation_lookups::{reindex_usage_lookups_on, retire_prev_state_lookup_impl};
use super::rotation_rows::{
    count_state_rows_below_epoch, count_state_rows_on_epoch, rewrap_state_batch,
};
use super::schema::verify_state_rotation_rls;
use super::{PgStateContext, StateHeadRow, lock_state_head, read_state_head};

/// Epoch initialization, crash-safe 4-step rotation, reference-checked destruction, and emptiness
/// checks for the `@state` schema.
#[derive(Debug, Clone)]
pub struct PgStateKeyAdmin {
    ctx: PgStateContext,
}

impl PgStateKeyAdmin {
    /// Construct a [`PgStateKeyAdmin`] for `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Provision epoch `1` for a newly created, empty `@state` schema — or verify the existing
    /// current epoch key without ever regenerating missing key material.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] if an already-provisioned `@state` schema lacks its key.
    pub fn initialize_epoch(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(self.ctx.pool(), self.ctx.schema())?;
        let res = self.initialize_epoch_locked(&lease);
        lease.release();
        res
    }

    /// Verify on startup that `@state`'s `head.current_epoch` key is present and unwrappable.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / database or keyring errors.
    pub fn verify_current_epoch(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(self.ctx.pool(), self.ctx.schema())?;
        let res = self.verify_current_epoch_locked(&lease);
        lease.release();
        res
    }

    /// Strictly read-only verification that `@state`'s current epoch key is loadable, without
    /// resuming pending period destructions or mutating keyring/database state (safe for doctor).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / database or keyring errors.
    pub fn verify_current_epoch_readonly(&self) -> Result<u64, StoreError> {
        super::rotation_reconcile::verify_current_epoch_readonly_impl(&self.ctx)
    }

    /// Strictly read-only epoch diagnostics for `@state` (safe for doctor).
    ///
    /// # Errors
    /// [`StoreError`] on database or keyring failure.
    pub fn inspect_epochs(&self) -> Result<crate::SpaceEpochDiagnostics, StoreError> {
        super::rotation_reconcile::inspect_state_epochs_impl(&self.ctx)
    }

    /// Begin a new epoch (`E + 1`) under a fresh period key (`steps 1 & 2`).
    ///
    /// # Errors
    /// [`StoreError`] on database, keyring, or lock failure.
    pub fn begin_epoch_now(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(self.ctx.pool(), self.ctx.schema())?;
        let res = self.begin_epoch_locked(&lease, PeriodAllocation::FreshNext);
        lease.release();
        res
    }

    /// Read current `@state` epoch status.
    ///
    /// # Errors
    /// [`StoreError`] on database or keyring failure.
    pub fn status(&self) -> Result<KeyEpochStatus, StoreError> {
        umbel_store::blocking::check()?;
        let inner = self.ctx.pool().inner().clone();
        let schema = self.ctx.schema().clone();
        let head = self.ctx.pool().runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
            let head = read_state_head(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })?;
        let entries = self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())?;
        let oldest_kept = entries
            .iter()
            .map(|e| e.epoch)
            .min()
            .unwrap_or(head.current_epoch);
        let interval_ms =
            i64::try_from(self.ctx.rotate_hours().saturating_mul(3_600_000)).unwrap_or(i64::MAX);
        let rotation_overdue = entries
            .iter()
            .find(|e| e.epoch == head.current_epoch)
            .is_some_and(|cur| now_ms().saturating_sub(cur.created_at) >= interval_ms);
        let mut live = head.live_epochs.clone();
        live.sort_unstable();
        live.dedup();
        let rotation_in_progress = live.iter().any(|&e| e < head.current_epoch);
        Ok(KeyEpochStatus {
            current: head.current_epoch,
            live,
            oldest_kept,
            rotation_overdue,
            rotation_in_progress,
        })
    }

    /// Execute one crash-safe rotation step across all 13 epoch-bearing `@state` tables.
    ///
    /// # Errors
    /// [`StoreError`] on database, keyring, mirror corruption, or lock failure.
    pub fn rotate_step(&self, batch_limit: u32) -> Result<RotateStepResult, StoreError> {
        umbel_store::blocking::check()?;
        if batch_limit == 0 {
            return Err(StoreError::invalid("rotate_step batch_limit must be >= 1"));
        }
        let budget = batch_limit.min(MAX_ROTATE_BATCH);
        let lease = RotationLease::acquire(self.ctx.pool(), self.ctx.schema())?;
        let res = self.rotate_step_locked(&lease, budget);
        lease.release();
        res
    }

    /// Reference-checked destruction of an older `@state` epoch key.
    ///
    /// # Errors
    /// [`StoreError::EpochInUse`] if `epoch` is current, live, or still referenced by any row.
    pub fn destroy_epoch(&self, epoch: u64) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        if epoch == 0 {
            return Err(StoreError::EpochMissing { epoch });
        }
        let lease = RotationLease::acquire(self.ctx.pool(), self.ctx.schema())?;
        let res = self.destroy_epoch_locked(&lease, epoch);
        lease.release();
        res
    }

    /// Whether every user state table in `@state` is empty.
    ///
    /// # Errors
    /// [`StoreError`] on database failure.
    pub fn is_empty(&self) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let inner = self.ctx.pool().inner().clone();
        let s = self.ctx.schema().as_str().to_owned();
        self.ctx.pool().runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            for table in super::rotation_rows::STATE_MOVE_DATA_TABLES {
                let exists: bool = tx
                    .query_one(&format!("SELECT EXISTS (SELECT 1 FROM {s}.{table})"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                if exists {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(true)
        })
    }

    /// Reindex all retained `usage_events` rows to the current `state_lookup` key.
    ///
    /// # Errors
    /// [`StoreError`] on database, keyring, or mirror failure.
    pub fn reindex_usage_lookups(&self) -> Result<u64, StoreError> {
        let conn = self.ctx.pool().connect_dedicated()?;
        reindex_usage_lookups_on(&self.ctx, &conn)
    }

    /// Reindex all surviving `state_lookup`-keyed rows (`usage_events`, `tasks`, `limit_hits`,
    /// `limit_bytes`, `person_decisions`, `person_logins`) to the current `state_lookup` key and
    /// then retire `state_lookup_prev` once `min_retention_ms` (>= 31 days) has elapsed.
    ///
    /// Refuses scratch certification contexts, non-production `@state` schemas, mismatched
    /// `keyring_admin` databases, and concurrent `state_lookup_prev` replacements.
    ///
    /// # Errors
    /// [`StoreError`] on schema/keyring mismatch, retention-window, database, or keyring error.
    pub fn retire_prev_state_lookup_key(
        &self,
        keyring_admin: &PgAdminConnection,
        min_retention_ms: i64,
    ) -> Result<bool, StoreError> {
        retire_prev_state_lookup_impl(
            &self.ctx,
            keyring_admin,
            min_retention_ms,
            #[cfg(any(test, feature = "testkit"))]
            false,
            || {},
        )
    }

    /// Test-only helper that reindexes surviving `state_lookup`-keyed rows and retires
    /// `state_lookup_prev` with a shortened test retention window.
    ///
    /// # Errors
    /// [`StoreError`] on database or keyring failure.
    #[cfg(any(test, feature = "testkit"))]
    pub fn retire_prev_state_lookup_key_unchecked(
        &self,
        keyring_admin: &PgAdminConnection,
        min_retention_ms: i64,
    ) -> Result<bool, StoreError> {
        self.retire_prev_state_lookup_key_unchecked_with_hook(
            keyring_admin,
            min_retention_ms,
            || {},
        )
    }

    /// Test-only helper invoking `before_delete` after reindexing and immediately before the final
    /// `state_lookup_prev` delete transaction.
    ///
    /// # Errors
    /// [`StoreError`] on database or keyring failure.
    #[cfg(any(test, feature = "testkit"))]
    pub fn retire_prev_state_lookup_key_unchecked_with_hook(
        &self,
        keyring_admin: &PgAdminConnection,
        min_retention_ms: i64,
        before_delete: impl FnOnce(),
    ) -> Result<bool, StoreError> {
        retire_prev_state_lookup_impl(
            &self.ctx,
            keyring_admin,
            min_retention_ms,
            true,
            before_delete,
        )
    }

    fn scheduled_period_id(&self, ts_ms: i64) -> u64 {
        let interval_ms = self.ctx.rotate_hours().saturating_mul(3_600_000).max(1);
        let non_neg = u64::try_from(ts_ms).unwrap_or(0);
        non_neg / interval_ms
    }

    fn read_head_on(&self, conn: &PgDedicatedConnection) -> Result<StateHeadRow, StoreError> {
        let schema = self.ctx.schema().clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
            let head = read_state_head(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })
    }

    fn initialize_epoch_locked(&self, lease: &RotationLease) -> Result<u64, StoreError> {
        let head = self.read_head_on(lease.conn())?;
        let current = head.current_epoch;
        let schema = self.ctx.schema().clone();
        let already_provisioned: bool =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
                verify_state_rotation_rls(&tx, &schema).await?;
                let s = schema.as_str();
                let has_meta: bool = tx
                    .query_one(
                        "SELECT EXISTS (SELECT 1 FROM umbel_meta.epochs \
                         WHERE schema_name OPERATOR(pg_catalog.=) $1)",
                        &[&s],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                let rows = count_state_rows_on_epoch(&tx, &schema, current).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(has_meta || rows > 0 || current > 1)
            })?;

        if already_provisioned {
            return self.verify_current_epoch_locked(lease);
        }

        let scheduled = self.scheduled_period_id(now_ms());
        let _ = self.ctx.keyring().ensure_epoch_key_in_allocation(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            current,
            PeriodAllocation::ActiveOrNext { scheduled },
        )?;
        self.ctx.keyring().backend().mark_epoch_current(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            current,
        )?;
        self.record_meta_epoch_on(lease.conn(), current, "current", true)?;
        Ok(current)
    }

    fn verify_current_epoch_locked(&self, lease: &RotationLease) -> Result<u64, StoreError> {
        let _ = self.ctx.keyring().backend().resume_pending_destructions()?;
        let head = self.read_head_on(lease.conn())?;
        let current = head.current_epoch;
        let _ = self.ctx.keyring().backend().load_epoch_key(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            current,
        )?;
        Ok(current)
    }

    fn begin_epoch_locked(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<u64, StoreError> {
        let _ = self.ctx.keyring().force_refresh()?;
        let _ = self.ctx.keyring().backend().resume_pending_destructions()?;

        let head = self.read_head_on(lease.conn())?;
        let next = head
            .current_epoch
            .checked_add(1)
            .ok_or_else(|| StoreError::Corrupt("state epoch overflow".to_owned()))?;
        let _ = self.ctx.keyring().ensure_epoch_key_in_allocation(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            next,
            allocation,
        )?;
        self.record_meta_epoch_on(lease.conn(), next, "created", false)?;

        let schema = self.ctx.schema().clone();
        let next_i64 =
            i64::try_from(next).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let head = lock_state_head(&tx, &schema).await?;
            let mut live: Vec<i64> = head
                .live_epochs
                .iter()
                .map(|&e| i64::try_from(e).unwrap_or(i64::MAX))
                .collect();
            if !live.contains(&next_i64) {
                live.push(next_i64);
            }
            live.sort_unstable();
            live.dedup();
            let s = schema.as_str();
            let now = now_ms();
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET current_epoch = $1, live_epochs = $2, updated_at = $3 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&next_i64, &live, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, switched_at) \
                 VALUES ($1, $2, 'current', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'current', switched_at = COALESCE(umbel_meta.epochs.switched_at, $3)",
                &[&s, &next_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;

        self.ctx.keyring().backend().mark_epoch_current(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            next,
        )?;
        Ok(next)
    }

    fn record_meta_epoch_on(
        &self,
        conn: &PgDedicatedConnection,
        epoch: u64,
        state: &'static str,
        set_switched: bool,
    ) -> Result<(), StoreError> {
        let schema = self.ctx.schema().clone();
        let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let s = schema.as_str();
            let now = now_ms();
            let switched: Option<i64> = if set_switched { Some(now) } else { None };
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, switched_at) \
                 VALUES ($1, $2, $3, $4, $5) \
                 ON CONFLICT (schema_name, epoch) DO NOTHING",
                &[&s, &ep_i64, &state, &now, &switched],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    fn rotate_step_locked(
        &self,
        lease: &RotationLease,
        batch_limit: u32,
    ) -> Result<RotateStepResult, StoreError> {
        let _ = self.ctx.keyring().force_refresh()?;
        let _ = self.ctx.keyring().backend().resume_pending_destructions()?;
        let head = self.read_head_on(lease.conn())?;
        let _ = super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
        )?;
        let target_epoch = head.current_epoch;

        let mut keys = HashMap::<u64, (EpochKey, LookupKey)>::new();
        for &ep in &head.live_epochs {
            let ek = self.ctx.epoch_key(ep)?;
            let lk = self.ctx.epoch_lookup_key(ep)?;
            keys.insert(ep, (ek, lk));
        }
        if let std::collections::hash_map::Entry::Vacant(e) = keys.entry(target_epoch) {
            let ek = self.ctx.epoch_key(target_epoch)?;
            let lk = self.ctx.epoch_lookup_key(target_epoch)?;
            e.insert((ek, lk));
        }

        let ctx_bg = self.ctx.clone();
        let (rewrapped, remaining, retired) =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                verify_state_rotation_rls(&tx, ctx_bg.schema()).await?;
                let head = lock_state_head(&tx, ctx_bg.schema()).await?;
                let target = head.current_epoch;

                let rewrapped =
                    rewrap_state_batch(&tx, &ctx_bg, &keys, target, batch_limit).await?;
                let remaining =
                    count_state_rows_below_epoch(&tx, ctx_bg.schema(), target).await?;

                let mut retired_epochs = Vec::new();
                if remaining == 0 {
                    let older: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|&e| e < target)
                        .collect();
                    if !older.is_empty() {
                        let s = ctx_bg.schema().as_str();
                        let target_i64 = i64::try_from(target)
                            .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                        let now = now_ms();
                        tx.execute(
                            &format!(
                                "UPDATE {s}.head SET live_epochs = ARRAY[$1]::bigint[], updated_at = $2 \
                                 WHERE id OPERATOR(pg_catalog.=) 1"
                            ),
                            &[&target_i64, &now],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                        for old_ep in older {
                            let old_i64 = i64::try_from(old_ep).unwrap_or(i64::MAX);
                            tx.execute(
                                "UPDATE umbel_meta.epochs SET state = 'retired', retired_at = $3 \
                                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                                   AND epoch OPERATOR(pg_catalog.=) $2",
                                &[&s, &old_i64, &now],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                            retired_epochs.push(old_ep);
                        }
                    }
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((rewrapped, remaining, retired_epochs))
            })?;

        for old_ep in retired {
            self.ctx.keyring().backend().mark_epoch_retired(
                self.ctx.backend_id(),
                self.ctx.schema().as_str(),
                old_ep,
            )?;
        }

        let still_old = self
            .read_head_on(lease.conn())?
            .live_epochs
            .iter()
            .any(|&e| e < target_epoch);

        Ok(RotateStepResult {
            rotated_rows: rewrapped,
            remaining_rows: remaining,
            completed: remaining == 0 && !still_old,
        })
    }

    fn destroy_epoch_locked(&self, lease: &RotationLease, epoch: u64) -> Result<(), StoreError> {
        let _ = self.ctx.keyring().force_refresh()?;
        let finished_target_marker = self
            .ctx
            .keyring()
            .backend()
            .finish_pending_epoch_destruction(
                self.ctx.backend_id(),
                self.ctx.schema().as_str(),
                epoch,
            )?;
        let _ = self.ctx.keyring().backend().resume_pending_destructions()?;
        let head = self.read_head_on(lease.conn())?;
        let replayed = super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
        )?;
        if finished_target_marker || replayed.contains(&epoch) {
            let _ = self.ctx.keyring().force_refresh()?;
            return Ok(());
        }
        let schema = self.ctx.schema().clone();
        let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
        let keyring_entries = self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), schema.as_str())?;
        let entry = keyring_entries.into_iter().find(|e| e.epoch == epoch);

        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_state_rotation_rls(&tx, &schema).await?;
            let head = lock_state_head(&tx, &schema).await?;
            if epoch == head.current_epoch || head.live_epochs.contains(&epoch) {
                return Err(StoreError::EpochInUse {
                    epoch,
                    rows: count_state_rows_on_epoch(&tx, &schema, epoch).await?.max(1),
                });
            }
            let rows = count_state_rows_on_epoch(&tx, &schema, epoch).await?;
            if rows > 0 {
                return Err(StoreError::EpochInUse { epoch, rows });
            }
            if entry.is_none() {
                return Err(StoreError::EpochMissing { epoch });
            }
            if let Some(ref e) = entry
                && e.state == EpochState::Current
            {
                return Err(StoreError::EpochInUse { epoch, rows: 1 });
            }
            let s = schema.as_str();
            let now = now_ms();
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, destroyed_at) \
                 VALUES ($1, $2, 'destroyed', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'destroyed', destroyed_at = COALESCE(umbel_meta.epochs.destroyed_at, $3)",
                &[&s, &ep_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;

        self.ctx.keyring().destroy_epoch_key(
            self.ctx.backend_id(),
            self.ctx.schema().as_str(),
            epoch,
        )?;
        Ok(())
    }
}
