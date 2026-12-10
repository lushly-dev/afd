//! Background epoch rotation and post-window destruction scheduler for `umbel serve` (phase 6
//! specification, sections 4.7 and 5.3; D138, D149).
//!
//! Stays completely off request paths:
//! - Runs on a dedicated Tokio background task spawned by `umbel serve` (and exposed to embedders
//!   via [`crate::Host::start_rotation_scheduler`]).
//! - In `shared` deployments, gates its first tick on ref-counted serving-lease admission
//!   (`SharedStateHub::acquire_serving_lease`), subscribes directly to lease revocation so no new
//!   batch starts after revocation, and holds its lease owner through the final blocking operation.
//! - Executes every PostgreSQL/keyring operation via [`crate::store::store_blocking`] wrapped in
//!   [`umbel_store_postgres::enter_pg_worker`] so Tokio worker threads never block and binary
//!   teardown waits for (or aborts cleanly on) any still-running worker before PKCS#11/atexit
//!   finalization.
//! - Covers both every PostgreSQL space (`PgKeyAdmin`) and `@state` (`PgStateKeyAdmin`) using
//!   non-blocking [`umbel_store_postgres::RotationLease::try_acquire`] (`StoreError::Busy` skips
//!   contended targets immediately).
//! - Caps each lease turn to `max_batches_per_tick` batches of `MAX_ROTATE_BATCH` (256) rows with
//!   an interruptible pause between batches so `<schema>.head` locks stay brief between requests.
//! - Stores allocation suspension state on [`super::postgres::PgBackendHub`] so restarting a
//!   scheduler on the same [`crate::Host`] cannot bypass an earlier orphaned-handle suspension.

use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{error, info, warn};
use umbel_store_postgres::{
    Keyring, MaintenanceCycleError, MaintenanceOutcome, NAMING_KEY, PgClock, PgKeyAdmin,
    PgStateContext, STATE_SPACE_NAME, SchemaName, enter_pg_worker, system_clock,
};

use super::postgres::{PgBackendHub, find_backend, open_keyring_with_clock};
use super::state::{SharedInstanceLease, SharedStateHub};
use crate::store::Hub;
use crate::workspace::{EMBEDDED_BACKEND, Workspace};

/// Default interval between background rotation & destruction scans in `umbel serve`.
pub(crate) const DEFAULT_ROTATION_POLL_INTERVAL: Duration = Duration::from_secs(60);
/// Default maximum 256-row batches executed per space per scheduler lease hold.
pub(crate) const DEFAULT_MAX_BATCHES_PER_TICK: u32 = 16;
/// Default interruptible pause between consecutive 256-row batches (stays gentle between requests).
pub(crate) const DEFAULT_BATCH_PAUSE: Duration = Duration::from_millis(50);

/// Tuning parameters for the background rotation scheduler.
#[derive(Clone)]
pub struct RotationSchedulerConfig {
    /// Delay between consecutive full-workspace maintenance passes.
    pub poll_interval: Duration,
    /// Maximum number of 256-row rewrap batches per target per lease acquisition.
    pub max_batches_per_tick: u32,
    /// Interruptible pause between batches while holding one target's lease.
    pub batch_pause: Duration,
    /// Optional clock override (`None` uses the host's clock or wall clock).
    pub clock: Option<Arc<dyn PgClock>>,
}

impl Default for RotationSchedulerConfig {
    fn default() -> Self {
        Self {
            poll_interval: DEFAULT_ROTATION_POLL_INTERVAL,
            max_batches_per_tick: DEFAULT_MAX_BATCHES_PER_TICK,
            batch_pause: DEFAULT_BATCH_PAUSE,
            clock: None,
        }
    }
}

impl std::fmt::Debug for RotationSchedulerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotationSchedulerConfig")
            .field("poll_interval", &self.poll_interval)
            .field("max_batches_per_tick", &self.max_batches_per_tick)
            .field("batch_pause", &self.batch_pause)
            .finish_non_exhaustive()
    }
}

/// Diagnostic record for an orphaned HSM period key handle left active when a rolled-back or
/// aborted epoch-allocation transaction failed secondary HSM cleanup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrphanedKeyHandle {
    /// Backend whose keyring allocation left an orphaned HSM handle.
    pub backend_id: String,
    /// Space (or `@state`) whose scheduled rotation triggered the failed allocation.
    pub space_id: String,
    /// Orphaned HSM key handle, if returned by the key service.
    pub handle: Option<String>,
    /// Secondary HSM cleanup error detail, if available.
    pub cleanup_error: Option<String>,
}

