//! `PgSpaceAdmin::check()` integrity verification for all schema v2 record-lane tables
//! (`doc_standing`, `record_kinds`, `record_lane`, `record_terms`, `record_keys`,
//! `record_vectors`, `record_evidence`, `record_decisions`, `record_charges`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::admin::{CheckFinding, CheckSeverity};
use umbel_store::lane::Decision;

use crate::documents_codec::{
    DOC_HEAD_SELECT, RECORD_FULL_SELECT, doc_meta_from_head, open_document_head, open_record_full,
};
use crate::error::map_pg_error;
use crate::lane::codec::{
    DOC_STANDING_SELECT, OpenedRecordLane, RECORD_CHARGE_SELECT, RECORD_DECISION_SELECT,
    RECORD_EVIDENCE_SELECT, RECORD_LANE_SELECT, RECORD_VECTOR_SELECT, open_doc_standing_row,
    open_record_charge_row, open_record_decision_row, open_record_evidence_row,
    open_record_lane_row, open_record_vector_row, stored_doc_own_from_opt_value,
};
use crate::lane::rotation::retokenize_texts;
use crate::move_stream::STREAM_BATCH_SIZE;
use crate::schema::SchemaName;
use crate::seal::{LookupDomain, access_lookups, canonical_access_tokens, lookup_value};
use crate::space::{EpochKeyMap, parse_epoch_i64, parse_rev_i64};

struct LaneSummary {
    ns: String,
    kind: String,
    id: String,
    access: Vec<String>,
    affirmed_seq: Option<i64>,
    postings_count: i64,
}

fn push_err(findings: &mut Vec<CheckFinding>, id: &str, message: impl Into<String>) {
    findings.push(CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Fail,
        message: message.into(),
        suggestion: Some(
            "Restore the space from a verified store-backup or reindex the affected record lane."
                .to_owned(),
        ),
    });
}

