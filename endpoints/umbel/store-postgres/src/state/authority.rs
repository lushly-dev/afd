//! Three-phase crash-safe `@state` authority fence protocol between the content database
//! (`<state>.deployment_instances` row `authority:fence`) and `umbel_keyring.state_binding`
//! (Astra B1, B2, B3, B5, B6, B7).

use std::net::IpAddr;
use std::sync::Arc;

use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgDedicatedConnection};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{
    KeyringCleanupFence, StateAuthorityProof, StatePrimaryIdentity, StateRebindReport,
    VerifiedReceiptReleaseProof, VerifiedTargetMoveState,
};
use crate::seal::{PaddingBucket, encode_hex, fill_random};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::mirrors::DeploymentInstanceMirror;
use super::rotation::DEPLOYMENT_TABLE;
use super::rotation_lookups::{verify_prod_state_schema, verify_prod_state_schema_and_keyring};
use super::rotation_rows::verify_deployment_marker_row;
use super::{PgStateContext, query_clock_ms_tx, seal_state_row, share_state_head};

/// Reserved `deployment_instances` row holding the AEAD-authenticated authority fence tuple
/// `(fence_seq, fence_nonce, pending_fence_nonce)` paired with `umbel_keyring.state_binding`.
pub(crate) const AUTHORITY_FENCE_INSTANCE_ID: &str = "authority:fence";
const AUTHORITY_FENCE_VERSION: &str = "authority-fence";

/// Reserved transient `deployment_instances` row persisting the initial 128-bit claim nonce in
/// `@state` BEFORE calling `claim_state_binding` on the keyring so a crash or KMS failure during
/// initial epoch provisioning can resume idempotently on retry (Astra B2 + Claude B1).
pub(crate) const AUTHORITY_INIT_INSTANCE_ID: &str = "authority:init";
const AUTHORITY_INIT_VERSION: &str = "authority-init";

fn generate_fence_nonce() -> Result<String, StoreError> {
    let mut raw = [0u8; 16];
    fill_random(&mut raw)?;
    Ok(encode_hex(&raw))
}

/// Parse the active WAL timeline ID from the first 8 hexadecimal digits of a PostgreSQL WAL
/// segment name returned by `pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn())`.
pub(crate) fn parse_walfile_timeline_id(walfile: &str) -> Result<i32, StoreError> {
    let trimmed = walfile.trim();
    if trimmed.len() != 24 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StoreError::Corrupt(format!(
            "unexpected pg_walfile_name() output `{trimmed}`"
        )));
    }
    let raw = u32::from_str_radix(&trimmed[..8], 16).map_err(|_| {
        StoreError::Corrupt(format!(
            "invalid timeline hex prefix in pg_walfile_name() `{trimmed}`"
        ))
    })?;
    let timeline_id = i32::try_from(raw).map_err(|_| {
        StoreError::Corrupt(format!("pg_walfile_name() timeline_id {raw} exceeds i32"))
    })?;
    if timeline_id < 1 {
        return Err(StoreError::Corrupt(format!(
            "pg_walfile_name() returned invalid timeline_id {timeline_id}"
        )));
    }
    Ok(timeline_id)
}

/// Dedicated `@state` connection pinned to a verified [`StateAuthorityProof`] and that socket's
/// own peer IP (Class 2). Every authority-critical multi-step operation (`store-move --state`
/// copy + verification + receipt publication, `retire_prev_state_lookup_key` batches,
/// `reserve_for_state_move`, `abort_state_move_reservation`) runs exclusively on this single
/// connection and re-checks the exact fence transition on it so a connection pool spanning old and
/// promoted primaries can never mix reads, writes, or receipts across primaries.
#[derive(Clone)]
pub struct AuthorityPinnedConn {
    ctx: PgStateContext,
    conn: Arc<PgDedicatedConnection>,
    proof: StateAuthorityProof,
}

impl std::fmt::Debug for AuthorityPinnedConn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthorityPinnedConn")
            .field("schema", &self.ctx.schema().as_str())
            .field("peer_ip", &self.conn.peer_ip())
            .field("proof", &self.proof)
            .finish()
    }
}

impl AuthorityPinnedConn {
    /// Open a dedicated `@state` connection, advance and verify `authority:fence` against
    /// `umbel_keyring.state_binding` on that exact connection, and pin the resulting proof.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database or keyring errors.
    pub fn connect_and_advance(ctx: &PgStateContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let conn = Arc::new(ctx.pool().connect_dedicated()?);
        let proof = advance_and_verify_authority_fence_on(ctx, &conn)?;
        Ok(Self {
            ctx: ctx.clone(),
            conn,
            proof,
        })
    }

    /// Open a dedicated `@state` connection, verify `authority:fence` read-only against
    /// `umbel_keyring.state_binding` on that exact connection, and pin the resulting proof.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database or keyring errors.
    pub fn connect_and_verify(ctx: &PgStateContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let conn = Arc::new(ctx.pool().connect_dedicated()?);
        let proof = verify_authority_fence_readonly_on(ctx, &conn)?;
        Ok(Self {
            ctx: ctx.clone(),
            conn,
            proof,
        })
    }

    /// The pinned [`StateAuthorityProof`] established on this dedicated connection.
    #[must_use]
    pub fn proof(&self) -> &StateAuthorityProof {
        &self.proof
    }