/// Cumulative counters returned when [`RotationSchedulerHandle::stop_and_wait`] joins, and seen
/// so far through [`RotationSchedulerHandle::stats`].
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SchedulerStats {
    /// Total workspace maintenance ticks completed.
    pub ticks: u64,
    /// Total new epochs started because `rotate_hours` elapsed.
    pub rotations_started: u64,
    /// Total 256-row rewrap batches executed.
    pub batches_run: u64,
    /// Total rows rewrapped across all spaces and `@state`.
    pub rows_rotated: u64,
    /// Total retired epochs destroyed past `recovery_days`.
    pub epochs_destroyed: u64,
    /// Total `EpochInUse` refusals observed during destruction attempts.
    pub epoch_in_use_refusals: u64,
    /// Total targets skipped because another instance or `store-rekey` held the lease.
    pub lease_contentions: u64,
    /// Total epoch-allocation rollback cleanup failures that left an orphaned HSM handle.
    pub cleanup_failures: u64,
    /// Orphaned HSM handles recorded when secondary rollback cleanup failed.
    pub orphaned_handles: Vec<OrphanedKeyHandle>,
    /// Backends whose fresh epoch allocation is suspended until the host is restarted after an
    /// operator cleans up orphaned HSM handles.
    pub suspended_allocation_backends: Vec<String>,
}

/// Handle to a running background rotation scheduler.
pub struct RotationSchedulerHandle {
    stop_tx: watch::Sender<bool>,
    blocking_stop: Arc<(Mutex<bool>, Condvar)>,
    progress: watch::Receiver<SchedulerStats>,
    join: Option<JoinHandle<Result<SchedulerStats, tokio::task::JoinError>>>,
}

impl std::fmt::Debug for RotationSchedulerHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotationSchedulerHandle")
            .field("stopped", &*self.stop_tx.borrow())
            .finish_non_exhaustive()
    }
}

impl RotationSchedulerHandle {
    /// The counters as of the last tick the scheduler finished.
    #[must_use]
    pub fn stats(&self) -> SchedulerStats {
        self.progress.borrow().clone()
    }

    /// Signal the scheduler to exit cleanly after finishing any single in-flight batch.
    pub fn signal_stop(&self) {
        trigger_blocking_stop(&self.blocking_stop);
        let _ = self.stop_tx.send(true);
    }

    /// Signal graceful shutdown and wait for the background scheduler task to release its
    /// dedicated connection lease and exit, propagating any outer or blocking-worker task panic or
    /// cancellation.
    ///
    /// # Errors
    /// Returns [`tokio::task::JoinError`] if the scheduler task or its blocking worker panicked or
    /// was cancelled.
    pub async fn stop_and_wait(mut self) -> Result<SchedulerStats, tokio::task::JoinError> {
        self.signal_stop();
        match self.join.take() {
            Some(handle) => match handle.await {
                Ok(inner) => inner,
                Err(join_err) => Err(join_err),
            },
            None => Ok(SchedulerStats::default()),
        }
    }
}

impl Drop for RotationSchedulerHandle {
    fn drop(&mut self) {
        self.signal_stop();
    }
}

fn trigger_blocking_stop(stop: &(Mutex<bool>, Condvar)) {
    let (lock, cvar) = stop;
    let mut flag = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *flag = true;
    cvar.notify_all();
}

