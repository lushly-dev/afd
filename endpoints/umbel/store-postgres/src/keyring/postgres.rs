//! PostgreSQL-backed keyring (`keyring.kind = "postgres"`, phase 6 specification section 4.7;
//! D138, D149).
//!
//! Stores **only** wrapped key material in a separate PostgreSQL cluster's `umbel_keyring`
//! schema: every epoch key is wrapped under a per-period key in [`KeyService`], and every
//! long-lived entry (`naming`, `attest`, `state_lookup`, `host:*`) is wrapped under the root key
//! in [`KeyService`]. A stolen keyring database or backup opens nothing without the key service,
//! and destroying a period key in the key service ends recoverability for every copy of that
//! period's epochs.

use std::collections::HashSet;
use std::sync::Arc;

use umbel_store::{StoreError, canonical_json};
use zeroize::Zeroizing;

use crate::clock::{PgClock, system_clock};
use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::pg_migrate::{
    KEYRING_SCHEMA_VERSION, VersionState, read_keyring_version_state,
};
use crate::keyring::{
    ATTEST_KEY, EpochAllocError, EpochAllocOutcome, EpochEntryMeta, EpochState, KeyringBackend,
    KeyringKind, NAMING_KEY, PeriodAllocation, RootKeyInfo, STATE_LOOKUP_KEY,
    check_keyring_separation,
};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, KeyState};
use crate::seal::{EpochKey, KEY_BYTES, encode_hex, fill_random};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::pg_long_lived as ll;
pub use crate::keyring::pg_migrate::{KEYRING_SCHEMA, KEYRING_TABLES, migrate_keyring};

/// Map an error from the `root_bootstrap_*` functions: a keyring migrated by a binary that
/// predates them asks for `store-init`, whose migration installs them; raised `corrupt:` and
/// `invalid:` messages keep their kind.
fn map_root_bootstrap_fn_error(error: &tokio_postgres::Error) -> StoreError {
    if error
        .as_db_error()
        .is_some_and(|db| *db.code() == tokio_postgres::error::SqlState::UNDEFINED_FUNCTION)
    {
        return StoreError::Invalid(
            "the keyring has no root key yet and lacks the `umbel_keyring.root_bootstrap_*` \
             functions; run `store-init` to migrate it, then open it again"
                .to_owned(),
        );
    }
    super::pg_move_keys::map_move_fn_pg_error(error)
}

pub(crate) fn epoch_key_aad(
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
    period_id: u64,
) -> Vec<u8> {
    canonical_json(&serde_json::json!([
        "umbel-keyring-epoch/1",
        backend_id,
        schema_name,
        epoch,
        period_id,
    ]))
    .into_bytes()
}

pub(crate) fn long_lived_aad(name: &str, version: u64) -> Vec<u8> {
    canonical_json(&serde_json::json!(["umbel-keyring-root/1", name, version])).into_bytes()
}

pub(crate) fn random_label(prefix: &str) -> Result<String, StoreError> {
    let mut buf = [0u8; 8];
    fill_random(&mut buf)?;
    Ok(format!("{prefix}-{}", encode_hex(&buf)))
}

/// PostgreSQL keyring storing wrapped epoch and long-lived keys protected by a [`KeyService`].
pub struct PostgresKeyring {
    pool: PgPool,
    key_service: Arc<dyn KeyService>,
    clock: Arc<dyn PgClock>,
    #[cfg(feature = "testkit")]
    commit_fault: crate::tx::CommitFaultSlot,
    #[cfg(feature = "testkit")]
    reservation_commit_fault: crate::tx::CommitFaultSlot,
    #[cfg(feature = "testkit")]
    period_finalize_commit_fault: crate::tx::CommitFaultSlot,
    #[cfg(feature = "testkit")]
    before_abort_cleanup: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
    #[cfg(feature = "testkit")]
    before_rotated_root_destroy: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl std::fmt::Debug for PostgresKeyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PostgresKeyring")
            .field("database", &self.pool.config().database())
            .field("key_service", &self.key_service.descriptor())
            .finish_non_exhaustive()
    }
}

impl PostgresKeyring {
    /// Construct a [`PostgresKeyring`] over an already-connected runtime pool and key service.
    #[must_use]
    pub fn new(pool: PgPool, key_service: Arc<dyn KeyService>) -> Self {
        Self {
            pool,
            key_service,
            clock: system_clock(),
            #[cfg(feature = "testkit")]
            commit_fault: crate::tx::new_commit_fault_slot(),
            #[cfg(feature = "testkit")]
            reservation_commit_fault: crate::tx::new_commit_fault_slot(),
            #[cfg(feature = "testkit")]
            period_finalize_commit_fault: crate::tx::new_commit_fault_slot(),
            #[cfg(feature = "testkit")]
            before_abort_cleanup: std::sync::Mutex::new(None),
            #[cfg(feature = "testkit")]
            before_rotated_root_destroy: std::sync::Mutex::new(None),
        }
    }