    /// Remote TCP peer IP of this dedicated connection (`None` for Unix domain sockets).
    #[must_use]
    pub fn peer_ip(&self) -> Option<IpAddr> {
        self.conn.peer_ip()
    }

    pub(crate) fn conn(&self) -> &Arc<PgDedicatedConnection> {
        &self.conn
    }

    pub(crate) fn ctx(&self) -> &PgStateContext {
        &self.ctx
    }

    /// Build [`super::PgStateStores`] bound to `(move_id, attempt_token)` AND pinned to this
    /// dedicated authority-verified connection so every destination copy, host-key import, and
    /// verification query runs on the exact same PostgreSQL connection and authority proof that
    /// will publish `move-receipt:<move_id>`.
    #[must_use]
    pub fn state_stores(
        &self,
        move_id: &str,
        attempt_token: &str,
        projection: Arc<dyn umbel_store::state::Projection>,
    ) -> super::PgStateStores {
        let pinned_ctx = self
            .ctx
            .with_active_move_attempt(move_id, attempt_token)
            .with_pinned_connection(self.clone());
        super::PgStateStores::new(pinned_ctx, projection)
    }

    /// Re-verify inside an already-open transaction `tx` on [`Self::conn`] (holding
    /// `{s}:deployment-instances` SHARED or EXCLUSIVE) that this connection's primary identity and
    /// `authority:fence` STILL match the exact [`StateAuthorityProof`] pinned at construction
    /// (`primary`, `fence_seq`, and `fence_nonce`). Any failover, rebind, or fence advance fails
    /// closed with [`StoreError::Conflict`].
    pub(crate) async fn reverify_exact_proof_on_tx(
        &self,
        tx: &tokio_postgres::Transaction<'_>,
    ) -> Result<StateAuthorityProof, StoreError> {
        let current = verify_authority_fence_on_tx(tx, &self.ctx, self.conn.peer_ip()).await?;
        if current != self.proof {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "pinned @state authority proof changed mid-operation (expected fence_seq={} on `{}/{}@{}` timeline {}, observed fence_seq={} on `{}/{}@{}` timeline {}); retry after authority stabilizes",
                    self.proof.fence_seq,
                    self.proof.primary.system_identifier,
                    self.proof.primary.database,
                    self.proof.primary.endpoint,
                    self.proof.primary.timeline_id,
                    current.fence_seq,
                    current.primary.system_identifier,
                    current.primary.database,
                    current.primary.endpoint,
                    current.primary.timeline_id,
                )),
            });
        }
        Ok(current)
    }
}

/// Probe the connected `@state` server's authoritative primary identity directly ON the active
/// transaction connection `tx` (`system_identifier`, `current_database()`, and LIVE active WAL
/// insertion timeline from `pg_walfile_name(pg_current_wal_lsn())`), classifying TCP locality from
/// that dedicated connection's own TCP socket peer IP (`dedicated_peer_ip`), eliminating both
/// cross-connection failover TOCTOU windows and shared pool-wide peer IP state (Class 2).
pub(super) async fn probe_state_primary_identity_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<StatePrimaryIdentity, StoreError> {
    let row = tx
        .query_one(
            "SELECT system_identifier::text, \
                    pg_catalog.current_database()::text, \
                    pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()) \
             FROM pg_catalog.pg_control_system()",
            &[],
        )
        .await
        .map_err(|error| {
            if let Some(db) = error.as_db_error() {
                if *db.code() == tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE {
                    return StoreError::Invalid(
                        "runtime role cannot call pg_catalog.pg_control_system() / pg_catalog.pg_current_wal_lsn() / pg_catalog.pg_walfile_name(); restore GRANT EXECUTE ON FUNCTION TO PUBLIC (or the runtime role)".to_owned(),
                    );
                }
                if *db.code() == tokio_postgres::error::SqlState::OBJECT_NOT_IN_PREREQUISITE_STATE {
                    return StoreError::Conflict {
                        current: Some(
                            "connected @state server is in recovery (standby) and not a writable primary"
                                .to_owned(),
                        ),
                    };
                }
            }
            map_pg_error(&error)
        })?;
    let system_identifier: String = row.get(0);
    let database: String = row.get(1);
    let walfile: String = row.get(2);
    if system_identifier.trim().is_empty() || database.trim().is_empty() {
        return Err(StoreError::Invalid(
            "PostgreSQL returned an empty system_identifier or current_database()".to_owned(),
        ));
    }
    let timeline_id = parse_walfile_timeline_id(&walfile)?;
    let endpoint = ctx
        .pool()
        .canonical_endpoint_for_peer_ip(dedicated_peer_ip)?;
    Ok(StatePrimaryIdentity {
        system_identifier,
        database,
        endpoint,
        timeline_id,
    })
}

/// Verify `@state`'s authoritative primary identity and `authority:fence` directly inside the
/// caller's already-open `@state` transaction `tx` (which MUST already hold
/// `{s}:deployment-instances` SHARED or EXCLUSIVE), returning the bound [`StateAuthorityProof`]
/// verified against `umbel_keyring.state_binding` (Astra B1 + B2).
pub(super) async fn verify_authority_fence_on_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<StateAuthorityProof, StoreError> {
    verify_prod_state_schema(ctx)?;
    let primary = probe_state_primary_identity_tx(tx, ctx, dedicated_peer_ip).await?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); close this pool and restart",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        });
    }
    let Some((cur_seq, cur_nonce, pending_nonce)) = read_authority_fence_tx(tx, ctx, false).await?
    else {
        return Err(StoreError::Invalid(
            "@state is missing its `authority:fence` marker; run `umbel store init` first"
                .to_owned(),
        ));
    };
    ctx.keyring_call(|| {
        ctx.keyring().verify_state_authority_fence(
            &primary,
            cur_seq,
            &cur_nonce,
            pending_nonce.as_deref(),
        )
    })
}

