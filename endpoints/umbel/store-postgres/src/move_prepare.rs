//! Crash-safe PostgreSQL move-target preparation and retired-target orphan epoch cleanup
//! (phase 6 specification, section 6.3).

use umbel_store::StoreError;
use umbel_store::admin::StoreAdmin as _;
use zeroize::Zeroizing;

use crate::admin::PgSpaceAdmin;
use crate::error::map_pg_error;
use crate::keyring::{ATTEST_KEY, PeriodAllocation};
use crate::keyservice::now_ms;
use crate::moves::{
    StoredMoveRecord, make_move_bound_store_id, parse_move_bound_store_id, space_lookup_bytes,
};
use crate::rotation::RotationLease;
use crate::seal::{KEY_BYTES, encode_hex, fill_random};
use crate::space::{PgSpaceContext, crash_point};
use crate::tx::{
    HeadRow, TxAccess, TxMode, begin_read_tx, begin_write_tx, lock_head, read_head_raw,
};

/// Destroy any orphaned epoch keys and non-`destroyed` `umbel_meta.epochs` rows left behind when
/// a prior [`prepare_pg_move_target`] crashed between keyring allocation and the PostgreSQL
/// commit on a `retired_complete` schema.
pub(crate) fn cleanup_retired_orphan_epochs_locked(
    ctx: &PgSpaceContext,
    lease: &RotationLease,
) -> Result<bool, StoreError> {
    let entries = ctx
        .keyring()
        .backend()
        .list_epochs(ctx.backend_id(), ctx.schema().as_str())?;
    let mut cleaned = false;
    for entry in entries {
        match ctx
            .keyring()
            .destroy_epoch_key(ctx.backend_id(), ctx.schema().as_str(), entry.epoch)
        {
            Ok(_) => cleaned = true,
            Err(StoreError::EpochMissing { .. }) => {}
            Err(err) => return Err(err),
        }
    }
    let _ = ctx.keyring().backend().resume_pending_destructions()?;
    let schema = ctx.schema().clone();
    let now = now_ms();
    let updated: u64 = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        if !head.retired_complete {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(0);
        }
        let s = schema.as_str();
        let n = tx
            .execute(
                "UPDATE umbel_meta.epochs \
                 SET state = 'destroyed', destroyed_at = COALESCE(destroyed_at, $1) \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2 \
                   AND state OPERATOR(pg_catalog.<>) 'destroyed'",
                &[&now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(n)
    })?;
    Ok(cleaned || updated > 0)
}

/// Prepare a PostgreSQL space schema to serve as the target of move `move_id` (section 6.3).
///
/// - Rolls forward any incomplete retirement (and cleans up any orphaned epoch key from a prior
///   interrupted re-provisioning) first.
/// - Refuses frozen, non-empty, unretired-aborted, or already-active-move targets.
/// - Always generates a fresh move-bound `store_id` (`mv:<move_id>:<rand_hex>`) and commits it into
///   `<schema>.head.store_id` in the same transaction as the signed `copying` row in
///   `umbel_meta.moves`, binding the target store durably to `move_id`.
/// - When the schema was previously retired (`retired_complete == true`), persists a recoverable
///   `'created'` allocation intent in `umbel_meta.epochs` before allocating the keyring epoch key,
///   commits the new `head` + `umbel_meta.spaces` + `umbel_meta.epochs` (`'current'`) atomically,
///   and marks the epoch `Current` in the keyring only after PostgreSQL commits.
///
/// Returns the target store's move-bound `store_id`.
///
/// # Errors
/// [`StoreError::Invalid`] if non-empty or already has an active move; [`StoreError::Frozen`],
/// [`StoreError::Busy`], [`StoreError::Unavailable`], or [`StoreError::Corrupt`].
pub fn prepare_pg_move_target(
    ctx: &PgSpaceContext,
    naming_key: Zeroizing<[u8; KEY_BYTES]>,
    move_id: &str,
    build_record: impl FnOnce(&str) -> Result<StoredMoveRecord, StoreError>,
) -> Result<String, StoreError> {
    umbel_store::blocking::check()?;
    let space_lookup = space_lookup_bytes(&naming_key, ctx.space_id());

    // Finish any incomplete retirement or crashed-prepare orphan epoch cleanup before acquiring
    // our own `RotationLease`.
    let _ = PgSpaceAdmin::new(ctx.clone()).retire_resume()?;

    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;
    let res = prepare_pg_move_target_locked(ctx, &lease, &space_lookup, move_id, build_record);
    lease.release();
    res
}