fn is_blocking_stopped(stop: &(Mutex<bool>, Condvar)) -> bool {
    *stop
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Bridge an AFD [`afd::Clock`] to [`PgClock`].
struct AfdPgClock(Arc<dyn afd::Clock>);

impl PgClock for AfdPgClock {
    fn now_ms(&self) -> i64 {
        self.0.now()
    }
}

/// Start the background rotation & destruction scheduler if the workspace has at least one
/// PostgreSQL space or a PostgreSQL `deployment.state`. Returns `None` for all-embedded
/// workspaces (no task spawned).
pub(crate) fn start_rotation_scheduler(
    workspace: Arc<Workspace>,
    stores: Hub,
    shared_state: Option<Arc<SharedStateHub>>,
    host_clock: Option<Arc<dyn afd::Clock>>,
    external_stop: Option<watch::Receiver<bool>>,
    config: RotationSchedulerConfig,
) -> Option<RotationSchedulerHandle> {
    let cfg = workspace.config();
    let has_pg_target = cfg.backends.state.is_some()
        || cfg
            .spaces
            .iter()
            .any(|s| cfg.backends.backend_of(&s.id) != EMBEDDED_BACKEND);
    if !has_pg_target {
        return None;
    }

    let custom_clock = config.clock.is_some() || host_clock.is_some();
    let clock: Arc<dyn PgClock> = config.clock.clone().unwrap_or_else(|| match host_clock {
        Some(c) => Arc::new(AfdPgClock(c)),
        None => system_clock(),
    });
    let custom_keyring: Arc<Mutex<Option<Arc<Keyring>>>> = Arc::new(Mutex::new(None));
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let blocking_stop = Arc::new((Mutex::new(false), Condvar::new()));
    let (progress_tx, progress) = watch::channel(SchedulerStats::default());

    // Bridge `external_stop` (e.g. `umbel serve`'s SIGINT/SIGTERM watch channel) to both
    // `blocking_stop` (waking any inter-batch pause immediately) and `stop_tx`. Exit promptly if
    // the scheduler stops on its own before `external_stop` fires.
    if let Some(mut ext) = external_stop {
        let stop_tx_bridge = stop_tx.clone();
        let blocking_bridge = Arc::clone(&blocking_stop);
        tokio::spawn(async move {
            tokio::select! {
                res = ext.wait_for(|v| *v) => {
                    if res.is_ok() {
                        trigger_blocking_stop(&blocking_bridge);
                        let _ = stop_tx_bridge.send(true);
                    }
                }
                () = stop_tx_bridge.closed() => {}
            }
        });
    }

    let blocking_bg = Arc::clone(&blocking_stop);
    let stop_tx_revoke = stop_tx.clone();
    let poll_interval = config.poll_interval.max(Duration::from_millis(5));
    let max_batches = config.max_batches_per_tick.max(1);
    let batch_pause = config.batch_pause;

    let join = tokio::spawn(async move {
        let mut stats = SchedulerStats::default();
        let mut first_worker_err: Option<tokio::task::JoinError> = None;

        // In `shared` deployments, gate the very first tick on ref-counted serving-lease
        // admission (`SharedStateHub::acquire_serving_lease`) and share an `Arc` of the admitted
        // lease into every blocking tick so cancelling the async task on drain timeout can never
        // drop the lease and deregister the instance while a blocking tick is still executing.
        let mut shared_lease: Option<Arc<SharedInstanceLease>> = None;
        if let Some(shared) = shared_state.as_ref() {
            if *stop_rx.borrow() || is_blocking_stopped(&blocking_bg) {
                return Ok(stats);
            }
            let lease_outcome = tokio::select! {
                res = shared.acquire_serving_lease() => Some(res),
                _ = stop_rx.wait_for(|v| *v) => None,
            };
            match lease_outcome {
                None => return Ok(stats),
                Some(Err(err)) => {
                    warn!(
                        target: "umbel::rotation",
                        error = %err,
                        "rotation scheduler refused shared-deployment admission; running no ticks"
                    );
                    return Ok(stats);
                }
                Some(Ok((lease, mut revoked_rx))) => {
                    if revoked_rx.borrow().is_some() {
                        drop(lease);
                        return Ok(stats);
                    }
                    let blocking_rev = Arc::clone(&blocking_bg);
                    let stop_rev = stop_tx_revoke.clone();
                    tokio::spawn(async move {
                        tokio::select! {
                            res = revoked_rx.wait_for(|r| r.is_some()) => {
                                if res.is_ok() {
                                    trigger_blocking_stop(&blocking_rev);
                                    let _ = stop_rev.send(true);
                                }
                            }
                            () = stop_rev.closed() => {}
                        }
                    });
                    shared_lease = Some(Arc::new(lease));
                }
            }
        }

        loop {
            if *stop_rx.borrow() || is_blocking_stopped(&blocking_bg) {
                break;
            }
            let ws = Arc::clone(&workspace);
            let st = Arc::clone(&stores);
            let shared_tick = shared_state.clone();
            let tick_lease = shared_lease.clone();
            let clk = Arc::clone(&clock);
            let custom_kr = Arc::clone(&custom_keyring);
            let stop_ref = Arc::clone(&blocking_bg);
            // Track the worker from submission through final resource drop so `wait_for_pg_runtimes_exit`
            // waits for (or aborts cleanly on) any in-flight DB/HSM operation even if `serve` times out.
            let pg_worker = enter_pg_worker();
            let tick_res = crate::store::store_blocking(move || {
                let _pg_worker = pg_worker;
                let res = run_one_tick(
                    &ws,
                    &st,
                    shared_tick.as_deref(),
                    &clk,
                    custom_clock,
                    &custom_kr,
                    max_batches,
                    batch_pause,
                    &stop_ref,
                );
                drop((ws, st, shared_tick, clk, custom_kr, stop_ref, tick_lease));
                res
            })
            .await;
            match tick_res {
                Ok(delta) => {
                    stats.ticks += 1;
                    stats.rotations_started += delta.rotations_started;
                    stats.batches_run += delta.batches_run;
                    stats.rows_rotated += delta.rows_rotated;
                    stats.epochs_destroyed += delta.epochs_destroyed;
                    stats.epoch_in_use_refusals += delta.epoch_in_use_refusals;
                    stats.lease_contentions += delta.lease_contentions;
                    stats.cleanup_failures += delta.cleanup_failures;
                    stats.orphaned_handles.extend(delta.orphaned_handles);
                    for b in delta.suspended_allocation_backends {
                        if !stats.suspended_allocation_backends.contains(&b) {
                            stats.suspended_allocation_backends.push(b);
                        }
                    }
                    progress_tx.send_replace(stats.clone());
                }
                Err(join_err) => {
                    warn!(
                        target: "umbel::rotation",
                        error = %join_err,
                        "background rotation blocking task ended unexpectedly; continuing scheduler loop"
                    );
                    if first_worker_err.is_none() {
                        first_worker_err = Some(join_err);
                    }
                }
            }

            if *stop_rx.borrow() || is_blocking_stopped(&blocking_bg) {
                break;
            }
            tokio::select! {
                () = tokio::time::sleep(poll_interval) => {}
                res = stop_rx.wait_for(|v| *v) => {
                    let _ = res;
                    break;
                }
            }
        }
        drop(shared_lease);
        match first_worker_err {
            Some(err) => Err(err),
            None => Ok(stats),
        }
    });

    Some(RotationSchedulerHandle {
        stop_tx,
        blocking_stop,
        progress,
        join: Some(join),
    })
}

#[allow(clippy::too_many_arguments)]
fn run_one_tick(
    workspace: &Workspace,
    stores: &Hub,
    shared_state: Option<&SharedStateHub>,
    clock: &Arc<dyn PgClock>,
    custom_clock: bool,
    custom_keyring: &Mutex<Option<Arc<Keyring>>>,
    max_batches: u32,
    batch_pause: Duration,
    stop: &(Mutex<bool>, Condvar),
) -> SchedulerStats {
    let mut delta = SchedulerStats::default();
    if is_blocking_stopped(stop) {
        return delta;
    }

    let pg = stores.pg_hub();
    let keyring = if custom_clock {
        let cached = custom_keyring
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(Arc::clone));
        match cached {
            Some(kr) => kr,
            None => match open_keyring_with_clock(
                workspace.config(),
                workspace.root(),
                false,
                Arc::clone(clock),
            ) {
                Ok(opened) => {
                    if let Ok(mut g) = custom_keyring.lock() {
                        *g = Some(Arc::clone(&opened.keyring));
                    }
                    opened.keyring
                }
                Err(err) => {
                    warn!(
                        target: "umbel::rotation",
                        error = %err,
                        "rotation scheduler could not open keyring; will retry next tick"
                    );
                    return delta;
                }
            },
        }
    } else {
        match pg.keyring() {
            Ok((kr, _, _)) => kr,
            Err(err) => {
                warn!(
                    target: "umbel::rotation",
                    error = %err,
                    "rotation scheduler could not open keyring; will retry next tick"
                );
                return delta;
            }
        }
    };
    // Do NOT drain `files` pending destructions before acquiring each target's rotation lease;
    // `try_run_maintenance_cycle` invokes the scoped `resume_pending_destructions_detailed` under
    // each target's lease so resumed epoch destructions are counted and logged accurately.
    let naming_key = match keyring.load_long_lived_key(NAMING_KEY) {
        Ok(nk) => nk,
        Err(err) => {
            warn!(
                target: "umbel::rotation",
                error = %err,
                "rotation scheduler could not load keyring naming key"
            );
            return delta;
        }
    };

    let mut stopped_early = false;
    for space in &workspace.config().spaces {
        if is_blocking_stopped(stop) {
            stopped_early = true;
            break;
        }
        let backend_id = workspace.config().backends.backend_of(&space.id);
        if backend_id == EMBEDDED_BACKEND {
            continue;
        }
        let backend_cfg = match find_backend(workspace.config(), backend_id) {
            Ok(cfg) => cfg,
            Err(err) => {
                warn!(
                    target: "umbel::rotation",
                    backend = backend_id,
                    space = space.id.as_str(),
                    error = %err,
                    "rotation scheduler could not resolve configured backend; skipping space"
                );
                continue;
            }
        };
        let pool = match pg.pool_for(backend_id) {
            Ok(p) => p,
            Err(err) => {
                warn!(
                    target: "umbel::rotation",
                    backend = backend_id,
                    space = space.id.as_str(),
                    error = %err,
                    "rotation scheduler could not connect to backend"
                );
                continue;
            }
        };
        let schema = SchemaName::for_space(&naming_key, space.id.as_str());
        let key_admin = PgKeyAdmin::new(
            pool,
            Arc::clone(&keyring),
            backend_id,
            space.id.as_str(),
            schema,
            backend_cfg.rotate_hours,
        )
        .with_clock(Arc::clone(clock));

        let allow_fresh_allocation = !pg.is_allocation_suspended(backend_id);
        if !allow_fresh_allocation {
            warn!(
                target: "umbel::rotation",
                backend = backend_id,
                space = space.id.as_str(),
                "fresh epoch allocation remains suspended for backend after earlier HSM cleanup failure; restart after resolving orphaned handle"
            );
        }
        let cycle_res = key_admin.try_run_maintenance_cycle_with_allocation(
            backend_cfg.recovery_days,
            max_batches,
            batch_pause,
            Some(stop),
            allow_fresh_allocation,
        );
        if apply_cycle_result(&mut delta, pg, space.id.as_str(), backend_id, cycle_res) {
            stopped_early = true;
            break;
        }
    }

    // Rotate and destroy retired epochs on `@state` using the same policy as spaces (section 5.3).
    if !stopped_early
        && !is_blocking_stopped(stop)
        && let Some(state_backend_id) = workspace.config().backends.state.as_deref()
    {
        match find_backend(workspace.config(), state_backend_id) {
            Ok(state_cfg) => {
                let state_ctx_res = match shared_state {
                    Some(shared) if custom_clock => {
                        Ok(shared.context().with_keyring(Arc::clone(&keyring)))
                    }
                    Some(shared) => Ok(shared.context().clone()),
                    None => pg.pool_for(state_backend_id).map(|pool| {
                        let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
                        PgStateContext::new(
                            pool,
                            Arc::clone(&keyring),
                            state_backend_id.to_owned(),
                            schema,
                            state_cfg.rotate_hours,
                        )
                    }),
                };
                match state_ctx_res {
                    Ok(state_ctx) => {
                        let state_admin = state_ctx.key_admin().with_clock(Arc::clone(clock));
                        let allow_fresh_allocation = !pg.is_allocation_suspended(state_backend_id);
                        if !allow_fresh_allocation {
                            warn!(
                                target: "umbel::rotation",
                                backend = state_backend_id,
                                space = STATE_SPACE_NAME,
                                "fresh epoch allocation remains suspended for backend after earlier HSM cleanup failure; restart after resolving orphaned handle"
                            );
                        }
                        let cycle_res = state_admin.try_run_maintenance_cycle_with_allocation(
                            state_cfg.recovery_days,
                            max_batches,
                            batch_pause,
                            Some(stop),
                            allow_fresh_allocation,
                        );
                        let _ = apply_cycle_result(
                            &mut delta,
                            pg,
                            STATE_SPACE_NAME,
                            state_backend_id,
                            cycle_res,
                        );
                    }
                    Err(err) => {
                        warn!(
                            target: "umbel::rotation",
                            backend = state_backend_id,
                            space = STATE_SPACE_NAME,
                            error = %err,
                            "rotation scheduler could not connect to deployment.state backend"
                        );
                    }
                }
            }
            Err(err) => {
                warn!(
                    target: "umbel::rotation",
                    backend = state_backend_id,
                    space = STATE_SPACE_NAME,
                    error = %err,
                    "rotation scheduler could not resolve configured deployment.state backend"
                );
            }
        }
    }

    delta
}

