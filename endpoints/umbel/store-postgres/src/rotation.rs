//! Crash-safe 4-step epoch rotation, dedicated-connection rotation lease, reference-checked
//! epoch destruction and [`PgKeyAdmin`] (phase 6 specification, section 4.7; D138, D149).
//!
//! Rotation executes in four crash-safe steps under a session-level advisory lock held on a
//! dedicated connection outside the pool:
//! 1. **Create:** write a new wrapped epoch key `E+1` under the period key (`created`).
//! 2. **Switch:** under `<schema>.head FOR UPDATE`, set `current_epoch = E+1` and add `E+1` to
//!    `live_epochs`; mark `E+1` `current` in `umbel_meta.epochs` and the keyring.
//! 3. **Rewrap in batches:** under `<schema>.head FOR UPDATE`, rewrap up to `batch_limit` (at most
//!    256) rows still on older epochs, verifying each row's mirror and recomputing lookup columns.
//! 4. **Retire:** when zero rows remain on an older epoch `E`, remove `E` from `live_epochs` and
//!    mark it `retired`.
//!
//! Destruction counts every row across all 17 epoch-bearing space tables inside one locked
//! transaction, refusing with [`StoreError::EpochInUse`] if any row remains; otherwise deletes
//! the keyring entry, bumps `generation`, and destroys the period key in the key service once no
//! live epoch key references it.

use std::collections::HashMap;
use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store::admin::{KeyAdmin, KeyEpochStatus, RotateStepResult};

use crate::clock::{PgClock, system_clock};
use crate::connect::{PgDedicatedConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{Keyring, PeriodAllocation};
use crate::migrate::verify_space_rotation_rls;
use crate::rotation_rows::{
    RewrapCtx, count_rows_below_epoch, count_rows_on_epoch, rewrap_batch,
    tables_with_rows_below_epoch,
};
use crate::schema::SchemaName;
use crate::seal::{EpochKey, LookupKey, derive_space_lookup_key};
use crate::tx::{
    HeadRow, TxAccess, TxMode, begin_read_tx, begin_write_tx, check_readable_head, lock_head,
    read_head_raw,
};

/// Maximum rows rewrapped per [`KeyAdmin::rotate_step`] transaction (section 4.7 step 3).
pub const MAX_ROTATE_BATCH: u32 = 256;
/// Default rotation interval in hours (section 2.1).
pub const DEFAULT_ROTATE_HOURS: u64 = 24;

pub use crate::rotation_ops::RotationLease;
pub(crate) use crate::rotation_ops::SharedExportLease;
use crate::rotation_ops::{
    BeginEpochOutcome, BeginEpochPartialError, DestroyEpochPartialError, ReconcilePartialError,
    RotateStepPartialError, ensure_space_rotatable, tag_keyring_unavailable,
};

/// PostgreSQL implementation of [`KeyAdmin`] for one space (section 4.7).
#[derive(Clone)]
pub struct PgKeyAdmin {
    pub(crate) content_pool: PgPool,
    pub(crate) keyring: Arc<Keyring>,
    pub(crate) backend_id: String,
    pub(crate) space_id: String,
    pub(crate) schema: SchemaName,
    pub(crate) rotate_hours: u64,
    pub(crate) clock: Arc<dyn PgClock>,
    #[cfg(feature = "testkit")]
    pub(crate) commit_fault: crate::tx::CommitFaultSlot,
}

impl std::fmt::Debug for PgKeyAdmin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgKeyAdmin")
            .field("backend_id", &self.backend_id)
            .field("schema", &self.schema)
            .field("rotate_hours", &self.rotate_hours)
            .finish_non_exhaustive()
    }
}

impl PgKeyAdmin {
    /// Create a [`PgKeyAdmin`] for one space on `content_pool` backed by `keyring`.
    #[must_use]
    pub fn new(
        content_pool: PgPool,
        keyring: Arc<Keyring>,
        backend_id: impl Into<String>,
        space_id: impl Into<String>,
        schema: SchemaName,
        rotate_hours: u64,
    ) -> Self {
        Self {
            content_pool,
            keyring,
            backend_id: backend_id.into(),
            space_id: space_id.into(),
            schema,
            rotate_hours: rotate_hours.max(1),
            clock: system_clock(),
            #[cfg(feature = "testkit")]
            commit_fault: crate::tx::new_commit_fault_slot(),
        }
    }

    /// Arm a one-shot lost-`COMMIT` fault on the next switch or rewrap commit (`testkit` only).
    #[cfg(feature = "testkit")]
    pub fn inject_next_commit_fault(&self, fault: crate::tx::CommitFault) {
        *self
            .commit_fault
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(fault);
    }

    /// Attach an explicit [`PgClock`] (for CLI command clocks and deterministic tests).
    ///
    /// Callers using a custom clock should share the same [`Arc<dyn PgClock>`] with the backing
    /// keyring so scheduled period bucket boundaries and `period_keys.created_at` stay aligned.
    #[must_use]
    pub fn with_clock(mut self, clock: Arc<dyn PgClock>) -> Self {
        self.clock = clock;
        self
    }

    pub(crate) fn now_ms(&self) -> i64 {
        self.clock.now_ms()
    }