    /// Arm a one-shot hook that runs in the next root rotation after its transaction commits and
    /// before it destroys the retired root, with no lock held (`testkit` only), so a test can take
    /// the keyring root lock or change a reference there (`#4110`).
    #[cfg(feature = "testkit")]
    pub fn set_next_before_rotated_root_destroy(&self, hook: impl FnOnce() + Send + 'static) {
        *self
            .before_rotated_root_destroy
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Box::new(hook));
    }

    #[cfg(feature = "testkit")]
    pub(super) fn run_before_rotated_root_destroy_hook(&self) {
        let hook = self
            .before_rotated_root_destroy
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(f) = hook {
            f();
        }
    }

    /// Arm a one-shot hook that runs immediately before lost-`COMMIT` `Aborted` period cleanup,
    /// or before the cleanup of a failed first-root bootstrap (`testkit` only), allowing
    /// deterministic tests of recovery vs. contention and of crash recovery.
    #[cfg(feature = "testkit")]
    pub fn set_next_before_abort_cleanup(&self, hook: impl FnOnce() + Send + 'static) {
        *self
            .before_abort_cleanup
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Box::new(hook));
    }

    #[cfg(feature = "testkit")]
    pub(super) fn run_before_abort_cleanup_hook(&self) {
        let hook = self
            .before_abort_cleanup
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(f) = hook {
            f();
        }
    }

    /// Arm a one-shot lost-`COMMIT` fault on the next period, root, or host-key commit
    /// (`testkit` only).
    #[cfg(feature = "testkit")]
    pub fn inject_next_commit_fault(&self, fault: crate::tx::CommitFault) {
        *self
            .commit_fault
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(fault);
    }

    #[cfg(feature = "testkit")]
    pub(super) fn commit_fault_slot(&self) -> &crate::tx::CommitFaultSlot {
        &self.commit_fault
    }

    /// Arm a one-shot lost-`COMMIT` fault on the next `'creating'` period reservation commit
    /// (`testkit` only).
    #[cfg(feature = "testkit")]
    pub fn inject_next_reservation_commit_fault(&self, fault: crate::tx::CommitFault) {
        *self
            .reservation_commit_fault
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(fault);
    }

    #[cfg(feature = "testkit")]
    pub(super) fn reservation_commit_fault_slot(&self) -> &crate::tx::CommitFaultSlot {
        &self.reservation_commit_fault
    }

    /// Arm a one-shot lost-`COMMIT` fault on the next `period_keys` finalization (`'destroyed'`
    /// or `'creating'` delete) commit inside `destroy_period_under_item_lock` (`testkit` only).
    #[cfg(feature = "testkit")]
    pub fn inject_next_period_finalize_commit_fault(&self, fault: crate::tx::CommitFault) {
        *self
            .period_finalize_commit_fault
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(fault);
    }

    #[cfg(feature = "testkit")]
    pub(super) fn period_finalize_commit_fault_slot(&self) -> &crate::tx::CommitFaultSlot {
        &self.period_finalize_commit_fault
    }

    /// Attach an explicit [`PgClock`] (for deterministic timestamps in CLI commands and tests).
    #[must_use]
    pub fn with_clock(mut self, clock: Arc<dyn PgClock>) -> Self {
        self.clock = clock;
        self
    }

    pub(crate) fn now_ms(&self) -> i64 {
        self.clock.now_ms()
    }

    /// Verify keyring-cluster separation against `content_pool` under the runtime role, verify
    /// `umbel_keyring.schema_version == 1`, and bootstrap the root and core long-lived keys
    /// (`naming`, `attest`, `state_lookup`) if not yet initialized.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if the clusters are not separate or `pg_control_system()` is
    /// unreadable; [`StoreError::SchemaMismatch`] if `umbel_keyring` is not migrated; database
    /// or key-service errors.
    pub fn open_verified(
        content_pool: &PgPool,
        keyring_pool: PgPool,
        key_service: Arc<dyn KeyService>,
    ) -> Result<Self, StoreError> {
        check_keyring_separation(content_pool, &keyring_pool)?;
        let kr = Self::new(keyring_pool, key_service);
        kr.check_schema_version()?;
        kr.bootstrap_root_and_core_keys()?;
        Ok(kr)
    }

    /// Underlying keyring PostgreSQL runtime pool.
    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Underlying [`KeyService`].
    #[must_use]
    pub fn key_service(&self) -> &Arc<dyn KeyService> {
        &self.key_service
    }

    /// Verify `umbel_keyring.schema_version` equals [`KEYRING_SCHEMA_VERSION`].
    ///
    /// # Errors
    /// [`StoreError::SchemaMismatch`] / [`StoreError::Corrupt`] / database errors.
    pub fn check_schema_version(&self) -> Result<u32, StoreError> {
        let pool = self.pool.inner().clone();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let state = read_keyring_version_state(&tx).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            match state {
                VersionState::MissingTable => Err(StoreError::SchemaMismatch {
                    found: 0,
                    supported: KEYRING_SCHEMA_VERSION,
                }),
                VersionState::EmptyTable => Err(StoreError::Corrupt(
                    "umbel_keyring.schema_version exists with no version row".to_owned(),
                )),
                VersionState::Version(found) if found != KEYRING_SCHEMA_VERSION => {
                    Err(StoreError::SchemaMismatch {
                        found,
                        supported: KEYRING_SCHEMA_VERSION,
                    })
                }
                VersionState::Version(found) => Ok(found),
            }
        })
    }

    /// Idempotently ensure the root key (`umbel_keyring.state`) and the three core long-lived
    /// entries (`naming`, `attest`, `state_lookup`) exist.
    ///
    /// # Errors
    /// Database or key-service errors.
    pub fn bootstrap_root_and_core_keys(&self) -> Result<KeyHandle, StoreError> {
        let _ = self.resume_pending_destructions();
        let root = self.ensure_root_key()?;
        let _ = self.get_or_create_long_lived(NAMING_KEY)?;
        let _ = self.get_or_create_long_lived(ATTEST_KEY)?;
        let _ = self.get_or_create_long_lived(STATE_LOOKUP_KEY)?;
        Ok(root)
    }

    /// Return the active root key, bootstrapping the first one if `umbel_keyring.state` has no
    /// row yet. A lost race to a concurrent bootstrapper re-reads the published row.
    fn ensure_root_key(&self) -> Result<KeyHandle, StoreError> {
        for _ in 0..3 {
            if let Some(handle) = self.read_active_root_key()? {
                return Ok(handle);
            }
            if let Some(handle) = self.bootstrap_root_key()? {
                return Ok(handle);
            }
        }
        Err(StoreError::Busy)
    }

    /// Read `umbel_keyring.state`'s root key under the root lock and check the key service
    /// still holds it active; `None` when no root key has been published.
    fn read_active_root_key(&self) -> Result<Option<KeyHandle>, StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one("SELECT pg_catalog.pg_advisory_xact_lock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| map_pg_error(&e))?;
            let Some(row) = tx
                .query_opt(
                    "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            else {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(None);
            };
            let raw: String = row.get(0);
            let handle = KeyHandle::parse(raw).map_err(|e| e.to_store_error())?;
            // Verify the root key is still active and non-extractable in KeyService.
            let state = ks.state(&handle).map_err(|e| e.to_store_error())?;
            if state != KeyState::Active {
                return Err(StoreError::Corrupt(format!(
                    "keyring root key `{handle}` is not active ({state:?})"
                )));
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Some(handle))
        })
    }

    /// Create the first root key behind a durable `'root_alloc'` intent (#3940), as
    /// `rotate_root_key` does for later ones: `root_bootstrap_intent` makes a random label, takes
    /// its session allocation lock and commits the intent; then `ks.create(label)`; then
    /// `root_bootstrap_publish` inserts `state` and deletes the intent in one transaction. A crash
    /// at any point leaves a row `resume_pending_destructions` finds. The runtime role reaches
    /// `pending_key_destructions` and `state` only through those functions, which act only while
    /// `state` has no row, and it never names the label.
    ///
    /// The functions take the root lock after the allocation lock, the order
    /// `destroy_root_alloc_if_unheld` uses. After a failure past `ks.create` the intent is kept
    /// and, once the allocation lock is released, cleaned up best effort: that cleanup destroys
    /// the key only while the intent is still pending and no row names the key, so an ambiguous
    /// publish commit that did land is never undone. `None` means another bootstrap published
    /// first.
    fn bootstrap_root_key(&self) -> Result<Option<KeyHandle>, StoreError> {
        enum Outcome {
            Published(KeyHandle),
            StateExists,
            Orphaned,
        }
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let now = self.now_ms();
        #[cfg(feature = "testkit")]
        let commit_fault_slot = Arc::clone(self.commit_fault_slot());
        type Run = (Result<Outcome, (StoreError, bool)>, Option<KeyHandle>);
        let run: Result<Run, StoreError> = self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            // The function takes a session lock on a label this side does not know yet, and a
            // failed transaction keeps it, so a connection whose intent call failed is closed
            // rather than returned to the pool.
            let intent: Result<Option<String>, StoreError> = async {
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let label: Option<String> = tx
                    .query_one("SELECT umbel_keyring.root_bootstrap_intent($1)", &[&now])
                    .await
                    .map_err(|e| map_root_bootstrap_fn_error(&e))?
                    .get(0);
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(label)
            }
            .await;
            let label = match intent {
                Ok(Some(label)) => label,
                Ok(None) => return Ok((Ok(Outcome::StateExists), None)),
                Err(err) => {
                    let _ = crate::connect::PooledPgClient::take(client);
                    return Err(err);
                }
            };
            let (ak1, ak2) = super::postgres_ops::alloc_intent_lock_key(&label);
            let intent_handle = KeyHandle::parse(&label).map_err(|e| e.to_store_error());
            let res: Result<Outcome, (StoreError, bool)> = async {
                let before = |e: StoreError| (e, false);
                let after = |e: StoreError| (e, true);
                let _ = intent_handle.clone().map_err(before)?;
                // `ks.create` can fail after making the object (a lost PKCS#11 session), so its
                // failure keeps the intent and cleans up like any later failure.
                let handle = ks.create(&label).map_err(|e| after(e.to_store_error()))?;
                if handle.as_str() != label {
                    // Never destroy an unexpected handle: it could name a live key. The intent
                    // for `label` stays for `resume_pending_destructions`.
                    return Err(before(StoreError::Corrupt(format!(
                        "key service returned unexpected root handle `{handle}` for label \
                         `{label}`; unexpected handle preserved for operator reconciliation"
                    ))));
                }
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .map_err(after)?;
                let published: bool = tx
                    .query_one(
                        "SELECT umbel_keyring.root_bootstrap_publish($1, $2)",
                        &[&handle.as_str(), &now],
                    )
                    .await
                    .map_err(|e| after(map_root_bootstrap_fn_error(&e)))?
                    .get(0);
                #[cfg(feature = "testkit")]
                crate::tx::commit_maybe_fault(tx, crate::tx::take_commit_fault(&commit_fault_slot))
                    .await
                    .map_err(after)?;
                #[cfg(not(feature = "testkit"))]
                tx.commit().await.map_err(|e| after(map_pg_error(&e)))?;
                Ok(if published {
                    Outcome::Published(handle)
                } else {
                    Outcome::Orphaned
                })
            }
            .await;
            super::postgres_ops::unlock_session_or_discard(client, ak1, ak2).await;
            Ok((res, intent_handle.ok()))
        });
        let (res, intent_handle) = run?;
        let cleanup = || {
            if let Some(handle) = &intent_handle {
                let _ = self.destroy_root_alloc_if_unheld(handle);
            }
        };
        match res {
            Ok(Outcome::Published(handle)) => Ok(Some(handle)),
            Ok(Outcome::StateExists) => Ok(None),
            Ok(Outcome::Orphaned) => {
                cleanup();
                Ok(None)
            }
            Err((err, after_create)) => {
                if after_create {
                    #[cfg(feature = "testkit")]
                    self.run_before_abort_cleanup_hook();
                    cleanup();
                }
                Err(err)
            }
        }
    }

    /// Rotate `state_lookup` -> `state_lookup_prev` and generate a fresh `state_lookup` key under
    /// the active root key (section 5.3).
    ///
    /// # Errors
    /// [`StoreError`] on database or key-service failure.
    pub fn rotate_state_lookup_key(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<super::pg_long_lived::RotatedKeyPair, StoreError> {
        super::pg_long_lived::rotate_state_lookup_pg(&self.pool, keyring_admin, &self.key_service)
    }

    /// Inspect all existing logical `host:*` keys in the keyring, validating any extended `:len`
    /// + `:pN` representations and returning `logical_name -> (byte_len, "sha256:<hex>")` (zero
    ///   raw key bytes exposed).
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] / [`StoreError::Unavailable`] / [`StoreError::Invalid`].
    pub fn inspect_logical_host_keys(
        &self,
    ) -> Result<std::collections::BTreeMap<String, (usize, String)>, StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let raw_entries = self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let state_row = tx
                .query_opt(
                    "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            let root_handle = KeyHandle::parse(state_row.get::<_, String>(0))
                .map_err(|e| e.to_store_error())?;
            let rows = tx
                .query(
                    "SELECT name, version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys \
                     WHERE pg_catalog.starts_with(name, 'host:') ORDER BY name",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut raw = std::collections::BTreeMap::new();
            for row in rows {
                let name: String = row.get(0);
                let version = u64::try_from(row.get::<_, i64>(1)).map_err(|_| {
                    StoreError::Corrupt(format!("negative version on long_lived_keys.{name}"))
                })?;
                let row_root = KeyHandle::parse(row.get::<_, String>(2))
                    .map_err(|e| e.to_store_error())?;
                if row_root != root_handle {
                    return Err(StoreError::Corrupt(format!(
                        "long_lived_keys.{name} is wrapped under `{row_root}`, which disagrees with active state root `{root_handle}`"
                    )));
                }
                let wrapped: Vec<u8> = row.get(3);
                let plain = ks
                    .unwrap(&root_handle, &wrapped, &long_lived_aad(&name, version))
                    .map_err(|e| e.to_store_error())?;
                raw.insert(name, plain);
            }
            Ok::<_, StoreError>(raw)
        })?;
        super::types::inspect_logical_host_keys_map(&raw_entries)
    }

    pub(crate) fn mark_pending_destruction_done(
        &self,
        handle: &KeyHandle,
        destroyed_at_ms: i64,
    ) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let h_str = handle.as_str().to_owned();
        let effective_ms = destroyed_at_ms.max(self.now_ms());
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            tx.query_one(
                "SELECT umbel_keyring.pending_destruction_mark_done($1, $2)",
                &[&h_str, &effective_ms],
            )
            .await
            .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    /// Inspect a period key's stored handle and state (for verification and tests).
    ///
    /// # Errors
    /// Database errors.
    pub fn period_key_handle(
        &self,
        backend_id: &str,
        period_id: u64,
    ) -> Result<Option<(KeyHandle, String)>, StoreError> {
        let pool = self.pool.inner().clone();
        let backend_id = backend_id.to_owned();
        let period_i64 =
            i64::try_from(period_id).map_err(|_| StoreError::invalid("period_id exceeds i64"))?;
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let row = tx
                .query_opt(
                    "SELECT key_handle, state FROM umbel_keyring.period_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND period_id OPERATOR(pg_catalog.=) $2",
                    &[&backend_id, &period_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            match row {
                None => Ok(None),
                Some(r) => {
                    let h: String = r.get(0);
                    let st: String = r.get(1);
                    let handle = KeyHandle::parse(h).map_err(|e| e.to_store_error())?;
                    Ok(Some((handle, st)))
                }
            }
        })
    }
}

