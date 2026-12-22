//! The room check of a PostgreSQL task create: settling dead leases and evicting finished tasks
//! for the owner's and the total limits, split from [`super::tasks`] by responsibility.

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::state::{TaskCreateOutcome, TaskLimits, TaskStatus};

use crate::error::map_pg_error;

use super::mirrors::{TaskCols, TaskMirror};
use super::tasks::{
    TABLE, apply_task_lost, epoch_status_lookups, open_task_row, to_i64, write_task_tx,
};
use super::{PgStateContext, StateHeadRow, open_state_mirror, pk_hex};

/// A testkit hook, run where a test needs another transaction to commit.
#[cfg(feature = "testkit")]
#[derive(Clone)]
pub(super) struct TestHook(pub(super) std::sync::Arc<dyn Fn(&str) + Send + Sync>);

#[cfg(feature = "testkit")]
impl std::fmt::Debug for TestHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TestHook")
    }
}

async fn finish_dead_leases_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    working_cands: &[Vec<u8>],
    now_ms: i64,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                        expires_ms, lease_until_ms, wrapped_key, sealed_mirror, sealed_body \
                 FROM {s}.{TABLE} \
                 WHERE status_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND lease_until_ms OPERATOR(pg_catalog.<=) $2 \
                 FOR UPDATE"
            ),
            &[&working_cands, &now_ms],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for r in rows {
        let (id_lk, _ow_lk, mut rec) = open_task_row(ctx, &r)?;
        if !rec.status.is_terminal() && rec.lease.as_ref().is_some_and(|l| l.until_ms <= now_ms) {
            apply_task_lost(&mut rec, now_ms);
            write_task_tx(tx, ctx, epoch, &id_lk, &rec, false).await?;
        }
    }
    Ok(())
}