    /// Provision epoch `1` for a newly created, empty space — or verify the existing current epoch
    /// key on an already-provisioned space without ever regenerating missing key material.
    ///
    /// If `umbel_meta.epochs` already records an epoch for this space, or any epoch-bearing table
    /// already holds rows, this method calls [`Self::verify_current_epoch`] and fails closed with
    /// [`StoreError::EpochMissing`] if the keyring lacks the recorded key.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] if an already-provisioned space is missing its key; database
    /// or keyring errors.
    pub fn initialize_epoch(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.initialize_epoch_locked(&lease);
        lease.release();
        res
    }

    /// Verify on space open that the space's `head.current_epoch` key is present and unwrappable
    /// in the keyring, failing closed with [`StoreError::EpochMissing`] if missing.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / database or keyring errors.
    pub fn verify_current_epoch(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.verify_current_epoch_locked(&lease);
        lease.release();
        res
    }

    fn verify_current_epoch_locked(&self, lease: &RotationLease) -> Result<u64, StoreError> {
        let _ = self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
            .map_err(|e| tag_keyring_unavailable(e.error))?;
        let head = self.read_head_on(lease.conn())?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }
        let current = head.current_epoch;
        // Reconcile committed metadata and safely replay any interrupted `destroyed` intents.
        let _ = self.reconcile_keyring_epochs_from_meta(lease.conn(), current)?;
        // Bypass the in-memory cache so reopen always proves the backing keyring and key service
        // can still unwrap the current epoch key.
        let _ = self
            .keyring
            .backend()
            .load_epoch_key(&self.backend_id, self.schema.as_str(), current)
            .map_err(tag_keyring_unavailable)?;
        Ok(current)
    }

    fn initialize_epoch_locked(&self, lease: &RotationLease) -> Result<u64, StoreError> {
        let head = self.read_head_on(lease.conn())?;
        let current = head.current_epoch;
        let schema = self.schema.clone();
        let already_provisioned: bool =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                verify_space_rotation_rls(&tx, &schema).await?;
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
                let existing_rows = count_rows_on_epoch(&tx, &schema, current).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(has_meta || existing_rows > 0 || current > 1)
            })?;

        if already_provisioned {
            // Existing space: NEVER generate replacement key material for an existing epoch.
            return self.verify_current_epoch_locked(lease);
        }

        let allocation = self.scheduled_period_allocation(self.now_ms());
        let (_key, _period_id) = self
            .keyring
            .ensure_epoch_key_in_allocation(
                &self.backend_id,
                self.schema.as_str(),
                current,
                allocation,
            )
            .map_err(tag_keyring_unavailable)?;
        self.keyring
            .backend()
            .mark_epoch_current(&self.backend_id, self.schema.as_str(), current)
            .map_err(tag_keyring_unavailable)?;
        self.record_meta_epoch_on(lease.conn(), current, "current", true)?;
        Ok(current)
    }

    /// Begin a new epoch (`E + 1`) under a fresh period key allocated atomically under the
    /// backend's period lock (`store-rekey --now` and conformance `Hooks::begin_epoch`, section
    /// 4.7 steps 1 & 2).
    ///
    /// Crash-safe and fresh-key guaranteed: if a prior interrupted rotation already materialized
    /// `E + 1` key bytes in the keyring (including a `PendingCreate` files entry whose key file
    /// already exists on disk, or an earlier scheduled or forced key created before this command
    /// began), this call retires that unused pre-existing epoch without ever activating it on
    /// `head`, allocates a brand-new epoch (`E + 2`) and fresh forced period
    /// (`>= FORCED_PERIOD_BASE`), and switches `head` directly from `E` to `E + 2` so no writer
    /// can ever seal under pre-existing key material. A file-less `PendingCreate` entry is
    /// upgraded directly onto a brand-new forced period and fresh key bytes at `E + 1`.
    ///
    /// # Errors
    /// [`StoreError::Busy`] / [`StoreError::Frozen`] / [`StoreError::Retired`] /
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    pub fn begin_epoch_now(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.begin_epoch_locked(&lease, PeriodAllocation::FreshNext);
        lease.release();
        res
    }

    /// Begin a new epoch (`E + 1`) under the scheduled period key for `now_ms`, atomically
    /// advancing past any period that is already `destroying` or `destroyed` under the backend's
    /// period lock.
    ///
    /// # Errors
    /// Same as [`Self::begin_epoch_now`].
    pub fn begin_epoch_scheduled(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let allocation = self.scheduled_period_allocation(self.now_ms());
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.begin_epoch_locked(&lease, allocation);
        lease.release();
        res
    }

    /// Execute rotation steps 1 (Create) and 2 (Switch) under `period_id`.
    ///
    /// # Errors
    /// Same as [`Self::begin_epoch_now`].
    pub fn begin_epoch_in_period(&self, period_id: u64) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.begin_epoch_locked(&lease, PeriodAllocation::Exact(period_id));
        lease.release();
        res
    }

    pub(crate) fn begin_epoch_locked(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<u64, StoreError> {
        self.begin_epoch_locked_detailed(lease, allocation)
            .map(|o| o.started_epoch)
            .map_err(|e| e.error)
    }

    pub(crate) fn begin_epoch_locked_detailed(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<BeginEpochOutcome, Box<BeginEpochPartialError>> {
        let pre_err = |error| {
            Box::new(BeginEpochPartialError {
                allocated_epoch: None,
                intent_epoch: None,
                recovered_epoch: None,
                committed_epoch: None,
                commit_unknown: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            })
        };
        // Refresh keyring generation and resume any pending destruction scoped to this space.
        let _ = self.keyring.force_refresh().map_err(pre_err)?;
        let _ = self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
            .map_err(|e| pre_err(e.error))?;

        let head = self.read_head_on(lease.conn()).map_err(pre_err)?;
        if head.retired_move_id.is_some() {
            return Err(pre_err(StoreError::Retired {
                to: head.retired_target,
            }));
        }

        // Reconcile committed metadata and safely replay any pending `destroyed` intents under
        // this lease BEFORE checking frozen rotatability.
        let _ = self
            .reconcile_keyring_epochs_from_meta(lease.conn(), head.current_epoch)
            .map_err(pre_err)?;
        ensure_space_rotatable(&head).map_err(pre_err)?;

        // Ensure current epoch is registered in keyring/meta before advancing, and load all
        // `umbel_meta.epochs` rows for this space so we never reuse an epoch number already marked
        // `'destroyed'` (or never-switched `'retired'`) in content metadata even after the keyring
        // entry has been deleted past the recovery window.
        let cur = head.current_epoch;
        let existing_epochs: HashMap<u64, crate::keyring::EpochEntryMeta> = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())
            .map_err(tag_keyring_unavailable)
            .map_err(pre_err)?
            .into_iter()
            .map(|e| (e.epoch, e))
            .collect();
        let meta_epochs: HashMap<u64, (String, Option<i64>)> = {
            let schema = self.schema.clone();
            lease
                .conn()
                .with_client(move |client_mutex| async move {
                    let mut client = client_mutex.lock().await;
                    let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                    let s = schema.as_str();
                    let rows = tx
                        .query(
                            "SELECT epoch, state, switched_at FROM umbel_meta.epochs \
                             WHERE schema_name OPERATOR(pg_catalog.=) $1",
                            &[&s],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    let mut map = HashMap::with_capacity(rows.len());
                    for r in rows {
                        let ep_i64: i64 = r.get(0);
                        if let Ok(ep) = u64::try_from(ep_i64) {
                            let st: String = r.get(1);
                            let sw: Option<i64> = r.get(2);
                            map.insert(ep, (st, sw));
                        }
                    }
                    Ok(map)
                })
                .map_err(pre_err)?
        };
        let mut candidate = cur
            .checked_add(1)
            .ok_or_else(|| pre_err(StoreError::Corrupt("epoch number overflow".to_owned())))?;
        let mut last_allocated: Option<u64> = None;
        let mut last_recovered: Option<u64> = None;
        let is_forced = matches!(allocation, PeriodAllocation::FreshNext);

        // Step 1: Allocate the target epoch key in the keyring BEFORE touching `<schema>.head`.
        // For `FreshNext` (`store-rekey --now`), if `candidate` already has materialized key
        // material in the keyring (including a `FilesKeyring::PendingCreate` whose key file is
        // already on disk), retire that unused epoch directly without ever activating it on `head`
        // and advance `candidate` until a brand-new epoch key and fresh forced period
        // (`>= FORCED_PERIOD_BASE`) are freshly created (a file-less `PendingCreate` upgrades in
        // place onto a fresh forced period). On subsequent scheduled rotations, also skip any
        // never-switched retired or already-destroyed candidate recorded in `umbel_meta.epochs` so
        // automatic rotation never stalls or reuses a destroyed epoch number.
        let next = loop {
            let pre_err_step = |error| {
                Box::new(BeginEpochPartialError {
                    allocated_epoch: last_allocated,
                    intent_epoch: None,
                    recovered_epoch: last_recovered,
                    committed_epoch: None,
                    commit_unknown: false,
                    cleanup_failed: false,
                    orphaned_handle: None,
                    cleanup_error: None,
                    error,
                })
            };
            if let Some((meta_st, meta_sw)) = meta_epochs.get(&candidate)
                && (meta_st == "destroyed" || (meta_st == "retired" && meta_sw.is_none()))
            {
                candidate = candidate.checked_add(1).ok_or_else(|| {
                    pre_err_step(StoreError::Corrupt("epoch number overflow".to_owned()))
                })?;
                continue;
            }
            if let Some(entry) = existing_epochs.get(&candidate)
                && entry.state == crate::keyring::EpochState::Retired
            {
                if is_forced || entry.switched_at.is_none() {
                    candidate = candidate.checked_add(1).ok_or_else(|| {
                        pre_err_step(StoreError::Corrupt("epoch number overflow".to_owned()))
                    })?;
                    continue;
                }
                return Err(pre_err_step(StoreError::Invalid(format!(
                    "pre-existing next epoch {candidate} was previously active and retired in \
                     keyring; inspect keyring/meta alignment or run `store-rekey --now`"
                ))));
            }

            let alloc = self
                .keyring
                .ensure_epoch_key_in_allocation_detailed(
                    &self.backend_id,
                    self.schema.as_str(),
                    candidate,
                    allocation,
                )
                .map_err(|alloc_err| {
                    Box::new(BeginEpochPartialError {
                        allocated_epoch: if alloc_err.allocated {
                            Some(candidate)
                        } else {
                            last_allocated
                        },
                        intent_epoch: alloc_err.intent_recorded.then_some(candidate),
                        recovered_epoch: if alloc_err.metadata_recovered {
                            Some(candidate)
                        } else {
                            last_recovered
                        },
                        committed_epoch: None,
                        commit_unknown: alloc_err.commit_unknown,
                        cleanup_failed: alloc_err.cleanup_failed,
                        orphaned_handle: alloc_err.orphaned_handle,
                        cleanup_error: alloc_err.cleanup_error,
                        error: alloc_err.error,
                    })
                })?;
            if alloc.published {
                last_allocated = Some(candidate);
            }
            if alloc.metadata_recovered {
                last_recovered = Some(candidate);
            }
            let pre_err_after_alloc = |error| {
                Box::new(BeginEpochPartialError {
                    allocated_epoch: last_allocated,
                    intent_epoch: None,
                    recovered_epoch: last_recovered,
                    committed_epoch: None,
                    commit_unknown: false,
                    cleanup_failed: false,
                    orphaned_handle: None,
                    cleanup_error: None,
                    error,
                })
            };

            if is_forced && (!alloc.created || alloc.period_id < crate::keyring::FORCED_PERIOD_BASE)
            {
                let retired_at = self.now_ms();
                self.record_meta_epoch_retired_unused_on(lease.conn(), candidate, retired_at)
                    .map_err(pre_err_after_alloc)?;
                self.keyring
                    .backend()
                    .mark_epoch_retired_at(
                        &self.backend_id,
                        self.schema.as_str(),
                        candidate,
                        retired_at,
                    )
                    .map_err(tag_keyring_unavailable)
                    .map_err(pre_err_after_alloc)?;
                candidate = candidate.checked_add(1).ok_or_else(|| {
                    pre_err_after_alloc(StoreError::Corrupt("epoch number overflow".to_owned()))
                })?;
                continue;
            }

            self.record_meta_epoch_on(lease.conn(), candidate, "created", false)
                .map_err(pre_err_after_alloc)?;
            break candidate;
        };

        let pre_err_after_alloc = |error| {
            Box::new(BeginEpochPartialError {
                allocated_epoch: last_allocated,
                intent_epoch: None,
                recovered_epoch: last_recovered,
                committed_epoch: None,
                commit_unknown: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            })
        };

        // Step 2: Switch head.current_epoch = next and add next to head.live_epochs under head lock.
        let schema = self.schema.clone();
        let next_i64 = i64::try_from(next).map_err(|_| {
            pre_err_after_alloc(StoreError::Corrupt("epoch exceeds i64".to_owned()))
        })?;
        let now = self.now_ms();
        let switch_xid: Arc<std::sync::Mutex<Option<String>>> =
            Arc::new(std::sync::Mutex::new(None));
        let switch_xid_tx = Arc::clone(&switch_xid);
        #[cfg(feature = "testkit")]
        let switch_fault = Arc::clone(&self.commit_fault);
        let expected_cur = cur;
        let switch_res = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let head = lock_head(&tx, &schema).await?;
            ensure_space_rotatable(&head)?;
            if head.current_epoch != expected_cur {
                return Err(StoreError::Busy);
            }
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
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET current_epoch = $1, live_epochs = $2 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&next_i64, &live],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, switched_at) \
                 VALUES ($1, $2, 'current', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'current', switched_at = $3",
                &[&s, &next_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let xid_text = crate::tx::current_xact_id_text(&tx).await?;
            #[cfg(feature = "testkit")]
            let fault = crate::tx::take_commit_fault(&switch_fault);
            #[cfg(feature = "testkit")]
            let xid_text = if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown)) {
                "0".to_owned()
            } else {
                xid_text
            };
            *switch_xid_tx
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(xid_text);
            #[cfg(feature = "testkit")]
            crate::tx::commit_maybe_fault(tx, fault).await?;
            #[cfg(not(feature = "testkit"))]
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });
        if let Err(error) = switch_res {
            let xid = switch_xid
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            return Err(match xid {
                Some(ref x) => {
                    match crate::tx::query_xact_outcome(&self.content_pool, &TxAccess::Rotation, x)
                    {
                        crate::tx::PgXactOutcome::Committed => Box::new(BeginEpochPartialError {
                            allocated_epoch: last_allocated,
                            intent_epoch: None,
                            recovered_epoch: last_recovered,
                            committed_epoch: Some(next),
                            commit_unknown: false,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error,
                        }),
                        crate::tx::PgXactOutcome::Aborted => Box::new(BeginEpochPartialError {
                            allocated_epoch: last_allocated,
                            intent_epoch: None,
                            recovered_epoch: last_recovered,
                            committed_epoch: None,
                            commit_unknown: false,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error,
                        }),
                        crate::tx::PgXactOutcome::Unknown => Box::new(BeginEpochPartialError {
                            allocated_epoch: last_allocated,
                            intent_epoch: None,
                            recovered_epoch: last_recovered,
                            committed_epoch: None,
                            commit_unknown: true,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error,
                        }),
                    }
                }
                None => pre_err_after_alloc(error),
            });
        }

        // Mark `next` `current` in the keyring (space head ALREADY committed `next`).
        if let Err(error) =
            self.keyring
                .backend()
                .mark_epoch_current(&self.backend_id, self.schema.as_str(), next)
        {
            return Err(Box::new(BeginEpochPartialError {
                allocated_epoch: last_allocated,
                intent_epoch: None,
                recovered_epoch: last_recovered,
                committed_epoch: Some(next),
                commit_unknown: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            }));
        }
        Ok(BeginEpochOutcome {
            started_epoch: next,
            allocated_epoch: last_allocated,
            recovered_epoch: last_recovered,
        })
    }

    /// Compute the scheduled period bucket for `now_ms`. Callers using a custom [`PgClock`]
    /// must attach the same clock instance to both [`PgKeyAdmin`] and its [`KeyringBackend`]
    /// so `window_start_ms` and persisted period `created_at` timestamps stay aligned.
    pub(crate) fn scheduled_period_allocation(&self, now_ms: i64) -> PeriodAllocation {
        let interval_ms = self.rotate_hours.saturating_mul(3_600_000).max(1);
        let non_neg = u64::try_from(now_ms).unwrap_or(0);
        let scheduled = non_neg / interval_ms;
        let window_start_ms =
            i64::try_from(scheduled.saturating_mul(interval_ms)).unwrap_or(i64::MAX);
        PeriodAllocation::ActiveOrNext {
            scheduled,
            window_start_ms,
        }
    }

    /// Read the space's `<schema>.head` row without rejecting retired spaces so rotation entry
    /// points can replay committed `destroyed` intents before enforcing frozen/retired rules.
    pub(crate) fn read_head_on(&self, conn: &PgDedicatedConnection) -> Result<HeadRow, StoreError> {
        let schema = self.schema.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })
    }

    fn record_meta_epoch_on(
        &self,
        conn: &PgDedicatedConnection,
        epoch: u64,
        state: &'static str,
        set_switched: bool,
    ) -> Result<(), StoreError> {
        let schema = self.schema.clone();
        let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
        let now = self.now_ms();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let s = schema.as_str();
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

    /// Record a skipped pre-existing unused epoch in `umbel_meta.epochs` as `'retired'` with
    /// `switched_at = NULL`, so forced rekey never activates it on `<schema>.head`.
    fn record_meta_epoch_retired_unused_on(
        &self,
        conn: &PgDedicatedConnection,
        epoch: u64,
        retired_at: i64,
    ) -> Result<(), StoreError> {
        let schema = self.schema.clone();
        let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let s = schema.as_str();
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, switched_at, retired_at) \
                 VALUES ($1, $2, 'retired', $3, NULL, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'retired', retired_at = $3",
                &[&s, &ep_i64, &retired_at],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    fn preload_epoch_keys(
        &self,
        epochs: &[u64],
    ) -> Result<HashMap<u64, (EpochKey, LookupKey)>, StoreError> {
        let mut map = HashMap::with_capacity(epochs.len());
        for &ep in epochs {
            let ek = self
                .keyring
                .epoch_key(&self.backend_id, self.schema.as_str(), ep)?;
            let lk = derive_space_lookup_key(&ek, &self.space_id, ep);
            map.insert(ep, (ek, lk));
        }
        Ok(map)
    }
}

impl KeyAdmin for PgKeyAdmin {
    fn status(&self) -> Result<KeyEpochStatus, StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.content_pool.inner().clone();
        let schema = self.schema.clone();
        let head = self.content_pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let head = check_readable_head(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })?;
        self.status_from_head(&head)
    }

    fn rotate_step(&self, batch_limit: u32) -> Result<RotateStepResult, StoreError> {
        umbel_store::blocking::check()?;
        if batch_limit == 0 {
            return Err(StoreError::invalid("rotate_step batch_limit must be >= 1"));
        }
        let budget = batch_limit.min(MAX_ROTATE_BATCH);
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.rotate_step_locked(&lease, budget);
        lease.release();
        res
    }

    fn destroy_epoch(&self, epoch: u64) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        if epoch == 0 {
            return Err(StoreError::EpochMissing { epoch });
        }
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.destroy_epoch_locked(&lease, epoch);
        lease.release();
        res
    }
}

