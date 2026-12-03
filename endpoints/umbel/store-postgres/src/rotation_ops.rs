//! Operational rotation & destruction helpers on [`PgKeyAdmin`] for `umbel serve`'s background
//! scheduler and the operator `store-rekey` command (phase 6 specification, section 4.7).

use std::sync::{Condvar, Mutex};
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store::admin::{KeyEpochStatus, RotateStepResult};

use crate::clock::{MS_PER_DAY, MS_PER_HOUR};
use crate::connect::{PgDedicatedConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{EpochEntryMeta, EpochState, PeriodAllocation};
use crate::rotation::{MAX_ROTATE_BATCH, PgKeyAdmin};
use crate::schema::SchemaName;
use crate::tx::{AdvisoryNamespace, HeadRow, TxAccess, advisory_lock_key, begin_read_tx};

/// Session-level advisory lock held on a dedicated connection outside the pool for one space's
/// epoch rotation or destruction (section 4.7, I15).
pub struct RotationLease {
    conn: PgDedicatedConnection,
    key: (i32, i32),
}

impl RotationLease {
    /// Acquire the space's rotation lease on a dedicated connection (respecting `lock_timeout`).
    ///
    /// # Errors
    /// [`StoreError::Busy`] if another instance holds the lease past `lock_timeout`;
    /// [`StoreError::Unavailable`] on connection error.
    pub fn acquire(pool: &PgPool, schema: &SchemaName) -> Result<Self, StoreError> {
        let conn = pool.connect_dedicated()?;
        let key = advisory_lock_key(AdvisoryNamespace::RotationLease, schema.as_str());
        let (k1, k2) = key;
        conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;
        Ok(Self { conn, key })
    }

    /// Try to acquire the rotation lease without waiting; returns [`StoreError::Busy`]
    /// immediately if another instance holds it.
    ///
    /// # Errors
    /// [`StoreError::Busy`] / [`StoreError::Unavailable`].
    pub fn try_acquire(pool: &PgPool, schema: &SchemaName) -> Result<Self, StoreError> {
        let conn = pool.connect_dedicated()?;
        let key = advisory_lock_key(AdvisoryNamespace::RotationLease, schema.as_str());
        let (k1, k2) = key;
        let acquired = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let got: bool = client
                .query_one(
                    "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            Ok(got)
        })?;
        if !acquired {
            return Err(StoreError::Busy);
        }
        Ok(Self { conn, key })
    }

    /// Underlying dedicated connection holding the lease.
    pub(crate) fn conn(&self) -> &PgDedicatedConnection {
        &self.conn
    }

    /// Explicitly unlock the session advisory lock and drop the dedicated connection.
    pub fn release(self) {
        let (k1, k2) = self.key;
        let _ = self.conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let _ = client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                .await;
            Ok(())
        });
    }
}

/// Shared session-level advisory lock on a dedicated connection that coordinates active archive
/// exports against exclusive `retire()` calls across processes (phase 6 specification, section
/// 6.3).
pub(crate) struct SharedExportLease {
    conn: PgDedicatedConnection,
    key: (i32, i32),
}

impl SharedExportLease {
    pub(crate) fn acquire(pool: &PgPool, schema: &SchemaName) -> Result<Self, StoreError> {
        let conn = pool.connect_dedicated()?;
        let key = advisory_lock_key(AdvisoryNamespace::RotationLease, schema.as_str());
        let (k1, k2) = key;
        conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            client
                .query_one(
                    "SELECT pg_catalog.pg_advisory_lock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;
        Ok(Self { conn, key })
    }

    pub(crate) fn conn(&self) -> &PgDedicatedConnection {
        &self.conn
    }

    /// Verify the dedicated session holding the shared advisory lock is still alive on PostgreSQL.
    ///
    /// If the session closed or was terminated while a slow sink paused, PostgreSQL already
    /// released the session-level shared advisory lock, so callers must fail closed before
    /// delivering further decrypted items.
    pub(crate) fn verify_alive(&self) -> Result<(), StoreError> {
        self.conn.with_client(|client_mutex| async move {
            let client = client_mutex.lock().await;
            if client.is_closed() {
                return Err(StoreError::Unavailable { retryable: true });
            }
            client
                .simple_query("SELECT 1")
                .await
                .map_err(|_| StoreError::Unavailable { retryable: true })?;
            Ok(())
        })
    }
}

impl Drop for SharedExportLease {
    fn drop(&mut self) {
        let (k1, k2) = self.key;
        let _ = self.conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let _ = client
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await;
            Ok(())
        });
    }
}

/// Outcome of one non-blocking background maintenance cycle for a single space (`serve`
/// scheduler, section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaintenanceOutcome {
    /// New epoch started during this cycle, if an epoch was due.
    pub started_epoch: Option<u64>,
    /// Current active write epoch at the end of the cycle.
    pub current_epoch: u64,
    /// Number of rewrap batches executed (each targets `MAX_ROTATE_BATCH = 256` rows; the first
    /// indivisible multi-row memory or record-lane unit in a batch may exceed 256 rows so forward
    /// progress is guaranteed).
    pub batches_run: u32,
    /// Total rows rewrapped across all batches in this cycle.
    pub rotated_rows: u64,
    /// Rows still below `current_epoch` after the last executed rewrap batch, or `None` when no
    /// rewrap batch ran in this cycle (for example, when no rotation is in progress or shutdown
    /// stopped the cycle before the first batch).
    pub remaining_rows: Option<u64>,
    /// Retired epochs past `recovery_days` destroyed in this cycle (with period keys destroyed
    /// once no other live epoch shares the period).
    pub destroyed_epochs: Vec<u64>,
    /// Retired epochs past `recovery_days` whose destruction was refused with `EpochInUse`.
    pub epochs_in_use: Vec<(u64, u64)>,
    /// True if the space was frozen or retired and therefore skipped.
    pub skipped_frozen_or_retired: bool,
    /// True if shutdown interrupted the cycle early between batches or destructions.
    pub stopped_early: bool,
    /// True iff a PostgreSQL `COMMIT` acknowledgement was lost and `pg_xact_status` could not
    /// resolve whether the transaction committed or aborted.
    pub commit_unknown: bool,
    /// True iff a rolled-back or aborted keyring transaction failed to destroy a newly created HSM
    /// period key handle.
    pub cleanup_failed: bool,
    /// Orphaned HSM period key handle left active when `cleanup_failed` is `true`.
    pub orphaned_handle: Option<String>,
    /// Diagnostic detail for the secondary HSM cleanup failure when `cleanup_failed` is `true`.
    pub cleanup_error: Option<String>,
}