async fn read_verified_target_move_state_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<VerifiedTargetMoveState, StoreError> {
    let s = ctx.schema().as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE pg_catalog.starts_with(instance_id, 'move:') \
                    OR pg_catalog.starts_with(instance_id, 'move-receipt:')"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut state = VerifiedTargetMoveState::default();
    for row in rows {
        let inst_id: String = row.get(0);
        if let Some(move_id) = inst_id.strip_prefix("move:") {
            let mirror = verify_deployment_marker_row(ctx, &row, &inst_id, "0.0.0-move", None)?;
            if let Some(tok) = mirror.move_attempt_token {
                state.open_moves.push((
                    move_id.to_owned(),
                    tok,
                    mirror.pending_move_attempt_token,
                    mirror.sealed_keyring_token,
                ));
            }
        } else if let Some(move_id) = inst_id.strip_prefix("move-receipt:") {
            let mirror =
                verify_deployment_marker_row(ctx, &row, &inst_id, "state-move-receipt", None)?;
            if let Some(tok) = mirror.move_attempt_token {
                state.receipts.push((move_id.to_owned(), tok));
            }
        }
    }
    Ok(state)
}

pub(super) fn map_heartbeat_authority_err(err: StoreError) -> StoreError {
    match err {
        StoreError::Conflict { .. } | StoreError::Invalid(_) | StoreError::Corrupt(_) => {
            StoreError::Invalid(format!("shared deployment authority lost: {err}"))
        }
        transient => transient,
    }
}

