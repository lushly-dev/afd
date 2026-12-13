//! Row sealing, mirror verification, event-head management, and reader-scoped query helpers
//! shared by [`super::events::PgEventLog`].

use std::collections::HashMap;
use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::state::{JournalEntryView, LineError, Projection, StateError, event_readable};
use umbel_store::{ReaderFilter, StoreError};

use crate::error::map_pg_error;
use crate::mirrors::composite_row_pk;
use crate::seal::{EpochKey, LookupDomain, LookupKey, PaddingBucket, encode_hex, lookup_value};
use crate::tx::{TxAccess, begin_read_tx};

use super::mirrors::{EventHeadMirror, EventMirror, JournalMirror};
use super::{
    PgStateContext, StateHeadRow, key_share_state_head, open_state_mirror, open_state_value,
    read_state_head, seal_state_row,
};

pub(super) const STORE: &str = "events";
pub(super) const JOURNAL_TABLE: &str = "journal";
pub(super) const EVENTS_TABLE: &str = "events";
pub(super) const HEADS_TABLE: &str = "event_heads";
pub(super) const OPEN_EVENT_MARKER: &[u8] = b"open";

pub(super) fn map_line_error(space: &str, seq: u64, error: LineError) -> StateError {
    let message = match &error {
        LineError::Damaged(why) => format!("event {space}#{seq} {why}"),
        LineError::UpgradeRequired(why) | LineError::MigrationRequired(why) => {
            format!("event {space}#{seq}: {why}")
        }
    };
    error.into_state(STORE, message)
}