/// Verify every schema v2 record-lane table's seals, mirrors, lookup values, derived indexes,
/// posting totals, charges, affirmations, and `doc_standing` consistency inside `check()`'s
/// `REPEATABLE READ READ ONLY` admin transaction, using bounded 64-row server-side cursors so
/// large record/lane/posting payloads are never materialized together in RAM.
pub(crate) async fn verify_lane_tables_in_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    findings: &mut Vec<CheckFinding>,
) -> Result<(), StoreError> {
    let s = schema.as_str();

    // 1. Verify `doc_standing` seals/mirrors and cross-check against `documents` (paged 64 rows).
    let mut docs_by_id = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_doc_cur NO SCROLL CURSOR FOR \
             SELECT {DOC_HEAD_SELECT} FROM {s}.documents"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let doc_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_doc_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if doc_rows.is_empty() {
            break;
        }
        for row in doc_rows {
            if let Ok(opened) = open_document_head(&row, space_id, keys)
                && let Ok(meta) = doc_meta_from_head(&opened)
            {
                let rev = parse_rev_i64(opened.mirror.rev).unwrap_or(0);
                let held = opened.meta.held_hash.as_deref() == Some(meta.content_hash.as_str());
                let own = stored_doc_own_from_opt_value(opened.meta.own.as_ref())
                    .ok()
                    .flatten();
                docs_by_id.insert(
                    opened.mirror.id.clone(),
                    (
                        rev,
                        opened.mirror.collection,
                        meta.content_hash.as_str().to_owned(),
                        held,
                        own,
                    ),
                );
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_doc_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut standing_docs = HashSetLike::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_dst_cur NO SCROLL CURSOR FOR \
             SELECT {DOC_STANDING_SELECT} FROM {s}.doc_standing"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let st_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_dst_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if st_rows.is_empty() {
            break;
        }
        for row in st_rows {
            match open_doc_standing_row(&row, space_id, keys) {
                Ok(opened) => {
                    standing_docs.insert(opened.attest.doc_id.clone());
                    match docs_by_id.get(&opened.attest.doc_id) {
                        None => push_err(
                            findings,
                            "lane.doc_standing_orphan",
                            format!(
                                "doc_standing row for missing document `{}`",
                                opened.attest.doc_id
                            ),
                        ),
                        Some((rev, col, hash, held, own)) => {
                            if opened.attest.rev != *rev
                                || opened.attest.collection != *col
                                || opened.attest.content_hash != *hash
                                || opened.attest.held != *held
                                || opened.attest.own != *own
                            {
                                push_err(
                                    findings,
                                    "lane.doc_standing_mismatch",
                                    format!(
                                        "doc_standing disagrees with documents row for `{}`",
                                        opened.attest.doc_id
                                    ),
                                );
                            }
                        }
                    }
                }
                Err(err) => push_err(findings, "lane.doc_standing_corrupt", err.to_string()),
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_dst_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // Load `record_kinds` up front so we know which kinds are legitimately stale (e.g. between
    // an undeclared `put_record` changing access/principal and the next `reindex_records`).
    let kind_rows = tx
        .query(
            &format!("SELECT ns, kind, postings, stale FROM {s}.record_kinds"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut kinds_info: Vec<(String, String, i64)> = Vec::with_capacity(kind_rows.len());
    let mut stale_kinds: HashSet<(String, String)> = HashSet::new();
    for row in kind_rows {
        let ns: String = row.get(0);
        let kind: String = row.get(1);
        let postings: i64 = row.get(2);
        let stale: bool = row.get(3);
        if stale {
            stale_kinds.insert((ns.clone(), kind.clone()));
        }
        kinds_info.push((ns, kind, postings));
    }

    // 2. Page `records` 64 rows at a time, retaining ONLY `(ns, kind, id) -> (rec_uid, access,
    //    principal)` and dropping every opened record body before fetching the next batch.
    type RecMetaKey = (String, String, String);
    type RecMetaVal = (i64, Vec<String>, Option<String>);
    let mut recs_by_key: HashMap<RecMetaKey, RecMetaVal> = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_rec_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_FULL_SELECT}, rec_uid FROM {s}.records"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rec_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_rec_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rec_rows.is_empty() {
            break;
        }
        for row in rec_rows {
            if let Ok((rec, mirror, _, _, _)) = open_record_full(&row, space_id, keys) {
                let rec_uid: i64 = row.get(13);
                recs_by_key.insert(
                    (rec.ns, rec.kind, rec.id),
                    (rec_uid, mirror.access, rec.envelope.principal),
                );
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_rec_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // 3–5. Page `record_lane` 64 rows at a time, verifying each batch's `record_terms` and
    //      `record_keys` before releasing the batch's `texts`/`keys` payloads. Only compact
    //      `LaneSummary` metadata is retained for downstream cross-checks.
    type TermKey = (String, String, i16, Vec<u8>);
    type TermVal = (i32, u64, Vec<Vec<u8>>);
    type KeyRowTuple = (String, String, i16, Vec<u8>, u64, Vec<Vec<u8>>);
    let mut lanes_by_id: HashMap<i64, LaneSummary> = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_lane_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_LANE_SELECT}, rec_uid FROM {s}.record_lane"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let lane_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_lane_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if lane_rows.is_empty() {
            break;
        }
        let mut batch_lanes: Vec<(i64, OpenedRecordLane)> = Vec::with_capacity(lane_rows.len());
        let mut batch_ids: Vec<i64> = Vec::with_capacity(lane_rows.len());
        for row in lane_rows {
            let lane_rec_uid: i64 = row.get(19);
            match open_record_lane_row(&row, space_id, keys) {
                Ok(opened) => {
                    let rec_key = (
                        opened.mirror.ns.clone(),
                        opened.mirror.kind.clone(),
                        opened.mirror.id.clone(),
                    );
                    let is_stale_kind = stale_kinds
                        .contains(&(opened.mirror.ns.clone(), opened.mirror.kind.clone()));
                    match recs_by_key.get(&rec_key) {
                        None => push_err(
                            findings,
                            "lane.orphan_lane",
                            format!(
                                "record_lane {} has no matching records row",
                                opened.mirror.lane
                            ),
                        ),
                        Some((rec_uid, rec_access, _)) => {
                            if *rec_uid != lane_rec_uid {
                                push_err(
                                    findings,
                                    "lane.rec_uid_mismatch",
                                    format!(
                                        "record_lane {} rec_uid={lane_rec_uid} disagrees with records.rec_uid={rec_uid}",
                                        opened.mirror.lane
                                    ),
                                );
                            }
                            if !is_stale_kind
                                && canonical_access_tokens(rec_access)
                                    != canonical_access_tokens(&opened.mirror.access)
                            {
                                push_err(
                                    findings,
                                    "lane.access_mismatch",
                                    format!(
                                        "record_lane {} access disagrees with records row",
                                        opened.mirror.lane
                                    ),
                                );
                            }
                        }
                    }
                    let lane_id = opened.mirror.lane;
                    lanes_by_id.insert(
                        lane_id,
                        LaneSummary {
                            ns: opened.mirror.ns.clone(),
                            kind: opened.mirror.kind.clone(),
                            id: opened.mirror.id.clone(),
                            access: opened.mirror.access.clone(),
                            affirmed_seq: opened.mirror.affirmed_seq,
                            postings_count: opened.payload.postings_count,
                        },
                    );
                    batch_ids.push(lane_id);
                    batch_lanes.push((lane_id, opened));
                }
                Err(err) => push_err(findings, "lane.record_lane_corrupt", err.to_string()),
            }
        }
        if batch_ids.is_empty() {
            continue;
        }

        // Verify `record_terms` for this 64-lane batch.
        let term_rows = tx
            .query(
                &format!(
                    "SELECT ns, kind, field, term_lookup, lane, tf, epoch, access \
                     FROM {s}.record_terms WHERE lane = ANY($1)"
                ),
                &[&batch_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch_terms: HashMap<i64, BTreeMap<TermKey, TermVal>> = HashMap::new();
        for row in term_rows {
            let ns: String = row.get(0);
            let kind: String = row.get(1);
            let field: i16 = row.get(2);
            let term_lookup: Vec<u8> = row.get(3);
            let lane: i64 = row.get(4);
            let tf: i32 = row.get(5);
            let epoch = match parse_epoch_i64(row.get(6)) {
                Ok(ep) => ep,
                Err(err) => {
                    push_err(findings, "lane.record_terms_corrupt", err.to_string());
                    continue;
                }
            };
            let mut access: Vec<Vec<u8>> = row.get(7);
            access.sort();
            batch_terms
                .entry(lane)
                .or_default()
                .insert((ns, kind, field, term_lookup), (tf, epoch, access));
        }

        // Verify `record_keys` for this 64-lane batch.
        let key_rows = tx
            .query(
                &format!(
                    "SELECT ns, kind, key_pos, value_lookup, lane, epoch, access \
                     FROM {s}.record_keys WHERE lane = ANY($1)"
                ),
                &[&batch_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch_keys: HashMap<i64, BTreeSet<KeyRowTuple>> = HashMap::new();
        for row in key_rows {
            let ns: String = row.get(0);
            let kind: String = row.get(1);
            let key_pos: i16 = row.get(2);
            let value_lookup: Vec<u8> = row.get(3);
            let lane: i64 = row.get(4);
            let epoch = match parse_epoch_i64(row.get(5)) {
                Ok(ep) => ep,
                Err(err) => {
                    push_err(findings, "lane.record_keys_corrupt", err.to_string());
                    continue;
                }
            };
            let mut access: Vec<Vec<u8>> = row.get(6);
            access.sort();
            batch_keys.entry(lane).or_default().insert((
                ns,
                kind,
                key_pos,
                value_lookup,
                epoch,
                access,
            ));
        }

        for (lane_id, opened) in &batch_lanes {
            let Some((_, lk)) = keys.get(&opened.epoch) else {
                push_err(
                    findings,
                    "lane.epoch_missing",
                    format!("missing epoch {} for lane {lane_id}", opened.epoch),
                );
                continue;
            };
            let mut expected_access =
                access_lookups(lk, &canonical_access_tokens(&opened.mirror.access));
            expected_access.sort();

            let mut expected_map: BTreeMap<TermKey, TermVal> = BTreeMap::new();
            for (field, term, tf) in retokenize_texts(&opened.payload.texts) {
                let term_lk = lookup_value(lk, LookupDomain::LaneTerm, term.as_bytes());
                expected_map.insert(
                    (
                        opened.mirror.ns.clone(),
                        opened.mirror.kind.clone(),
                        i16::from(field),
                        term_lk,
                    ),
                    (
                        i32::try_from(tf).unwrap_or(i32::MAX),
                        opened.epoch,
                        expected_access.clone(),
                    ),
                );
            }
            let terms_match = match batch_terms.get(lane_id) {
                None => expected_map.is_empty(),
                Some(m) => m == &expected_map,
            };
            if !terms_match {
                push_err(
                    findings,
                    "lane.record_terms_mismatch",
                    format!(
                        "record_terms for lane {lane_id} disagree with authenticated record_lane"
                    ),
                );
            }

            let mut expected_set: BTreeSet<KeyRowTuple> = BTreeSet::new();
            for (pos, val) in &opened.payload.keys {
                let val_lk = lookup_value(lk, LookupDomain::LaneKeyValue, val.as_bytes());
                expected_set.insert((
                    opened.mirror.ns.clone(),
                    opened.mirror.kind.clone(),
                    i16::from(*pos),
                    val_lk,
                    opened.epoch,
                    expected_access.clone(),
                ));
            }
            let keys_match = match batch_keys.get(lane_id) {
                None => expected_set.is_empty(),
                Some(s) => s == &expected_set,
            };
            if !keys_match {
                push_err(
                    findings,
                    "lane.record_keys_mismatch",
                    format!(
                        "record_keys for lane {lane_id} disagree with authenticated record_lane"
                    ),
                );
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_lane_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // Check `record_terms` orphans and `record_kinds.postings` via compact paged scan.
    let mut actual_postings_by_kind: HashMap<(String, String), i64> = HashMap::new();
    let mut reported_orphan_term_lanes: HashSet<i64> = HashSet::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_tpost_cur NO SCROLL CURSOR FOR \
             SELECT ns, kind, lane FROM {s}.record_terms"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_tpost_cur"),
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
            let lane_id: i64 = row.get(2);
            *actual_postings_by_kind.entry((ns, kind)).or_default() += 1;
            if !lanes_by_id.contains_key(&lane_id) && reported_orphan_term_lanes.insert(lane_id) {
                push_err(
                    findings,
                    "lane.record_terms_orphan",
                    format!("record_terms rows exist for missing lane {lane_id}"),
                );
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_tpost_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    for (ns, kind, recorded) in kinds_info {
        let actual = actual_postings_by_kind
            .get(&(ns.clone(), kind.clone()))
            .copied()
            .unwrap_or(0);
        if recorded != actual {
            push_err(
                findings,
                "lane.postings_mismatch",
                format!(
                    "record_kinds({ns}, {kind}).postings = {recorded} disagrees with actual {actual}"
                ),
            );
        }
    }

    // Check `record_keys` orphans via compact paged scan.
    let mut reported_orphan_key_lanes: HashSet<i64> = HashSet::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_korp_cur NO SCROLL CURSOR FOR \
             SELECT lane FROM {s}.record_keys"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_korp_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if rows.is_empty() {
            break;
        }
        for row in rows {
            let lane_id: i64 = row.get(0);
            if !lanes_by_id.contains_key(&lane_id) && reported_orphan_key_lanes.insert(lane_id) {
                push_err(
                    findings,
                    "lane.record_keys_orphan",
                    format!("record_keys rows exist for missing lane {lane_id}"),
                );
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_korp_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // 6. Verify `record_vectors` (paged 64 rows).
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_vec_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let vec_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_vec_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if vec_rows.is_empty() {
            break;
        }
        for row in vec_rows {
            match open_record_vector_row(&row, space_id, keys) {
                Ok(opened) => match lanes_by_id.get(&opened.mirror.lane) {
                    None => push_err(
                        findings,
                        "lane.record_vectors_orphan",
                        format!("record_vectors row for missing lane {}", opened.mirror.lane),
                    ),
                    Some(lane) => {
                        if canonical_access_tokens(&lane.access)
                            != canonical_access_tokens(&opened.mirror.access)
                        {
                            push_err(
                                findings,
                                "lane.record_vectors_access",
                                format!(
                                    "record_vectors access disagrees with lane {}",
                                    opened.mirror.lane
                                ),
                            );
                        }
                    }
                },
                Err(err) => push_err(findings, "lane.record_vectors_corrupt", err.to_string()),
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_vec_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // 7. Verify `record_evidence` (paged 64 rows).
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_ev_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let ev_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_ev_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if ev_rows.is_empty() {
            break;
        }
        for row in ev_rows {
            match open_record_evidence_row(&row, space_id, keys) {
                Ok(opened) => {
                    match lanes_by_id.get(&opened.mirror.lane) {
                        None => push_err(
                            findings,
                            "lane.record_evidence_orphan",
                            format!(
                                "record_evidence row for missing lane {}",
                                opened.mirror.lane
                            ),
                        ),
                        Some(lane) => {
                            if canonical_access_tokens(&lane.access)
                                != canonical_access_tokens(&opened.mirror.access)
                            {
                                push_err(
                                    findings,
                                    "lane.record_evidence_access",
                                    format!(
                                        "record_evidence access disagrees with lane {}",
                                        opened.mirror.lane
                                    ),
                                );
                            }
                        }
                    }
                    if docs_by_id.contains_key(&opened.payload.doc)
                        && !standing_docs.contains(&opened.payload.doc)
                    {
                        push_err(
                            findings,
                            "lane.doc_standing_missing",
                            format!(
                                "cited document `{}` exists in documents but has no doc_standing row",
                                opened.payload.doc
                            ),
                        );
                    }
                }
                Err(err) => push_err(findings, "lane.record_evidence_corrupt", err.to_string()),
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_ev_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    // 8. Verify `record_decisions` and `record_lane.affirmed_seq` targets (paged 64 rows).
    let mut decisions_by_seq: HashMap<i64, (String, String, String, bool)> = HashMap::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_dec_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let dec_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_dec_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if dec_rows.is_empty() {
            break;
        }
        for row in dec_rows {
            match open_record_decision_row(&row, space_id, keys) {
                Ok(opened) => {
                    let is_affirm = opened.payload.decision == Decision::Affirm.as_str();
                    decisions_by_seq.insert(
                        opened.mirror.seq,
                        (
                            opened.mirror.ns,
                            opened.mirror.kind,
                            opened.mirror.id,
                            is_affirm,
                        ),
                    );
                }
                Err(err) => push_err(findings, "lane.record_decisions_corrupt", err.to_string()),
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_dec_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    for (lane_id, lane) in &lanes_by_id {
        if let Some(seq) = lane.affirmed_seq {
            match decisions_by_seq.get(&seq) {
                Some((ns, kind, id, true))
                    if ns == &lane.ns && kind == &lane.kind && id == &lane.id => {}
                _ => push_err(
                    findings,
                    "lane.affirmed_seq_invalid",
                    format!(
                        "record_lane {lane_id} affirmed_seq={seq} does not point to a valid affirm decision"
                    ),
                ),
            }
        }
    }

    // 9. Verify `record_charges` seals/mirrors and match against `record_lane` +
    //    `records.principal` (paged 64 rows).
    let mut charged_lanes: HashSet<i64> = HashSet::new();
    tx.execute(
        &format!(
            "DECLARE umbel_lchk_ch_cur NO SCROLL CURSOR FOR \
             SELECT {RECORD_CHARGE_SELECT} FROM {s}.record_charges"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    loop {
        let ch_rows = tx
            .query(
                &format!("FETCH {STREAM_BATCH_SIZE} FROM umbel_lchk_ch_cur"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if ch_rows.is_empty() {
            break;
        }
        for row in ch_rows {
            match open_record_charge_row(&row, space_id, keys) {
                Ok(charge) => {
                    let lane_id = charge.mirror.lane;
                    charged_lanes.insert(lane_id);
                    match lanes_by_id.get(&lane_id) {
                        None => push_err(
                            findings,
                            "lane.record_charges_orphan",
                            format!("record_charges row for missing lane {lane_id}"),
                        ),
                        Some(lane) => {
                            let rec_key = (lane.ns.clone(), lane.kind.clone(), lane.id.clone());
                            let is_stale_kind =
                                stale_kinds.contains(&(lane.ns.clone(), lane.kind.clone()));
                            let expected_principal =
                                recs_by_key.get(&rec_key).and_then(|(_, _, p)| p.as_deref());
                            if charge.mirror.ns != lane.ns
                                || charge.mirror.kind != lane.kind
                                || charge.mirror.postings != lane.postings_count
                                || (!is_stale_kind
                                    && expected_principal != Some(charge.mirror.principal.as_str()))
                            {
                                push_err(
                                    findings,
                                    "lane.record_charges_mismatch",
                                    format!(
                                        "record_charges for lane {lane_id} disagrees with record_lane/records"
                                    ),
                                );
                            }
                        }
                    }
                }
                Err(err) => push_err(findings, "lane.record_charges_corrupt", err.to_string()),
            }
        }
    }
    tx.execute("CLOSE umbel_lchk_ch_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    for (lane_id, lane) in &lanes_by_id {
        let rec_key = (lane.ns.clone(), lane.kind.clone(), lane.id.clone());
        let is_stale_kind = stale_kinds.contains(&(lane.ns.clone(), lane.kind.clone()));
        if !is_stale_kind
            && let Some((_, _, Some(_principal))) = recs_by_key.get(&rec_key)
            && !charged_lanes.contains(lane_id)
        {
            push_err(
                findings,
                "lane.record_charges_missing",
                format!("record_lane {lane_id} has a principal but no record_charges row"),
            );
        }
    }

    Ok(())
}

type HashSetLike = HashSet<String>;
