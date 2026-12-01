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

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::pg_migrate::{
    KEYRING_SCHEMA_VERSION, PERIOD_KEY_PREFIX, ROOT_KEY_PREFIX, VersionState,
    read_keyring_version_state,
};
use crate::keyring::{
    ATTEST_KEY, EpochEntryMeta, EpochState, KeyringBackend, KeyringKind, NAMING_KEY,
    PeriodAllocation, RootKeyInfo, STATE_LOOKUP_KEY, check_keyring_separation,
};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, KeyState, now_ms};
use crate::seal::{EpochKey, KEY_BYTES, encode_hex, fill_random};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

pub use crate::keyring::pg_migrate::{KEYRING_SCHEMA, KEYRING_TABLES, migrate_keyring};

fn epoch_key_aad(backend_id: &str, schema_name: &str, epoch: u64, period_id: u64) -> Vec<u8> {
    canonical_json(&serde_json::json!([
        "umbel-keyring-epoch/1",
        backend_id,
        schema_name,
        epoch,
        period_id,
    ]))
    .into_bytes()
}

fn long_lived_aad(name: &str, version: u64) -> Vec<u8> {
    canonical_json(&serde_json::json!(["umbel-keyring-root/1", name, version])).into_bytes()
}

fn random_label(prefix: &str) -> Result<String, StoreError> {
    let mut buf = [0u8; 8];
    fill_random(&mut buf)?;
    Ok(format!("{prefix}-{}", encode_hex(&buf)))
}

/// PostgreSQL keyring storing wrapped epoch and long-lived keys protected by a [`KeyService`].
pub struct PostgresKeyring {
    pool: PgPool,
    key_service: Arc<dyn KeyService>,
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
        Self { pool, key_service }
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

