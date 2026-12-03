//! Background scheduled maintenance cycle for `@state` (`PgStateKeyAdmin`), matching space
//! `PgKeyAdmin::try_run_maintenance_cycle_with_allocation` (phase 6 specification, sections 4.7
//! and 5.3; D138, D149).

use std::collections::BTreeMap;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use umbel_store::StoreError;

use super::rotation::PgStateKeyAdmin;
use crate::error::map_pg_error;
use crate::keyring::{EpochState, PeriodAllocation};
use crate::rotation::{MAX_ROTATE_BATCH, RotationLease};
use crate::rotation_ops::{MaintenanceCycleError, MaintenanceOutcome};
use crate::tx::{TxAccess, begin_read_tx};

const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;

fn empty_outcome() -> MaintenanceOutcome {
    MaintenanceOutcome {
        started_epoch: None,
        current_epoch: 0,
        batches_run: 0,
        rotated_rows: 0,
        remaining_rows: None,
        destroyed_epochs: Vec::new(),
        epochs_in_use: Vec::new(),
        skipped_frozen_or_retired: false,
        stopped_early: false,
        commit_unknown: false,
        cleanup_failed: false,
        orphaned_handle: None,
        cleanup_error: None,
    }
}

fn is_stopped(stop: Option<&(Mutex<bool>, Condvar)>) -> bool {
    stop.is_some_and(|(lock, _)| {
        *lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    })
}

fn sleep_interruptible(dur: Duration, stop: Option<&(Mutex<bool>, Condvar)>) -> bool {
    if dur.is_zero() {
        return is_stopped(stop);
    }
    let Some((lock, cvar)) = stop else {
        std::thread::sleep(dur);
        return false;
    };
    let guard = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if *guard {
        return true;
    }
    let (guard, _) = cvar
        .wait_timeout(guard, dur)
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard
}

impl PgStateKeyAdmin {
    /// Non-blocking single scheduled maintenance cycle for `@state`:
    /// 1. Acquires the `@state` [`RotationLease`] non-blockingly (`lease_contended = true` on
    ///    `StoreError::Busy`).
    /// 2. Skips cleanly if an active `@state` move is in progress.
    /// 3. Starts a scheduled epoch (`PeriodAllocation::ActiveOrNext`) when idle and `rotate_hours`
    ///    has elapsed (if `allow_fresh_allocation`).
    /// 4. Runs up to `max_batches` of `MAX_ROTATE_BATCH` rows with interruptible `batch_pause`.
    /// 5. Destroys retired epochs whose `retired_at` is at least `recovery_days` old, recording
    ///    any `StoreError::EpochInUse` refusals without aborting the remaining epochs.
    ///
    /// # Errors
    /// [`MaintenanceCycleError`] preserving all committed partial counters before the failure.
    pub fn try_run_maintenance_cycle_with_allocation(
        &self,
        recovery_days: u64,
        max_batches: u32,
        batch_pause: Duration,
        stop: Option<&(Mutex<bool>, Condvar)>,
        allow_fresh_allocation: bool,
    ) -> Result<MaintenanceOutcome, MaintenanceCycleError> {
        umbel_store::blocking::check().map_err(|error| MaintenanceCycleError {
            lease_contended: false,
            partial: Box::new(empty_outcome()),
            error,
        })?;
        let lease = match RotationLease::try_acquire(self.ctx.pool(), self.ctx.schema()) {
            Ok(lease) => lease,
            Err(StoreError::Busy) => {
                return Err(MaintenanceCycleError {
                    lease_contended: true,
                    partial: Box::new(empty_outcome()),
                    error: StoreError::Busy,
                });
            }
            Err(error) => {
                return Err(MaintenanceCycleError {
                    lease_contended: false,
                    partial: Box::new(empty_outcome()),
                    error,
                });
            }
        };
        let res = self.maintenance_cycle_locked(
            &lease,
            recovery_days,
            max_batches,
            batch_pause,
            stop,
            allow_fresh_allocation,
        );
        lease.release();
        res
    }

