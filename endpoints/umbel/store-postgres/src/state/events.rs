//! PostgreSQL sealed [`EventLog`] (phase 6 specification, sections 3.1 and 5.3; D29, D66, D230,
//! D242).
//!
//! In a shared deployment, [`PgEventLog::append`] writes each journal entry and its projected
//! event atomically under `<state>.head FOR NO KEY UPDATE`, batching concurrent same-space
//! callers on one host instance into a single transaction (see [`super::events_batch`]). Nothing
//! is ever pending, so `catch_up` and `repair` only inspect `<state>.event_heads`.
//!
//! `<state>.events` is governed by forced per-command RLS (`RlsKind::RowAccess`): version-0 events
//! without an access set store an epoch-keyed `LookupDomain::OpenEvent` token in `events.access`,
//! and every `scan_readable` / `last_readable_at` / `count_readable` call sets `umbel.reader` to
//! the caller's epoch-keyed tokens plus `OpenEvent` across all `head.live_epochs`.

use std::sync::Arc;

use umbel_store::state::{
    CaughtUp, EventLog, EventTail, EventView, JournalAppend, JournalEntryView, JournalScan,
    Projection, ReadableCount, ReadableRange, ReadableScan, StateError, StateResult,
};
use umbel_store::{ReaderFilter, StoreError};

use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::seal::{LookupDomain, PaddingBucket, lookup_value};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::events_batch::AppendQueues;
pub use super::events_rows::EventConsistencyReport;
use super::events_rows::{
    EVENTS_TABLE, HEADS_TABLE, JOURNAL_TABLE, OPEN_EVENT_MARKER, STORE, insert_sealed_event_tx,
    lock_space_events_op, map_line_error, open_verified_event_row, query_last_readable_seq,
    read_event_head_for_update, read_live_epochs_for_rls, rebuild_spaces_impl,
    upsert_event_head_tx, verify_consistency_snapshot, verify_event_head_row,
    verify_event_mirror_only,
};
use super::mirrors::JournalMirror;
use super::{
    PgStateContext, effective_now_tx, lock_state_head_no_key_update, map_store_to_state,
    open_state_mirror, open_state_value, read_state_head, seal_state_row, validate_space_id,
};

const JOURNAL_PAGE: i64 = 500;

/// PostgreSQL-backed sealed journal and per-space event streams.
#[derive(Clone)]
pub struct PgEventLog {
    ctx: PgStateContext,
    projection: Arc<dyn Projection>,
    append_queues: AppendQueues,
    #[cfg(feature = "testkit")]
    rebuild_after_scan_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(feature = "testkit")]
    rebuild_after_phase2_lock_hook: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl std::fmt::Debug for PgEventLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgEventLog")
            .field("schema", self.ctx.schema())
            .finish_non_exhaustive()
    }
}

impl PgEventLog {
    /// Construct a [`PgEventLog`] backed by `ctx` using the host's [`Projection`].
    #[must_use]
    pub fn new(ctx: PgStateContext, projection: Arc<dyn Projection>) -> Self {
        Self {
            ctx,
            projection,
            append_queues: AppendQueues::default(),
            #[cfg(feature = "testkit")]
            rebuild_after_scan_hook: None,
            #[cfg(feature = "testkit")]
            rebuild_after_phase2_lock_hook: None,
        }
    }

