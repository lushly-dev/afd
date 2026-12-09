//! Atomic move-bound streaming importer for PostgreSQL space moves (section 6.3).
//!
//! Consumes an iterator of validated [`ArchiveItem`]s directly into one ACID write transaction
//! holding `RotationLease` + `<schema>.head FOR UPDATE`, verifying `head.store_id == expected_store_id`
//! and `umbel_meta.moves.state == 'copying'`, inserting every document/record/change/graph/memory
//! version incrementally without buffering whole-space or whole-record version payloads, and
//! verifying `expected_content_digest` via streaming read-back before commit.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Value, json};
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, ArchiveSortKey, ContentDigestHasher, MemoryArchiveState,
    base64url_decode, base64url_encode,
};
use umbel_store::memory::MemoryFlag;
use umbel_store::{
    AccessSet, Actor, ChangeKind, ContentHash, DocGraph, DocumentWrite, Envelope, Rev, StoreError,
    canonical_json, check_identifier, check_record, record_target,
};
use zeroize::Zeroizing;

use crate::archive::is_space_tx_empty;
use crate::archive_keys::{DestroyedMemoryKey, PgImportReport};
use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    parse_change_kind, seal_change_row, seal_document_row, seal_record_row,
};
use crate::error::map_pg_error;
use crate::graph::{
    insert_sealed_graph_edge, insert_sealed_graph_node, seal_graph_edge_row, seal_graph_node_row,
};
use crate::memory::archive_import::StreamingMemoryImporter;
use crate::memory::codec::{
    MemoryRecordExtra, MemoryVersionExtra, StoredObservation, canonical_actor_string,
    encode_memory_flags, parse_body_plain, tokenize_body_columns,
};
use crate::mirrors::{MemoryRecordMirror, MemoryVersionMirror};
use crate::move_stream::stream_space_items_in_tx;
use crate::rotation::RotationLease;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, MemoryAad, MemorySealPart, canonical_access_tokens,
    open_memory_part, seal_memory_part, seal_mirror,
};
use crate::space::{PgSpaceContext, parse_rfc3339_ms, rev_to_i64};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx, lock_head, read_head_raw};

/// Stream archive items directly into a move-prepared PostgreSQL target inside ONE ACID write
/// transaction holding `RotationLease` + `<schema>.head FOR UPDATE`, atomically verifying
/// `head.store_id == expected_store_id` and `umbel_meta.moves.state == 'copying'` before writing
/// or committing, inserting each document/record/change/graph/memory batch directly without
/// buffering space payloads in memory, and verifying `expected_content_digest` via streaming
/// read-back before commit.
///
/// Bridges a synchronous `Iterator` over a bounded async `tokio::sync::mpsc` channel so stalled
/// producers never block a tokio runtime worker (`#204`).
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Conflict`] if non-empty; [`StoreError::Invalid`] on validation or digest
/// mismatch; or database/keyring errors.
#[allow(clippy::too_many_arguments)]
pub fn import_pg_move_stream<I>(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    items: I,
    provided_keys: std::sync::Arc<HashMap<String, DataKey>>,
    destroyed_keys: HashMap<String, DestroyedMemoryKey>,
    expected_content_digest: Option<ContentHash>,
) -> Result<PgImportReport, StoreError>
where
    I: Iterator<Item = Result<ArchiveItem, StoreError>> + Send + 'static,
{
    umbel_store::blocking::check()?;
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    let producer = std::thread::spawn(move || {
        // Send an explicit error into the channel if `items.next()` panics during unwinding so
        // the async transaction rolls back instead of committing an empty or truncated import
        // (`#216`). Normal completion sends a trailing `Ok(None)` end-of-stream marker.
        struct PanicGuard {
            tx: tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>,
            armed: bool,
        }
        impl Drop for PanicGuard {
            fn drop(&mut self) {
                if self.armed {
                    let _ = self.tx.blocking_send(Err(StoreError::Io(
                        "move stream producer thread panicked".to_owned(),
                    )));
                }
            }
        }
        let mut guard = PanicGuard {
            tx: tx.clone(),
            armed: true,
        };
        for item in items {
            if tx.blocking_send(item.map(Some)).is_err() {
                guard.armed = false;
                return;
            }
        }
        let _ = tx.blocking_send(Ok(None));
        guard.armed = false;
    });
    let res = import_pg_move_stream_channel(
        ctx,
        expected_move_id,
        expected_store_id,
        rx,
        provided_keys,
        destroyed_keys,
        expected_content_digest,
    );
    let join_res = producer.join();
    let report = res?;
    if join_res.is_err() {
        return Err(StoreError::Io(
            "move stream producer thread panicked".to_owned(),
        ));
    }
    Ok(report)
}