impl PostgresKeyring {
    /// Test-only alias for [`KeyringBackend::copy_epoch_keys`].
    #[cfg(feature = "testkit")]
    pub fn copy_epoch_keys_for_test(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        <Self as KeyringBackend>::copy_epoch_keys(self, backend_id, src_schema, dst_schema, epochs)
    }
}

impl KeyringBackend for PostgresKeyring {
    fn kind(&self) -> KeyringKind {
        KeyringKind::Postgres
    }

    fn key_service_delay_days(&self) -> Option<u64> {
        Some(self.key_service.descriptor().deletion_delay_days)
    }

    fn generation(&self) -> Result<u64, StoreError> {
        let pool = self.pool.clone();
        let deadline = super::pg_state_authority::current_keyring_deadline();
        let configured_ms = self.pool.config().lock_timeout_ms();
        self.pool.runtime().block_on(async move {
            if let Some(dl) = deadline {
                let mut client =
                    super::pg_state_authority::checkout_pool_before(&pool, dl).await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                super::pg_state_authority::apply_deadline_lock_timeout_tx(&tx, configured_ms, dl)
                    .await?;
                let row = tx
                    .query_typed_opt(
                        "SELECT generation FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| {
                        StoreError::Corrupt("missing umbel_keyring.state row".to_owned())
                    })?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let g: i64 = row.get(0);
                return u64::try_from(g)
                    .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()));
            }
            let client = pool.inner().get().await.map_err(|e| map_pool_error(&e))?;
            // Execute the read-only generation lookup in one round trip (matching `begin_read_tx`'s
            // transaction-local `search_path`, read-only guard, and `umbel.mode = 'admin'`).
            let msgs = match client
                .simple_query(
                    "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY; \
                     SET LOCAL search_path = pg_catalog, pg_temp; \
                     SET LOCAL default_transaction_read_only = on; \
                     SET LOCAL umbel.mode = 'admin'; \
                     SET LOCAL umbel.reader = ''; \
                     SELECT generation FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1; \
                     COMMIT;",
                )
                .await
            {
                Ok(msgs) => msgs,
                Err(e) => {
                    if client.batch_execute("ROLLBACK").await.is_err() {
                        // Discard the pooled connection if `ROLLBACK` failed so an open,
                        // transaction-dirty client can never be checked out again.
                        let _ = deadpool::managed::Object::take(client);
                    }
                    return Err(map_pg_error(&e));
                }
            };
            let mut gen_str: Option<String> = None;
            for msg in msgs {
                if let tokio_postgres::SimpleQueryMessage::Row(row) = msg {
                    if gen_str.is_some() {
                        return Err(StoreError::Corrupt(
                            "unexpected multiple rows in umbel_keyring.state".to_owned(),
                        ));
                    }
                    gen_str = row.get(0).map(ToOwned::to_owned);
                }
            }
            let raw = gen_str
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            let g: i64 = raw.parse().map_err(|_| {
                StoreError::Corrupt(format!("non-integer keyring generation `{raw}`"))
            })?;
            u64::try_from(g)
                .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))
        })
    }

    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
        let pool = self.pool.inner().clone();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let row = tx
                .query_opt(
                    "SELECT root_key_handle, root_created_at, generation, last_verified_at \
                     FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let raw_handle: String = row.get(0);
            let created_at_ms: i64 = row.get(1);
            let gen_i64: i64 = row.get(2);
            let last_verified_at_ms: Option<i64> = row.get(3);
            let handle = KeyHandle::parse(raw_handle).map_err(|e| e.to_store_error())?;
            let generation = u64::try_from(gen_i64)
                .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))?;
            Ok(RootKeyInfo {
                handle: Some(handle),
                created_at_ms,
                generation,
                last_verified_at_ms,
                pending_host_rotation: false,
            })
        })
    }

    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError> {
        self.ensure_epoch_key_impl(
            backend_id,
            schema_name,
            epoch,
            PeriodAllocation::Exact(period_id),
            None,
        )
        .map(|o| o.key)
        .map_err(|e| e.error)
    }

    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation, None)
            .map(|o| (o.key, o.period_id))
            .map_err(|e| e.error)
    }

    fn ensure_epoch_key_in_allocation_bound_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
        authority: &super::StateAuthorityProof,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation, Some(authority))
    }

    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation, None)
    }

    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        let pool = self.pool.clone();
        let deadline = super::pg_state_authority::current_keyring_deadline();
        let configured_ms = self.pool.config().lock_timeout_ms();
        let ks = Arc::clone(&self.key_service);
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;

        self.pool.runtime().block_on(async move {
            let mut client = if let Some(dl) = deadline {
                super::pg_state_authority::checkout_pool_before(&pool, dl).await?
            } else {
                pool.inner().get().await.map_err(|e| map_pool_error(&e))?
            };
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            if let Some(dl) = deadline {
                super::pg_state_authority::apply_deadline_lock_timeout_tx(&tx, configured_ms, dl)
                    .await?;
            }
            let row = tx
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
                .ok_or(StoreError::EpochMissing { epoch })?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;

            let period_i64: i64 = row.get(0);
            let period_id = u64::try_from(period_i64)
                .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
            let wrapped: Vec<u8> = row.get(1);
            let handle_raw: String = row.get(2);
            let pstate: String = row.get(3);
            if pstate != "active" {
                return Err(StoreError::EpochMissing { epoch });
            }
            let handle = KeyHandle::parse(handle_raw).map_err(|e| e.to_store_error())?;
            let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
            let plain = ks.unwrap(&handle, &wrapped, &aad).map_err(|e| match e {
                KeyServiceError::KeyDestroyed(_) => StoreError::EpochMissing { epoch },
                other => other.to_store_error(),
            })?;
            Ok(EpochKey::from_zeroizing(plain))
        })
    }

    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::set_epoch_state_pg(
            &self.pool,
            backend_id,
            schema_name,
            epoch,
            "current",
            self.now_ms(),
            None,
        )
    }

    fn mark_epoch_current_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &super::StateAuthorityProof,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::set_epoch_state_pg(
            &self.pool,
            backend_id,
            schema_name,
            epoch,
            "current",
            self.now_ms(),
            Some(authority),
        )
    }

    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        self.mark_epoch_retired_at(backend_id, schema_name, epoch, self.now_ms())
    }

    fn mark_epoch_retired_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &super::StateAuthorityProof,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::set_epoch_state_pg(
            &self.pool,
            backend_id,
            schema_name,
            epoch,
            "retired",
            self.now_ms(),
            Some(authority),
        )
    }

    fn mark_epoch_retired_at(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        retired_at_ms: i64,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::set_epoch_state_pg(
            &self.pool,
            backend_id,
            schema_name,
            epoch,
            "retired",
            retired_at_ms,
            None,
        )
    }

    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        self.destroy_epoch_key_impl_detailed(backend_id, schema_name, epoch, None)
            .map_err(|e| e.error)
    }

    fn destroy_epoch_key_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &super::StateAuthorityProof,
    ) -> Result<u64, StoreError> {
        self.destroy_epoch_key_impl_detailed(backend_id, schema_name, epoch, Some(authority))
            .map_err(|e| e.error)
    }

    fn destroy_epoch_key_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, crate::keyring::DestroyEpochError> {
        self.destroy_epoch_key_impl_detailed(backend_id, schema_name, epoch, None)
    }

    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.resume_pending_destructions_scoped(None, None)
            .map_err(|e| e.error)
    }

    fn resume_pending_destructions_detailed(
        &self,
        scope: Option<(&str, &str)>,
    ) -> Result<Vec<(String, String, u64)>, crate::keyring::ResumeDestructionsError> {
        self.resume_pending_destructions_scoped(scope, None)
            .map(|_| Vec::new())
    }

    fn resume_pending_destructions_bound_detailed(
        &self,
        scope: Option<(&str, &str)>,
        authority: &super::StateAuthorityProof,
    ) -> Result<Vec<(String, String, u64)>, crate::keyring::ResumeDestructionsError> {
        self.resume_pending_destructions_scoped(scope, Some(authority))
            .map(|_| Vec::new())
    }

    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        let pool = self.pool.inner().clone();
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let rows = tx
                .query(
                    "SELECT epoch, period_id, state, created_at, switched_at, retired_at \
                     FROM umbel_keyring.epoch_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND schema_name OPERATOR(pg_catalog.=) $2 \
                     ORDER BY epoch ASC",
                    &[&backend_id, &schema_name],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let epoch_i64: i64 = row.get(0);
                let period_i64: i64 = row.get(1);
                let state_str: String = row.get(2);
                out.push(EpochEntryMeta {
                    epoch: u64::try_from(epoch_i64)
                        .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?,
                    period_id: u64::try_from(period_i64)
                        .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?,
                    state: EpochState::parse(&state_str)?,
                    created_at: row.get(3),
                    switched_at: row.get(4),
                    retired_at: row.get(5),
                });
            }
            Ok(out)
        })
    }

    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
        let pool = self.pool.clone();
        let deadline = super::pg_state_authority::current_keyring_deadline();
        let configured_ms = self.pool.config().lock_timeout_ms();
        self.pool.runtime().block_on(async move {
            let mut client = if let Some(dl) = deadline {
                super::pg_state_authority::checkout_pool_before(&pool, dl).await?
            } else {
                pool.inner().get().await.map_err(|e| map_pool_error(&e))?
            };
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            if let Some(dl) = deadline {
                super::pg_state_authority::apply_deadline_lock_timeout_tx(&tx, configured_ms, dl)
                    .await?;
            }
            let rows = tx
                .query(
                    "SELECT backend_id, schema_name, epoch FROM umbel_keyring.epoch_keys",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut set = HashSet::with_capacity(rows.len());
            for r in rows {
                let b: String = r.get(0);
                let s: String = r.get(1);
                let e: i64 = r.get(2);
                let e_u64 = u64::try_from(e)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
                set.insert((b, s, e_u64));
            }
            Ok(set)
        })
    }

    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
        let pool = self.pool.inner().clone();
        let backend_id = backend_id.to_owned();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let max_opt: Option<i64> = tx
                .query_one(
                    "SELECT pg_catalog.max(period_id) FROM umbel_keyring.period_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1",
                    &[&backend_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            match max_opt {
                None => Ok(0),
                Some(v) => u64::try_from(v)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned())),
            }
        })
    }

    fn get_or_create_long_lived(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        if let Some(existing) = self.load_long_lived(name)? {
            return Ok(existing);
        }
        let _ = self.ensure_root_key()?;

        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let name_owned = name.to_owned();
        let now = self.now_ms();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            // Serialize against `rotate_root_key` so a newly wrapped long-lived entry can never
            // be inserted under a root key that a concurrent rotation is about to destroy.
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            if let Some(row) = tx
                .query_opt(
                    "SELECT version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys \
                     WHERE name OPERATOR(pg_catalog.=) $1",
                    &[&name_owned],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            {
                let version_i64: i64 = row.get(0);
                let version = u64::try_from(version_i64).map_err(|_| {
                    StoreError::Corrupt("negative long-lived key version".to_owned())
                })?;
                let row_root_raw: String = row.get(1);
                let row_root = KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
                let row_wrapped: Vec<u8> = row.get(2);
                let row_aad = long_lived_aad(&name_owned, version);
                let plain = ks
                    .unwrap(&row_root, &row_wrapped, &row_aad)
                    .map_err(|e| e.to_store_error())?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(plain);
            }

            if name_owned.starts_with("host:")
                && let Some(active_status) = tx
                    .query_one("SELECT umbel_keyring.move_status()", &[])
                    .await
                    .map_err(|e| super::pg_move_keys::map_move_fn_pg_error(&e))?
                    .get::<_, Option<String>>(0)
            {
                let active_desc = super::pg_move_keys::format_move_status(&active_status)?;
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "keyring is reserved by in-flight store-move --state `{active_desc}`; refusing to create host key `{name_owned}`"
                    )),
                });
            }

            let state_row = tx
                .query_opt(
                    "SELECT root_key_handle FROM umbel_keyring.state \
                     WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            let root_raw: String = state_row.get(0);
            let root_handle = KeyHandle::parse(root_raw).map_err(|e| e.to_store_error())?;

            let mut fresh = Zeroizing::new([0u8; KEY_BYTES]);
            fill_random(&mut *fresh)?;
            let aad = long_lived_aad(&name_owned, 1);
            let wrapped = ks
                .wrap(&root_handle, &fresh, &aad)
                .map_err(|e| e.to_store_error())?;

            let names = vec![name_owned.as_str()];
            let wrapped_keys = vec![wrapped.as_slice()];
            let no_move: Option<&str> = None;
            let _inserted: bool = tx
                .query_one(
                    "SELECT umbel_keyring.long_lived_insert($1, $2, $3, $4, true, $5, $6)",
                    &[
                        &names,
                        &root_handle.as_str(),
                        &wrapped_keys,
                        &now,
                        &no_move,
                        &no_move,
                    ],
                )
                .await
                .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?
                .get(0);

            let row = tx
                .query_one(
                    "SELECT version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys \
                     WHERE name OPERATOR(pg_catalog.=) $1",
                    &[&name_owned],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let version_i64: i64 = row.get(0);
            let version = u64::try_from(version_i64)
                .map_err(|_| StoreError::Corrupt("negative long-lived key version".to_owned()))?;
            let row_root_raw: String = row.get(1);
            let row_root = KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
            let row_wrapped: Vec<u8> = row.get(2);
            let row_aad = long_lived_aad(&name_owned, version);
            // Unwrap while still holding the `umbel_keyring:root` xact lock so a concurrent
            // `rotate_root_key` cannot destroy `row_root` underneath us.
            let plain = ks
                .unwrap(&row_root, &row_wrapped, &row_aad)
                .map_err(|e| e.to_store_error())?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(plain)
        })
    }

    fn load_long_lived(
        &self,
        name: &str,
    ) -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError> {
        ll::load_long_lived_pg(&self.pool, &self.key_service, name)
    }

    fn import_long_lived(&self, name: &str, key: &[u8; KEY_BYTES]) -> Result<(), StoreError> {
        let _ = self.ensure_root_key()?;
        ll::import_long_lived_pg(&self.pool, &self.key_service, name, key)
    }

    fn import_extended_long_lived(
        &self,
        base: &str,
        bytes: &[u8],
        required_move: Option<(&str, &str, Option<&super::StateAuthorityProof>)>,
    ) -> Result<(), StoreError> {
        let _ = self.ensure_root_key()?;
        ll::import_extended_long_lived_pg(&self.pool, &self.key_service, base, bytes, required_move)
    }

    fn get_or_create_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        let _ = self.ensure_root_key()?;
        ll::get_or_create_extended_long_lived_pg(&self.pool, &self.key_service, base)
    }

    fn load_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        ll::load_extended_long_lived_pg(&self.pool, &self.key_service, base)
    }

    fn find_long_lived_with_prefix(&self, prefix: &str) -> Result<Option<String>, StoreError> {
        ll::find_long_lived_with_prefix_pg(&self.pool, prefix)
    }

    fn reserve_host_key_move(
        &self,
        move_id: &str,
        attempt_token: &str,
        expected_sealed_token: Option<&str>,
        authority: Option<&super::StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        ll::reserve_host_key_move_pg(
            &self.pool,
            move_id,
            attempt_token,
            expected_sealed_token,
            authority,
        )
    }

    fn active_host_key_move(&self) -> Result<Option<String>, StoreError> {
        ll::active_host_key_move_pg(&self.pool)
    }

    fn inspect_move_status_bound(
        &self,
        authority: &super::StateAuthorityProof,
    ) -> Result<(Option<String>, bool), StoreError> {
        ll::inspect_move_status_bound_pg(&self.pool, authority)
    }

    fn seal_host_key_move(
        &self,
        move_id: &str,
        attempt_token: &str,
        expected_keys: &std::collections::BTreeMap<String, String>,
        authority: Option<&super::StateAuthorityProof>,
    ) -> Result<(), StoreError> {
        super::pg_move_keys::seal_host_key_move_pg(
            &self.pool,
            &self.key_service,
            move_id,
            attempt_token,
            expected_keys,
            authority,
        )
    }

    fn release_host_key_move(
        &self,
        move_id: &str,
        empty: bool,
        expected_open_token: &str,
        alt_expected_open_token: Option<&str>,
        authority: Option<&super::StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        ll::release_host_key_move_pg(
            &self.pool,
            move_id,
            empty,
            expected_open_token,
            alt_expected_open_token,
            authority,
        )
    }

    fn release_sealed_host_key_move(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::release_sealed_host_key_move_pg(&self.pool, proof)
    }

    fn verify_cleanup_authorization(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
        require_sealed: bool,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::verify_cleanup_authorization_pg(
            &self.pool,
            proof,
            require_sealed,
        )
    }

    fn acquire_cleanup_fence(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
        require_sealed: bool,
    ) -> Result<super::KeyringCleanupFence, StoreError> {
        super::pg_state_authority::acquire_cleanup_fence_pg(&self.pool, proof, require_sealed)
    }

    fn pg_naming_key_fingerprint(&self) -> Result<Option<super::PgKeyringIdentity>, StoreError> {
        ll::pg_naming_key_fingerprint(&self.pool)
    }

    fn pg_pool(&self) -> Option<&PgPool> {
        Some(&self.pool)
    }

    fn claim_state_binding(
        &self,
        primary: &super::StatePrimaryIdentity,
        initial_nonce: &str,
    ) -> Result<(), StoreError> {
        super::pg_state_authority::claim_state_binding_pg(&self.pool, primary, initial_nonce)
    }

    fn advance_state_authority_fence(
        &self,
        primary: &super::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: &str,
    ) -> Result<super::StateAuthorityProof, StoreError> {
        super::pg_state_authority::advance_state_authority_fence_pg(
            &self.pool,
            primary,
            cur_seq,
            cur_nonce,
            pending_nonce,
        )
    }

    fn verify_state_authority_fence(
        &self,
        primary: &super::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: Option<&str>,
    ) -> Result<super::StateAuthorityProof, StoreError> {
        super::pg_state_authority::verify_state_authority_fence_pg(
            &self.pool,
            primary,
            cur_seq,
            cur_nonce,
            pending_nonce,
        )
    }

    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let now = self.now_ms();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let state_row = tx
                .query_opt(
                    "SELECT root_key_handle, generation FROM umbel_keyring.state_lock_for_verify()",
                    &[],
                )
                .await
                .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            let root_handle: String = state_row.get(0);
            let generation: i64 = state_row.get(1);
            let updated: bool = tx
                .query_one(
                    "SELECT umbel_keyring.state_record_backup_verified($1, $2, $3, $4)",
                    &[&verified_at_ms, &now, &root_handle, &generation],
                )
                .await
                .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if !updated {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live keyring state changed while recording backup verification".to_owned(),
                    ),
                });
            }
            Ok(())
        })
    }

    fn record_backup_verified_if_current(
        &self,
        verified_at_ms: i64,
        snapshot: &crate::keyring::VerifiedBackupSnapshot,
    ) -> Result<(), StoreError> {
        self.record_backup_verified_if_current_impl(verified_at_ms, snapshot)
    }

    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        self.copy_epoch_keys_impl(backend_id, src_schema, dst_schema, epochs)
    }
}