/// Error returned by [`PgKeyAdmin::try_run_maintenance_cycle_detailed`], preserving any epochs
/// destroyed or batches completed before an error stopped the cycle.
#[derive(Debug)]
pub struct MaintenanceCycleError {
    /// Partial progress completed before `error` occurred.
    pub partial: Box<MaintenanceOutcome>,
    /// True iff `RotationLease::try_acquire` returned `Busy` before any work ran (as distinct
    /// from a mid-cycle `StoreError::Busy` row-lock timeout after partial progress).
    pub lease_contended: bool,
    /// Underlying database or keyring error.
    pub error: StoreError,
}

/// Outcome of an operator `store-rekey` pass for one PostgreSQL space (section 4.7).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RekeySpaceOutcome {
    /// Epoch key freshly published in the keyring during this call even if switching
    /// `<schema>.head` subsequently failed before commit.
    pub allocated_epoch: Option<u64>,
    /// `files` epoch whose `PendingCreate` creation intent was persisted in `state.json` before
    /// failing prior to key-file publication.
    pub intent_epoch: Option<u64>,
    /// Pre-existing `files` epoch whose `PendingCreate` metadata was durably promoted to `Created`
    /// during this call without publishing new key material.
    pub recovered_epoch: Option<u64>,
    /// New epoch started during this call, if `now` or a due interval triggered one.
    pub started_epoch: Option<u64>,
    /// Current active write epoch after rekeying.
    pub current_epoch: u64,
    /// Live epochs on `<schema>.head` after rekeying.
    pub live_epochs: Vec<u64>,
    /// Number of rewrap batches executed.
    pub batches_run: u32,
    /// Total rows rewrapped onto `current_epoch`.
    pub rotated_rows: u64,
    /// Remaining rows below `current_epoch` (`Some(0)` when completed, or `None` when the command
    /// returned before measuring remaining rows, such as an error after epoch switch before batch 0).
    pub remaining_rows: Option<u64>,
    /// Whether all rows reached `current_epoch` and old epochs were retired.
    pub completed: bool,
    /// Whether the post-rotation destruction phase (candidate lookup, due destructions, and final
    /// retired-epoch inventory) finished without error or `EpochInUse` refusal.
    pub destruction_completed: bool,
    /// Retired epochs whose destruction committed before the command returned or failed.
    pub destroyed_epochs: Vec<u64>,
    /// Retired epochs refused with `EpochInUse` during destruction.
    pub epochs_in_use: Vec<(u64, u64)>,
    /// Retired epochs whose destruction encountered an error with an uncertain commit outcome
    /// (e.g. key-service or transport failure mid-deletion).
    pub uncertain_destroyed_epochs: Vec<u64>,
    /// True iff a PostgreSQL epoch-switch, rewrap-batch, period-allocation, epoch-destruction, or
    /// period-finalization `COMMIT` acknowledgement failed and `pg_xact_status` could not resolve
    /// whether it committed or aborted.
    pub commit_unknown: bool,
    /// True iff a rolled-back or definitively aborted PostgreSQL keyring transaction failed to
    /// destroy a newly created HSM period key handle, leaving an orphaned handle in the key service.
    pub cleanup_failed: bool,
    /// Orphaned HSM period key handle left active when `cleanup_failed` is `true`.
    pub orphaned_handle: Option<String>,
    /// Diagnostic detail for the secondary HSM cleanup failure when `cleanup_failed` is `true`.
    pub cleanup_error: Option<String>,
    /// Retired epochs still kept in the keyring after this call (within `recovery_days`).
    pub retired_epochs_kept: Vec<EpochEntryMeta>,
}

/// Error returned by [`PgKeyAdmin::rekey_on_demand`], preserving every committed mutation (and any
/// epoch whose destruction outcome is uncertain) alongside the underlying [`StoreError`].
#[derive(Debug)]
pub struct RekeySpaceError {
    /// Committed progress and uncertain deletions recorded before the error occurred.
    pub partial: Box<RekeySpaceOutcome>,
    /// Underlying error that stopped the rekey pass.
    pub error: StoreError,
}

impl std::fmt::Display for RekeySpaceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.error)
    }
}

impl std::error::Error for RekeySpaceError {}