/// Apply one maintenance cycle's outcome (whether complete or partial-before-error) to `delta`,
/// returning `true` if the scheduler should stop iterating remaining targets early.
fn apply_cycle_result(
    delta: &mut SchedulerStats,
    pg: &PgBackendHub,
    space_id: &str,
    backend_id: &str,
    result: Result<MaintenanceOutcome, MaintenanceCycleError>,
) -> bool {
    match result {
        Ok(outcome) => {
            record_maintenance_outcome(delta, space_id, backend_id, &outcome);
            outcome.stopped_early
        }
        Err(err) if err.lease_contended => {
            delta.lease_contentions += 1;
            false
        }
        Err(err) => {
            record_maintenance_outcome(delta, space_id, backend_id, &err.partial);
            if err.partial.cleanup_failed {
                delta.cleanup_failures += 1;
                delta.orphaned_handles.push(OrphanedKeyHandle {
                    backend_id: backend_id.to_owned(),
                    space_id: space_id.to_owned(),
                    handle: err.partial.orphaned_handle.clone(),
                    cleanup_error: err.partial.cleanup_error.clone(),
                });
                let newly_suspended = pg.suspend_allocation(backend_id);
                if newly_suspended
                    && !delta
                        .suspended_allocation_backends
                        .iter()
                        .any(|b| b == backend_id)
                {
                    delta
                        .suspended_allocation_backends
                        .push(backend_id.to_owned());
                }
                error!(
                    target: "umbel::rotation",
                    space = space_id,
                    backend = backend_id,
                    commit_unknown = err.partial.commit_unknown,
                    orphaned_handle = err.partial.orphaned_handle.as_deref().unwrap_or("<unknown>"),
                    cleanup_error = err.partial.cleanup_error.as_deref().unwrap_or("<none>"),
                    error = %err.error,
                    "epoch allocation rollback cleanup failed, leaving an orphaned HSM key handle; suspending fresh epoch allocation for backend until operator resolves cleanup"
                );
            } else {
                warn!(
                    target: "umbel::rotation",
                    space = space_id,
                    backend = backend_id,
                    commit_unknown = err.partial.commit_unknown,
                    cleanup_failed = false,
                    error = %err.error,
                    "rotation scheduler tick failed for space; will retry"
                );
            }
            false
        }
    }
}