pub(super) async fn read_authority_fence_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    for_update: bool,
) -> Result<Option<(u64, String, Option<String>)>, StoreError> {
    let s = ctx.schema().as_str();
    let suffix = if for_update { " FOR UPDATE" } else { "" };
    let row = tx
        .query_opt(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1{suffix}"
            ),
            &[&AUTHORITY_FENCE_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(r) = row else {
        return Ok(None);
    };
    let mirror = verify_deployment_marker_row(
        ctx,
        &r,
        AUTHORITY_FENCE_INSTANCE_ID,
        AUTHORITY_FENCE_VERSION,
        Some(AUTHORITY_FENCE_INSTANCE_ID),
    )?;
    let seq = mirror.fence_seq.ok_or_else(|| {
        StoreError::Corrupt("authority:fence marker is missing fence_seq".to_owned())
    })?;
    let nonce = mirror.fence_nonce.unwrap_or_default();
    Ok(Some((seq, nonce, mirror.pending_fence_nonce)))
}

async fn write_authority_fence_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    fence_seq: u64,
    fence_nonce: String,
    pending_fence_nonce: Option<String>,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let db_now = query_clock_ms_tx(tx).await?;
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("state epoch overflow".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let mirror = DeploymentInstanceMirror {
        instance_id: AUTHORITY_FENCE_INSTANCE_ID.to_owned(),
        binary_version: AUTHORITY_FENCE_VERSION.to_owned(),
        config_digest: AUTHORITY_FENCE_INSTANCE_ID.to_owned(),
        started_at: db_now,
        heartbeat_at: db_now,
        migrated_keys: std::collections::BTreeMap::new(),
        move_attempt_token: None,
        pending_move_attempt_token: None,
        sealed_keyring_token: None,
        fence_seq: Some(fence_seq),
        fence_nonce: Some(fence_nonce),
        pending_fence_nonce,
        pending_rotated_keys: std::collections::BTreeMap::new(),
        superseded_receipts: Vec::new(),
        pending_superseded_receipts: Vec::new(),
    };
    let (wk, sm, _) = seal_state_row(
        &ek,
        epoch,
        DEPLOYMENT_TABLE,
        AUTHORITY_FENCE_INSTANCE_ID,
        AUTHORITY_FENCE_INSTANCE_ID,
        "sealed_mirror",
        &mirror,
        b"",
        PaddingBucket::Identifier,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.{DEPLOYMENT_TABLE} \
             (instance_id, epoch, binary_version, config_digest, started_at, heartbeat_at, \
              wrapped_key, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (instance_id) DO UPDATE SET \
                 epoch = EXCLUDED.epoch, \
                 binary_version = EXCLUDED.binary_version, \
                 config_digest = EXCLUDED.config_digest, \
                 started_at = EXCLUDED.started_at, \
                 heartbeat_at = EXCLUDED.heartbeat_at, \
                 wrapped_key = EXCLUDED.wrapped_key, \
                 sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[
            &AUTHORITY_FENCE_INSTANCE_ID,
            &epoch_i64,
            &AUTHORITY_FENCE_VERSION,
            &AUTHORITY_FENCE_INSTANCE_ID,
            &db_now,
            &db_now,
            &wk,
            &sm,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// First-claim or verify authoritative `@state` binding BEFORE `initialize_epoch_locked` touches
/// any epoch keys on the keyring (Astra B2 + Claude B1).
///
/// For a fresh database where `authority:fence` does not yet exist, durably persists a recoverable
/// `authority:init` intent carrying the 128-bit initial nonce BEFORE claiming
/// `umbel_keyring.state_binding` (`fence_seq = 1`), and reuses that nonce on retry if an earlier
/// initialization crashed after claiming the keyring and before writing epoch 1 / `authority:fence`.
async fn claim_pre_epoch_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<Option<(StatePrimaryIdentity, String)>, StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_write_tx(client, TxMode::Admin).await?;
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
    let primary = probe_state_primary_identity_tx(&tx, ctx, dedicated_peer_ip).await?;
    let has_fence: bool = tx
        .query_one(
            &format!(
                "SELECT EXISTS (\
                     SELECT 1 FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1\
                 )"
            ),
            &[&AUTHORITY_FENCE_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if has_fence {
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        return Ok(None);
    }
    let existing_init: Option<String> = tx
        .query_opt(
            &format!(
                "SELECT config_digest FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&AUTHORITY_INIT_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .map(|r| r.get(0));
    let init_nonce = match existing_init {
        Some(existing) if !existing.trim().is_empty() => existing,
        _ => {
            let fresh = generate_fence_nonce()?;
            let db_now = query_clock_ms_tx(&tx).await?;
            let empty: &[u8] = &[];
            tx.execute(
                &format!(
                    "INSERT INTO {s}.{DEPLOYMENT_TABLE} \
                     (instance_id, epoch, binary_version, config_digest, started_at, \
                      heartbeat_at, wrapped_key, sealed_mirror) \
                     VALUES ($1, 1, $2, $3, $4, $5, $6, $7) \
                     ON CONFLICT (instance_id) DO UPDATE SET \
                         binary_version = EXCLUDED.binary_version, \
                         config_digest = EXCLUDED.config_digest, \
                         started_at = EXCLUDED.started_at, \
                         heartbeat_at = EXCLUDED.heartbeat_at, \
                         wrapped_key = EXCLUDED.wrapped_key, \
                         sealed_mirror = EXCLUDED.sealed_mirror"
                ),
                &[
                    &AUTHORITY_INIT_INSTANCE_ID,
                    &AUTHORITY_INIT_VERSION,
                    &fresh,
                    &db_now,
                    &db_now,
                    &empty,
                    &empty,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            fresh
        }
    };
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(Some((primary, init_nonce)))
}

pub(crate) fn claim_or_verify_authority_fence_pre_epoch_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
) -> Result<(StateAuthorityProof, Option<String>), StoreError> {
    verify_prod_state_schema(ctx)?;
    let ctx_bg = ctx.clone();
    let peer_ip = conn.peer_ip();
    let maybe_init = conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        claim_pre_epoch_on_client(&mut client, &ctx_bg, peer_ip).await
    })?;
    let Some((primary, init_nonce)) = maybe_init else {
        let proof = verify_authority_fence_readonly_on(ctx, conn)?;
        return Ok((proof, None));
    };
    ctx.keyring_call(|| ctx.keyring().claim_state_binding(&primary, &init_nonce))?;
    Ok((
        StateAuthorityProof::new(primary, 1, init_nonce.clone()),
        Some(init_nonce),
    ))
}

async fn persist_initial_fence_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    nonce_owned: String,
) -> Result<bool, StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_write_tx(client, TxMode::Admin).await?;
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
    if let Some((existing_seq, existing_nonce, _)) = read_authority_fence_tx(&tx, ctx, true).await?
    {
        if existing_seq == 1 && existing_nonce == nonce_owned {
            tx.execute(
                &format!(
                    "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&AUTHORITY_INIT_INSTANCE_ID],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(false);
        }
        // A higher or distinct authenticated fence (for example from a concurrent
        // `bind_state_database_admin` rebind) is already installed; NEVER overwrite it with
        // `seq = 1`.
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        return Ok(true);
    }
    let init_row: Option<String> = tx
        .query_opt(
            &format!(
                "SELECT config_digest FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&AUTHORITY_INIT_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .map(|r| r.get(0));
    if init_row.as_deref() != Some(nonce_owned.as_str()) {
        return Err(StoreError::Conflict {
            current: Some(
                "bootstrap authority:init intent is missing or superseded; refusing to overwrite @state authority fence"
                    .to_owned(),
            ),
        });
    }
    let head = share_state_head(&tx, ctx.schema()).await?;
    write_authority_fence_tx(&tx, ctx, head.current_epoch, 1, nonce_owned, None).await?;
    tx.execute(
        &format!(
            "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
             WHERE instance_id OPERATOR(pg_catalog.=) $1"
        ),
        &[&AUTHORITY_INIT_INSTANCE_ID],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(false)
}

/// Test-only helper exposing initial fence finalization on a fresh dedicated connection so
/// integration tests can exercise a racing initializer finishing after an administrative rebind
/// (Astra B4).
#[cfg(any(test, feature = "testkit"))]
pub(crate) fn persist_initial_authority_fence(
    ctx: &PgStateContext,
    initial_nonce: &str,
) -> Result<(), StoreError> {
    let conn = ctx.pool().connect_dedicated()?;
    persist_initial_authority_fence_on(ctx, &conn, initial_nonce)
}

pub(crate) fn persist_initial_authority_fence_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
    initial_nonce: &str,
) -> Result<(), StoreError> {
    let ctx_bg = ctx.clone();
    let nonce_owned = initial_nonce.to_owned();
    let existing_fence_preserved = conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        persist_initial_fence_on_client(&mut client, &ctx_bg, nonce_owned).await
    })?;
    if existing_fence_preserved {
        let _ = verify_authority_fence_readonly_on(ctx, conn)?;
    }
    Ok(())
}

async fn advance_phase1_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<(StatePrimaryIdentity, u64, String, String), StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_write_tx(client, TxMode::Admin).await?;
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
    let primary = probe_state_primary_identity_tx(&tx, ctx, dedicated_peer_ip).await?;
    let head = share_state_head(&tx, ctx.schema()).await?;
    let Some((seq, nonce, existing_pending)) = read_authority_fence_tx(&tx, ctx, true).await?
    else {
        return Err(StoreError::Invalid(
            "@state is missing its `authority:fence` marker; run `umbel store init` first"
                .to_owned(),
        ));
    };
    let pend = match existing_pending {
        Some(p) if !p.is_empty() => p,
        _ => {
            let fresh = generate_fence_nonce()?;
            write_authority_fence_tx(
                &tx,
                ctx,
                head.current_epoch,
                seq,
                nonce.clone(),
                Some(fresh.clone()),
            )
            .await?;
            fresh
        }
    };
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok((primary, seq, nonce, pend))
}

async fn read_observed_seq_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
) -> Result<Option<u64>, StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_read_tx(client, &TxAccess::Admin, false).await?;
    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{s}:deployment-instances"),
    );
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    let seq = read_authority_fence_tx(&tx, ctx, false)
        .await?
        .map(|(seq, _, _)| seq);
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(seq)
}

async fn advance_phase3_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    expected_cur_seq: u64,
    expected_cur_nonce: &str,
    next_seq: u64,
    next_nonce: String,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_write_tx(client, TxMode::Admin).await?;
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
    let head = share_state_head(&tx, ctx.schema()).await?;
    match read_authority_fence_tx(&tx, ctx, true).await? {
        Some((existing_seq, existing_nonce, existing_pending))
            if existing_seq == expected_cur_seq
                && existing_nonce == expected_cur_nonce
                && existing_pending.as_deref() == Some(next_nonce.as_str()) =>
        {
            write_authority_fence_tx(&tx, ctx, head.current_epoch, next_seq, next_nonce, None)
                .await?;
        }
        Some((existing_seq, existing_nonce, _))
            if existing_seq == next_seq && existing_nonce == next_nonce =>
        {
            // Already promoted to our exact target fence by a concurrent peer.
        }
        Some((existing_seq, _, _)) if existing_seq > next_seq => {
            // Already superseded by a strictly newer fence on this same connection; preserve it
            // without regressing `fence_seq`.
        }
        Some((existing_seq, _, _)) => {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "@state authority:fence changed unexpectedly during Phase-3 promotion (expected seq={expected_cur_seq} with matching pending nonce, observed seq={existing_seq}); refusing to overwrite"
                )),
            });
        }
        None => {
            return Err(StoreError::Conflict {
                current: Some(
                    "@state authority:fence row is missing during Phase-3 promotion; refusing to synthesize a fence"
                        .to_owned(),
                ),
            });
        }
    }
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Test-only helper exposing Phase-3 fence promotion directly on a dedicated connection so
/// integration tests can verify strict CAS refusal on missing or mismatched `authority:fence` rows
/// (Class 2).
#[cfg(any(test, feature = "testkit"))]
pub(crate) fn advance_phase3_for_test_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
    expected_cur_seq: u64,
    expected_cur_nonce: &str,
    next_seq: u64,
    next_nonce: &str,
) -> Result<(), StoreError> {
    let ctx_bg = ctx.clone();
    let cur_nonce_owned = expected_cur_nonce.to_owned();
    let next_nonce_owned = next_nonce.to_owned();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        advance_phase3_on_client(
            &mut client,
            &ctx_bg,
            expected_cur_seq,
            &cur_nonce_owned,
            next_seq,
            next_nonce_owned,
        )
        .await
    })
}