fn is_stopped(stop: Option<&(Mutex<bool>, Condvar)>) -> bool {
    let Some((lock, _)) = stop else {
        return false;
    };
    *lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn wait_interruptible(pause: Duration, stop: Option<&(Mutex<bool>, Condvar)>) -> bool {
    if pause.is_zero() {
        return is_stopped(stop);
    }
    let Some((lock, cvar)) = stop else {
        std::thread::sleep(pause);
        return false;
    };
    let guard = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if *guard {
        return true;
    }
    let (guard, _) = cvar
        .wait_timeout(guard, pause)
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard
}

impl PgKeyAdmin {
    /// Read the timestamp (Unix ms) when `current_epoch` started in `umbel_meta.epochs`.
    fn current_epoch_meta_started_at_on(
        &self,
        lease: &RotationLease,
        current_epoch: u64,
    ) -> Result<Option<i64>, StoreError> {
        let schema = self.schema.clone();
        let ep_i64 = i64::try_from(current_epoch)
            .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let s = schema.as_str();
            let row = tx
                .query_opt(
                    "SELECT created_at, switched_at FROM umbel_meta.epochs \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                       AND epoch OPERATOR(pg_catalog.=) $2",
                    &[&s, &ep_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(row.map(|r| {
                let created: i64 = r.get(0);
                let switched: Option<i64> = r.get(1);
                switched.unwrap_or(created)
            }))
        })
    }

    /// Return `(started_at_ms, period_id)` for `current_epoch`, taking the earlier of the
    /// content-side `umbel_meta.epochs` timestamp and the keyring timestamp so neither runtime
    /// role can postpone scheduled rotation on forced-period epochs by pushing timestamps forward.
    fn current_epoch_due_info_on(
        &self,
        lease: &RotationLease,
        current_epoch: u64,
    ) -> Result<(Option<i64>, Option<u64>), StoreError> {
        let meta_ts = self.current_epoch_meta_started_at_on(lease, current_epoch)?;
        let kr_entry = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())?
            .into_iter()
            .find(|e| e.epoch == current_epoch);
        let kr_ts = kr_entry
            .as_ref()
            .map(|e| e.switched_at.unwrap_or(e.created_at));
        let started_at = match (meta_ts, kr_ts) {
            (Some(m), Some(k)) => Some(m.min(k)),
            (m, k) => m.or(k),
        };
        Ok((started_at, kr_entry.map(|e| e.period_id)))
    }

    fn is_epoch_due(&self, started_at_ms: Option<i64>, current_period_id: Option<u64>) -> bool {
        let interval_ms = i64::try_from(self.rotate_hours.max(1))
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_HOUR);
        let now = self.now_ms();
        if started_at_ms.is_some_and(|started| now.saturating_sub(started) >= interval_ms) {
            return true;
        }
        // Scheduled period buckets (`< FORCED_PERIOD_BASE`) are shared across all spaces on the
        // same backend instance. Rotate every space still on a scheduled bucket once that bucket's
        // common deadline `(period_id + 1) * interval_ms` has passed so staggered space starts
        // never extend a shared period key past the earliest space's §4.7 erasure horizon.
        if let Some(pid) = current_period_id
            && pid < crate::keyring::FORCED_PERIOD_BASE
        {
            let interval_u64 = self.rotate_hours.max(1).saturating_mul(3_600_000);
            let now_u64 = u64::try_from(now).unwrap_or(0);
            let bucket_end = pid.saturating_add(1).saturating_mul(interval_u64);
            if now_u64 >= bucket_end {
                return true;
            }
        }
        false
    }

    /// Pure cross-check of keyring retired epochs against committed content-side
    /// `umbel_meta.epochs.retired_at`:
    /// - Rejects missing/NULL content retirement rows or NULL keyring `retired_at` with
    ///   [`StoreError::Corrupt`].
    /// - Requires BOTH committed content-side `meta_ts` AND keyring `kr_ts` to have reached
    ///   `cutoff` (conservatively governed by `meta_ts.max(kr_ts)`), preventing either runtime
    ///   role alone from shortening the recovery window while still allowing legacy base-written
    ///   pairs (`kr_ts < meta_ts` or `kr_ts > meta_ts`) to recover once both age past `cutoff`.
    fn filter_verified_retired_epochs(
        &self,
        entries: Vec<EpochEntryMeta>,
        meta_retired: &std::collections::HashMap<u64, Option<i64>>,
        cutoff: i64,
        allowed: Option<&std::collections::HashSet<u64>>,
        exclude_head: Option<&crate::tx::HeadRow>,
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
                        self.schema.as_str()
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
                        self.schema.as_str()
                    )));
                }
                continue;
            };
            let Some(kr_ts) = entry.retired_at else {
                return Err(StoreError::Corrupt(format!(
                    "epoch {} keyring retired_at is NULL while umbel_meta.epochs retired_at is \
                     {meta_ts} for `{}`",
                    entry.epoch,
                    self.schema.as_str()
                )));
            };
            // Require BOTH committed content-side `meta_ts` AND keyring `kr_ts` to have reached
            // `cutoff` (conservatively governed by `meta_ts.max(kr_ts)`), so neither runtime role
            // alone can shorten the recovery window by backdating its own `retired_at` column AND
            // any legacy base-written `kr_ts < meta_ts` pair from slower-clock replay on `main`
            // recovers cleanly once both timestamps age past the recovery window.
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
        allowed: Option<&std::collections::HashSet<u64>>,
        exclude_head: Option<&crate::tx::HeadRow>,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        let schema = self.schema.clone();
        let meta_retired: std::collections::HashMap<u64, Option<i64>> =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                let s = schema.as_str();
                let rows = tx
                    .query(
                        "SELECT epoch, retired_at FROM umbel_meta.epochs \
                         WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                           AND state OPERATOR(pg_catalog.=) 'retired'",
                        &[&s],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut map = std::collections::HashMap::with_capacity(rows.len());
                for r in rows {
                    let ep_i64: i64 = r.get(0);
                    let ep = u64::try_from(ep_i64).map_err(|_| {
                        StoreError::Corrupt(format!("negative epoch {ep_i64} in umbel_meta.epochs"))
                    })?;
                    let retired_at: Option<i64> = r.get(1);
                    map.insert(ep, retired_at);
                }
                Ok(map)
            })?;

        let entries = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())?;
        self.filter_verified_retired_epochs(entries, &meta_retired, cutoff, allowed, exclude_head)
    }

    fn destroy_due_retired_epochs_locked(
        &self,
        lease: &RotationLease,
        recovery_days: u64,
        stop: Option<&(Mutex<bool>, Condvar)>,
        out: &mut MaintenanceOutcome,
    ) -> Result<(), MaintenanceCycleError> {
        let window_ms = i64::try_from(recovery_days.max(1))
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_DAY);
        let cutoff = self.now_ms().saturating_sub(window_ms);
        let retired_due = self
            .verified_due_retired_epochs_on(lease, cutoff, None, None)
            .map_err(|error| MaintenanceCycleError {
                partial: Box::new(out.clone()),
                lease_contended: false,
                error,
            })?;

        for entry in retired_due {
            if is_stopped(stop) {
                out.stopped_early = true;
                return Ok(());
            }
            if out.epochs_in_use.iter().any(|(ep, _)| *ep == entry.epoch) {
                continue;
            }
            match self.destroy_epoch_locked_detailed(lease, entry.epoch) {
                Ok(()) => {
                    if !out.destroyed_epochs.contains(&entry.epoch) {
                        out.destroyed_epochs.push(entry.epoch);
                    }
                }
                Err(err) if matches!(err.error, StoreError::EpochInUse { .. }) => {
                    if let StoreError::EpochInUse { epoch, rows } = err.error {
                        out.epochs_in_use.push((epoch, rows));
                    }
                }
                Err(err) if matches!(err.error, StoreError::EpochMissing { .. }) => {}
                Err(err)
                    if matches!(err.error, StoreError::Frozen | StoreError::Retired { .. }) =>
                {
                    out.skipped_frozen_or_retired = true;
                    return Ok(());
                }
                Err(err) => {
                    out.commit_unknown |= err.commit_unknown;
                    return Err(MaintenanceCycleError {
                        partial: Box::new(out.clone()),
                        lease_contended: false,
                        error: err.error,
                    });
                }
            }
        }
        Ok(())
    }

    /// Read-only list of retired epochs whose committed content and keyring `retired_at <= cutoff_ms`
    /// (used by `store-rekey`'s unconfirmed `--destroy-before` safety preview so preview and
    /// confirmed runs agree).
    ///
    /// Reads the keyring snapshot FIRST and `umbel_meta.epochs` SECOND: because rotation always
    /// commits `umbel_meta.epochs` before updating the keyring, any epoch already `Retired` in the
    /// keyring snapshot is guaranteed to have a committed `umbel_meta.epochs` row (`'retired'`, or
    /// `'destroyed'` if concurrently destroyed, which is skipped).
    ///
    /// # Errors
    /// Keyring, database, or [`StoreError::Corrupt`] on inconsistent retirement timestamps.
    pub fn list_retired_before(&self, cutoff_ms: i64) -> Result<Vec<EpochEntryMeta>, StoreError> {
        umbel_store::blocking::check()?;
        let entries = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())?;
        let pool = self.content_pool.inner().clone();
        let schema = self.schema.clone();
        let (meta_retired, meta_destroyed): (
            std::collections::HashMap<u64, Option<i64>>,
            std::collections::HashSet<u64>,
        ) = self.content_pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let s = schema.as_str();
            let rows = tx
                .query(
                    "SELECT epoch, state, retired_at FROM umbel_meta.epochs \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                       AND state IN ('retired', 'destroyed')",
                    &[&s],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut retired_map = std::collections::HashMap::with_capacity(rows.len());
            let mut destroyed_set = std::collections::HashSet::new();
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
        })?;
        let surviving: Vec<EpochEntryMeta> = entries
            .into_iter()
            .filter(|e| !meta_destroyed.contains(&e.epoch))
            .collect();
        self.filter_verified_retired_epochs(surviving, &meta_retired, cutoff_ms, None, None)
    }

    /// Execute one non-blocking background maintenance cycle for this space under
    /// [`RotationLease::try_acquire`] (`umbel serve` scheduler, section 4.7).
    ///
    /// Returns [`StoreError::Busy`] immediately if another instance or `store-rekey` holds this
    /// space's rotation lease.
    ///
    /// # Errors
    /// [`StoreError::Busy`] if contended; database or keyring errors.
    pub fn try_run_maintenance_cycle(
        &self,
        recovery_days: u64,
        max_batches: u32,
        batch_pause: Duration,
        stop: Option<&(Mutex<bool>, Condvar)>,
    ) -> Result<MaintenanceOutcome, StoreError> {
        self.try_run_maintenance_cycle_detailed(recovery_days, max_batches, batch_pause, stop)
            .map_err(|e| e.error)
    }

    /// Like [`Self::try_run_maintenance_cycle`], returning [`MaintenanceCycleError`] on failure so
    /// callers can account for epochs destroyed or batches run before the failure.
    ///
    /// # Errors
    /// [`MaintenanceCycleError`].
    pub fn try_run_maintenance_cycle_detailed(
        &self,
        recovery_days: u64,
        max_batches: u32,
        batch_pause: Duration,
        stop: Option<&(Mutex<bool>, Condvar)>,
    ) -> Result<MaintenanceOutcome, MaintenanceCycleError> {
        self.try_run_maintenance_cycle_with_allocation(
            recovery_days,
            max_batches,
            batch_pause,
            stop,
            true,
        )
    }

    /// Like [`Self::try_run_maintenance_cycle_detailed`], allowing callers (such as the rotation
    /// scheduler after an orphaned HSM handle cleanup failure) to suspend fresh epoch allocation
    /// while still draining in-progress rotations and eligible destructions.
    ///
    /// # Errors
    /// [`MaintenanceCycleError`].
    pub fn try_run_maintenance_cycle_with_allocation(
        &self,
        recovery_days: u64,
        max_batches: u32,
        batch_pause: Duration,
        stop: Option<&(Mutex<bool>, Condvar)>,
        allow_fresh_allocation: bool,
    ) -> Result<MaintenanceOutcome, MaintenanceCycleError> {
        let empty_err = |lease_contended, error| MaintenanceCycleError {
            partial: Box::new(MaintenanceOutcome {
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
            }),
            lease_contended,
            error,
        };
        umbel_store::blocking::check().map_err(|e| empty_err(false, e))?;
        let lease = RotationLease::try_acquire(&self.content_pool, &self.schema)
            .map_err(|e| empty_err(matches!(e, StoreError::Busy), e))?;
        let res = self.maintenance_cycle_locked(
            &lease,
            recovery_days,
            max_batches.max(1),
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
        let mut out = MaintenanceOutcome {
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
        };
        if is_stopped(stop) {
            out.stopped_early = true;
            return Ok(out);
        }

        let _ = self
            .keyring
            .force_refresh()
            .map_err(|error| MaintenanceCycleError {
                partial: Box::new(out.clone()),
                lease_contended: false,
                error,
            })?;
        match self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
        {
            Ok(resumed) => {
                for (b, s, ep) in resumed {
                    if b == self.backend_id && s == self.schema.as_str() {
                        out.destroyed_epochs.push(ep);
                    }
                }
                out.destroyed_epochs.sort_unstable();
                out.destroyed_epochs.dedup();
            }
            Err(err) => {
                for (b, s, ep) in err.completed_epochs {
                    if b == self.backend_id && s == self.schema.as_str() {
                        out.destroyed_epochs.push(ep);
                    }
                }
                out.destroyed_epochs.sort_unstable();
                out.destroyed_epochs.dedup();
                out.commit_unknown |= err.commit_unknown;
                if !out.destroyed_epochs.is_empty() {
                    tracing::info!(
                        target: "umbel::rotation",
                        backend = %self.backend_id,
                        schema = %self.schema.as_str(),
                        destroyed = ?out.destroyed_epochs,
                        "completed pending epoch destruction(s) before recovery error"
                    );
                }
                return Err(MaintenanceCycleError {
                    partial: Box::new(out),
                    lease_contended: false,
                    error: err.error,
                });
            }
        }

        let head = self
            .read_head_on(lease.conn())
            .map_err(|error| MaintenanceCycleError {
                partial: Box::new(out.clone()),
                lease_contended: false,
                error,
            })?;
        out.current_epoch = head.current_epoch;
        if head.retired_move_id.is_some() || head.frozen_move_id.is_some() {
            out.skipped_frozen_or_retired = true;
            return Ok(out);
        }
        match self.reconcile_keyring_epochs_from_meta_detailed(lease.conn(), head.current_epoch) {
            Ok(replayed) => {
                out.destroyed_epochs.extend(replayed);
                out.destroyed_epochs.sort_unstable();
                out.destroyed_epochs.dedup();
            }
            Err(err) => {
                out.destroyed_epochs.extend(err.replayed_destroyed);
                out.destroyed_epochs.sort_unstable();
                out.destroyed_epochs.dedup();
                out.commit_unknown |= err.commit_unknown;
                if !out.destroyed_epochs.is_empty() {
                    tracing::info!(
                        target: "umbel::rotation",
                        backend = %self.backend_id,
                        schema = %self.schema.as_str(),
                        destroyed = ?out.destroyed_epochs,
                        "replayed metadata epoch destruction(s) before reconciliation error"
                    );
                }
                return Err(MaintenanceCycleError {
                    partial: Box::new(out),
                    lease_contended: false,
                    error: err.error,
                });
            }
        }

        // 1. Destroy already-retired epochs past `recovery_days` BEFORE allocating a new epoch so
        //    reclaiming expired entries shrinks `FilesKeyring` `state.json` first if it is near
        //    `MAX_STATE_JSON_BYTES`.
        self.destroy_due_retired_epochs_locked(lease, recovery_days, stop, &mut out)?;
        if out.stopped_early || out.skipped_frozen_or_retired {
            return Ok(out);
        }

        // 2. Start a new epoch if due (and no older rotation is still unfinished, and fresh
        //    allocation has not been suspended due to an unresolved orphaned HSM handle).
        let mut in_progress = head.live_epochs.iter().any(|&e| e < head.current_epoch);
        if !in_progress && allow_fresh_allocation {
            let (started_at, period_id) = self
                .current_epoch_due_info_on(lease, head.current_epoch)
                .map_err(|error| MaintenanceCycleError {
                    partial: Box::new(out.clone()),
                    lease_contended: false,
                    error,
                })?;
            if self.is_epoch_due(started_at, period_id) {
                let allocation = self.scheduled_period_allocation(self.now_ms());
                match self.begin_epoch_locked_detailed(lease, allocation) {
                    Ok(outcome) => {
                        out.started_epoch = Some(outcome.started_epoch);
                        out.current_epoch = outcome.started_epoch;
                        in_progress = true;
                    }
                    Err(beg_err) => {
                        if let Some(ep) = beg_err.committed_epoch {
                            out.started_epoch = Some(ep);
                            out.current_epoch = ep;
                        }
                        out.commit_unknown |= beg_err.commit_unknown;
                        out.cleanup_failed |= beg_err.cleanup_failed;
                        if beg_err.cleanup_failed {
                            out.orphaned_handle = beg_err.orphaned_handle;
                            out.cleanup_error = beg_err.cleanup_error;
                        }
                        return Err(MaintenanceCycleError {
                            partial: Box::new(out),
                            lease_contended: false,
                            error: beg_err.error,
                        });
                    }
                }
            }
        }

        // 2. Rewrap in bounded batches of at most 256 rows, checking shutdown between batches.
        if in_progress {
            for batch_idx in 0..max_batches {
                if is_stopped(stop) {
                    out.stopped_early = true;
                    return Ok(out);
                }
                match self.rotate_step_locked_detailed(lease, MAX_ROTATE_BATCH) {
                    Ok((step, _live)) => {
                        out.batches_run += 1;
                        out.rotated_rows = out.rotated_rows.saturating_add(step.rotated_rows);
                        out.remaining_rows = Some(step.remaining_rows);
                        if step.completed {
                            break;
                        }
                        if step.rotated_rows == 0 {
                            return Err(MaintenanceCycleError {
                                partial: Box::new(out),
                                lease_contended: false,
                                error: StoreError::Corrupt(format!(
                                    "maintenance rotation stalled with {} row(s) remaining below current epoch for {}",
                                    step.remaining_rows,
                                    self.schema.as_str()
                                )),
                            });
                        }
                    }
                    Err(step_err) => {
                        if let Some(step) = step_err.committed {
                            out.batches_run += 1;
                            out.rotated_rows = out.rotated_rows.saturating_add(step.rotated_rows);
                            out.remaining_rows = Some(step.remaining_rows);
                        }
                        out.commit_unknown |= step_err.commit_unknown;
                        return Err(MaintenanceCycleError {
                            partial: Box::new(out),
                            lease_contended: false,
                            error: step_err.error,
                        });
                    }
                }
                if batch_idx + 1 < max_batches && wait_interruptible(batch_pause, stop) {
                    out.stopped_early = true;
                    return Ok(out);
                }
            }
        }

        // 4. Destroy any retired epochs now past `recovery_days` (with `EpochInUse` checks).
        self.destroy_due_retired_epochs_locked(lease, recovery_days, stop, &mut out)?;

        Ok(out)
    }

    /// Execute an on-demand operator `store-rekey` pass for this space under
    /// [`RotationLease::acquire`] (section 4.7).
    ///
    /// - When `now_flag` is `true`, starts a new epoch immediately under [`PeriodAllocation::FreshNext`].
    /// - Otherwise starts a new epoch only if `rotate_hours` has elapsed since `current_epoch`.
    /// - Rewraps every remaining row onto `current_epoch` in bounded 256-row batches and retires
    ///   old epochs.
    /// - Destroys retired epochs according to `destroy_before_ms` (explicit operator cutoff, when
    ///   `Some`), or retired epochs already past `recovery_days` when `destroy_before_ms` is `None`.
    ///
    /// # Errors
    /// [`StoreError::Busy`] / [`StoreError::Frozen`] / [`StoreError::Retired`] / database or
    /// keyring errors.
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
        let lease = RotationLease::acquire(&self.content_pool, &self.schema).map_err(map_early)?;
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

        if let Err(err) = self.keyring.force_refresh() {
            return Err(fail(partial, err));
        }
        match self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
        {
            Ok(resumed) => {
                for (b, s, ep) in resumed {
                    if b == self.backend_id && s == self.schema.as_str() {
                        partial.destroyed_epochs.push(ep);
                    }
                }
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
            }
            Err(err) => {
                for (b, s, ep) in err.completed_epochs {
                    if b == self.backend_id && s == self.schema.as_str() {
                        partial.destroyed_epochs.push(ep);
                    }
                }
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
                partial.commit_unknown |= err.commit_unknown;
                if let Some((b, s, ep)) = err.failed_epoch
                    && b == self.backend_id
                    && s == self.schema.as_str()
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
        if head.retired_move_id.is_some() {
            return Err(fail(
                partial,
                StoreError::Retired {
                    to: head.retired_target,
                },
            ));
        }
        if head.frozen_move_id.is_some() {
            return Err(fail(partial, StoreError::Frozen));
        }
        match self.reconcile_keyring_epochs_from_meta_detailed(lease.conn(), head.current_epoch) {
            Ok(replayed) => {
                partial.destroyed_epochs.extend(replayed);
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
            }
            Err(err) => {
                partial.destroyed_epochs.extend(err.replayed_destroyed);
                partial.destroyed_epochs.sort_unstable();
                partial.destroyed_epochs.dedup();
                partial.commit_unknown |= err.commit_unknown;
                if let Some(ep) = err.uncertain_epoch {
                    partial.uncertain_destroyed_epochs.push(ep);
                }
                return Err(fail(partial, err.error));
            }
        }

        // When explicit `destroy_before_ms` is requested, bind destruction strictly to epochs that
        // were ALREADY retired at `<= explicit` (verified against `umbel_meta.epochs.retired_at`)
        // BEFORE this command starts or drains any new rotation, so an epoch retired by `now_flag`
        // during this call can never sneak into the confirmed destruction set.
        let pre_rotation_explicit: Option<std::collections::HashSet<u64>> = match destroy_before_ms
        {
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

        // Determine the destruction cutoff upfront so we can reclaim already-expired retired
        // entries BEFORE allocating a new epoch (preventing `FilesKeyring` `MAX_STATE_JSON_BYTES`
        // `TooLarge` from blocking cleanup permanently while preserving the exact confirmed
        // `pre_rotation_explicit` boundary).
        let window_ms = i64::try_from(recovery_days.max(1))
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_DAY);
        let window_cutoff = self.now_ms().saturating_sub(window_ms);
        let cutoff = match destroy_before_ms {
            Some(explicit) => explicit,
            None => window_cutoff,
        };

        // Pre-pass: destroy already-eligible retired epochs (not in `head.live_epochs` or
        // `head.current_epoch`, verified against `umbel_meta.epochs.retired_at`) before allocating
        // a new epoch. Any `EpochInUse` is deferred to the post-rewrap pass below so rewrap gets a
        // chance to drain rows first.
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
                match self.destroy_epoch_locked_detailed(lease, entry.epoch) {
                    Ok(()) => partial.destroyed_epochs.push(entry.epoch),
                    Err(err)
                        if matches!(
                            err.error,
                            StoreError::EpochInUse { .. } | StoreError::EpochMissing { .. }
                        ) => {}
                    Err(err)
                        if matches!(err.error, StoreError::Frozen | StoreError::Retired { .. }) =>
                    {
                        partial.destruction_completed = false;
                        return Err(fail(partial, err.error));
                    }
                    Err(err) => {
                        partial.commit_unknown |= err.commit_unknown;
                        if err.destroy_attempted {
                            partial.uncertain_destroyed_epochs.push(entry.epoch);
                        }
                        partial.destruction_completed = false;
                        return Err(fail(partial, err.error));
                    }
                }
            }
        }

        let record_committed_head =
            |partial: &mut RekeySpaceOutcome, lease: &RotationLease, next: u64| {
                partial.started_epoch = Some(next);
                if let Ok(fresh_head) = self.read_head_on(lease.conn()) {
                    partial.current_epoch = fresh_head.current_epoch;
                    partial.live_epochs = fresh_head.live_epochs;
                } else {
                    partial.current_epoch = next;
                    if !partial.live_epochs.contains(&next) {
                        partial.live_epochs.push(next);
                        partial.live_epochs.sort_unstable();
                    }
                }
            };

        if now_flag {
            let outcome = match self.begin_epoch_locked_detailed(lease, PeriodAllocation::FreshNext)
            {
                Ok(o) => o,
                Err(err) => {
                    if let Some(ep) = err.allocated_epoch {
                        partial.allocated_epoch = Some(ep);
                    }
                    if let Some(ep) = err.intent_epoch {
                        partial.intent_epoch = Some(ep);
                    }
                    if let Some(ep) = err.recovered_epoch {
                        partial.recovered_epoch = Some(ep);
                    }
                    if let Some(ep) = err.committed_epoch {
                        record_committed_head(&mut partial, lease, ep);
                    }
                    if err.commit_unknown {
                        partial.commit_unknown = true;
                    }
                    if err.cleanup_failed {
                        partial.cleanup_failed = true;
                        partial.orphaned_handle = err.orphaned_handle;
                        partial.cleanup_error = err.cleanup_error;
                    }
                    return Err(fail(partial, err.error));
                }
            };
            let next = outcome.started_epoch;
            partial.allocated_epoch = outcome.allocated_epoch;
            partial.recovered_epoch = outcome.recovered_epoch;
            partial.started_epoch = Some(next);
            head = match self.read_head_on(lease.conn()) {
                Ok(h) => h,
                Err(err) => {
                    record_committed_head(&mut partial, lease, next);
                    return Err(fail(partial, err));
                }
            };
            partial.current_epoch = head.current_epoch;
            partial.live_epochs.clone_from(&head.live_epochs);
        } else if !head.live_epochs.iter().any(|&e| e < head.current_epoch) {
            let (started_at, period_id) =
                match self.current_epoch_due_info_on(lease, head.current_epoch) {
                    Ok(info) => info,
                    Err(err) => return Err(fail(partial, err)),
                };
            if self.is_epoch_due(started_at, period_id) {
                let allocation = self.scheduled_period_allocation(self.now_ms());
                let outcome = match self.begin_epoch_locked_detailed(lease, allocation) {
                    Ok(o) => o,
                    Err(err) => {
                        if let Some(ep) = err.allocated_epoch {
                            partial.allocated_epoch = Some(ep);
                        }
                        if let Some(ep) = err.intent_epoch {
                            partial.intent_epoch = Some(ep);
                        }
                        if let Some(ep) = err.recovered_epoch {
                            partial.recovered_epoch = Some(ep);
                        }
                        if let Some(ep) = err.committed_epoch {
                            record_committed_head(&mut partial, lease, ep);
                        }
                        if err.commit_unknown {
                            partial.commit_unknown = true;
                        }
                        if err.cleanup_failed {
                            partial.cleanup_failed = true;
                            partial.orphaned_handle = err.orphaned_handle;
                            partial.cleanup_error = err.cleanup_error;
                        }
                        return Err(fail(partial, err.error));
                    }
                };
                let next = outcome.started_epoch;
                partial.allocated_epoch = outcome.allocated_epoch;
                partial.recovered_epoch = outcome.recovered_epoch;
                partial.started_epoch = Some(next);
                head = match self.read_head_on(lease.conn()) {
                    Ok(h) => h,
                    Err(err) => {
                        record_committed_head(&mut partial, lease, next);
                        return Err(fail(partial, err));
                    }
                };
                partial.current_epoch = head.current_epoch;
                partial.live_epochs.clone_from(&head.live_epochs);
            }
        }

        if head.live_epochs.iter().any(|&e| e < head.current_epoch) {
            partial.completed = false;
            loop {
                let (step, live) = match self.rotate_step_locked_detailed(lease, MAX_ROTATE_BATCH) {
                    Ok(res) => res,
                    Err(err) => {
                        let refresh_head = err.committed.is_some() || partial.batches_run > 0;
                        if let Some(s) = err.committed {
                            partial.batches_run = partial.batches_run.saturating_add(1);
                            partial.rotated_rows =
                                partial.rotated_rows.saturating_add(s.rotated_rows);
                            partial.remaining_rows = Some(s.remaining_rows);
                            partial.completed = s.completed;
                        }
                        if let Some(live) = err.committed_live_epochs {
                            partial.live_epochs = live;
                        } else if refresh_head
                            && let Ok(fresh_head) = self.read_head_on(lease.conn())
                        {
                            partial.current_epoch = fresh_head.current_epoch;
                            partial.live_epochs = fresh_head.live_epochs;
                        }
                        if err.commit_unknown {
                            partial.commit_unknown = true;
                        }
                        return Err(fail(partial, err.error));
                    }
                };
                partial.batches_run = partial.batches_run.saturating_add(1);
                partial.rotated_rows = partial.rotated_rows.saturating_add(step.rotated_rows);
                partial.remaining_rows = Some(step.remaining_rows);
                partial.completed = step.completed;
                partial.live_epochs = live;
                if step.completed {
                    break;
                }
                if step.rotated_rows == 0 {
                    if let Ok(fresh_head) = self.read_head_on(lease.conn()) {
                        partial.current_epoch = fresh_head.current_epoch;
                        partial.live_epochs = fresh_head.live_epochs;
                    }
                    let head_now_singleton = !partial
                        .live_epochs
                        .iter()
                        .any(|&e| e < partial.current_epoch);
                    if step.remaining_rows > 0 && head_now_singleton {
                        // All live older epochs are retired, leaving only rows on non-live
                        // (retired) epochs that rewrap cannot drain. Exit the loop cleanly so the
                        // destruction phase can report `EpochInUse` (when requested/due) or fail
                        // closed with `Corrupt` below rather than spinning forever.
                        break;
                    }
                    return Err(fail(
                        partial,
                        StoreError::Corrupt(format!(
                            "rotation step made zero progress ({} remaining row(s)) without singleton completion for {}",
                            step.remaining_rows,
                            self.schema.as_str()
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
                        "head live_epochs {:?} is not singleton [{}] for {}",
                        head.live_epochs,
                        head.current_epoch,
                        self.schema.as_str()
                    )),
                ));
            }
            let remaining = match self.count_rows_below_epoch_on(lease.conn(), head.current_epoch) {
                Ok(r) => r,
                Err(err) => return Err(fail(partial, err)),
            };
            partial.remaining_rows = Some(remaining);
            partial.completed = remaining == 0;
        }

        // Post-rewrap pass: destroy any remaining retired epochs eligible under `cutoff` (verified
        // against `umbel_meta.epochs.retired_at` and strictly within `pre_rotation_explicit` when
        // `destroy_before_ms` was explicitly passed).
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
            match self.destroy_epoch_locked_detailed(lease, entry.epoch) {
                Ok(()) => partial.destroyed_epochs.push(entry.epoch),
                Err(err) if matches!(err.error, StoreError::EpochInUse { .. }) => {
                    if let StoreError::EpochInUse { epoch, rows } = err.error {
                        partial.epochs_in_use.push((epoch, rows));
                    }
                    break;
                }
                Err(err) if matches!(err.error, StoreError::EpochMissing { .. }) => {}
                Err(err)
                    if matches!(err.error, StoreError::Frozen | StoreError::Retired { .. }) =>
                {
                    return Err(fail(partial, err.error));
                }
                Err(err) => {
                    partial.commit_unknown |= err.commit_unknown;
                    if err.destroy_attempted {
                        partial.uncertain_destroyed_epochs.push(entry.epoch);
                    }
                    return Err(fail(partial, err.error));
                }
            }
        }

        partial.retired_epochs_kept = match self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())
        {
            Ok(v) => v
                .into_iter()
                .filter(|e| e.state == EpochState::Retired)
                .collect(),
            Err(err) => {
                return Err(fail(partial, err));
            }
        };

        partial.destruction_completed = partial.epochs_in_use.is_empty();
        if !partial.completed && partial.epochs_in_use.is_empty() {
            let msg = format!(
                "space {} still has {} stranded row(s) below current epoch {} on non-live epoch(s); inspect with workspace-doctor",
                self.schema.as_str(),
                partial.remaining_rows.unwrap_or(0),
                partial.current_epoch,
            );
            return Err(fail(partial, StoreError::Corrupt(msg)));
        }

        Ok(partial)
    }

    /// Build [`KeyEpochStatus`] from an already-captured content `head` snapshot (avoiding a
    /// second content-database read) combined with epoch metadata sampled from the separate
    /// keyring cluster.
    pub(crate) fn status_from_head(
        &self,
        head: &crate::tx::HeadRow,
    ) -> Result<KeyEpochStatus, StoreError> {
        let entries = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())?;
        let oldest_kept = entries
            .iter()
            .map(|e| e.epoch)
            .min()
            .unwrap_or(head.current_epoch);
        let rotation_overdue = entries
            .iter()
            .find(|e| e.epoch == head.current_epoch)
            .is_some_and(|cur| {
                self.is_epoch_due(
                    Some(cur.switched_at.unwrap_or(cur.created_at)),
                    Some(cur.period_id),
                )
            });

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
}