impl PgKeyAdmin {
    /// Verify under `head FOR UPDATE` and step 4b RLS readiness that `epoch` is neither the
    /// current epoch, nor listed in `head.live_epochs`, nor referenced by any row across all 17
    /// epoch-bearing tables before replaying a committed `destroyed` intent into the keyring.
    fn verify_epoch_unreferenced_for_replay(
        &self,
        conn: &PgDedicatedConnection,
        epoch: u64,
    ) -> Result<(), StoreError> {
        let schema = self.schema.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let head = lock_head(&tx, &schema).await?;
            if epoch == head.current_epoch || head.live_epochs.contains(&epoch) {
                return Err(StoreError::Corrupt(format!(
                    "umbel_meta.epochs marks epoch {epoch} destroyed, but `{}` head still \
                     references it (current={}, live={:?})",
                    schema.as_str(),
                    head.current_epoch,
                    head.live_epochs
                )));
            }
            let rows = count_rows_on_epoch(&tx, &schema, epoch).await?;
            if rows > 0 {
                return Err(StoreError::Corrupt(format!(
                    "umbel_meta.epochs marks epoch {epoch} destroyed, but `{}` still has \
                     {rows} row(s) referencing it",
                    schema.as_str()
                )));
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    /// Reconcile committed `umbel_meta.epochs` states (`current`, `retired`, `destroyed`) into the
    /// keyring, safely validating and replaying any interrupted destruction intents under the head
    /// lock and failing closed on missing or incompatible current-epoch entries.
    ///
    /// Returns the set of epochs whose pending keyring destruction was completed during this call.
    pub(crate) fn reconcile_keyring_epochs_from_meta(
        &self,
        conn: &PgDedicatedConnection,
        current_epoch: u64,
    ) -> Result<std::collections::HashSet<u64>, StoreError> {
        self.reconcile_keyring_epochs_from_meta_detailed(conn, current_epoch)
            .map(|v| v.into_iter().collect())
            .map_err(|e| e.error)
    }

    pub(crate) fn reconcile_keyring_epochs_from_meta_detailed(
        &self,
        conn: &PgDedicatedConnection,
        current_epoch: u64,
    ) -> Result<Vec<u64>, ReconcilePartialError> {
        let pre_err = |error| ReconcilePartialError {
            replayed_destroyed: Vec::new(),
            uncertain_epoch: None,
            commit_unknown: false,
            error,
        };
        type MetaEpochRow = (u64, String, Option<i64>);
        let schema = self.schema.clone();
        let (head_live, meta_rows): (Vec<u64>, Vec<MetaEpochRow>) = conn
            .with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                let head = read_head_raw(&tx, &schema).await?;
                let s = schema.as_str();
                let rows = tx
                    .query(
                        "SELECT epoch, state, retired_at FROM umbel_meta.epochs \
                         WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                           AND state IN ('current', 'retired', 'destroyed') \
                         ORDER BY epoch ASC",
                        &[&s],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let ep_i64: i64 = r.get(0);
                    let ep = u64::try_from(ep_i64).map_err(|_| {
                        StoreError::Corrupt("negative epoch in umbel_meta.epochs".to_owned())
                    })?;
                    let st: String = r.get(1);
                    let retired_at: Option<i64> = r.get(2);
                    out.push((ep, st, retired_at));
                }
                Ok((head.live_epochs, out))
            })
            .map_err(pre_err)?;

        let keyring_epochs: HashMap<u64, crate::keyring::EpochState> = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())
            .map_err(tag_keyring_unavailable)
            .map_err(pre_err)?
            .into_iter()
            .map(|e| (e.epoch, e.state))
            .collect();