/// Three-phase crash-safe authority fence verification and rotation between `@state` and
/// `umbel_keyring.state_binding`, bound strictly to a single [`PgDedicatedConnection`] across
/// Phase 1, Phase 2 conflict checks, and strict-CAS Phase 3 promotion (Class 2).
pub(crate) fn advance_and_verify_authority_fence_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
) -> Result<StateAuthorityProof, StoreError> {
    umbel_store::blocking::check()?;
    verify_prod_state_schema(ctx)?;
    let mut attempt = 0u8;
    let (proof, expected_cur_seq, expected_cur_nonce) = loop {
        attempt += 1;
        let ctx_bg = ctx.clone();
        let peer_ip = conn.peer_ip();
        let (primary, cur_seq, cur_nonce, pending_nonce) =
            conn.with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                advance_phase1_on_client(&mut client, &ctx_bg, peer_ip).await
            })?;

        // Phase 2: atomically verify and advance `umbel_keyring.state_binding`.
        match ctx.keyring_call(|| {
            ctx.keyring().advance_state_authority_fence(
                &primary,
                cur_seq,
                &cur_nonce,
                &pending_nonce,
            )
        }) {
            Ok(proof) => break (proof, cur_seq, cur_nonce),
            Err(err @ StoreError::Conflict { .. }) => {
                let ctx_chk = ctx.clone();
                let observed_seq = conn.with_client(move |client_mutex| async move {
                    let mut client = client_mutex.lock().await;
                    read_observed_seq_on_client(&mut client, &ctx_chk).await
                })?;
                if observed_seq.is_some_and(|seq| seq > cur_seq) {
                    if attempt < 4 {
                        continue;
                    }
                    return Err(StoreError::Conflict {
                        current: Some(
                            "authoritative @state writer fence advance contended with concurrent peers (fence_seq kept advancing); retry startup"
                                .to_owned(),
                        ),
                    });
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        }
    };

    // Phase 3: strict-CAS promotion of `authority:fence` on the EXACT same dedicated connection.
    let ctx_bg3 = ctx.clone();
    let next_seq = proof.fence_seq;
    let next_nonce = proof.fence_nonce.clone();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        advance_phase3_on_client(
            &mut client,
            &ctx_bg3,
            expected_cur_seq,
            &expected_cur_nonce,
            next_seq,
            next_nonce,
        )
        .await
    })?;
    Ok(proof)
}

