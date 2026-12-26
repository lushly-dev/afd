//! Keyring-epoch crash reconciliation and insert-once `move-receipt:<id>` recording for
//! [`super::PgStateKeyAdmin`].

use std::collections::{BTreeSet, HashMap, HashSet};

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::map_pg_error;
use crate::keyring::{EpochEntryMeta, EpochState};
use crate::meta::SpaceEpochDiagnostics;
use crate::seal::PaddingBucket;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::mirrors::DeploymentInstanceMirror;
use super::rotation::DEPLOYMENT_TABLE;
use super::rotation_rows::{
    count_state_rows_below_epoch, count_state_rows_on_epoch, verify_deployment_marker_row,
};
use super::schema::verify_state_rotation_rls;
use super::{PgStateContext, lock_state_head, query_clock_ms_tx, seal_state_row, share_state_head};

/// Reserved instance id anchoring the sealed SHA-256 digests of all six shared `host:*` signing
/// keys in `@state.deployment_instances` once a shared deployment bootstraps them.
pub(crate) const HOST_KEYS_SEALED_INSTANCE_ID: &str = "host-keys:sealed";
const HOST_KEYS_SEALED_VERSION: &str = "host-keys-sealed";

/// Reject reserved migration, host-key, and authority marker prefixes (`move:`, `move-receipt:`,
/// `host-keys:`, and `authority:`) on public [`super::PgDeploymentRegistry`] registration,
/// heartbeat, and deregistration operations.
pub(crate) fn reject_reserved_move_instance_id(instance_id: &str) -> Result<(), StoreError> {
    if instance_id.starts_with("move:")
        || instance_id.starts_with("move-receipt:")
        || instance_id.starts_with("host-keys:")
        || instance_id.starts_with("authority:")
    {
        return Err(StoreError::invalid(format!(
            "instance_id `{instance_id}` uses a reserved prefix (`move:`, `move-receipt:`, `host-keys:`, or `authority:`)"
        )));
    }
    Ok(())
}

/// Strictly read-only check that `@state`'s current epoch exists and its keyring epoch key is
/// loadable. Does NOT resume pending period destructions or take write leases, so diagnostic
/// commands like `workspace-doctor` never trigger irreversible key destructions.
pub(crate) fn verify_current_epoch_readonly_impl(ctx: &PgStateContext) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let ctx_bg = ctx.clone();
    let schema = ctx.schema().clone();
    let current = ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let head = super::read_state_head(&tx, &schema).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok::<_, StoreError>(head.current_epoch)
    })?;
    let _ =
        ctx.keyring()
            .backend()
            .load_epoch_key(ctx.backend_id(), ctx.schema().as_str(), current)?;
    Ok(current)
}

/// Strictly read-only epoch diagnostics for `@state` (matching `meta::inspect_space_epochs` so
/// `store.epochs` applies the same 1-epoch-late warning, 4-epoch-late failure, and `EpochInUse`
/// failure rules to `@state` as to ordinary spaces).
pub(crate) fn inspect_state_epochs_impl(
    ctx: &PgStateContext,
) -> Result<SpaceEpochDiagnostics, StoreError> {
    umbel_store::blocking::check()?;
    let kr_epochs = ctx
        .keyring()
        .backend()
        .list_epochs(ctx.backend_id(), ctx.schema().as_str())?;
    let mut retired_candidates: BTreeSet<u64> = kr_epochs
        .iter()
        .filter(|e| e.state == EpochState::Retired)
        .map(|e| e.epoch)
        .collect();
    let kr_current_started: Option<i64> = kr_epochs
        .iter()
        .find(|e| e.state == EpochState::Current)
        .map(|e| e.switched_at.unwrap_or(e.created_at));

    let ctx_bg = ctx.clone();
    let schema = ctx.schema().clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
        let head = super::read_state_head(&tx, &schema).await?;
        let s = schema.as_str();

        let meta_rows = tx
            .query(
                "SELECT epoch, state, created_at, switched_at \
                 FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                 ORDER BY epoch ASC",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut meta_current_started: Option<i64> = None;
        for row in meta_rows {
            let ep_i64: i64 = row.get(0);
            let ep = u64::try_from(ep_i64).map_err(|_| {
                StoreError::Corrupt("negative epoch in umbel_meta.epochs".to_owned())
            })?;
            let state: String = row.get(1);
            let created_at: i64 = row.get(2);
            let switched_at: Option<i64> = row.get(3);
            if ep == head.current_epoch {
                meta_current_started = Some(switched_at.unwrap_or(created_at));
            }
            if matches!(state.as_str(), "retired" | "destroyed") {
                retired_candidates.insert(ep);
            }
        }

        let rows_below_current =
            count_state_rows_below_epoch(&tx, &schema, head.current_epoch).await?;
        let mut retired_epochs_in_use = Vec::new();
        for ep in retired_candidates {
            let count = count_state_rows_on_epoch(&tx, &schema, ep).await?;
            if count > 0 {
                retired_epochs_in_use.push((ep, count));
            }
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;

        let oldest_live_epoch = head
            .live_epochs
            .iter()
            .copied()
            .min()
            .unwrap_or(head.current_epoch);
        let epochs_behind = head.current_epoch.saturating_sub(oldest_live_epoch);
        let current_epoch_started_at = meta_current_started.or(kr_current_started);

        Ok(SpaceEpochDiagnostics {
            current_epoch: head.current_epoch,
            live_epochs: head.live_epochs,
            current_epoch_started_at,
            oldest_live_epoch,
            epochs_behind,
            rows_below_current,
            retired_epochs_in_use,
            frozen: false,
            retired: false,
            store_id: head.store_id,
        })
    })
}

