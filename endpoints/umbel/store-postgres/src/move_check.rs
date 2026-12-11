//! Bounded-memory PostgreSQL space integrity verification (`check_pg_space_streaming`) and
//! auxiliary live-space move state transfer (`export_pg_move_aux`, `import_pg_move_aux_for_move`)
//! for phase 6 step 7 space moves (section 6.3).

use std::collections::{HashMap, HashSet};

use tokio_postgres::{Row, Transaction};
use umbel_store::archive::{MoveAuxState, MoveErasureAck, MoveRecordKind};
use umbel_store::memory::{EraseDryRun, EraseRequest};
use umbel_store::{
    ChangeKind, CheckFinding, CheckReport, CheckSeverity, Rev, StoreError, record_target,
};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, open_change_full, open_document_full,
    open_record_full,
};
use crate::epoch_retry::{EpochNeed, missing_epochs};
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
use crate::schema::SchemaName;
use crate::space::{EpochKeyMap, PgSpaceContext, parse_rev_i64};
use crate::tx::{
    HeadRow, TxAccess, TxMode, begin_read_tx, begin_write_tx, check_readable_head, lock_head,
    read_head_raw,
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
    let move_auth = if ctx.needs_move_auth_preload() || hint.store_id.starts_with("mv:") {
        Some(ctx.load_move_auth_keys()?)
    } else {
        None
    };

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    let (mut report, index_seal_errors) =
        ctx.retry_epochs::<(CheckReport, Vec<String>)>(&mut keys, |keys| {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let ctx_c = ctx.clone();
            let move_auth_c = move_auth.clone();
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = check_readable_head(&tx, &schema_c).await?;
                ctx_c
                    .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                    .await?;
                let missing = missing_epochs(&head, &keys_c, EpochNeed::Live);
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                check_space_in_tx(tx, &head, &schema_c, &space_c, &keys_c, CheckRows::Paged)
                    .await
                    .map(Ok)
            })
        })?;
    append_index_check_findings(&mut report, &index_seal_errors, index);
    Ok(report)
}

/// How [`check_space_in_tx`] reads the document, record, change and graph rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckRows {
    /// Fetch every row before the memory, index and lane checks, commit, then verify the rows
    /// (`PgSpaceAdmin::check`).
    Fetched,
    /// Page each table through a 64-row cursor after the memory, index and lane checks and
    /// before the commit, holding only compact metadata (`check_pg_space_streaming`).
    Paged,
}

type ExpectedRows = HashMap<String, (Rev, Option<String>, Vec<String>)>;

/// The row-by-row verification shared by both checks: change-log density and replay, both
/// directions of the document and record comparison, and graph row seals.
struct RowChecker<'a> {
    space_id: &'a str,
    keys: &'a EpochKeyMap,
    head_rev: Rev,
    seal_errors: Vec<String>,
    access_errors: Vec<String>,
    log_errors: Vec<String>,
    expected_docs: ExpectedRows,
    expected_records: ExpectedRows,
    verified_changes: u64,
    expected_rev: u64,
    seen_docs: HashSet<String>,
    seen_records: HashSet<String>,
}