pub(crate) async fn verify_readonly_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<StateAuthorityProof, StoreError> {
    let s = ctx.schema().as_str();
    let tx = begin_read_tx(client, &TxAccess::Admin, false).await?;
    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{s}:deployment-instances"),
    );
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    let proof = verify_authority_fence_on_tx(&tx, ctx, dedicated_peer_ip).await?;
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(proof)
}

/// Read-only verification of `@state`'s `authority:fence` against `umbel_keyring.state_binding`
/// on a fresh dedicated connection (using that connection's own TCP peer IP; Class 2).
pub(crate) fn verify_authority_fence_readonly_impl(
    ctx: &PgStateContext,
) -> Result<StateAuthorityProof, StoreError> {
    let conn = ctx.pool().connect_dedicated()?;
    verify_authority_fence_readonly_on(ctx, &conn)
}

/// Open a dedicated connection to `@state`, verify its `authority:fence` against
/// `umbel_keyring.state_binding`, and return that SAME verified connection so callers (such as
/// `list_retired_before` preview) read metadata directly from the verified primary with zero
/// failover window.
pub(crate) fn connect_verified_authoritative_state_connection(
    ctx: &PgStateContext,
) -> Result<PgDedicatedConnection, StoreError> {
    let conn = ctx.pool().connect_dedicated()?;
    verify_authority_fence_readonly_on(ctx, &conn)?;
    Ok(conn)
}

pub(crate) fn verify_authority_fence_readonly_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
) -> Result<StateAuthorityProof, StoreError> {
    umbel_store::blocking::check()?;
    verify_prod_state_schema(ctx)?;
    let ctx_bg = ctx.clone();
    let peer_ip = conn.peer_ip();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        verify_readonly_on_client(&mut client, &ctx_bg, peer_ip).await
    })
}

