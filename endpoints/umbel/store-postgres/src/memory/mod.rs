//! PostgreSQL [`MemoryStore`] implementation (phase 6 specification, sections 4.9 and 4.12;
//! D82, D83, D140): per-record keys, partition-keyed lookups, forget, `memory-erase` and the
//! atomic erasure outbox, memory rotation, and archive export/import.

pub(crate) mod archive;
pub(crate) mod archive_copies;
pub(crate) mod archive_import;
pub(crate) mod archive_stream;
pub(crate) mod blind;
pub(crate) mod check;
pub(crate) mod codec;
pub(crate) mod codec_aux;
pub(crate) mod erase;
pub(crate) mod mutate;
pub(crate) mod read;
pub(crate) mod recall;
pub(crate) mod rotation;
pub mod testkit_carry;
pub(crate) mod traces;
pub(crate) mod write;

use std::path::Path;

use umbel_store::memory::{
    AsOf, BackupReceipt, Confirm, Erase, EraseDryRun, EraseOutcome, EraseRequest, EraseTarget,
    Forget, ForgetReceipt, Invalidate, KeyFileState, KeyStatus, LeftOut, MAX_RECALL_MATCHES,
    MemoryBatch, MemoryChange, MemoryClass, MemoryCounts, MemoryList, MemoryPage, MemoryReceipt,
    MemoryRecord, MemoryStore, MemoryUsage, MemoryVersionMeta, Millis, PushFilter, ReadFlags,
    RecallPage, RecallQuery, ReindexReceipt, ScopeQuery, Sweep, SweepReceipt,
};
use umbel_store::outbox::ErasureNotice;
use umbel_store::{KeyAdmin, ReaderFilter, Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::space::{PgSpaceContext, parse_rev_i64};
use crate::tx::{HeadRow, TxAccess, begin_read_tx};

/// PostgreSQL-backed [`MemoryStore`] for one Umbel space (phase 6 specification, section 4.9).
#[derive(Clone, Debug)]
pub struct PgMemoryStore {
    pub(crate) ctx: PgSpaceContext,
    pub(crate) recall_ceiling: u64,
}

impl PgMemoryStore {
    /// Construct a [`PgMemoryStore`] sharing `ctx` with the space's document, graph and admin
    /// stores.
    #[must_use]
    pub fn new(ctx: PgSpaceContext) -> Self {
        Self {
            ctx,
            recall_ceiling: MAX_RECALL_MATCHES,
        }
    }

    /// Override the maximum live readable matches `recall` ranks before refusing with
    /// [`StoreError::QueryTooBroad`] (clamped to [`MAX_RECALL_MATCHES`]; useful for tests).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_recall_ceiling(mut self, ceiling: u64) -> Self {
        self.recall_ceiling = ceiling.min(MAX_RECALL_MATCHES);
        self
    }

    /// Underlying space context.
    #[must_use]
    pub fn context(&self) -> &PgSpaceContext {
        &self.ctx
    }

    fn do_key_status(&self) -> Result<KeyStatus, StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let ctx_c = self.ctx.clone();
        let (destroyed, orphans, absent) = self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = ctx_c.check_readable_head_auth(&tx).await?;
            require_provisioned(&head)?;
            let s = schema.as_str();
            let destroyed_i64: i64 = tx
                .query_one(
                    &format!(
                        "SELECT COUNT(*) FROM {s}.memory_markers \
                         WHERE kind OPERATOR(pg_catalog.~~) 'tombstone:%'"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let orphans_i64: i64 = tx
                .query_one(
                    &format!(
                        "SELECT COUNT(*) FROM {s}.memory_keys k \
                         WHERE NOT EXISTS ( \
                             SELECT 1 FROM {s}.memory_records r \
                             WHERE r.record_lookup OPERATOR(pg_catalog.=) k.record_lookup \
                         )"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let absent_i64: i64 = tx
                .query_one(
                    &format!(
                        "SELECT COUNT(*) FROM {s}.memory_records r \
                         WHERE NOT EXISTS ( \
                             SELECT 1 FROM {s}.memory_keys k \
                             WHERE k.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                         )"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((
                parse_rev_i64(destroyed_i64)?,
                parse_rev_i64(orphans_i64)?,
                parse_rev_i64(absent_i64)?,
            ))
        })?;
        let epochs = self.ctx.key_admin().status()?;
        Ok(KeyStatus {
            file: KeyFileState::Present,
            unsettled: 0,
            destroyed,
            orphans,
            absent,
            epochs: Some(epochs),
        })
    }
}

/// Fail with [`StoreError::NotProvisioned`] when nothing has been written or imported into this
/// space's memory store yet (`head.memory_rev == 0`).
pub(crate) fn require_provisioned(head: &HeadRow) -> Result<(), StoreError> {
    if head.memory_rev == 0 {
        return Err(StoreError::NotProvisioned);
    }
    Ok(())
}

impl MemoryStore for PgMemoryStore {
    fn write(&self, batch: MemoryBatch) -> Result<MemoryReceipt, StoreError> {
        self.do_write(batch)
    }

    fn invalidate(
        &self,
        req: Invalidate,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.do_invalidate(req, reader)
    }

    fn confirm(
        &self,
        req: Confirm,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.do_confirm(req, reader)
    }

    fn get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>, StoreError> {
        self.do_get(id, as_of, flags, reader)
    }

    fn history(&self, id: &str, reader: &ReaderFilter) -> Result<Vec<MemoryRecord>, StoreError> {
        self.do_history(id, reader)
    }

    fn list(&self, query: &MemoryList, reader: &ReaderFilter) -> Result<MemoryPage, StoreError> {
        self.do_list(query, reader)
    }

    fn recall(&self, query: &RecallQuery, reader: &ReaderFilter) -> Result<RecallPage, StoreError> {
        self.do_recall(query, reader)
    }

    fn left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut, StoreError> {
        self.do_left_out(scope, classes, push, as_of, now, reader)
    }

    fn forget(&self, req: Forget) -> Result<ForgetReceipt, StoreError> {
        self.do_forget(req)
    }

    fn sweep(&self, req: Sweep) -> Result<SweepReceipt, StoreError> {
        self.do_sweep(req)
    }

    fn reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt, StoreError> {
        self.do_reindex(remove_orphans)
    }

    fn backup(&self, _dest: &Path) -> Result<BackupReceipt, StoreError> {
        Err(StoreError::Unsupported(
            "the PostgreSQL backend uses StoreAdmin::export for space archives".to_owned(),
        ))
    }

    fn key_status(&self) -> Result<KeyStatus, StoreError> {
        self.do_key_status()
    }

    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, StoreError> {
        self.do_changes(after, limit, reader, trace)
    }

    fn head(&self) -> Result<Rev, StoreError> {
        self.do_head()
    }

    fn usage(
        &self,
        owner: &str,
        agent: Option<&str>,
        since: Millis,
    ) -> Result<MemoryUsage, StoreError> {
        self.do_usage(owner, agent, since)
    }

    fn counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts, StoreError> {
        self.do_counts(now, expiring_within_ms, reader)
    }

    fn checkpoint(&self) -> Result<(), StoreError> {
        Ok(())
    }

    fn erase_targets(
        &self,
        owners: &[String],
        ids: Option<&[String]>,
    ) -> Result<Vec<EraseTarget>, StoreError> {
        self.do_erase_targets(owners, ids)
    }

    fn erase(&self, req: Erase) -> Result<EraseOutcome, StoreError> {
        self.do_erase(req)
    }

    fn erase_request_create(&self, req: EraseRequest, now: Millis) -> Result<(), StoreError> {
        self.do_erase_request_create(req, now)
    }

    fn erase_request(&self, id: &str, now: Millis) -> Result<Option<EraseRequest>, StoreError> {
        self.do_erase_request(id, now)
    }

    fn erase_dry_run_record(&self, run: EraseDryRun) -> Result<(), StoreError> {
        self.do_erase_dry_run_record(run)
    }

    fn erase_dry_run(
        &self,
        eraser: &str,
        target: &str,
        plan: &str,
        now: Millis,
        take: bool,
    ) -> Result<bool, StoreError> {
        self.do_erase_dry_run(eraser, target, plan, now, take)
    }

    fn erase_request_void(&self, id: &str) -> Result<bool, StoreError> {
        self.do_erase_request_void(id)
    }

    fn erasures_after(&self, instance: &str, limit: u32) -> Result<Vec<ErasureNotice>, StoreError> {
        self.do_erasures_after(instance, limit)
    }

    fn erasure_swept(&self, instance: &str, seq: i64) -> Result<(), StoreError> {
        self.do_erasure_swept(instance, seq)
    }
}