    fn maintenance_cycle_locked(
        &self,
        lease: &RotationLease,
        recovery_days: u64,
        max_batches: u32,
        batch_pause: Duration,
        stop: Option<&(Mutex<bool>, Condvar)>,
        allow_fresh_allocation: bool,
    ) -> Result<MaintenanceOutcome, MaintenanceCycleError> {
        let mut outcome = empty_outcome();
        let fail = |outcome: MaintenanceOutcome, error: StoreError| MaintenanceCycleError {
            lease_contended: false,
            partial: Box::new(outcome),
            error,
        };

        if is_stopped(stop) {
            outcome.stopped_early = true;
            return Ok(outcome);
        }

        // Skip cleanly while a `@state` move is active.
        match self.ctx.deployment_registry().check_no_active_state_move() {
            Ok(()) => {}
            Err(StoreError::Conflict { .. }) => {
                outcome.skipped_frozen_or_retired = true;
                return Ok(outcome);
            }
            Err(err) => return Err(fail(outcome, err)),
        }

        // Resume any pending keyring destructions scoped to `@state` first.
        match self
            .ctx
            .keyring()
            .backend()
            .resume_pending_destructions_detailed(Some((
                self.ctx.backend_id(),
                self.ctx.schema().as_str(),
            ))) {
            Ok(completed) => {
                for (bid, sn, ep) in completed {
                    if bid == self.ctx.backend_id()
                        && sn == self.ctx.schema().as_str()
                        && !outcome.destroyed_epochs.contains(&ep)
                    {
                        outcome.destroyed_epochs.push(ep);
                    }
                }
            }
            Err(err) => {
                for (bid, sn, ep) in err.completed_epochs {
                    if bid == self.ctx.backend_id()
                        && sn == self.ctx.schema().as_str()
                        && !outcome.destroyed_epochs.contains(&ep)
                    {
                        outcome.destroyed_epochs.push(ep);
                    }
                }
                outcome.commit_unknown = err.commit_unknown;
                return Err(fail(outcome, err.error));
            }
        }

        let mut head = match self.read_head_on(lease.conn()) {
            Ok(h) => h,
            Err(err) => return Err(fail(outcome, err)),
        };
        outcome.current_epoch = head.current_epoch;

        // Step 1: Start a scheduled rotation if idle and `rotate_hours` has elapsed.
        let is_idle = head.live_epochs.iter().all(|&e| e >= head.current_epoch);
        if is_idle && allow_fresh_allocation && !is_stopped(stop) {
            let entries = match self
                .ctx
                .keyring()
                .backend()
                .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())
            {
                Ok(e) => e,
                Err(err) => return Err(fail(outcome, err)),
            };
            let interval_ms = i64::try_from(self.ctx.rotate_hours())
                .unwrap_or(i64::MAX)
                .saturating_mul(MS_PER_HOUR)
                .max(1);
            let now = self.clock.now_ms();
            let overdue = entries
                .iter()
                .find(|e| e.epoch == head.current_epoch)
                .is_some_and(|cur| now.saturating_sub(cur.created_at) >= interval_ms);
            if overdue {
                let scheduled = self.scheduled_period_id(now);
                let interval_u64 = self.ctx.rotate_hours().saturating_mul(3_600_000).max(1);
                let window_start_ms =
                    i64::try_from(scheduled.saturating_mul(interval_u64)).unwrap_or(i64::MAX);
                let alloc = PeriodAllocation::ActiveOrNext {
                    scheduled,
                    window_start_ms,
                };
                let new_ep = match self.begin_epoch_locked_detailed(lease, alloc) {
                    Ok(ep) => ep,
                    Err(alloc_err) => {
                        outcome.commit_unknown |= alloc_err.commit_unknown;
                        outcome.cleanup_failed |= alloc_err.cleanup_failed;
                        if outcome.orphaned_handle.is_none() {
                            outcome.orphaned_handle = alloc_err.orphaned_handle;
                        }
                        if outcome.cleanup_error.is_none() {
                            outcome.cleanup_error = alloc_err.cleanup_error;
                        }
                        return Err(fail(outcome, alloc_err.error));
                    }
                };
                outcome.started_epoch = Some(new_ep);
                outcome.current_epoch = new_ep;
                head = match self.read_head_on(lease.conn()) {
                    Ok(h) => h,
                    Err(err) => return Err(fail(outcome, err)),
                };
            }
        }

