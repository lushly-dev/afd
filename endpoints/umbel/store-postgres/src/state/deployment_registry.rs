//! Live shared-deployment instance registry ([`PgDeploymentRegistry`])
//! (split out of `rotation.rs`; phase 6 specification, sections 5.4 and 5.6).

use umbel_store::StoreError;

use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::rotation::{
    DEFAULT_INSTANCE_LIVE_TTL_MS, DEPLOYMENT_TABLE, DeploymentInstance, StartupKeyLoadFence,
};
use super::rotation_lookups::{
    query_live_instances_tx, update_instance_heartbeat_tx, upsert_instance_tx,
    verify_peers_compatible,
};
use super::{PgStateContext, query_clock_ms_tx, share_state_head};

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
