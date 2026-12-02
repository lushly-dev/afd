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

use crate::connect::{PgDedicatedConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{Keyring, PeriodAllocation};
use crate::keyservice::now_ms;
use crate::migrate::verify_space_rotation_rls;
use crate::rotation_rows::{
    RewrapCtx, count_rows_below_epoch, count_rows_on_epoch, rewrap_batch,
    tables_with_rows_below_epoch,
};
use crate::schema::SchemaName;
use crate::seal::{EpochKey, LookupKey, derive_space_lookup_key};
use crate::tx::{
    AdvisoryNamespace, HeadRow, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
    check_readable_head, lock_head, read_head_raw,
};

/// Maximum rows rewrapped per [`KeyAdmin::rotate_step`] transaction (section 4.7 step 3).
pub const MAX_ROTATE_BATCH: u32 = 256;
/// Default rotation interval in hours (section 2.1).
pub const DEFAULT_ROTATE_HOURS: u64 = 24;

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

    /// Async variant of [`Self::verify_alive`] for callers already executing inside `PgRuntime`.
    pub(crate) async fn verify_alive_async(&self) -> Result<(), StoreError> {
        let client = self.conn.client().lock().await;
        if client.is_closed() {
            return Err(StoreError::Unavailable { retryable: true });
        }
        client
            .simple_query("SELECT 1")
            .await
            .map_err(|_| StoreError::Unavailable { retryable: true })?;
        Ok(())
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

/// PostgreSQL implementation of [`KeyAdmin`] for one space (section 4.7).
#[derive(Clone)]
pub struct PgKeyAdmin {
    content_pool: PgPool,
    keyring: Arc<Keyring>,
    backend_id: String,
    space_id: String,
    schema: SchemaName,
    rotate_hours: u64,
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
        }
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
            .resume_pending_destructions()
            .map_err(tag_keyring_unavailable)?;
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

        let scheduled = self.scheduled_period_id(now_ms());
        let (_key, _period_id) = self
            .keyring
            .ensure_epoch_key_in_allocation(
                &self.backend_id,
                self.schema.as_str(),
                current,
                PeriodAllocation::ActiveOrNext { scheduled },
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
    /// Crash-safe: if a previous run crashed after creating `E + 1` in the keyring and before
    /// switching `head.current_epoch`, this call reuses that `created` epoch and completes the
    /// switch.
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
        let scheduled = self.scheduled_period_id(now_ms());
        let lease = RotationLease::acquire(&self.content_pool, &self.schema)?;
        let res = self.begin_epoch_locked(&lease, PeriodAllocation::ActiveOrNext { scheduled });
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

    fn begin_epoch_locked(
        &self,
        lease: &RotationLease,
        allocation: PeriodAllocation,
    ) -> Result<u64, StoreError> {
        // Refresh keyring generation and resume any pending period-key destruction first.
        let _ = self.keyring.force_refresh()?;
        let _ = self.keyring.backend().resume_pending_destructions()?;

        let head = self.read_head_on(lease.conn())?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }

        // Reconcile committed metadata and safely replay any pending `destroyed` intents under
        // this lease BEFORE checking frozen rotatability.
        let _ = self.reconcile_keyring_epochs_from_meta(lease.conn(), head.current_epoch)?;
        ensure_space_rotatable(&head)?;

        // Ensure current epoch is registered in keyring/meta before advancing.
        let cur = head.current_epoch;
        let next = cur
            .checked_add(1)
            .ok_or_else(|| StoreError::Corrupt("epoch number overflow".to_owned()))?;

        // Step 1: Create wrapped epoch key E+1 under the chosen period (idempotent on recovery).
        let _ = self.keyring.ensure_epoch_key_in_allocation(
            &self.backend_id,
            self.schema.as_str(),
            next,
            allocation,
        )?;
        self.record_meta_epoch_on(lease.conn(), next, "created", false)?;

        // Step 2: Switch head.current_epoch = E+1 and add E+1 to head.live_epochs under head lock.
        let schema = self.schema.clone();
        let next_i64 =
            i64::try_from(next).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let head = lock_head(&tx, &schema).await?;
            ensure_space_rotatable(&head)?;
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
            let now = now_ms();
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

        // Mark E+1 `current` in the keyring (if crashed here, next rotate_step reconciles).
        self.keyring
            .backend()
            .mark_epoch_current(&self.backend_id, self.schema.as_str(), next)?;
        Ok(next)
    }

    fn scheduled_period_id(&self, now_ms: i64) -> u64 {
        let interval_ms = self.rotate_hours.saturating_mul(3_600_000).max(1);
        let non_neg = u64::try_from(now_ms).unwrap_or(0);
        non_neg / interval_ms
    }

    /// Read the space's `<schema>.head` row without rejecting retired spaces so rotation entry
    /// points can replay committed `destroyed` intents before enforcing frozen/retired rules.
    fn read_head_on(&self, conn: &PgDedicatedConnection) -> Result<HeadRow, StoreError> {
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
        let interval_ms =
            i64::try_from(self.rotate_hours.saturating_mul(3_600_000)).unwrap_or(i64::MAX);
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
    fn reconcile_keyring_epochs_from_meta(
        &self,
        conn: &PgDedicatedConnection,
        current_epoch: u64,
    ) -> Result<std::collections::HashSet<u64>, StoreError> {
        let schema = self.schema.clone();
        let meta_rows: Vec<(u64, String)> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let s = schema.as_str();
            let rows = tx
                .query(
                    "SELECT epoch, state FROM umbel_meta.epochs \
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
                out.push((ep, st));
            }
            Ok(out)
        })?;

        let keyring_epochs: HashMap<u64, crate::keyring::EpochState> = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())
            .map_err(tag_keyring_unavailable)?
            .into_iter()
            .map(|e| (e.epoch, e.state))
            .collect();

        // Always verify the active head.current_epoch exists and is not retired in the keyring.
        match keyring_epochs.get(&current_epoch) {
            None => {
                return Err(StoreError::EpochMissing {
                    epoch: current_epoch,
                });
            }
            Some(crate::keyring::EpochState::Retired) => {
                return Err(StoreError::Corrupt(format!(
                    "current epoch {current_epoch} is marked retired in keyring"
                )));
            }
            Some(crate::keyring::EpochState::Created) => {
                self.keyring
                    .backend()
                    .mark_epoch_current(&self.backend_id, self.schema.as_str(), current_epoch)
                    .map_err(tag_keyring_unavailable)?;
            }
            Some(crate::keyring::EpochState::Current) => {}
        }

        let mut replayed_destroyed = std::collections::HashSet::new();
        for (ep, state) in meta_rows {
            match (state.as_str(), keyring_epochs.get(&ep)) {
                ("current", None) => return Err(StoreError::EpochMissing { epoch: ep }),
                ("current", Some(crate::keyring::EpochState::Retired)) => {
                    return Err(StoreError::Corrupt(format!(
                        "meta epoch {ep} is current but keyring marks it retired"
                    )));
                }
                ("current", Some(crate::keyring::EpochState::Created)) => {
                    self.keyring
                        .backend()
                        .mark_epoch_current(&self.backend_id, self.schema.as_str(), ep)
                        .map_err(tag_keyring_unavailable)?;
                }
                (
                    "retired",
                    Some(crate::keyring::EpochState::Created | crate::keyring::EpochState::Current),
                ) => {
                    self.keyring
                        .backend()
                        .mark_epoch_retired(&self.backend_id, self.schema.as_str(), ep)
                        .map_err(tag_keyring_unavailable)?;
                }
                ("destroyed", Some(_)) => {
                    // Validate under `head FOR UPDATE` + step 4b RLS + 17-table reference count
                    // before touching the keyring so inconsistent metadata can never destroy a
                    // live or referenced key.
                    self.verify_epoch_unreferenced_for_replay(conn, ep)?;
                    match self
                        .keyring
                        .destroy_epoch_key(&self.backend_id, self.schema.as_str(), ep)
                        .map_err(tag_keyring_unavailable)
                    {
                        Ok(_) => {
                            replayed_destroyed.insert(ep);
                        }
                        Err(StoreError::EpochMissing { .. }) => {}
                        Err(err) => return Err(err),
                    }
                }
                _ => {}
            }
        }
        Ok(replayed_destroyed)
    }

    fn rotate_step_locked(
        &self,
        lease: &RotationLease,
        budget: u32,
    ) -> Result<RotateStepResult, StoreError> {
        // Section 4.7: check keyring generation before every rotation step.
        let _ = self.keyring.force_refresh()?;
        let _ = self.keyring.backend().resume_pending_destructions()?;

        let head = self.read_head_on(lease.conn())?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }

        // Reconcile any previously committed current/retired/destroyed epoch metadata into the
        // keyring BEFORE checking frozen rotatability or completion.
        let _ = self.reconcile_keyring_epochs_from_meta(lease.conn(), head.current_epoch)?;
        ensure_space_rotatable(&head)?;

        let old_epochs: Vec<u64> = head
            .live_epochs
            .iter()
            .copied()
            .filter(|&e| e < head.current_epoch)
            .collect();
        if old_epochs.is_empty() {
            return Ok(RotateStepResult {
                rotated_rows: 0,
                remaining_rows: 0,
                completed: true,
            });
        }

        // Preload every live epoch key synchronously before taking `head FOR UPDATE`.
        let mut all_needed = old_epochs.clone();
        all_needed.push(head.current_epoch);
        let epoch_keys = self.preload_epoch_keys(&all_needed)?;

        let schema = self.schema.clone();
        let space_id = self.space_id.clone();
        let current_epoch = head.current_epoch;

        let (rotated_rows, remaining_rows, newly_retired) =
            lease.conn().with_client(move |client_mutex| async move {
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
                let rotated = rewrap_batch(&tx, &ctx, budget).await?;
                let remaining = count_rows_below_epoch(&tx, &schema, current_epoch).await?;
                if rotated == 0 && remaining > 0 {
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

                if !retired.is_empty() {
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
                    let now = now_ms();
                    for &ep in &retired {
                        let ep_i64 = i64::try_from(ep)
                            .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                        tx.execute(
                            "INSERT INTO umbel_meta.epochs \
                             (schema_name, epoch, state, created_at, retired_at) \
                             VALUES ($1, $2, 'retired', $3, $3) \
                             ON CONFLICT (schema_name, epoch) DO UPDATE \
                             SET state = 'retired', \
                                 retired_at = COALESCE(umbel_meta.epochs.retired_at, $3)",
                            &[&s, &ep_i64, &now],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((rotated, remaining, retired))
            })?;

        for ep in newly_retired {
            self.keyring.backend().mark_epoch_retired(
                &self.backend_id,
                self.schema.as_str(),
                ep,
            )?;
        }

        Ok(RotateStepResult {
            rotated_rows,
            remaining_rows,
            completed: remaining_rows == 0,
        })
    }

    fn destroy_epoch_locked(&self, lease: &RotationLease, epoch: u64) -> Result<(), StoreError> {
        let _ = self.keyring.force_refresh()?;
        let finished_target_marker = self.keyring.backend().finish_pending_epoch_destruction(
            &self.backend_id,
            self.schema.as_str(),
            epoch,
        )?;
        let _ = self.keyring.backend().resume_pending_destructions()?;
        let head = self.read_head_on(lease.conn())?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }
        let replayed = self.reconcile_keyring_epochs_from_meta(lease.conn(), head.current_epoch)?;
        if finished_target_marker || replayed.contains(&epoch) {
            let _ = self.keyring.force_refresh()?;
            return Ok(());
        }

        // Check whether the keyring still holds this epoch; if absent, EpochMissing.
        let entries = self
            .keyring
            .backend()
            .list_epochs(&self.backend_id, self.schema.as_str())?;
        if !entries.iter().any(|e| e.epoch == epoch) {
            return Err(StoreError::EpochMissing { epoch });
        }

        // Section 4.7: in one locked transaction, verify rotation RLS visibility and count every
        // row on `epoch` across all 17 tables; any count > 0 refuses with `EpochInUse`.
        let schema = self.schema.clone();
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            verify_space_rotation_rls(&tx, &schema).await?;
            let head = lock_head(&tx, &schema).await?;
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
                &format!("UPDATE {s}.head SET live_epochs = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
                &[&kept_live],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let now = now_ms();
            tx.execute(
                "INSERT INTO umbel_meta.epochs \
                 (schema_name, epoch, state, created_at, destroyed_at) \
                 VALUES ($1, $2, 'destroyed', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE \
                 SET state = 'destroyed', destroyed_at = $3",
                &[&s, &ep_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;

        // Delete the keyring entry, bump generation, destroy the period key if unreferenced,
        // and immediately evict & zeroize from this instance's cache.
        let _ = self
            .keyring
            .destroy_epoch_key(&self.backend_id, self.schema.as_str(), epoch)?;
        Ok(())
    }
}

fn tag_keyring_unavailable(err: StoreError) -> StoreError {
    match err {
        err @ StoreError::Unavailable { .. } => {
            StoreError::Invalid(format!("KEYRING_UNAVAILABLE: {err}"))
        }
        other => other,
    }
}

fn ensure_space_rotatable(head: &HeadRow) -> Result<(), StoreError> {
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
