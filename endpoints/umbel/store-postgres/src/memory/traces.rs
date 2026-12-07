//! `StoreAdmin::memory_change_traces` for PostgreSQL: the trace ids `store-check`'s journal
//! cross-check (D66) compares, read from `memory_changes` in plain columns, so no record is opened
//! and no key is loaded.

use umbel_store::admin::MemoryChangeTrace;
use umbel_store::{Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::space::{PgSpaceContext, parse_rev_i64};
use crate::tx::{TxAccess, begin_read_tx};

use super::require_provisioned;

/// The changes after `after`, ascending by revision, at most `limit`, with their trace id and
/// time. The deployer's own check reads them in admin mode: no reader filter applies.
///
/// # Errors
/// `NotProvisioned` before the first memory write; `Retired`, `Busy`, `Unavailable`, `Io`.
pub(crate) fn change_traces(
    ctx: &PgSpaceContext,
    after: Rev,
    limit: u32,
) -> Result<Vec<MemoryChangeTrace>, StoreError> {
    umbel_store::blocking::check()?;
    // A cursor past the last revision reads nothing, as on the embedded backend.
    let after_i64 = i64::try_from(after).unwrap_or(i64::MAX);
    let limit_i64 = i64::from(limit);
    let pool = ctx.pool.inner().clone();
    let ctx_c = ctx.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let head = ctx_c.check_readable_head_auth(&tx).await?;
        require_provisioned(&head)?;
        let s = ctx_c.schema.as_str();
        let rows = tx
            .query(
                &format!(
                    "SELECT rev, trace_id, at FROM {s}.memory_changes \
                     WHERE rev OPERATOR(pg_catalog.>) $1 ORDER BY rev ASC LIMIT $2"
                ),
                &[&after_i64, &limit_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(MemoryChangeTrace {
                rev: parse_rev_i64(row.get(0))?,
                trace_id: row.get(1),
                at: row.get(2),
            });
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(out)
    })
}