/// Credit every committed/observed counter from a [`MaintenanceOutcome`] (shared by completed and
/// partial-failure paths so `epoch_in_use_refusals` and other metrics never drift).
fn record_maintenance_outcome(
    delta: &mut SchedulerStats,
    space_id: &str,
    backend_id: &str,
    outcome: &MaintenanceOutcome,
) {
    if let Some(ep) = outcome.started_epoch {
        delta.rotations_started += 1;
        info!(
            target: "umbel::rotation",
            space = space_id,
            backend = backend_id,
            epoch = ep,
            "started scheduled epoch rotation"
        );
    }
    delta.batches_run += u64::from(outcome.batches_run);
    delta.rows_rotated += outcome.rotated_rows;
    delta.epochs_destroyed += outcome.destroyed_epochs.len() as u64;
    if !outcome.destroyed_epochs.is_empty() {
        info!(
            target: "umbel::rotation",
            space = space_id,
            backend = backend_id,
            destroyed = ?outcome.destroyed_epochs,
            "destroyed retired epoch(s) past recovery window"
        );
    }
    if !outcome.epochs_in_use.is_empty() {
        delta.epoch_in_use_refusals += outcome.epochs_in_use.len() as u64;
        warn!(
            target: "umbel::rotation",
            space = space_id,
            backend = backend_id,
            epochs_in_use = ?outcome.epochs_in_use,
            "refused to destroy retired epoch(s) still referenced by rows (EpochInUse); run workspace-doctor"
        );
    }
}

