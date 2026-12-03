//! Bounded-memory PostgreSQL space integrity verification (`check_pg_space_streaming`) and
//! auxiliary live-space move state transfer (`export_pg_move_aux`, `import_pg_move_aux_for_move`)
//! for phase 6 step 7 space moves (section 6.3).

use std::collections::{HashMap, HashSet};

use umbel_store::archive::{MoveAuxState, MoveErasureAck, MoveRecordKind};
use umbel_store::memory::{EraseDryRun, EraseRequest};
use umbel_store::{
    ChangeKind, CheckFinding, CheckReport, CheckSeverity, Rev, StoreError, record_target,
};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, open_change_full, open_document_full,
    open_record_full,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, open_graph_edge_row, open_graph_node_row,
};
use crate::index::codec::verify_index_tables_in_tx;
use crate::memory::codec::{
    DRY_RUN_REQUEST_PREFIX, ERASE_REQ_SELECT, MemoryErasePayload, MemoryOutboxPayload,
    OUTBOX_LOG_INSTANCE, OUTBOX_SELECT, erase_dry_run_to_payload, notice_from_outbox,
    open_erase_request_row, open_outbox_row, outbox_cursor_seq, random_dry_run_id,
    seal_erase_request_row, seal_outbox_row,
};
use crate::move_stream::{STREAM_BATCH_SIZE, discover_legacy_kind_decls_in_tx};
use crate::rotation::RotationLease;
use crate::space::{MAX_EPOCH_RETRIES, PgSpaceContext, parse_rev_i64, sorted_epochs};
use crate::tx::{
    TxAccess, TxMode, begin_read_tx, begin_write_tx, check_readable_head, lock_head, read_head_raw,
};

fn finding_pass(id: &str, message: impl Into<String>) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Pass,
        message: message.into(),
        suggestion: None,
    }
}

