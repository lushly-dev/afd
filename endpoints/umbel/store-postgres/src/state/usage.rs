//! PostgreSQL sealed [`UsageStore`] (phase 6 specification, sections 3.1 and 5.3).

use std::collections::BTreeSet;

use serde_json::Value;
use umbel_store::StoreError;
use umbel_store::memory::parse_instant;
use umbel_store::state::{
    PURGE_BATCH, Readable, StateError, StateResult, UsageCreation, UsagePage, UsageQuery,
    UsageStore,
};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex, lookup_value};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::mirrors::{UsageDropMirror, UsageEventMirror};
use super::{
    PgStateContext, StateClockMode, effective_now_tx, map_store_to_state, open_state_mirror,
    open_state_value, pk_hex, read_state_head, seal_state_row, share_state_head,
    state_key_candidates,
};

const STORE: &str = "usage";
const EVENTS_TABLE: &str = "usage_events";
const DROPS_TABLE: &str = "usage_drops";
const MINUTE_MS: i64 = 60_000;

/// PostgreSQL-backed sealed usage event and drop counter store.
#[derive(Debug, Clone)]
pub struct PgUsageStore {
    ctx: PgStateContext,
}

impl PgUsageStore {
    /// Construct a [`PgUsageStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Import one usage event row preserving its original `seq` (`store-move --state`, section 6.4).
    /// Idempotent when an identical `(seq, record)` is already stored.
    ///
    /// # Errors
    /// [`StateError`] on invalid record, conflicting existing row, or storage error.
    pub fn import_record_with_seq(&self, seq: i64, record: &Value) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if seq < 1 {
            return Err(StateError::invalid("usage record seq must be >= 1"));
        }
        let item = prepare_usage_record(record)?;
        let expected_val = record.clone();
        let res: Result<(), StoreError> = (|| {
            let (cur_state_lk, prev_state_lk) = self.ctx.state_lookup_keys()?;
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                super::assert_active_move_tx(&tx, &ctx_bg).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                let epoch_lk = ctx_bg.epoch_lookup_key(epoch)?;
                let (id_lookup, id_candidates) = state_key_candidates(
                    &cur_state_lk,
                    prev_state_lk.as_ref(),
                    LookupDomain::UsageId,
                    item.id.as_bytes(),
                );
                if let Some(ex_row) = tx
                    .query_opt(
                        &format!(
                            "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                    wrapped_key, sealed_mirror, sealed_record \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE seq OPERATOR(pg_catalog.=) $1 \
                                OR id_lookup OPERATOR(pg_catalog.=) ANY($2)"
                        ),
                        &[&seq, &id_candidates],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                {
                    let (ex_seq, ex_val) = open_verified_usage_row(&ctx_bg, &ex_row)?;
                    if ex_seq == seq && ex_val == expected_val {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(());
                    }
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "usage record seq {seq} / id `{}` already exists with different content",
                            item.id
                        )),
                    });
                }

                let owner_lookup = item
                    .principal
                    .as_deref()
                    .map(|p| lookup_value(&epoch_lk, LookupDomain::Owner, p.as_bytes()));
                let task_lookup = item
                    .task_key
                    .as_deref()
                    .map(|tk| lookup_value(&cur_state_lk, LookupDomain::UsageTask, tk));
                let row_pk = pk_hex(&id_lookup);
                let mirror = UsageEventMirror {
                    seq,
                    id: item.id.clone(),
                    id_lookup: row_pk.clone(),
                    principal: item.principal.clone(),
                    owner_lookup: owner_lookup.as_deref().map(encode_hex),
                    task_lookup: task_lookup.as_deref().map(encode_hex),
                    task_key_hex: item.task_key.as_deref().map(encode_hex),
                    at_ms: item.at_ms,
                };
                let (wrapped_key, sealed_mirror, sealed_record) = seal_state_row(
                    &ek,
                    epoch,
                    EVENTS_TABLE,
                    &row_pk,
                    &item.id,
                    "sealed_record",
                    &mirror,
                    &item.body,
                    PaddingBucket::Content,
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.{EVENTS_TABLE} \
                         (seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                          wrapped_key, sealed_mirror, sealed_record) \
                         OVERRIDING SYSTEM VALUE \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)"
                    ),
                    &[
                        &seq,
                        &id_lookup,
                        &owner_lookup,
                        &task_lookup,
                        &epoch_i64,
                        &item.at_ms,
                        &wrapped_key,
                        &sealed_mirror,
                        &sealed_record,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                super::commit_move_fenced_tx(tx, &ctx_bg).await?;
                Ok(())
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Advance the `usage_events.seq` identity sequence past all imported rows and SQLite's
    /// `sqlite_sequence` high-water mark (`min_high_water`) after `store-move --state` so
    /// subsequent `append()` calls never reuse sequence numbers SQLite already issued.
    ///
    /// # Errors
    /// [`StateError`] on storage error.
    pub fn sync_seq_after_import(&self, min_high_water: Option<i64>) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            // Exclusive head lock serializes concurrent `sync_seq_after_import` calls AND
            // `append` (which takes `share_state_head`) so `setval` is strictly monotonic.
            let _head = super::lock_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_for_replace_tx(&tx, &ctx_bg).await?;
            // Acquire and verify the keyring authority fence BEFORE non-transactional `setval`
            // and hold it through commit (B2: rollback cannot undo `setval`).
            let mut kr_client = None;
            let kr_tx = super::acquire_move_authority_fence_tx(&tx, &ctx_bg, &mut kr_client).await?;
            let qualified = format!("{s}.{EVENTS_TABLE}");
            let max_seq: Option<i64> = tx
                .query_one(
                    &format!("SELECT pg_catalog.max(seq) FROM {s}.{EVENTS_TABLE}"),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let seq_name: String = tx
                .query_one(
                    "SELECT pg_catalog.pg_get_serial_sequence($1, 'seq')",
                    &[&qualified],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let seq_row = tx
                .query_one(
                    &format!("SELECT last_value, is_called FROM {seq_name}"),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let cur_last: i64 = seq_row.get(0);
            let cur_called: bool = seq_row.get(1);
            let cur_hwm = if cur_called { cur_last } else { 0 };
            let target = [cur_hwm, max_seq.unwrap_or(0), min_high_water.unwrap_or(0)]
                .into_iter()
                .max()
                .unwrap_or(0);
            if target > cur_hwm {
                tx.query_one(
                    "SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence($1, 'seq'), $2, true)",
                    &[&qualified, &target],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if let Some(kr_tx) = kr_tx {
                let _ = kr_tx.commit().await;
            }
            Ok(())
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read the current `usage_events.seq` sequence high-water mark (`last_value` if called,
    /// else `0`) for `store-move --state` verification.
    ///
    /// # Errors
    /// [`StateError`] on database error.
    pub fn sequence_high_water(&self) -> StateResult<i64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<i64, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let qualified = format!("{s}.{EVENTS_TABLE}");
            let seq_name: String = tx
                .query_one(
                    "SELECT pg_catalog.pg_get_serial_sequence($1, 'seq')",
                    &[&qualified],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let row = tx
                .query_one(
                    &format!("SELECT last_value, is_called FROM {seq_name}"),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let last_val: i64 = row.get(0);
            let is_called: bool = row.get(1);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(if is_called { last_val } else { 0 })
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and verify every usage event row `(seq, record)` in `seq ASC` order (for
    /// `store-move --state` verification).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn snapshot_records(&self) -> StateResult<Vec<(i64, Value)>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<Vec<(i64, Value)>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                    wrapped_key, sealed_mirror, sealed_record \
                             FROM {s}.{EVENTS_TABLE} \
                             ORDER BY seq ASC"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    out.push(open_verified_usage_row(&ctx_bg, &r)?);
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(out)
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import one drop bucket row directly (`store-move --state`, section 6.4). Idempotent when
    /// the exact `(minute_ms, count)` bucket is already stored.
    ///
    /// # Errors
    /// [`StateError`] on conflicting count or storage error.
    pub fn import_drop_bucket(&self, minute_ms: i64, count: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if count <= 0 {
            return Ok(());
        }
        let ctx_bg = self.ctx.clone();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            upsert_usage_drop_tx(&tx, &ctx_bg, head.current_epoch, minute_ms, count, true).await?;
            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and verify every usage drop bucket `(minute_ms, count)` in `minute_ms ASC` order
    /// (for `store-move --state` count and digest verification, section 6.4).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn snapshot_drop_buckets(&self) -> StateResult<Vec<(i64, i64)>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<Vec<(i64, i64)>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT minute_ms, epoch, wrapped_key, sealed_mirror \
                             FROM {s}.{DROPS_TABLE} \
                             ORDER BY minute_ms ASC"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    out.push(open_verified_drop_row(&ctx_bg, &r)?);
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(out)
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

struct PreparedUsage {
    id: String,
    at_ms: i64,
    principal: Option<String>,
    task_key: Option<Vec<u8>>,
    body: Vec<u8>,
}

fn prepare_usage_record(record: &Value) -> StateResult<PreparedUsage> {
    let (Some(id), Some(at_str), Some(method)) = (
        text(record, "id"),
        text(record, "at"),
        text(record, "method"),
    ) else {
        return Err(StateError::Invalid(
            "usage record missing required id, valid RFC 3339 at, or method".to_owned(),
        ));
    };
    let at_ms = parse_instant(at_str).map_err(|_| {
        StateError::Invalid(
            "usage record missing required id, valid RFC 3339 at, or method".to_owned(),
        )
    })?;
    let principal = text(record, "principal").map(str::to_owned);
    let task_key = if method == "tools/call" {
        match (
            text(record, "task"),
            text(record, "principal"),
            text(record, "actor"),
        ) {
            (Some(t), Some(p), Some(a)) => Some(task_creation_key(t, p, a)),
            _ => None,
        }
    } else {
        None
    };
    let body = serde_json::to_vec(record).map_err(|e| StateError::Failed {
        store: STORE,
        message: format!("serialize usage record: {e}"),
    })?;
    Ok(PreparedUsage {
        id: id.to_owned(),
        at_ms,
        principal,
        task_key,
        body,
    })
}

fn open_verified_usage_row_with_id(
    ctx: &PgStateContext,
    r: &tokio_postgres::Row,
) -> Result<(i64, String, Value), StoreError> {
    let seq: i64 = r.get(0);
    let r_id_lk: Vec<u8> = r.get(1);
    let r_own_lk: Option<Vec<u8>> = r.get(2);
    let r_tsk_lk: Option<Vec<u8>> = r.get(3);
    let r_ep = u64::try_from(r.get::<_, i64>(4))
        .map_err(|_| StoreError::Corrupt("negative usage epoch".to_owned()))?;
    let r_at: i64 = r.get(5);
    let r_wk: Vec<u8> = r.get(6);
    let r_sm: Vec<u8> = r.get(7);
    let r_sr: Vec<u8> = r.get(8);
    let (dk, mirror) = open_state_mirror::<UsageEventMirror>(
        ctx,
        r_ep,
        EVENTS_TABLE,
        &pk_hex(&r_id_lk),
        &r_wk,
        &r_sm,
    )?;
    mirror.verify(
        seq,
        &r_id_lk,
        r_own_lk.as_deref(),
        r_tsk_lk.as_deref(),
        r_at,
    )?;
    let raw = open_state_value(&dk, EVENTS_TABLE, &mirror.id, "sealed_record", &r_sr)?;
    let val: Value = serde_json::from_slice(&raw)
        .map_err(|e| StoreError::Corrupt(format!("malformed usage json: {e}")))?;
    if text(&val, "id") != Some(mirror.id.as_str()) {
        return Err(StoreError::Corrupt(format!(
            "usage_events sealed_record id disagreed with mirror id `{}`",
            mirror.id
        )));
    }
    Ok((seq, mirror.id, val))
}

fn open_verified_usage_row(
    ctx: &PgStateContext,
    r: &tokio_postgres::Row,
) -> Result<(i64, Value), StoreError> {
    let (seq, _id, val) = open_verified_usage_row_with_id(ctx, r)?;
    Ok((seq, val))
}

fn open_verified_drop_row(
    ctx: &PgStateContext,
    r: &tokio_postgres::Row,
) -> Result<(i64, i64), StoreError> {
    let minute_ms: i64 = r.get(0);
    let ep = u64::try_from(r.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative usage_drops epoch".to_owned()))?;
    let wk: Vec<u8> = r.get(2);
    let sm: Vec<u8> = r.get(3);
    let row_pk = minute_ms.to_string();
    let (_dk, mirror) =
        open_state_mirror::<UsageDropMirror>(ctx, ep, DROPS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(minute_ms)?;
    Ok((minute_ms, mirror.count))
}

async fn upsert_usage_drop_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    minute_ms: i64,
    amount: i64,
    exact_import: bool,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    // Serialize first-write creation and read-modify-write per minute bucket so concurrent
    // writers can never both observe `None` and overwrite each other's increment.
    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{s}:usage-drop:{minute_ms}"),
    );
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let existing = tx
        .query_opt(
            &format!(
                "SELECT minute_ms, epoch, wrapped_key, sealed_mirror \
                 FROM {s}.{DROPS_TABLE} \
                 WHERE minute_ms OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&minute_ms],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let new_count = match existing {
        Some(r) => {
            let (_, prev_count) = open_verified_drop_row(ctx, &r)?;
            if exact_import {
                if prev_count == amount {
                    return Ok(());
                }
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "usage_drops bucket {minute_ms} already exists with count {prev_count}, expected {amount}"
                    )),
                });
            }
            prev_count.saturating_add(amount)
        }
        None => amount,
    };
    let ek = ctx.epoch_key(epoch)?;
    let row_pk = minute_ms.to_string();
    let mirror = UsageDropMirror {
        minute_ms,
        count: new_count,
    };
    let (wk, sm, _) = seal_state_row(
        &ek,
        epoch,
        DROPS_TABLE,
        &row_pk,
        &row_pk,
        "sealed_mirror",
        &mirror,
        b"",
        PaddingBucket::Identifier,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.{DROPS_TABLE} \
             (minute_ms, epoch, wrapped_key, sealed_mirror) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (minute_ms) DO UPDATE SET \
                 epoch = EXCLUDED.epoch, \
                 wrapped_key = EXCLUDED.wrapped_key, \
                 sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[&minute_ms, &epoch_i64, &wk, &sm],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

fn text<'a>(record: &'a Value, member: &str) -> Option<&'a str> {
    record.get(member).and_then(Value::as_str)
}

fn task_creation_key(task: &str, principal: &str, actor: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(task.len() + principal.len() + actor.len() + 24);
    for part in [task, principal, actor] {
        out.extend_from_slice(&(part.len() as u64).to_be_bytes());
        out.extend_from_slice(part.as_bytes());
    }
    out
}

async fn purge_in_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    keep_from_ms: i64,
) -> Result<u64, StoreError> {
    let s = ctx.schema().as_str();
    let event_rows = tx
        .query(
            &format!(
                "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                        wrapped_key, sealed_mirror \
                 FROM {s}.{EVENTS_TABLE} \
                 WHERE at_ms OPERATOR(pg_catalog.<) $1 \
                 ORDER BY at_ms ASC, seq ASC \
                 LIMIT $2 \
                 FOR UPDATE SKIP LOCKED"
            ),
            &[&keep_from_ms, &PURGE_BATCH],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let rows = if event_rows.is_empty() {
        0
    } else {
        let mut verified_seqs: Vec<i64> = Vec::with_capacity(event_rows.len());
        for row in event_rows {
            let seq: i64 = row.get(0);
            let id_lookup: Vec<u8> = row.get(1);
            let owner_lookup: Option<Vec<u8>> = row.get(2);
            let task_lookup: Option<Vec<u8>> = row.get(3);
            let epoch = u64::try_from(row.get::<_, i64>(4))
                .map_err(|_| StoreError::Corrupt("negative usage_events epoch".to_owned()))?;
            let at_ms: i64 = row.get(5);
            let wk: Vec<u8> = row.get(6);
            let sm: Vec<u8> = row.get(7);
            let (_, mirror) = open_state_mirror::<UsageEventMirror>(
                ctx,
                epoch,
                EVENTS_TABLE,
                &pk_hex(&id_lookup),
                &wk,
                &sm,
            )?;
            mirror.verify(
                seq,
                &id_lookup,
                owner_lookup.as_deref(),
                task_lookup.as_deref(),
                at_ms,
            )?;
            verified_seqs.push(seq);
        }
        tx.execute(
            &format!(
                "DELETE FROM {s}.{EVENTS_TABLE} \
                 WHERE seq OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&verified_seqs],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    };

    let remaining_budget = PURGE_BATCH.saturating_sub(i64::try_from(rows).unwrap_or(PURGE_BATCH));
    let drops = if remaining_budget <= 0 {
        0
    } else {
        let drop_rows = tx
            .query(
                &format!(
                    "SELECT minute_ms, epoch, wrapped_key, sealed_mirror \
                     FROM {s}.{DROPS_TABLE} \
                     WHERE minute_ms OPERATOR(pg_catalog.+) $2 OPERATOR(pg_catalog.<=) $1 \
                     ORDER BY minute_ms ASC \
                     LIMIT $3 \
                     FOR UPDATE SKIP LOCKED"
                ),
                &[&keep_from_ms, &MINUTE_MS, &remaining_budget],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if drop_rows.is_empty() {
            0
        } else {
            let mut verified_minutes: Vec<i64> = Vec::with_capacity(drop_rows.len());
            for row in drop_rows {
                let minute_ms: i64 = row.get(0);
                let epoch = u64::try_from(row.get::<_, i64>(1))
                    .map_err(|_| StoreError::Corrupt("negative usage_drops epoch".to_owned()))?;
                let wk: Vec<u8> = row.get(2);
                let sm: Vec<u8> = row.get(3);
                let (_, mirror) = open_state_mirror::<UsageDropMirror>(
                    ctx,
                    epoch,
                    DROPS_TABLE,
                    &minute_ms.to_string(),
                    &wk,
                    &sm,
                )?;
                mirror.verify(minute_ms)?;
                verified_minutes.push(minute_ms);
            }
            tx.execute(
                &format!(
                    "DELETE FROM {s}.{DROPS_TABLE} \
                     WHERE minute_ms OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&verified_minutes],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        }
    };
    Ok(rows.saturating_add(drops))
}

impl UsageStore for PgUsageStore {
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let mut prepared = Vec::with_capacity(records.len());
        for record in records {
            prepared.push(prepare_usage_record(record)?);
        }

        let res: Result<(), StoreError> = {
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            let lock_ids: BTreeSet<String> = prepared.iter().map(|p| p.id.clone()).collect();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                let epoch_lk = ctx_bg.epoch_lookup_key(epoch)?;

                // Serialize usage-id deduplication on rotation-stable event ids in sorted order,
                // then sample `clock_timestamp()` and a fresh consistent
                // `(state_lookup, state_lookup_prev)` pair inside the lock so concurrent writers
                // spanning rotation never duplicate an event or sample pre-wait timestamps.
                for id in &lock_ids {
                    let (k1, k2) = ctx_bg.secret_advisory_lock_key("usage-id", id)?;
                    tx.query_one(
                        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                        &[&k1, &k2],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
                let eff_now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms).await?;
                let (cur_state_lk, prev_state_lk) = if prepared.is_empty() {
                    ctx_bg.state_lookup_keys()?
                } else {
                    ctx_bg.state_lookup_keys_consistent()?
                };
                let qualified_table = format!("{s}.{EVENTS_TABLE}");

                for item in &prepared {
                    let (id_lookup, id_candidates) = state_key_candidates(
                        &cur_state_lk,
                        prev_state_lk.as_ref(),
                        LookupDomain::UsageId,
                        item.id.as_bytes(),
                    );
                    let dup_rows = tx
                        .query(
                            &format!(
                                "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                        wrapped_key, sealed_mirror, sealed_record \
                                 FROM {s}.{EVENTS_TABLE} \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                            ),
                            &[&id_candidates],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut duplicate_verified = false;
                    for dup in &dup_rows {
                        let (_dup_seq, dup_id, _dup_val) =
                            open_verified_usage_row_with_id(&ctx_bg, dup)?;
                        if dup_id != item.id {
                            return Err(StoreError::Corrupt(format!(
                                "usage_events duplicate lookup matched logical id `{dup_id}` instead of `{}`",
                                item.id
                            )));
                        }
                        duplicate_verified = true;
                    }
                    if duplicate_verified {
                        continue;
                    }

                    // Allocate the identity sequence up front so `seq` is bound inside the sealed
                    // `UsageEventMirror` before insertion.
                    let seq: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'seq'))",
                            &[&qualified_table],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);

                    let owner_lookup = item
                        .principal
                        .as_deref()
                        .map(|p| lookup_value(&epoch_lk, LookupDomain::Owner, p.as_bytes()));
                    let task_lookup = item
                        .task_key
                        .as_deref()
                        .map(|tk| lookup_value(&cur_state_lk, LookupDomain::UsageTask, tk));
                    let row_pk = pk_hex(&id_lookup);
                    // Preserve each event's own occurrence timestamp (`item.at_ms` and `body.at`,
                    // captured in the shared DB clock domain by the observer at request start) so
                    // slow requests or delayed batch flushes stay in their true `usage-list` time
                    // window and expire on schedule; write-time `eff_now` governs drop bucketing
                    // and retention purge below.
                    let stored_at_ms = item.at_ms;
                    let body_to_seal = &item.body;
                    let mirror = UsageEventMirror {
                        seq,
                        id: item.id.clone(),
                        id_lookup: row_pk.clone(),
                        principal: item.principal.clone(),
                        owner_lookup: owner_lookup.as_deref().map(encode_hex),
                        task_lookup: task_lookup.as_deref().map(encode_hex),
                        task_key_hex: item.task_key.as_deref().map(encode_hex),
                        at_ms: stored_at_ms,
                    };
                    let (wrapped_key, sealed_mirror, sealed_record) = seal_state_row(
                        &ek,
                        epoch,
                        EVENTS_TABLE,
                        &row_pk,
                        &item.id,
                        "sealed_record",
                        &mirror,
                        body_to_seal,
                        PaddingBucket::Content,
                    )?;
                    let inserted = tx
                        .execute(
                            &format!(
                                "INSERT INTO {s}.{EVENTS_TABLE} \
                                 (seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                  wrapped_key, sealed_mirror, sealed_record) \
                                 OVERRIDING SYSTEM VALUE \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
                                 ON CONFLICT (id_lookup) DO NOTHING"
                            ),
                            &[
                                &seq,
                                &id_lookup,
                                &owner_lookup,
                                &task_lookup,
                                &epoch_i64,
                                &stored_at_ms,
                                &wrapped_key,
                                &sealed_mirror,
                                &sealed_record,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if inserted == 0 {
                        // A concurrent writer inserted the same `id_lookup` after our scan: load
                        // and fully authenticate both `sealed_mirror` and `sealed_record` (and
                        // verify logical id equality) before treating this insert as an idempotent
                        // duplicate (Class C).
                        let conflict_row = tx
                            .query_opt(
                                &format!(
                                    "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, \
                                            at_ms, wrapped_key, sealed_mirror, sealed_record \
                                     FROM {s}.{EVENTS_TABLE} \
                                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&id_lookup],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .ok_or_else(|| {
                                StoreError::Corrupt(format!(
                                    "usage_events insert conflicted on id_lookup for `{}` but conflicting row was absent",
                                    item.id
                                ))
                            })?;
                        let (_conflict_seq, conflict_id, _conflict_val) =
                            open_verified_usage_row_with_id(&ctx_bg, &conflict_row)?;
                        if conflict_id != item.id {
                            return Err(StoreError::Corrupt(format!(
                                "usage_events insert conflict matched logical id `{conflict_id}` instead of `{}`",
                                item.id
                            )));
                        }
                    }
                }

                if dropped > 0 {
                    let minute_ms = eff_now - eff_now.rem_euclid(MINUTE_MS);
                    let drop_i64 = i64::try_from(dropped).unwrap_or(i64::MAX);
                    upsert_usage_drop_tx(&tx, &ctx_bg, epoch, minute_ms, drop_i64, false).await?;
                }

                // Derive the retention cutoff from database time in `Database` mode so a fast
                // host clock can never prematurely purge records before the retention window.
                let eff_keep_from = match ctx_bg.clock_mode() {
                    StateClockMode::Database => {
                        if keep_from_ms <= 0 {
                            0
                        } else {
                            let retention_span = now_ms.saturating_sub(keep_from_ms).max(0);
                            eff_now.saturating_sub(retention_span)
                        }
                    }
                    StateClockMode::Caller => keep_from_ms,
                };
                let _ = purge_in_tx(&tx, &ctx_bg, eff_keep_from).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(())
            })
        };
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> StateResult<Option<UsageCreation>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let raw_key = task_creation_key(task, principal, actor);
        let task_owned = task.to_owned();
        let principal_owned = principal.to_owned();
        let actor_owned = actor.to_owned();
        let res: Result<Option<UsageCreation>, StoreError> = (|| {
            let (cur_lk, prev_lk) = self.ctx.state_lookup_keys_consistent()?;
            let (_, candidates) =
                state_key_candidates(&cur_lk, prev_lk.as_ref(), LookupDomain::UsageTask, &raw_key);
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                    wrapped_key, sealed_mirror, sealed_record \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE task_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY seq ASC"
                        ),
                        &[&candidates],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut found = None;
                for r in rows {
                    let (_, val) = open_verified_usage_row(&ctx_bg, &r)?;
                    if text(&val, "method") == Some("tools/call")
                        && text(&val, "task") == Some(task_owned.as_str())
                        && text(&val, "principal") == Some(principal_owned.as_str())
                        && text(&val, "actor") == Some(actor_owned.as_str())
                    {
                        found = Some((
                            text(&val, "command").map(str::to_owned),
                            text(&val, "space").map(str::to_owned),
                        ));
                        break;
                    }
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(found)
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn list(&self, query: &UsageQuery) -> StateResult<UsagePage> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let allowed_principals: Option<Vec<String>> = match (&query.readable, &query.principal) {
            (Readable::Own(own), Some(p)) => {
                if own.iter().any(|o| o == p) {
                    Some(vec![p.clone()])
                } else {
                    return Ok(UsagePage::default());
                }
            }
            (Readable::Own(own), None) => {
                if own.is_empty() {
                    return Ok(UsagePage::default());
                }
                Some(own.clone())
            }
            (Readable::All, Some(p)) => Some(vec![p.clone()]),
            (Readable::All, None) => None,
        };
        if query.limit == 0 {
            return Ok(UsagePage::default());
        }

        let since_ms = query.since_ms;
        let until_ms = query.until_ms;
        let before = query.before;
        let keep_from_ms = query.keep_from_ms;
        let limit = query.limit;
        let fetch_limit = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<UsagePage, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = read_state_head(&tx, ctx_bg.schema()).await?;

            let owner_lookups: Option<Vec<Vec<u8>>> = match &allowed_principals {
                Some(principals) => {
                    let mut out = Vec::with_capacity(principals.len() * head.live_epochs.len());
                    for &ep in &head.live_epochs {
                        let lk = ctx_bg.epoch_lookup_key(ep)?;
                        for p in principals {
                            out.push(lookup_value(&lk, LookupDomain::Owner, p.as_bytes()));
                        }
                    }
                    Some(out)
                }
                None => None,
            };

            let rows = match &owner_lookups {
                Some(owners) => tx
                    .query(
                        &format!(
                            "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                    wrapped_key, sealed_mirror, sealed_record \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND at_ms OPERATOR(pg_catalog.>=) $2 \
                               AND ($3::bigint IS NULL OR at_ms OPERATOR(pg_catalog.>=) $3) \
                               AND ($4::bigint IS NULL OR at_ms OPERATOR(pg_catalog.<) $4) \
                               AND ($5::bigint IS NULL OR seq OPERATOR(pg_catalog.<) $5) \
                             ORDER BY seq DESC \
                             LIMIT $6"
                        ),
                        &[
                            owners,
                            &keep_from_ms,
                            &since_ms,
                            &until_ms,
                            &before,
                            &fetch_limit,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?,
                None => tx
                    .query(
                        &format!(
                            "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                                    wrapped_key, sealed_mirror, sealed_record \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE at_ms OPERATOR(pg_catalog.>=) $1 \
                               AND ($2::bigint IS NULL OR at_ms OPERATOR(pg_catalog.>=) $2) \
                               AND ($3::bigint IS NULL OR at_ms OPERATOR(pg_catalog.<) $3) \
                               AND ($4::bigint IS NULL OR seq OPERATOR(pg_catalog.<) $4) \
                             ORDER BY seq DESC \
                             LIMIT $5"
                        ),
                        &[&keep_from_ms, &since_ms, &until_ms, &before, &fetch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?,
            };

            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let (seq, val) = open_verified_usage_row(&ctx_bg, &r)?;
                if let Some(allowed) = &allowed_principals {
                    let p = text(&val, "principal");
                    if !p.is_some_and(|p| allowed.iter().any(|a| a == p)) {
                        return Err(StoreError::Corrupt(
                            "usage_events row principal disagreed with owner_lookup".to_owned(),
                        ));
                    }
                }
                out.push((seq, val));
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;

            let more = out.len() > limit;
            out.truncate(limit);
            Ok(UsagePage { rows: out, more })
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn dropped(&self, keep_from_ms: i64) -> StateResult<u64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<u64, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let rows = tx
                .query(
                    &format!(
                        "SELECT minute_ms, epoch, wrapped_key, sealed_mirror \
                         FROM {s}.{DROPS_TABLE} \
                         WHERE minute_ms OPERATOR(pg_catalog.+) $2 OPERATOR(pg_catalog.>) $1 \
                         ORDER BY minute_ms ASC"
                    ),
                    &[&keep_from_ms, &MINUTE_MS],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut total = 0_u64;
            for r in rows {
                let (_, count) = open_verified_drop_row(&ctx_bg, &r)?;
                total = total.saturating_add(u64::try_from(count).unwrap_or(0));
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(total)
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn purge(&self, keep_from_ms: i64) -> StateResult<u64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ctx_bg = self.ctx.clone();
        let res: Result<u64, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let removed = purge_in_tx(&tx, &ctx_bg, keep_from_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(removed)
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