/// Reconcile committed `umbel_meta.epochs` transitions for `@state` against the keyring so a
/// crash or keyring outage after committing `live_epochs` / `umbel_meta.epochs` in PostgreSQL
/// never leaves a retired epoch stuck in `EpochState::Current` or blocks `destroy_epoch`.
///
/// Mirrors the space backend's `reconcile_keyring_epochs_from_meta`, including its recovery
/// window rule for a replayed `destroyed` intent (#3939): the keyring entry is destroyed only
/// once the keyring's own `retired_at <= replay_destroy_cutoff_ms`; before then the replay is
/// skipped, an entry not yet retired is stamped retired first, and `None` defers every destroyed
/// replay to the maintenance and rekey paths. Returns the set of epoch numbers whose keyring
/// destruction was replayed during reconciliation.
pub(crate) fn reconcile_state_keyring_epochs_from_meta(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
    current_epoch: u64,
    authority: Option<&crate::keyring::StateAuthorityProof>,
    replay_destroy_cutoff_ms: Option<i64>,
) -> Result<HashSet<u64>, StoreError> {
    let owned_auth = if authority.is_none() && ctx.key_namespace().is_none() {
        Some(super::authority::verify_authority_fence_readonly_on(
            ctx, conn,
        )?)
    } else {
        None
    };
    let eff_auth = authority.or(owned_auth.as_ref());
    let schema = ctx.schema().clone();
    let meta_rows: Vec<(u64, String)> = conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let s = schema.as_str();
        let rows = tx
            .query(
                "SELECT epoch, state FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                 ORDER BY epoch ASC",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let ep = u64::try_from(row.get::<_, i64>(0)).map_err(|_| {
                StoreError::Corrupt("negative epoch in umbel_meta.epochs".to_owned())
            })?;
            let state: String = row.get(1);
            out.push((ep, state));
        }
        Ok(out)
    })?;

    let backend_id = ctx.backend_id();
    let s = ctx.schema().as_str();
    let keyring_entries: HashMap<u64, EpochEntryMeta> = ctx
        .keyring()
        .backend()
        .list_epochs(backend_id, s)?
        .into_iter()
        .map(|e| (e.epoch, e))
        .collect();
    let keyring_epochs: HashMap<u64, EpochState> = keyring_entries
        .iter()
        .map(|(&ep, e)| (ep, e.state))
        .collect();

    match keyring_epochs.get(&current_epoch) {
        None => {
            return Err(StoreError::EpochMissing {
                epoch: current_epoch,
            });
        }
        Some(EpochState::Retired) => {
            return Err(StoreError::Corrupt(format!(
                "current @state epoch {current_epoch} is marked retired in keyring"
            )));
        }
        Some(EpochState::Created) => match eff_auth {
            Some(auth) => {
                ctx.keyring()
                    .mark_epoch_current_bound(backend_id, s, current_epoch, auth)?
            }
            None => ctx
                .keyring()
                .backend()
                .mark_epoch_current(backend_id, s, current_epoch)?,
        },
        Some(EpochState::Current) => {}
    }

    let mut replayed_destroyed = HashSet::new();
    for (ep, state) in meta_rows {
        match (state.as_str(), keyring_epochs.get(&ep)) {
            ("current", None) => return Err(StoreError::EpochMissing { epoch: ep }),
            ("current", Some(EpochState::Retired)) => {
                return Err(StoreError::Corrupt(format!(
                    "@state meta epoch {ep} is current but keyring marks it retired"
                )));
            }
            ("current", Some(EpochState::Created)) => match eff_auth {
                Some(auth) => ctx
                    .keyring()
                    .mark_epoch_current_bound(backend_id, s, ep, auth)?,
                None => ctx
                    .keyring()
                    .backend()
                    .mark_epoch_current(backend_id, s, ep)?,
            },
            ("retired", Some(EpochState::Created | EpochState::Current)) => match eff_auth {
                Some(auth) => ctx
                    .keyring()
                    .mark_epoch_retired_bound(backend_id, s, ep, auth)?,
                None => ctx
                    .keyring()
                    .backend()
                    .mark_epoch_retired(backend_id, s, ep)?,
            },
            ("destroyed", Some(_)) => {
                // Wait out the recovery window from the keyring's own `retired_at` (#3939).
                let kr_retired_at = keyring_entries.get(&ep).and_then(|e| {
                    (e.state == EpochState::Retired)
                        .then_some(e.retired_at)
                        .flatten()
                });
                let Some(kr_ts) = kr_retired_at else {
                    verify_state_epoch_unreferenced_for_replay(ctx, conn, ep)?;
                    match eff_auth {
                        Some(auth) => ctx
                            .keyring()
                            .mark_epoch_retired_bound(backend_id, s, ep, auth)?,
                        None => ctx
                            .keyring()
                            .backend()
                            .mark_epoch_retired(backend_id, s, ep)?,
                    }
                    continue;
                };
                if replay_destroy_cutoff_ms.is_none_or(|cutoff| kr_ts > cutoff) {
                    continue;
                }
                verify_state_epoch_unreferenced_for_replay(ctx, conn, ep)?;
                let destroy_res = match eff_auth {
                    Some(auth) => ctx
                        .keyring()
                        .destroy_epoch_key_bound(backend_id, s, ep, auth),
                    None => ctx.keyring().destroy_epoch_key(backend_id, s, ep),
                };
                match destroy_res {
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

fn verify_state_epoch_unreferenced_for_replay(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
    epoch: u64,
) -> Result<(), StoreError> {
    let schema = ctx.schema().clone();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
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
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

pub use super::move_reserve::StateMoveOpLease;
pub(crate) use super::move_reserve::{
    assert_active_move_for_replace_tx, assert_active_move_tx, has_verified_move_receipt_impl,
    parse_move_reservation_token, parse_move_reservation_tokens, record_state_move_receipt_impl,
    release_state_move_reservation_impl, verify_state_move_receipt_impl,
};

/// Verify that every migrated host key recorded in `expected_keys` (`name -> sha256:<hex>`) is
/// present in the PostgreSQL keyring with its exact SHA-256 fingerprint, preserving storage error
/// classifications (Astra B1 + Opus I2).
///
/// # Errors
/// [`StoreError::Corrupt`] if any migrated key is missing or has a mismatched digest; storage errors.
pub fn verify_migrated_keys_in_keyring_map(
    ctx: &PgStateContext,
    expected_keys: &std::collections::BTreeMap<String, String>,
    source_desc: &str,
) -> Result<(), StoreError> {
    use sha2::Digest as _;
    use umbel_store::state::KeyStore as _;
    use zeroize::Zeroizing;

    if expected_keys.is_empty() {
        return Ok(());
    }
    let key_store = super::PgKeyStore::new(std::sync::Arc::clone(ctx.keyring()));
    for (name, expected_sha256) in expected_keys {
        let got = key_store.read_key(name).map_err(|e| match e {
            umbel_store::state::StateError::Corrupt { message, .. } => StoreError::Corrupt(message),
            umbel_store::state::StateError::Conflict(msg) => {
                StoreError::Conflict { current: Some(msg) }
            }
            umbel_store::state::StateError::Invalid(m) => StoreError::Invalid(m),
            umbel_store::state::StateError::Timeout { .. } => StoreError::Busy,
            umbel_store::state::StateError::Unavailable { retryable, .. } => {
                StoreError::Unavailable { retryable }
            }
            umbel_store::state::StateError::Failed { message, .. } => StoreError::Io(message),
            other => StoreError::Io(other.to_string()),
        })?;
        let Some(bytes) = got else {
            return Err(StoreError::Corrupt(format!(
                "{source_desc} records migrated host key `{name}` that is missing from the keyring (the keyring database may have been restored to a pre-migration snapshot); refusing to continue or bootstrap a replacement key"
            )));
        };
        let bytes = Zeroizing::new(bytes);
        let digest = sha2::Sha256::digest(&bytes);
        let actual = format!("sha256:{}", crate::seal::encode_hex(&digest));
        if actual != *expected_sha256 {
            return Err(StoreError::Corrupt(format!(
                "{source_desc} records migrated host key `{name}` with digest `{expected_sha256}`, but keyring holds `{actual}`"
            )));
        }
    }
    Ok(())
}

/// Parsed durable `@state` host-key anchor state (`host-keys:sealed` + every `move-receipt:*`).
struct ParsedHostKeyAnchors {
    sealed: Option<DeploymentInstanceMirror>,
    receipts: Vec<(String, std::collections::BTreeMap<String, String>)>,
}

/// Authenticate every durable `move-receipt:*` AND `host-keys:sealed` anchor row in
/// `@state.deployment_instances` and verify that the PostgreSQL keyring holds the authoritative
/// host-key generation (accounting for an authenticated in-flight or completed `store-rekey
/// hostKeys=true` transition while still verifying every `move-receipt:*` AEAD mirror and
/// enforcing every non-superseded receipt).
pub(crate) fn verify_all_move_receipt_keys_impl(ctx: &PgStateContext) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let ctx_bg = ctx.clone();
    let anchors = ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let out = read_move_receipt_and_anchor_mirrors_tx(&tx, &ctx_bg).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok::<_, StoreError>(out)
    })?;
    verify_parsed_anchors_against_keyring(ctx, &anchors)
}

fn verify_parsed_anchors_against_keyring(
    ctx: &PgStateContext,
    anchors: &ParsedHostKeyAnchors,
) -> Result<(), StoreError> {
    let mut superseded: std::collections::HashSet<&str> = std::collections::HashSet::new();
    if let Some(sealed) = &anchors.sealed {
        for id in &sealed.superseded_receipts {
            superseded.insert(id.as_str());
        }
        if !sealed.pending_rotated_keys.is_empty() {
            // Two-phase host-key rotation in flight (crash between Phase 1/2/3): live keyring MUST
            // match EITHER the staged next generation (`pending_rotated_keys`, in which case
            // `pending_superseded_receipts` also apply) OR the pre-rotation generation
            // (`migrated_keys`). Any other mismatch fails closed with `StoreError::Corrupt`.
            match verify_migrated_keys_in_keyring_map(
                ctx,
                &sealed.pending_rotated_keys,
                "@state anchor `host-keys:sealed` (staged rotation)",
            ) {
                Ok(()) => {
                    for id in &sealed.pending_superseded_receipts {
                        superseded.insert(id.as_str());
                    }
                }
                Err(StoreError::Corrupt(_)) => {
                    verify_migrated_keys_in_keyring_map(
                        ctx,
                        &sealed.migrated_keys,
                        "@state anchor `host-keys:sealed`",
                    )?;
                }
                Err(other) => return Err(other),
            }
        } else {
            verify_migrated_keys_in_keyring_map(
                ctx,
                &sealed.migrated_keys,
                "@state anchor `host-keys:sealed`",
            )?;
        }
    }
    for (receipt_id, keys) in &anchors.receipts {
        if superseded.contains(receipt_id.as_str()) {
            continue;
        }
        verify_migrated_keys_in_keyring_map(ctx, keys, &format!("@state anchor `{receipt_id}`"))?;
    }
    Ok(())
}

async fn read_move_receipt_and_anchor_mirrors_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<ParsedHostKeyAnchors, StoreError> {
    let s = ctx.schema().as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE pg_catalog.starts_with(instance_id, 'move-receipt:') \
                    OR instance_id OPERATOR(pg_catalog.=) $1 \
                 ORDER BY instance_id ASC"
            ),
            &[&HOST_KEYS_SEALED_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut sealed = None;
    let mut receipts = Vec::new();
    for row in rows {
        let inst_id: String = row.get(0);
        if inst_id == HOST_KEYS_SEALED_INSTANCE_ID {
            let mirror = verify_deployment_marker_row(
                ctx,
                &row,
                HOST_KEYS_SEALED_INSTANCE_ID,
                HOST_KEYS_SEALED_VERSION,
                Some(HOST_KEYS_SEALED_INSTANCE_ID),
            )?;
            sealed = Some(mirror);
        } else {
            let mirror =
                verify_deployment_marker_row(ctx, &row, &inst_id, "state-move-receipt", None)?;
            if !mirror.migrated_keys.is_empty() {
                receipts.push((inst_id, mirror.migrated_keys));
            }
        }
    }
    Ok(ParsedHostKeyAnchors { sealed, receipts })
}

async fn read_sealed_keys_anchor_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<Option<DeploymentInstanceMirror>, StoreError> {
    let s = ctx.schema().as_str();
    let row = tx
        .query_opt(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1"
            ),
            &[&HOST_KEYS_SEALED_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        Some(r) => Ok(Some(verify_deployment_marker_row(
            ctx,
            &r,
            HOST_KEYS_SEALED_INSTANCE_ID,
            HOST_KEYS_SEALED_VERSION,
            Some(HOST_KEYS_SEALED_INSTANCE_ID),
        )?)),
        None => Ok(None),
    }
}

async fn upsert_sealed_keys_anchor_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    migrated_keys: std::collections::BTreeMap<String, String>,
    pending_rotated_keys: std::collections::BTreeMap<String, String>,
    superseded_receipts: Vec<String>,
    pending_superseded_receipts: Vec<String>,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let head = share_state_head(tx, ctx.schema()).await?;
    let db_now = query_clock_ms_tx(tx).await?;
    let epoch_i64 = i64::try_from(head.current_epoch)
        .map_err(|_| StoreError::Corrupt("state epoch overflow".to_owned()))?;
    let mirror = DeploymentInstanceMirror {
        instance_id: HOST_KEYS_SEALED_INSTANCE_ID.to_owned(),
        binary_version: HOST_KEYS_SEALED_VERSION.to_owned(),
        config_digest: HOST_KEYS_SEALED_INSTANCE_ID.to_owned(),
        started_at: db_now,
        heartbeat_at: db_now,
        migrated_keys,
        move_attempt_token: None,
        pending_move_attempt_token: None,
        sealed_keyring_token: None,
        fence_seq: None,
        fence_nonce: None,
        pending_fence_nonce: None,
        pending_rotated_keys,
        superseded_receipts,
        pending_superseded_receipts,
    };
    let ek = ctx.epoch_key(head.current_epoch)?;
    let (wrapped, sealed_mirror, _) = seal_state_row(
        &ek,
        head.current_epoch,
        DEPLOYMENT_TABLE,
        HOST_KEYS_SEALED_INSTANCE_ID,
        HOST_KEYS_SEALED_INSTANCE_ID,
        "sealed_mirror",
        &mirror,
        b"",
        PaddingBucket::Identifier,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.{DEPLOYMENT_TABLE} \
             (instance_id, epoch, binary_version, config_digest, started_at, \
              heartbeat_at, wrapped_key, sealed_mirror) \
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
            &HOST_KEYS_SEALED_INSTANCE_ID,
            &epoch_i64,
            &HOST_KEYS_SEALED_VERSION,
            &HOST_KEYS_SEALED_INSTANCE_ID,
            &db_now,
            &db_now,
            &wrapped,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

async fn has_sealed_keys_anchor_tx(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
) -> Result<bool, StoreError> {
    let exists: bool = tx
        .query_one(
            &format!(
                "SELECT EXISTS (\
                    SELECT 1 FROM {schema}.{DEPLOYMENT_TABLE} \
                    WHERE instance_id OPERATOR(pg_catalog.=) $1\
                )"
            ),
            &[&HOST_KEYS_SEALED_INSTANCE_ID],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    Ok(exists)
}

/// Check read-only whether `@state.deployment_instances` already holds a settled (no pending
/// host-key rotation) `host-keys:sealed` anchor row.
pub(crate) fn has_sealed_keys_anchor_impl(ctx: &PgStateContext) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    let ctx_bg = ctx.clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let settled = match read_sealed_keys_anchor_tx(&tx, &ctx_bg).await? {
            Some(mirror) => mirror.pending_rotated_keys.is_empty(),
            None => false,
        };
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(settled)
    })
}

/// Exclusive session-level lock serializing first-time shared `host:*` key bootstrap and anchor
/// reconciliation against [`super::PgDeploymentRegistry::register_instance`], `heartbeat_instance`,
/// and `deregister_instance` (using the exact same `deployment-instances` advisory lock key).
pub struct HostKeyBootstrapLock {
    conn: Option<PgDedicatedConnection>,
    key: (i32, i32),
}

impl std::fmt::Debug for HostKeyBootstrapLock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostKeyBootstrapLock")
            .field("active", &self.conn.is_some())
            .finish()
    }
}

