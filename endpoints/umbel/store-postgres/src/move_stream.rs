//! Bounded-memory streaming export and atomic move-bound import for PostgreSQL space moves
//! (phase 6 specification, section 6.3).
//!
//! - [`stream_pg_frozen_export`] streams a frozen PostgreSQL space in canonical `ArchiveSortKey`
//!   order using 64-row server-side cursors and batched primary-key fetches so sealed document,
//!   record, change, graph, and memory payloads are never buffered for the whole space.
//! - [`import_pg_move_stream`] consumes an iterator of validated [`ArchiveItem`]s directly into
//!   one ACID write transaction holding `RotationLease` + `<schema>.head FOR UPDATE`, atomically
//!   enforcing `head.store_id == expected_store_id` and `umbel_meta.moves.state == 'copying'`
//!   before committing (preventing a delayed copier from populating an aborted or replacement
//!   target), inserting each payload immediately without buffering bodies in memory, and verifying
//!   `expected_content_digest` over the uncommitted transaction via the same streaming cursor
//!   before commit.

use std::collections::{BTreeMap, HashMap};

use serde_json::{Map, Value, json};
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveItem, ContentDigestHasher, base64url_encode};
use umbel_store::memory::format_instant;
use umbel_store::{ContentHash, Edge, Node, StoreError, record_target};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, StoredRecordMeta, open_change_full,
    open_document_full, open_record_full,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, open_graph_edge_row, open_graph_node_row,
};
use crate::memory::archive_stream::stream_memory_snapshot_to_channel;
use crate::mirrors::{DocumentMirror, RecordMirror, composite_row_pk};
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, PaddingBucket, ValueAad, open_mirror, open_value, unwrap_data_key,
};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, parse_epoch_i64, parse_rev_i64,
};
use crate::tx::{HeadRow, TxAccess, begin_read_tx, read_head_raw};

pub(crate) const STREAM_BATCH_SIZE: usize = 64;

/// Identity and move-state check enforced inside a `REPEATABLE READ READ ONLY` PostgreSQL
/// streaming digest or export transaction.
#[derive(Debug, Clone, Copy)]
pub enum PgMoveDigestMode<'a> {
    /// Source space must be frozen for `expected_move_id` with `head.store_id == expected_store_id`.
    FrozenSource {
        /// Expected active freeze `move_id`.
        expected_move_id: &'a str,
        /// Expected live `head.store_id`.
        expected_store_id: &'a str,
    },
    /// Target space must carry `head.store_id == expected_store_id` and its `umbel_meta.moves` row
    /// for `expected_move_id` must be in one of `expected_states`.
    MoveTarget {
        /// Expected `umbel_meta.moves.move_id`.
        expected_move_id: &'a str,
        /// Expected live `head.store_id`.
        expected_store_id: &'a str,
        /// Allowed `umbel_meta.moves.state` values (e.g. `&["copying"]` or `&["verified"]`).
        expected_states: &'a [&'a str],
    },
}

#[derive(Clone)]
enum OwnedDigestMode {
    FrozenSource {
        expected_move_id: String,
        expected_store_id: String,
    },
    MoveTarget {
        expected_move_id: String,
        expected_store_id: String,
        expected_states: Vec<String>,
    },
}

impl From<PgMoveDigestMode<'_>> for OwnedDigestMode {
    fn from(m: PgMoveDigestMode<'_>) -> Self {
        match m {
            PgMoveDigestMode::FrozenSource {
                expected_move_id,
                expected_store_id,
            } => Self::FrozenSource {
                expected_move_id: expected_move_id.to_owned(),
                expected_store_id: expected_store_id.to_owned(),
            },
            PgMoveDigestMode::MoveTarget {
                expected_move_id,
                expected_store_id,
                expected_states,
            } => Self::MoveTarget {
                expected_move_id: expected_move_id.to_owned(),
                expected_store_id: expected_store_id.to_owned(),
                expected_states: expected_states.iter().map(|s| (*s).to_owned()).collect(),
            },
        }
    }
}