        // Always verify the active head.current_epoch exists and is not retired in the keyring.
        match keyring_epochs.get(&current_epoch) {
            None => {
                return Err(pre_err(StoreError::EpochMissing {
                    epoch: current_epoch,
                }));
            }
            Some(crate::keyring::EpochState::Retired) => {
                return Err(pre_err(StoreError::Corrupt(format!(
                    "current epoch {current_epoch} is marked retired in keyring"
                ))));
            }
            Some(crate::keyring::EpochState::Created) => {
                self.keyring
                    .backend()
                    .mark_epoch_current(&self.backend_id, self.schema.as_str(), current_epoch)
                    .map_err(tag_keyring_unavailable)
                    .map_err(pre_err)?;
            }
            Some(crate::keyring::EpochState::Current) => {}
        }

        let mut replayed_destroyed = Vec::new();
        for (ep, state, meta_retired_at) in meta_rows {
            match (state.as_str(), keyring_epochs.get(&ep)) {
                ("current", None) => {
                    return Err(ReconcilePartialError {
                        replayed_destroyed,
                        uncertain_epoch: None,
                        commit_unknown: false,
                        error: StoreError::EpochMissing { epoch: ep },
                    });
                }
                ("current", Some(crate::keyring::EpochState::Retired)) => {
                    return Err(ReconcilePartialError {
                        replayed_destroyed,
                        uncertain_epoch: None,
                        commit_unknown: false,
                        error: StoreError::Corrupt(format!(
                            "meta epoch {ep} is current but keyring marks it retired"
                        )),
                    });
                }
                ("current", Some(crate::keyring::EpochState::Created)) => {
                    if let Err(err) = self
                        .keyring
                        .backend()
                        .mark_epoch_current(&self.backend_id, self.schema.as_str(), ep)
                        .map_err(tag_keyring_unavailable)
                    {
                        return Err(ReconcilePartialError {
                            replayed_destroyed,
                            uncertain_epoch: None,
                            commit_unknown: false,
                            error: err,
                        });
                    }
                }
                (
                    "retired",
                    Some(crate::keyring::EpochState::Created | crate::keyring::EpochState::Current),
                ) => {
                    if ep == current_epoch || head_live.contains(&ep) {
                        return Err(ReconcilePartialError {
                            replayed_destroyed,
                            uncertain_epoch: None,
                            commit_unknown: false,
                            error: StoreError::Corrupt(format!(
                                "umbel_meta.epochs marks live epoch {ep} retired while head still references it"
                            )),
                        });
                    }
                    // Never copy an untrusted content-side `retired_at` when replaying retirement
                    // into the keyring: stamp the replay time `self.now_ms()` so backdated meta
                    // timestamps cannot shorten the recovery window. Refuse BEFORE persisting if
                    // `meta_retired_at > now` so a transient clock difference between instances
                    // cannot permanently wedge maintenance with `kr_ts < meta_ts`.
                    let retired_at = self.now_ms();
                    if let Some(meta_ts) = meta_retired_at
                        && meta_ts > retired_at
                    {
                        return Err(ReconcilePartialError {
                            replayed_destroyed,
                            uncertain_epoch: None,
                            commit_unknown: false,
                            error: StoreError::Corrupt(format!(
                                "umbel_meta.epochs epoch {ep} retired_at ({meta_ts}) is ahead of \
                                 current clock ({retired_at}); refusing to persist earlier keyring \
                                 retirement"
                            )),
                        });
                    }
                    if let Err(err) = self
                        .keyring
                        .backend()
                        .mark_epoch_retired_at(
                            &self.backend_id,
                            self.schema.as_str(),
                            ep,
                            retired_at,
                        )
                        .map_err(tag_keyring_unavailable)
                    {
                        return Err(ReconcilePartialError {
                            replayed_destroyed,
                            uncertain_epoch: None,
                            commit_unknown: false,
                            error: err,
                        });
                    }
                }
                ("destroyed", Some(_)) => {
                    // Validate under `head FOR UPDATE` + step 4b RLS + 17-table reference count
                    // before touching the keyring so inconsistent metadata can never destroy a
                    // live or referenced key.
                    if let Err(err) = self.verify_epoch_unreferenced_for_replay(conn, ep) {
                        return Err(ReconcilePartialError {
                            replayed_destroyed,
                            uncertain_epoch: None,
                            commit_unknown: false,
                            error: err,
                        });
                    }
                    match self.keyring.destroy_epoch_key_detailed(
                        &self.backend_id,
                        self.schema.as_str(),
                        ep,
                    ) {
                        Ok(_) => {
                            replayed_destroyed.push(ep);
                        }
                        Err(err) if matches!(err.error, StoreError::EpochMissing { .. }) => {}
                        Err(err) => {
                            return Err(ReconcilePartialError {
                                replayed_destroyed,
                                uncertain_epoch: Some(ep),
                                commit_unknown: err.commit_unknown,
                                error: tag_keyring_unavailable(err.error),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(replayed_destroyed)
    }

    pub(crate) fn rotate_step_locked(
        &self,
        lease: &RotationLease,
        budget: u32,
    ) -> Result<RotateStepResult, StoreError> {
        self.rotate_step_locked_detailed(lease, budget)
            .map(|(step, _live)| step)
            .map_err(|e| e.error)
    }

    pub(crate) fn rotate_step_locked_detailed(
        &self,
        lease: &RotationLease,
        budget: u32,
    ) -> Result<(RotateStepResult, Vec<u64>), RotateStepPartialError> {
        let pre_err = |error| RotateStepPartialError {
            committed: None,
            committed_live_epochs: None,
            commit_unknown: false,
            error,
        };
        // Section 4.7: check keyring generation before every rotation step.
        let _ = self.keyring.force_refresh().map_err(pre_err)?;
        let _ = self
            .keyring
            .backend()
            .resume_pending_destructions_detailed(Some((&self.backend_id, self.schema.as_str())))
            .map_err(|e| pre_err(e.error))?;

        let head = self.read_head_on(lease.conn()).map_err(pre_err)?;
        if head.retired_move_id.is_some() {
            return Err(pre_err(StoreError::Retired {
                to: head.retired_target,
            }));
        }

        // Reconcile any previously committed current/retired/destroyed epoch metadata into the
        // keyring BEFORE checking frozen rotatability or completion.
        let _ = self
            .reconcile_keyring_epochs_from_meta(lease.conn(), head.current_epoch)
            .map_err(pre_err)?;
        ensure_space_rotatable(&head).map_err(pre_err)?;

        let old_epochs: Vec<u64> = head
            .live_epochs
            .iter()
            .copied()
            .filter(|&e| e < head.current_epoch)
            .collect();
        if old_epochs.is_empty() {
            let is_singleton = head.live_epochs.len() == 1
                && head.live_epochs.first().copied() == Some(head.current_epoch);
            if !is_singleton {
                return Err(pre_err(StoreError::Corrupt(format!(
                    "head live_epochs {:?} is not singleton [{}] for {}",
                    head.live_epochs,
                    head.current_epoch,
                    self.schema.as_str()
                ))));
            }
            let remaining = self
                .count_rows_below_epoch_on(lease.conn(), head.current_epoch)
                .map_err(pre_err)?;
            return Ok((
                RotateStepResult {
                    rotated_rows: 0,
                    remaining_rows: remaining,
                    completed: remaining == 0,
                },
                head.live_epochs,
            ));
        }

        // Preload every live epoch key synchronously before taking `head FOR UPDATE`.
        let mut all_needed = old_epochs.clone();
        all_needed.push(head.current_epoch);
        let epoch_keys = self.preload_epoch_keys(&all_needed).map_err(pre_err)?;

        let schema = self.schema.clone();
        let space_id = self.space_id.clone();
        let current_epoch = head.current_epoch;
        let clock = Arc::clone(&self.clock);

        type BatchCommitMeta = (String, RotateStepResult, Vec<u64>);
        let batch_meta: Arc<std::sync::Mutex<Option<BatchCommitMeta>>> =
            Arc::new(std::sync::Mutex::new(None));
        let batch_meta_tx = Arc::clone(&batch_meta);
        #[cfg(feature = "testkit")]
        let batch_fault = Arc::clone(&self.commit_fault);
        let batch_res = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let locked_head = lock_head(&tx, &schema).await?;
            ensure_space_rotatable(&locked_head)?;
            if locked_head.current_epoch != current_epoch {
                return Err(StoreError::Busy);
            }

            let (cur_ek, cur_lk) =
                epoch_keys
                    .get(&current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: current_epoch,
                    })?;
            let ctx = RewrapCtx {
                space_id: &space_id,
                schema: &schema,
                current_epoch,
                current_key: cur_ek,
                current_lk: cur_lk,
                epoch_keys: &epoch_keys,
            };

            // Step 3: rewrap up to `budget` rows in PK order under the head lock.
            let before_remaining = count_rows_below_epoch(&tx, &schema, current_epoch).await?;
            let rotated = rewrap_batch(&tx, &ctx, budget).await?;
            let remaining = count_rows_below_epoch(&tx, &schema, current_epoch).await?;
            if (rotated == 0 && remaining > 0)
                || (before_remaining > 0 && remaining >= before_remaining)
            {
                let stuck = tables_with_rows_below_epoch(&tx, &schema, current_epoch).await?;
                return Err(StoreError::Corrupt(format!(
                    "cannot rewrap {remaining} remaining row(s) below epoch {current_epoch} in \
                     table(s) [{}]",
                    stuck.join(", ")
                )));
            }

            // Step 4: retire every old epoch with zero remaining references.
            let mut retired = Vec::new();
            let mut kept_live: Vec<i64> = Vec::with_capacity(locked_head.live_epochs.len());
            for &ep in &locked_head.live_epochs {
                if ep < current_epoch {
                    let cnt = count_rows_on_epoch(&tx, &schema, ep).await?;
                    if cnt == 0 {
                        retired.push(ep);
                        continue;
                    }
                }
                kept_live.push(
                    i64::try_from(ep)
                        .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?,
                );
            }
            kept_live.sort_unstable();
            kept_live.dedup();

            let retired_with_ts = if !retired.is_empty() {
                let meta_now = clock.now_ms();
                let s = schema.as_str();
                tx.execute(
                    &format!(
                        "UPDATE {s}.head SET live_epochs = $1 \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[&kept_live],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let mut retired_with_ts: Vec<(u64, i64)> = Vec::with_capacity(retired.len());
                for &ep in &retired {
                    let ep_i64 = i64::try_from(ep)
                        .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                    tx.execute(
                        "INSERT INTO umbel_meta.epochs \
                         (schema_name, epoch, state, created_at, retired_at) \
                         VALUES ($1, $2, 'retired', $3, $3) \
                         ON CONFLICT (schema_name, epoch) DO UPDATE \
                         SET state = 'retired', \
                             retired_at = $3",
                        &[&s, &ep_i64, &meta_now],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    retired_with_ts.push((ep, meta_now));
                }
                retired_with_ts
            } else {
                Vec::new()
            };

            let kept_live_u64: Vec<u64> = kept_live
                .iter()
                .filter_map(|&v| u64::try_from(v).ok())
                .collect();
            let completed = remaining == 0
                && kept_live.len() == 1
                && kept_live.first().copied() == i64::try_from(current_epoch).ok();
            let step = RotateStepResult {
                rotated_rows: rotated,
                remaining_rows: remaining,
                completed,
            };
            let xid_text = crate::tx::current_xact_id_text(&tx).await?;
            #[cfg(feature = "testkit")]
            let fault = crate::tx::take_commit_fault(&batch_fault);
            #[cfg(feature = "testkit")]
            let xid_text = if matches!(fault, Some(crate::tx::CommitFault::LostAckUnknown)) {
                "0".to_owned()
            } else {
                xid_text
            };
            *batch_meta_tx
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                Some((xid_text, step, kept_live_u64.clone()));
            #[cfg(feature = "testkit")]
            crate::tx::commit_maybe_fault(tx, fault).await?;
            #[cfg(not(feature = "testkit"))]
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((step, kept_live_u64, retired_with_ts))
        });

        let (committed_step, committed_live_epochs, newly_retired) = match batch_res {
            Ok(res) => res,
            Err(error) => {
                let stashed = batch_meta
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take();
                return Err(match stashed {
                    Some((xid, step, kept_live_u64)) => match crate::tx::query_xact_outcome(
                        &self.content_pool,
                        &TxAccess::Rotation,
                        &xid,
                    ) {
                        crate::tx::PgXactOutcome::Committed => RotateStepPartialError {
                            committed: Some(step),
                            committed_live_epochs: Some(kept_live_u64),
                            commit_unknown: false,
                            error,
                        },
                        crate::tx::PgXactOutcome::Aborted => RotateStepPartialError {
                            committed: None,
                            committed_live_epochs: None,
                            commit_unknown: false,
                            error,
                        },
                        crate::tx::PgXactOutcome::Unknown => RotateStepPartialError {
                            committed: None,
                            committed_live_epochs: None,
                            commit_unknown: true,
                            error,
                        },
                    },
                    None => pre_err(error),
                });
            }
        };

        for (ep, meta_retired_at_ms) in newly_retired {
            let kr_retired_at_ms = self.now_ms().max(meta_retired_at_ms);
            if let Err(error) = self.keyring.backend().mark_epoch_retired_at(
                &self.backend_id,
                self.schema.as_str(),
                ep,
                kr_retired_at_ms,
            ) {
                return Err(RotateStepPartialError {
                    committed: Some(committed_step),
                    committed_live_epochs: Some(committed_live_epochs),
                    commit_unknown: false,
                    error,
                });
            }
        }

        Ok((committed_step, committed_live_epochs))
    }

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
        let head = self.read_head_on(lease.conn()).map_err(known_err)?;
        if head.retired_move_id.is_some() {
            return Err(known_err(StoreError::Retired {
                to: head.retired_target,
            }));
        }
        let replayed = self
            .reconcile_keyring_epochs_from_meta_detailed(lease.conn(), head.current_epoch)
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
        let destroy_xid: Arc<std::sync::Mutex<Option<String>>> =
            Arc::new(std::sync::Mutex::new(None));
        let destroy_xid_tx = Arc::clone(&destroy_xid);
        let content_res = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let head = lock_head(&tx, &schema).await?;
            ensure_space_rotatable(&head)?;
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