impl RowChecker<'_> {
    /// 1. Open and verify a change row (in revision order); check revision density
    ///    1..=head.doc_rev and replay the log to derive the expected live documents and records,
    ///    including canonical access sets, catching revived deleted rows, rolled-back versions,
    ///    withheld or missing rows and change/row access disagreement.
    fn change(&mut self, row: Row) {
        match open_change_full(&row, self.space_id, self.keys) {
            Ok((change, mirror)) => {
                if mirror.access.is_empty() {
                    self.access_errors.push(format!("change {}", change.rev));
                }
                if change.rev != self.expected_rev && self.log_errors.is_empty() {
                    self.log_errors.push(format!(
                        "change revisions are not dense: expected {}, found {}",
                        self.expected_rev, change.rev
                    ));
                }
                self.expected_rev = change.rev.saturating_add(1);
                self.verified_changes += 1;
                match change.kind {
                    ChangeKind::Put => {
                        self.expected_docs.insert(
                            change.target,
                            (change.rev, change.content_hash, mirror.access),
                        );
                    }
                    ChangeKind::Delete => match self.expected_docs.remove(&change.target) {
                        Some((_, prev_hash, prev_access)) => {
                            if mirror.access != prev_access {
                                self.access_errors.push(format!(
                                    "delete change {} access disagrees with deleted document `{}`",
                                    change.rev, change.target
                                ));
                            }
                            match (&change.content_hash, &prev_hash) {
                                (Some(dh), Some(ph)) if dh == ph => {}
                                _ if self.log_errors.len() < 10 => {
                                    self.log_errors.push(format!(
                                        "delete change {} hash is missing or disagrees with deleted document `{}`",
                                        change.rev, change.target
                                    ));
                                }
                                _ => {}
                            }
                        }
                        None if self.log_errors.len() < 10 => {
                            self.log_errors.push(format!(
                                "delete change {} targets `{}` with no live document",
                                change.rev, change.target
                            ));
                        }
                        None => {}
                    },
                    ChangeKind::Record => {
                        self.expected_records.insert(
                            change.target,
                            (change.rev, change.content_hash, mirror.access),
                        );
                    }
                    ChangeKind::Standing => {}
                }
            }
            Err(err) => {
                if self.seal_errors.len() < 10 {
                    self.seal_errors
                        .push(format!("changes row failed verification: {err}"));
                }
            }
        }
    }

    fn end_changes(&mut self) {
        if self.verified_changes != self.head_rev && self.log_errors.is_empty() {
            self.log_errors.push(format!(
                "head.doc_rev ({}) disagrees with dense change log count ({})",
                self.head_rev, self.verified_changes
            ));
        }
    }

    /// 2. Open and verify a document row and compare it (rev, hash and canonical access set)
    ///    against the replayed change log, detecting duplicate ids across live epochs.
    fn document(&mut self, row: Row) {
        match open_document_full(&row, self.space_id, self.keys) {
            Ok((doc, opened)) => {
                if opened.mirror.access.is_empty() {
                    self.access_errors.push(format!("document {}", doc.id));
                }
                if !self.seen_docs.insert(doc.id.clone()) {
                    self.log_errors.push(format!(
                        "duplicate document `{}` present across live epochs",
                        doc.id
                    ));
                }
                if doc.rev > self.head_rev {
                    self.log_errors.push(format!(
                        "document `{}` rev ({}) is past head ({})",
                        doc.id, doc.rev, self.head_rev
                    ));
                } else {
                    match self.expected_docs.get(&doc.id) {
                        Some((exp_rev, Some(exp_hash), exp_access))
                            if *exp_rev == doc.rev && exp_hash == doc.content_hash.as_str() =>
                        {
                            if *exp_access != opened.mirror.access {
                                self.access_errors.push(format!(
                                    "document `{}` access disagrees with change {}",
                                    doc.id, doc.rev
                                ));
                            }
                        }
                        Some((exp_rev, _, _)) => {
                            self.log_errors.push(format!(
                                "document `{}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                doc.id, doc.rev
                            ));
                        }
                        None => {
                            self.log_errors.push(format!(
                                "document `{}` exists on disk but is deleted or absent in the change log",
                                doc.id
                            ));
                        }
                    }
                }
            }
            Err(err) => {
                if self.seal_errors.len() < 10 {
                    self.seal_errors
                        .push(format!("documents row failed verification: {err}"));
                }
            }
        }
    }

    /// The other direction: every document live in the change log is on disk.
    fn end_documents(&mut self) {
        let expected_docs = std::mem::take(&mut self.expected_docs);
        let seen_docs = std::mem::take(&mut self.seen_docs);
        for exp_id in expected_docs.keys() {
            if !seen_docs.contains(exp_id) && self.log_errors.len() < 10 {
                self.log_errors.push(format!(
                    "document `{exp_id}` is live in the change log but missing from documents"
                ));
            }
        }
    }

    /// 3. Open and verify a record row and compare it (rev, hash and canonical access set)
    ///    against the replayed change log, detecting duplicate ids across live epochs.
    fn record(&mut self, row: Row) {
        match open_record_full(&row, self.space_id, self.keys) {
            Ok((rec, mirror, _, _, _)) => {
                let target = record_target(&rec.ns, &rec.kind, &rec.id);
                if mirror.access.is_empty() {
                    self.access_errors.push(format!("record {target}"));
                }
                if !self.seen_records.insert(target.clone()) {
                    self.log_errors.push(format!(
                        "duplicate record `{target}` present across live epochs"
                    ));
                }
                if rec.rev > self.head_rev {
                    self.log_errors.push(format!(
                        "record `{target}` rev ({}) is past head ({})",
                        rec.rev, self.head_rev
                    ));
                } else {
                    match self.expected_records.get(&target) {
                        Some((exp_rev, Some(exp_hash), exp_access))
                            if *exp_rev == rec.rev && exp_hash == rec.content_hash.as_str() =>
                        {
                            if *exp_access != mirror.access {
                                self.access_errors.push(format!(
                                    "record `{target}` access disagrees with change {}",
                                    rec.rev
                                ));
                            }
                        }
                        Some((exp_rev, _, _)) => {
                            self.log_errors.push(format!(
                                "record `{target}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                rec.rev
                            ));
                        }
                        None => {
                            self.log_errors.push(format!(
                                "record `{target}` exists on disk but has no matching change log entry"
                            ));
                        }
                    }
                }
            }
            Err(err) => {
                if self.seal_errors.len() < 10 {
                    self.seal_errors
                        .push(format!("records row failed verification: {err}"));
                }
            }
        }
    }

    /// The other direction: every record live in the change log is on disk.
    fn end_records(&mut self) {
        let expected_records = std::mem::take(&mut self.expected_records);
        let seen_records = std::mem::take(&mut self.seen_records);
        for exp_target in expected_records.keys() {
            if !seen_records.contains(exp_target) && self.log_errors.len() < 10 {
                self.log_errors.push(format!(
                    "record `{exp_target}` is live in the change log but missing from records"
                ));
            }
        }
    }

    /// 4. Open and verify a graph node row.
    fn graph_node(&mut self, row: Row) {
        if let Err(err) = open_graph_node_row(&row, self.space_id, self.keys)
            && self.seal_errors.len() < 10
        {
            self.seal_errors
                .push(format!("graph_nodes row failed verification: {err}"));
        }
    }

    /// 4. Open and verify a graph edge row.
    fn graph_edge(&mut self, row: Row) {
        if let Err(err) = open_graph_edge_row(&row, self.space_id, self.keys)
            && self.seal_errors.len() < 10
        {
            self.seal_errors
                .push(format!("graph_edges row failed verification: {err}"));
        }
    }

    /// Emit the `store.seals`, `store.postgres`, `store.access` and `store.revisions` findings.
    fn finish(self, findings: &mut Vec<CheckFinding>, graph_rev: Rev, index_rev: Rev) {
        let head_rev = self.head_rev;
        if self.seal_errors.is_empty() {
            findings.push(finding_pass(
                "store.seals",
                "every sealed row and canonical mirror opened and verified",
            ));
        } else {
            findings.push(finding_fail(
                "store.seals",
                self.seal_errors.join("; "),
                "Restore the space from a verified store-backup or inspect for database tampering.",
            ));
        }
        if self.log_errors.is_empty() {
            findings.push(finding_pass(
                "store.postgres",
                "revisions are dense and every document and record matches the change log",
            ));
        } else {
            findings.push(finding_fail(
                "store.postgres",
                self.log_errors.join("; "),
                "Restore the space from a verified store-backup.",
            ));
        }
        if self.access_errors.is_empty() {
            findings.push(finding_pass(
                "store.access",
                "every document, record and change carries at least one access token",
            ));
        } else {
            findings.push(finding_fail(
                "store.access",
                format!(
                    "rows without an access token: {}",
                    self.access_errors.join(", ")
                ),
                "Restore the space from a verified store-backup.",
            ));
        }
        if graph_rev > head_rev || index_rev > head_rev {
            findings.push(finding_fail(
                "store.revisions",
                format!(
                    "the graph ({graph_rev}) or index ({index_rev}) is ahead of head ({head_rev})"
                ),
                "Rebuild derived data or restore from a store-backup.",
            ));
        } else if graph_rev < head_rev || index_rev < head_rev {
            findings.push(finding_warn(
                "store.revisions",
                format!(
                    "the graph ({graph_rev}) or index ({index_rev}) is behind head ({head_rev})"
                ),
                "Run knowledge-index (or knowledge-refresh) to catch up.",
            ));
        } else {
            findings.push(finding_pass(
                "store.revisions",
                format!("the graph and index reflect head ({head_rev})"),
            ));
        }
    }
}