/// Verify that a non-retired `head` whose `store_id` is move-bound (`mv:<prev_move_id>:<nonce>`)
/// belongs to an authenticated `retired` move (not an unretired `aborted` or active move).
async fn ensure_mv_target_ready_for_prepare<C: tokio_postgres::GenericClient>(
    client: &C,
    head: &HeadRow,
    space_id: &str,
    backend_id: &str,
    attest_key: &[u8; KEY_BYTES],
    space_lookup: &[u8],
    lock_for_update: bool,
) -> Result<(), StoreError> {
    if !head.store_id.starts_with("mv:") {
        return Ok(());
    }
    let Some(prev_move_id) = parse_move_bound_store_id(&head.store_id) else {
        return Err(StoreError::Corrupt(format!(
            "malformed move-bound head.store_id `{}`",
            head.store_id
        )));
    };
    let sql = if lock_for_update {
        "SELECT move_id, space_lookup, state, record_json, mac \
         FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
    } else {
        "SELECT move_id, space_lookup, state, record_json, mac \
         FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1"
    };
    let row = client
        .query_opt(sql, &[&prev_move_id])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = row else {
        return Err(StoreError::Corrupt(format!(
            "move-bound target `{}` is missing its umbel_meta.moves row `{prev_move_id}`",
            head.store_id
        )));
    };
    let row_move_id: String = row.get(0);
    let row_space_lookup: Vec<u8> = row.get(1);
    let row_state: String = row.get(2);
    let record_json: Vec<u8> = row.get(3);
    let row_mac: Vec<u8> = row.get(4);
    let auth = crate::tx::authenticate_stored_move_row(
        prev_move_id,
        &row_move_id,
        &row_space_lookup,
        &row_state,
        &record_json,
        &row_mac,
        space_id,
        Some(backend_id),
        Some(head.store_id.as_str()),
        attest_key,
        space_lookup,
    )?;
    match auth.state.as_str() {
        "retired" => Ok(()),
        "aborted" => Err(StoreError::Busy),
        "copying" | "verified" | "switched" => Err(StoreError::invalid(format!(
            "target PostgreSQL space already has an active move `{prev_move_id}`"
        ))),
        other => Err(StoreError::Corrupt(format!(
            "unknown move state `{other}` in umbel_meta.moves"
        ))),
    }
}