    /// Testkit hook invoked between `rebuild`'s read-only journal scan (Phase 1) and per-space
    /// replacement (Phase 2), enabling deterministic concurrency proofs that concurrent appends to
    /// the target space are caught up in Phase 2.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_rebuild_after_scan_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.rebuild_after_scan_hook = Some(hook);
        self
    }

    /// Testkit hook invoked INSIDE Phase 2 AFTER acquiring both the target per-space advisory
    /// locks and `<state>.head FOR KEY SHARE`, enabling deterministic proofs that unrelated space
    /// appends complete while Phase 2 locks are actively held.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_rebuild_after_phase2_lock_hook(
        mut self,
        hook: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        self.rebuild_after_phase2_lock_hook = Some(hook);
        self
    }

    /// Largest multi-caller batch observed by this log's group-commit queues (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn max_append_batch_size(&self) -> usize {
        self.append_queues.max_batch_seen()
    }

    /// Number of callers currently queued behind an active drainer for `space` (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn queued_waiters_for_space(&self, space: Option<&str>) -> usize {
        self.append_queues.queued_waiters_for_space(space)
    }

    /// Override the queued-waiter timeout for `PgEventLog::append` (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_queue_wait_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.append_queues = self.append_queues.with_queue_wait_timeout(timeout);
        self
    }

    /// Override the per-statement bulk `unnest` byte budget for `PgEventLog::append` (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_max_bulk_insert_bytes(mut self, max_bytes: usize) -> Self {
        self.append_queues = self.append_queues.with_max_bulk_insert_bytes(max_bytes);
        self
    }

    /// Effective transaction-local `synchronous_commit` observed on the last journal batch (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn last_synchronous_commit(&self) -> Option<String> {
        self.append_queues.last_synchronous_commit()
    }

    /// Cumulative `(journal_chunks, event_chunks)` bulk `unnest` statements executed (testkit only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn bulk_insert_chunk_counts(&self) -> (usize, usize) {
        self.append_queues.bulk_insert_chunk_counts()
    }

    /// Verify journal readability and per-space event-stream consistency inside a single
    /// `REPEATABLE READ READ ONLY` PostgreSQL snapshot so concurrent appends cannot cause
    /// false-positive drift between `journal`, `event_heads`, and `events`.
    ///
    /// # Errors
    /// [`StateError`] on database connectivity or invalid space identifier.
    pub fn verify_consistency_snapshot(
        &self,
        spaces: Option<&[String]>,
        validate_journal: impl Fn(Box<dyn JournalEntryView>) -> Result<(), String> + Send + 'static,
    ) -> StateResult<EventConsistencyReport> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if let Some(list) = spaces {
            for sp in list {
                validate_space_id(sp)?;
            }
        }
        verify_consistency_snapshot(&self.ctx, &self.projection, spaces, validate_journal)
            .map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import an existing journal entry verbatim (preserving its original `seq`) during
    /// `store-move --state` (section 6.4).
    ///
    /// # Errors
    /// [`StateError`] on invalid line, duplicate `seq`, or database failure.
    pub fn import_journal_entry(&self, seq: u64, line: &str) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if seq == 0 {
            return Err(StateError::invalid("journal seq must be >= 1"));
        }
        let view = self
            .projection
            .entry(line.as_bytes())
            .map_err(|e| StateError::Corrupt {
                store: STORE,
                message: format!("journal seq {seq}: {e}"),
            })?;
        if view.seq() != seq {
            return Err(StateError::invalid(format!(
                "journal line seq {} does not match expected {seq}",
                view.seq()
            )));
        }
        let space = view.space();
        if let Some(ref sp) = space {
            validate_space_id(sp)?;
        }
        let trace_id = view.trace_id().map(ToOwned::to_owned);
        let entry_at_ms = view.timestamp_ms();
        let line_bytes = line.as_bytes().to_vec();

        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let head = lock_state_head_no_key_update(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let seq_i64 =
                i64::try_from(seq).map_err(|_| StoreError::invalid("journal seq exceeds i64"))?;
            let at_ms = match entry_at_ms {
                Some(ts) => ts,
                None => effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms()).await?,
            };
            let ek = ctx_bg.epoch_key(epoch)?;
            let row_pk = seq.to_string();
            let mirror = JournalMirror {
                seq,
                trace_id: trace_id.clone(),
                at_ms,
                space,
            };
            let (wk, sm, sl) = seal_state_row(
                &ek,
                epoch,
                JOURNAL_TABLE,
                &row_pk,
                &row_pk,
                "sealed_line",
                &mirror,
                &line_bytes,
                PaddingBucket::Content,
            )?;
            let inserted = tx
                .execute(
                    &format!(
                        "INSERT INTO {s}.{JOURNAL_TABLE} \
                         (seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7) \
                         ON CONFLICT (seq) DO NOTHING"
                    ),
                    &[&seq_i64, &epoch_i64, &trace_id, &at_ms, &wk, &sm, &sl],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if inserted != 1 {
                let existing = tx
                    .query_opt(
                        &format!(
                            "SELECT epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line \
                             FROM {s}.{JOURNAL_TABLE} WHERE seq OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&seq_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| StoreError::Conflict {
                        current: Some(format!("journal seq {seq} already exists")),
                    })?;
                let ex_ep = u64::try_from(existing.get::<_, i64>(0))
                    .map_err(|_| StoreError::Corrupt("negative journal epoch".to_owned()))?;
                let ex_trace: Option<String> = existing.get(1);
                let ex_at: i64 = existing.get(2);
                let ex_wk: Vec<u8> = existing.get(3);
                let ex_sm: Vec<u8> = existing.get(4);
                let ex_line_ct: Vec<u8> = existing.get(5);
                let (dk, ex_mirror) = open_state_mirror::<JournalMirror>(
                    &ctx_bg,
                    ex_ep,
                    JOURNAL_TABLE,
                    &row_pk,
                    &ex_wk,
                    &ex_sm,
                )?;
                ex_mirror.verify(seq, ex_trace.as_deref(), ex_at)?;
                let ex_line =
                    open_state_value(&dk, JOURNAL_TABLE, &row_pk, "sealed_line", &ex_line_ct)?;
                if ex_line != line_bytes {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "journal seq {seq} already exists with different content"
                        )),
                    });
                }
            }
            if seq > head.journal_seq {
                let now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms()).await?;
                tx.execute(
                    &format!(
                        "UPDATE {s}.head SET journal_seq = $1, updated_at = $2 \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[&seq_i64, &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import an existing projected event verbatim during `store-move --state` (section 6.4).
    /// Idempotent when an identical `(space, seq)` event is already stored (for resumable moves).
    ///
    /// # Errors
    /// [`StateError`] on invalid space/line, conflicting `(space, seq)`, or database failure.
    pub fn import_event(
        &self,
        space: &str,
        line: &str,
        trace_id: Option<&str>,
        at_ms: i64,
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        let ev = self
            .projection
            .event(line.as_bytes())
            .map_err(|e| map_line_error(space, 0, e))?;
        let seq = ev.seq();
        let journal_seq = ev.journal_seq();
        if seq == 0 || journal_seq == 0 {
            return Err(StateError::invalid(
                "event seq and journal_seq must be >= 1",
            ));
        }
        if let Some(body_space) = ev.space()
            && body_space != space
        {
            return Err(StateError::invalid(format!(
                "event body space `{body_space}` does not match destination stream `{space}`"
            )));
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(line)
            && let Some(json_space) = val.get("space").and_then(serde_json::Value::as_str)
            && json_space != space
        {
            return Err(StateError::invalid(format!(
                "event JSON space `{json_space}` does not match destination stream `{space}`"
            )));
        }
        let access_tokens = ev.access().map(|s| s.to_vec());
        let space_owned = space.to_owned();
        let trace_owned = trace_id.map(ToOwned::to_owned);
        let line_bytes = line.as_bytes().to_vec();

        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            lock_space_events_op(&tx, &ctx_bg, &space_owned).await?;
            let head = lock_state_head_no_key_update(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let ek = ctx_bg.epoch_key(epoch)?;
            let lk = ctx_bg.epoch_lookup_key(epoch)?;
            let space_lookup = lookup_value(&lk, LookupDomain::Space, space_owned.as_bytes());
            let mut all_lookups = Vec::with_capacity(head.live_epochs.len());
            for &ep in &head.live_epochs {
                let ep_lk = ctx_bg.epoch_lookup_key(ep)?;
                all_lookups.push(lookup_value(
                    &ep_lk,
                    LookupDomain::Space,
                    space_owned.as_bytes(),
                ));
            }
            let seq_i64 =
                i64::try_from(seq).map_err(|_| StoreError::invalid("event seq exceeds i64"))?;
            let existing_row = tx
                .query_opt(
                    &format!(
                        "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, \
                                wrapped_key, sealed_mirror, sealed_event \
                         FROM {s}.{EVENTS_TABLE} \
                         WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND seq OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&all_lookups, &seq_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if let Some(ex_row) = existing_row {
                let ex_jseq = u64::try_from(ex_row.get::<_, i64>(2))
                    .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
                let (_, ex_bytes) = open_verified_event_row(&ctx_bg, &space_owned, &ex_row, None)?;
                if ex_bytes != line_bytes || ex_jseq != journal_seq {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "event {space_owned}#{seq} already exists with different content or journal_seq ({ex_jseq} vs {journal_seq})"
                        )),
                    });
                }
            } else {
                // Verify strict journal_seq monotonicity against BOTH adjacent physical events in
                // this space (predecessor < seq and successor > seq) so backfilling a missing row
                // can never commit an out-of-order journal_seq below a valid head.
                if let Some(prev_row) = tx
                    .query_opt(
                        &format!(
                            "SELECT seq, journal_seq FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND seq OPERATOR(pg_catalog.<) $2 \
                             ORDER BY seq DESC LIMIT 1"
                        ),
                        &[&all_lookups, &seq_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                {
                    let prev_ev = u64::try_from(prev_row.get::<_, i64>(0))
                        .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
                    let prev_j = u64::try_from(prev_row.get::<_, i64>(1))
                        .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
                    if journal_seq <= prev_j {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "event `{space_owned}#{seq}` journal_seq {journal_seq} is not after predecessor #{prev_ev} journal_seq {prev_j}"
                            )),
                        });
                    }
                }
                if let Some(next_row) = tx
                    .query_opt(
                        &format!(
                            "SELECT seq, journal_seq FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND seq OPERATOR(pg_catalog.>) $2 \
                             ORDER BY seq ASC LIMIT 1"
                        ),
                        &[&all_lookups, &seq_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                {
                    let next_ev = u64::try_from(next_row.get::<_, i64>(0))
                        .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
                    let next_j = u64::try_from(next_row.get::<_, i64>(1))
                        .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
                    if journal_seq >= next_j {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "event `{space_owned}#{seq}` journal_seq {journal_seq} is not before successor #{next_ev} journal_seq {next_j}"
                            )),
                        });
                    }
                }
                insert_sealed_event_tx(
                    &tx,
                    &s,
                    &ek,
                    &lk,
                    epoch,
                    epoch_i64,
                    &space_owned,
                    &space_lookup,
                    seq,
                    journal_seq,
                    trace_owned.as_deref(),
                    at_ms,
                    access_tokens,
                    &line_bytes,
                )
                .await?;
            }

            if journal_seq > head.journal_seq {
                let jseq_i64 = i64::try_from(journal_seq)
                    .map_err(|_| StoreError::invalid("journal seq exceeds i64"))?;
                let now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms()).await?;
                tx.execute(
                    &format!(
                        "UPDATE {s}.head SET journal_seq = $1, updated_at = $2 \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[&jseq_i64, &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }

            let existing = read_event_head_for_update(&tx, &ctx_bg, &head, &space_owned).await?;
            let (new_ev_seq, new_j_seq) = match existing {
                Some((old_ev, old_j)) => match seq.cmp(&old_ev) {
                    std::cmp::Ordering::Equal => {
                        if journal_seq != old_j {
                            return Err(StoreError::Conflict {
                                current: Some(format!(
                                    "event head for `{space_owned}` at seq {seq} has conflicting journal_seq {old_j} vs imported {journal_seq}"
                                )),
                            });
                        }
                        (old_ev, old_j)
                    }
                    std::cmp::Ordering::Greater => {
                        if journal_seq <= old_j {
                            return Err(StoreError::Conflict {
                                current: Some(format!(
                                    "event `{space_owned}#{seq}` journal_seq {journal_seq} is not after head journal_seq {old_j}"
                                )),
                            });
                        }
                        (seq, journal_seq)
                    }
                    std::cmp::Ordering::Less => {
                        if journal_seq >= old_j {
                            return Err(StoreError::Conflict {
                                current: Some(format!(
                                    "earlier event `{space_owned}#{seq}` has journal_seq {journal_seq} >= head journal_seq {old_j}"
                                )),
                            });
                        }
                        (old_ev, old_j)
                    }
                },
                None => (seq, journal_seq),
            };
            upsert_event_head_tx(
                &tx,
                &ctx_bg,
                &head,
                &ek,
                epoch,
                epoch_i64,
                &space_owned,
                &space_lookup,
                new_ev_seq,
                new_j_seq,
                at_ms,
            )
            .await?;

            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Scan `<state>.event_heads` and physical `<state>.events` rows in one `REPEATABLE READ`
    /// transaction, require `event_heads` to agree with physical event rows (catching orphaned
    /// events without a head or past a head), and return `(sorted_spaces, total_physical_rows)`.
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, mirror, or head-vs-events consistency failure.
    pub fn snapshot_spaces_and_verify_heads(&self) -> StateResult<(Vec<String>, usize)> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        super::events_rows::snapshot_spaces_and_verify_heads_impl(&self.ctx)
            .map_err(|e| map_store_to_state(STORE, e))
    }

    fn space_lookups_for(
        &self,
        live_epochs: &[u64],
        space: &str,
    ) -> Result<Vec<Vec<u8>>, StoreError> {
        let mut out = Vec::with_capacity(live_epochs.len());
        for &ep in live_epochs {
            let lk = self.ctx.epoch_lookup_key(ep)?;
            out.push(lookup_value(&lk, LookupDomain::Space, space.as_bytes()));
        }
        Ok(out)
    }

    fn reader_lookups_for(
        &self,
        live_epochs: &[u64],
        reader: &ReaderFilter,
    ) -> Result<Vec<Vec<u8>>, StoreError> {
        let tokens = reader.token_list().unwrap_or_default();
        let mut out = Vec::with_capacity(live_epochs.len() * (tokens.len() + 1));
        for &ep in live_epochs {
            let lk = self.ctx.epoch_lookup_key(ep)?;
            // Version-0 events carry `LookupDomain::OpenEvent` so forced RLS admits them to every
            // declared reader while an unset `umbel.reader` still admits zero rows (I6).
            out.push(lookup_value(
                &lk,
                LookupDomain::OpenEvent,
                OPEN_EVENT_MARKER,
            ));
            for token in tokens {
                out.push(lookup_value(
                    &lk,
                    LookupDomain::AccessToken,
                    token.as_bytes(),
                ));
            }
        }
        Ok(out)
    }
}