async fn check_digest_mode_in_tx(
    tx: &Transaction<'_>,
    ctx: &PgSpaceContext,
    head: &HeadRow,
    mode: &OwnedDigestMode,
    move_auth: Option<&(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>)>,
) -> Result<(), StoreError> {
    if head.retired_move_id.is_some() {
        return Err(StoreError::Retired {
            to: head.retired_target.clone(),
        });
    }
    match mode {
        OwnedDigestMode::FrozenSource {
            expected_move_id,
            expected_store_id,
        } => {
            if head.store_id != *expected_store_id
                || head.frozen_move_id.as_deref() != Some(expected_move_id.as_str())
            {
                return Err(StoreError::Busy);
            }
            ctx.verify_head_move_access(tx, head, move_auth).await?;
            Ok(())
        }
        OwnedDigestMode::MoveTarget {
            expected_move_id,
            expected_store_id,
            expected_states,
        } => {
            if head.store_id != *expected_store_id
                || crate::moves::parse_move_bound_store_id(&head.store_id)
                    != Some(expected_move_id.as_str())
            {
                return Err(StoreError::Busy);
            }
            let (attest, sl) = move_auth.ok_or(StoreError::Unavailable { retryable: false })?;
            let allowed: Vec<&str> = expected_states.iter().map(String::as_str).collect();
            crate::tx::ensure_mv_store_authenticated_states(
                tx,
                head,
                &ctx.space_id,
                &ctx.backend_id,
                attest,
                sl,
                &allowed,
            )
            .await
        }
    }
}

/// Compute the canonical `content_digest` of a PostgreSQL space incrementally inside one
/// `REPEATABLE READ READ ONLY` transaction bound to [`PgMoveDigestMode`], never materializing a
/// whole-space `Vec<ArchiveItem>`.
///
/// # Errors
/// [`StoreError::Busy`] if the space identity, freeze mark, or move state disagrees;
/// [`StoreError::Retired`], [`StoreError::Corrupt`], or database errors.
pub fn compute_pg_move_content_digest(
    ctx: &PgSpaceContext,
    mode: PgMoveDigestMode<'_>,
) -> Result<ContentHash, StoreError> {
    stream_pg_export_checked(ctx, mode.into(), |_| Ok(None), None)
}

/// Stream all items of a frozen PostgreSQL space in canonical `ArchiveSortKey` order using
/// bounded 64-row fetches, verifying `head.store_id == expected_store_id` and
/// `head.frozen_move_id == Some(expected_move_id)` inside the `REPEATABLE READ READ ONLY`
/// transaction, and returning the space's canonical `content_digest`.
///
/// # Errors
/// [`StoreError::Busy`] if the source is no longer frozen for `expected_move_id` or its
/// `store_id` disagrees; [`StoreError::Retired`], [`StoreError::Corrupt`], or database/callback
/// errors.
pub fn stream_pg_frozen_export<F>(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    mut emit: F,
) -> Result<ContentHash, StoreError>
where
    F: FnMut(ArchiveItem) -> Result<(), StoreError> + Send + 'static,
{
    stream_pg_export_checked(
        ctx,
        PgMoveDigestMode::FrozenSource {
            expected_move_id,
            expected_store_id,
        }
        .into(),
        move |item| {
            emit(item)?;
            Ok(None)
        },
        None,
    )
}

