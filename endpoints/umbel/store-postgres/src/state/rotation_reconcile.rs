//! Keyring-epoch crash reconciliation and read-only epoch diagnostics for
//! [`super::PgStateKeyAdmin`].

use std::collections::{BTreeSet, HashMap, HashSet};

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::EpochState;
use crate::meta::SpaceEpochDiagnostics;
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::rotation_rows::{count_state_rows_below_epoch, count_state_rows_on_epoch};
use super::schema::verify_state_rotation_rls;
use super::{PgStateContext, lock_state_head};

/// Strictly read-only check that `@state`'s current epoch exists and its keyring epoch key is
/// loadable. Does NOT resume pending period destructions or take write leases, so diagnostic
/// commands like `workspace-doctor` never trigger irreversible key destructions.
pub(crate) fn verify_current_epoch_readonly_impl(ctx: &PgStateContext) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let inner = ctx.pool().inner().clone();
    let schema = ctx.schema().clone();
    let current = ctx.pool().runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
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

    let inner = ctx.pool().inner().clone();
    let schema = ctx.schema().clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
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
/// Mirrors the space backend's `reconcile_keyring_epochs_from_meta`. Returns the set of epoch
/// numbers whose keyring destruction was replayed during reconciliation.
pub(crate) fn reconcile_state_keyring_epochs_from_meta(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
    current_epoch: u64,
) -> Result<HashSet<u64>, StoreError> {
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
    let keyring_epochs: HashMap<u64, EpochState> = ctx
        .keyring()
        .backend()
        .list_epochs(backend_id, s)?
        .into_iter()
        .map(|e| (e.epoch, e.state))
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
        Some(EpochState::Created) => {
            ctx.keyring()
                .backend()
                .mark_epoch_current(backend_id, s, current_epoch)?;
        }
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
            ("current", Some(EpochState::Created)) => {
                ctx.keyring()
                    .backend()
                    .mark_epoch_current(backend_id, s, ep)?;
            }
            ("retired", Some(EpochState::Created | EpochState::Current)) => {
                ctx.keyring()
                    .backend()
                    .mark_epoch_retired(backend_id, s, ep)?;
            }
            ("destroyed", Some(_)) => {
                verify_state_epoch_unreferenced_for_replay(ctx, conn, ep)?;
                match ctx.keyring().destroy_epoch_key(backend_id, s, ep) {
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