/// Commit a `@state` lease transaction (`register_instance` or `heartbeat_instance`) ONLY while
/// holding `"umbel_keyring:authority-rebind"` SHARED and `"umbel_keyring:root"` SHARED inside an
/// open pooled keyring transaction that verified `umbel_keyring.state_binding` against the primary
/// identity probed directly ON `state_tx` (the exact connection committing the lease write!),
/// closing any cross-connection promotion or failover race window (Astra B1 + B5).
///
/// Strict lock order: `{s}:deployment-instances` (already held EXCLUSIVE on `state_tx`) ->
/// `"umbel_keyring:authority-rebind"` (SHARED) -> `"umbel_keyring:root"` (SHARED).
pub(super) async fn commit_state_tx_under_authority_guard<'a>(
    state_tx: tokio_postgres::Transaction<'a>,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
    check_authority: bool,
    map_authority_loss_to_invalid: bool,
    before_state_commit: impl FnOnce(),
) -> Result<(), StoreError> {
    if !check_authority {
        before_state_commit();
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        return Ok(());
    }
    let map_err = |err: StoreError| {
        if map_authority_loss_to_invalid {
            map_heartbeat_authority_err(err)
        } else {
            err
        }
    };
    verify_prod_state_schema(ctx).map_err(map_err)?;
    let primary = probe_state_primary_identity_tx(&state_tx, ctx, dedicated_peer_ip)
        .await
        .map_err(map_err)?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(map_err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); revoking serving lease",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        }));
    }
    let Some((cur_seq, cur_nonce, pending_nonce)) = read_authority_fence_tx(&state_tx, ctx, false)
        .await
        .map_err(map_err)?
    else {
        return Err(map_err(StoreError::Invalid(
            "@state is missing its `authority:fence` marker; run `umbel store init` first"
                .to_owned(),
        )));
    };
    if let Some(kr_pool) = ctx.keyring().pg_pool() {
        let mut kr_client = kr_pool
            .inner()
            .get()
            .await
            .map_err(|e| map_err(map_pool_error(&e)))?;
        let kr_tx = begin_read_tx(&mut kr_client, &TxAccess::Admin, false)
            .await
            .map_err(map_err)?;
        let _proof = crate::keyring::verify_state_authority_fence_tx(
            &kr_tx,
            &primary,
            cur_seq,
            &cur_nonce,
            pending_nonce.as_deref(),
        )
        .await
        .map_err(map_err)?;
        before_state_commit();
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let _ = kr_tx.commit().await;
    } else {
        let _proof = ctx
            .keyring_call(|| {
                ctx.keyring().verify_state_authority_fence(
                    &primary,
                    cur_seq,
                    &cur_nonce,
                    pending_nonce.as_deref(),
                )
            })
            .map_err(map_err)?;
        before_state_commit();
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

/// Acquire and verify the PostgreSQL keyring authority fence (`umbel_keyring:authority-rebind`
/// SHARED + `umbel_keyring:root` SHARED under explicit `READ COMMITTED`, matching
/// `pinned_authority_proof`, and confirming `umbel_keyring.move_check_open`) for an active
/// `store-move --state` transaction (B2).
///
/// For normal serving traffic (`ctx.active_move_attempt().is_none()`), returns `Ok(None)` with
/// zero round trips. Call BEFORE any non-transactional sequence mutation (`setval`/`nextval`) or
/// right before `state_tx.commit()`, and hold the returned keyring transaction open until AFTER
/// `state_tx.commit()` completes.
pub(crate) async fn acquire_move_authority_fence_tx<'a>(
    state_tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    kr_client: &'a mut Option<crate::connect::PooledPgClient>,
) -> Result<Option<tokio_postgres::Transaction<'a>>, StoreError> {
    let Some((move_id, attempt_token)) = ctx.active_move_attempt() else {
        return Ok(None);
    };
    verify_prod_state_schema(ctx)?;
    let primary = probe_state_primary_identity_tx(state_tx, ctx, ctx.pinned_peer_ip()).await?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); refusing move-bound write",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        });
    }
    let Some((cur_seq, cur_nonce, pending_nonce)) =
        read_authority_fence_tx(state_tx, ctx, false).await?
    else {
        return Err(StoreError::Invalid(
            "@state is missing its `authority:fence` marker; run `umbel store init` first"
                .to_owned(),
        ));
    };
    if let Some(kr_pool) = ctx.keyring().pg_pool() {
        let client = kr_pool
            .inner()
            .get()
            .await
            .map_err(|e| map_pool_error(&e))?;
        let slot = kr_client.insert(client);
        let kr_tx = begin_read_tx(slot, &TxAccess::Admin, false).await?;
        let proof = crate::keyring::verify_state_authority_fence_tx(
            &kr_tx,
            &primary,
            cur_seq,
            &cur_nonce,
            pending_nonce.as_deref(),
        )
        .await?;
        if let Some(pinned) = ctx.pinned_authority_proof()
            && *pinned != proof
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "@state authority fence advanced during move-bound write (pinned seq {}, observed seq {}); refusing commit on superseded connection",
                    pinned.fence_seq, proof.fence_seq
                )),
            });
        }
        let is_open: bool = kr_tx
            .query_one(
                "SELECT umbel_keyring.move_check_open($1, $2)",
                &[&move_id, &attempt_token],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if !is_open {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring reservation for state-move `{move_id}` is no longer open for this attempt; refusing move-bound commit"
                )),
            });
        }
        Ok(Some(kr_tx))
    } else {
        let proof = ctx.keyring_call(|| {
            ctx.keyring().verify_state_authority_fence(
                &primary,
                cur_seq,
                &cur_nonce,
                pending_nonce.as_deref(),
            )
        })?;
        if let Some(pinned) = ctx.pinned_authority_proof()
            && *pinned != proof
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "@state authority fence advanced during move-bound write (pinned seq {}, observed seq {}); refusing commit",
                    pinned.fence_seq, proof.fence_seq
                )),
            });
        }
        Ok(None)
    }
}

/// Commit a `@state` write transaction, holding the PostgreSQL keyring authority fence
/// (`umbel_keyring:authority-rebind` SHARED + `umbel_keyring:root` SHARED under `READ COMMITTED`)
/// across `state_tx.commit()` whenever `ctx` is bound to an active `store-move --state` attempt.
pub(crate) async fn commit_move_fenced_tx(
    state_tx: tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<(), StoreError> {
    let mut kr_client = None;
    let kr_tx = acquire_move_authority_fence_tx(&state_tx, ctx, &mut kr_client).await?;
    state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
    if let Some(kr_tx) = kr_tx {
        let _ = kr_tx.commit().await;
    }
    Ok(())
}

/// Admin failover rebind: holds `{s}:deployment-instances` EXCLUSIVE across probing the target's
/// primary identity and AEAD-authenticated `move:*` / `move-receipt:*` inventory, the keyring
/// rebind (which serializes against cleanup, lease commits, and active moves under
/// `"umbel_keyring:cleanup-fence"`, `"umbel_keyring:authority-rebind"`, and `"umbel_keyring:root"`
/// — preserving an active move reservation ONLY when the target genuinely holds the matching
/// authenticated move/receipt row), and the monotonic `authority:fence` update in `@state`
/// (Astra B1 + B2 + B5 + B6).
pub(crate) fn bind_state_database_admin_impl(
    ctx: &PgStateContext,
    keyring_admin: &PgAdminConnection,
) -> Result<StateRebindReport, StoreError> {
    umbel_store::blocking::check()?;
    let expected_keyring = verify_prod_state_schema_and_keyring(ctx)?;
    let new_nonce = generate_fence_nonce()?;
    let kr_client = Arc::clone(keyring_admin.client());
    let kr_runtime = Arc::clone(keyring_admin.runtime());
    let conn = ctx.pool().connect_dedicated()?;
    let peer_ip = conn.peer_ip();
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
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
        let primary = probe_state_primary_identity_tx(&tx, &ctx_bg, peer_ip).await?;
        let target_move_state = read_verified_target_move_state_tx(&tx, &ctx_bg).await?;
        let existing_seq = read_authority_fence_tx(&tx, &ctx_bg, true)
            .await?
            .map(|(seq, _, _)| seq);
        let min_next_seq = existing_seq.map_or(1, |s| s.saturating_add(1));
        let (next_seq, preserved_active_move) = ctx_bg.keyring_call(|| {
            crate::keyring::bind_state_database_admin_pg(
                Arc::clone(&kr_client),
                &kr_runtime,
                &expected_keyring,
                &primary,
                &target_move_state,
                &new_nonce,
                min_next_seq,
            )
        })?;
        if let Some(prev_seq) = existing_seq
            && prev_seq >= next_seq
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "refusing to regress @state authority fence from seq {prev_seq} to {next_seq}"
                )),
            });
        }
        let head = share_state_head(&tx, ctx_bg.schema()).await?;
        write_authority_fence_tx(&tx, &ctx_bg, head.current_epoch, next_seq, new_nonce, None)
            .await?;
        tx.execute(
            &format!(
                "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1"
            ),
            &[&AUTHORITY_INIT_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(StateRebindReport {
            system_identifier: primary.system_identifier,
            database: primary.database,
            endpoint: primary.endpoint,
            timeline_id: primary.timeline_id,
            fence_seq: next_seq,
            preserved_active_move,
        })
    })
}