    fn ensure_root_key(&self) -> Result<KeyHandle, StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one("SELECT pg_catalog.pg_advisory_xact_lock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| map_pg_error(&e))?;

            if let Some(row) = tx
                .query_opt(
                    "SELECT root_key_handle FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            {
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
                return Ok(handle);
            }

            let label = random_label("umbel-root")?;
            let handle = ks.create(&label).map_err(|e| e.to_store_error())?;
            let now = now_ms();
            let inserted = tx
                .execute(
                    "INSERT INTO umbel_keyring.state \
                     (id, generation, root_key_handle, root_created_at, updated_at) \
                     VALUES (1, 1, $1, $2, $2)",
                    &[&handle.as_str(), &now],
                )
                .await;
            if let Err(err) = inserted {
                let _ = ks.destroy(&handle);
                return Err(map_pg_error(&err));
            }
            // Do NOT destroy `handle` on an ambiguous `commit()` error: PostgreSQL may have
            // committed the row before the connection dropped.
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(handle)
        })
    }

    /// Rotate the keyring root key (`store-root-rotate`, section 4.7): enforced at the database
    /// level to require the **keyring admin role** (`PgAdminConnection`).
    ///
    /// Creates a new non-extractable root key in the key service, rewraps every row of
    /// `umbel_keyring.long_lived_keys` in one transaction, updates `state.root_key_handle`, bumps
    /// `state.generation`, durably records the old root handle in `pending_key_destructions`,
    /// commits, and then destroys the old root key in the key service. On an ambiguous commit
    /// error the new handle is preserved so a committed root key is never destroyed.
    ///
    /// Returns `(new_root_handle, old_root_handle)`.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] / [`StoreError::Unavailable`] / [`StoreError::Invalid`].
    pub fn rotate_root_key(
        &self,
        keyring_admin: &PgAdminConnection,
    ) -> Result<(KeyHandle, KeyHandle), StoreError> {
        let _ = self.resume_pending_destructions();
        let ks = Arc::clone(&self.key_service);
        let client_mutex = Arc::clone(keyring_admin.client());
        let new_label = random_label("umbel-root")?;
        let new_handle = ks.create(&new_label).map_err(|e| e.to_store_error())?;
        let new_handle_for_tx = new_handle.clone();
        let ks_for_tx = Arc::clone(&ks);

        // Track whether `commit()` was reached so pre-commit errors (guaranteed rollback) clean
        // up `new_handle`, while ambiguous `commit()` errors preserve `new_handle`.
        let commit_attempted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let commit_flag = Arc::clone(&commit_attempted);
        let tx_outcome: Result<KeyHandle, StoreError> =
            keyring_admin.runtime().block_on(async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let (k1, k2) =
                    advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                let state_row = tx
                    .query_opt(
                        "SELECT root_key_handle FROM umbel_keyring.state \
                         WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| {
                        StoreError::Corrupt("missing umbel_keyring.state row".to_owned())
                    })?;
                let old_raw: String = state_row.get(0);
                let old_handle = KeyHandle::parse(old_raw).map_err(|e| e.to_store_error())?;

                let rows = tx
                    .query(
                        "SELECT name, version, root_key_handle, wrapped_key \
                         FROM umbel_keyring.long_lived_keys ORDER BY name FOR UPDATE",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let now = now_ms();
                for row in rows {
                    let name: String = row.get(0);
                    let version_i64: i64 = row.get(1);
                    let version = u64::try_from(version_i64).map_err(|_| {
                        StoreError::Corrupt(format!("negative version on long_lived_keys.{name}"))
                    })?;
                    let row_root_raw: String = row.get(2);
                    let row_root =
                        KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
                    let wrapped: Vec<u8> = row.get(3);

                    let aad = long_lived_aad(&name, version);
                    let secret = ks_for_tx
                        .unwrap(&row_root, &wrapped, &aad)
                        .map_err(|e| e.to_store_error())?;
                    let rewrapped = ks_for_tx
                        .wrap(&new_handle_for_tx, &secret, &aad)
                        .map_err(|e| e.to_store_error())?;

                    tx.execute(
                        "UPDATE umbel_keyring.long_lived_keys \
                         SET root_key_handle = $1, wrapped_key = $2, updated_at = $3 \
                         WHERE name OPERATOR(pg_catalog.=) $4",
                        &[&new_handle_for_tx.as_str(), &rewrapped, &now, &name],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                tx.execute(
                    "UPDATE umbel_keyring.state \
                     SET root_key_handle = $1, root_created_at = $2, \
                         generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $2 \
                     WHERE id OPERATOR(pg_catalog.=) 1",
                    &[&new_handle_for_tx.as_str(), &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                // Durably record the retiring root key before commit so a crash or HSM fault
                // after commit can always finish destroying it via `resume_pending_destructions`.
                tx.execute(
                    "INSERT INTO umbel_keyring.pending_key_destructions \
                     (key_handle, kind, created_at) VALUES ($1, 'root', $2) \
                     ON CONFLICT (key_handle) DO NOTHING",
                    &[&old_handle.as_str(), &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                commit_flag.store(true, std::sync::atomic::Ordering::Release);
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(old_handle)
            });

        let old_handle = match tx_outcome {
            Ok(old) => old,
            Err(err) => {
                if !commit_attempted.load(std::sync::atomic::Ordering::Acquire) {
                    let _ = ks.destroy(&new_handle);
                }
                return Err(err);
            }
        };

        // Transaction committed with `new_handle` live and `old_handle` durably recorded for
        // destruction; destroy the old root key and mark it completed when destroyed.
        let outcome = ks.destroy(&old_handle).map_err(|e| e.to_store_error())?;
        if outcome.state == KeyState::Destroyed {
            self.mark_pending_destruction_done(&old_handle, outcome.destroyed_at_ms)?;
        }
        Ok((new_handle, old_handle))
    }

    /// Verify `handle` is neither the active root key in `umbel_keyring.state` nor referenced by
    /// any row in `umbel_keyring.long_lived_keys` before calling `KeyService::destroy`.
    fn ensure_not_active_root(&self, handle: &KeyHandle) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let h_str = handle.as_str().to_owned();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let is_active_state: bool = tx
                .query_one(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM umbel_keyring.state \
                         WHERE root_key_handle OPERATOR(pg_catalog.=) $1 \
                     )",
                    &[&h_str],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let is_referenced_ll: bool = tx
                .query_one(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM umbel_keyring.long_lived_keys \
                         WHERE root_key_handle OPERATOR(pg_catalog.=) $1 \
                     )",
                    &[&h_str],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if is_active_state || is_referenced_ll {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy active or referenced root key handle `{h_str}`"
                )));
            }
            Ok(())
        })
    }

    fn verify_period_handle_destructible(&self, handle: &KeyHandle) -> Result<(), StoreError> {
        if !handle.as_str().starts_with(PERIOD_KEY_PREFIX) {
            return Err(StoreError::Corrupt(format!(
                "refusing to destroy non-period handle `{handle}` through period destruction"
            )));
        }
        self.ensure_not_active_root(handle)
    }

    fn mark_pending_destruction_done(
        &self,
        handle: &KeyHandle,
        destroyed_at_ms: i64,
    ) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let h_str = handle.as_str().to_owned();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            tx.execute(
                "UPDATE umbel_keyring.pending_key_destructions \
                 SET destroyed_at = $1 \
                 WHERE key_handle OPERATOR(pg_catalog.=) $2",
                &[&destroyed_at_ms, &h_str],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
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
    fn ensure_epoch_key_impl(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        if epoch == 0 {
            return Err(StoreError::invalid("epoch must be >= 1"));
        }
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 =
            i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;

        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let lock_scope = format!("umbel_keyring:period:{backend_id}");
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::RotationLease, &lock_scope);
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            // If this epoch already exists (e.g. crash recovery after step 1), unwrap and return.
            if let Some(existing) = tx
                .query_opt(
                    "SELECT e.period_id, e.wrapped_key, p.key_handle \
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
            {
                let row_period_i64: i64 = existing.get(0);
                let row_period = u64::try_from(row_period_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let wrapped: Vec<u8> = existing.get(1);
                let handle_raw: String = existing.get(2);
                let handle = KeyHandle::parse(handle_raw).map_err(|e| e.to_store_error())?;
                let aad = epoch_key_aad(&backend_id, &schema_name, epoch, row_period);
                let plain = ks.unwrap(&handle, &wrapped, &aad).map_err(|e| match e {
                    KeyServiceError::KeyDestroyed(_) => StoreError::EpochMissing { epoch },
                    other => other.to_store_error(),
                })?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok((EpochKey::from_zeroizing(plain), row_period));
            }

            // Select the target period *under* the backend period advisory lock so no concurrent
            // space can destroy the chosen period or allocate a duplicate fresh period before this
            // epoch row is inserted.
            let period_id = match allocation {
                PeriodAllocation::Exact(p) => p,
                PeriodAllocation::FreshNext => {
                    let max_row: Option<i64> = tx
                        .query_one(
                            "SELECT pg_catalog.max(period_id) FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1",
                            &[&backend_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let max_p = match max_row {
                        None => 0u64,
                        Some(v) => u64::try_from(v)
                            .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?,
                    };
                    max_p
                        .checked_add(1)
                        .ok_or_else(|| StoreError::Corrupt("period_id overflow".to_owned()))?
                }
                PeriodAllocation::ActiveOrNext { scheduled } => {
                    let sched_i64 = i64::try_from(scheduled)
                        .map_err(|_| StoreError::invalid("scheduled period exceeds i64"))?;
                    let max_row = tx
                        .query_opt(
                            "SELECT period_id, state FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                             ORDER BY period_id DESC LIMIT 1",
                            &[&backend_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let sched_row = tx
                        .query_opt(
                            "SELECT state FROM umbel_keyring.period_keys \
                             WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                               AND period_id OPERATOR(pg_catalog.=) $2",
                            &[&backend_id, &sched_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let max_info = match max_row {
                        None => None,
                        Some(r) => {
                            let p_i64: i64 = r.get(0);
                            let st: String = r.get(1);
                            let p = u64::try_from(p_i64).map_err(|_| {
                                StoreError::Corrupt("negative period_id".to_owned())
                            })?;
                            Some((p, st))
                        }
                    };
                    let sched_state: Option<String> = sched_row.map(|r| r.get(0));
                    match (max_info, sched_state.as_deref()) {
                        (None, _) => scheduled,
                        (Some((max_p, _)), _) if scheduled > max_p => scheduled,
                        (_, Some("active")) => scheduled,
                        (Some((max_p, st)), _) if st == "active" => max_p,
                        (Some((max_p, _)), _) => max_p
                            .checked_add(1)
                            .ok_or_else(|| StoreError::Corrupt("period_id overflow".to_owned()))?,
                    }
                }
            };
            let period_i64 = i64::try_from(period_id)
                .map_err(|_| StoreError::invalid("period_id exceeds i64"))?;

            let now = now_ms();
            let mut created_period_handle: Option<KeyHandle> = None;
            let period_handle = match tx
                .query_opt(
                    "SELECT key_handle, state FROM umbel_keyring.period_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND period_id OPERATOR(pg_catalog.=) $2",
                    &[&backend_id, &period_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            {
                Some(row) => {
                    let h: String = row.get(0);
                    let st: String = row.get(1);
                    if st != "active" {
                        return Err(StoreError::invalid(format!(
                            "period {period_id} for backend `{backend_id}` is `{st}`, not active"
                        )));
                    }
                    KeyHandle::parse(h).map_err(|e| e.to_store_error())?
                }
                None => {
                    let label = random_label(&format!("umbel-p-{backend_id}-{period_id}"))?;
                    let handle = ks.create(&label).map_err(|e| e.to_store_error())?;
                    if let Err(err) = tx
                        .execute(
                            "INSERT INTO umbel_keyring.period_keys \
                             (backend_id, period_id, key_handle, state, created_at) \
                             VALUES ($1, $2, $3, 'active', $4)",
                            &[&backend_id, &period_i64, &handle.as_str(), &now],
                        )
                        .await
                    {
                        let _ = ks.destroy(&handle);
                        return Err(map_pg_error(&err));
                    }
                    created_period_handle = Some(handle.clone());
                    handle
                }
            };

            let epoch_key = EpochKey::generate()?;
            let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
            let wrapped = match ks.wrap(&period_handle, epoch_key.as_bytes(), &aad) {
                Ok(w) => w,
                Err(err) => {
                    if let Some(h) = created_period_handle {
                        let _ = ks.destroy(&h);
                    }
                    return Err(err.to_store_error());
                }
            };

            if let Err(err) = tx
                .execute(
                    "INSERT INTO umbel_keyring.epoch_keys \
                     (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at) \
                     VALUES ($1, $2, $3, $4, 'created', $5, $6)",
                    &[
                        &backend_id,
                        &schema_name,
                        &epoch_i64,
                        &period_i64,
                        &wrapped,
                        &now,
                    ],
                )
                .await
            {
                if let Some(h) = created_period_handle {
                    let _ = ks.destroy(&h);
                }
                return Err(map_pg_error(&err));
            }

            // Do NOT destroy `created_period_handle` on an ambiguous `commit()` error:
            // PostgreSQL may have committed the period and epoch rows before the drop.
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((epoch_key, period_id))
        })
    }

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
        let pool = self.pool.inner().clone();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let row = tx
                .query_opt(
                    "SELECT generation FROM umbel_keyring.state WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let g: i64 = row.get(0);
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
        )
        .map(|(key, _)| key)
    }

    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation)
    }

    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;

        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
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
        let pool = self.pool.inner().clone();
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let now = now_ms();
            let updated = tx
                .execute(
                    "UPDATE umbel_keyring.epoch_keys \
                     SET state = 'current', switched_at = COALESCE(switched_at, $1) \
                     WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                       AND schema_name OPERATOR(pg_catalog.=) $3 \
                       AND epoch OPERATOR(pg_catalog.=) $4",
                    &[&now, &backend_id, &schema_name, &epoch_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if updated == 0 {
                return Err(StoreError::EpochMissing { epoch });
            }
            Ok(())
        })
    }

    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let now = now_ms();
            let updated = tx
                .execute(
                    "UPDATE umbel_keyring.epoch_keys \
                     SET state = 'retired', retired_at = COALESCE(retired_at, $1) \
                     WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                       AND schema_name OPERATOR(pg_catalog.=) $3 \
                       AND epoch OPERATOR(pg_catalog.=) $4",
                    &[&now, &backend_id, &schema_name, &epoch_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if updated == 0 {
                return Err(StoreError::EpochMissing { epoch });
            }
            Ok(())
        })
    }

    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let backend_id = backend_id.to_owned();
        let schema_name = schema_name.to_owned();
        let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;

        let (new_gen, destroy_period) = self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
            let lock_scope = format!("umbel_keyring:period:{backend_id}");
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::RotationLease, &lock_scope);
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let row = tx
                .query_opt(
                    "DELETE FROM umbel_keyring.epoch_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND schema_name OPERATOR(pg_catalog.=) $2 \
                       AND epoch OPERATOR(pg_catalog.=) $3 \
                     RETURNING period_id",
                    &[&backend_id, &schema_name, &epoch_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or(StoreError::EpochMissing { epoch })?;
            let period_i64: i64 = row.get(0);

            let now = now_ms();
            let gen_row = tx
                .query_one(
                    "UPDATE umbel_keyring.state \
                     SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
                     WHERE id OPERATOR(pg_catalog.=) 1 \
                     RETURNING generation",
                    &[&now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let gen_i64: i64 = gen_row.get(0);
            let new_gen = u64::try_from(gen_i64)
                .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))?;

            let remaining: i64 = tx
                .query_one(
                    "SELECT pg_catalog.count(*) FROM umbel_keyring.epoch_keys \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND period_id OPERATOR(pg_catalog.=) $2",
                    &[&backend_id, &period_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);

            let destroy_period = if remaining == 0 {
                let p_row = tx
                    .query_opt(
                        "UPDATE umbel_keyring.period_keys \
                         SET state = 'destroying' \
                         WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                           AND period_id OPERATOR(pg_catalog.=) $2 \
                           AND state OPERATOR(pg_catalog.=) 'active' \
                         RETURNING key_handle",
                        &[&backend_id, &period_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                match p_row {
                    Some(r) => {
                        let h: String = r.get(0);
                        Some((
                            backend_id.clone(),
                            period_i64,
                            KeyHandle::parse(h).map_err(|e| e.to_store_error())?,
                        ))
                    }
                    None => None,
                }
            } else {
                None
            };

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((new_gen, destroy_period))
        })?;

        if let Some((b_id, period_i64, handle)) = destroy_period {
            self.verify_period_handle_destructible(&handle)?;
            let outcome = ks.destroy(&handle).map_err(|e| e.to_store_error())?;
            if outcome.state == KeyState::Destroyed {
                let pool = self.pool.inner().clone();
                self.pool.runtime().block_on(async move {
                    let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                    tx.execute(
                        "UPDATE umbel_keyring.period_keys \
                         SET state = 'destroyed', destroyed_at = $1 \
                         WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                           AND period_id OPERATOR(pg_catalog.=) $3",
                        &[&outcome.destroyed_at_ms, &b_id, &period_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(())
                })?;
            }
        }
        Ok(new_gen)
    }

    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        let pool = self.pool.inner().clone();
        let pending: Vec<(String, i64, KeyHandle)> = self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
            let rows = tx
                .query(
                    "SELECT backend_id, period_id, key_handle \
                     FROM umbel_keyring.period_keys \
                     WHERE state OPERATOR(pg_catalog.=) 'destroying'",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let b_id: String = r.get(0);
                let p_id: i64 = r.get(1);
                let h_raw: String = r.get(2);
                let handle = KeyHandle::parse(h_raw).map_err(|e| e.to_store_error())?;
                out.push((b_id, p_id, handle));
            }
            Ok(out)
        })?;

        let mut finished = 0usize;
        for (b_id, p_id, handle) in pending {
            self.verify_period_handle_destructible(&handle)?;
            let outcome = self
                .key_service
                .destroy(&handle)
                .map_err(|e| e.to_store_error())?;
            if outcome.state == KeyState::Destroyed {
                let pool = self.pool.inner().clone();
                self.pool.runtime().block_on(async move {
                    let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                    tx.execute(
                        "UPDATE umbel_keyring.period_keys \
                         SET state = 'destroyed', destroyed_at = $1 \
                         WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                           AND period_id OPERATOR(pg_catalog.=) $3",
                        &[&outcome.destroyed_at_ms, &b_id, &p_id],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(())
                })?;
                finished += 1;
            }
        }
        let pending_roots: Vec<KeyHandle> = {
            let pool = self.pool.inner().clone();
            self.pool.runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Rotation, false).await?;
                let rows = tx
                    .query(
                        "SELECT key_handle FROM umbel_keyring.pending_key_destructions \
                         WHERE destroyed_at IS NULL",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let h_raw: String = r.get(0);
                    out.push(KeyHandle::parse(h_raw).map_err(|e| e.to_store_error())?);
                }
                Ok(out)
            })?
        };
        for handle in pending_roots {
            if !handle.as_str().starts_with(ROOT_KEY_PREFIX) {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy non-root handle `{handle}` from pending_key_destructions"
                )));
            }
            self.ensure_not_active_root(&handle)?;
            let outcome = self
                .key_service
                .destroy(&handle)
                .map_err(|e| e.to_store_error())?;
            if outcome.state == KeyState::Destroyed {
                self.mark_pending_destruction_done(&handle, outcome.destroyed_at_ms)?;
                finished += 1;
            }
        }
        Ok(finished)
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
        let pool = self.pool.inner().clone();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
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

            let now = now_ms();
            tx.execute(
                "INSERT INTO umbel_keyring.long_lived_keys \
                 (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
                 VALUES ($1, 1, $2, $3, $4, $4) \
                 ON CONFLICT (name) DO NOTHING",
                &[&name_owned, &root_handle.as_str(), &wrapped, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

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
        for attempt in 0..2 {
            let pool = self.pool.inner().clone();
            let ks = Arc::clone(&self.key_service);
            let name_owned = name.to_owned();
            let outcome: Result<Option<Zeroizing<[u8; KEY_BYTES]>>, KeyServiceError> =
                self.pool.runtime().block_on(async move {
                    let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                    // Shared advisory lock serializes cleanly against `rotate_root_key`'s exclusive
                    // lock without blocking concurrent readers.
                    let (k1, k2) =
                        advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
                    tx.query_one(
                        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                        &[&k1, &k2],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    let row = tx
                        .query_opt(
                            "SELECT version, root_key_handle, wrapped_key \
                             FROM umbel_keyring.long_lived_keys \
                             WHERE name OPERATOR(pg_catalog.=) $1",
                            &[&name_owned],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let res = match row {
                        None => Ok(None),
                        Some(r) => {
                            let version_i64: i64 = r.get(0);
                            let version = u64::try_from(version_i64).map_err(|_| {
                                StoreError::Corrupt("negative long-lived key version".to_owned())
                            })?;
                            let row_root_raw: String = r.get(1);
                            let row_root =
                                KeyHandle::parse(row_root_raw).map_err(|e| e.to_store_error())?;
                            let wrapped: Vec<u8> = r.get(2);
                            let aad = long_lived_aad(&name_owned, version);
                            match ks.unwrap(&row_root, &wrapped, &aad) {
                                Ok(secret) => Ok(Some(secret)),
                                Err(ks_err) => Err(ks_err),
                            }
                        }
                    };
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(res)
                })?;
            match outcome {
                Ok(v) => return Ok(v),
                Err(KeyServiceError::KeyDestroyed(_)) if attempt == 0 => continue,
                Err(ks_err) => return Err(ks_err.to_store_error()),
            }
        }
        Err(StoreError::Unavailable { retryable: true })
    }

    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let updated = tx
                .execute(
                    "UPDATE umbel_keyring.state SET last_verified_at = $1, updated_at = $2 \
                     WHERE id OPERATOR(pg_catalog.=) 1",
                    &[&verified_at_ms, &now_ms()],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if updated == 0 {
                return Err(StoreError::Corrupt(
                    "missing umbel_keyring.state row".to_owned(),
                ));
            }
            Ok(())
        })
    }

    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        let pool = self.pool.inner().clone();
        let ks = Arc::clone(&self.key_service);
        let backend = backend_id.to_owned();
        let src = src_schema.to_owned();
        let dst = dst_schema.to_owned();
        let eps = epochs.to_vec();

        self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let now = now_ms();
            for ep in eps {
                let ep_i64 =
                    i64::try_from(ep).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
                let row = tx
                    .query_opt(
                        "SELECT e.period_id, e.state, e.wrapped_key, p.key_handle \
                         FROM umbel_keyring.epoch_keys e \
                         JOIN umbel_keyring.period_keys p \
                           ON p.backend_id OPERATOR(pg_catalog.=) e.backend_id \
                          AND p.period_id OPERATOR(pg_catalog.=) e.period_id \
                         WHERE e.backend_id OPERATOR(pg_catalog.=) $1 \
                           AND e.schema_name OPERATOR(pg_catalog.=) $2 \
                           AND e.epoch OPERATOR(pg_catalog.=) $3",
                        &[&backend, &src, &ep_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or(StoreError::EpochMissing { epoch: ep })?;
                let period_i64: i64 = row.get(0);
                let period_id = u64::try_from(period_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let state: String = row.get(1);
                let src_wrapped: Vec<u8> = row.get(2);
                let handle_str: String = row.get(3);
                let handle = KeyHandle::parse(&handle_str).map_err(|e| e.to_store_error())?;

                let src_aad = epoch_key_aad(&backend, &src, ep, period_id);
                let raw = ks
                    .unwrap(&handle, &src_wrapped, &src_aad)
                    .map_err(|e| e.to_store_error())?;
                let dst_aad = epoch_key_aad(&backend, &dst, ep, period_id);
                let dst_wrapped = ks
                    .wrap(&handle, &raw, &dst_aad)
                    .map_err(|e| e.to_store_error())?;

                tx.execute(
                    "INSERT INTO umbel_keyring.epoch_keys \
                     (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7) \
                     ON CONFLICT (backend_id, schema_name, epoch) DO UPDATE SET \
                         period_id = EXCLUDED.period_id, \
                         state = EXCLUDED.state, \
                         wrapped_key = EXCLUDED.wrapped_key",
                    &[
                        &backend,
                        &dst,
                        &ep_i64,
                        &period_i64,
                        &state,
                        &dst_wrapped,
                        &now,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.execute(
                "UPDATE umbel_keyring.state SET generation = generation OPERATOR(pg_catalog.+) 1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }
}