impl HostKeyBootstrapLock {
    /// Acquire the exclusive `deployment-instances` advisory lock on a dedicated connection AND
    /// verify `@state` primary authority + `authority:fence` directly on that lock-owning
    /// connection before returning (PR 2 review Blocker #2).
    ///
    /// Callers MUST re-verify anchors on this same lock-owning connection
    /// ([`Self::verify_all_move_receipt_keys`]) and re-read `host:*` keys while holding this lock
    /// BEFORE calling [`Self::assert_can_bootstrap_missing_keys`] so two concurrent cold-starting
    /// peers never false-fail against each other (Opus B1 + Astra B3).
    pub(crate) fn acquire(ctx: &PgStateContext) -> Result<Self, StoreError> {
        let s = ctx.schema().as_str().to_owned();
        let key = advisory_lock_key(
            AdvisoryNamespace::StateOp,
            &format!("{s}:deployment-instances"),
        );
        let (k1, k2) = key;
        let check_authority = ctx.key_namespace().is_none();
        let conn = ctx.pool().connect_dedicated()?;
        let peer_ip = conn.peer_ip();
        let ctx_bg = ctx.clone();
        let res: Result<(), StoreError> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if check_authority {
                let auth_res: Result<(), StoreError> = async {
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                    let _ = super::authority::verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip)
                        .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(())
                }
                .await;
                if let Err(err) = auth_res {
                    let _ = client
                        .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                        .await;
                    return Err(err);
                }
            }
            Ok(())
        });
        res?;
        Ok(Self {
            conn: Some(conn),
            key,
        })
    }

    /// Re-verify all durable `move-receipt:*` and `host-keys:sealed` anchor rows directly on this
    /// authority-verified lock-owning connection (PR 2 review Blocker #2).
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on missing/mismatched host key or tampered anchor, or DB errors.
    pub fn verify_all_move_receipt_keys(&self, ctx: &PgStateContext) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let Some(conn) = self.conn.as_ref() else {
            return Err(StoreError::Invalid(
                "bootstrap lock already released".to_owned(),
            ));
        };
        let ctx_bg = ctx.clone();
        let anchors = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let out = read_move_receipt_and_anchor_mirrors_tx(&tx, &ctx_bg).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(out)
        })?;
        verify_parsed_anchors_against_keyring(ctx, &anchors)
    }

    /// Reconcile any interrupted two-phase `host-keys:sealed` rotation while holding the exclusive
    /// `deployment-instances` lock: if the live keyring matches `pending_rotated_keys`, promote
    /// `host-keys:sealed` to that new generation (merging `pending_superseded_receipts` and
    /// clearing pending fields); if it still matches `migrated_keys`, clear the stale pending
    /// fields; otherwise fail closed with [`StoreError::Corrupt`].
    pub fn reconcile_pending_host_key_rotation(
        &self,
        ctx: &PgStateContext,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let Some(conn) = self.conn.as_ref() else {
            return Err(StoreError::Invalid(
                "bootstrap lock already released".to_owned(),
            ));
        };
        let ctx_bg = ctx.clone();
        let anchors = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let out = read_move_receipt_and_anchor_mirrors_tx(&tx, &ctx_bg).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(out)
        })?;
        let Some(sealed) = anchors.sealed.as_ref() else {
            return Ok(());
        };
        if sealed.pending_rotated_keys.is_empty() {
            return Ok(());
        }
        let promote = match verify_migrated_keys_in_keyring_map(
            ctx,
            &sealed.pending_rotated_keys,
            "@state anchor `host-keys:sealed` (staged rotation)",
        ) {
            Ok(()) => true,
            Err(StoreError::Corrupt(_)) => {
                verify_migrated_keys_in_keyring_map(
                    ctx,
                    &sealed.migrated_keys,
                    "@state anchor `host-keys:sealed`",
                )?;
                false
            }
            Err(other) => return Err(other),
        };
        let (final_keys, mut final_superseded) = if promote {
            let mut sup = sealed.superseded_receipts.clone();
            for id in &sealed.pending_superseded_receipts {
                if !sup.contains(id) {
                    sup.push(id.clone());
                }
            }
            (sealed.pending_rotated_keys.clone(), sup)
        } else {
            (
                sealed.migrated_keys.clone(),
                sealed.superseded_receipts.clone(),
            )
        };
        final_superseded.sort();
        final_superseded.dedup();
        let peer_ip = conn.peer_ip();
        let check_authority = ctx.key_namespace().is_none();
        let ctx_bg = ctx.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            upsert_sealed_keys_anchor_tx(
                &tx,
                &ctx_bg,
                final_keys,
                std::collections::BTreeMap::new(),
                final_superseded,
                Vec::new(),
            )
            .await?;
            super::authority::commit_state_tx_under_authority_guard(
                tx,
                &ctx_bg,
                peer_ip,
                check_authority,
                false,
                || {},
            )
            .await
        })
    }

    /// Phase 1 of shared-deployment host-key rotation: under the held exclusive lock, reconcile
    /// any prior crashed rotation, verify all current anchors against the live keyring, and stage
    /// `next_digests` + existing `move-receipt:*` IDs on `host-keys:sealed` BEFORE mutating the
    /// PostgreSQL keyring.
    pub fn stage_host_key_rotation(
        &self,
        ctx: &PgStateContext,
        current_digests: &std::collections::BTreeMap<String, String>,
        next_digests: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), StoreError> {
        self.reconcile_pending_host_key_rotation(ctx)?;
        self.verify_all_move_receipt_keys(ctx)?;
        let Some(conn) = self.conn.as_ref() else {
            return Err(StoreError::Invalid(
                "bootstrap lock already released".to_owned(),
            ));
        };
        let peer_ip = conn.peer_ip();
        let check_authority = ctx.key_namespace().is_none();
        let ctx_bg = ctx.clone();
        let current_owned = current_digests.clone();
        let next_owned = next_digests.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let anchors = read_move_receipt_and_anchor_mirrors_tx(&tx, &ctx_bg).await?;
            if let Some(ref sealed) = anchors.sealed
                && !sealed
                    .migrated_keys
                    .iter()
                    .all(|(k, v)| current_owned.get(k) == Some(v))
            {
                return Err(StoreError::Conflict {
                    current: Some(
                        "host-keys:sealed changed concurrently before staging host-key rotation; retry store-rekey hostKeys=true"
                            .to_owned(),
                    ),
                });
            }
            let existing_superseded = anchors
                .sealed
                .as_ref()
                .map(|m| m.superseded_receipts.clone())
                .unwrap_or_default();
            let pending_superseded: Vec<String> = anchors
                .receipts
                .into_iter()
                .map(|(id, _)| id)
                .filter(|id| !existing_superseded.contains(id))
                .collect();
            upsert_sealed_keys_anchor_tx(
                &tx,
                &ctx_bg,
                current_owned,
                next_owned,
                existing_superseded,
                pending_superseded,
            )
            .await?;
            super::authority::commit_state_tx_under_authority_guard(
                tx,
                &ctx_bg,
                peer_ip,
                check_authority,
                false,
                || {},
            )
            .await
        })
    }

    /// Phase 3 of shared-deployment host-key rotation: promote `host-keys:sealed` to the newly
    /// committed `next_digests`, merge `pending_superseded_receipts`, clear pending fields, and
    /// release the exclusive lock.
    pub fn finalize_host_key_rotation_and_release(
        mut self,
        ctx: &PgStateContext,
        next_digests: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), StoreError> {
        let Some(conn) = self.conn.take() else {
            return Ok(());
        };
        let (k1, k2) = self.key;
        let peer_ip = conn.peer_ip();
        let check_authority = ctx.key_namespace().is_none();
        let ctx_bg = ctx.clone();
        let next_owned = next_digests.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let write_res: Result<(), StoreError> = async {
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let existing = read_sealed_keys_anchor_tx(&tx, &ctx_bg).await?;
                let mut superseded = existing
                    .as_ref()
                    .map(|m| m.superseded_receipts.clone())
                    .unwrap_or_default();
                if let Some(m) = existing.as_ref() {
                    for id in &m.pending_superseded_receipts {
                        if !superseded.contains(id) {
                            superseded.push(id.clone());
                        }
                    }
                }
                superseded.sort();
                superseded.dedup();
                upsert_sealed_keys_anchor_tx(
                    &tx,
                    &ctx_bg,
                    next_owned,
                    std::collections::BTreeMap::new(),
                    superseded,
                    Vec::new(),
                )
                .await?;
                super::authority::commit_state_tx_under_authority_guard(
                    tx,
                    &ctx_bg,
                    peer_ip,
                    check_authority,
                    false,
                    || {},
                )
                .await
            }
            .await;
            let _ = client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                .await;
            write_res
        })
    }

    /// Best-effort rollback of Phase 1's staged `pending_rotated_keys` when Phase 2 failed BEFORE
    /// committing to the PostgreSQL keyring, then release the exclusive lock.
    pub fn abort_staged_host_key_rotation_and_release(mut self, ctx: &PgStateContext) {
        let Some(conn) = self.conn.take() else {
            return;
        };
        let (k1, k2) = self.key;
        let peer_ip = conn.peer_ip();
        let check_authority = ctx.key_namespace().is_none();
        let ctx_bg = ctx.clone();
        let _ = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let _: Result<(), StoreError> = async {
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                if let Some(existing) = read_sealed_keys_anchor_tx(&tx, &ctx_bg).await?
                    && !existing.pending_rotated_keys.is_empty()
                {
                    upsert_sealed_keys_anchor_tx(
                        &tx,
                        &ctx_bg,
                        existing.migrated_keys,
                        std::collections::BTreeMap::new(),
                        existing.superseded_receipts,
                        Vec::new(),
                    )
                    .await?;
                    super::authority::commit_state_tx_under_authority_guard(
                        tx,
                        &ctx_bg,
                        peer_ip,
                        check_authority,
                        false,
                        || {},
                    )
                    .await?;
                }
                Ok(())
            }
            .await;
            let _ = client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                .await;
            Ok::<_, StoreError>(())
        });
    }

    /// Check while holding the exclusive lock whether `@state` already holds `host-keys:sealed`.
    ///
    /// # Errors
    /// [`StoreError`] on database failure.
    pub fn has_sealed_keys_anchor(&self, ctx: &PgStateContext) -> Result<bool, StoreError> {
        let Some(conn) = self.conn.as_ref() else {
            return Err(StoreError::Invalid(
                "bootstrap lock already released".to_owned(),
            ));
        };
        let s = ctx.schema().as_str().to_owned();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let exists = has_sealed_keys_anchor_tx(&tx, &s).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(exists)
        })
    }

    /// Verify while holding the exclusive lock that (a) no live peer is registered and (b) no
    /// `host-keys:sealed` anchor already exists before bootstrapping missing `host:*` keys.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if live peers or `host-keys:sealed` exist; [`StoreError`] on DB
    /// failure.
    pub fn assert_can_bootstrap_missing_keys(
        &self,
        ctx: &PgStateContext,
        live_ttl_ms: i64,
    ) -> Result<(), StoreError> {
        let Some(conn) = self.conn.as_ref() else {
            return Err(StoreError::Invalid(
                "bootstrap lock already released".to_owned(),
            ));
        };
        let s = ctx.schema().as_str().to_owned();
        let ctx_bg = ctx.clone();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let db_now = query_clock_ms_tx(&tx).await?;
            let live_peers =
                super::rotation::query_live_instances_tx(&tx, &ctx_bg, db_now, live_ttl_ms).await?;
            if !live_peers.is_empty() {
                let ids: Vec<&str> = live_peers
                    .iter()
                    .map(|peer| peer.instance_id.as_str())
                    .collect();
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Err(StoreError::Corrupt(format!(
                    "shared deployment already has live serving peer(s) ({}), \
                     but one or more `host:*` keys are missing from the keyring \
                     (the keyring database may be incomplete or rolled back); \
                     refusing to mint replacement signing keys",
                    ids.join(", ")
                )));
            }
            let already_sealed = has_sealed_keys_anchor_tx(&tx, &s).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if already_sealed {
                return Err(StoreError::Corrupt(
                    "@state already recorded sealed host-key anchor `host-keys:sealed`, \
                     but one or more `host:*` keys are missing from the keyring \
                     (the keyring database may be incomplete or rolled back); \
                     refusing to mint replacement signing keys"
                        .to_owned(),
                ));
            }
            Ok(())
        })
    }

    /// Persist the AEAD-authenticated `host-keys:sealed` anchor binding all six `host:*` key
    /// digests while STILL holding the exclusive `deployment-instances` lock, then release the
    /// lock.
    ///
    /// # Errors
    /// [`StoreError`] on database or keyring failure.
    pub fn record_sealed_keys_and_release(
        mut self,
        ctx: &PgStateContext,
        key_digests: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), StoreError> {
        let Some(conn) = self.conn.take() else {
            return Ok(());
        };
        let (k1, k2) = self.key;
        let peer_ip = conn.peer_ip();
        let check_authority = ctx.key_namespace().is_none();
        let s = ctx.schema().as_str().to_owned();
        let ctx_bg = ctx.clone();
        let keys_owned = key_digests.clone();
        let res: Result<(), StoreError> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let write_res: Result<(), StoreError> = async {
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                let db_now = query_clock_ms_tx(&tx).await?;
                let epoch_i64 = i64::try_from(head.current_epoch)
                    .map_err(|_| StoreError::Corrupt("state epoch overflow".to_owned()))?;
                let mirror = DeploymentInstanceMirror {
                    instance_id: HOST_KEYS_SEALED_INSTANCE_ID.to_owned(),
                    binary_version: HOST_KEYS_SEALED_VERSION.to_owned(),
                    config_digest: HOST_KEYS_SEALED_INSTANCE_ID.to_owned(),
                    started_at: db_now,
                    heartbeat_at: db_now,
                    migrated_keys: keys_owned,
                    move_attempt_token: None,
                    pending_move_attempt_token: None,
                    sealed_keyring_token: None,
                    fence_seq: None,
                    fence_nonce: None,
                    pending_fence_nonce: None,
                    pending_rotated_keys: std::collections::BTreeMap::new(),
                    superseded_receipts: Vec::new(),
                    pending_superseded_receipts: Vec::new(),
                };
                let ek = ctx_bg.epoch_key(head.current_epoch)?;
                let (wrapped, sealed_mirror, _) = seal_state_row(
                    &ek,
                    head.current_epoch,
                    DEPLOYMENT_TABLE,
                    HOST_KEYS_SEALED_INSTANCE_ID,
                    HOST_KEYS_SEALED_INSTANCE_ID,
                    "sealed_mirror",
                    &mirror,
                    b"",
                    PaddingBucket::Identifier,
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.{DEPLOYMENT_TABLE} \
                         (instance_id, epoch, binary_version, config_digest, started_at, \
                          heartbeat_at, wrapped_key, sealed_mirror) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                         ON CONFLICT (instance_id) DO NOTHING"
                    ),
                    &[
                        &HOST_KEYS_SEALED_INSTANCE_ID,
                        &epoch_i64,
                        &HOST_KEYS_SEALED_VERSION,
                        &HOST_KEYS_SEALED_INSTANCE_ID,
                        &db_now,
                        &db_now,
                        &wrapped,
                        &sealed_mirror,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                // Commit ONLY while holding `"umbel_keyring:authority-rebind"` + `"umbel_keyring:root"`
                // SHARED after re-verifying this lock-owning connection's primary identity +
                // `authority:fence` against `umbel_keyring.state_binding` (PR 2 review Blocker #2).
                super::authority::commit_state_tx_under_authority_guard(
                    tx,
                    &ctx_bg,
                    peer_ip,
                    check_authority,
                    false,
                    || {},
                )
                .await?;
                Ok(())
            }
            .await;
            let _ = client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                .await;
            write_res
        });
        res
    }

    /// Release the exclusive advisory lock explicitly.
    pub fn release(mut self) {
        self.unlock();
    }

    fn unlock(&mut self) {
        if let Some(conn) = self.conn.take() {
            let (k1, k2) = self.key;
            let _ = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                let _ = client
                    .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                    .await;
                Ok::<_, StoreError>(())
            });
        }
    }
}