/// Build an authenticated [`VerifiedReceiptReleaseProof`] for `move-receipt:<move_id>` matching
/// `expected_digest` inside ONE SINGLE `@state` transaction on a dedicated connection (`READ
/// COMMITTED` under `{s}:deployment-instances` SHARED), probing primary identity with that
/// socket's peer IP, reading `authority:fence`, authenticating `move-receipt:<move_id>`, AND
/// verifying `umbel_keyring.state_binding` on that exact same connection (Class 2).
pub(crate) fn build_cleanup_proof(
    ctx: &PgStateContext,
    move_id: &str,
    expected_digest: &str,
) -> Result<VerifiedReceiptReleaseProof, StoreError> {
    umbel_store::blocking::check()?;
    verify_prod_state_schema(ctx)?;
    let receipt_id = format!("move-receipt:{move_id}");
    let conn = ctx.pool().connect_dedicated()?;
    let peer_ip = conn.peer_ip();
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    let expected = expected_digest.to_owned();
    let (authority, receipt_token): (StateAuthorityProof, String) =
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let rcpt_row = tx
                .query_opt(
                    &format!(
                        "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                                heartbeat_at, wrapped_key, sealed_mirror \
                         FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) $1"
                    ),
                    &[&receipt_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let Some(rcpt_row) = rcpt_row else {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "target @state does not hold verified move-receipt `{receipt_id}`; refusing to delete local state"
                    )),
                });
            };
            let mirror = verify_deployment_marker_row(
                &ctx_bg,
                &rcpt_row,
                &receipt_id,
                "state-move-receipt",
                None,
            )?;
            if mirror.config_digest != expected {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "target @state move-receipt `{receipt_id}` digest mismatch; refusing to delete local state"
                    )),
                });
            }
            let receipt_token = mirror.move_attempt_token.ok_or_else(|| {
                StoreError::Corrupt(format!(
                    "move-receipt `{receipt_id}` is missing its sealed attempt token"
                ))
            })?;
            let authority = verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((authority, receipt_token))
        })?;
    Ok(VerifiedReceiptReleaseProof::new(
        move_id.to_owned(),
        receipt_token,
        authority,
    ))
}

pub(crate) fn verify_cleanup_authorization_impl(
    ctx: &PgStateContext,
    move_id: &str,
    expected_digest: &str,
    require_sealed: bool,
) -> Result<(), StoreError> {
    let proof = build_cleanup_proof(ctx, move_id, expected_digest)?;
    ctx.keyring_call(|| {
        ctx.keyring()
            .verify_cleanup_authorization(&proof, require_sealed)
    })
}

pub(crate) fn acquire_cleanup_fence_impl(
    ctx: &PgStateContext,
    move_id: &str,
    expected_digest: &str,
    require_sealed: bool,
) -> Result<KeyringCleanupFence, StoreError> {
    let proof = build_cleanup_proof(ctx, move_id, expected_digest)?;
    ctx.keyring_call(|| ctx.keyring().acquire_cleanup_fence(&proof, require_sealed))
}

#[cfg(test)]
mod tests {
    use super::parse_walfile_timeline_id;

    #[test]
    fn parse_walfile_timeline_id_extracts_active_hex_timeline_and_rejects_malformed() {
        assert_eq!(
            parse_walfile_timeline_id("000000010000000000000001").unwrap(),
            1
        );
        assert_eq!(
            parse_walfile_timeline_id("00000002000000000000000A").unwrap(),
            2
        );
        assert_eq!(
            parse_walfile_timeline_id("0000001A00000001000000FF\n").unwrap(),
            26
        );
        assert!(parse_walfile_timeline_id("000000000000000000000001").is_err());
        assert!(parse_walfile_timeline_id("short").is_err());
        assert!(parse_walfile_timeline_id("0000000G0000000000000001").is_err());
    }
}