pub(crate) struct ReconcilePartialError {
    pub(crate) replayed_destroyed: Vec<u64>,
    pub(crate) uncertain_epoch: Option<u64>,
    pub(crate) commit_unknown: bool,
    pub(crate) error: StoreError,
}

pub(crate) struct BeginEpochOutcome {
    pub(crate) started_epoch: u64,
    pub(crate) allocated_epoch: Option<u64>,
    pub(crate) recovered_epoch: Option<u64>,
}

pub(crate) struct BeginEpochPartialError {
    pub(crate) allocated_epoch: Option<u64>,
    pub(crate) intent_epoch: Option<u64>,
    pub(crate) recovered_epoch: Option<u64>,
    pub(crate) committed_epoch: Option<u64>,
    pub(crate) commit_unknown: bool,
    pub(crate) cleanup_failed: bool,
    pub(crate) orphaned_handle: Option<String>,
    pub(crate) cleanup_error: Option<String>,
    pub(crate) error: StoreError,
}

pub(crate) struct RotateStepPartialError {
    pub(crate) committed: Option<RotateStepResult>,
    pub(crate) committed_live_epochs: Option<Vec<u64>>,
    pub(crate) commit_unknown: bool,
    pub(crate) error: StoreError,
}

pub(crate) struct DestroyEpochPartialError {
    pub(crate) destroy_attempted: bool,
    pub(crate) commit_unknown: bool,
    pub(crate) error: StoreError,
}

pub(crate) fn tag_keyring_unavailable(err: StoreError) -> StoreError {
    match err {
        err @ StoreError::Unavailable { .. } => {
            StoreError::Invalid(format!("KEYRING_UNAVAILABLE: {err}"))
        }
        other => other,
    }
}

pub(crate) fn ensure_space_rotatable(head: &HeadRow) -> Result<(), StoreError> {
    if head.retired_move_id.is_some() {
        return Err(StoreError::Retired {
            to: head.retired_target.clone(),
        });
    }
    if head.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    Ok(())
}