fn finding_warn(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Warn,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

fn finding_fail(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Fail,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

/// Append the final `store.index` findings shared by `PgSpaceAdmin::check` and
/// `check_pg_space_streaming_with_index` so move verification and first-open switch enforce the
/// exact same sealed-row, deferred-purge, and live-segment checksum checks as ordinary `check()`.
pub(crate) fn append_index_check_findings(
    report: &mut CheckReport,
    index_seal_errors: &[String],
    index: Option<&crate::PgIndex>,
) {
    const INDEX_ADVICE: &str = "The index is derived data: run knowledge-index rebuild=true.";
    if !index_seal_errors.is_empty() {
        report.findings.push(finding_fail(
            "store.index",
            format!(
                "sealed index rows failed verification: {}",
                index_seal_errors.join("; ")
            ),
            INDEX_ADVICE,
        ));
    } else if let Some(idx) = index {
        if let Some(purge_err) = idx.last_purge_error() {
            report.findings.push(finding_fail(
                "store.index",
                format!("deferred index purge verification failed: {purge_err}"),
                INDEX_ADVICE,
            ));
        } else {
            match idx.check() {
                Ok(check) if check.damaged.is_empty() => {
                    report.findings.push(finding_pass(
                        "store.index",
                        "every live lexical index segment checksum verified",
                    ));
                }
                Ok(check) => {
                    report.findings.push(finding_fail(
                        "store.index",
                        format!("damaged index segment files: {}", check.damaged.join(", ")),
                        INDEX_ADVICE,
                    ));
                }
                Err(err) => {
                    report.findings.push(finding_fail(
                        "store.index",
                        format!("lexical index verification failed: {err}"),
                        INDEX_ADVICE,
                    ));
                }
            }
        }
    }
}

/// Run a full PostgreSQL space integrity check inside ONE `REPEATABLE READ READ ONLY` transaction
/// using strictly 64-row server-side cursors for `changes`, `documents`, `records`, `graph_nodes`,
/// `graph_edges`, and memory tables so verification during `store-move` and switch never
/// materializes full document/record/memory bodies in RAM.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Busy`], [`StoreError::Unavailable`], or keyring/DB errors.
pub fn check_pg_space_streaming(ctx: &PgSpaceContext) -> Result<CheckReport, StoreError> {
    check_pg_space_streaming_with_index(ctx, None)
}

/// Like [`check_pg_space_streaming`], additionally running the same deferred-purge and live
/// lexical index segment checksum verification as [`crate::PgSpaceAdmin::check`] when `index` is
/// supplied (`#196`).
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Busy`], [`StoreError::Unavailable`], or keyring/DB errors.
pub fn check_pg_space_streaming_with_index(
    ctx: &PgSpaceContext,
    index: Option<&crate::PgIndex>,
) -> Result<CheckReport, StoreError> {
    umbel_store::blocking::check()?;
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let move_auth = if ctx.needs_move_auth_preload() || hint.store_id.starts_with("mv:") {
        Some(ctx.load_move_auth_keys()?)
    } else {
        None
    };

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();
        let move_auth_c = move_auth.clone();

        let outcome: Result<(CheckReport, Vec<String>), Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = check_readable_head(&tx, &schema_c).await?;
                ctx_c
                    .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                    .await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let keys_ref = &keys_c;
                let s = schema_c.as_str();

                let graph_rev = parse_rev_i64(
                    tx.query_one(
                        &format!(
                            "SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0),
                )?;
                let index_rev = parse_rev_i64(
                    tx.query_one(
                        &format!(
                            "SELECT applied_rev FROM {s}.index_meta \
                             WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0),
                )?;

                let mem_check = crate::memory::archive::check_memory_in_tx(
                    &tx, s, &space_c, &head, keys_ref,
                )
                .await?;

                let mut findings = Vec::new();
                let mut seal_errors: Vec<String> = mem_check.seal_errors;
                let mut index_seal_errors: Vec<String> = Vec::new();
                let mut access_errors: Vec<String> = mem_check.access_errors;
                let mut log_errors: Vec<String> = mem_check.log_errors;

                verify_index_tables_in_tx(
                    &tx,
                    &schema_c,
                    &space_c,
                    keys_ref,
                    &mut index_seal_errors,
                    10,
                )
                .await?;

                crate::lane::check::verify_lane_tables_in_tx(
                    &tx,
                    &schema_c,
                    &space_c,
                    keys_ref,
                    &mut findings,
                )
                .await?;

                // 1. Page `changes` in revision order (64 rows at a time), retaining only compact
                //    metadata needed for cross-row comparison.
                let mut expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)> =
                    HashMap::new();
                let mut expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)> =
                    HashMap::new();
                let mut verified_changes = 0u64;
                let mut expected_rev = 1u64;

                tx.execute(
                    &format!(
                        "DECLARE umbel_chk_ch_cur NO SCROLL CURSOR FOR \
                         SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                loop {
                    let rows = tx
                        .query(
                            &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_chk_ch_cur"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        break;
                    }
                    for row in rows {
                        match open_change_full(&row, &space_c, keys_ref) {
                            Ok((change, mirror)) => {
                                if mirror.access.is_empty() {
                                    access_errors.push(format!("change {}", change.rev));
                                }
                                if change.rev != expected_rev && log_errors.is_empty() {
                                    log_errors.push(format!(
                                        "change revisions are not dense: expected {expected_rev}, found {}",
                                        change.rev
                                    ));
                                }
                                expected_rev = change.rev.saturating_add(1);
                                verified_changes += 1;
                                match change.kind {
                                    ChangeKind::Put => {
                                        expected_docs.insert(
                                            change.target,
                                            (change.rev, change.content_hash, mirror.access),
                                        );
                                    }
                                    ChangeKind::Delete => match expected_docs.remove(&change.target)
                                    {
                                        Some((_, prev_hash, prev_access)) => {
                                            if mirror.access != prev_access {
                                                access_errors.push(format!(
                                                    "delete change {} access disagrees with deleted document `{}`",
                                                    change.rev, change.target
                                                ));
                                            }
                                            match (&change.content_hash, &prev_hash) {
                                                (Some(dh), Some(ph)) if dh == ph => {}
                                                _ if log_errors.len() < 10 => {
                                                    log_errors.push(format!(
                                                        "delete change {} hash is missing or disagrees with deleted document `{}`",
                                                        change.rev, change.target
                                                    ));
                                                }
                                                _ => {}
                                            }
                                        }
                                        None if log_errors.len() < 10 => {
                                            log_errors.push(format!(
                                                "delete change {} targets `{}` with no live document",
                                                change.rev, change.target
                                            ));
                                        }
                                        None => {}
                                    },
                                    ChangeKind::Record => {
                                        expected_records.insert(
                                            change.target,
                                            (change.rev, change.content_hash, mirror.access),
                                        );
                                    }
                                    ChangeKind::Standing => {}
                                }
                            }
                            Err(err) => {
                                if seal_errors.len() < 10 {
                                    seal_errors
                                        .push(format!("changes row failed verification: {err}"));
                                }
                            }
                        }
                    }
                }
                tx.execute("CLOSE umbel_chk_ch_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                if verified_changes != head.doc_rev && log_errors.is_empty() {
                    log_errors.push(format!(
                        "head.doc_rev ({}) disagrees with dense change log count ({verified_changes})",
                        head.doc_rev
                    ));
                }

                // 2. Page `documents` 64 rows at a time, dropping each body immediately.
                let mut seen_docs: HashSet<String> = HashSet::with_capacity(expected_docs.len());
                tx.execute(
                    &format!(
                        "DECLARE umbel_chk_doc_cur NO SCROLL CURSOR FOR \
                         SELECT {DOC_FULL_SELECT} FROM {s}.documents"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                loop {
                    let rows = tx
                        .query(
                            &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_chk_doc_cur"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        break;
                    }
                    for row in rows {
                        match open_document_full(&row, &space_c, keys_ref) {
                            Ok((doc, opened)) => {
                                if opened.mirror.access.is_empty() {
                                    access_errors.push(format!("document {}", doc.id));
                                }
                                if !seen_docs.insert(doc.id.clone()) {
                                    log_errors.push(format!(
                                        "duplicate document `{}` present across live epochs",
                                        doc.id
                                    ));
                                }
                                if doc.rev > head.doc_rev {
                                    log_errors.push(format!(
                                        "document `{}` rev ({}) is past head ({})",
                                        doc.id, doc.rev, head.doc_rev
                                    ));
                                } else {
                                    match expected_docs.get(&doc.id) {
                                        Some((exp_rev, Some(exp_hash), exp_access))
                                            if *exp_rev == doc.rev
                                                && exp_hash == doc.content_hash.as_str() =>
                                        {
                                            if *exp_access != opened.mirror.access {
                                                access_errors.push(format!(
                                                    "document `{}` access disagrees with change {}",
                                                    doc.id, doc.rev
                                                ));
                                            }
                                        }
                                        Some((exp_rev, _, _)) => {
                                            log_errors.push(format!(
                                                "document `{}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                                doc.id, doc.rev
                                            ));
                                        }
                                        None => {
                                            log_errors.push(format!(
                                                "document `{}` exists on disk but is deleted or absent in the change log",
                                                doc.id
                                            ));
                                        }
                                    }
                                }
                            }
                            Err(err) => {
                                if seal_errors.len() < 10 {
                                    seal_errors
                                        .push(format!("documents row failed verification: {err}"));
                                }
                            }
                        }
                    }
                }
                tx.execute("CLOSE umbel_chk_doc_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                for exp_id in expected_docs.keys() {
                    if !seen_docs.contains(exp_id) && log_errors.len() < 10 {
                        log_errors.push(format!(
                            "document `{exp_id}` is live in the change log but missing from documents"
                        ));
                    }
                }

                // 3. Page `records` 64 rows at a time, dropping each body immediately.
                let mut seen_records: HashSet<String> =
                    HashSet::with_capacity(expected_records.len());
                tx.execute(
                    &format!(
                        "DECLARE umbel_chk_rec_cur NO SCROLL CURSOR FOR \
                         SELECT {RECORD_FULL_SELECT} FROM {s}.records"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                loop {
                    let rows = tx
                        .query(
                            &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_chk_rec_cur"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        break;
                    }
                    for row in rows {
                        match open_record_full(&row, &space_c, keys_ref) {
                            Ok((rec, mirror, _, _, _)) => {
                                let target = record_target(&rec.ns, &rec.kind, &rec.id);
                                if mirror.access.is_empty() {
                                    access_errors.push(format!("record {target}"));
                                }
                                if !seen_records.insert(target.clone()) {
                                    log_errors.push(format!(
                                        "duplicate record `{target}` present across live epochs"
                                    ));
                                }
                                if rec.rev > head.doc_rev {
                                    log_errors.push(format!(
                                        "record `{target}` rev ({}) is past head ({})",
                                        rec.rev, head.doc_rev
                                    ));
                                } else {
                                    match expected_records.get(&target) {
                                        Some((exp_rev, Some(exp_hash), exp_access))
                                            if *exp_rev == rec.rev
                                                && exp_hash == rec.content_hash.as_str() =>
                                        {
                                            if *exp_access != mirror.access {
                                                access_errors.push(format!(
                                                    "record `{target}` access disagrees with change {}",
                                                    rec.rev
                                                ));
                                            }
                                        }
                                        Some((exp_rev, _, _)) => {
                                            log_errors.push(format!(
                                                "record `{target}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                                rec.rev
                                            ));
                                        }
                                        None => {
                                            log_errors.push(format!(
                                                "record `{target}` exists on disk but has no matching change log entry"
                                            ));
                                        }
                                    }
                                }
                            }
                            Err(err) => {
                                if seal_errors.len() < 10 {
                                    seal_errors
                                        .push(format!("records row failed verification: {err}"));
                                }
                            }
                        }
                    }
                }
                tx.execute("CLOSE umbel_chk_rec_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                for exp_target in expected_records.keys() {
                    if !seen_records.contains(exp_target) && log_errors.len() < 10 {
                        log_errors.push(format!(
                            "record `{exp_target}` is live in the change log but missing from records"
                        ));
                    }
                }

                // 4. Page `graph_nodes` and `graph_edges` 64 rows at a time.
                tx.execute(
                    &format!(
                        "DECLARE umbel_chk_gn_cur NO SCROLL CURSOR FOR \
                         SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                loop {
                    let rows = tx
                        .query(
                            &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_chk_gn_cur"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        break;
                    }
                    for row in rows {
                        if let Err(err) = open_graph_node_row(&row, &space_c, keys_ref)
                            && seal_errors.len() < 10
                        {
                            seal_errors.push(format!("graph_nodes row failed verification: {err}"));
                        }
                    }
                }
                tx.execute("CLOSE umbel_chk_gn_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                tx.execute(
                    &format!(
                        "DECLARE umbel_chk_ge_cur NO SCROLL CURSOR FOR \
                         SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                loop {
                    let rows = tx
                        .query(
                            &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_chk_ge_cur"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        break;
                    }
                    for row in rows {
                        if let Err(err) = open_graph_edge_row(&row, &space_c, keys_ref)
                            && seal_errors.len() < 10
                        {
                            seal_errors.push(format!("graph_edges row failed verification: {err}"));
                        }
                    }
                }
                tx.execute("CLOSE umbel_chk_ge_cur", &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                if seal_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.seals",
                        "every sealed row and canonical mirror opened and verified",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.seals",
                        seal_errors.join("; "),
                        "Restore the space from a verified store-backup or inspect for database tampering.",
                    ));
                }
                if log_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.postgres",
                        "revisions are dense and every document and record matches the change log",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.postgres",
                        log_errors.join("; "),
                        "Restore the space from a verified store-backup.",
                    ));
                }
                if access_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.access",
                        "every document, record and change carries at least one access token",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.access",
                        format!("rows without an access token: {}", access_errors.join(", ")),
                        "Restore the space from a verified store-backup.",
                    ));
                }
                if graph_rev > head.doc_rev || index_rev > head.doc_rev {
                    findings.push(finding_fail(
                        "store.revisions",
                        format!(
                            "the graph ({graph_rev}) or index ({index_rev}) is ahead of head ({})",
                            head.doc_rev
                        ),
                        "Rebuild derived data or restore from a store-backup.",
                    ));
                } else if graph_rev < head.doc_rev || index_rev < head.doc_rev {
                    findings.push(finding_warn(
                        "store.revisions",
                        format!(
                            "the graph ({graph_rev}) or index ({index_rev}) is behind head ({})",
                            head.doc_rev
                        ),
                        "Run knowledge-index (or knowledge-refresh) to catch up.",
                    ));
                } else {
                    findings.push(finding_pass(
                        "store.revisions",
                        format!("the graph and index reflect head ({})", head.doc_rev),
                    ));
                }

                Ok(Ok((CheckReport { findings }, index_seal_errors)))
            })?;

        match outcome {
            Ok((mut report, index_seal_errors)) => {
                append_index_check_findings(&mut report, &index_seal_errors, index);
                return Ok(report);
            }
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Export standalone `record_kinds` declarations and unexpired `memory_erase_requests` / dry runs
/// from a PostgreSQL space inside ONE `REPEATABLE READ READ ONLY` transaction using 64-row cursors.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Busy`], [`StoreError::Corrupt`], or DB/keyring errors.
pub fn export_pg_move_aux(ctx: &PgSpaceContext, now_ms: i64) -> Result<MoveAuxState, StoreError> {
    umbel_store::blocking::check()?;
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let move_auth = if ctx.needs_move_auth_preload() || hint.store_id.starts_with("mv:") {
        Some(ctx.load_move_auth_keys()?)
    } else {
        None
    };

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();
        let move_auth_c = move_auth.clone();

        let outcome: Result<MoveAuxState, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = check_readable_head(&tx, &schema_c).await?;
            ctx_c
                .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                .await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }
            let s = schema_c.as_str();
            let mut aux = MoveAuxState::default();

            let kind_rows = tx
                .query(
                    &format!(
                        "SELECT ns, kind, decl_hash, decl_json, stale \
                         FROM {s}.record_kinds ORDER BY ns ASC, kind ASC"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut cataloged_kinds: HashSet<(String, String)> = HashSet::new();
            for row in kind_rows {
                let decl_json: String = row.get(3);
                if decl_json.is_empty() {
                    continue;
                }
                let ns: String = row.get(0);
                let kind: String = row.get(1);
                cataloged_kinds.insert((ns.clone(), kind.clone()));
                aux.record_kinds.push(MoveRecordKind {
                    ns,
                    kind,
                    decl_hash: row.get(2),
                    decl_json,
                    stale: row.get(4),
                });
            }

            // Schema-v1 migrated spaces leave empty-decl sentinels in `record_kinds` while
            // records still carry authenticated inline `standing.decl`. Content export resolves
            // those legacy declarations and target import materializes them in `record_kinds`, so
            // resolve and canonicalize any uncataloged legacy declarations here identically.
            let rec_kind_rows = tx
                .query(&format!("SELECT DISTINCT ns, kind FROM {s}.records"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            let has_uncataloged_records = rec_kind_rows.iter().any(|row| {
                let ns: String = row.get(0);
                let kind: String = row.get(1);
                !cataloged_kinds.contains(&(ns, kind))
            });
            if has_uncataloged_records {
                let legacy_decls = discover_legacy_kind_decls_in_tx(
                    &tx,
                    &schema_c,
                    &space_c,
                    &keys_c,
                    &cataloged_kinds,
                )
                .await?;
                for ((ns, kind), decl_val) in legacy_decls {
                    let decl =
                        umbel_store::lane::RecordDecl::from_json(&decl_val).map_err(|e| {
                            StoreError::Corrupt(format!(
                                "legacy inline standing decl for `{ns}/{kind}`: {e}"
                            ))
                        })?;
                    if decl.kind != kind {
                        return Err(StoreError::Corrupt(format!(
                            "legacy inline standing decl kind `{}` does not match `{ns}/{kind}`",
                            decl.kind
                        )));
                    }
                    aux.record_kinds.push(MoveRecordKind {
                        ns,
                        kind,
                        decl_hash: decl.hash().as_str().to_owned(),
                        decl_json: umbel_store::canonical_json(&decl.to_json()),
                        stale: true,
                    });
                }
            }

            tx.execute(
                &format!(
                    "DECLARE umbel_aux_er_cur NO SCROLL CURSOR FOR \
                     SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                     WHERE expires_at OPERATOR(pg_catalog.>) $1"
                ),
                &[&now_ms],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            loop {
                let rows = tx
                    .query(
                        &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_aux_er_cur"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if rows.is_empty() {
                    break;
                }
                for row in &rows {
                    let (mirror, payload) = open_erase_request_row(row, &space_c, &keys_c)?;
                    match payload {
                        MemoryErasePayload::Request { first, plan } => {
                            aux.erase_requests.push(EraseRequest {
                                id: mirror.request_id,
                                target: mirror.target,
                                plan,
                                first,
                                at: mirror.created_at,
                                expires_at: mirror.expires_at,
                            });
                        }
                        MemoryErasePayload::DryRun { eraser, plan } => {
                            aux.erase_dry_runs.push(EraseDryRun {
                                eraser,
                                target: mirror.target,
                                plan,
                                at: mirror.created_at,
                                expires_at: mirror.expires_at,
                            });
                        }
                    }
                }
            }
            tx.execute("CLOSE umbel_aux_er_cur", &[])
                .await
                .map_err(|e| map_pg_error(&e))?;

            // Export erasure-outbox notices and per-instance acknowledgement cursors (paged 64
            // rows) so caught-up instances do not re-sweep and lagging instances receive only
            // pending notices with their original sequence numbers, batches, and timestamps.
            tx.execute(
                &format!(
                    "DECLARE umbel_aux_ob_cur NO SCROLL CURSOR FOR \
                     SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox ORDER BY seq ASC"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            loop {
                let rows = tx
                    .query(
                        &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_aux_ob_cur"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if rows.is_empty() {
                    break;
                }
                for row in &rows {
                    let (mirror, payload) = open_outbox_row(row, &space_c, &keys_c)?;
                    if mirror.instance_id == OUTBOX_LOG_INSTANCE {
                        aux.erasure_notices
                            .push(notice_from_outbox(mirror, payload)?);
                    } else if let MemoryOutboxPayload::Progress { swept_seq } = payload {
                        let effective_seq = swept_seq.max(mirror.swept_at.unwrap_or(0));
                        aux.erasure_acks.push(MoveErasureAck {
                            instance: mirror.instance_id,
                            seq: effective_seq,
                        });
                    }
                }
            }
            tx.execute("CLOSE umbel_aux_ob_cur", &[])
                .await
                .map_err(|e| map_pg_error(&e))?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            aux.normalize();
            Ok(Ok(aux))
        })?;

        match outcome {
            Ok(aux) => return Ok(aux),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Import standalone `record_kinds` declarations and unexpired `memory_erase_requests` / dry runs
/// into a prepared PostgreSQL move target, bound atomically under `RotationLease` + `<schema>.head
/// FOR UPDATE` to `(expected_move_id, expected_store_id, state == 'copying')`.
///
/// # Errors
/// [`StoreError::Busy`] if the target left `copying`; [`StoreError::Invalid`] or DB/keyring errors.
pub fn import_pg_move_aux_for_move(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    aux: &MoveAuxState,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let hint = ctx.read_head_hint_raw()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let move_auth = ctx.load_move_auth_keys()?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;

    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let exp_move = expected_move_id.to_owned();
    let exp_sid = expected_store_id.to_owned();
    let ctx_c = ctx.clone();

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
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(m)
        }
    })?;
    if !missing_cur.is_empty() {
        ctx.ensure_epochs_loaded(&mut keys, &missing_cur)?;
    }

    let aux_owned = aux.clone();
    let res = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        ctx_c
            .verify_copying_move_write_locked(&tx, &head, &exp_move, &exp_sid, &move_auth)
            .await?;
        let (ek, lk) = keys
            .get(&head.current_epoch)
            .ok_or(StoreError::EpochMissing {
                epoch: head.current_epoch,
            })?;
        let s = schema.as_str();

        for rk in &aux_owned.record_kinds {
            tx.execute(
                &format!(
                    "INSERT INTO {s}.record_kinds \
                     (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
                     VALUES ($1, $2, $3, $4, $5, 1, 0, 0) \
                     ON CONFLICT (ns, kind) DO UPDATE SET \
                      decl_hash = EXCLUDED.decl_hash, \
                      decl_json = EXCLUDED.decl_json, \
                      stale = {s}.record_kinds.stale OR EXCLUDED.stale"
                ),
                &[&rk.ns, &rk.kind, &rk.decl_hash, &rk.decl_json, &rk.stale],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }

        for req in &aux_owned.erase_requests {
            req.check()?;
            let sealed = seal_erase_request_row(
                &space_id,
                head.current_epoch,
                ek,
                lk,
                &req.id,
                &req.target,
                &req.plan,
                req.at,
                req.expires_at,
                &MemoryErasePayload::Request {
                    first: req.first.clone(),
                    plan: req.plan.clone(),
                },
            )?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.memory_erase_requests \
                     (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                      wrapped_key, sealed_eraser, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) \
                     ON CONFLICT (request_id) DO NOTHING"
                ),
                &[
                    &sealed.request_id,
                    &sealed.target_lookup,
                    &sealed.plan_hash,
                    &sealed.epoch_i64,
                    &sealed.created_at,
                    &sealed.expires_at,
                    &sealed.wrapped_key,
                    &sealed.sealed_eraser,
                    &sealed.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }

        // Replace any previously imported dry-run rows atomically so retrying
        // `import_pg_move_aux_for_move` after a lost acknowledgement never duplicates single-use
        // dry runs.
        tx.execute(
            &format!(
                "DELETE FROM {s}.memory_erase_requests \
                 WHERE request_id OPERATOR(pg_catalog.~~) '{DRY_RUN_REQUEST_PREFIX}%'"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        for dr in &aux_owned.erase_dry_runs {
            dr.check()?;
            let req_id = random_dry_run_id()?;
            let sealed = seal_erase_request_row(
                &space_id,
                head.current_epoch,
                ek,
                lk,
                &req_id,
                &dr.target,
                &dr.plan,
                dr.at,
                dr.expires_at,
                &erase_dry_run_to_payload(dr),
            )?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.memory_erase_requests \
                     (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                      wrapped_key, sealed_eraser, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)"
                ),
                &[
                    &sealed.request_id,
                    &sealed.target_lookup,
                    &sealed.plan_hash,
                    &sealed.epoch_i64,
                    &sealed.created_at,
                    &sealed.expires_at,
                    &sealed.wrapped_key,
                    &sealed.sealed_eraser,
                    &sealed.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }

        // Replace any tombstone-synthesized outbox notices with the exact source erasure outbox
        // notices and per-instance acknowledgement cursors.
        tx.execute(&format!("DELETE FROM {s}.memory_erasure_outbox"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for notice in &aux_owned.erasure_notices {
            let sealed = seal_outbox_row(
                &space_id,
                head.current_epoch,
                ek,
                notice.seq,
                OUTBOX_LOG_INSTANCE,
                notice.at,
                None,
                &MemoryOutboxPayload::Notice {
                    ids: notice.ids.clone(),
                    at: notice.at,
                },
            )?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.memory_erasure_outbox \
                     (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)"
                ),
                &[
                    &sealed.seq,
                    &sealed.instance_id,
                    &sealed.epoch_i64,
                    &sealed.created_at,
                    &sealed.swept_at,
                    &sealed.wrapped_key,
                    &sealed.sealed_notice,
                    &sealed.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        for ack in &aux_owned.erasure_acks {
            let cur_seq = outbox_cursor_seq(&ack.instance);
            let sealed = seal_outbox_row(
                &space_id,
                head.current_epoch,
                ek,
                cur_seq,
                &ack.instance,
                0,
                Some(ack.seq),
                &MemoryOutboxPayload::Progress { swept_seq: ack.seq },
            )?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.memory_erasure_outbox \
                     (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)"
                ),
                &[
                    &sealed.seq,
                    &sealed.instance_id,
                    &sealed.epoch_i64,
                    &sealed.created_at,
                    &sealed.swept_at,
                    &sealed.wrapped_key,
                    &sealed.sealed_notice,
                    &sealed.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    });
    lease.release();
    res
}