/// Run `query` through the server-side cursor `cursor` and hand each row to `each`,
/// [`STREAM_BATCH_SIZE`] rows at a time.
async fn page_rows(
    tx: &Transaction<'_>,
    cursor: &str,
    query: &str,
    mut each: impl FnMut(Row),
) -> Result<(), StoreError> {
    tx.execute(
        &format!("DECLARE {cursor} NO SCROLL CURSOR FOR {query}"),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(&format!("FETCH {STREAM_BATCH_SIZE} FROM {cursor}"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            each(row);
        }
    }
    tx.execute(&format!("CLOSE {cursor}"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

async fn query_rows(tx: &Transaction<'_>, query: &str) -> Result<Vec<Row>, StoreError> {
    tx.query(query, &[]).await.map_err(|e| map_pg_error(&e))
}

/// The one PostgreSQL space integrity check, shared by `PgSpaceAdmin::check` and
/// [`check_pg_space_streaming_with_index`]. It runs in the caller's read transaction, whose
/// head and epochs the caller has already checked, and commits it; `rows` keeps each caller's
/// query order and commit point. It returns the report and the index seal errors for
/// [`append_index_check_findings`].
pub(crate) async fn check_space_in_tx(
    tx: Transaction<'_>,
    head: &HeadRow,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    rows: CheckRows,
) -> Result<(CheckReport, Vec<String>), StoreError> {
    let s = schema.as_str();
    let graph_rev = parse_rev_i64(
        tx.query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0),
    )?;
    let index_rev = parse_rev_i64(
        tx.query_one(
            &format!("SELECT applied_rev FROM {s}.index_meta WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0),
    )?;

    let doc_query = format!("SELECT {DOC_FULL_SELECT} FROM {s}.documents");
    let rec_query = format!("SELECT {RECORD_FULL_SELECT} FROM {s}.records");
    let ch_query = format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC");
    let node_query = format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes");
    let edge_query = format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges");
    let fetched = match rows {
        CheckRows::Fetched => Some((
            query_rows(&tx, &doc_query).await?,
            query_rows(&tx, &rec_query).await?,
            query_rows(&tx, &ch_query).await?,
            query_rows(&tx, &node_query).await?,
            query_rows(&tx, &edge_query).await?,
        )),
        CheckRows::Paged => None,
    };

    let mem_check =
        crate::memory::archive::check_memory_in_tx(&tx, s, space_id, head, keys).await?;

    let mut findings = Vec::new();
    let mut index_seal_errors: Vec<String> = Vec::new();
    // Verify sealed index tables inside the same REPEATABLE READ snapshot using its own error
    // cap so damaged index rows cannot crowd out document/record seal failures in `store.seals`.
    verify_index_tables_in_tx(&tx, schema, space_id, keys, &mut index_seal_errors, 10).await?;
    crate::lane::check::verify_lane_tables_in_tx(&tx, schema, space_id, keys, &mut findings)
        .await?;

    let mut checker = RowChecker {
        space_id,
        keys,
        head_rev: head.doc_rev,
        seal_errors: mem_check.seal_errors,
        access_errors: mem_check.access_errors,
        log_errors: mem_check.log_errors,
        expected_docs: HashMap::new(),
        expected_records: HashMap::new(),
        verified_changes: 0,
        expected_rev: 1,
        seen_docs: HashSet::new(),
        seen_records: HashSet::new(),
    };
    match fetched {
        Some((doc_rows, rec_rows, ch_rows, node_rows, edge_rows)) => {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            ch_rows.into_iter().for_each(|row| checker.change(row));
            checker.end_changes();
            doc_rows.into_iter().for_each(|row| checker.document(row));
            checker.end_documents();
            rec_rows.into_iter().for_each(|row| checker.record(row));
            checker.end_records();
            node_rows
                .into_iter()
                .for_each(|row| checker.graph_node(row));
            edge_rows
                .into_iter()
                .for_each(|row| checker.graph_edge(row));
        }
        None => {
            page_rows(&tx, "umbel_chk_ch_cur", &ch_query, |row| {
                checker.change(row)
            })
            .await?;
            checker.end_changes();
            page_rows(&tx, "umbel_chk_doc_cur", &doc_query, |row| {
                checker.document(row)
            })
            .await?;
            checker.end_documents();
            page_rows(&tx, "umbel_chk_rec_cur", &rec_query, |row| {
                checker.record(row)
            })
            .await?;
            checker.end_records();
            page_rows(&tx, "umbel_chk_gn_cur", &node_query, |row| {
                checker.graph_node(row)
            })
            .await?;
            page_rows(&tx, "umbel_chk_ge_cur", &edge_query, |row| {
                checker.graph_edge(row)
            })
            .await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
        }
    }
    checker.finish(&mut findings, graph_rev, index_rev);
    Ok((CheckReport { findings }, index_seal_errors))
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
    let move_auth = if ctx.needs_move_auth_preload() || hint.store_id.starts_with("mv:") {
        Some(ctx.load_move_auth_keys()?)
    } else {
        None
    };

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.retry_epochs(&mut keys, |keys| {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let ctx_c = ctx.clone();
        let move_auth_c = move_auth.clone();
        ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = check_readable_head(&tx, &schema_c).await?;
            ctx_c
                .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                .await?;
            let missing = missing_epochs(&head, &keys_c, EpochNeed::Live);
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
        })
    })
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
