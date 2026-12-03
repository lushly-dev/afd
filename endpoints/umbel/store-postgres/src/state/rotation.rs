//! `@state` epoch lifecycle ([`PgStateKeyAdmin`]) and live shared-deployment instance registry
//! ([`PgDeploymentRegistry`]) (phase 6 specification, sections 4.7, 5.3, 5.4 and 5.6).

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store::admin::{KeyEpochStatus, RotateStepResult};

use crate::clock::{PgClock, system_clock};
use crate::connect::{PgAdminConnection, PgDedicatedConnection};
use crate::error::map_pg_error;
use crate::keyring::{EpochAllocError, EpochState, PeriodAllocation};
use crate::keyservice::now_ms;
use crate::rotation::{MAX_ROTATE_BATCH, RotationLease};
use crate::seal::{EpochKey, LookupKey};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

pub(super) use super::rotation_lookups::{query_live_instances_tx, upsert_move_reservation_tx};
use super::rotation_lookups::{
    reindex_usage_lookups_on_pinned, retire_prev_state_lookup_impl, update_instance_heartbeat_tx,
    upsert_instance_tx, verify_peers_compatible,
};
pub use super::rotation_reconcile::StateMoveOpLease;
pub use super::rotation_rows::StartupKeyLoadFence;
use super::rotation_rows::{
    count_state_rows_below_epoch, count_state_rows_on_epoch, rewrap_state_batch,
};
use super::schema::verify_state_rotation_rls;
use super::{
    PgStateContext, StateHeadRow, lock_state_head, query_clock_ms_tx, read_state_head,
    share_state_head,
};

/// Default TTL during which an instance's heartbeat counts as live in `<state>.deployment_instances`
/// (2 minutes; instances refresh every 30 seconds).
pub const DEFAULT_INSTANCE_LIVE_TTL_MS: i64 = 120_000;

pub(super) const DEPLOYMENT_TABLE: &str = "deployment_instances";

/// Live shared-deployment instance entry stored in `<state>.deployment_instances`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeploymentInstance {
    /// Stable instance identifier (unique per running Umbel process).
    pub instance_id: String,
    /// Semver binary version string (e.g. `0.5.0`).
    pub binary_version: String,
    /// Canonical SHA-256 digest of the shared deployment configuration.
    pub config_digest: String,
    /// Instance start timestamp (epoch ms, PostgreSQL `clock_timestamp()`).
    pub started_at: i64,
    /// Most recent heartbeat timestamp (epoch ms, PostgreSQL `clock_timestamp()`).
    pub heartbeat_at: i64,
}

/// Whether two semver binary versions are within one minor release of each other (section 5.6).
#[must_use]
pub fn versions_compatible(a: &str, b: &str) -> bool {
    let Some((maj_a, min_a)) = parse_major_minor(a) else {
        return false;
    };
    let Some((maj_b, min_b)) = parse_major_minor(b) else {
        return false;
    };
    maj_a == maj_b && min_a.abs_diff(min_b) <= 1
}

fn parse_major_minor(raw: &str) -> Option<(u64, u64)> {
    let core = raw
        .trim()
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()?;
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    Some((major, minor))
}

/// Epoch initialization, crash-safe 4-step rotation, reference-checked destruction, and emptiness
/// checks for the `@state` schema.
#[derive(Clone)]
pub struct PgStateKeyAdmin {
    pub(super) ctx: PgStateContext,
    pub(super) clock: Arc<dyn PgClock>,
}

impl fmt::Debug for PgStateKeyAdmin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgStateKeyAdmin")
            .field("ctx", &self.ctx)
            .finish_non_exhaustive()
    }
}