pub(super) fn compute_access_lookups(lk: &LookupKey, access: Option<&[String]>) -> Vec<Vec<u8>> {
    match access {
        None => vec![lookup_value(lk, LookupDomain::OpenEvent, OPEN_EVENT_MARKER)],
        Some(tokens) => tokens
            .iter()
            .map(|t| lookup_value(lk, LookupDomain::AccessToken, t.as_bytes()))
            .collect(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_sealed_event_tx(
    tx: &Transaction<'_>,
    s: &str,
    ek: &EpochKey,
    lk: &LookupKey,
    epoch: u64,
    epoch_i64: i64,
    space: &str,
    space_lookup: &[u8],
    seq: u64,
    journal_seq: u64,
    trace_id: Option<&str>,
    at_ms: i64,
    access_tokens: Option<Vec<String>>,
    event_bytes: &[u8],
) -> Result<(), StoreError> {
    let seq_i64 = i64::try_from(seq).map_err(|_| StoreError::invalid("event seq exceeds i64"))?;
    let jseq_i64 =
        i64::try_from(journal_seq).map_err(|_| StoreError::invalid("journal seq exceeds i64"))?;
    let access_lookups = compute_access_lookups(lk, access_tokens.as_deref());
    let row_pk = composite_row_pk(&[space_lookup, &seq.to_be_bytes()]);
    let row_id = format!("{space}:{seq}");
    let mirror = EventMirror {
        space: space.to_owned(),
        space_lookup: encode_hex(space_lookup),
        seq,
        journal_seq,
        trace_id: trace_id.map(ToOwned::to_owned),
        at_ms,
        access_tokens,
        access_lookups: access_lookups.iter().map(|b| encode_hex(b)).collect(),
    };
    let (wk, sm, se) = seal_state_row(
        ek,
        epoch,
        EVENTS_TABLE,
        &row_pk,
        &row_id,
        "sealed_event",
        &mirror,
        event_bytes,
        PaddingBucket::Content,
    )?;
    let trace_opt: Option<&str> = trace_id;
    let inserted = tx
        .execute(
            &format!(
                "INSERT INTO {s}.{EVENTS_TABLE} \
                 (space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, wrapped_key, sealed_mirror, sealed_event) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
                 ON CONFLICT (space_lookup, seq) DO NOTHING"
            ),
            &[
                &space_lookup,
                &seq_i64,
                &jseq_i64,
                &epoch_i64,
                &trace_opt,
                &at_ms,
                &access_lookups,
                &wk,
                &sm,
                &se,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if inserted != 1 {
        return Err(StoreError::Conflict {
            current: Some(format!("event {space}#{seq} already exists")),
        });
    }
    Ok(())
}

pub(super) async fn read_event_head_for_update(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    head: &StateHeadRow,
    space: &str,
) -> Result<Option<(u64, u64)>, StoreError> {
    let s = ctx.schema().as_str();
    let mut lookups = Vec::with_capacity(head.live_epochs.len());
    for &ep in &head.live_epochs {
        let lk = ctx.epoch_lookup_key(ep)?;
        lookups.push(lookup_value(&lk, LookupDomain::Space, space.as_bytes()));
    }
    let rows = tx
        .query(
            &format!(
                "SELECT space_lookup, epoch, last_event_seq, last_journal_seq, wrapped_key, \
                        sealed_mirror, updated_at \
                 FROM {s}.{HEADS_TABLE} \
                 WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                 ORDER BY epoch DESC \
                 FOR UPDATE"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(r) = rows.first() else {
        return Ok(None);
    };
    let (ev_seq, j_seq) = verify_event_head_row(ctx, space, r)?;
    Ok(Some((ev_seq, j_seq)))
}

pub(super) fn verify_event_head_row(
    ctx: &PgStateContext,
    expected_space: &str,
    r: &tokio_postgres::Row,
) -> Result<(u64, u64), StoreError> {
    let sl: Vec<u8> = r.get(0);
    let ep = u64::try_from(r.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative event_head epoch".to_owned()))?;
    let last_ev = u64::try_from(r.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative last_event_seq".to_owned()))?;
    let last_j = u64::try_from(r.get::<_, i64>(3))
        .map_err(|_| StoreError::Corrupt("negative last_journal_seq".to_owned()))?;
    let wk: Vec<u8> = r.get(4);
    let sm: Vec<u8> = r.get(5);
    let upd: i64 = r.get(6);
    let row_pk = encode_hex(&sl);
    let (_dk, mirror) =
        open_state_mirror::<EventHeadMirror>(ctx, ep, HEADS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(&sl, last_ev, last_j, upd)?;
    if mirror.space != expected_space {
        return Err(StoreError::Corrupt(
            "event_heads mirror space mismatch".to_owned(),
        ));
    }
    Ok((last_ev, last_j))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn upsert_event_head_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    head: &StateHeadRow,
    ek: &EpochKey,
    epoch: u64,
    epoch_i64: i64,
    space: &str,
    space_lookup: &[u8],
    last_event_seq: u64,
    last_journal_seq: u64,
    updated_at: i64,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let mut old_lookups = Vec::new();
    for &ep in &head.live_epochs {
        if ep != epoch {
            let lk = ctx.epoch_lookup_key(ep)?;
            old_lookups.push(lookup_value(&lk, LookupDomain::Space, space.as_bytes()));
        }
    }
    if !old_lookups.is_empty() {
        tx.execute(
            &format!(
                "DELETE FROM {s}.{HEADS_TABLE} WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&old_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    let ev_i64 =
        i64::try_from(last_event_seq).map_err(|_| StoreError::invalid("event seq exceeds i64"))?;
    let j_i64 = i64::try_from(last_journal_seq)
        .map_err(|_| StoreError::invalid("journal seq exceeds i64"))?;
    let row_pk = encode_hex(space_lookup);
    let mirror = EventHeadMirror {
        space: space.to_owned(),
        space_lookup: row_pk.clone(),
        last_event_seq,
        last_journal_seq,
        updated_at,
    };
    let (wk, sm, _) = seal_state_row(
        ek,
        epoch,
        HEADS_TABLE,
        &row_pk,
        space,
        "sealed_mirror",
        &mirror,
        b"",
        PaddingBucket::Identifier,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.{HEADS_TABLE} \
             (space_lookup, epoch, last_event_seq, last_journal_seq, wrapped_key, sealed_mirror, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) \
             ON CONFLICT (space_lookup) DO UPDATE SET \
                 epoch = EXCLUDED.epoch, \
                 last_event_seq = EXCLUDED.last_event_seq, \
                 last_journal_seq = EXCLUDED.last_journal_seq, \
                 wrapped_key = EXCLUDED.wrapped_key, \
                 sealed_mirror = EXCLUDED.sealed_mirror, \
                 updated_at = EXCLUDED.updated_at"
        ),
        &[
            &space_lookup,
            &epoch_i64,
            &ev_i64,
            &j_i64,
            &wk,
            &sm,
            &updated_at,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(super) fn open_verified_event_row(
    ctx: &PgStateContext,
    expected_space: &str,
    row: &tokio_postgres::Row,
    expected_reader: Option<&ReaderFilter>,
) -> Result<(u64, Vec<u8>), StoreError> {
    let sl: Vec<u8> = row.get(0);
    let seq = u64::try_from(row.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
    let jseq = u64::try_from(row.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
    let ep = u64::try_from(row.get::<_, i64>(3))
        .map_err(|_| StoreError::Corrupt("negative event epoch".to_owned()))?;
    let trace_id: Option<String> = row.get(4);
    let at_ms: i64 = row.get(5);
    let access: Vec<Vec<u8>> = row.get(6);
    let wk: Vec<u8> = row.get(7);
    let sm: Vec<u8> = row.get(8);
    let se: Vec<u8> = row.get(9);

    let row_pk = composite_row_pk(&[&sl, &seq.to_be_bytes()]);
    let (dk, mirror) = open_state_mirror::<EventMirror>(ctx, ep, EVENTS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(&sl, seq, jseq, trace_id.as_deref(), at_ms, &access)?;
    if mirror.space != expected_space {
        return Err(StoreError::Corrupt(
            "event mirror space mismatch".to_owned(),
        ));
    }
    if let Some(reader) = expected_reader
        && !event_readable(reader, mirror.access_tokens.as_deref())
    {
        return Err(StoreError::Corrupt(
            "event row admitted by RLS does not match mirror access_tokens".to_owned(),
        ));
    }
    let row_id = format!("{expected_space}:{seq}");
    let raw = open_state_value(&dk, EVENTS_TABLE, &row_id, "sealed_event", &se)?;
    Ok((seq, raw))
}

pub(super) fn verify_event_mirror_only(
    ctx: &PgStateContext,
    expected_space: &str,
    row: &tokio_postgres::Row,
    expected_reader: &ReaderFilter,
) -> Result<u64, StoreError> {
    let sl: Vec<u8> = row.get(0);
    let seq = u64::try_from(row.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
    let jseq = u64::try_from(row.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
    let ep = u64::try_from(row.get::<_, i64>(3))
        .map_err(|_| StoreError::Corrupt("negative event epoch".to_owned()))?;
    let trace_id: Option<String> = row.get(4);
    let at_ms: i64 = row.get(5);
    let access: Vec<Vec<u8>> = row.get(6);
    let wk: Vec<u8> = row.get(7);
    let sm: Vec<u8> = row.get(8);

    let row_pk = composite_row_pk(&[&sl, &seq.to_be_bytes()]);
    let (_dk, mirror) = open_state_mirror::<EventMirror>(ctx, ep, EVENTS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(&sl, seq, jseq, trace_id.as_deref(), at_ms, &access)?;
    if mirror.space != expected_space {
        return Err(StoreError::Corrupt(
            "event mirror space mismatch".to_owned(),
        ));
    }
    if !event_readable(expected_reader, mirror.access_tokens.as_deref()) {
        return Err(StoreError::Corrupt(
            "event row admitted by RLS does not match mirror access_tokens".to_owned(),
        ));
    }
    Ok(seq)
}

pub(super) async fn read_live_epochs_for_rls(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
) -> Result<Vec<u64>, StoreError> {
    let tx = begin_read_tx(client, &TxAccess::Derivation, true).await?;
    let head = read_state_head(&tx, ctx.schema()).await?;
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(head.live_epochs)
}

/// Query the highest event `seq <= upto` readable by `reader_lookups` in `space`, binding the
/// `access &&` predicate explicitly alongside forced RLS (sections 4.5 and 5.3).
pub(super) async fn query_last_readable_seq(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    space: &str,
    space_lookups: &[Vec<u8>],
    reader_lookups: &[Vec<u8>],
    upto: u64,
    reader: &ReaderFilter,
) -> Result<u64, StoreError> {
    if upto == 0 {
        return Ok(0);
    }
    let s = ctx.schema().as_str();
    let upto_i64 = i64::try_from(upto).unwrap_or(i64::MAX);
    let row = tx
        .query_opt(
            &format!(
                "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, \
                        wrapped_key, sealed_mirror \
                 FROM {s}.{EVENTS_TABLE} \
                 WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND seq OPERATOR(pg_catalog.<=) $2 \
                   AND access OPERATOR(pg_catalog.&&) $3 \
                 ORDER BY seq DESC \
                 LIMIT 1"
            ),
            &[&space_lookups, &upto_i64, &reader_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        Some(r) => verify_event_mirror_only(ctx, space, &r, reader),
        None => Ok(0),
    }
}

/// Result of checking shared journal readability and per-space event-stream consistency inside a
/// single PostgreSQL `REPEATABLE READ READ ONLY` snapshot (used by `workspace-doctor` so ordinary
/// concurrent appends cannot cause false-positive consistency errors).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventConsistencyReport {
    /// Number of retained journal entries verified in the snapshot.
    pub journal_entries: u64,
    /// Total verified events across all checked spaces.
    pub total_events: u64,
    /// Failure message for `journal.readable`, if any.
    pub journal_error: Option<String>,
    /// Failure message for `events.consistent`, if any (only set when `journal_error` is `None`).
    pub events_error: Option<String>,
}

const SNAPSHOT_PAGE: i64 = 500;

/// Inspect `<state>.journal`, `<state>.event_heads`, and `<state>.events` for `spaces` from one
/// consistent `REPEATABLE READ READ ONLY` MVCC snapshot.
pub(super) fn verify_consistency_snapshot(
    ctx: &PgStateContext,
    projection: &Arc<dyn Projection>,
    spaces: Option<&[String]>,
    validate_journal: impl Fn(Box<dyn JournalEntryView>) -> Result<(), String> + Send + 'static,
) -> Result<EventConsistencyReport, StoreError> {
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    let proj = Arc::clone(projection);
    let spaces_owned: Option<Vec<String>> = spaces.map(<[String]>::to_vec);

    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
        let head = read_state_head(&tx, ctx_bg.schema()).await?;

        let mut journal_entries = 0_u64;
        let mut first_jseq: Option<u64> = None;
        let mut last_jseq = 0_u64;
        let mut expected_space_jseqs: HashMap<String, Vec<u64>> = HashMap::new();
        let mut j_cursor = 0_u64;

        loop {
            let cur_i64 = i64::try_from(j_cursor).unwrap_or(i64::MAX);
            let rows = tx
                .query(
                    &format!(
                        "SELECT seq, epoch, trace_id, at_ms, \
                                wrapped_key, sealed_mirror, sealed_line \
                         FROM {s}.{JOURNAL_TABLE} \
                         WHERE seq OPERATOR(pg_catalog.>) $1 \
                         ORDER BY seq ASC \
                         LIMIT $2"
                    ),
                    &[&cur_i64, &SNAPSHOT_PAGE],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            let fetched = rows.len();
            for r in rows {
                let seq = u64::try_from(r.get::<_, i64>(0))
                    .map_err(|_| StoreError::Corrupt("negative journal seq".to_owned()))?;
                let ep = u64::try_from(r.get::<_, i64>(1))
                    .map_err(|_| StoreError::Corrupt("negative journal epoch".to_owned()))?;
                let trace_id: Option<String> = r.get(2);
                let at_ms: i64 = r.get(3);
                let wk: Vec<u8> = r.get(4);
                let sm: Vec<u8> = r.get(5);
                let sl: Vec<u8> = r.get(6);
                let row_pk = seq.to_string();
                let (dk, mirror) = match open_state_mirror::<JournalMirror>(
                    &ctx_bg,
                    ep,
                    JOURNAL_TABLE,
                    &row_pk,
                    &wk,
                    &sm,
                ) {
                    Ok(v) => v,
                    Err(err) => {
                        let _ = tx.commit().await;
                        return Ok(EventConsistencyReport {
                            journal_entries,
                            total_events: 0,
                            journal_error: Some(err.to_string()),
                            events_error: None,
                        });
                    }
                };
                if let Err(err) = mirror.verify(seq, trace_id.as_deref(), at_ms) {
                    let _ = tx.commit().await;
                    return Ok(EventConsistencyReport {
                        journal_entries,
                        total_events: 0,
                        journal_error: Some(err.to_string()),
                        events_error: None,
                    });
                }
                let line = match open_state_value(&dk, JOURNAL_TABLE, &row_pk, "sealed_line", &sl) {
                    Ok(v) => v,
                    Err(err) => {
                        let _ = tx.commit().await;
                        return Ok(EventConsistencyReport {
                            journal_entries,
                            total_events: 0,
                            journal_error: Some(err.to_string()),
                            events_error: None,
                        });
                    }
                };
                let view = match proj.entry(&line) {
                    Ok(v) => v,
                    Err(why) => {
                        let _ = tx.commit().await;
                        return Ok(EventConsistencyReport {
                            journal_entries,
                            total_events: 0,
                            journal_error: Some(format!("journal seq {seq}: {why}")),
                            events_error: None,
                        });
                    }
                };
                let view_seq = view.seq();
                if view_seq <= last_jseq {
                    let _ = tx.commit().await;
                    return Ok(EventConsistencyReport {
                        journal_entries,
                        total_events: 0,
                        journal_error: Some(format!(
                            "non-monotonic shared journal seq {view_seq} after {last_jseq}"
                        )),
                        events_error: None,
                    });
                }
                let view_space = view.space();
                if let Err(msg) = validate_journal(view) {
                    let _ = tx.commit().await;
                    return Ok(EventConsistencyReport {
                        journal_entries,
                        total_events: 0,
                        journal_error: Some(msg),
                        events_error: None,
                    });
                }
                if first_jseq.is_none() {
                    first_jseq = Some(view_seq);
                }
                if let Some(sp) = view_space {
                    expected_space_jseqs.entry(sp).or_default().push(view_seq);
                }
                last_jseq = view_seq;
                j_cursor = seq;
                journal_entries += 1;
            }
            if i64::try_from(fetched).unwrap_or(0) < SNAPSHOT_PAGE {
                break;
            }
        }

        let mut total_events = 0_u64;
        let mut events_error: Option<String> = None;
        if let Some(ref spaces_list) = spaces_owned {
            'spaces: for sp in spaces_list {
                let mut lookups = Vec::with_capacity(head.live_epochs.len());
                for &ep in &head.live_epochs {
                    let lk = match ctx_bg.epoch_lookup_key(ep) {
                        Ok(lk) => lk,
                        Err(err) => {
                            events_error = Some(format!(
                                "shared event stream `{sp}` epoch {ep} lookup key cannot be loaded: {err}"
                            ));
                            break 'spaces;
                        }
                    };
                    lookups.push(lookup_value(&lk, LookupDomain::Space, sp.as_bytes()));
                }
                let tail_row = match tx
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
                    .map_err(|e| map_pg_error(&e))
                {
                    Ok(row) => row,
                    Err(err) => {
                        events_error = Some(format!(
                            "shared event stream `{sp}` tail cannot be read: {err}"
                        ));
                        break 'spaces;
                    }
                };
                let (tail_seq, tail_jseq) = match tail_row {
                    None => (0_u64, 0_u64),
                    Some(r) => match verify_event_head_row(&ctx_bg, sp, &r) {
                        Ok(pair) => pair,
                        Err(err) => {
                            events_error = Some(format!(
                                "shared event stream `{sp}` tail cannot be read: {err}"
                            ));
                            break 'spaces;
                        }
                    },
                };

                let mut prev_seq = 0_u64;
                let mut prev_jseq = 0_u64;
                let mut ev_cursor = 0_u64;
                let mut observed_retained_jseqs = Vec::new();
                while ev_cursor < tail_seq {
                    let after_i64 = i64::try_from(ev_cursor).unwrap_or(i64::MAX);
                    let upto_i64 = i64::try_from(tail_seq).unwrap_or(i64::MAX);
                    let ev_rows = match tx
                        .query(
                            &format!(
                                "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, \
                                        access, wrapped_key, sealed_mirror, sealed_event \
                                 FROM {s}.{EVENTS_TABLE} \
                                 WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND seq OPERATOR(pg_catalog.>) $2 \
                                   AND seq OPERATOR(pg_catalog.<=) $3 \
                                 ORDER BY seq ASC \
                                 LIMIT 256"
                            ),
                            &[&lookups, &after_i64, &upto_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))
                    {
                        Ok(rows) => rows,
                        Err(err) => {
                            events_error = Some(format!(
                                "shared event stream `{sp}` cannot be read: {err}"
                            ));
                            break 'spaces;
                        }
                    };
                    if ev_rows.is_empty() {
                        break;
                    }
                    for r in &ev_rows {
                        let (row_seq, raw) = match open_verified_event_row(&ctx_bg, sp, r, None) {
                            Ok(v) => v,
                            Err(err) => {
                                events_error = Some(format!(
                                    "shared event stream `{sp}` cannot be read: {err}"
                                ));
                                break 'spaces;
                            }
                        };
                        let ev = match proj.event(&raw) {
                            Ok(v) => v,
                            Err(err) => {
                                events_error = Some(format!(
                                    "shared event stream `{sp}` cannot be read: {}",
                                    map_line_error(sp, row_seq, err)
                                ));
                                break 'spaces;
                            }
                        };
                        let ev_seq = ev.seq();
                        let ev_jseq = ev.journal_seq();
                        if ev_seq != prev_seq + 1 || ev_jseq <= prev_jseq {
                            events_error = Some(format!(
                                "shared event stream `{sp}` is inconsistent at seq {ev_seq} (journal_seq {ev_jseq} after {prev_jseq})"
                            ));
                            break 'spaces;
                        }
                        if first_jseq.is_some_and(|first| ev_jseq >= first) {
                            observed_retained_jseqs.push(ev_jseq);
                        }
                        prev_seq = ev_seq;
                        prev_jseq = ev_jseq;
                        total_events += 1;
                    }
                    ev_cursor = prev_seq;
                }
                if prev_seq != tail_seq || prev_jseq != tail_jseq {
                    events_error = Some(format!(
                        "shared event stream `{sp}` ends at (seq {prev_seq}, journal_seq {prev_jseq}) but head records (seq {tail_seq}, journal_seq {tail_jseq})"
                    ));
                    break 'spaces;
                }
                let expected_retained = expected_space_jseqs
                    .get(sp.as_str())
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                if observed_retained_jseqs.as_slice() != expected_retained {
                    events_error = Some(format!(
                        "shared event stream `{sp}` projected {} retained journal entries vs {} expected from shared journal",
                        observed_retained_jseqs.len(),
                        expected_retained.len()
                    ));
                    break 'spaces;
                }
            }
        }

        if events_error.is_some() {
            let _ = tx.rollback().await;
        } else {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
        }
        Ok(EventConsistencyReport {
            journal_entries,
            total_events,
            journal_error: None,
            events_error,
        })
    })
}

/// Serialize event-stream writes and rebuilds for a single space without blocking unrelated
/// spaces. Lock ordering across the crate: `lock_space_events_op(sp)` (sorted by space name when
/// acquiring multiple) ALWAYS precedes `<state>.head` locks (`FOR NO KEY UPDATE` for journal
/// writers, `FOR KEY SHARE` for `rebuild` Phase 2 so epoch retirement via `FOR UPDATE` cannot drop
/// `current_epoch` underneath a rebuild while unrelated-space `FOR NO KEY UPDATE` appends remain
/// completely unblocked).
pub(super) async fn lock_space_events_op(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    space: &str,
) -> Result<(), StoreError> {
    let (k1, k2) = ctx.secret_advisory_lock_key("events-space", space)?;
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Scan `<state>.event_heads` and physical `<state>.events` rows in one `REPEATABLE READ`
/// transaction, verify that every physical event space has an agreeing `event_heads` row on BOTH
/// `(last_event_seq, last_journal_seq)` (and vice versa) with zero orphaned rows outside any head,
/// and return `(sorted_spaces, total_rows)`.
pub(super) fn snapshot_spaces_and_verify_heads_impl(
    ctx: &PgStateContext,
) -> Result<(Vec<String>, usize), StoreError> {
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();

    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;

        let mut head_tails: std::collections::BTreeMap<String, (u64, u64)> =
            std::collections::BTreeMap::new();
        let head_rows = tx
            .query(
                &format!(
                    "SELECT space_lookup, epoch, last_event_seq, last_journal_seq, \
                            wrapped_key, sealed_mirror, updated_at \
                     FROM {s}.{HEADS_TABLE}"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in head_rows {
            let sl: Vec<u8> = r.get(0);
            let ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative event_head epoch".to_owned()))?;
            let last_ev = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative last_event_seq".to_owned()))?;
            let last_j = u64::try_from(r.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative last_journal_seq".to_owned()))?;
            let wk: Vec<u8> = r.get(4);
            let sm: Vec<u8> = r.get(5);
            let upd: i64 = r.get(6);
            let row_pk = encode_hex(&sl);
            let (_dk, mirror) =
                open_state_mirror::<EventHeadMirror>(&ctx_bg, ep, HEADS_TABLE, &row_pk, &wk, &sm)?;
            mirror.verify(&sl, last_ev, last_j, upd)?;
            match head_tails.get_mut(&mirror.space) {
                Some((prev_ev, prev_j)) => {
                    if *prev_ev == last_ev && *prev_j != last_j {
                        return Err(StoreError::Corrupt(format!(
                            "@state event_heads has conflicting journal_seq for space `{}` at seq {last_ev}: {prev_j} vs {last_j}",
                            mirror.space
                        )));
                    }
                    if last_ev > *prev_ev {
                        *prev_ev = last_ev;
                        *prev_j = last_j;
                    }
                }
                None => {
                    head_tails.insert(mirror.space, (last_ev, last_j));
                }
            }
        }

        // Summarize physical rows independently of `event_heads` so orphaned events without a
        // matching head, past a head, or disagreeing on `last_journal_seq` can never be hidden.
        let mut phys_map: std::collections::BTreeMap<String, (u64, u64, u64)> =
            std::collections::BTreeMap::new();
        let mut total_phys_rows: u64 = 0;
        let ev_rows = tx
            .query(
                &format!(
                    "SELECT d.space_lookup, d.seq, d.journal_seq, d.epoch, d.trace_id, d.at_ms, \
                            d.access, d.wrapped_key, d.sealed_mirror, g.row_count \
                     FROM ( \
                         SELECT DISTINCT ON (space_lookup) \
                                space_lookup, seq, journal_seq, epoch, trace_id, at_ms, \
                                access, wrapped_key, sealed_mirror \
                         FROM {s}.{EVENTS_TABLE} \
                         ORDER BY space_lookup, seq DESC \
                     ) d \
                     JOIN ( \
                         SELECT space_lookup, pg_catalog.count(*)::bigint AS row_count \
                         FROM {s}.{EVENTS_TABLE} \
                         GROUP BY space_lookup \
                     ) g ON g.space_lookup OPERATOR(pg_catalog.=) d.space_lookup"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in ev_rows {
            let sl: Vec<u8> = r.get(0);
            let seq = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
            let jseq = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative journal_seq".to_owned()))?;
            let ep = u64::try_from(r.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative event epoch".to_owned()))?;
            let trace_id: Option<String> = r.get(4);
            let at_ms: i64 = r.get(5);
            let access: Vec<Vec<u8>> = r.get(6);
            let wk: Vec<u8> = r.get(7);
            let sm: Vec<u8> = r.get(8);
            let row_count = u64::try_from(r.get::<_, i64>(9))
                .map_err(|_| StoreError::Corrupt("negative event row count".to_owned()))?;
            let row_pk = composite_row_pk(&[&sl, &seq.to_be_bytes()]);
            let (_dk, mirror) =
                open_state_mirror::<EventMirror>(&ctx_bg, ep, EVENTS_TABLE, &row_pk, &wk, &sm)?;
            mirror.verify(&sl, seq, jseq, trace_id.as_deref(), at_ms, &access)?;
            match phys_map.get_mut(&mirror.space) {
                Some((max_seq, tail_jseq, count)) => {
                    if seq == *max_seq && jseq != *tail_jseq {
                        return Err(StoreError::Corrupt(format!(
                            "@state events has conflicting journal_seq for space `{}` at seq {seq}: {tail_jseq} vs {jseq}",
                            mirror.space
                        )));
                    }
                    if seq > *max_seq {
                        *max_seq = seq;
                        *tail_jseq = jseq;
                    }
                    *count = count.saturating_add(row_count);
                }
                None => {
                    phys_map.insert(mirror.space, (seq, jseq, row_count));
                }
            }
            total_phys_rows = total_phys_rows.saturating_add(row_count);
        }

        for (space, &(max_seq, tail_jseq, row_count)) in &phys_map {
            let head_pair = head_tails.get(space).copied();
            if row_count > 0 && (max_seq == 0 || head_pair != Some((max_seq, tail_jseq))) {
                return Err(StoreError::Corrupt(format!(
                    "@state event_heads disagrees with physical events for space `{space}`: head={head_pair:?}, physical tail=({max_seq}, {tail_jseq}) ({row_count} rows)"
                )));
            }
        }
        for (space, &(head_ev, head_j)) in &head_tails {
            if head_ev > 0 || head_j > 0 {
                let phys_pair = phys_map.get(space).map(|(m, j, _)| (*m, *j));
                if phys_pair != Some((head_ev, head_j)) {
                    return Err(StoreError::Corrupt(format!(
                        "@state event_heads for space `{space}` records tail ({head_ev}, {head_j}) but physical events tail is {phys_pair:?}"
                    )));
                }
            }
        }

        let mut spaces = std::collections::BTreeSet::new();
        spaces.extend(head_tails.into_keys());
        spaces.extend(phys_map.into_keys());
        let total = usize::try_from(total_phys_rows)
            .map_err(|_| StoreError::Corrupt("physical event row count exceeds usize".to_owned()))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((spaces.into_iter().collect(), total))
    })
}

/// Two-phase non-blocking `EventLog::rebuild` implementation (D209):
/// 1. Phase 1 opens a `REPEATABLE READ READ ONLY` snapshot (zero locks on `<state>.head` or any
///    space) and reads the journal in `FETCH 256` cursor batches (keeping DB result buffers small
///    while collecting decoded entries belonging to `target_spaces`), validating every journal
///    entry up front.
/// 2. Phase 2 acquires per-space advisory locks ONLY for `target_spaces` in canonical sorted order
///    plus `<state>.head FOR KEY SHARE` (fencing epoch retirement's `FOR UPDATE` while staying
///    compatible with `FOR NO KEY UPDATE` journal appends on unrelated spaces), reads any delta
///    journal rows committed after Phase 1's snapshot, verifies preserved pre-retention prefixes,
///    and atomically replaces the target streams and their `event_heads`.
#[allow(clippy::too_many_lines)]
pub(super) fn rebuild_spaces_impl(
    ctx: &PgStateContext,
    projection: &Arc<dyn Projection>,
    target_spaces: &[String],
    #[cfg(feature = "testkit")] after_scan_hook: Option<&Arc<dyn Fn() + Send + Sync>>,
    #[cfg(feature = "testkit")] after_phase2_lock_hook: Option<&Arc<dyn Fn() + Send + Sync>>,
) -> Result<Vec<u64>, StoreError> {
    use crate::keyservice::now_ms;
    use crate::tx::{TxMode, begin_write_tx};

    use super::{effective_now_tx, pk_hex};

    let target_owned = target_spaces.to_vec();
    let proj = Arc::clone(projection);
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    #[cfg(feature = "testkit")]
    let hook = after_scan_hook.cloned();
    #[cfg(feature = "testkit")]
    let phase2_hook = after_phase2_lock_hook.cloned();

    ctx.pool().runtime().block_on(async move {
        let mut sorted_unique: Vec<String> = target_owned.clone();
        sorted_unique.sort();
        sorted_unique.dedup();
        let target_set: std::collections::BTreeSet<&str> =
            sorted_unique.iter().map(String::as_str).collect();

        struct DecodedJournalRow {
            seq: u64,
            trace_id: Option<String>,
            at_ms: i64,
            entry_space: Option<String>,
            line: Vec<u8>,
        }

        let decode_journal_row = |r: &tokio_postgres::Row| -> Result<DecodedJournalRow, StoreError> {
            let seq = u64::try_from(r.get::<_, i64>(0))
                .map_err(|_| StoreError::Corrupt("negative journal seq".to_owned()))?;
            let ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative journal epoch".to_owned()))?;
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
            let line = open_state_value(&dk, JOURNAL_TABLE, &row_pk, "sealed_line", &sl)?;
            let view = proj
                .entry(&line)
                .map_err(|why| StoreError::Corrupt(format!("journal seq {seq}: {why}")))?;
            let entry_space = view.space();
            if mirror.space != entry_space {
                return Err(StoreError::Corrupt(format!(
                    "journal seq {seq} mirror space {:?} disagrees with projected space {:?}",
                    mirror.space, entry_space
                )));
            }
            Ok(DecodedJournalRow {
                seq,
                trace_id,
                at_ms,
                entry_space,
                line,
            })
        };

        // ---- Phase 1: Read-only bounded cursor scan (zero write locks) ----
        let mut entries: Vec<DecodedJournalRow> = Vec::new();
        let snapshot_jseq: u64;
        {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let snap_head = read_state_head(&tx, ctx_bg.schema()).await?;
            snapshot_jseq = snap_head.journal_seq;
            let snap_jseq_i64 = i64::try_from(snapshot_jseq)
                .map_err(|_| StoreError::Corrupt("journal_seq exceeds i64".to_owned()))?;
            tx.execute(
                &format!(
                    "DECLARE rb_j_cur NO SCROLL CURSOR FOR \
                     SELECT seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line \
                     FROM {s}.{JOURNAL_TABLE} \
                     WHERE seq OPERATOR(pg_catalog.<=) $1 \
                     ORDER BY seq ASC"
                ),
                &[&snap_jseq_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            loop {
                let rows = tx
                    .query("FETCH 256 FROM rb_j_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if rows.is_empty() {
                    break;
                }
                for r in &rows {
                    let row_data = decode_journal_row(r)?;
                    if row_data
                        .entry_space
                        .as_deref()
                        .is_some_and(|sp| target_set.contains(sp))
                    {
                        entries.push(row_data);
                    }
                }
            }
            tx.batch_execute("CLOSE rb_j_cur")
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
        }

        #[cfg(feature = "testkit")]
        if let Some(cb) = hook {
            cb();
        }

        // ---- Phase 2: Per-space advisory-locked replacement (`FOR KEY SHARE` on head) ----
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
        for sp in &sorted_unique {
            lock_space_events_op(&tx, &ctx_bg, sp).await?;
        }
        let head = key_share_state_head(&tx, ctx_bg.schema()).await?;
        #[cfg(feature = "testkit")]
        if let Some(cb) = phase2_hook {
            cb();
        }
        let epoch = head.current_epoch;
        let epoch_i64 =
            i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
        let ek = ctx_bg.epoch_key(epoch)?;
        let lk = ctx_bg.epoch_lookup_key(epoch)?;
        let now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms()).await?;

        // Catch up any journal rows committed after Phase 1's snapshot (every append targeting a
        // space in `sorted_unique` either committed before our per-space advisory lock or is
        // waiting on it, so all target-space journal rows are visible here).
        let snap_jseq_i64 = i64::try_from(snapshot_jseq)
            .map_err(|_| StoreError::Corrupt("journal_seq exceeds i64".to_owned()))?;
        let delta_rows = tx
            .query(
                &format!(
                    "SELECT seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line \
                     FROM {s}.{JOURNAL_TABLE} \
                     WHERE seq OPERATOR(pg_catalog.>) $1 \
                     ORDER BY seq ASC"
                ),
                &[&snap_jseq_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in &delta_rows {
            let row_data = decode_journal_row(r)?;
            if row_data
                .entry_space
                .as_deref()
                .is_some_and(|sp| target_set.contains(sp))
            {
                entries.push(row_data);
            }
        }

        let min_jseq_opt: Option<i64> = tx
            .query_one(
                &format!("SELECT pg_catalog.min(seq) FROM {s}.{JOURNAL_TABLE}"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        let prefix_cutoff: u64 = match min_jseq_opt {
            Some(min_s) => u64::try_from(min_s)
                .map_err(|_| StoreError::Corrupt("negative journal min seq".to_owned()))?,
            None if head.journal_seq > 0 => head.journal_seq.saturating_add(1),
            None => 1,
        };
        entries.retain(|row| row.seq >= prefix_cutoff);
        let prefix_cutoff_i64 = i64::try_from(prefix_cutoff)
            .map_err(|_| StoreError::Corrupt("journal prefix cutoff exceeds i64".to_owned()))?;

        // Verify every preserved pre-retention prefix across all target spaces BEFORE replacing.
        let mut space_lookups_map = HashMap::<String, Vec<Vec<u8>>>::new();
        let mut preserved_prefix = HashMap::<String, (u64, u64)>::new();
        for sp in &sorted_unique {
            let mut all_lookups = Vec::with_capacity(head.live_epochs.len());
            for &ep in &head.live_epochs {
                let ep_lk = ctx_bg.epoch_lookup_key(ep)?;
                all_lookups.push(lookup_value(&ep_lk, LookupDomain::Space, sp.as_bytes()));
            }
            let mut prefix_last_seq = 0_u64;
            let mut prefix_last_jseq = 0_u64;
            if prefix_cutoff > 1 {
                let prefix_rows = tx
                    .query(
                        &format!(
                            "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, \
                                    access, wrapped_key, sealed_mirror, sealed_event \
                             FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND journal_seq OPERATOR(pg_catalog.<) $2 \
                             ORDER BY seq ASC"
                        ),
                        &[&all_lookups, &prefix_cutoff_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                for r in &prefix_rows {
                    let (ev_seq, ev_bytes) = open_verified_event_row(&ctx_bg, sp, r, None)?;
                    let ev_jseq = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative event journal_seq".to_owned()))?;
                    let ev_view = proj.event(&ev_bytes).map_err(|e| {
                        let message = format!("preserved prefix {sp}#{ev_seq}: {e}");
                        e.into_store(message)
                    })?;
                    let expected_seq = prefix_last_seq + 1;
                    if ev_seq != expected_seq
                        || ev_view.seq() != ev_seq
                        || ev_view.journal_seq() != ev_jseq
                        || ev_jseq <= prefix_last_jseq
                        || ev_jseq >= prefix_cutoff
                    {
                        return Err(StoreError::Corrupt(format!(
                            "preserved event prefix in `{sp}` is damaged at seq {ev_seq}"
                        )));
                    }
                    prefix_last_seq = ev_seq;
                    prefix_last_jseq = ev_jseq;
                }
                if let Some(suffix_row) = tx
                    .query_opt(
                        &format!(
                            "SELECT seq FROM {s}.{EVENTS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND journal_seq OPERATOR(pg_catalog.>=) $2 \
                             ORDER BY seq ASC LIMIT 1"
                        ),
                        &[&all_lookups, &prefix_cutoff_i64],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                {
                    let first_suffix_seq =
                        u64::try_from(suffix_row.get::<_, i64>(0)).map_err(|_| {
                            StoreError::Corrupt("negative event suffix seq".to_owned())
                        })?;
                    if first_suffix_seq != prefix_last_seq.saturating_add(1) {
                        return Err(StoreError::Corrupt(format!(
                            "preserved event prefix in `{sp}` ends at seq {prefix_last_seq} \
                             but suffix starts at seq {first_suffix_seq} (missing pre-retention events)"
                        )));
                    }
                } else if let Some(eh_row) = tx
                    .query_opt(
                        &format!(
                            "SELECT space_lookup, epoch, last_event_seq, last_journal_seq, \
                                    wrapped_key, sealed_mirror, updated_at \
                             FROM {s}.{HEADS_TABLE} \
                             WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY last_event_seq DESC LIMIT 1"
                        ),
                        &[&all_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                {
                    let eh_sl: Vec<u8> = eh_row.get(0);
                    let eh_ep = u64::try_from(eh_row.get::<_, i64>(1)).map_err(|_| {
                        StoreError::Corrupt("negative event_heads epoch".to_owned())
                    })?;
                    let head_last_seq = u64::try_from(eh_row.get::<_, i64>(2)).map_err(|_| {
                        StoreError::Corrupt("negative event_heads last_event_seq".to_owned())
                    })?;
                    let head_last_jseq = u64::try_from(eh_row.get::<_, i64>(3)).map_err(|_| {
                        StoreError::Corrupt("negative event_heads last_journal_seq".to_owned())
                    })?;
                    let eh_wk: Vec<u8> = eh_row.get(4);
                    let eh_sm: Vec<u8> = eh_row.get(5);
                    let eh_upd: i64 = eh_row.get(6);
                    let (_dk, eh_mirror) = open_state_mirror::<EventHeadMirror>(
                        &ctx_bg,
                        eh_ep,
                        HEADS_TABLE,
                        &pk_hex(&eh_sl),
                        &eh_wk,
                        &eh_sm,
                    )?;
                    eh_mirror.verify(&eh_sl, head_last_seq, head_last_jseq, eh_upd)?;
                    let projected_up_to_head: u64 = if head_last_jseq < prefix_cutoff {
                        0
                    } else {
                        u64::try_from(
                            entries
                                .iter()
                                .filter(|row| {
                                    row.seq <= head_last_jseq
                                        && row.entry_space.as_deref() == Some(sp.as_str())
                                })
                                .count(),
                        )
                        .unwrap_or(u64::MAX)
                    };
                    let expected_prefix_end =
                        head_last_seq.checked_sub(projected_up_to_head).ok_or_else(|| {
                            StoreError::Corrupt(format!(
                                "event_heads for `{sp}` records {head_last_seq} < projected suffix {projected_up_to_head}"
                            ))
                        })?;
                    if prefix_last_seq != expected_prefix_end {
                        return Err(StoreError::Corrupt(format!(
                            "preserved event prefix in `{sp}` ends at seq {prefix_last_seq} \
                             but authenticated event_heads requires {expected_prefix_end} \
                             (head {head_last_seq} minus {projected_up_to_head} retained suffix events)"
                        )));
                    }
                } else if prefix_last_seq > 0 {
                    return Err(StoreError::Corrupt(format!(
                        "preserved event prefix in `{sp}` has {prefix_last_seq} event(s) \
                         but event_heads is missing; prefix-to-suffix boundary cannot be proved"
                    )));
                }
            }
            space_lookups_map.insert(sp.clone(), all_lookups);
            preserved_prefix.insert(sp.clone(), (prefix_last_seq, prefix_last_jseq));
        }

        let mut counts = Vec::with_capacity(target_owned.len());
        let mut rebuilt = HashMap::<String, u64>::new();
        for sp in &target_owned {
            if let Some(&count) = rebuilt.get(sp) {
                counts.push(count);
                continue;
            }
            let all_lookups = &space_lookups_map[sp];
            let (mut ev_seq, mut last_jseq) = preserved_prefix[sp];
            if prefix_cutoff > 1 {
                tx.execute(
                    &format!(
                        "DELETE FROM {s}.{EVENTS_TABLE} \
                         WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND journal_seq OPERATOR(pg_catalog.>=) $2"
                    ),
                    &[all_lookups, &prefix_cutoff_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            } else {
                tx.execute(
                    &format!(
                        "DELETE FROM {s}.{EVENTS_TABLE} \
                         WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[all_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.execute(
                &format!(
                    "DELETE FROM {s}.{HEADS_TABLE} \
                     WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[all_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let cur_sl = lookup_value(&lk, LookupDomain::Space, sp.as_bytes());
            let mut projected = Vec::new();
            for row in &entries {
                if row.entry_space.as_deref() != Some(sp.as_str()) {
                    continue;
                }
                let jseq = row.seq;
                ev_seq += 1;
                last_jseq = jseq;
                let view = proj
                    .entry(&row.line)
                    .map_err(|why| StoreError::Corrupt(format!("journal seq {jseq}: {why}")))?;
                let ev_line = view.event(sp, ev_seq).map_err(|e| {
                    let message = format!("rebuild {sp}#{ev_seq}: {e}");
                    e.into_store(message)
                })?;
                let ev_view = proj.event(ev_line.as_bytes()).map_err(|e| {
                    let message = format!("rebuild {sp}#{ev_seq}: {e}");
                    e.into_store(message)
                })?;
                let access_tokens = ev_view.access().map(|a| a.to_vec());
                projected.push((
                    ev_seq,
                    jseq,
                    row.trace_id.clone(),
                    row.at_ms,
                    access_tokens,
                    ev_line,
                ));
            }
            for (seq_n, jseq, trace_id, at_ms, access_tokens, ev_line) in projected {
                insert_sealed_event_tx(
                    &tx,
                    &s,
                    &ek,
                    &lk,
                    epoch,
                    epoch_i64,
                    sp,
                    &cur_sl,
                    seq_n,
                    jseq,
                    trace_id.as_deref(),
                    at_ms,
                    access_tokens,
                    ev_line.as_bytes(),
                )
                .await?;
            }
            if ev_seq > 0 {
                upsert_event_head_tx(
                    &tx, &ctx_bg, &head, &ek, epoch, epoch_i64, sp, &cur_sl, ev_seq, last_jseq,
                    now,
                )
                .await?;
            }
            rebuilt.insert(sp.clone(), ev_seq);
            counts.push(ev_seq);
        }

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(counts)
    })
}

#[cfg(test)]
mod line_class_tests {
    use super::*;
    use crate::state::map_store_to_state;

    /// A retired or newer line keeps its class on both of the PostgreSQL log's paths, a read
    /// (`map_line_error`) and a rebuild (`LineError::into_store`, then `map_store_to_state`), so
    /// the host tells migrate, upgrade and damage apart by variant (#4872).
    #[test]
    fn a_line_keeps_its_class_through_a_read_and_a_rebuild() {
        let line = |class: &str| match class {
            "migrate" => LineError::MigrationRequired("retired".to_owned()),
            "upgrade" => LineError::UpgradeRequired("newer".to_owned()),
            _ => LineError::Damaged("is not JSON".to_owned()),
        };
        let class = |error: StateError| match error {
            StateError::MigrationRequired { .. } => "migrate",
            StateError::UpgradeRequired { .. } => "upgrade",
            StateError::Corrupt { .. } => "corrupt",
            other => panic!("{other}"),
        };
        for expected in ["migrate", "upgrade", "corrupt"] {
            assert_eq!(class(map_line_error("main", 1, line(expected))), expected);
            let rebuilt = line(expected).into_store("rebuild main#1".to_owned());
            assert_eq!(class(map_store_to_state(STORE, rebuilt)), expected);
        }
    }
}