impl EventLog for PgEventLog {
    fn append(&self, entry: JournalAppend) -> StateResult<u64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if let Some(ref sp) = entry.space {
            validate_space_id(sp)?;
        }
        self.append_queues
            .append(&self.ctx, &self.projection, entry)
    }

    fn read_journal(
        &self,
        after: u64,
        visit: &mut dyn FnMut(Box<dyn JournalEntryView>) -> StateResult<()>,
    ) -> StateResult<JournalScan> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        type JournalBounds = (Option<u64>, Option<u64>);
        type JournalPage = (Option<JournalBounds>, Vec<(u64, i64, Vec<u8>)>);

        let mut cursor = after;
        let mut scan = JournalScan::default();
        let mut first_page = true;
        let mut upper_bound: Option<i64> = None;
        let s = self.ctx.schema().as_str().to_owned();

        loop {
            let ctx_bg = self.ctx.clone();
            let s_pg = s.clone();
            let cur_i64 = i64::try_from(cursor).unwrap_or(i64::MAX);
            let query_bounds = first_page;
            let page_cap = upper_bound;
            first_page = false;

            let page: Result<JournalPage, StoreError> =
                self.ctx.pool().runtime().block_on(async move {
                    let mut client = ctx_bg.checkout_client().await?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
                    // Query retained journal bounds (`first_seq`, `last_seq`) independently of
                    // `after` on the first page so `JournalScan` honors the `EventLog` contract
                    // even when `after` is at or past the tail and 0 rows are visited, and cap
                    // multi-page scans at the initial `max(seq)` so concurrent appends cannot
                    // extend a single scan indefinitely.
                    let (bounds, effective_cap) = if query_bounds {
                        let row = tx
                            .query_one(
                                &format!(
                                    "SELECT pg_catalog.min(seq), pg_catalog.max(seq) \
                                     FROM {s_pg}.{JOURNAL_TABLE}"
                                ),
                                &[],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let min_seq = row
                            .get::<_, Option<i64>>(0)
                            .map(|v| {
                                u64::try_from(v).map_err(|_| {
                                    StoreError::Corrupt("negative journal seq".to_owned())
                                })
                            })
                            .transpose()?;
                        let max_raw: Option<i64> = row.get(1);
                        let max_seq = max_raw
                            .map(|v| {
                                u64::try_from(v).map_err(|_| {
                                    StoreError::Corrupt("negative journal seq".to_owned())
                                })
                            })
                            .transpose()?;
                        (Some((min_seq, max_seq)), max_raw)
                    } else {
                        (None, page_cap)
                    };
                    let Some(cap_i64) = effective_cap else {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok((bounds, Vec::new()));
                    };
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT seq, epoch, trace_id, at_ms, \
                                        wrapped_key, sealed_mirror, sealed_line \
                                 FROM {s_pg}.{JOURNAL_TABLE} \
                                 WHERE seq OPERATOR(pg_catalog.>) $1 \
                                   AND seq OPERATOR(pg_catalog.<=) $2 \
                                 ORDER BY seq ASC \
                                 LIMIT $3"
                            ),
                            &[&cur_i64, &cap_i64, &JOURNAL_PAGE],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut out = Vec::with_capacity(rows.len());
                    for r in rows {
                        let seq = u64::try_from(r.get::<_, i64>(0))
                            .map_err(|_| StoreError::Corrupt("negative journal seq".to_owned()))?;
                        let ep = u64::try_from(r.get::<_, i64>(1)).map_err(|_| {
                            StoreError::Corrupt("negative journal epoch".to_owned())
                        })?;
                        let trace_id: Option<String> = r.get(2);
                        let at_ms: i64 = r.get(3);
                        let wk: Vec<u8> = r.get(4);
                        let sm: Vec<u8> = r.get(5);
                        let sl: Vec<u8> = r.get(6);
                        let row_pk = seq.to_string();
                        let (dk, mirror) = open_state_mirror::<JournalMirror>(
                            &ctx_bg,
                            ep,
                            JOURNAL_TABLE,
                            &row_pk,
                            &wk,
                            &sm,
                        )?;
                        mirror.verify(seq, trace_id.as_deref(), at_ms)?;
                        let line =
                            open_state_value(&dk, JOURNAL_TABLE, &row_pk, "sealed_line", &sl)?;
                        out.push((seq, at_ms, line));
                    }
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok((bounds, out))
                });

            let (bounds, entries) = page.map_err(|e| map_store_to_state(STORE, e))?;
            if let Some((min_seq, max_seq)) = bounds {
                if let Some(min_s) = min_seq {
                    scan.first_seq = Some(scan.first_seq.map_or(min_s, |f| f.min(min_s)));
                }
                if let Some(max_s) = max_seq {
                    scan.last_seq = scan.last_seq.max(max_s);
                    upper_bound = Some(i64::try_from(max_s).unwrap_or(i64::MAX));
                }
            }
            if entries.is_empty() {
                break;
            }
            let fetched = entries.len();
            for (seq, _at_ms, line) in entries {
                let view = self
                    .projection
                    .entry(&line)
                    .map_err(|why| StateError::Corrupt {
                        store: STORE,
                        message: format!("journal seq {seq}: {why}"),
                    })?;
                scan.entries += 1;
                scan.first_seq = Some(scan.first_seq.map_or(seq, |f| f.min(seq)));
                scan.last_seq = scan.last_seq.max(seq);
                if let Some(ts) = view.timestamp_ms() {
                    scan.earliest_ms = Some(scan.earliest_ms.map_or(ts, |e| e.min(ts)));
                }
                cursor = seq;
                visit(view)?;
            }
            if (fetched as i64) < JOURNAL_PAGE
                || upper_bound.is_some_and(|cap| i64::try_from(cursor).unwrap_or(i64::MAX) >= cap)
            {
                break;
            }
        }
        Ok(scan)
    }

    fn catch_up(&self, space: &str) -> StateResult<CaughtUp> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        // Shared deployments project synchronously in `append`, so nothing is ever pending.
        let tail = self.tail(space)?;
        Ok(CaughtUp {
            events: tail.seq,
            projected: 0,
        })
    }

    fn catch_up_if_pending(&self, space: &str) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)
    }

    fn catch_up_pending(&self, spaces: &[String]) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        for sp in spaces {
            validate_space_id(sp)?;
        }
        Ok(())
    }

    fn repair(&self, spaces: &[String]) -> StateResult<Vec<CaughtUp>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let mut out = Vec::with_capacity(spaces.len());
        for sp in spaces {
            out.push(self.catch_up(sp)?);
        }
        Ok(out)
    }

    fn rebuild(&self, spaces: &[String], declared: &[String]) -> StateResult<Vec<u64>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        for sp in spaces {
            validate_space_id(sp)?;
        }
        for sp in declared {
            validate_space_id(sp)?;
        }
        rebuild_spaces_impl(
            &self.ctx,
            &self.projection,
            spaces,
            #[cfg(feature = "testkit")]
            self.rebuild_after_scan_hook.as_ref(),
            #[cfg(feature = "testkit")]
            self.rebuild_after_phase2_lock_hook.as_ref(),
        )
        .map_err(|e| map_store_to_state(STORE, e))
    }

    fn tail(&self, space: &str) -> StateResult<EventTail> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        let space_owned = space.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<EventTail, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
            let head = read_state_head(&tx, ctx_bg.schema()).await?;
            let mut lookups = Vec::with_capacity(head.live_epochs.len());
            for &ep in &head.live_epochs {
                let lk = ctx_bg.epoch_lookup_key(ep)?;
                lookups.push(lookup_value(
                    &lk,
                    LookupDomain::Space,
                    space_owned.as_bytes(),
                ));
            }
            let row = tx
                .query_opt(
                    &format!(
                        "SELECT space_lookup, epoch, last_event_seq, last_journal_seq, \
                                wrapped_key, sealed_mirror, updated_at \
                         FROM {s}.{HEADS_TABLE} \
                         WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                         ORDER BY epoch DESC \
                         LIMIT 1"
                    ),
                    &[&lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let tail = match row {
                Some(r) => {
                    let (seq, journal_seq) = verify_event_head_row(&ctx_bg, &space_owned, &r)?;
                    EventTail { seq, journal_seq }
                }
                None => EventTail::default(),
            };
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(tail)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn read_events(
        &self,
        space: &str,
        after: u64,
        limit: usize,
        head_seq: u64,
    ) -> StateResult<Vec<Box<dyn EventView>>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        if limit == 0 || head_seq == 0 || after >= head_seq {
            return Ok(Vec::new());
        }
        let space_owned = space.to_owned();
        let after_i64 = i64::try_from(after).unwrap_or(i64::MAX);
        let head_i64 = i64::try_from(head_seq).unwrap_or(i64::MAX);
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let raw_rows: Result<Vec<(u64, Vec<u8>)>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
                let head = read_state_head(&tx, ctx_bg.schema()).await?;
                let mut lookups = Vec::with_capacity(head.live_epochs.len());
                for &ep in &head.live_epochs {
                    let lk = ctx_bg.epoch_lookup_key(ep)?;
                    lookups.push(lookup_value(&lk, LookupDomain::Space, space_owned.as_bytes()));
                }
                let rows = tx
                    .query(
                        &format!(
                            "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, \
                                    wrapped_key, sealed_mirror, sealed_event \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND seq OPERATOR(pg_catalog.>) $2 \
                               AND seq OPERATOR(pg_catalog.<=) $3 \
                             ORDER BY seq ASC \
                             LIMIT $4"
                        ),
                        &[&lookups, &after_i64, &head_i64, &limit_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    out.push(open_verified_event_row(&ctx_bg, &space_owned, &r, None)?);
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(out)
            });

        let raw_rows = raw_rows.map_err(|e| map_store_to_state(STORE, e))?;
        let mut views = Vec::with_capacity(raw_rows.len());
        for (seq, bytes) in raw_rows {
            let view = self
                .projection
                .event(&bytes)
                .map_err(|e| map_line_error(space, seq, e))?;
            views.push(view);
        }
        Ok(views)
    }

    fn scan_readable(
        &self,
        space: &str,
        range: ReadableRange,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableScan> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        let space_owned = space.to_owned();
        let reader_owned = reader.clone();
        let s = self.ctx.schema().as_str().to_owned();
        let this = self.clone();

        type EventPageRaw = (Vec<(u64, Vec<u8>)>, u64, u64, u64);
        let res: Result<EventPageRaw, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = this.ctx.checkout_client().await?;
                for _attempt in 0..3 {
                    let epochs = read_live_epochs_for_rls(&mut client, &this.ctx).await?;
                    let reader_lookups = this.reader_lookups_for(&epochs, &reader_owned)?;
                    let space_lookups = this.space_lookups_for(&epochs, &space_owned)?;
                    let tx =
                        begin_read_tx(&mut client, &TxAccess::Read(reader_lookups.clone()), true)
                            .await?;
                    let head = read_state_head(&tx, this.ctx.schema()).await?;
                    if head.live_epochs != epochs {
                        tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                        continue;
                    }

                    let mut raw_events = Vec::new();
                    if range.limit > 0 && range.head > 0 && range.start < range.head {
                        let start_i64 = i64::try_from(range.start).unwrap_or(i64::MAX);
                        let head_i64 = i64::try_from(range.head).unwrap_or(i64::MAX);
                        let limit_i64 = i64::try_from(range.limit).unwrap_or(i64::MAX);
                        let rows = tx
                            .query(
                                &format!(
                                    "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, \
                                            access, wrapped_key, sealed_mirror, sealed_event \
                                     FROM {s}.{EVENTS_TABLE} \
                                     WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                       AND seq OPERATOR(pg_catalog.>) $2 \
                                       AND seq OPERATOR(pg_catalog.<=) $3 \
                                       AND access OPERATOR(pg_catalog.&&) $4 \
                                     ORDER BY seq ASC \
                                     LIMIT $5"
                                ),
                                &[
                                    &space_lookups,
                                    &start_i64,
                                    &head_i64,
                                    &reader_lookups,
                                    &limit_i64,
                                ],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        for r in rows {
                            raw_events.push(open_verified_event_row(
                                &this.ctx,
                                &space_owned,
                                &r,
                                Some(&reader_owned),
                            )?);
                        }
                    }

                    let cursor = match raw_events.last() {
                        Some((seq, _)) => *seq,
                        None => {
                            query_last_readable_seq(
                                &tx,
                                &this.ctx,
                                &space_owned,
                                &space_lookups,
                                &reader_lookups,
                                range.start,
                                &reader_owned,
                            )
                            .await?
                        }
                    };
                    let readable_head = query_last_readable_seq(
                        &tx,
                        &this.ctx,
                        &space_owned,
                        &space_lookups,
                        &reader_lookups,
                        range.head,
                        &reader_owned,
                    )
                    .await?;
                    let marked = query_last_readable_seq(
                        &tx,
                        &this.ctx,
                        &space_owned,
                        &space_lookups,
                        &reader_lookups,
                        range.mark,
                        &reader_owned,
                    )
                    .await?;

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok((raw_events, cursor, readable_head, marked));
                }
                Err(StoreError::Busy)
            });

        let (raw_events, cursor, head, marked) = res.map_err(|e| map_store_to_state(STORE, e))?;
        let mut events = Vec::with_capacity(raw_events.len());
        for (seq, bytes) in raw_events {
            let view = self
                .projection
                .event(&bytes)
                .map_err(|e| map_line_error(space, seq, e))?;
            events.push(view);
        }
        Ok(ReadableScan {
            events,
            cursor,
            head,
            marked,
        })
    }

    fn last_readable_at(&self, space: &str, upto: u64, reader: &ReaderFilter) -> StateResult<u64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        if upto == 0 {
            return Ok(0);
        }
        let space_owned = space.to_owned();
        let reader_owned = reader.clone();
        let this = self.clone();

        let res: Result<u64, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = this.ctx.checkout_client().await?;
            for _attempt in 0..3 {
                let epochs = read_live_epochs_for_rls(&mut client, &this.ctx).await?;
                let reader_lookups = this.reader_lookups_for(&epochs, &reader_owned)?;
                let space_lookups = this.space_lookups_for(&epochs, &space_owned)?;
                let tx = begin_read_tx(&mut client, &TxAccess::Read(reader_lookups.clone()), true)
                    .await?;
                let head = read_state_head(&tx, this.ctx.schema()).await?;
                if head.live_epochs != epochs {
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    continue;
                }
                let seq = query_last_readable_seq(
                    &tx,
                    &this.ctx,
                    &space_owned,
                    &space_lookups,
                    &reader_lookups,
                    upto,
                    &reader_owned,
                )
                .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(seq);
            }
            Err(StoreError::Busy)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn count_readable(
        &self,
        space: &str,
        head_seq: u64,
        reader: &ReaderFilter,
    ) -> StateResult<ReadableCount> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        if head_seq == 0 {
            return Ok(ReadableCount::default());
        }
        let space_owned = space.to_owned();
        let reader_owned = reader.clone();
        let head_i64 = i64::try_from(head_seq).unwrap_or(i64::MAX);
        let s = self.ctx.schema().as_str().to_owned();
        let this = self.clone();

        let res: Result<ReadableCount, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = this.ctx.checkout_client().await?;
                for _attempt in 0..3 {
                    let epochs = read_live_epochs_for_rls(&mut client, &this.ctx).await?;
                    let reader_lookups = this.reader_lookups_for(&epochs, &reader_owned)?;
                    let space_lookups = this.space_lookups_for(&epochs, &space_owned)?;
                    let tx =
                        begin_read_tx(&mut client, &TxAccess::Read(reader_lookups.clone()), true)
                            .await?;
                    let head = read_state_head(&tx, this.ctx.schema()).await?;
                    if head.live_epochs != epochs {
                        tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                        continue;
                    }
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, \
                                    access, wrapped_key, sealed_mirror \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND seq OPERATOR(pg_catalog.<=) $2 \
                               AND access OPERATOR(pg_catalog.&&) $3 \
                             ORDER BY seq ASC"
                            ),
                            &[&space_lookups, &head_i64, &reader_lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut count = 0_u64;
                    let mut max_seq = 0_u64;
                    for r in rows {
                        let seq =
                            verify_event_mirror_only(&this.ctx, &space_owned, &r, &reader_owned)?;
                        count += 1;
                        max_seq = max_seq.max(seq);
                    }
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(ReadableCount {
                        count,
                        head: max_seq,
                    });
                }
                Err(StoreError::Busy)
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