#[cfg(test)]
mod tests {
    use umbel_store::StoreError;

    use super::*;

    fn test_pg_hub() -> (tempfile::TempDir, PgBackendHub) {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("umbel.toml"), "config_version = 10\n")
            .expect("write config");
        let ws = Arc::new(Workspace::open(dir.path()).expect("open workspace"));
        (dir, PgBackendHub::new_with_read_only(ws, false))
    }

    #[test]
    fn apply_cycle_result_credits_epoch_in_use_refusals_and_persists_suspension_on_host_hub() {
        let (_dir, pg) = test_pg_hub();
        let mut stats = SchedulerStats::default();

        // 1. Lease contention increments ONLY `lease_contentions`.
        let stopped = apply_cycle_result(
            &mut stats,
            &pg,
            "main",
            "pg_main",
            Err(MaintenanceCycleError {
                lease_contended: true,
                partial: Box::new(MaintenanceOutcome {
                    started_epoch: None,
                    current_epoch: 0,
                    batches_run: 0,
                    rotated_rows: 0,
                    remaining_rows: Some(0),
                    destroyed_epochs: Vec::new(),
                    epochs_in_use: Vec::new(),
                    skipped_frozen_or_retired: false,
                    stopped_early: false,
                    commit_unknown: false,
                    cleanup_failed: false,
                    orphaned_handle: None,
                    cleanup_error: None,
                }),
                error: StoreError::Busy,
            }),
        );
        assert!(!stopped);
        assert_eq!(stats.lease_contentions, 1);
        assert_eq!(stats.epoch_in_use_refusals, 0);

        // 2. Mid-cycle failure (even with StoreError::Busy from a row lock) credits ALL partial
        // counters including `epoch_in_use_refusals` without bumping `lease_contentions`.
        let stopped = apply_cycle_result(
            &mut stats,
            &pg,
            "main",
            "pg_main",
            Err(MaintenanceCycleError {
                lease_contended: false,
                partial: Box::new(MaintenanceOutcome {
                    started_epoch: Some(3),
                    current_epoch: 3,
                    batches_run: 2,
                    rotated_rows: 11,
                    remaining_rows: Some(0),
                    destroyed_epochs: vec![2],
                    epochs_in_use: vec![(1, 1)],
                    skipped_frozen_or_retired: false,
                    stopped_early: false,
                    commit_unknown: false,
                    cleanup_failed: false,
                    orphaned_handle: None,
                    cleanup_error: None,
                }),
                error: StoreError::Busy,
            }),
        );
        assert!(!stopped);
        assert_eq!(stats.lease_contentions, 1);
        assert_eq!(stats.rotations_started, 1);
        assert_eq!(stats.batches_run, 2);
        assert_eq!(stats.rows_rotated, 11);
        assert_eq!(stats.epochs_destroyed, 1);
        assert_eq!(stats.epoch_in_use_refusals, 1);
        assert_eq!(stats.cleanup_failures, 0);
        assert!(!pg.is_allocation_suspended("pg_main"));

        // 3. Orphaned HSM handle cleanup failure records handle + error and suspends fresh
        // allocation on the host's `PgBackendHub` so restarting a scheduler on the same Host
        // still observes the suspension until the Host itself is restarted.
        let stopped = apply_cycle_result(
            &mut stats,
            &pg,
            "main",
            "pg_main",
            Err(MaintenanceCycleError {
                lease_contended: false,
                partial: Box::new(MaintenanceOutcome {
                    started_epoch: None,
                    current_epoch: 3,
                    batches_run: 0,
                    rotated_rows: 0,
                    remaining_rows: Some(0),
                    destroyed_epochs: Vec::new(),
                    epochs_in_use: Vec::new(),
                    skipped_frozen_or_retired: false,
                    stopped_early: false,
                    commit_unknown: false,
                    cleanup_failed: true,
                    orphaned_handle: Some("umbel-period-pg_main-p9-abcd".to_owned()),
                    cleanup_error: Some("HSM unavailable during destroy".to_owned()),
                }),
                error: StoreError::Corrupt("rollback trigger".to_owned()),
            }),
        );
        assert!(!stopped);
        assert_eq!(stats.cleanup_failures, 1);
        assert_eq!(stats.orphaned_handles.len(), 1);
        assert_eq!(
            stats.orphaned_handles[0],
            OrphanedKeyHandle {
                backend_id: "pg_main".to_owned(),
                space_id: "main".to_owned(),
                handle: Some("umbel-period-pg_main-p9-abcd".to_owned()),
                cleanup_error: Some("HSM unavailable during destroy".to_owned()),
            }
        );
        assert_eq!(stats.suspended_allocation_backends, vec!["pg_main"]);
        assert!(
            pg.is_allocation_suspended("pg_main"),
            "host PgBackendHub must persist allocation suspension across scheduler restarts"
        );
    }
}