impl Drop for HostKeyBootstrapLock {
    fn drop(&mut self) {
        self.unlock();
    }
}

/// Return `true` iff `@state`'s authenticated `host-keys:sealed` anchor records `move_id` as
/// superseded by a subsequent `store-rekey hostKeys=true` (either finalized in
/// `superseded_receipts`, or staged in `pending_superseded_receipts` while the live keyring
/// already matches `pending_rotated_keys`).
pub(crate) fn is_move_receipt_superseded_impl(
    ctx: &PgStateContext,
    move_id: &str,
) -> Result<bool, StoreError> {
    let ctx_bg = ctx.clone();
    let anchors = ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let anchors = read_move_receipt_and_anchor_mirrors_tx(&tx, &ctx_bg).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok::<_, StoreError>(anchors)
    })?;
    let Some(sealed) = anchors.sealed else {
        return Ok(false);
    };
    let receipt_id = format!("move-receipt:{move_id}");
    if sealed.superseded_receipts.contains(&receipt_id) {
        return Ok(true);
    }
    if sealed.pending_rotated_keys.is_empty()
        || !sealed.pending_superseded_receipts.contains(&receipt_id)
    {
        return Ok(false);
    }
    match verify_migrated_keys_in_keyring_map(
        ctx,
        &sealed.pending_rotated_keys,
        "@state anchor `host-keys:sealed` (pending rotation)",
    ) {
        Ok(()) => Ok(true),
        Err(StoreError::Corrupt(_)) => Ok(false),
        Err(other) => Err(other),
    }
}
