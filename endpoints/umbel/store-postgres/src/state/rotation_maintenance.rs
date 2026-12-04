//! Background scheduled maintenance cycle for `@state` (`PgStateKeyAdmin`), matching space
//! `PgKeyAdmin::try_run_maintenance_cycle_with_allocation` (phase 6 specification, sections 4.7
//! and 5.3; D138, D149).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store::admin::RotateStepResult;

use super::rotation::PgStateKeyAdmin;
use super::rotation_rows::{count_state_rows_below_epoch, rewrap_state_batch};
use super::schema::verify_state_rotation_rls;
use super::{StateHeadRow, lock_state_head};
use crate::error::map_pg_error;
use crate::keyring::{EpochEntryMeta, EpochState, PeriodAllocation};
use crate::rotation::{MAX_ROTATE_BATCH, RotationLease};
use crate::rotation_meta::{explicit_destroy_left_keys, meta_retired_and_destroyed};
use crate::rotation_ops::{
    MaintenanceCycleError, MaintenanceOutcome, RekeySpaceError, RekeySpaceOutcome,
    RotateStepPartialError,
};
use crate::seal::{EpochKey, LookupKey};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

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

fn recovery_window_ms(recovery_days: u64) -> i64 {
    i64::try_from(recovery_days)
        .unwrap_or(i64::MAX)
        .saturating_mul(MS_PER_DAY)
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

        // Verify `@state` primary authority + writer fence on THIS rotation lease connection
        // BEFORE resuming any pending keyring destructions or reconciling epochs.
        let auth = if self.ctx.key_namespace().is_none() {
            match super::authority::advance_and_verify_authority_fence_on(&self.ctx, lease.conn()) {
                Ok(proof) => Some(proof),
                Err(err) => return Err(fail(outcome, err)),
            }
        } else {
            None
        };

        // Resume any pending keyring destructions scoped to `@state` (bound to verified authority).
        let resume_res = match auth.as_ref() {
            Some(proof) => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_bound_detailed(
                    Some((self.ctx.backend_id(), self.ctx.schema().as_str())),
                    proof,
                ),
            None => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_detailed(Some((
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                ))),
        };
        match resume_res {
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

        match super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
            auth.as_ref(),
            Some(self.recovery_cutoff_ms(recovery_days)),
        ) {
            Ok(replayed) => {
                for ep in replayed {
                    if !outcome.destroyed_epochs.contains(&ep) {
                        outcome.destroyed_epochs.push(ep);
                    }
                }
            }
            Err(err) => return Err(fail(outcome, err)),
        }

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
            let step = match self.rotate_step_locked_detailed(lease, MAX_ROTATE_BATCH) {
                Ok(s) => s,
                Err(step_err) => {
                    if let Some(s) = step_err.committed {
                        outcome.batches_run += 1;
                        outcome.rotated_rows += s.rotated_rows;
                        outcome.remaining_rows = Some(s.remaining_rows);
                    }
                    outcome.commit_unknown |= step_err.commit_unknown;
                    return Err(fail(outcome, step_err.error));
                }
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
        let recovery_window_ms = recovery_window_ms(recovery_days);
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

    /// The destroyed-replay cutoff for the maintenance cycle: `now` minus the same window its
    /// step 3 applies to retired epochs.
    fn recovery_cutoff_ms(&self, recovery_days: u64) -> i64 {
        self.clock
            .now_ms()
            .saturating_sub(recovery_window_ms(recovery_days))
    }

    /// The recovery cutoff for `store-rekey`: `now - max(recovery_days, 1) days`.
    fn rekey_recovery_cutoff_ms(&self, recovery_days: u64) -> i64 {
        self.clock
            .now_ms()
            .saturating_sub(recovery_window_ms(recovery_days.max(1)))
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

    /// Cross-check keyring retired epochs against committed content-side `umbel_meta.epochs`,
    /// requiring BOTH timestamps to be `<= cutoff` and rejecting missing/NULL retirement rows
    /// with [`StoreError::Corrupt`].
    fn filter_verified_retired_epochs(
        &self,
        entries: Vec<EpochEntryMeta>,
        meta_retired: &HashMap<u64, Option<i64>>,
        cutoff: i64,
        allowed: Option<&HashSet<u64>>,
        exclude_head: Option<&StateHeadRow>,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        let mut eligible = Vec::new();
        for entry in entries {
            if entry.state != EpochState::Retired {
                continue;
            }
            let Some(meta_ts_opt) = meta_retired.get(&entry.epoch) else {
                if entry.retired_at.is_some() {
                    return Err(StoreError::Corrupt(format!(
                        "epoch {} is retired in keyring (retired_at={:?}) without a matching \
                         retired row in umbel_meta.epochs for `{}`",
                        entry.epoch,
                        entry.retired_at,
                        self.ctx.schema().as_str()
                    )));
                }
                continue;
            };
            let Some(meta_ts) = *meta_ts_opt else {
                if entry.retired_at.is_some() {
                    return Err(StoreError::Corrupt(format!(
                        "epoch {} has keyring retired_at={:?} but NULL retired_at in \
                         umbel_meta.epochs for `{}`",
                        entry.epoch,
                        entry.retired_at,
                        self.ctx.schema().as_str()
                    )));
                }
                continue;
            };
            let Some(kr_ts) = entry.retired_at else {
                return Err(StoreError::Corrupt(format!(
                    "epoch {} keyring retired_at is NULL while umbel_meta.epochs retired_at is \
                     {meta_ts} for `{}`",
                    entry.epoch,
                    self.ctx.schema().as_str()
                )));
            };
            if meta_ts <= cutoff
                && kr_ts <= cutoff
                && allowed.is_none_or(|set| set.contains(&entry.epoch))
                && exclude_head.is_none_or(|h| {
                    entry.epoch != h.current_epoch && !h.live_epochs.contains(&entry.epoch)
                })
            {
                eligible.push(entry);
            }
        }
        Ok(eligible)
    }

    fn verified_due_retired_epochs_on(
        &self,
        lease: &RotationLease,
        cutoff: i64,
        allowed: Option<&HashSet<u64>>,
        exclude_head: Option<&StateHeadRow>,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        let (meta_retired, meta_destroyed) =
            meta_retired_and_destroyed(lease, self.ctx.schema().as_str(), true)?;
        // A content-side `destroyed` epoch is left to the destroyed replay, which waits out the
        // recovery window (#3939); it is neither a candidate nor a missing-retired-row `Corrupt`.
        let entries: Vec<EpochEntryMeta> = self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())?
            .into_iter()
            .filter(|e| !meta_destroyed.contains(&e.epoch))
            .collect();
        self.filter_verified_retired_epochs(entries, &meta_retired, cutoff, allowed, exclude_head)
    }

    /// Read-only list of `@state` retired epochs whose committed content and keyring
    /// `retired_at <= cutoff_ms` (used by `store-rekey`'s unconfirmed `--destroy-before` preview).
    ///
    /// # Errors
    /// Keyring, database, or [`StoreError::Corrupt`] on inconsistent retirement timestamps.
    pub fn list_retired_before(&self, cutoff_ms: i64) -> Result<Vec<EpochEntryMeta>, StoreError> {
        umbel_store::blocking::check()?;
        let verified_conn = if self.ctx.key_namespace().is_none() {
            Some(super::authority::connect_verified_authoritative_state_connection(&self.ctx)?)
        } else {
            None
        };
        let entries = self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())?;
        let schema = self.ctx.schema().as_str().to_owned();
        async fn read_epochs(
            client: &mut tokio_postgres::Client,
            schema_owned: &str,
        ) -> Result<(HashMap<u64, Option<i64>>, HashSet<u64>), StoreError> {
            let tx = begin_read_tx(client, &TxAccess::Rotation, true).await?;
            let rows = tx
                .query(
                    "SELECT epoch, state, retired_at FROM umbel_meta.epochs \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                       AND state IN ('retired', 'destroyed')",
                    &[&schema_owned],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut retired_map = HashMap::with_capacity(rows.len());
            let mut destroyed_set = HashSet::new();
            for r in rows {
                let ep_i64: i64 = r.get(0);
                let ep = u64::try_from(ep_i64).map_err(|_| {
                    StoreError::Corrupt(format!("negative epoch {ep_i64} in umbel_meta.epochs"))
                })?;
                let st: String = r.get(1);
                if st == "destroyed" {
                    destroyed_set.insert(ep);
                } else {
                    let retired_at: Option<i64> = r.get(2);
                    retired_map.insert(ep, retired_at);
                }
            }
            Ok((retired_map, destroyed_set))
        }
        let (meta_retired, meta_destroyed): (HashMap<u64, Option<i64>>, HashSet<u64>) =
            if let Some(ref conn) = verified_conn {
                conn.with_client(move |client_mutex| async move {
                    let mut client = client_mutex.lock().await;
                    read_epochs(&mut client, &schema).await
                })?
            } else {
                let ctx_bg = self.ctx.clone();
                self.ctx.pool().runtime().block_on(async move {
                    let mut client = ctx_bg.checkout_client().await?;
                    read_epochs(&mut client, &schema).await
                })?
            };
        let surviving: Vec<EpochEntryMeta> = entries
            .into_iter()
            .filter(|e| !meta_destroyed.contains(&e.epoch))
            .collect();
        self.filter_verified_retired_epochs(surviving, &meta_retired, cutoff_ms, None, None)
    }

    fn count_rows_below_epoch_on(
        &self,
        lease: &RotationLease,
        target_epoch: u64,
    ) -> Result<u64, StoreError> {
        let schema = self.ctx.schema().clone();
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
            let remaining = count_state_rows_below_epoch(&tx, &schema, target_epoch).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(remaining)
        })
    }

    /// Execute an on-demand operator `store-rekey` pass for `@state` under
    /// [`RotationLease::acquire`] (phase 6 specification, sections 4.7 and 5.3).
    ///
    /// # Errors
    /// [`RekeySpaceError`] preserving all committed partial progress before any failure.
    pub fn rekey_on_demand(
        &self,
        now_flag: bool,
        recovery_days: u64,
        destroy_before_ms: Option<i64>,
    ) -> Result<RekeySpaceOutcome, RekeySpaceError> {
        let map_early = |error: StoreError| RekeySpaceError {
            partial: Box::default(),
            error,
        };
        umbel_store::blocking::check().map_err(map_early)?;
        let lease =
            RotationLease::acquire(self.ctx.pool(), self.ctx.schema()).map_err(map_early)?;
        let res = self.rekey_on_demand_locked(&lease, now_flag, recovery_days, destroy_before_ms);
        lease.release();
        res
    }

    fn rekey_on_demand_locked(
        &self,
        lease: &RotationLease,
        now_flag: bool,
        recovery_days: u64,
        destroy_before_ms: Option<i64>,
    ) -> Result<RekeySpaceOutcome, RekeySpaceError> {
        let mut partial = RekeySpaceOutcome::default();
        let fail = |partial: RekeySpaceOutcome, error: StoreError| RekeySpaceError {
            partial: Box::new(partial),
            error,
        };

        if let Err(err) = self.ctx.deployment_registry().check_no_active_state_move() {
            return Err(fail(partial, err));
        }
        // Verify `@state` primary authority + writer fence on THIS rotation lease connection
        // BEFORE resuming any pending keyring destructions or reconciling epochs.
        let auth = if self.ctx.key_namespace().is_none() {
            match super::authority::advance_and_verify_authority_fence_on(&self.ctx, lease.conn()) {
                Ok(proof) => Some(proof),
                Err(err) => return Err(fail(partial, err)),
            }
        } else {
            None
        };
        if let Err(err) = self.ctx.keyring().force_refresh() {
            return Err(fail(partial, err));
        }
        let resume_res = match auth.as_ref() {
            Some(proof) => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_bound_detailed(
                    Some((self.ctx.backend_id(), self.ctx.schema().as_str())),
                    proof,
                ),
            None => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_detailed(Some((
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                ))),
        };
        match resume_res {
            Ok(resumed) => {
                for (b, s, ep) in resumed {
                    if b == self.ctx.backend_id() && s == self.ctx.schema().as_str() {
                        partial.destroyed_epochs.push(ep);
                    }
                }
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
            }
            Err(err) => {
                for (b, s, ep) in err.completed_epochs {
                    if b == self.ctx.backend_id() && s == self.ctx.schema().as_str() {
                        partial.destroyed_epochs.push(ep);
                    }
                }
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
                partial.commit_unknown |= err.commit_unknown;
                if let Some((b, s, ep)) = err.failed_epoch
                    && b == self.ctx.backend_id()
                    && s == self.ctx.schema().as_str()
                {
                    partial.uncertain_destroyed_epochs.push(ep);
                }
                return Err(fail(partial, err.error));
            }
        }

        let mut head = match self.read_head_on(lease.conn()) {
            Ok(h) => h,
            Err(err) => return Err(fail(partial, err)),
        };
        partial.current_epoch = head.current_epoch;
        partial.live_epochs.clone_from(&head.live_epochs);

        // Reconcile any committed content-side epoch transitions (`umbel_meta.epochs.state =
        // 'destroyed'` / `'retired'` / `'current'`) into the keyring BEFORE capturing
        // `pre_rotation_explicit`. A replayed destroy waits out the recovery window even when
        // `destroy_before_ms` asks for an early destruction (#3939); until then the keyring entry
        // stays retired and `verified_due_retired_epochs_on` skips it.
        match super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
            auth.as_ref(),
            Some(self.rekey_recovery_cutoff_ms(recovery_days)),
        ) {
            Ok(replayed) => {
                partial.destroyed_epochs.extend(replayed);
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
            }
            Err(err) => return Err(fail(partial, err)),
        }

        // Bind explicit `destroy_before_ms` strictly to epochs already retired BEFORE this call
        // starts any new rotation so an epoch retired by `now_flag` cannot sneak into destruction.
        let pre_rotation_explicit: Option<HashSet<u64>> = match destroy_before_ms {
            Some(explicit) => {
                let verified =
                    match self.verified_due_retired_epochs_on(lease, explicit, None, None) {
                        Ok(v) => v,
                        Err(err) => return Err(fail(partial, err)),
                    };
                Some(verified.into_iter().map(|e| e.epoch).collect())
            }
            None => None,
        };

        let cutoff =
            destroy_before_ms.unwrap_or_else(|| self.rekey_recovery_cutoff_ms(recovery_days));

        // Pre-pass: destroy already-eligible retired epochs before allocating a new epoch.
        {
            let pre_candidates = match self.verified_due_retired_epochs_on(
                lease,
                cutoff,
                pre_rotation_explicit.as_ref(),
                Some(&head),
            ) {
                Ok(v) => v,
                Err(err) => return Err(fail(partial, err)),
            };
            for entry in pre_candidates {
                match self.destroy_epoch_locked(lease, entry.epoch) {
                    Ok(()) => {
                        if !partial.destroyed_epochs.contains(&entry.epoch) {
                            partial.destroyed_epochs.push(entry.epoch);
                        }
                    }
                    Err(StoreError::EpochInUse { .. } | StoreError::EpochMissing { .. }) => {}
                    Err(err) => {
                        partial.uncertain_destroyed_epochs.push(entry.epoch);
                        partial.destruction_completed = false;
                        return Err(fail(partial, err));
                    }
                }
            }
        }

        // Start a new epoch if `now_flag` is set, or if idle and `rotate_hours` has elapsed.
        let next_alloc = if now_flag {
            Some(PeriodAllocation::FreshNext)
        } else if !head.live_epochs.iter().any(|&e| e < head.current_epoch) {
            let entries = match self
                .ctx
                .keyring()
                .backend()
                .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())
            {
                Ok(e) => e,
                Err(err) => return Err(fail(partial, err)),
            };
            let interval_ms = i64::try_from(self.ctx.rotate_hours().max(1))
                .unwrap_or(i64::MAX)
                .saturating_mul(MS_PER_HOUR);
            let now = self.clock.now_ms();
            let overdue = entries
                .iter()
                .find(|e| e.epoch == head.current_epoch)
                .is_some_and(|cur| {
                    now.saturating_sub(cur.switched_at.unwrap_or(cur.created_at)) >= interval_ms
                });
            if overdue {
                let scheduled = self.scheduled_period_id(now);
                let interval_u64 = self.ctx.rotate_hours().max(1).saturating_mul(3_600_000);
                let window_start_ms =
                    i64::try_from(scheduled.saturating_mul(interval_u64)).unwrap_or(i64::MAX);
                Some(PeriodAllocation::ActiveOrNext {
                    scheduled,
                    window_start_ms,
                })
            } else {
                None
            }
        } else {
            None
        };

        if let Some(allocation) = next_alloc {
            let attempted_next = head.current_epoch.saturating_add(1);
            match self.begin_epoch_locked_detailed(lease, allocation) {
                Ok(next) => {
                    partial.allocated_epoch = Some(next);
                    partial.started_epoch = Some(next);
                    head = match self.read_head_on(lease.conn()) {
                        Ok(h) => h,
                        Err(err) => {
                            partial.current_epoch = next;
                            if !partial.live_epochs.contains(&next) {
                                partial.live_epochs.push(next);
                                partial.live_epochs.sort_unstable();
                            }
                            return Err(fail(partial, err));
                        }
                    };
                    partial.current_epoch = head.current_epoch;
                    partial.live_epochs.clone_from(&head.live_epochs);
                }
                Err(alloc_err) => {
                    if alloc_err.allocated {
                        partial.allocated_epoch = Some(attempted_next);
                    }
                    if alloc_err.intent_recorded {
                        partial.intent_epoch = Some(attempted_next);
                    }
                    if alloc_err.metadata_recovered {
                        partial.recovered_epoch = Some(attempted_next);
                    }
                    if let Ok(fresh_head) = self.read_head_on(lease.conn()) {
                        if fresh_head.current_epoch == attempted_next {
                            partial.started_epoch = Some(attempted_next);
                        }
                        partial.current_epoch = fresh_head.current_epoch;
                        partial.live_epochs = fresh_head.live_epochs;
                    }
                    partial.commit_unknown |= alloc_err.commit_unknown;
                    partial.cleanup_failed |= alloc_err.cleanup_failed;
                    if alloc_err.cleanup_failed {
                        partial.orphaned_handle = alloc_err.orphaned_handle;
                        partial.cleanup_error = alloc_err.cleanup_error;
                    }
                    return Err(fail(partial, alloc_err.error));
                }
            }
        }

        // Drain all live older epochs in bounded batches of `MAX_ROTATE_BATCH`.
        if head.live_epochs.iter().any(|&e| e < head.current_epoch) {
            partial.completed = false;
            loop {
                let step = match self.rotate_step_locked_detailed(lease, MAX_ROTATE_BATCH) {
                    Ok(s) => s,
                    Err(step_err) => {
                        if let Some(s) = step_err.committed {
                            partial.batches_run = partial.batches_run.saturating_add(1);
                            partial.rotated_rows =
                                partial.rotated_rows.saturating_add(s.rotated_rows);
                            partial.remaining_rows = Some(s.remaining_rows);
                            partial.completed = s.completed;
                        }
                        if let Some(live) = step_err.committed_live_epochs {
                            partial.live_epochs = live;
                        } else if let Ok(fresh_head) = self.read_head_on(lease.conn()) {
                            partial.current_epoch = fresh_head.current_epoch;
                            partial.live_epochs = fresh_head.live_epochs;
                        }
                        partial.commit_unknown |= step_err.commit_unknown;
                        return Err(fail(partial, step_err.error));
                    }
                };
                partial.batches_run = partial.batches_run.saturating_add(1);
                partial.rotated_rows = partial.rotated_rows.saturating_add(step.rotated_rows);
                partial.remaining_rows = Some(step.remaining_rows);
                partial.completed = step.completed;
                if let Ok(fresh_head) = self.read_head_on(lease.conn()) {
                    partial.current_epoch = fresh_head.current_epoch;
                    partial.live_epochs = fresh_head.live_epochs;
                }
                if step.completed {
                    break;
                }
                if step.rotated_rows == 0 {
                    let head_now_singleton = !partial
                        .live_epochs
                        .iter()
                        .any(|&e| e < partial.current_epoch);
                    if step.remaining_rows > 0 && head_now_singleton {
                        break;
                    }
                    return Err(fail(
                        partial,
                        StoreError::Corrupt(format!(
                            "@state rotation step made zero progress ({} remaining row(s)) without singleton completion for {}",
                            step.remaining_rows,
                            self.ctx.schema().as_str()
                        )),
                    ));
                }
            }
            head = match self.read_head_on(lease.conn()) {
                Ok(h) => h,
                Err(err) => return Err(fail(partial, err)),
            };
            partial.current_epoch = head.current_epoch;
            partial.live_epochs.clone_from(&head.live_epochs);
        } else {
            let is_singleton = head.live_epochs.len() == 1
                && head.live_epochs.first().copied() == Some(head.current_epoch);
            if !is_singleton {
                partial.completed = false;
                return Err(fail(
                    partial,
                    StoreError::Corrupt(format!(
                        "@state head live_epochs {:?} is not singleton [{}] for {}",
                        head.live_epochs,
                        head.current_epoch,
                        self.ctx.schema().as_str()
                    )),
                ));
            }
            let remaining = match self.count_rows_below_epoch_on(lease, head.current_epoch) {
                Ok(r) => r,
                Err(err) => return Err(fail(partial, err)),
            };
            partial.remaining_rows = Some(remaining);
            partial.completed = remaining == 0;
        }

        // Post-rewrap pass: destroy remaining eligible retired epochs.
        let candidates = match self.verified_due_retired_epochs_on(
            lease,
            cutoff,
            pre_rotation_explicit.as_ref(),
            None,
        ) {
            Ok(v) => v,
            Err(err) => return Err(fail(partial, err)),
        };
        for entry in candidates {
            match self.destroy_epoch_locked(lease, entry.epoch) {
                Ok(()) => {
                    if !partial.destroyed_epochs.contains(&entry.epoch) {
                        partial.destroyed_epochs.push(entry.epoch);
                    }
                }
                Err(StoreError::EpochInUse { epoch, rows }) => {
                    partial.epochs_in_use.push((epoch, rows));
                    break;
                }
                Err(StoreError::EpochMissing { .. }) => {}
                Err(err) => {
                    partial.uncertain_destroyed_epochs.push(entry.epoch);
                    return Err(fail(partial, err));
                }
            }
        }

        partial.retired_epochs_kept = match self
            .ctx
            .keyring()
            .backend()
            .list_epochs(self.ctx.backend_id(), self.ctx.schema().as_str())
        {
            Ok(v) => v
                .into_iter()
                .filter(|e| e.state == EpochState::Retired)
                .collect(),
            Err(err) => return Err(fail(partial, err)),
        };

        let left = pre_rotation_explicit.as_ref().map_or(Ok(false), |asked| {
            let (schema, kept) = (self.ctx.schema().as_str(), &partial.retired_epochs_kept);
            explicit_destroy_left_keys(lease, schema, true, asked, kept)
        });
        partial.destruction_completed = match left {
            Ok(left) => partial.epochs_in_use.is_empty() && !left,
            Err(err) => return Err(fail(partial, err)),
        };
        if !partial.completed && partial.epochs_in_use.is_empty() {
            let msg = format!(
                "@state {} still has {} stranded row(s) below current epoch {} on non-live epoch(s); inspect with workspace-doctor",
                self.ctx.schema().as_str(),
                partial.remaining_rows.unwrap_or(0),
                partial.current_epoch,
            );
            return Err(fail(partial, StoreError::Corrupt(msg)));
        }

        Ok(partial)
    }

    /// Detailed variant of [`Self::rotate_step_locked`] that preserves committed batch counters
    /// (when the PG transaction commits before keyring `mark_epoch_retired[_bound]` or post-commit
    /// head reads fail) and marks `commit_unknown = true` when `tx.commit()` fails, so callers
    /// never treat a committed or ambiguous batch as retryable.
    pub(super) fn rotate_step_locked_detailed(
        &self,
        lease: &RotationLease,
        batch_limit: u32,
    ) -> Result<RotateStepResult, RotateStepPartialError> {
        let pre_err = |error: StoreError| RotateStepPartialError {
            committed: None,
            committed_live_epochs: None,
            commit_unknown: false,
            error,
        };
        let auth = if self.ctx.key_namespace().is_none() {
            Some(
                super::authority::advance_and_verify_authority_fence_on(&self.ctx, lease.conn())
                    .map_err(pre_err)?,
            )
        } else {
            None
        };
        let _ = self.ctx.keyring().force_refresh().map_err(pre_err)?;
        let _ = match auth.as_ref() {
            Some(proof) => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_bound_detailed(
                    Some((self.ctx.backend_id(), self.ctx.schema().as_str())),
                    proof,
                )
                .map_err(|e| RotateStepPartialError {
                    committed: None,
                    committed_live_epochs: None,
                    commit_unknown: e.commit_unknown,
                    error: e.error,
                })?,
            None => self
                .ctx
                .keyring()
                .backend()
                .resume_pending_destructions_detailed(Some((
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                )))
                .map_err(|e| RotateStepPartialError {
                    committed: None,
                    committed_live_epochs: None,
                    commit_unknown: e.commit_unknown,
                    error: e.error,
                })?,
        };
        let head = self.read_head_on(lease.conn()).map_err(pre_err)?;
        let _ = super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
            auth.as_ref(),
            None,
        )
        .map_err(pre_err)?;
        let target_epoch = head.current_epoch;

        let mut keys = HashMap::<u64, (EpochKey, LookupKey)>::new();
        for &ep in &head.live_epochs {
            let ek = self.ctx.epoch_key(ep).map_err(pre_err)?;
            let lk = self.ctx.epoch_lookup_key(ep).map_err(pre_err)?;
            keys.insert(ep, (ek, lk));
        }
        if let std::collections::hash_map::Entry::Vacant(e) = keys.entry(target_epoch) {
            let ek = self.ctx.epoch_key(target_epoch).map_err(pre_err)?;
            let lk = self.ctx.epoch_lookup_key(target_epoch).map_err(pre_err)?;
            e.insert((ek, lk));
        }

        let ctx_bg = self.ctx.clone();
        let clock_bg = Arc::clone(&self.clock);
        let commit_attempted = Arc::new(AtomicBool::new(false));
        let commit_flag = Arc::clone(&commit_attempted);
        let tx_res: Result<(u64, u64, Vec<u64>, Vec<u64>), StoreError> =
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
                let mut next_live = head.live_epochs.clone();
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
                        let now = clock_bg.now_ms();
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
                        next_live = vec![target];
                    }
                }
                commit_flag.store(true, Ordering::Release);
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((rewrapped, remaining, retired_epochs, next_live))
            });

        let (rewrapped, remaining, retired, committed_live) = match tx_res {
            Ok(tuple) => tuple,
            Err(error) => {
                return Err(RotateStepPartialError {
                    committed: None,
                    committed_live_epochs: None,
                    commit_unknown: commit_attempted.load(Ordering::Acquire),
                    error,
                });
            }
        };

        let still_old_committed = committed_live.iter().any(|&e| e < target_epoch);
        let committed_step = RotateStepResult {
            rotated_rows: rewrapped,
            remaining_rows: remaining,
            completed: remaining == 0 && !still_old_committed,
        };

        for old_ep in retired {
            let kr_res = match auth.as_ref() {
                Some(proof) => self.ctx.keyring().mark_epoch_retired_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    old_ep,
                    proof,
                ),
                None => self.ctx.keyring().backend().mark_epoch_retired(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    old_ep,
                ),
            };
            if let Err(error) = kr_res {
                return Err(RotateStepPartialError {
                    committed: Some(committed_step),
                    committed_live_epochs: Some(committed_live),
                    commit_unknown: false,
                    error,
                });
            }
        }

        let still_old = match self.read_head_on(lease.conn()) {
            Ok(h) => h.live_epochs.iter().any(|&e| e < target_epoch),
            Err(error) => {
                return Err(RotateStepPartialError {
                    committed: Some(committed_step),
                    committed_live_epochs: Some(committed_live),
                    commit_unknown: false,
                    error,
                });
            }
        };

        Ok(RotateStepResult {
            rotated_rows: rewrapped,
            remaining_rows: remaining,
            completed: remaining == 0 && !still_old,
        })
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
        fn import_extended_long_lived(
            &self,
            _: &str,
            _: &[u8],
            _: Option<(&str, &str, Option<&crate::keyring::StateAuthorityProof>)>,
        ) -> Result<(), StoreError> {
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