/// Async-channel variant of [`stream_pg_frozen_export`] that transforms each exported item with
/// `transform` and sends `Ok(Some(item))` over `tx` via `tx.send(...).await`, followed by a
/// single explicit `Ok(None)` end-of-stream marker once the read transaction commits, so
/// backpressure yields the PostgreSQL runtime worker instead of blocking it (`#204`) and early
/// producer termination cannot be mistaken for a complete stream.
///
/// # Errors
/// [`StoreError::Busy`] if the source is no longer frozen for `expected_move_id` or its
/// `store_id` disagrees; [`StoreError::Retired`], [`StoreError::Corrupt`], or database/callback
/// errors.
pub fn stream_pg_frozen_export_channel<F>(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    tx: tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>,
    mut transform: F,
) -> Result<ContentHash, StoreError>
where
    F: FnMut(ArchiveItem) -> Result<ArchiveItem, StoreError> + Send + 'static,
{
    stream_pg_export_checked(
        ctx,
        PgMoveDigestMode::FrozenSource {
            expected_move_id,
            expected_store_id,
        }
        .into(),
        move |item| Ok(Some(transform(item)?)),
        Some(tx),
    )
}

fn stream_pg_export_checked<F>(
    ctx: &PgSpaceContext,
    mode: OwnedDigestMode,
    mut transform: F,
    channel_tx: Option<tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>>,
) -> Result<ContentHash, StoreError>
where
    F: FnMut(ArchiveItem) -> Result<Option<ArchiveItem>, StoreError> + Send + 'static,
{
    umbel_store::blocking::check()?;
    let hint = match &mode {
        OwnedDigestMode::FrozenSource { .. } => ctx.read_head_hint()?,
        OwnedDigestMode::MoveTarget { .. } => ctx.read_head_hint_raw()?,
    };
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let move_auth = match &mode {
        OwnedDigestMode::MoveTarget { .. } => Some(ctx.load_move_auth_keys()?),
        OwnedDigestMode::FrozenSource { .. }
            if ctx.needs_move_auth_preload() || hint.store_id.starts_with("mv:") =>
        {
            Some(ctx.load_move_auth_keys()?)
        }
        OwnedDigestMode::FrozenSource { .. } => None,
    };
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let keys_c = keys.clone();
        let mode_c = mode.clone();
        let ctx_c = ctx.clone();
        let move_auth_c = move_auth.clone();

        // Pre-check epoch visibility before emitting any item to the caller so retries never
        // duplicate items into `emit`.
        let head_epochs: Result<Vec<u64>, StoreError> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = read_head_raw(&tx, &schema_c).await?;
            check_digest_mode_in_tx(&tx, &ctx_c, &head, &mode_c, move_auth_c.as_ref()).await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !keys_c.contains_key(ep))
                .collect();
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(missing)
        });
        let missing = head_epochs?;
        if !missing.is_empty() {
            ctx.ensure_epochs_loaded(&mut keys, &missing)?;
            continue;
        }

        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let keys_c = keys.clone();
        let mode_c = mode.clone();
        let ctx_c = ctx.clone();
        let move_auth_c = move_auth.clone();
        let channel_tx_c = channel_tx.clone();
        let space_c = space_id.clone();

        let outcome: Result<Result<ContentHash, (Vec<u64>, F)>, StoreError> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                // Disable `idle_in_transaction_session_timeout` locally so destination backpressure
                // on the bounded move channel cannot trip the default 30s timeout while streaming.
                tx.query_one(
                    "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let head = read_head_raw(&tx, &schema_c).await?;
                check_digest_mode_in_tx(&tx, &ctx_c, &head, &mode_c, move_auth_c.as_ref()).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !keys_c.contains_key(ep))
                    .collect();
                if !missing.is_empty() {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Err((missing, transform)));
                }
                let mut hasher = ContentDigestHasher::new();
                stream_space_items_in_tx_to_channel(
                    &tx,
                    &schema_c,
                    &space_c,
                    &keys_c,
                    &head,
                    &mut |item, ph| {
                        hasher.push(&item, ph)?;
                        transform(item)
                    },
                    channel_tx_c.as_ref(),
                )
                .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                if let Some(ch) = channel_tx_c.as_ref() {
                    ch.send(Ok(None)).await.map_err(|_| {
                        StoreError::Io("move copy consumer stopped before EOF".to_owned())
                    })?;
                }
                Ok(Ok(hasher.finish()))
            });
        match outcome? {
            Ok(digest) => return Ok(digest),
            Err((missing, returned_transform)) => {
                transform = returned_transform;
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
            }
        }
    }
    Err(StoreError::Busy)
}