impl PgStateKeyAdmin {
    /// Construct a [`PgStateKeyAdmin`] for `ctx` using the system clock.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self {
            ctx,
            clock: system_clock(),
        }
    }

    /// Override the clock used for scheduled rotation and recovery-window calculations.
    #[must_use]
    pub fn with_clock(mut self, clock: Arc<dyn PgClock>) -> Self {
        self.clock = clock;
        self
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
    pub fn verify_current_epoch_readonly(&self) -> Result<u64, StoreError> {
        super::rotation_reconcile::verify_current_epoch_readonly_impl(&self.ctx)
    }

    /// Strictly read-only epoch diagnostics for `@state` (safe for doctor).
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
        let ctx_bg = self.ctx.clone();
        let schema = self.ctx.schema().clone();
        let head = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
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
        let now = self.clock.now_ms();
        let rotation_overdue = entries
            .iter()
            .find(|e| e.epoch == head.current_epoch)
            .is_some_and(|cur| now.saturating_sub(cur.created_at) >= interval_ms);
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

    /// Whether every user state table in `@state` is empty (required before `store-move --state`).
    ///
    /// # Errors
    /// [`StoreError`] on database failure.
    pub fn is_empty(&self) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let ctx_bg = self.ctx.clone();
        let s = self.ctx.schema().as_str().to_owned();
        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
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

    /// Return whether `@state`'s authenticated `host-keys:sealed` anchor supersedes `move_id`
    /// after a subsequent `store-rekey hostKeys=true`.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if anchor verification fails, or database/keyring errors.
    pub fn is_move_receipt_superseded(&self, move_id: &str) -> Result<bool, StoreError> {
        super::rotation_reconcile::is_move_receipt_superseded_impl(&self.ctx, move_id)
    }

    /// Pin one dedicated authority-verified `@state` connection advancing and verifying
    /// `authority:fence` against `umbel_keyring.state_binding` (Class 2).
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database or keyring errors.
    pub fn pin_authority_connection(
        &self,
    ) -> Result<super::authority::AuthorityPinnedConn, StoreError> {
        super::authority::AuthorityPinnedConn::connect_and_advance(&self.ctx)
    }

    /// Verify that this production `@state` context matches `umbel_keyring.state_binding`.
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] if schema or database is not authoritative.
    pub fn verify_authoritative_state_database(&self) -> Result<(), StoreError> {
        super::authority::verify_authority_fence_readonly_impl(&self.ctx).map(|_| ())
    }

    /// Explicitly re-bind `umbel_keyring.state_binding` to this production `@state` content
    /// database under `keyring_admin` (for intentional disaster-recovery failover), serializing
    /// against active leases and advancing the writer fence (Astra B1 + B2 + B6).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] / [`StoreError::Conflict`] on mismatch or active move.
    pub fn bind_state_database_admin(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<(), StoreError> {
        self.bind_state_database_admin_report(keyring_admin)
            .map(|_| ())
    }

    /// Administrative `@state` failover rebinding returning the newly bound primary identity and
    /// monotonic `fence_seq` (Astra B1 + B2 + Claude I7).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] / [`StoreError::Conflict`] on mismatch.
    pub fn bind_state_database_admin_report(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<crate::keyring::StateRebindReport, StoreError> {
        super::authority::bind_state_database_admin_impl(&self.ctx, keyring_admin)
    }

    /// Test-only helper exposing `persist_initial_authority_fence` directly so integration tests
    /// can exercise a racing initializer finishing after an administrative rebind (Astra B4).
    #[cfg(any(test, feature = "testkit"))]
    pub fn finalize_initial_authority_fence_for_test(
        &self,
        initial_nonce: &str,
    ) -> Result<(), StoreError> {
        super::authority::persist_initial_authority_fence(&self.ctx, initial_nonce)
    }

    /// Test-only helper invoking strict-CAS Phase-3 fence promotion directly on a dedicated
    /// connection so integration tests can verify refusal on missing/mismatched fences (Class 2).
    #[cfg(any(test, feature = "testkit"))]
    pub fn advance_phase3_for_test(
        &self,
        expected_cur_seq: u64,
        expected_cur_nonce: &str,
        next_seq: u64,
        next_nonce: &str,
    ) -> Result<(), StoreError> {
        let conn = self.ctx.pool().connect_dedicated()?;
        super::authority::advance_phase3_for_test_on(
            &self.ctx,
            &conn,
            expected_cur_seq,
            expected_cur_nonce,
            next_seq,
            next_nonce,
        )
    }

    /// Inspect whether `move_id` holds the `@state` reservation, keyring reservation, or a
    /// verified `move-receipt:<move_id>` on an authority-verified dedicated connection (Astra #2).
    /// # Errors
    /// [`StoreError`] on authority mismatch, database, or keyring failure.
    pub fn inspect_state_move_ownership(
        &self,
        move_id: &str,
    ) -> Result<super::rotation_rows::StateMoveOwnership, StoreError> {
        super::rotation_rows::inspect_state_move_ownership_impl(&self.ctx, move_id)
    }

    /// Abort an unverified `store-move --state` (`move_id`), clearing partial `@state` rows and
    /// releasing the `@state` and keyring reservations (refusing if sealed or receipt committed).
    /// # Errors
    /// [`StoreError::Conflict`] if already verified/sealed or owned by another move.
    pub fn abort_state_move_reservation(
        &self,
        move_id: &str,
        keyring_admin: Option<std::sync::Arc<PgAdminConnection>>,
    ) -> Result<super::rotation_rows::StateMoveAbortReport, StoreError> {
        super::rotation_rows::abort_state_move_reservation_impl(&self.ctx, move_id, keyring_admin)
    }

    /// Acquire the exclusive destination-side op lease serializing `store-move` and `move-abort`.
    /// # Errors
    /// [`StoreError::Conflict`] if another migration/abort holds the target.
    pub fn acquire_state_move_op_lease(&self) -> Result<StateMoveOpLease, StoreError> {
        StateMoveOpLease::acquire(&self.ctx)
    }

    /// Persist an insert-once `move-receipt:<move_id>` row on `pinned`, sealing the keyring's
    /// host-key inventory before committing the receipt on that same dedicated connection.
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Corrupt`] / [`StoreError`] on failure.
    pub fn record_state_move_receipt(
        &self,
        pinned: &super::authority::AuthorityPinnedConn,
        move_id: &str,
        attempt_token: &str,
        receipt_digest: &str,
        migrated_keys: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), StoreError> {
        if pinned.ctx().schema() != self.ctx.schema() {
            return Err(StoreError::invalid(
                "AuthorityPinnedConn schema does not match PgStateKeyAdmin schema",
            ));
        }
        super::rotation_reconcile::record_state_move_receipt_impl(
            pinned,
            move_id,
            attempt_token,
            receipt_digest,
            migrated_keys,
        )
    }

    /// Verify every durable `move-receipt:*` and `host-keys:sealed` anchor row's host keys in
    /// the keyring.
    /// # Errors
    /// [`StoreError::Corrupt`] on missing/mismatched host key or tampered anchor.
    pub fn verify_all_move_receipt_keys(&self) -> Result<(), StoreError> {
        super::rotation_reconcile::verify_all_move_receipt_keys_impl(&self.ctx)
    }

    /// Verify that `@state` holds a valid, mirror-authenticated `move-receipt:<move_id>` matching
    /// `receipt_digest` before authorizing local file deletion on cleanup-phase resumption.
    /// # Errors
    /// [`StoreError::Corrupt`] on tampered mirror, or database/keyring errors.
    pub fn verify_state_move_receipt(
        &self,
        move_id: &str,
        receipt_digest: &str,
    ) -> Result<bool, StoreError> {
        super::rotation_reconcile::verify_state_move_receipt_impl(
            &self.ctx,
            move_id,
            receipt_digest,
        )
    }

    /// Return whether `@state.deployment_instances` holds an authenticated `move-receipt:<move_id>`.
    /// # Errors
    /// [`StoreError::Corrupt`] on a tampered receipt mirror, or database/keyring failure.
    pub fn has_verified_move_receipt(&self, move_id: &str) -> Result<bool, StoreError> {
        super::rotation_reconcile::has_verified_move_receipt_impl(&self.ctx, move_id)
    }

    /// Reindex all retained `usage_events` rows to the current `state_lookup` key on a pinned
    /// authority connection (`AuthorityPinnedConn`), re-verifying the exact authority proof inside
    /// every bounded batch transaction (Class 2).
    ///
    /// # Errors
    /// [`StoreError`] on database, keyring, or mirror failure.
    pub fn reindex_usage_lookups(&self) -> Result<u64, StoreError> {
        let pinned = super::authority::AuthorityPinnedConn::connect_and_advance(&self.ctx)?;
        reindex_usage_lookups_on_pinned(&pinned)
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
    /// `state_lookup_prev` delete transaction (used to test concurrent rotation races; Astra B3).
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

    pub(super) fn scheduled_period_id(&self, ts_ms: i64) -> u64 {
        let interval_ms = self.ctx.rotate_hours().saturating_mul(3_600_000).max(1);
        let non_neg = u64::try_from(ts_ms).unwrap_or(0);
        non_neg / interval_ms
    }

    pub(super) fn read_head_on(
        &self,
        conn: &PgDedicatedConnection,
    ) -> Result<StateHeadRow, StoreError> {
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
        // Claim or verify authoritative `@state` binding BEFORE touching any epoch key on the
        // keyring so a second database or stale restore can never re-mark a retired epoch current
        // (Astra B2 + Claude I2).
        let (auth, pending_init_nonce) = if self.ctx.key_namespace().is_none() {
            let (proof, pending) = super::authority::claim_or_verify_authority_fence_pre_epoch_on(
                &self.ctx,
                lease.conn(),
            )?;
            (Some(proof), pending)
        } else {
            (None, None)
        };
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
            let ep = self.verify_current_epoch_locked(lease)?;
            if let Some(init_nonce) = pending_init_nonce {
                super::authority::persist_initial_authority_fence_on(
                    &self.ctx,
                    lease.conn(),
                    &init_nonce,
                )?;
            }
            return Ok(ep);
        }

        let interval_ms = self.ctx.rotate_hours().saturating_mul(3_600_000).max(1);
        let scheduled = self.scheduled_period_id(self.clock.now_ms());
        let window_start_ms =
            i64::try_from(scheduled.saturating_mul(interval_ms)).unwrap_or(i64::MAX);
        let alloc = PeriodAllocation::ActiveOrNext {
            scheduled,
            window_start_ms,
        };
        match auth.as_ref() {
            Some(proof) => {
                let _ = self.ctx.keyring().ensure_epoch_key_in_allocation_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    current,
                    alloc,
                    proof,
                )?;
                self.ctx.keyring().mark_epoch_current_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    current,
                    proof,
                )?;
            }
            None => {
                let _ = self.ctx.keyring().ensure_epoch_key_in_allocation(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    current,
                    alloc,
                )?;
                self.ctx.keyring().backend().mark_epoch_current(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    current,
                )?;
            }
        }
        self.record_meta_epoch_on(lease.conn(), current, "current", true)?;
        if let Some(init_nonce) = pending_init_nonce {
            super::authority::persist_initial_authority_fence_on(
                &self.ctx,
                lease.conn(),
                &init_nonce,
            )?;
        }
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

    pub(super) fn begin_epoch_locked(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<u64, StoreError> {
        self.begin_epoch_locked_detailed(lease, allocation)
            .map_err(|e| e.error)
    }

    pub(super) fn begin_epoch_locked_detailed(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<u64, EpochAllocError> {
        let wrap = |error: StoreError| EpochAllocError {
            commit_unknown: false,
            allocated: false,
            intent_recorded: false,
            metadata_recovered: false,
            cleanup_failed: false,
            orphaned_handle: None,
            cleanup_error: None,
            error,
        };
        let auth = if self.ctx.key_namespace().is_none() {
            Some(
                super::authority::advance_and_verify_authority_fence_on(&self.ctx, lease.conn())
                    .map_err(wrap)?,
            )
        } else {
            None
        };
        let _ = self.ctx.keyring().force_refresh().map_err(wrap)?;
        let _ = self
            .ctx
            .keyring()
            .backend()
            .resume_pending_destructions()
            .map_err(wrap)?;

        let head = self.read_head_on(lease.conn()).map_err(wrap)?;
        let next = head
            .current_epoch
            .checked_add(1)
            .ok_or_else(|| wrap(StoreError::Corrupt("state epoch overflow".to_owned())))?;
        let alloc_out = match auth.as_ref() {
            Some(proof) => self
                .ctx
                .keyring()
                .ensure_epoch_key_in_allocation_bound_detailed(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    next,
                    allocation,
                    proof,
                )?,
            None => self.ctx.keyring().ensure_epoch_key_in_allocation_detailed(
                self.ctx.backend_id(),
                self.ctx.schema().as_str(),
                next,
                allocation,
            )?,
        };
        let wrap_post = |error: StoreError| EpochAllocError {
            commit_unknown: false,
            allocated: alloc_out.published,
            intent_recorded: false,
            metadata_recovered: alloc_out.metadata_recovered,
            cleanup_failed: false,
            orphaned_handle: None,
            cleanup_error: None,
            error,
        };
        self.record_meta_epoch_on(lease.conn(), next, "created", false)
            .map_err(wrap_post)?;

        let schema = self.ctx.schema().clone();
        let clock_bg = Arc::clone(&self.clock);
        let next_i64 = i64::try_from(next)
            .map_err(|_| wrap_post(StoreError::Corrupt("epoch exceeds i64".to_owned())))?;
        lease
            .conn()
            .with_client(move |client_mutex| async move {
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
                let now = clock_bg.now_ms();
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
            })
            .map_err(wrap_post)?;

        match auth.as_ref() {
            Some(proof) => self
                .ctx
                .keyring()
                .mark_epoch_current_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    next,
                    proof,
                )
                .map_err(wrap_post)?,
            None => self
                .ctx
                .keyring()
                .backend()
                .mark_epoch_current(self.ctx.backend_id(), self.ctx.schema().as_str(), next)
                .map_err(wrap_post)?,
        }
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
        let clock_bg = Arc::clone(&self.clock);
        let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let s = schema.as_str();
            let now = clock_bg.now_ms();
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

    pub(super) fn rotate_step_locked(
        &self,
        lease: &RotationLease,
        batch_limit: u32,
    ) -> Result<RotateStepResult, StoreError> {
        let auth = if self.ctx.key_namespace().is_none() {
            Some(super::authority::advance_and_verify_authority_fence_on(
                &self.ctx,
                lease.conn(),
            )?)
        } else {
            None
        };
        let _ = self.ctx.keyring().force_refresh()?;
        let _ = self.ctx.keyring().backend().resume_pending_destructions()?;
        let head = self.read_head_on(lease.conn())?;
        let _ = super::rotation_reconcile::reconcile_state_keyring_epochs_from_meta(
            &self.ctx,
            lease.conn(),
            head.current_epoch,
            auth.as_ref(),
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
        let clock_bg = Arc::clone(&self.clock);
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
                    }
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((rewrapped, remaining, retired_epochs))
            })?;

        for old_ep in retired {
            match auth.as_ref() {
                Some(proof) => self.ctx.keyring().mark_epoch_retired_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    old_ep,
                    proof,
                )?,
                None => self.ctx.keyring().backend().mark_epoch_retired(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    old_ep,
                )?,
            }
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

    pub(super) fn destroy_epoch_locked(
        &self,
        lease: &RotationLease,
        epoch: u64,
    ) -> Result<(), StoreError> {
        let auth = if self.ctx.key_namespace().is_none() {
            Some(super::authority::advance_and_verify_authority_fence_on(
                &self.ctx,
                lease.conn(),
            )?)
        } else {
            None
        };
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
            auth.as_ref(),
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

        let ctx_bg = self.ctx.clone();
        let clock_bg = Arc::clone(&self.clock);
        let peer_ip = lease.conn().peer_ip();
        let destroy_auth = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let is_prod = ctx_bg.key_namespace().is_none();
            if is_prod {
                let (k1, k2) = advisory_lock_key(
                    AdvisoryNamespace::StateOp,
                    &format!("{}:deployment-instances", schema.as_str()),
                );
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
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
            // Bind the authority proof directly to THIS dedicated rotation connection and
            // reference-checking transaction before marking `umbel_meta.epochs` destroyed (Astra B2).
            let tx_auth = if is_prod {
                Some(super::authority::verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip).await?)
            } else {
                None
            };
            let s = schema.as_str();
            let now = clock_bg.now_ms();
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
            Ok(tx_auth)
        })?;

        match destroy_auth.as_ref() {
            Some(proof) => {
                self.ctx.keyring().destroy_epoch_key_bound(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    epoch,
                    proof,
                )?;
            }
            None => {
                self.ctx.keyring().destroy_epoch_key(
                    self.ctx.backend_id(),
                    self.ctx.schema().as_str(),
                    epoch,
                )?;
            }
        }
        Ok(())
    }
}

/// Live instance registration, split-brain `deployment.config` guard, heartbeat, and clock skew
/// helper backed by `<state>.deployment_instances` (sections 5.4 and 5.6).
#[derive(Debug, Clone)]
pub struct PgDeploymentRegistry {
    ctx: PgStateContext,
}

impl PgDeploymentRegistry {
    /// Construct a [`PgDeploymentRegistry`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Compare local wall-clock time against PostgreSQL `clock_timestamp()`, returning
    /// `(local_ms, db_ms, skew_ms)` where `skew_ms = local_ms - db_ms` (section 5.4).
    ///
    /// # Errors
    /// [`StoreError`] on database failure.
    pub fn clock_skew_ms(&self) -> Result<(i64, i64, i64), StoreError> {
        umbel_store::blocking::check()?;
        let db_ms = self.ctx.query_db_clock_ms()?;
        let local_ms = now_ms();
        Ok((local_ms, db_ms, local_ms.saturating_sub(db_ms)))
    }

    /// Read all live instances (`heartbeat_at >= db_now - live_ttl_ms`).
    ///
    /// # Errors
    /// [`StoreError`] on database or mirror corruption error.
    pub fn list_live_instances(
        &self,
        live_ttl_ms: i64,
    ) -> Result<Vec<DeploymentInstance>, StoreError> {
        umbel_store::blocking::check()?;
        let ctx_bg = self.ctx.clone();
        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let db_now = query_clock_ms_tx(&tx).await?;
            let live = query_live_instances_tx(&tx, &ctx_bg, db_now, live_ttl_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(live)
        })
    }

    /// Verify that no active `store-move --state` reservation (`move:*`) currently holds `@state`.
    ///
    /// Called during `open_for_seal` BEFORE creating any `host:*` keyring entries so a second
    /// shared workspace can never mint conflicting host keys into a reserved destination.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if a `move:*` reservation is active, or database/mirror errors.
    pub fn check_no_active_state_move(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let db_now = query_clock_ms_tx(&tx).await?;
            let live = query_live_instances_tx(
                &tx,
                &ctx_bg,
                db_now,
                DEFAULT_INSTANCE_LIVE_TTL_MS,
            )
            .await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            for peer in &live {
                if peer.instance_id.starts_with("move:") {
                    return Err(StoreError::invalid(format!(
                        "deployment.config mismatch: incomplete store-move --state reservation `{}` is active on @state; finish the migration before starting shared hosts",
                        peer.instance_id
                    )));
                }
            }
            Ok(())
        })
    }

    /// Check that every live peer agrees on `config_digest` and runs a compatible binary version,
    /// without mutating `<state>.deployment_instances` (`doctor` `deployment.config`).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if any live peer disagrees on config digest or binary version.
    pub fn check_peers_compatible(
        &self,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
    ) -> Result<Vec<DeploymentInstance>, StoreError> {
        let peers = self.list_live_instances(live_ttl_ms)?;
        verify_peers_compatible(None, binary_version, config_digest, &peers)?;
        Ok(peers)
    }

    /// Atomically verify compatibility against all live peers and register `instance_id` in
    /// `<state>.deployment_instances` (section 5.6).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if any live peer has a different `config_digest` or an incompatible
    /// binary version (> 1 minor release apart).
    pub fn register_instance(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
    ) -> Result<Vec<DeploymentInstance>, StoreError> {
        self.register_instance_inner(
            instance_id,
            binary_version,
            config_digest,
            live_ttl_ms,
            || {},
        )
    }

    /// Test-only variant of [`Self::register_instance`] invoking `before_state_commit` while the
    /// keyring `"umbel_keyring:authority-rebind"` SHARED guard is held right before committing the
    /// `@state` registration transaction (Astra B5).
    #[cfg(any(test, feature = "testkit"))]
    pub fn register_instance_with_commit_hook(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
        before_state_commit: impl FnOnce() + Send + 'static,
    ) -> Result<Vec<DeploymentInstance>, StoreError> {
        self.register_instance_inner(
            instance_id,
            binary_version,
            config_digest,
            live_ttl_ms,
            before_state_commit,
        )
    }

    fn register_instance_inner(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
        before_state_commit: impl FnOnce() + Send + 'static,
    ) -> Result<Vec<DeploymentInstance>, StoreError> {
        umbel_store::blocking::check()?;
        if instance_id.is_empty() {
            return Err(StoreError::invalid("instance_id must not be empty"));
        }
        super::rotation_reconcile::reject_reserved_move_instance_id(instance_id)?;
        let check_authority = self.ctx.key_namespace().is_none();
        let conn = self.ctx.pool().connect_dedicated()?;
        let peer_ip = conn.peer_ip();
        if check_authority {
            let _ = super::authority::advance_and_verify_authority_fence_on(&self.ctx, &conn)?;
        }
        let id = instance_id.to_owned();
        let ver = binary_version.to_owned();
        let dig = config_digest.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            let db_now = query_clock_ms_tx(&tx).await?;
            let stale_before = db_now.saturating_sub(live_ttl_ms.saturating_mul(4));
            let (peers, stale_ids) = super::rotation_lookups::query_verified_instances_tx(
                &tx,
                &ctx_bg,
                db_now,
                live_ttl_ms,
                Some(stale_before),
            )
            .await?;
            verify_peers_compatible(Some(&id), &ver, &dig, &peers)?;

            if !stale_ids.is_empty() {
                tx.execute(
                    &format!(
                        "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&stale_ids],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }

            upsert_instance_tx(
                &tx,
                &ctx_bg,
                head.current_epoch,
                &id,
                &ver,
                &dig,
                db_now,
                db_now,
            )
            .await?;
            super::authority::commit_state_tx_under_authority_guard(
                tx,
                &ctx_bg,
                peer_ip,
                check_authority,
                false,
                before_state_commit,
            )
            .await?;
            Ok(peers)
        })
    }

    /// Refresh `heartbeat_at` for an already-registered, still-live instance using PostgreSQL
    /// `clock_timestamp()`, re-verifying peer compatibility under the registry lock. Never
    /// recreates a missing or expired row — missing/expired registration is returned as
    /// [`StoreError::Invalid`] (lease loss; section 5.6).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if the instance row is missing/expired/mismatched or any live peer
    /// disagrees on config digest or binary version; [`StoreError`] on database or keyring failure.
    pub fn heartbeat_instance(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
    ) -> Result<(), StoreError> {
        self.heartbeat_instance_inner(
            instance_id,
            binary_version,
            config_digest,
            live_ttl_ms,
            || {},
        )
    }

    /// Test-only variant of [`Self::heartbeat_instance`] invoking `before_state_commit` while the
    /// keyring `"umbel_keyring:authority-rebind"` SHARED guard is held right before committing the
    /// `@state` heartbeat renewal transaction (Astra B5).
    #[cfg(any(test, feature = "testkit"))]
    pub fn heartbeat_instance_with_commit_hook(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
        before_state_commit: impl FnOnce() + Send + 'static,
    ) -> Result<(), StoreError> {
        self.heartbeat_instance_inner(
            instance_id,
            binary_version,
            config_digest,
            live_ttl_ms,
            before_state_commit,
        )
    }

    fn heartbeat_instance_inner(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        live_ttl_ms: i64,
        before_state_commit: impl FnOnce() + Send + 'static,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        super::rotation_reconcile::reject_reserved_move_instance_id(instance_id)?;
        let check_authority = self.ctx.key_namespace().is_none();
        let conn = self.ctx.pool().connect_dedicated()?;
        let peer_ip = conn.peer_ip();
        let id = instance_id.to_owned();
        let ver = binary_version.to_owned();
        let dig = config_digest.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            let db_now = query_clock_ms_tx(&tx).await?;
            let peers = query_live_instances_tx(&tx, &ctx_bg, db_now, live_ttl_ms).await?;
            verify_peers_compatible(Some(&id), &ver, &dig, &peers)?;

            let existing = tx
                .query_opt(
                    &format!(
                        "SELECT started_at, heartbeat_at, binary_version, config_digest \
                         FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) $1"
                    ),
                    &[&id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| {
                    StoreError::invalid(format!(
                        "shared deployment instance `{id}` registration is missing; lease lost"
                    ))
                })?;
            let started_at: i64 = existing.get(0);
            let prev_hb: i64 = existing.get(1);
            let row_ver: String = existing.get(2);
            let row_dig: String = existing.get(3);
            if db_now.saturating_sub(prev_hb) > live_ttl_ms {
                return Err(StoreError::invalid(format!(
                    "shared deployment instance `{id}` lease expired; lease lost"
                )));
            }
            if row_ver != ver || row_dig != dig {
                return Err(StoreError::invalid(format!(
                    "shared deployment instance `{id}` registration changed externally; lease lost"
                )));
            }
            update_instance_heartbeat_tx(
                &tx,
                &ctx_bg,
                head.current_epoch,
                &id,
                &ver,
                &dig,
                started_at,
                db_now,
            )
            .await?;
            super::authority::commit_state_tx_under_authority_guard(
                tx,
                &ctx_bg,
                peer_ip,
                check_authority,
                true,
                before_state_commit,
            )
            .await?;
            Ok(())
        })
    }

    /// Acquire a shared session-level advisory lock on `@state` blocking `move:*` reservations
    /// while loading/bootstrapping `host:*` keys.
    pub fn acquire_startup_key_fence(&self) -> Result<StartupKeyLoadFence, StoreError> {
        umbel_store::blocking::check()?;
        StartupKeyLoadFence::acquire(&self.ctx)
    }

    /// Acquire the exclusive `deployment-instances` advisory lock for host-key bootstrap/anchor.
    pub fn acquire_host_key_bootstrap_lock(
        &self,
    ) -> Result<super::rotation_reconcile::HostKeyBootstrapLock, StoreError> {
        umbel_store::blocking::check()?;
        super::rotation_reconcile::HostKeyBootstrapLock::acquire(&self.ctx)
    }

    /// Whether `@state` already holds the `host-keys:sealed` anchor row.
    pub fn has_sealed_keys_anchor(&self) -> Result<bool, StoreError> {
        super::rotation_reconcile::has_sealed_keys_anchor_impl(&self.ctx)
    }

    /// Remove `instance_id` on clean shutdown under the `deployment-instances` advisory lock.
    pub fn deregister_instance(&self, instance_id: &str) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        super::rotation_reconcile::reject_reserved_move_instance_id(instance_id)?;
        let check_authority = self.ctx.key_namespace().is_none();
        let conn = self.ctx.pool().connect_dedicated()?;
        let peer_ip = conn.peer_ip();
        let id = instance_id.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            if check_authority {
                let _ =
                    super::authority::verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip).await?;
            }
            tx.execute(
                &format!(
                    "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }
}