/// Prove in PostgreSQL (under `head FOR UPDATE`) that `attempted_store_id` was NOT committed and
/// `umbel_meta.epochs` still holds an uncommitted `'created'` intent for `epoch`, atomically
/// delete (fresh un-switched epoch 1) or mark `'destroyed'` (retired-target re-provision) that
/// intent, and ONLY AFTER that PostgreSQL transaction commits destroy `epoch` in the keyring.
///
/// On a lost commit acknowledgement or unreachable database, the proof returns `false` and the
/// keyring key is preserved so a committed target's current key is never destroyed.
fn rollback_created_epoch_if_abandoned(
    ctx: &PgSpaceContext,
    lease: &RotationLease,
    epoch: u64,
    attempted_store_id: &str,
    delete_intent: bool,
) {
    let Ok(ep_i64) = i64::try_from(epoch) else {
        return;
    };
    let run_proof = |conn: &crate::connect::PgDedicatedConnection| -> Result<bool, StoreError> {
        let schema = ctx.schema().clone();
        let attempted = attempted_store_id.to_owned();
        let now = now_ms();
        conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = lock_head(&tx, &schema).await?;
            if head.store_id == attempted {
                tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                return Ok(false);
            }
            let s = schema.as_str();
            let abandoned = if delete_intent {
                if !crate::archive::is_space_tx_empty(&tx, &schema, &head).await? {
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
                let deleted = tx
                    .execute(
                        "DELETE FROM umbel_meta.epochs \
                         WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                           AND epoch OPERATOR(pg_catalog.=) $2 \
                           AND state OPERATOR(pg_catalog.=) 'created'",
                        &[&s, &ep_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                deleted == 1
            } else {
                if !head.retired_complete {
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
                let updated = tx
                    .execute(
                        "UPDATE umbel_meta.epochs \
                         SET state = 'destroyed', destroyed_at = COALESCE(destroyed_at, $1) \
                         WHERE schema_name OPERATOR(pg_catalog.=) $2 \
                           AND epoch OPERATOR(pg_catalog.=) $3 \
                           AND state OPERATOR(pg_catalog.=) 'created'",
                        &[&now, &s, &ep_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                updated == 1
            };
            if !abandoned {
                tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                return Ok(false);
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(true)
        })
    };

    let mut fallback_lease: Option<RotationLease> = None;
    let proved_abandoned = match run_proof(lease.conn()) {
        Ok(abandoned) => abandoned,
        Err(_) => {
            // Original connection may have dropped after an uncertain commit; reconcile via a
            // fresh leased connection and hold that lease through keyring cleanup so no concurrent
            // prepare can reuse the still-present epoch key before we destroy it.
            match RotationLease::try_acquire(ctx.pool(), ctx.schema()) {
                Ok(fresh_lease) => {
                    let res = run_proof(fresh_lease.conn()).unwrap_or(false);
                    fallback_lease = Some(fresh_lease);
                    res
                }
                Err(_) => false,
            }
        }
    };

    if proved_abandoned {
        let _ = ctx
            .keyring()
            .destroy_epoch_key(ctx.backend_id(), ctx.schema().as_str(), epoch);
        let _ = ctx.keyring().backend().resume_pending_destructions();
    }
    if let Some(fresh_lease) = fallback_lease {
        fresh_lease.release();
    }
}

/// Test-only hook exercising `rollback_created_epoch_if_abandoned` under a live `RotationLease`
/// to verify lost-commit-acknowledgement key preservation vs genuine-rollback cleanup.
#[cfg(feature = "testkit")]
pub fn test_rollback_created_epoch_if_abandoned(
    ctx: &PgSpaceContext,
    epoch: u64,
    attempted_store_id: &str,
    delete_intent: bool,
) -> Result<(), StoreError> {
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;
    rollback_created_epoch_if_abandoned(ctx, &lease, epoch, attempted_store_id, delete_intent);
    lease.release();
    Ok(())
}

fn prepare_pg_move_target_locked(
    ctx: &PgSpaceContext,
    lease: &RotationLease,
    space_lookup: &[u8],
    move_id: &str,
    build_record: impl FnOnce(&str) -> Result<StoredMoveRecord, StoreError>,
) -> Result<String, StoreError> {
    let schema = ctx.schema().clone();
    let space_id = ctx.space_id().to_owned();
    let backend_id = ctx.backend_id().to_owned();
    let sl = space_lookup.to_vec();
    let move_id_owned = move_id.to_owned();

    // First read `<schema>.head` to check whether an outgoing `mv:` binding needs `ATTEST_KEY`
    // preloaded outside any database transaction.
    let peek_schema = schema.clone();
    let peek_head = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let head = read_head_raw(&tx, &peek_schema).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(head)
    })?;
    let attest_key = if peek_head.retired_move_id.is_none() && peek_head.store_id.starts_with("mv:")
    {
        Some(ctx.keyring().load_long_lived_key(ATTEST_KEY)?)
    } else {
        None
    };
    let attest_c = attest_key.as_ref().map(|k| Zeroizing::new(**k));

    // Inspect head, emptiness, outgoing mv: binding, max recorded epoch, epoch-1 state, and any active moves.
    let (head, max_meta_epoch, epoch1_state) =
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = read_head_raw(&tx, &schema).await?;
            if head.frozen_move_id.is_some() {
                return Err(StoreError::Frozen);
            }
            if head.retired_move_id.is_some() && !head.retired_complete {
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            if head.retired_move_id.is_none() && head.store_id.starts_with("mv:") {
                let Some(ref ak) = attest_c else {
                    return Err(StoreError::Busy);
                };
                ensure_mv_target_ready_for_prepare(
                    &tx,
                    &head,
                    &space_id,
                    &backend_id,
                    ak,
                    &sl,
                    false,
                )
                .await?;
            }
            if !crate::archive::is_space_tx_empty(&tx, &schema, &head).await? {
                return Err(StoreError::invalid(
                    "target PostgreSQL space is not empty; store-move requires an empty target",
                ));
            }
            let existing_same: Option<String> = tx
                .query_opt(
                    "SELECT state FROM umbel_meta.moves \
                 WHERE move_id OPERATOR(pg_catalog.=) $1",
                    &[&move_id_owned],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(|r| r.get(0));
            if existing_same.is_some() {
                return Err(StoreError::Busy);
            }
            let active_move: Option<String> = tx
                .query_opt(
                    "SELECT move_id FROM umbel_meta.moves \
                 WHERE space_lookup OPERATOR(pg_catalog.=) $1 \
                   AND state IN ('copying', 'verified', 'switched') \
                 LIMIT 1",
                    &[&sl],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(|r| r.get(0));
            if let Some(mid) = active_move {
                return Err(StoreError::invalid(format!(
                    "target PostgreSQL space already has an active move `{mid}`"
                )));
            }
            let s = schema.as_str();
            let max_ep_opt: Option<i64> = tx
                .query_one(
                    "SELECT MAX(epoch) FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1",
                    &[&s],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let max_ep = max_ep_opt
                .map(|v| {
                    u64::try_from(v).map_err(|_| {
                        StoreError::Corrupt("negative epoch in umbel_meta.epochs".into())
                    })
                })
                .transpose()?
                .unwrap_or(0);
            let epoch1_state: Option<String> = tx
                .query_opt(
                    "SELECT state FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                   AND epoch OPERATOR(pg_catalog.=) 1",
                    &[&s],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(|r| r.get(0));
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((head, max_ep, epoch1_state))
        })?;

    if head.retired_move_id.is_some() {
        prepare_retired_target_locked(ctx, lease, &head, max_meta_epoch, move_id, build_record)
    } else {
        prepare_fresh_target_locked(
            ctx,
            lease,
            &head,
            max_meta_epoch,
            epoch1_state.as_deref(),
            attest_key.as_deref(),
            space_lookup,
            move_id,
            build_record,
        )
    }
}

fn prepare_retired_target_locked(
    ctx: &PgSpaceContext,
    lease: &RotationLease,
    head: &HeadRow,
    max_meta_epoch: u64,
    move_id: &str,
    build_record: impl FnOnce(&str) -> Result<StoredMoveRecord, StoreError>,
) -> Result<String, StoreError> {
    // Re-provision a previously completed-retired schema with a strictly fresh epoch and fresh
    // store_id so destroyed epoch numbers are never reused. Persist the `'created'` allocation
    // intent in `umbel_meta.epochs` BEFORE writing to the keyring so a crash before commit is
    // always recoverable (reused on retry or destroyed by `retire_resume`).
    let keyring_max = ctx
        .keyring()
        .backend()
        .list_epochs(ctx.backend_id(), ctx.schema().as_str())?
        .into_iter()
        .map(|e| e.epoch)
        .max()
        .unwrap_or(0);
    let candidate_epoch = head
        .current_epoch
        .max(max_meta_epoch)
        .max(keyring_max)
        .checked_add(1)
        .ok_or_else(|| StoreError::Corrupt("epoch counter overflow".to_owned()))?;
    let candidate_ep_i64 = i64::try_from(candidate_epoch)
        .map_err(|_| StoreError::TooLarge("epoch overflows i64".to_owned()))?;

    let now = now_ms();
    let schema = ctx.schema().clone();
    let next_epoch: u64 = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let current_head = lock_head(&tx, &schema).await?;
        if !current_head.retired_complete {
            return Err(StoreError::Busy);
        }
        let s = schema.as_str();
        let pending_opt: Option<i64> = tx
            .query_opt(
                "SELECT epoch FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                   AND state OPERATOR(pg_catalog.=) 'created' \
                 ORDER BY epoch DESC LIMIT 1",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));
        let chosen = if let Some(ep) = pending_opt {
            u64::try_from(ep)
                .map_err(|_| StoreError::Corrupt("negative epoch in umbel_meta.epochs".into()))?
        } else {
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at) \
                 VALUES ($1, $2, 'created', $3)",
                &[&s, &candidate_ep_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            candidate_epoch
        };
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(chosen)
    })?;
    let next_ep_i64 = i64::try_from(next_epoch)
        .map_err(|_| StoreError::TooLarge("epoch overflows i64".to_owned()))?;

    let mut rand_id = [0u8; 16];
    fill_random(&mut rand_id)?;
    let new_store_id = make_move_bound_store_id(move_id, &encode_hex(&rand_id));

    let interval_ms = ctx.rotate_hours.saturating_mul(3_600_000).max(1);
    let scheduled = u64::try_from(now).unwrap_or(0) / interval_ms;
    let window_start_ms = i64::try_from(scheduled.saturating_mul(interval_ms)).unwrap_or(i64::MAX);
    let (_ek, _pid) = ctx.keyring().ensure_epoch_key_in_allocation(
        ctx.backend_id(),
        ctx.schema().as_str(),
        next_epoch,
        PeriodAllocation::ActiveOrNext {
            scheduled,
            window_start_ms,
        },
    )?;
    crash_point("prepare-after-keyring-before-commit");

    let rec = match build_record(&new_store_id) {
        Ok(rec) => rec,
        Err(err) => {
            rollback_created_epoch_if_abandoned(ctx, lease, next_epoch, &new_store_id, false);
            return Err(err);
        }
    };
    if rec.move_id != move_id {
        rollback_created_epoch_if_abandoned(ctx, lease, next_epoch, &new_store_id, false);
        return Err(StoreError::Corrupt(
            "prepared move record id disagrees with target binding".to_owned(),
        ));
    }

    let schema = ctx.schema().clone();
    let store_id_c = new_store_id.clone();
    let commit_res: Result<(), StoreError> =
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let current_head = lock_head(&tx, &schema).await?;
            if !current_head.retired_complete {
                return Err(StoreError::Busy);
            }
            if !crate::archive::is_space_tx_empty(&tx, &schema, &current_head).await? {
                return Err(StoreError::invalid(
                    "target PostgreSQL space is not empty; store-move requires an empty target",
                ));
            }
            insert_move_row_strict_in_tx(&tx, &rec).await?;
            let s = schema.as_str();
            let live = vec![next_ep_i64];
            tx.execute(
                &format!(
                    "UPDATE {s}.head \
                     SET doc_rev = 0, memory_rev = 0, \
                         current_epoch = $1, live_epochs = $2, \
                         frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL, \
                         retired_move_id = NULL, retired_target = NULL, retired_at = NULL, \
                         retired_complete = false, store_id = $3 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&next_ep_i64, &live, &store_id_c],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "UPDATE umbel_meta.spaces \
                 SET epoch = $1, \
                     frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL, \
                     retired_move_id = NULL, retired_target = NULL, retired_at = NULL, \
                     retired_complete = false, updated_at = $2 \
                 WHERE schema_name OPERATOR(pg_catalog.=) $3",
                &[&next_ep_i64, &now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "INSERT INTO umbel_meta.epochs \
                 (schema_name, epoch, state, created_at, switched_at) \
                 VALUES ($1, $2, 'current', $3, $3) \
                 ON CONFLICT (schema_name, epoch) DO UPDATE SET \
                     state = 'current', switched_at = EXCLUDED.switched_at",
                &[&s, &next_ep_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });
    if let Err(err) = commit_res {
        rollback_created_epoch_if_abandoned(ctx, lease, next_epoch, &new_store_id, false);
        return Err(err);
    }

    // Promote keyring entry `Created -> Current` only AFTER PostgreSQL commits (if crashed here,
    // `reconcile_keyring_epochs_from_meta` promotes it on next open/rotation).
    ctx.keyring().backend().mark_epoch_current(
        ctx.backend_id(),
        ctx.schema().as_str(),
        next_epoch,
    )?;
    Ok(new_store_id)
}

#[allow(clippy::too_many_arguments)]
fn prepare_fresh_target_locked(
    ctx: &PgSpaceContext,
    lease: &RotationLease,
    head: &HeadRow,
    max_meta_epoch: u64,
    epoch1_state: Option<&str>,
    attest_key: Option<&[u8; KEY_BYTES]>,
    space_lookup: &[u8],
    move_id: &str,
    build_record: impl FnOnce(&str) -> Result<StoredMoveRecord, StoreError>,
) -> Result<String, StoreError> {
    let current = head.current_epoch;
    let current_i64 = i64::try_from(current)
        .map_err(|_| StoreError::TooLarge("epoch overflows i64".to_owned()))?;
    let now = now_ms();
    let interval_ms = ctx.rotate_hours.saturating_mul(3_600_000).max(1);
    let scheduled = u64::try_from(now).unwrap_or(0) / interval_ms;
    let window_start_ms = i64::try_from(scheduled.saturating_mul(interval_ms)).unwrap_or(i64::MAX);
    // Resume an interrupted first-time epoch-1 `'created'` intent as well as a brand-new space
    // (`max_meta_epoch == 0`), while never regenerating an already-provisioned (`current`,
    // `retired`, or `destroyed`) epoch key.
    let need_meta_epoch = current == 1
        && (max_meta_epoch == 0 || (max_meta_epoch == 1 && epoch1_state == Some("created")));
    if need_meta_epoch {
        let schema = ctx.schema().clone();
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let s = schema.as_str();
            tx.execute(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at) \
                 VALUES ($1, $2, 'created', $3) \
                 ON CONFLICT (schema_name, epoch) DO NOTHING",
                &[&s, &current_i64, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;
        let (_ek, _pid) = ctx.keyring().ensure_epoch_key_in_allocation(
            ctx.backend_id(),
            ctx.schema().as_str(),
            current,
            PeriodAllocation::ActiveOrNext {
                scheduled,
                window_start_ms,
            },
        )?;
    } else {
        // Existing provisioned empty schema: verify its current epoch key is present.
        let _ = ctx.keyring().backend().load_epoch_key(
            ctx.backend_id(),
            ctx.schema().as_str(),
            current,
        )?;
    }

    let mut rand_id = [0u8; 16];
    fill_random(&mut rand_id)?;
    let store_id = make_move_bound_store_id(move_id, &encode_hex(&rand_id));
    let rec = match build_record(&store_id) {
        Ok(rec) => rec,
        Err(err) => {
            if need_meta_epoch {
                rollback_created_epoch_if_abandoned(ctx, lease, current, &store_id, true);
            }
            return Err(err);
        }
    };
    if rec.move_id != move_id {
        if need_meta_epoch {
            rollback_created_epoch_if_abandoned(ctx, lease, current, &store_id, true);
        }
        return Err(StoreError::Corrupt(
            "prepared move record id disagrees with target binding".to_owned(),
        ));
    }

    let schema = ctx.schema().clone();
    let space_id = ctx.space_id().to_owned();
    let backend_id = ctx.backend_id().to_owned();
    let attest_c = attest_key.map(|k| Zeroizing::new(*k));
    let sl = space_lookup.to_vec();
    let store_id_c = store_id.clone();
    let commit_res: Result<(), StoreError> =
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let current_head = lock_head(&tx, &schema).await?;
            if current_head.frozen_move_id.is_some() || current_head.retired_move_id.is_some() {
                return Err(StoreError::Busy);
            }
            if current_head.store_id.starts_with("mv:") {
                let Some(ref ak) = attest_c else {
                    return Err(StoreError::Busy);
                };
                ensure_mv_target_ready_for_prepare(
                    &tx,
                    &current_head,
                    &space_id,
                    &backend_id,
                    ak,
                    &sl,
                    true,
                )
                .await?;
            }
            if !crate::archive::is_space_tx_empty(&tx, &schema, &current_head).await? {
                return Err(StoreError::invalid(
                    "target PostgreSQL space is not empty; store-move requires an empty target",
                ));
            }
            insert_move_row_strict_in_tx(&tx, &rec).await?;
            let s = schema.as_str();
            tx.execute(
                &format!("UPDATE {s}.head SET store_id = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
                &[&store_id_c],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            if need_meta_epoch {
                tx.execute(
                    "INSERT INTO umbel_meta.epochs \
                     (schema_name, epoch, state, created_at, switched_at) \
                     VALUES ($1, $2, 'current', $3, $3) \
                     ON CONFLICT (schema_name, epoch) DO UPDATE SET \
                         state = 'current', switched_at = COALESCE(umbel_meta.epochs.switched_at, $3)",
                    &[&s, &current_i64, &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });
    if let Err(err) = commit_res {
        if need_meta_epoch {
            rollback_created_epoch_if_abandoned(ctx, lease, current, &store_id, true);
        }
        return Err(err);
    }

    if need_meta_epoch {
        ctx.keyring().backend().mark_epoch_current(
            ctx.backend_id(),
            ctx.schema().as_str(),
            current,
        )?;
    }
    Ok(store_id)
}

/// Insert a brand-new `umbel_meta.moves` row strictly refusing any existing `move_id` (such as an
/// `aborted` tombstone committed concurrently by another host), returning `StoreError::Busy` so
/// the caller rolls back without modifying `<schema>.head`.
async fn insert_move_row_strict_in_tx(
    tx: &tokio_postgres::Transaction<'_>,
    rec: &StoredMoveRecord,
) -> Result<(), StoreError> {
    let inserted = tx
        .query_opt(
            "INSERT INTO umbel_meta.moves \
             (move_id, space_lookup, state, record_json, mac, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (move_id) DO NOTHING \
             RETURNING move_id",
            &[
                &rec.move_id,
                &rec.space_lookup,
                &rec.state,
                &rec.record_json,
                &rec.mac,
                &rec.updated_at,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if inserted.is_none() {
        return Err(StoreError::Busy);
    }
    Ok(())
}