/// Stream all archive items in canonical order inside an open PostgreSQL transaction using
/// bounded 64-row server-side cursors and batched primary-key fetches (never buffering sealed
/// document, record, change, graph, or memory payloads for the whole space).
pub(crate) async fn stream_space_items_in_tx<F>(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    emit: &mut F,
) -> Result<(), StoreError>
where
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<(), StoreError>,
{
    stream_space_items_in_tx_to_channel(
        tx,
        schema,
        space_id,
        keys,
        head,
        &mut |item, ph| {
            emit(item, ph)?;
            Ok(None)
        },
        None,
    )
    .await
}

async fn deliver_stream_item<F>(
    item: ArchiveItem,
    payload_hash: Option<ContentHash>,
    emit: &mut F,
    channel_tx: Option<&tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>>,
) -> Result<(), StoreError>
where
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<Option<ArchiveItem>, StoreError>,
{
    if let Some(out) = emit(item, payload_hash)?
        && let Some(tx) = channel_tx
    {
        tx.send(Ok(Some(out)))
            .await
            .map_err(|_| StoreError::Io("move copy consumer stopped early".to_owned()))?;
    }
    Ok(())
}

async fn stream_space_items_in_tx_to_channel<F>(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    emit: &mut F,
    channel_tx: Option<&tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>>,
) -> Result<(), StoreError>
where
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<Option<ArchiveItem>, StoreError>,
{
    let s = schema.as_str();
    let graph_applied_i64: i64 = tx
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    let graph_applied = parse_rev_i64(graph_applied_i64)?;

    // 1. Documents in UTF-8 byte order by `id`, fetching `sealed_body` in 64-row batches.
    let mut doc_order: Vec<(String, Vec<u8>)> = Vec::new();
    tx.execute(
        &format!(
            "DECLARE umbel_doc_id_cur NO SCROLL CURSOR FOR \
             SELECT id_lookup, epoch, wrapped_key, sealed_mirror FROM {s}.documents"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_doc_id_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let id_lookup: Vec<u8> = row.get(0);
            let epoch = parse_epoch_i64(row.get(1))?;
            let wrapped_key: Vec<u8> = row.get(2);
            let sealed_mirror: Vec<u8> = row.get(3);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let dk = unwrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &wrapped_key)?;
            let (mirror, _): (DocumentMirror, _) =
                open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
            doc_order.push((mirror.id, id_lookup));
        }
    }
    tx.execute("CLOSE umbel_doc_id_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    doc_order.sort_by(|a, b| a.0.cmp(&b.0));

    for chunk in doc_order.chunks(STREAM_BATCH_SIZE) {
        let lookups: Vec<Vec<u8>> = chunk.iter().map(|(_, l)| l.clone()).collect();
        let rows = tx
            .query(
                &format!(
                    "SELECT {DOC_FULL_SELECT} FROM {s}.documents \
                     WHERE id_lookup = ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch: Vec<(String, ArchiveItem)> = Vec::with_capacity(rows.len());
        for row in rows {
            let (doc, opened) = open_document_full(&row, space_id, keys)?;
            let mut record_obj: Map<String, Value> = serde_json::from_str(&opened.meta.record_json)
                .map_err(|e| StoreError::Corrupt(format!("document record json: {e}")))?;
            let envelope = record_obj.remove("envelope").ok_or_else(|| {
                StoreError::Corrupt(format!("document `{}` has no envelope", doc.id))
            })?;
            record_obj.remove("access");
            record_obj.remove("sensitivity");
            record_obj.remove("flags");

            let mut flags: Vec<String> = serde_json::to_value(&doc.flags)
                .ok()
                .and_then(|v| serde_json::from_value(v).ok())
                .ok_or_else(|| {
                    StoreError::Corrupt("document flags did not serialise".to_owned())
                })?;
            flags.sort();

            let id = doc.id.clone();
            batch.push((
                id.clone(),
                ArchiveItem::Document {
                    id,
                    rev: doc.rev,
                    bytes: base64url_encode(&doc.bytes),
                    metadata: Value::Object(record_obj),
                    envelope,
                    access: opened.mirror.access,
                    sensitivity: opened.mirror.sensitivity,
                    flags,
                    own: opened.meta.own,
                    held: opened.meta.held_hash,
                },
            ));
        }
        batch.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, item) in batch {
            deliver_stream_item(item, None, emit, channel_tx).await?;
        }
    }

    // 2. Records in UTF-8 byte order by `(ns, kind, id)`, fetching `sealed_body` and lane standing
    //    strictly in 64-row batches indexed by unique `rec_uid`.
    let kinds_catalog = crate::lane::archive::load_record_kinds_catalog(tx, schema).await?;
    let mut rec_order: Vec<((String, String, String), i64)> = Vec::new();
    let mut snapshot_kind_decls: HashMap<(String, String), (Value, bool)> = kinds_catalog.clone();
    // Track legacy inline `standing.decl` deterministically by minimum `id` per `(ns, kind)` so
    // streaming export matches `PgSpaceSnapshot`'s sorted `(ns, kind, id)` selection even if
    // conflicting legacy declarations exist.
    let mut legacy_kind_min_id: HashMap<(String, String), (String, Value)> = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_rec_id_cur NO SCROLL CURSOR FOR \
             SELECT rec_uid, ns, kind, id_lookup, rev, epoch, wrapped_key, sealed_mirror, sealed_meta \
             FROM {s}.records"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_rec_id_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let rec_uid: i64 = row.get(0);
            let ns: String = row.get(1);
            let kind: String = row.get(2);
            let id_lookup: Vec<u8> = row.get(3);
            let rev = parse_rev_i64(row.get(4))?;
            let epoch = parse_epoch_i64(row.get(5))?;
            let wrapped_key: Vec<u8> = row.get(6);
            let sealed_mirror: Vec<u8> = row.get(7);
            let sealed_meta: Vec<u8> = row.get(8);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
            let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
            let (mirror, _): (RecordMirror, _) =
                open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
            let nk = (mirror.ns.clone(), mirror.kind.clone());
            // Discover any legacy inline kind declaration across ALL records before emitting
            // the first batch, choosing the minimum `id` per `(ns, kind)` to match
            // `PgSpaceSnapshot::capture` deterministically.
            if !snapshot_kind_decls.contains_key(&nk)
                && should_inspect_legacy_kind_decl(&legacy_kind_min_id, &nk, &mirror.id)
            {
                let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
                let meta_bytes = open_value(
                    &dk,
                    &ValueAad {
                        space_id,
                        table: "records",
                        row_id: &target,
                        rev,
                        column: "sealed_meta",
                    },
                    &sealed_meta,
                    PaddingBucket::Content,
                )?;
                let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
                    .map_err(|e| StoreError::Corrupt(format!("stored record meta json: {e}")))?;
                if let Some(decl_val) = meta
                    .standing
                    .as_ref()
                    .and_then(|st| st.get("decl"))
                    .cloned()
                {
                    record_legacy_kind_decl(
                        &mut legacy_kind_min_id,
                        nk,
                        mirror.id.clone(),
                        decl_val,
                    );
                }
            }
            rec_order.push(((mirror.ns, mirror.kind, mirror.id), rec_uid));
        }
    }
    tx.execute("CLOSE umbel_rec_id_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    for (nk, (_, decl_val)) in legacy_kind_min_id {
        snapshot_kind_decls.entry(nk).or_insert((decl_val, true));
    }
    rec_order.sort_by(|a, b| a.0.cmp(&b.0));

    for chunk in rec_order.chunks(STREAM_BATCH_SIZE) {
        let uids: Vec<i64> = chunk.iter().map(|(_, uid)| *uid).collect();
        let batch_keys: Vec<(String, String, String)> =
            chunk.iter().map(|(k, _)| k.clone()).collect();
        let mut batch_standings = crate::lane::archive::fetch_lane_standings_for_batch(
            tx,
            schema,
            space_id,
            keys,
            &head.live_epochs,
            &kinds_catalog,
            &uids,
            &batch_keys,
        )
        .await?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                     WHERE rec_uid = ANY($1)"
                ),
                &[&uids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut decoded = Vec::with_capacity(rows.len());
        for row in rows {
            let (rec, _mirror, meta, _, _) = open_record_full(&row, space_id, keys)?;
            let sort_key = (rec.ns.clone(), rec.kind.clone(), rec.id.clone());
            decoded.push((sort_key, rec, meta));
        }
        decoded.sort_by(|a, b| a.0.cmp(&b.0));
        for (sort_key, rec, meta) in decoded {
            let env_val = serde_json::to_value(&rec.envelope)
                .map_err(|e| StoreError::Corrupt(format!("record envelope json: {e}")))?;
            let nk = (rec.ns.clone(), rec.kind.clone());
            let standing = if let Some(st) = batch_standings.remove(&sort_key) {
                Some(st)
            } else if let Some(Value::Object(mut map)) = meta.standing {
                let snap_decl = snapshot_kind_decls.get(&nk).map(|(d, _)| d);
                crate::lane::archive::normalize_legacy_standing_for_export(
                    &rec.body, &mut map, snap_decl,
                );
                Some(Value::Object(map))
            } else if let Some((decl_val, stale)) = snapshot_kind_decls.get(&nk) {
                Some(crate::lane::archive::unindexed_standing_json(
                    decl_val,
                    *stale,
                    Vec::new(),
                ))
            } else {
                None
            };
            deliver_stream_item(
                ArchiveItem::Record {
                    ns: rec.ns,
                    record_kind: rec.kind,
                    id: rec.id,
                    rev: rec.rev,
                    body: rec.body,
                    envelope: env_val,
                    standing,
                },
                None,
                emit,
                channel_tx,
            )
            .await?;
        }
    }

    // 3. Changes in revision order via server-side cursor.
    tx.execute(
        &format!(
            "DECLARE umbel_ch_cur NO SCROLL CURSOR FOR \
             SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(&format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_ch_cur"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let (change, mirror) = open_change_full(&row, space_id, keys)?;
            let access = (!mirror.access.is_empty()).then_some(mirror.access);
            deliver_stream_item(
                ArchiveItem::Change {
                    rev: change.rev,
                    change: mirror.kind,
                    target: change.target,
                    content_hash: change.content_hash,
                    trace_id: change.trace_id,
                    at: format_instant(mirror.at),
                    access,
                    principal: change.principal,
                },
                None,
                emit,
                channel_tx,
            )
            .await?;
        }
    }
    tx.execute("CLOSE umbel_ch_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // 4. Graph contributions grouped by origin in UTF-8 byte order, fetched in 64-origin batches.
    let mut origin_lookups: BTreeMap<String, Vec<Vec<u8>>> = BTreeMap::new();
    for (cur_name, sql, is_node) in [
        (
            "umbel_gn_cur",
            format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"),
            true,
        ),
        (
            "umbel_ge_cur",
            format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"),
            false,
        ),
    ] {
        tx.execute(
            &format!("DECLARE {cur_name} NO SCROLL CURSOR FOR {sql}"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        loop {
            let rows = tx
                .query(&format!("FETCH {STREAM_BATCH_SIZE} FROM {cur_name}"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            for row in rows {
                let lookup: Vec<u8> = row.get(0);
                let origin = if is_node {
                    open_graph_node_row(&row, space_id, keys)?.origin
                } else {
                    open_graph_edge_row(&row, space_id, keys)?.origin
                };
                let entry = origin_lookups.entry(origin).or_default();
                if !entry.contains(&lookup) {
                    entry.push(lookup);
                }
            }
        }
        tx.execute(&format!("CLOSE {cur_name}"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
    }

    let graph_rev = graph_applied.max(1);
    for (origin, lookups) in origin_lookups {
        let mut nodes: Vec<Node> = Vec::new();
        tx.execute(
            &format!(
                "DECLARE umbel_gn_one_cur NO SCROLL CURSOR FOR \
                 SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                 WHERE origin_lookup = ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let node_res: Result<(), StoreError> = async {
            loop {
                let rows = tx
                    .query(
                        &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_gn_one_cur"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if rows.is_empty() {
                    break;
                }
                for row in rows {
                    let opened = open_graph_node_row(&row, space_id, keys)?;
                    if opened.origin == origin {
                        nodes.push(opened.node);
                    }
                }
            }
            Ok(())
        }
        .await;
        let _ = tx.execute("CLOSE umbel_gn_one_cur", &[]).await;
        node_res?;

        let mut edges: Vec<Edge> = Vec::new();
        tx.execute(
            &format!(
                "DECLARE umbel_ge_one_cur NO SCROLL CURSOR FOR \
                 SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                 WHERE origin_lookup = ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let edge_res: Result<(), StoreError> = async {
            loop {
                let rows = tx
                    .query(
                        &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_ge_one_cur"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if rows.is_empty() {
                    break;
                }
                for row in rows {
                    let opened = open_graph_edge_row(&row, space_id, keys)?;
                    if opened.origin == origin {
                        edges.push(opened.edge);
                    }
                }
            }
            Ok(())
        }
        .await;
        let _ = tx.execute("CLOSE umbel_ge_one_cur", &[]).await;
        edge_res?;

        nodes.sort_by(|a, b| a.id.cmp(&b.id));
        edges.sort_by(|a, b| (&a.from, &a.to, &a.kind).cmp(&(&b.from, &b.to, &b.kind)));
        let nodes_val: Vec<Value> = nodes
            .into_iter()
            .map(|n| json!({ "id": n.id, "kind": n.kind, "label": n.label }))
            .collect();
        let edges_val: Vec<Value> = edges
            .into_iter()
            .map(|e| {
                json!({
                    "from": e.from,
                    "to": e.to,
                    "kind": e.kind,
                    "weight": e.weight,
                })
            })
            .collect();
        deliver_stream_item(
            ArchiveItem::Graph {
                origin,
                rev: graph_rev,
                contribution: json!({ "nodes": nodes_val, "edges": edges_val }),
            },
            None,
            emit,
            channel_tx,
        )
        .await?;
    }

    // 5. Memory items streamed via bounded 64-row fetches.
    if head.memory_rev > 0 {
        stream_memory_snapshot_to_channel(tx, s, space_id, keys, true, emit, channel_tx).await?;
    }

    Ok(())
}

/// Discover legacy inline `standing.decl` declarations for any `(ns, kind)` not already present
/// in `known_kinds`, choosing the minimum `id` per `(ns, kind)` deterministically so
/// `export_pg_move_aux` resolves the exact same effective legacy declarations as streaming and
/// snapshot export.
pub(crate) async fn discover_legacy_kind_decls_in_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    known_kinds: &std::collections::HashSet<(String, String)>,
) -> Result<HashMap<(String, String), Value>, StoreError> {
    let s = schema.as_str();
    let mut legacy_kind_min_id: HashMap<(String, String), (String, Value)> = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_legacy_decl_cur NO SCROLL CURSOR FOR \
             SELECT ns, kind, id_lookup, rev, epoch, wrapped_key, sealed_mirror, sealed_meta \
             FROM {s}.records"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_legacy_decl_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let ns: String = row.get(0);
            let kind: String = row.get(1);
            let nk = (ns.clone(), kind.clone());
            if known_kinds.contains(&nk) {
                continue;
            }
            let id_lookup: Vec<u8> = row.get(2);
            let rev = parse_rev_i64(row.get(3))?;
            let epoch = parse_epoch_i64(row.get(4))?;
            let wrapped_key: Vec<u8> = row.get(5);
            let sealed_mirror: Vec<u8> = row.get(6);
            let sealed_meta: Vec<u8> = row.get(7);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
            let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
            let (mirror, _): (RecordMirror, _) =
                open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
            let mirror_nk = (mirror.ns.clone(), mirror.kind.clone());
            if known_kinds.contains(&mirror_nk)
                || !should_inspect_legacy_kind_decl(&legacy_kind_min_id, &mirror_nk, &mirror.id)
            {
                continue;
            }
            let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
            let meta_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id,
                    table: "records",
                    row_id: &target,
                    rev,
                    column: "sealed_meta",
                },
                &sealed_meta,
                PaddingBucket::Content,
            )?;
            let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
                .map_err(|e| StoreError::Corrupt(format!("stored record meta json: {e}")))?;
            if let Some(decl_val) = meta
                .standing
                .as_ref()
                .and_then(|st| st.get("decl"))
                .cloned()
            {
                record_legacy_kind_decl(&mut legacy_kind_min_id, mirror_nk, mirror.id, decl_val);
            }
        }
    }
    tx.execute("CLOSE umbel_legacy_decl_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(legacy_kind_min_id
        .into_iter()
        .map(|(nk, (_, decl))| (nk, decl))
        .collect())
}

fn should_inspect_legacy_kind_decl(
    legacy_kind_min_id: &HashMap<(String, String), (String, Value)>,
    nk: &(String, String),
    record_id: &str,
) -> bool {
    legacy_kind_min_id
        .get(nk)
        .is_none_or(|(cur_min, _)| record_id < cur_min.as_str())
}

fn record_legacy_kind_decl(
    legacy_kind_min_id: &mut HashMap<(String, String), (String, Value)>,
    nk: (String, String),
    record_id: String,
    decl_val: Value,
) {
    if should_inspect_legacy_kind_decl(legacy_kind_min_id, &nk, &record_id) {
        legacy_kind_min_id.insert(nk, (record_id, decl_val));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_kind_decl_prefers_minimum_record_id_regardless_of_scan_order() {
        let nk = ("notes".to_owned(), "idea".to_owned());
        let decl_a = json!({ "kind": "idea", "standing": true, "text": ["/a"] });
        let decl_z = json!({ "kind": "idea", "standing": true, "text": ["/z"] });

        let mut rev_order = HashMap::new();
        record_legacy_kind_decl(&mut rev_order, nk.clone(), "zzz".to_owned(), decl_z.clone());
        assert!(should_inspect_legacy_kind_decl(&rev_order, &nk, "aaa"));
        record_legacy_kind_decl(&mut rev_order, nk.clone(), "aaa".to_owned(), decl_a.clone());
        assert!(!should_inspect_legacy_kind_decl(&rev_order, &nk, "mmm"));
        assert_eq!(rev_order.get(&nk).map(|(_, v)| v), Some(&decl_a));

        let mut fwd_order = HashMap::new();
        record_legacy_kind_decl(&mut fwd_order, nk.clone(), "aaa".to_owned(), decl_a.clone());
        assert!(!should_inspect_legacy_kind_decl(&fwd_order, &nk, "zzz"));
        record_legacy_kind_decl(&mut fwd_order, nk.clone(), "zzz".to_owned(), decl_z);
        assert_eq!(fwd_order.get(&nk).map(|(_, v)| v), Some(&decl_a));
    }
}