        // Step 2: Drain older live epochs in bounded batches with interruptible pause.
        let max_batches = max_batches.max(1);
        while head.live_epochs.iter().any(|&e| e < head.current_epoch)
            && outcome.batches_run < max_batches
        {
            if is_stopped(stop) {
                outcome.stopped_early = true;
                break;
            }
            let step = match self.rotate_step_locked(lease, MAX_ROTATE_BATCH) {
                Ok(s) => s,
                Err(err) => return Err(fail(outcome, err)),
            };
            outcome.batches_run += 1;
            outcome.rotated_rows += step.rotated_rows;
            outcome.remaining_rows = Some(step.remaining_rows);
            if step.completed {
                break;
            }
            head = match self.read_head_on(lease.conn()) {
                Ok(h) => h,
                Err(err) => return Err(fail(outcome, err)),
            };
            if outcome.batches_run < max_batches && sleep_interruptible(batch_pause, stop) {
                outcome.stopped_early = true;
                break;
            }
        }

        if outcome.stopped_early || is_stopped(stop) {
            outcome.stopped_early = true;
            return Ok(outcome);
        }

        // Step 3: Destroy retired epochs past `recovery_days`.
        let recovery_window_ms = i64::try_from(recovery_days)
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_DAY);
        let candidates = match self.retired_epochs_past_window(lease, recovery_window_ms) {
            Ok(c) => c,
            Err(err) => return Err(fail(outcome, err)),
        };
        for ep in candidates {
            if is_stopped(stop) {
                outcome.stopped_early = true;
                break;
            }
            match self.destroy_epoch_locked(lease, ep) {
                Ok(()) => {
                    if !outcome.destroyed_epochs.contains(&ep) {
                        outcome.destroyed_epochs.push(ep);
                    }
                }
                Err(StoreError::EpochInUse { epoch, rows }) => {
                    outcome.epochs_in_use.push((epoch, rows));
                }
                Err(err) => return Err(fail(outcome, err)),
            }
        }

        Ok(outcome)
    }

    fn retired_epochs_past_window(
        &self,
        lease: &RotationLease,
        recovery_window_ms: i64,
    ) -> Result<Vec<u64>, StoreError> {
        let now = self.clock.now_ms();
        let keyring_entries = self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())?;
        let mut retired: BTreeMap<u64, i64> = BTreeMap::new();
        for entry in keyring_entries {
            if entry.state == EpochState::Retired
                && let Some(ret_ms) = entry.retired_at
            {
                retired.insert(entry.epoch, ret_ms);
            }
        }
        // Also inspect `umbel_meta.epochs` in case a crash happened between PG retire and keyring
        // `mark_epoch_retired` (keeping the more conservative/latest `retired_at`).
        let schema = self.ctx.schema().as_str().to_owned();
        let meta_retired: Vec<(u64, i64)> =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
                let rows = tx
                    .query(
                        "SELECT epoch, retired_at FROM umbel_meta.epochs \
                         WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                           AND state OPERATOR(pg_catalog.=) 'retired' \
                           AND retired_at IS NOT NULL",
                        &[&schema],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let ep_i64: i64 = row.get(0);
                    let ret_ms: i64 = row.get(1);
                    if let Ok(ep) = u64::try_from(ep_i64) {
                        out.push((ep, ret_ms));
                    }
                }
                Ok(out)
            })?;
        for (ep, ret_ms) in meta_retired {
            retired
                .entry(ep)
                .and_modify(|existing| *existing = (*existing).max(ret_ms))
                .or_insert(ret_ms);
        }

        let due = retired
            .into_iter()
            .filter(|&(_, ret_ms)| now.saturating_sub(ret_ms) >= recovery_window_ms)
            .map(|(ep, _)| ep)
            .collect();
        Ok(due)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::Arc;

    use crate::keyring::{
        EpochAllocError, EpochAllocOutcome, EpochEntryMeta, Keyring, KeyringBackend, KeyringKind,
        PeriodAllocation, RootKeyInfo, StateAuthorityProof, StatePrimaryIdentity,
    };
    use crate::seal::EpochKey;
    use umbel_store::StoreError;
    use zeroize::Zeroizing;

    struct CleanupFailBoundBackend;

    impl KeyringBackend for CleanupFailBoundBackend {
        fn kind(&self) -> KeyringKind {
            KeyringKind::Postgres
        }
        fn key_service_delay_days(&self) -> Option<u64> {
            None
        }
        fn generation(&self) -> Result<u64, StoreError> {
            Ok(1)
        }
        fn ensure_epoch_key(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: u64,
        ) -> Result<EpochKey, StoreError> {
            unreachable!()
        }
        fn ensure_epoch_key_in_allocation(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: PeriodAllocation,
        ) -> Result<(EpochKey, u64), StoreError> {
            unreachable!()
        }
        fn ensure_epoch_key_in_allocation_detailed(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: PeriodAllocation,
        ) -> Result<EpochAllocOutcome, EpochAllocError> {
            unreachable!()
        }
        fn ensure_epoch_key_in_allocation_bound_detailed(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: PeriodAllocation,
            _: &StateAuthorityProof,
        ) -> Result<EpochAllocOutcome, EpochAllocError> {
            Err(EpochAllocError {
                commit_unknown: false,
                allocated: false,
                intent_recorded: true,
                metadata_recovered: false,
                cleanup_failed: true,
                orphaned_handle: Some("umbel-p-state-orphan-1".to_owned()),
                cleanup_error: Some("HSM destroy failed during rollback".to_owned()),
                error: StoreError::Unavailable { retryable: true },
            })
        }
        fn load_epoch_key(&self, _: &str, _: &str, _: u64) -> Result<EpochKey, StoreError> {
            unreachable!()
        }
        fn mark_epoch_current(&self, _: &str, _: &str, _: u64) -> Result<(), StoreError> {
            Ok(())
        }
        fn mark_epoch_retired(&self, _: &str, _: &str, _: u64) -> Result<(), StoreError> {
            Ok(())
        }
        fn destroy_epoch_key(&self, _: &str, _: &str, _: u64) -> Result<u64, StoreError> {
            Ok(1)
        }
        fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
            Ok(0)
        }
        fn list_epochs(&self, _: &str, _: &str) -> Result<Vec<EpochEntryMeta>, StoreError> {
            Ok(Vec::new())
        }
        fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
            Ok(HashSet::new())
        }
        fn max_period_id(&self, _: &str) -> Result<u64, StoreError> {
            Ok(0)
        }
        fn get_or_create_long_lived(&self, _: &str) -> Result<Zeroizing<[u8; 32]>, StoreError> {
            unreachable!()
        }
        fn load_long_lived(&self, _: &str) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
            Ok(None)
        }
        fn import_long_lived(&self, _: &str, _: &[u8; 32]) -> Result<(), StoreError> {
            Ok(())
        }
        fn import_extended_long_lived(&self, _: &str, _: &[u8]) -> Result<(), StoreError> {
            Ok(())
        }
        fn get_or_create_extended_long_lived(
            &self,
            _: &str,
        ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
            unreachable!()
        }
        fn load_extended_long_lived(
            &self,
            _: &str,
        ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
            Ok(None)
        }
        fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
            unreachable!()
        }
        fn record_backup_verified(&self, _: i64) -> Result<(), StoreError> {
            Ok(())
        }
        fn copy_epoch_keys(&self, _: &str, _: &str, _: &str, _: &[u64]) -> Result<(), StoreError> {
            Ok(())
        }
    }

    #[test]
    fn bound_allocation_preserves_cleanup_failed_and_orphaned_handle() {
        let kr = Keyring::new(Arc::new(CleanupFailBoundBackend));
        let proof = StateAuthorityProof::new(
            StatePrimaryIdentity {
                system_identifier: "sys-1".to_owned(),
                database: "db".to_owned(),
                endpoint: "127.0.0.1:5432".to_owned(),
                timeline_id: 1,
            },
            1,
            "nonce".to_owned(),
        );
        let err = kr
            .ensure_epoch_key_in_allocation_bound_detailed(
                "pg",
                "us_state",
                2,
                PeriodAllocation::FreshNext,
                &proof,
            )
            .expect_err("bound allocation failure must preserve EpochAllocError details");
        assert!(err.cleanup_failed);
        assert_eq!(
            err.orphaned_handle.as_deref(),
            Some("umbel-p-state-orphan-1")
        );
        assert_eq!(
            err.cleanup_error.as_deref(),
            Some("HSM destroy failed during rollback")
        );
    }
}