/// Open and verify an eviction candidate's mirror (columns as `make_room_tx` selects them), and
/// refuse a candidate whose mirror says it has not finished.
fn verified_finished_mirror(
    ctx: &PgStateContext,
    r: &tokio_postgres::Row,
    what: &str,
) -> Result<TaskMirror, StoreError> {
    let id_lk: Vec<u8> = r.get(0);
    let ow_lk: Vec<u8> = r.get(1);
    let ep = u64::try_from(r.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative tasks epoch".to_owned()))?;
    let status_lookup: Vec<u8> = r.get(3);
    let wk: Vec<u8> = r.get(8);
    let sm: Vec<u8> = r.get(9);
    let (_, mirror) = open_state_mirror::<TaskMirror>(ctx, ep, TABLE, &pk_hex(&id_lk), &wk, &sm)?;
    mirror.verify(TaskCols {
        id_lookup: &id_lk,
        owner_lookup: &ow_lk,
        status_lookup: &status_lookup,
        created_ms: r.get(4),
        updated_ms: r.get(5),
        expires_ms: r.get(6),
        lease_until_ms: r.get(7),
    })?;
    let finished = [
        TaskStatus::Completed,
        TaskStatus::Failed,
        TaskStatus::Cancelled,
    ];
    if !finished
        .iter()
        .any(|status| mirror.status == status.as_str())
    {
        return Err(StoreError::Corrupt(format!(
            "{what} has an unfinished mirror under a finished status_lookup"
        )));
    }
    Ok(mirror)
}

/// How many tasks `owner_cands` (the owner's lookups in each live epoch) hold.
async fn count_owned_tx(
    tx: &Transaction<'_>,
    s: &str,
    owner_cands: &[Vec<u8>],
) -> Result<i64, StoreError> {
    Ok(tx
        .query_one(
            &format!(
                "SELECT pg_catalog.count(*) FROM {s}.{TABLE} \
                 WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&owner_cands],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0))
}

// The eighth argument is the testkit hook, present only in test builds.
#[cfg_attr(feature = "testkit", allow(clippy::too_many_arguments))]
pub(super) async fn make_room_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    head: &StateHeadRow,
    owner_digest: &str,
    owner_cands: &[Vec<u8>],
    limits: TaskLimits,
    now_ms: i64,
    #[cfg(feature = "testkit")] room_check_hook: Option<&TestHook>,
) -> Result<Option<TaskCreateOutcome>, StoreError> {
    let s = ctx.schema().as_str();
    let per_owner = to_i64(limits.max_per_owner);
    let total_limit = to_i64(limits.max_total);
    let mut unfinished_cands = Vec::new();
    for status in [TaskStatus::Working, TaskStatus::InputRequired] {
        unfinished_cands.extend(epoch_status_lookups(ctx, &head.live_epochs, status)?);
    }
    // Only a finished task is evicted, as on the embedded backend: not one waiting for input.
    let mut finished_cands = Vec::new();
    for status in [
        TaskStatus::Completed,
        TaskStatus::Failed,
        TaskStatus::Cancelled,
    ] {
        finished_cands.extend(epoch_status_lookups(ctx, &head.live_epochs, status)?);
    }

    let owned = count_owned_tx(tx, s, owner_cands).await?;
    let total: i64 = tx
        .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{TABLE}"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);

    if owned >= per_owner || total >= total_limit {
        finish_dead_leases_tx(tx, ctx, head.current_epoch, &unfinished_cands, now_ms).await?;
    }

    #[cfg(feature = "testkit")]
    if let Some(hook) = room_check_hook {
        tokio::task::block_in_place(|| (hook.0)("owner"));
    }

    if owned >= per_owner {
        // The owner's finished tasks, oldest first, of which those tied at the oldest `updated_ms`
        // are compared by task id, as on the embedded backend (#4539 row 7), not by the keyed
        // `id_lookup`. Ordered and locked row by row, not filtered on a `min()` subquery: a row a
        // concurrent purge deletes after the subquery read it would leave that filter nothing.
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                            expires_ms, lease_until_ms, wrapped_key, sealed_mirror \
                     FROM {s}.{TABLE} \
                     WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                       AND status_lookup OPERATOR(pg_catalog.=) ANY($2) \
                     ORDER BY updated_ms ASC, id_lookup ASC \
                     FOR UPDATE"
                ),
                &[&owner_cands, &finished_cands],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let tied_at: Option<i64> = rows.first().map(|r| r.get(5));
        let mut oldest: Option<(String, Vec<u8>)> = None;
        for r in rows
            .iter()
            .take_while(|r| Some(r.get::<_, i64>(5)) == tied_at)
        {
            let id_lk: Vec<u8> = r.get(0);
            let mirror = verified_finished_mirror(ctx, r, "per-owner eviction candidate")?;
            if mirror.owner_digest != owner_digest {
                return Err(StoreError::Corrupt(
                    "per-owner eviction candidate disagrees with verified mirror".to_owned(),
                ));
            }
            if oldest.as_ref().is_none_or(|(id, _)| mirror.id < *id) {
                oldest = Some((mirror.id, id_lk));
            }
        }
        let removed = match oldest {
            Some((_, id_lk)) => tx
                .execute(
                    &format!("DELETE FROM {s}.{TABLE} WHERE id_lookup OPERATOR(pg_catalog.=) $1"),
                    &[&id_lk],
                )
                .await
                .map_err(|e| map_pg_error(&e))?,
            None => 0,
        };
        // No candidate left to evict: a purge in another transaction (which does not take the
        // create lock) may have committed after the count and removed the owner's finished
        // tasks. Recount, and refuse only if the owner is still at its limit (#4699).
        if removed != 1 && count_owned_tx(tx, s, owner_cands).await? >= per_owner {
            return Ok(Some(TaskCreateOutcome::OwnerLimitReached));
        }
    }

    let total_after: i64 = tx
        .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{TABLE}"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    #[cfg(feature = "testkit")]
    if let Some(hook) = room_check_hook {
        tokio::task::block_in_place(|| (hook.0)("total"));
    }
    if total_after >= total_limit {
        // Group by logical `owner_digest` from verified mirrors so an owner whose tasks span two
        // live epochs during rotation is counted accurately as one owner.
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                            expires_ms, lease_until_ms, wrapped_key, sealed_mirror \
                     FROM {s}.{TABLE} \
                     WHERE status_lookup OPERATOR(pg_catalog.=) ANY($1) \
                     ORDER BY id_lookup ASC \
                     FOR UPDATE"
                ),
                &[&finished_cands],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut by_owner = std::collections::BTreeMap::<String, Vec<(i64, String, Vec<u8>)>>::new();
        for r in &rows {
            let id_lk: Vec<u8> = r.get(0);
            let updated_ms: i64 = r.get(5);
            let mirror = verified_finished_mirror(ctx, r, "global eviction candidate")?;
            by_owner
                .entry(mirror.owner_digest)
                .or_default()
                .push((updated_ms, mirror.id, id_lk));
        }
        let victim = by_owner
            .into_iter()
            .max_by(|(a_ow, a_list), (b_ow, b_list)| {
                a_list.len().cmp(&b_list.len()).then_with(|| b_ow.cmp(a_ow))
            })
            .and_then(|(_, mut list)| {
                list.sort();
                list.into_iter().next().map(|(_, _, id_lk)| id_lk)
            });
        let made = match victim {
            Some(id_lk) => {
                let removed = tx
                    .execute(
                        &format!(
                            "DELETE FROM {s}.{TABLE} WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&id_lk],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                removed == 1
            }
            None => false,
        };
        // As for the owner's limit (#4699): a purge committed after `total_after` may have left
        // no candidate, so recount before refusing.
        if !made {
            let total_now: i64 = tx
                .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{TABLE}"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if total_now >= total_limit {
                return Ok(Some(TaskCreateOutcome::TotalLimitReached));
            }
        }
    }
    Ok(None)
}
