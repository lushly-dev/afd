//! `PgSpaceAdmin::check()` integrity verification for all schema v2 record-lane tables
//! (`doc_standing`, `record_kinds`, `record_lane`, `record_terms`, `record_keys`,
//! `record_vectors`, `record_evidence`, `record_decisions`, `record_charges`).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::admin::{CheckFinding, CheckSeverity};
use umbel_store::lane::Decision;

use crate::documents_codec::{
    DOC_HEAD_SELECT, RECORD_FULL_SELECT, doc_meta_from_head, open_document_head, open_record_full,
};
use crate::error::map_pg_error;
use crate::lane::codec::{
    DOC_STANDING_SELECT, RECORD_CHARGE_SELECT, RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT,
    RECORD_LANE_SELECT, RECORD_VECTOR_SELECT, StoredDocOwn, open_doc_standing_row,
    open_record_charge_row, open_record_decision_row, open_record_evidence_row,
    open_record_lane_row, open_record_vector_row,
};
use crate::lane::rotation::retokenize_texts;
use crate::schema::SchemaName;
use crate::seal::{LookupDomain, access_lookups, canonical_access_tokens, lookup_value};
use crate::space::{EpochKeyMap, parse_epoch_i64, parse_rev_i64};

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
/// `REPEATABLE READ READ ONLY` admin transaction.
pub(crate) async fn verify_lane_tables_in_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    findings: &mut Vec<CheckFinding>,
) -> Result<(), StoreError> {
    let s = schema.as_str();

    // 1. Verify `doc_standing` seals/mirrors and cross-check against `documents`.
    let doc_rows = tx
        .query(&format!("SELECT {DOC_HEAD_SELECT} FROM {s}.documents"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut docs_by_id = HashMap::with_capacity(doc_rows.len());
    for row in doc_rows {
        if let Ok(opened) = open_document_head(&row, space_id, keys)
            && let Ok(meta) = doc_meta_from_head(&opened)
        {
            let rev = parse_rev_i64(opened.mirror.rev).unwrap_or(0);
            let held = opened.meta.held_hash.as_deref() == Some(meta.content_hash.as_str());
            let own = StoredDocOwn::from_opt_value(opened.meta.own.as_ref())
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

    let st_rows = tx
        .query(
            &format!("SELECT {DOC_STANDING_SELECT} FROM {s}.doc_standing"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut standing_docs = HashSetLike::new();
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
    let mut stale_kinds: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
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

    // 2. Load `records` index `(ns, kind, id) -> (rec_uid, access, principal)` for cross-checks.
    let rec_rows = tx
        .query(
            &format!("SELECT {RECORD_FULL_SELECT}, rec_uid FROM {s}.records"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    type RecMetaKey = (String, String, String);
    type RecMetaVal = (i64, Vec<String>, Option<String>);
    let mut recs_by_key: HashMap<RecMetaKey, RecMetaVal> = HashMap::with_capacity(rec_rows.len());
    for row in rec_rows {
        if let Ok((rec, mirror, _, _, _)) = open_record_full(&row, space_id, keys) {
            let rec_uid: i64 = row.get(13);
            recs_by_key.insert(
                (rec.ns, rec.kind, rec.id),
                (rec_uid, mirror.access, rec.envelope.principal),
            );
        }
    }

    // 3. Verify `record_lane` rows.
    let lane_rows = tx
        .query(
            &format!("SELECT {RECORD_LANE_SELECT}, rec_uid FROM {s}.record_lane"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut lanes_by_id = HashMap::with_capacity(lane_rows.len());
    for row in lane_rows {
        let lane_rec_uid: i64 = row.get(19);
        match open_record_lane_row(&row, space_id, keys) {
            Ok(opened) => {
                let rec_key = (
                    opened.mirror.ns.clone(),
                    opened.mirror.kind.clone(),
                    opened.mirror.id.clone(),
                );
                let is_stale_kind =
                    stale_kinds.contains(&(opened.mirror.ns.clone(), opened.mirror.kind.clone()));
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
                lanes_by_id.insert(opened.mirror.lane, opened);
            }
            Err(err) => push_err(findings, "lane.record_lane_corrupt", err.to_string()),
        }
    }

    // 4. Verify `record_terms` against authenticated `record_lane.sealed_lane` and `record_kinds.postings`.
    let term_rows = tx
        .query(
            &format!(
                "SELECT ns, kind, field, term_lookup, lane, tf, epoch, access FROM {s}.record_terms"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    type TermKey = (String, String, i16, Vec<u8>);
    type TermVal = (i32, u64, Vec<Vec<u8>>);
    let mut actual_terms: HashMap<i64, BTreeMap<TermKey, TermVal>> = HashMap::new();
    let mut actual_postings_by_kind: HashMap<(String, String), i64> = HashMap::new();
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
        *actual_postings_by_kind
            .entry((ns.clone(), kind.clone()))
            .or_default() += 1;
        actual_terms
            .entry(lane)
            .or_default()
            .insert((ns, kind, field, term_lookup), (tf, epoch, access));
    }

    for &lane_id in actual_terms.keys() {
        if !lanes_by_id.contains_key(&lane_id) {
            push_err(
                findings,
                "lane.record_terms_orphan",
                format!("record_terms rows exist for missing lane {lane_id}"),
            );
        }
    }

    for (lane_id, opened) in &lanes_by_id {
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
        let mut expected_map: BTreeMap<TermKey, (i32, u64, Vec<Vec<u8>>)> = BTreeMap::new();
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
        let actual_map = actual_terms.get(lane_id);
        let matches = match actual_map {
            None => expected_map.is_empty(),
            Some(m) => m == &expected_map,
        };
        if !matches {
            push_err(
                findings,
                "lane.record_terms_mismatch",
                format!("record_terms for lane {lane_id} disagree with authenticated record_lane"),
            );
        }
    }

    // Check `record_kinds.postings`.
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

    // 5. Verify `record_keys` against authenticated `record_lane.sealed_lane.keys`.
    let key_rows = tx
        .query(
            &format!(
                "SELECT ns, kind, key_pos, value_lookup, lane, epoch, access FROM {s}.record_keys"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    type KeyRowTuple = (String, String, i16, Vec<u8>, u64, Vec<Vec<u8>>);
    let mut actual_keys: HashMap<i64, BTreeSet<KeyRowTuple>> = HashMap::new();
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
        actual_keys.entry(lane).or_default().insert((
            ns,
            kind,
            key_pos,
            value_lookup,
            epoch,
            access,
        ));
    }

    for &lane_id in actual_keys.keys() {
        if !lanes_by_id.contains_key(&lane_id) {
            push_err(
                findings,
                "lane.record_keys_orphan",
                format!("record_keys rows exist for missing lane {lane_id}"),
            );
        }
    }

    for (lane_id, opened) in &lanes_by_id {
        let Some((_, lk)) = keys.get(&opened.epoch) else {
            continue;
        };
        let mut expected_access =
            access_lookups(lk, &canonical_access_tokens(&opened.mirror.access));
        expected_access.sort();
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
        let actual_set = actual_keys.get(lane_id);
        let matches = match actual_set {
            None => expected_set.is_empty(),
            Some(s) => s == &expected_set,
        };
        if !matches {
            push_err(
                findings,
                "lane.record_keys_mismatch",
                format!("record_keys for lane {lane_id} disagree with authenticated record_lane"),
            );
        }
    }

    // 6. Verify `record_vectors`.
    let vec_rows = tx
        .query(
            &format!("SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in vec_rows {
        match open_record_vector_row(&row, space_id, keys) {
            Ok(opened) => match lanes_by_id.get(&opened.mirror.lane) {
                None => push_err(
                    findings,
                    "lane.record_vectors_orphan",
                    format!("record_vectors row for missing lane {}", opened.mirror.lane),
                ),
                Some(lane) => {
                    if canonical_access_tokens(&lane.mirror.access)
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

    // 7. Verify `record_evidence`.
    let ev_rows = tx
        .query(
            &format!("SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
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
                        if canonical_access_tokens(&lane.mirror.access)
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

    // 8. Verify `record_decisions` and `record_lane.affirmed_seq` targets.
    let dec_rows = tx
        .query(
            &format!("SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut decisions_by_seq = HashMap::with_capacity(dec_rows.len());
    for row in dec_rows {
        match open_record_decision_row(&row, space_id, keys) {
            Ok(opened) => {
                decisions_by_seq.insert(opened.mirror.seq, opened);
            }
            Err(err) => push_err(findings, "lane.record_decisions_corrupt", err.to_string()),
        }
    }
    for (lane_id, lane) in &lanes_by_id {
        if let Some(seq) = lane.mirror.affirmed_seq {
            match decisions_by_seq.get(&seq) {
                Some(dec)
                    if dec.mirror.ns == lane.mirror.ns
                        && dec.mirror.kind == lane.mirror.kind
                        && dec.mirror.id == lane.mirror.id
                        && dec.payload.decision == Decision::Affirm.as_str() => {}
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

    // 9. Verify `record_charges` seals/mirrors and match against `record_lane` + `records.principal`.
    let ch_rows = tx
        .query(
            &format!("SELECT {RECORD_CHARGE_SELECT} FROM {s}.record_charges"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut charged_lanes = HashMap::with_capacity(ch_rows.len());
    for row in ch_rows {
        match open_record_charge_row(&row, space_id, keys) {
            Ok(opened) => {
                charged_lanes.insert(opened.mirror.lane, opened);
            }
            Err(err) => push_err(findings, "lane.record_charges_corrupt", err.to_string()),
        }
    }
    for (lane_id, charge) in &charged_lanes {
        match lanes_by_id.get(lane_id) {
            None => push_err(
                findings,
                "lane.record_charges_orphan",
                format!("record_charges row for missing lane {lane_id}"),
            ),
            Some(lane) => {
                let rec_key = (
                    lane.mirror.ns.clone(),
                    lane.mirror.kind.clone(),
                    lane.mirror.id.clone(),
                );
                let is_stale_kind =
                    stale_kinds.contains(&(lane.mirror.ns.clone(), lane.mirror.kind.clone()));
                let expected_principal =
                    recs_by_key.get(&rec_key).and_then(|(_, _, p)| p.as_deref());
                if charge.mirror.ns != lane.mirror.ns
                    || charge.mirror.kind != lane.mirror.kind
                    || charge.mirror.postings != lane.payload.postings_count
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
    for (lane_id, lane) in &lanes_by_id {
        let rec_key = (
            lane.mirror.ns.clone(),
            lane.mirror.kind.clone(),
            lane.mirror.id.clone(),
        );
        let is_stale_kind =
            stale_kinds.contains(&(lane.mirror.ns.clone(), lane.mirror.kind.clone()));
        if !is_stale_kind
            && let Some((_, _, Some(_principal))) = recs_by_key.get(&rec_key)
            && !charged_lanes.contains_key(lane_id)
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

type HashSetLike = std::collections::HashSet<String>;