/// Async-channel variant of [`import_pg_move_stream`] consuming directly from a bounded
/// [`tokio::sync::mpsc::Receiver`] via `rx.recv().await` so a slow producer yields the PostgreSQL
/// runtime worker instead of blocking it (`#204`).
///
/// The producer MUST send `Ok(Some(item))` for every canonical item followed by a single explicit
/// `Ok(None)` end-of-stream marker. Closing the channel before `Ok(None)` (for example, on
/// producer error or panic) rolls back the transaction and returns [`StoreError::Io`].
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Conflict`] if non-empty; [`StoreError::Invalid`] on validation or digest
/// mismatch; [`StoreError::Io`] on truncated stream; or database/keyring errors.
#[allow(clippy::too_many_arguments)]
pub fn import_pg_move_stream_channel(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    mut rx: tokio::sync::mpsc::Receiver<Result<Option<ArchiveItem>, StoreError>>,
    provided_keys: std::sync::Arc<HashMap<String, DataKey>>,
    destroyed_keys: HashMap<String, DestroyedMemoryKey>,
    expected_content_digest: Option<ContentHash>,
) -> Result<PgImportReport, StoreError> {
    umbel_store::blocking::check()?;
    // `import_pg_move_stream_channel` imports into a `copying` target; the write tx below
    // verifies `head.store_id == expected_store_id` and `umbel_meta.moves.state == 'copying'`.
    let hint = ctx.read_head_hint_raw()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let move_auth = ctx.load_move_auth_keys()?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;

    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let exp_move = expected_move_id.to_owned();
    let exp_sid = expected_store_id.to_owned();
    let ctx_c = ctx.clone();

    // Ensure current epoch is loaded before consuming the single-pass stream.
    let missing_cur: Vec<u64> = lease.conn().with_client({
        let schema = schema.clone();
        let keys_ref = keys.clone();
        move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            let mut m = Vec::new();
            if !keys_ref.contains_key(&head.current_epoch) {
                m.push(head.current_epoch);
            }
            for ep in &head.live_epochs {
                if !keys_ref.contains_key(ep) && !m.contains(ep) {
                    m.push(*ep);
                }
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(m)
        }
    })?;
    if !missing_cur.is_empty() {
        ctx.ensure_epochs_loaded(&mut keys, &missing_cur)?;
    }

    let res = lease.conn().with_client(move |client_mutex| async move {
        let provided_keys = &provided_keys;
        let destroyed_keys = &destroyed_keys;
        let expected_content_digest = expected_content_digest.as_ref();
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        ctx_c
            .verify_copying_move_write_locked(&tx, &head, &exp_move, &exp_sid, &move_auth)
            .await?;
        if !is_space_tx_empty(&tx, &schema, &head).await? {
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            });
        }
        // Disable `idle_in_transaction_session_timeout` locally for the streaming import
        // transaction so a slow source producer cannot trip a default 30s timeout mid-move
        // (mirrors `archive.rs` streaming import).
        tx.query_one(
            "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let (ek, lk) = keys
            .get(&head.current_epoch)
            .ok_or(StoreError::EpochMissing {
                epoch: head.current_epoch,
            })?;
        let s = schema.as_str();

        // Lightweight metadata trackers (zero bodies/payloads retained).
        let mut last_sort_key: Option<ArchiveSortKey> = None;
        let mut seen_docs: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
        let mut seen_records: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
        let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
        let mut kinds_with_missing_standing: HashSet<(String, String)> = HashSet::new();
        let mut expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)> = HashMap::new();
        let mut expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)> =
            HashMap::new();
        let mut doc_access: HashMap<String, Vec<String>> = HashMap::new();
        let mut max_change_rev: Rev = 0;
        let mut next_expected_change_rev: Rev = 1;
        let mut max_graph_rev: Rev = 0;

        // Streaming memory importer handling all 5 memory archive categories in place.
        let mut mem_importer = StreamingMemoryImporter::new(
            s,
            &space_id,
            &head,
            provided_keys,
            destroyed_keys,
            None,
            false,
        );

        let empty_access: Vec<String> = Vec::new();

        let mut saw_eof = false;
        while let Some(next) = rx.recv().await {
            let Some(item) = next? else {
                saw_eof = true;
                break;
            };
            item.validate()?;
            let sort_key = item.sort_key();
            if let Some(prev) = &last_sort_key {
                match prev.cmp(&sort_key) {
                    std::cmp::Ordering::Equal => {
                        return Err(StoreError::invalid(format!(
                            "the archive names one {} item twice",
                            item.file_name()
                        )));
                    }
                    std::cmp::Ordering::Greater => {
                        return Err(StoreError::invalid(format!(
                            "the archive {} items are not in canonical ascending order",
                            item.file_name()
                        )));
                    }
                    std::cmp::Ordering::Less => {}
                }
            }
            last_sort_key = Some(sort_key);
            match item {
                ArchiveItem::Document {
                    id,
                    rev,
                    bytes,
                    metadata,
                    envelope,
                    access,
                    sensitivity,
                    flags,
                    own,
                    held,
                } => {
                    if let Some(own_val) = &own {
                        crate::lane::archive::check_own(own_val)?;
                    }
                    let raw_bytes = base64url_decode(&bytes)?;
                    let mut obj = metadata
                        .as_object()
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("document metadata must be an object"))?;
                    obj.insert("id".to_owned(), Value::String(id));
                    obj.insert("envelope".to_owned(), envelope);
                    obj.insert("access".to_owned(), json!(access));
                    obj.insert("sensitivity".to_owned(), Value::String(sensitivity));
                    obj.insert("flags".to_owned(), json!(flags));
                    let meta_json = serde_json::to_string(&Value::Object(obj))
                        .map_err(|e| StoreError::invalid(format!("document metadata json: {e}")))?;
                    let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
                    doc.check(&space_id)?;
                    let canon_acc = canonical_access_tokens(doc.access.tokens());
                    doc_access.insert(doc.id.clone(), canon_acc.clone());
                    seen_docs.insert(
                        doc.id.clone(),
                        (rev, doc.content_hash.as_str().to_owned(), canon_acc),
                    );
                    let sealed = seal_document_row(
                        &space_id,
                        head.current_epoch,
                        ek,
                        lk,
                        &doc,
                        rev,
                        held.clone(),
                        own.clone(),
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.documents \
                             (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                              flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                              sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
                        ),
                        &[
                            &sealed.id_lookup,
                            &sealed.rev_i64,
                            &sealed.epoch_i64,
                            &sealed.collection,
                            &sealed.doc_type,
                            &sealed.status,
                            &sealed.sensitivity,
                            &sealed.flags,
                            &sealed.padded_size,
                            &sealed.updated_at,
                            &sealed.trace_id,
                            &sealed.access,
                            &sealed.wrapped_key,
                            &sealed.sealed_id,
                            &sealed.sealed_body,
                            &sealed.sealed_meta,
                            &sealed.sealed_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    let standing_own =
                        crate::lane::codec::StoredDocOwn::from_opt_value(own.as_ref())?;
                    let is_held = held.as_deref() == Some(doc.content_hash.as_str());
                    crate::lane::codec::upsert_doc_standing(
                        &tx,
                        &schema,
                        &space_id,
                        head.current_epoch,
                        ek,
                        lk,
                        &head.live_epochs,
                        &keys,
                        &crate::lane::codec::StoredDocStanding {
                            doc_id: doc.id,
                            rev,
                            collection: doc.collection,
                            content_hash: doc.content_hash.as_str().to_owned(),
                            held: is_held,
                            own: standing_own,
                        },
                    )
                    .await?;
                }
                ArchiveItem::Record {
                    ns,
                    record_kind,
                    id,
                    rev,
                    body,
                    envelope,
                    standing,
                } => {
                    let parsed_standing = match standing {
                        Some(standing_val) => {
                            let decl =
                                crate::lane::archive::check_standing(&record_kind, &standing_val)?;
                            let decl_hash = decl.hash();
                            let nk = (ns.clone(), record_kind.clone());
                            if let Some(prev_hash) = seen_kind_decls.get(&nk) {
                                if *prev_hash != decl_hash {
                                    return Err(StoreError::invalid(format!(
                                        "archive contains conflicting declarations for record kind `{ns}/{record_kind}`"
                                    )));
                                }
                            } else {
                                seen_kind_decls.insert(nk, decl_hash);
                            }
                            Some((decl, standing_val))
                        }
                        None => None,
                    };
                    let env: Envelope = serde_json::from_value(envelope)
                        .map_err(|e| StoreError::invalid(format!("record envelope: {e}")))?;
                    check_record(&ns, &record_kind, &id, &body, &env, &space_id)?;
                    let hash = ContentHash::of(canonical_json(&body).as_bytes());
                    let target = record_target(&ns, &record_kind, &id);
                    let rec_access = canonical_access_tokens(&env.access);
                    seen_records.insert(target, (rev, hash.as_str().to_owned(), rec_access.clone()));
                    let sealed = seal_record_row(
                        &space_id,
                        head.current_epoch,
                        ek,
                        lk,
                        &ns,
                        &record_kind,
                        &id,
                        rev,
                        &hash,
                        &body,
                        &env,
                        None,
                    )?;
                    let rec_uid: i64 = tx
                        .query_one(
                            &format!(
                                "INSERT INTO {s}.records \
                                 (ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                                  wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) \
                                 RETURNING rec_uid"
                            ),
                            &[
                                &sealed.ns,
                                &sealed.kind,
                                &sealed.id_lookup,
                                &sealed.rev_i64,
                                &sealed.epoch_i64,
                                &sealed.updated_at,
                                &sealed.trace_id,
                                &sealed.access,
                                &sealed.wrapped_key,
                                &sealed.sealed_id,
                                &sealed.sealed_body,
                                &sealed.sealed_meta,
                                &sealed.sealed_mirror,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    if let Some((decl, standing_val)) = &parsed_standing {
                        crate::lane::archive::import_standing(
                            &tx,
                            &schema,
                            &space_id,
                            head.current_epoch,
                            ek,
                            lk,
                            rec_uid,
                            &ns,
                            &id,
                            rev,
                            &body,
                            &env.observed_at,
                            &rec_access,
                            env.principal.as_deref(),
                            decl,
                            standing_val,
                        )
                        .await?;
                    } else {
                        kinds_with_missing_standing.insert((ns, record_kind));
                    }
                }
                ArchiveItem::Change {
                    rev,
                    change,
                    target,
                    content_hash,
                    trace_id,
                    at,
                    access,
                    principal,
                } => {
                    let parsed_kind = parse_change_kind(&change)?;
                    if parse_rfc3339_ms(&at).is_none() {
                        return Err(StoreError::invalid(format!(
                            "invalid change timestamp `{at}`"
                        )));
                    }
                    let access = access.ok_or_else(|| {
                        StoreError::invalid("a change archive item must carry its access tokens")
                    })?;
                    let _ = AccessSet::new(access.iter().map(String::as_str))?;
                    if rev != next_expected_change_rev {
                        return Err(StoreError::invalid(format!(
                            "archive change log is not dense: expected rev {next_expected_change_rev}, found {rev}"
                        )));
                    }
                    next_expected_change_rev = next_expected_change_rev.saturating_add(1);
                    max_change_rev = max_change_rev.max(rev);

                    let ch_access = canonical_access_tokens(&access);
                    match parsed_kind {
                        ChangeKind::Put => {
                            expected_docs
                                .insert(target.clone(), (rev, content_hash.clone(), ch_access));
                        }
                        ChangeKind::Delete => {
                            let Some((_, prev_hash, prev_access)) = expected_docs.remove(&target)
                            else {
                                return Err(StoreError::invalid(format!(
                                    "archive delete change rev {rev} targets `{target}` with no live document"
                                )));
                            };
                            if ch_access != prev_access {
                                return Err(StoreError::invalid(format!(
                                    "archive delete change rev {rev} access disagrees with deleted document `{target}`"
                                )));
                            }
                            match (&content_hash, &prev_hash) {
                                (Some(dh), Some(ph)) if dh == ph => {}
                                _ => {
                                    return Err(StoreError::invalid(format!(
                                        "archive delete change rev {rev} contentHash is missing or disagrees with deleted document `{target}`"
                                    )));
                                }
                            }
                        }
                        ChangeKind::Record => {
                            expected_records
                                .insert(target.clone(), (rev, content_hash.clone(), ch_access));
                        }
                        ChangeKind::Standing => {}
                    }
                    let sealed = seal_change_row(
                        &space_id,
                        head.current_epoch,
                        ek,
                        lk,
                        rev,
                        &change,
                        &target,
                        content_hash,
                        trace_id,
                        principal,
                        &at,
                        &access,
                    )?;
                    insert_sealed_change(&tx, &schema, &sealed).await?;
                }
                ArchiveItem::Graph {
                    origin,
                    rev,
                    contribution,
                } => {
                    check_identifier("a graph origin", &origin)?;
                    let graph: DocGraph = serde_json::from_value(contribution)
                        .map_err(|e| StoreError::invalid(format!("graph contribution: {e}")))?;
                    let batch = umbel_store::GraphBatch {
                        entries: vec![(origin.clone(), Some(graph.clone()))],
                    };
                    batch.check()?;
                    max_graph_rev = max_graph_rev.max(rev);
                    let access = doc_access.get(&origin).unwrap_or(&empty_access);
                    for node in &graph.nodes {
                        let sealed = seal_graph_node_row(
                            &space_id,
                            head.current_epoch,
                            ek,
                            lk,
                            &origin,
                            node,
                            access,
                        )?;
                        insert_sealed_graph_node(&tx, &schema, &sealed).await?;
                    }
                    for edge in &graph.edges {
                        let sealed = seal_graph_edge_row(
                            &space_id,
                            head.current_epoch,
                            ek,
                            lk,
                            &origin,
                            edge,
                            access,
                        )?;
                        insert_sealed_graph_edge(&tx, &schema, &sealed).await?;
                    }
                }
                ArchiveItem::Memory {
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                    ..
                } => {
                    mem_importer
                        .push_memory(
                            &tx, &keys, ek, lk, id, version, state, metadata, sealed, aad,
                        )
                        .await?;
                }
                ArchiveItem::MemoryKey { id, key } => {
                    mem_importer
                        .push_memory_key(&tx, &keys, ek, lk, id, key)
                        .await?;
                }
                ArchiveItem::MemoryChange {
                    rev,
                    change,
                    id,
                    record_version,
                    trace_id,
                    at,
                    access,
                    owner,
                    agent,
                    bytes,
                    principal,
                } => {
                    mem_importer
                        .push_memory_change(
                            &tx,
                            ek,
                            lk,
                            rev,
                            change,
                            id,
                            record_version,
                            trace_id,
                            at,
                            access,
                            owner,
                            agent,
                            bytes,
                            principal,
                        )
                        .await?;
                }
                ArchiveItem::MemoryErasure {
                    owner,
                    key_prefix,
                    erased_at,
                    trace_id,
                } => {
                    mem_importer
                        .push_memory_erasure(&tx, ek, lk, owner, key_prefix, erased_at, trace_id)
                        .await?;
                }
                ArchiveItem::MemoryReceipt {
                    owner,
                    authority,
                    key,
                    rev,
                    at,
                    receipt,
                } => {
                    mem_importer
                        .push_memory_receipt(&tx, ek, lk, owner, authority, key, rev, at, receipt)
                        .await?;
                }
            }
        }

        if !saw_eof {
            return Err(StoreError::Io(
                "move stream closed before end-of-stream marker".to_owned(),
            ));
        }

        // Flush and verify all staged memory records, keys, changes, erasures, and receipts.
        mem_importer.finish(&tx, &keys, ek, lk).await?;

        // Validate two-way document/record vs change-log agreement and graph/memory bounds.
        for (doc_id, (rev, hash, acc)) in &seen_docs {
            match expected_docs.get(doc_id) {
                Some((exp_rev, Some(exp_hash), exp_acc))
                    if exp_rev == rev && exp_hash == hash && exp_acc == acc => {}
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived document `{doc_id}` (rev {rev}) disagrees with the change log"
                    )));
                }
            }
        }
        for exp_id in expected_docs.keys() {
            if !seen_docs.contains_key(exp_id) {
                return Err(StoreError::invalid(format!(
                    "archive change log expects live document `{exp_id}`, which is missing"
                )));
            }
        }
        for (target, (rev, hash, acc)) in &seen_records {
            match expected_records.get(target) {
                Some((exp_rev, Some(exp_hash), exp_acc))
                    if exp_rev == rev && exp_hash == hash && exp_acc == acc => {}
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived record `{target}` (rev {rev}) disagrees with the change log"
                    )));
                }
            }
        }
        for exp_target in expected_records.keys() {
            if !seen_records.contains_key(exp_target) {
                return Err(StoreError::invalid(format!(
                    "archive change log expects live record `{exp_target}`, which is missing"
                )));
            }
        }
        if max_graph_rev > max_change_rev {
            return Err(StoreError::invalid(format!(
                "archived graph revision ({max_graph_rev}) is past change log head ({max_change_rev})"
            )));
        }
        for (ns, kind) in &kinds_with_missing_standing {
            crate::lane::mark_kind_stale_on_undeclared_put(&tx, &schema, ns, kind).await?;
        }

        let head_rev_i64 = rev_to_i64(max_change_rev)?;
        tx.execute(
            &format!("UPDATE {s}.head SET doc_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
            &[&head_rev_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let applied_i64 = rev_to_i64(max_graph_rev)?;
        tx.execute(
            &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
            &[&applied_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let head_after = read_head_raw(&tx, &schema).await?;
        let heads = ArchiveHeads {
            documents: head_after.doc_rev,
            memory: head_after.memory_rev,
        };

        let actual_cont = if let Some(exp) = expected_content_digest {
            let mut hasher = ContentDigestHasher::new();
            stream_space_items_in_tx(&tx, &schema, &space_id, &keys, &head_after, &mut |it, ph| {
                hasher.push(&it, ph)
            })
            .await?;
            let actual = hasher.finish();
            if &actual != exp {
                return Err(StoreError::invalid(format!(
                    "restored content digest mismatch before commit (expected {}, got {})",
                    exp.as_str(),
                    actual.as_str()
                )));
            }
            Some(actual)
        } else {
            None
        };

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(PgImportReport {
            heads,
            archive_digest: None,
            content_digest: actual_cont,
        })
    });
    lease.release();
    if res.is_ok() {
        ctx.id_cache.clear();
    }
    res
}

/// Re-seal a live embedded AD v1 [`ArchiveItem::Memory`] into native PostgreSQL AD v2 (section 4.9:
/// "a move re-seals under the target's version") using the record's in-process [`DataKey`].
///
/// Sets `memory_records.stored_bytes` to the 256-byte-bucketed AD v2 ciphertext length (preserving
/// section 4.12's padding-only size disclosure) while preserving the original `storedBytes` in
/// `rec_mirror.meta._archivedStoredBytes` so PostgreSQL's `content_digest` stays bit-for-bit
/// identical to the embedded source's `content_digest`.
///
/// Non-live items or items already at `aad == 2` are returned unchanged.
///
/// # Errors
/// [`StoreError::SealInvalid`] if authentication fails; [`StoreError::Invalid`] or
/// [`StoreError::Corrupt`] on malformed metadata.
pub fn reseal_archived_memory_v1_to_v2(
    space_id: &str,
    item: ArchiveItem,
    rk: &DataKey,
) -> Result<ArchiveItem, StoreError> {
    let ArchiveItem::Memory {
        id,
        version,
        state: MemoryArchiveState::Live,
        metadata,
        sealed,
        aad,
        capture_erased,
    } = item
    else {
        return Ok(item);
    };
    if aad != 1 {
        return Ok(ArchiveItem::Memory {
            id,
            version,
            state: MemoryArchiveState::Live,
            metadata,
            sealed,
            aad,
            capture_erased,
        });
    }

    let obj = metadata
        .as_object()
        .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
    let req_str = |k: &str| -> Result<String, StoreError> {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| StoreError::invalid(format!("memory metadata missing `{k}`")))
    };
    let opt_str =
        |k: &str| -> Option<String> { obj.get(k).and_then(Value::as_str).map(str::to_owned) };
    let req_i64 = |k: &str| -> Result<i64, StoreError> {
        obj.get(k)
            .and_then(Value::as_i64)
            .ok_or_else(|| StoreError::invalid(format!("memory metadata missing `{k}`")))
    };
    let opt_i64 = |k: &str| -> Option<i64> { obj.get(k).and_then(Value::as_i64) };

    let class = req_str("class")?;
    let owner = req_str("owner")?;
    let sensitivity = req_str("sensitivity")?;
    let authority = req_str("authority")?;
    let expires_at = req_i64("expires")?;
    let created_rev = req_i64("createdRev")?;
    let orig_stored_bytes = req_i64("storedBytes")?;
    let valid_from = req_i64("validFrom")?;
    let recorded_at = req_i64("recordedAt")?;

    let access_arr: Vec<String> = serde_json::from_value(
        obj.get("access")
            .cloned()
            .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
    )
    .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
    let validated_access = AccessSet::new(access_arr)?;
    let canonical_access = canonical_access_tokens(validated_access.tokens());

    let body_b64 = sealed
        .get("body")
        .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
    let body_blob_v1 = base64url_decode(body_b64)?;
    let body_plain = Zeroizing::new(
        open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V1,
                space_id,
                record_id: &id,
                owner: &owner,
                part: MemorySealPart::Body,
                mirror_sha256: None,
            },
            &body_blob_v1,
        )
        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?,
    );
    let parsed = parse_body_plain(&id, &body_plain)?;
    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
    let tok_counts = [
        i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
    ];

    let ver_plain = Zeroizing::new(match sealed.get("version") {
        Some(ver_b64) if !ver_b64.is_empty() => {
            let ver_blob_v1 = base64url_decode(ver_b64)?;
            open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: AAD_VERSION_V1,
                    space_id,
                    record_id: &id,
                    owner: &owner,
                    part: MemorySealPart::Version(version),
                    mirror_sha256: None,
                },
                &ver_blob_v1,
            )
            .map_err(|_| StoreError::SealInvalid { id: id.clone() })?
        }
        _ => b"null".to_vec(),
    });

    let agent_obj: Option<Actor> = obj
        .get("agent")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|e| StoreError::invalid(format!("memory agent: {e}")))?;
    let flag_names: Vec<String> = obj
        .get("flags")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| StoreError::invalid(format!("memory flags: {e}")))?
        .unwrap_or_default();
    let flags_parsed: Vec<MemoryFlag> = flag_names
        .iter()
        .map(|n| {
            MemoryFlag::parse(n).ok_or_else(|| StoreError::invalid(format!("unknown flag `{n}`")))
        })
        .collect::<Result<_, _>>()?;
    let flags_mask = encode_memory_flags(&flags_parsed);
    let flagged = obj
        .get("flagged")
        .and_then(Value::as_bool)
        .unwrap_or(!flags_parsed.is_empty());
    let supersedes: Vec<String> = obj
        .get("supersedes")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| StoreError::invalid(format!("memory supersedes: {e}")))?
        .unwrap_or_default();
    let observations: Vec<StoredObservation> = obj
        .get("observations")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|o| StoredObservation {
                    session: o.get("session").and_then(Value::as_str).map(str::to_owned),
                    at: o.get("at").and_then(Value::as_i64).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();

    let extra = MemoryRecordExtra {
        agent: agent_obj.clone(),
        supersedes,
        observations,
    };
    let mut extra_val = serde_json::to_value(&extra)
        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;
    if let Some(map) = extra_val.as_object_mut() {
        map.insert(
            "_archivedStoredBytes".to_owned(),
            Value::from(orig_stored_bytes),
        );
    }

    // Native PostgreSQL AD v2 ciphertext length: 256-byte padded plaintext (including the 4-byte
    // length prefix) + 41 bytes of framing (1 version + 24 nonce + 16 tag), matching
    // `memory/write.rs`.
    let padded_body_len =
        crate::seal::padded_len(body_plain.len(), crate::seal::PaddingBucket::Content)?
            + 1
            + 24
            + 16;
    let bucketed_body_len = i64::try_from(padded_body_len)
        .map_err(|_| StoreError::TooLarge("memory body length overflow".to_owned()))?;

    let rec_mirror = MemoryRecordMirror {
        record_id: id.clone(),
        class,
        owner: owner.clone(),
        project: opt_str("project"),
        agent_id: opt_str("agentId"),
        agent: canonical_actor_string(agent_obj.as_ref())?,
        session: opt_str("session"),
        capture_key: opt_str("captureKey"),
        content_hash: Some(parsed.content_hash.as_str().to_owned()),
        tags: canonical_access_tokens(&parsed.tags),
        flags: flags_mask,
        flagged,
        expires_at,
        created_rev,
        stored_bytes: bucketed_body_len,
        sensitivity,
        aad_version: AAD_VERSION_V2,
        access: canonical_access.clone(),
        meta: Some(extra_val),
    };
    let (rec_sm, rec_sha) =
        seal_mirror(rk, space_id, "memory_records", AAD_VERSION_V2, &rec_mirror)?;
    let sealed_body_v2 = seal_memory_part(
        rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V2,
            space_id,
            record_id: &id,
            owner: &owner,
            part: MemorySealPart::Body,
            mirror_sha256: Some(&rec_sha),
        },
        &body_plain,
    )?;
    debug_assert_eq!(sealed_body_v2.len(), padded_body_len);

    let env: Envelope = serde_json::from_value(
        obj.get("envelope")
            .cloned()
            .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?,
    )
    .map_err(|e| StoreError::invalid(format!("memory envelope: {e}")))?;
    let ver_extra = MemoryVersionExtra {
        envelope: env,
        inv_by: opt_str("invBy"),
        inv_reason: opt_str("invReason"),
        superseded_by: opt_str("supersededBy"),
    };
    let ver_extra_val = serde_json::to_value(&ver_extra)
        .map_err(|e| StoreError::Corrupt(format!("ver extra json: {e}")))?;
    let ver_mirror = MemoryVersionMirror {
        record_id: id.clone(),
        record_version: i64::from(version),
        valid_from,
        valid_until: opt_i64("validUntil"),
        recorded_at,
        recorded_until: opt_i64("recordedUntil"),
        authority,
        inv_at: opt_i64("invAt"),
        subject_tokens: tok_counts[0],
        tags_tokens: tok_counts[1],
        text_tokens: tok_counts[2],
        aad_version: AAD_VERSION_V2,
        access: canonical_access,
        meta: Some(ver_extra_val),
    };
    let (ver_sm, ver_sha) =
        seal_mirror(rk, space_id, "memory_versions", AAD_VERSION_V2, &ver_mirror)?;
    let sealed_ver_v2 = seal_memory_part(
        rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V2,
            space_id,
            record_id: &id,
            owner: &owner,
            part: MemorySealPart::Version(version),
            mirror_sha256: Some(&ver_sha),
        },
        &ver_plain,
    )?;

    let mut new_sealed = BTreeMap::new();
    new_sealed.insert("body".to_owned(), base64url_encode(&sealed_body_v2));
    new_sealed.insert("version".to_owned(), base64url_encode(&sealed_ver_v2));
    new_sealed.insert("recordMirror".to_owned(), base64url_encode(&rec_sm));
    new_sealed.insert("versionMirror".to_owned(), base64url_encode(&ver_sm));

    Ok(ArchiveItem::Memory {
        id,
        version,
        state: MemoryArchiveState::Live,
        metadata,
        sealed: new_sealed,
        aad: 2,
        capture_erased,
    })
}
