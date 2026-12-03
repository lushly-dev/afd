//! Space archive v1 export and import helpers for the PostgreSQL record lane, producing the
//! exact `standing` JSON shape on `ArchiveItem::Record` and `own` shape on `ArchiveItem::Document`
//! as `umbel-store-embedded` (`store-embedded/src/archive/lane.rs`) so `archive_digest` and
//! `content_digest` match byte-for-byte across backends.

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};
use tokio_postgres::{GenericClient, Transaction};
use umbel_store::archive::{base64url_decode, base64url_encode};
use umbel_store::lane::{RecordDecl, resolve_stale_bindings};
use umbel_store::{MemoryFlag, Rev, StoreError};

use crate::error::map_pg_error;
use crate::lane::codec::{
    RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT, RECORD_LANE_SELECT, RECORD_VECTOR_SELECT,
    StoredRecordDecision, StoredRecordEvidence, insert_record_decision, open_record_decision_row,
    open_record_evidence_row, open_record_lane_row, open_record_vector_row, write_lane_evidence,
    write_lane_vector,
};
use crate::lane::write::import_lane_row;
use crate::schema::SchemaName;
use crate::seal::{EpochKey, LookupDomain, LookupKey};
use crate::space::{EpochKeyMap, all_epoch_lookups};

fn member<'a>(object: &'a Value, name: &str) -> Result<&'a Value, StoreError> {
    object
        .get(name)
        .ok_or_else(|| StoreError::invalid(format!("archived standing has no `{name}`")))
}

fn member_str<'a>(object: &'a Value, name: &str) -> Result<&'a str, StoreError> {
    member(object, name)?
        .as_str()
        .ok_or_else(|| StoreError::invalid(format!("archived standing `{name}` is not a string")))
}

fn member_i64(object: &Value, name: &str) -> Result<i64, StoreError> {
    member(object, name)?
        .as_i64()
        .ok_or_else(|| StoreError::invalid(format!("archived standing `{name}` is not an integer")))
}

fn optional_str<'a>(object: &'a Value, name: &str) -> Option<&'a str> {
    object.get(name).and_then(Value::as_str)
}

/// Normalize a legacy v1 `records.sealed_meta.standing` object for snapshot export so every
/// exported stale record carries explicit `kindStale: true`, `laneWordingHash`, `laneMatchDigest`,
/// and (when a snapshot-level declaration exists for the kind) one consistent `decl` across the
/// snapshot. Unproven bindings clear their dependent evidence/vectors fail-closed.
pub(crate) fn normalize_legacy_standing_for_export(
    body: &Value,
    map: &mut serde_json::Map<String, Value>,
    snapshot_decl_override: Option<&Value>,
) {
    let old_decl = map.get("decl").and_then(|d| RecordDecl::from_json(d).ok());
    let resolved = old_decl
        .as_ref()
        .and_then(|d| resolve_stale_bindings(d, body, &Value::Object(map.clone())).ok());
    map.insert("kindStale".to_owned(), Value::Bool(true));
    if let Some(res) = resolved {
        map.insert(
            "laneWordingHash".to_owned(),
            match res.wording_hash {
                Some(h) => Value::String(h),
                None => Value::Null,
            },
        );
        map.insert(
            "laneMatchDigest".to_owned(),
            match res.match_digest {
                Some(d) => Value::String(base64url_encode(&d)),
                None => Value::Null,
            },
        );
        if !res.wording_bound {
            map.insert("affirmedSeq".to_owned(), Value::Null);
            map.insert("evidence".to_owned(), Value::Null);
        }
        if !res.match_bound {
            map.insert("vectors".to_owned(), Value::Array(Vec::new()));
        }
    } else {
        map.insert("laneWordingHash".to_owned(), Value::Null);
        map.insert("laneMatchDigest".to_owned(), Value::Null);
        map.insert("affirmedSeq".to_owned(), Value::Null);
        map.insert("evidence".to_owned(), Value::Null);
        map.insert("vectors".to_owned(), Value::Array(Vec::new()));
    }
    if let Some(snap_decl) = snapshot_decl_override {
        map.insert("decl".to_owned(), snap_decl.clone());
    }
}

/// Construct the canonical archived `standing` JSON for an unindexed record of a declared kind.
/// `createdRev: 0` and `createdAt: "1970-01-01T00:00:00.000Z"` are constant placeholders ignored
/// by import (an unindexed record has no `record_lane` row).
pub(crate) fn unindexed_standing_json(
    decl_val: &Value,
    stale: bool,
    decisions: Vec<Value>,
) -> Value {
    json!({
        "decl": decl_val,
        "kindStale": stale,
        "unindexed": true,
        "createdRev": 0,
        "createdAt": "1970-01-01T00:00:00.000Z",
        "flags": [],
        "affirmedSeq": Value::Null,
        "evidence": Value::Null,
        "vectors": [],
        "decisions": decisions,
    })
}

/// Load all declared `(ns, kind) -> (decl_json_value, stale)` entries from `<schema>.record_kinds`.
pub(crate) async fn load_record_kinds<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
) -> Result<HashMap<(String, String), (Value, bool)>, StoreError> {
    let s = schema.as_str();
    let kind_rows = client
        .query(
            &format!("SELECT ns, kind, decl_json, stale FROM {s}.record_kinds"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut kinds: HashMap<(String, String), (Value, bool)> =
        HashMap::with_capacity(kind_rows.len());
    for row in kind_rows {
        let ns: String = row.get(0);
        let kind: String = row.get(1);
        let decl_json: String = row.get(2);
        let stale: bool = row.get(3);
        if decl_json.is_empty() {
            continue;
        }
        let decl_val: Value = serde_json::from_str(&decl_json)
            .map_err(|e| StoreError::Corrupt(format!("record_kinds decl_json: {e}")))?;
        kinds.insert((ns, kind), (decl_val, stale));
    }
    Ok(kinds)
}

/// Fetch record-lane archive standings (`record_lane`, `record_evidence`, `record_vectors`,
/// `record_decisions`) for one bounded batch of records `((ns, kind, id), rec_uid)` inside an open
/// snapshot or write transaction, avoiding whole-table lane buffering.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_lane_standings_batch<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    kinds: &HashMap<(String, String), (Value, bool)>,
    batch: &[((String, String, String), i64)],
) -> Result<HashMap<(String, String, String), Value>, StoreError> {
    if batch.is_empty() || kinds.is_empty() {
        return Ok(HashMap::new());
    }
    let s = schema.as_str();

    let mut rec_uids: Vec<i64> = Vec::with_capacity(batch.len());
    let mut batch_keys: HashSet<(&str, &str, &str)> = HashSet::with_capacity(batch.len());
    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(batch.len());
    let mut id_lookups: Vec<Vec<u8>> = Vec::new();
    for ((ns, kind, id), rec_uid) in batch {
        if !kinds.contains_key(&(ns.clone(), kind.clone())) {
            continue;
        }
        rec_uids.push(*rec_uid);
        batch_keys.insert((ns.as_str(), kind.as_str(), id.as_str()));
        if seen_ids.insert(id.as_str()) {
            id_lookups.extend(all_epoch_lookups(
                LookupDomain::RecordId,
                id.as_bytes(),
                live_epochs,
                keys,
            )?);
        }
    }
    if rec_uids.is_empty() {
        return Ok(HashMap::new());
    }

    let lane_rows = client
        .query(
            &format!(
                "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                 WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&rec_uids],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut opened_lanes = Vec::with_capacity(lane_rows.len());
    let mut lane_ids = Vec::with_capacity(lane_rows.len());
    for row in &lane_rows {
        let opened = open_record_lane_row(row, space_id, keys)?;
        lane_ids.push(opened.mirror.lane);
        opened_lanes.push(opened);
    }

    let mut ev_by_lane = HashMap::new();
    let mut vecs_by_lane: HashMap<i64, Vec<Value>> = HashMap::new();
    if !lane_ids.is_empty() {
        let ev_rows = client
            .query(
                &format!(
                    "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                     WHERE lane OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lane_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in ev_rows {
            let opened = open_record_evidence_row(&row, space_id, keys)?;
            ev_by_lane.insert(opened.mirror.lane, opened.payload);
        }

        let vec_rows = client
            .query(
                &format!(
                    "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                     WHERE lane OPERATOR(pg_catalog.=) ANY($1) \
                     ORDER BY lane ASC, model COLLATE \"C\" ASC"
                ),
                &[&lane_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in vec_rows {
            let opened = open_record_vector_row(&row, space_id, keys)?;
            vecs_by_lane
                .entry(opened.mirror.lane)
                .or_default()
                .push(json!({
                    "model": opened.mirror.model,
                    "vector": base64url_encode(&opened.vector_bytes),
                }));
        }
    }

    let mut decs_by_rec: HashMap<(String, String, String), Vec<Value>> = HashMap::new();
    if !id_lookups.is_empty() {
        let dec_rows = client
            .query(
                &format!(
                    "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                     ORDER BY seq ASC"
                ),
                &[&id_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in dec_rows {
            let opened = open_record_decision_row(&row, space_id, keys)?;
            if !batch_keys.contains(&(
                opened.mirror.ns.as_str(),
                opened.mirror.kind.as_str(),
                opened.mirror.id.as_str(),
            )) {
                continue;
            }
            let assurance_val = serde_json::to_value(&opened.payload.assurance)
                .map_err(|e| StoreError::Corrupt(format!("decision assurance json: {e}")))?;
            decs_by_rec
                .entry((
                    opened.mirror.ns.clone(),
                    opened.mirror.kind.clone(),
                    opened.mirror.id.clone(),
                ))
                .or_default()
                .push(json!({
                    "seq": opened.mirror.seq,
                    "decision": opened.payload.decision,
                    "wordingHash": opened.payload.wording_hash,
                    "by": opened.payload.by,
                    "at": opened.payload.at,
                    "assurance": assurance_val,
                    "traceId": opened.payload.trace_id,
                }));
        }
    }

    let mut out = HashMap::with_capacity(opened_lanes.len() + decs_by_rec.len());
    for opened in opened_lanes {
        let Some((decl_val, stale)) =
            kinds.get(&(opened.mirror.ns.clone(), opened.mirror.kind.clone()))
        else {
            continue;
        };
        let evidence = ev_by_lane.remove(&opened.mirror.lane).map(|ev| {
            json!({
                "doc": ev.doc,
                "docHash": ev.doc_hash,
                "units": ev.units,
                "rule": ev.rule,
                "speaker": ev.speaker,
                "verbatim": ev.verbatim,
            })
        });
        let vectors = vecs_by_lane.remove(&opened.mirror.lane).unwrap_or_default();
        let rec_key = (
            opened.mirror.ns.clone(),
            opened.mirror.kind.clone(),
            opened.mirror.id.clone(),
        );
        let decisions = decs_by_rec.remove(&rec_key).unwrap_or_default();
        let flags_val = json!(opened.payload.flags);

        let standing_obj = json!({
            "decl": decl_val,
            "kindStale": stale,
            "createdRev": opened.mirror.created_rev,
            "createdAt": opened.payload.created_at,
            "flags": flags_val,
            "affirmedSeq": opened.mirror.affirmed_seq,
            "evidence": evidence,
            "vectors": vectors,
            "decisions": decisions,
            "laneWordingHash": opened.payload.wording_hash,
            "laneMatchDigest": opened.mirror.match_digest.as_ref().map(|d| base64url_encode(d)),
        });

        out.insert(rec_key, standing_obj);
    }

    // Preserve decision history for unindexed records (no `record_lane` row) so backup/restore
    // never silently drops `record_decisions` for records whose body temporarily failed extraction.
    for (rec_key, decisions) in decs_by_rec {
        if decisions.is_empty() {
            continue;
        }
        let Some((decl_val, stale)) = kinds.get(&(rec_key.0.clone(), rec_key.1.clone())) else {
            continue;
        };
        out.insert(
            rec_key,
            unindexed_standing_json(decl_val, *stale, decisions),
        );
    }

    Ok(out)
}

/// Load only the small `record_kinds` catalog for streaming export (no lane, evidence, vector, or
/// decision payloads are loaded upfront).
pub(crate) async fn load_record_kinds_catalog(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<HashMap<(String, String), (Value, bool)>, StoreError> {
    let s = schema.as_str();
    let kind_rows = tx
        .query(
            &format!("SELECT ns, kind, decl_json, stale FROM {s}.record_kinds"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut kinds: HashMap<(String, String), (Value, bool)> = HashMap::new();
    for row in kind_rows {
        let ns: String = row.get(0);
        let kind: String = row.get(1);
        let decl_json: String = row.get(2);
        let stale: bool = row.get(3);
        if decl_json.is_empty() {
            continue;
        }
        let decl_val: Value = serde_json::from_str(&decl_json)
            .map_err(|e| StoreError::Corrupt(format!("record_kinds decl_json: {e}")))?;
        kinds.insert((ns, kind), (decl_val, stale));
    }
    Ok(kinds)
}

/// Fetch `record_lane`, `record_evidence`, `record_vectors`, and `record_decisions` strictly for
/// one bounded batch of `records` (at most 64 `rec_uid`s), keeping peak lane memory O(batch_size).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_lane_standings_for_batch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    kinds: &HashMap<(String, String), (Value, bool)>,
    batch_rec_uids: &[i64],
    batch_keys: &[(String, String, String)],
) -> Result<HashMap<(String, String, String), Value>, StoreError> {
    if batch_rec_uids.is_empty() || kinds.is_empty() {
        return Ok(HashMap::new());
    }
    let s = schema.as_str();

    let lane_rows = tx
        .query(
            &format!(
                "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                 WHERE rec_uid = ANY($1)"
            ),
            &[&batch_rec_uids],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut opened_lanes = Vec::with_capacity(lane_rows.len());
    let mut lane_ids: Vec<i64> = Vec::with_capacity(lane_rows.len());
    for row in lane_rows {
        let opened = open_record_lane_row(&row, space_id, keys)?;
        lane_ids.push(opened.mirror.lane);
        opened_lanes.push(opened);
    }

    let mut ev_by_lane = HashMap::new();
    let mut vecs_by_lane: HashMap<i64, Vec<Value>> = HashMap::new();
    if !lane_ids.is_empty() {
        let ev_rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                     WHERE lane = ANY($1)"
                ),
                &[&lane_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        ev_by_lane.reserve(ev_rows.len());
        for row in ev_rows {
            let opened = open_record_evidence_row(&row, space_id, keys)?;
            ev_by_lane.insert(opened.mirror.lane, opened.payload);
        }

        let vec_rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                     WHERE lane = ANY($1) ORDER BY lane ASC, model COLLATE \"C\" ASC"
                ),
                &[&lane_ids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in vec_rows {
            let opened = open_record_vector_row(&row, space_id, keys)?;
            vecs_by_lane
                .entry(opened.mirror.lane)
                .or_default()
                .push(json!({
                    "model": opened.mirror.model,
                    "vector": base64url_encode(&opened.vector_bytes),
                }));
        }
    }

    // Fetch `record_decisions` strictly for the `(ns, kind, id)` tuples in this batch.
    let mut wanted: std::collections::HashSet<(&str, &str, &str)> =
        std::collections::HashSet::with_capacity(batch_keys.len());
    let mut ns_set: Vec<String> = Vec::new();
    let mut kind_set: Vec<String> = Vec::new();
    let mut id_lookups: Vec<Vec<u8>> = Vec::new();
    for (ns, kind, id) in batch_keys {
        if !kinds.contains_key(&(ns.clone(), kind.clone())) {
            continue;
        }
        wanted.insert((ns.as_str(), kind.as_str(), id.as_str()));
        if !ns_set.contains(ns) {
            ns_set.push(ns.clone());
        }
        if !kind_set.contains(kind) {
            kind_set.push(kind.clone());
        }
        id_lookups.extend(all_epoch_lookups(
            LookupDomain::RecordId,
            id.as_bytes(),
            live_epochs,
            keys,
        )?);
    }

    let mut decs_by_rec: HashMap<(String, String, String), Vec<Value>> = HashMap::new();
    if !wanted.is_empty() && !id_lookups.is_empty() {
        let dec_rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                     WHERE ns = ANY($1) AND kind = ANY($2) AND id_lookup = ANY($3) \
                     ORDER BY seq ASC"
                ),
                &[&ns_set, &kind_set, &id_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in dec_rows {
            let opened = open_record_decision_row(&row, space_id, keys)?;
            if !wanted.contains(&(
                opened.mirror.ns.as_str(),
                opened.mirror.kind.as_str(),
                opened.mirror.id.as_str(),
            )) {
                continue;
            }
            let assurance_val = serde_json::to_value(&opened.payload.assurance)
                .map_err(|e| StoreError::Corrupt(format!("decision assurance json: {e}")))?;
            decs_by_rec
                .entry((
                    opened.mirror.ns.clone(),
                    opened.mirror.kind.clone(),
                    opened.mirror.id.clone(),
                ))
                .or_default()
                .push(json!({
                    "seq": opened.mirror.seq,
                    "decision": opened.payload.decision,
                    "wordingHash": opened.payload.wording_hash,
                    "by": opened.payload.by,
                    "at": opened.payload.at,
                    "assurance": assurance_val,
                    "traceId": opened.payload.trace_id,
                }));
        }
    }

    let mut out = HashMap::with_capacity(opened_lanes.len() + decs_by_rec.len());
    for opened in opened_lanes {
        let Some((decl_val, stale)) =
            kinds.get(&(opened.mirror.ns.clone(), opened.mirror.kind.clone()))
        else {
            continue;
        };
        let evidence = ev_by_lane.remove(&opened.mirror.lane).map(|ev| {
            json!({
                "doc": ev.doc,
                "docHash": ev.doc_hash,
                "units": ev.units,
                "rule": ev.rule,
                "speaker": ev.speaker,
                "verbatim": ev.verbatim,
            })
        });
        let vectors = vecs_by_lane.remove(&opened.mirror.lane).unwrap_or_default();
        let rec_key = (
            opened.mirror.ns.clone(),
            opened.mirror.kind.clone(),
            opened.mirror.id.clone(),
        );
        let decisions = decs_by_rec.remove(&rec_key).unwrap_or_default();
        let flags_val = json!(opened.payload.flags);

        let standing_obj = json!({
            "decl": decl_val,
            "kindStale": stale,
            "createdRev": opened.mirror.created_rev,
            "createdAt": opened.payload.created_at,
            "flags": flags_val,
            "affirmedSeq": opened.mirror.affirmed_seq,
            "evidence": evidence,
            "vectors": vectors,
            "decisions": decisions,
            "laneWordingHash": opened.payload.wording_hash,
            "laneMatchDigest": opened.mirror.match_digest.as_ref().map(|d| base64url_encode(d)),
        });
        out.insert(rec_key, standing_obj);
    }

    for (rec_key, decisions) in decs_by_rec {
        if decisions.is_empty() {
            continue;
        }
        let Some((decl_val, stale)) = kinds.get(&(rec_key.0.clone(), rec_key.1.clone())) else {
            continue;
        };
        out.insert(
            rec_key,
            unindexed_standing_json(decl_val, *stale, decisions),
        );
    }
    Ok(out)
}

/// Validate an archived `standing` object's shape and declaration before writing anything.
pub(crate) fn check_standing(kind: &str, standing: &Value) -> Result<RecordDecl, StoreError> {
    let decl = RecordDecl::from_json(member(standing, "decl")?)?;
    if decl.kind != kind {
        return Err(StoreError::invalid(
            "archived standing declares another kind than its record's",
        ));
    }
    member_i64(standing, "createdRev")?;
    member_str(standing, "createdAt")?;
    let flag_names: Vec<String> = serde_json::from_value(member(standing, "flags")?.clone())
        .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
    let _ = crate::lane::codec::strings_to_flags(&flag_names)
        .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
    if let Some(evidence) = standing.get("evidence").filter(|v| !v.is_null()) {
        for name in ["doc", "docHash", "rule"] {
            member_str(evidence, name)?;
        }
        let _: Vec<u32> = serde_json::from_value(member(evidence, "units")?.clone())
            .map_err(|e| StoreError::invalid(format!("archived evidence `units`: {e}")))?;
    }
    for name in ["vectors", "decisions"] {
        if !member(standing, name)?.is_array() {
            return Err(StoreError::invalid(format!(
                "archived standing `{name}` is not an array"
            )));
        }
    }
    for vector in member(standing, "vectors")?
        .as_array()
        .into_iter()
        .flatten()
    {
        member_str(vector, "model")?;
        base64url_decode(member_str(vector, "vector")?)?;
    }
    for decision in member(standing, "decisions")?
        .as_array()
        .into_iter()
        .flatten()
    {
        member_i64(decision, "seq")?;
        let choice = member_str(decision, "decision")?;
        if choice != "affirm" && choice != "withdraw" {
            return Err(StoreError::invalid(
                "an archived decision is affirm or withdraw",
            ));
        }
        for name in ["wordingHash", "by", "at"] {
            member_str(decision, name)?;
        }
        umbel_store::archive::archived_assurance(
            member(decision, "assurance")?,
            "archived decision `assurance`",
        )?;
    }
    if let Some(wording_val) = standing.get("laneWordingHash")
        && !wording_val.is_null()
    {
        let raw = wording_val.as_str().ok_or_else(|| {
            StoreError::invalid("archived standing `laneWordingHash` must be a string or null")
        })?;
        umbel_store::ContentHash::parse(raw).map_err(|e| {
            StoreError::invalid(format!("archived standing `laneWordingHash`: {e}"))
        })?;
    }
    if let Some(digest_val) = standing.get("laneMatchDigest")
        && !digest_val.is_null()
    {
        let raw = digest_val.as_str().ok_or_else(|| {
            StoreError::invalid("archived standing `laneMatchDigest` must be a string or null")
        })?;
        let bytes = base64url_decode(raw)?;
        if bytes.len() != 32 {
            return Err(StoreError::invalid(
                "archived standing `laneMatchDigest` must decode to 32 bytes",
            ));
        }
    }
    Ok(decl)
}

/// Validate an archived `own` mark's shape before writing anything.
pub(crate) fn check_own(own: &Value) -> Result<(), StoreError> {
    for name in ["docHash", "by", "at"] {
        member_str(own, name)?;
    }
    member_i64(own, "rev")?;
    umbel_store::archive::archived_assurance(
        member(own, "assurance")?,
        "archived own `assurance`",
    )?;
    Ok(())
}

/// Restore a record's lane rows (`record_kinds`, `record_lane`, `record_terms`, `record_keys`,
/// `record_charges`, `record_evidence`, `record_vectors`, `record_decisions`) inside the import
/// transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn import_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    rec_uid: i64,
    ns: &str,
    id: &str,
    rev: Rev,
    body: &Value,
    updated_at: &str,
    access: &[String],
    principal: Option<&str>,
    decl: &RecordDecl,
    standing: &Value,
) -> Result<(), StoreError> {
    let created_rev = Rev::try_from(member_i64(standing, "createdRev")?)
        .map_err(|_| StoreError::invalid("archived standing `createdRev` is negative"))?;
    let created_at = member_str(standing, "createdAt")?;
    let flag_names: Vec<String> = serde_json::from_value(member(standing, "flags")?.clone())
        .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
    let flags: Vec<MemoryFlag> = crate::lane::codec::strings_to_flags(&flag_names)
        .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
    let affirmed_seq = standing.get("affirmedSeq").and_then(Value::as_i64);
    let kind_stale = member(standing, "kindStale")?.as_bool() == Some(true);
    let unindexed = standing.get("unindexed").and_then(Value::as_bool) == Some(true);

    if unindexed {
        // Restore kind declaration (preserving `stale`) and retained `record_decisions` without
        // creating a `record_lane` row for an unindexed record. If the restored body now extracts
        // cleanly (e.g. a legacy v1 `put_record` fixed an unindexable body without clearing
        // `unindexed`), promote the kind to stale so `reindex_records` indexes it rather than
        // reporting `Ready` while omitting an indexable record.
        let effective_stale = kind_stale || umbel_store::lane::extract(decl, body).is_ok();
        let s = schema.as_str();
        let hash = decl.hash();
        let decl_json = umbel_store::canonical_json(&decl.to_json());
        tx.execute(
            &format!(
                "INSERT INTO {s}.record_kinds \
                 (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
                 VALUES ($1, $2, $3, $4, $5, 1, 0, 0) \
                 ON CONFLICT (ns, kind) DO UPDATE SET \
                  stale = {s}.record_kinds.stale OR EXCLUDED.stale"
            ),
            &[
                &ns,
                &decl.kind,
                &hash.as_str(),
                &decl_json,
                &effective_stale,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        for decision in member(standing, "decisions")?
            .as_array()
            .into_iter()
            .flatten()
        {
            let seq = member_i64(decision, "seq")?;
            let assurance = umbel_store::archive::archived_assurance(
                member(decision, "assurance")?,
                "archived decision `assurance`",
            )?;
            let payload = StoredRecordDecision {
                id: id.to_owned(),
                decision: member_str(decision, "decision")?.to_owned(),
                wording_hash: member_str(decision, "wordingHash")?.to_owned(),
                by: member_str(decision, "by")?.to_owned(),
                at: member_str(decision, "at")?.to_owned(),
                assurance,
                trace_id: optional_str(decision, "traceId").map(str::to_owned),
            };
            insert_record_decision(
                tx, schema, space_id, epoch, ek, lk, seq, ns, &decl.kind, access, &payload,
            )
            .await?;
        }
        return Ok(());
    }

    // Always establish wording/match bindings before retaining evidence, affirmations, vectors,
    // or scan flags (even when `kindStale: false`, so a direct restore of a legacy PostgreSQL
    // schema-v1 backup whose `put_record` edited a body—including making it unindexable or adding
    // scannable text—promotes the kind to stale and fails closed until `reindex_records` runs).
    let resolved = resolve_stale_bindings(decl, body, standing)?;
    let body_ex = umbel_store::lane::extract(decl, body).ok();
    let wording_verified = resolved.wording_bound
        && body_ex.as_ref().is_some_and(|ex| {
            resolved.wording_hash.as_deref() == ex.wording_hash.as_ref().map(|h| h.as_str())
        });
    let match_verified = resolved.match_bound
        && body_ex
            .as_ref()
            .is_some_and(|ex| resolved.match_digest == ex.match_digest);
    let effective_kind_stale = kind_stale || body_ex.is_none() || !wording_verified;
    let (
        effective_affirmed_seq,
        keep_evidence,
        keep_vectors,
        lane_wording_override,
        lane_match_override,
    ) = if effective_kind_stale {
        let eff_aff = if resolved.wording_bound {
            affirmed_seq
        } else {
            None
        };
        (
            eff_aff,
            resolved.wording_bound,
            resolved.match_bound,
            Some(resolved.wording_hash),
            Some(resolved.match_digest),
        )
    } else {
        (affirmed_seq, true, match_verified, None, None)
    };

    let lane = import_lane_row(
        tx,
        schema,
        space_id,
        epoch,
        ek,
        lk,
        rec_uid,
        ns,
        decl,
        id,
        rev,
        body,
        updated_at,
        access,
        principal,
        created_rev,
        created_at,
        &flags,
        effective_affirmed_seq,
        effective_kind_stale,
        lane_wording_override.as_ref().map(|opt| opt.as_deref()),
        lane_match_override,
    )
    .await?;

    if effective_kind_stale {
        let s = schema.as_str();
        tx.execute(
            &format!(
                "UPDATE {s}.record_kinds SET stale = true \
                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
            ),
            &[&ns, &decl.kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    if keep_evidence && let Some(evidence) = standing.get("evidence").filter(|v| !v.is_null()) {
        let units: Vec<u32> = serde_json::from_value(member(evidence, "units")?.clone())
            .map_err(|e| StoreError::invalid(format!("archived evidence `units`: {e}")))?;
        let stored_ev = StoredRecordEvidence {
            doc: member_str(evidence, "doc")?.to_owned(),
            doc_hash: member_str(evidence, "docHash")?.to_owned(),
            units,
            rule: member_str(evidence, "rule")?.to_owned(),
            speaker: optional_str(evidence, "speaker").map(str::to_owned),
            verbatim: evidence.get("verbatim").and_then(Value::as_bool) == Some(true),
        };
        write_lane_evidence(
            tx, schema, space_id, epoch, ek, lk, lane, access, &stored_ev,
        )
        .await?;
    }

    if keep_vectors {
        for vector in member(standing, "vectors")?
            .as_array()
            .into_iter()
            .flatten()
        {
            let model = member_str(vector, "model")?;
            let bytes = base64url_decode(member_str(vector, "vector")?)?;
            write_lane_vector(
                tx, schema, space_id, epoch, ek, lk, lane, model, &bytes, access,
            )
            .await?;
        }
    }

    for decision in member(standing, "decisions")?
        .as_array()
        .into_iter()
        .flatten()
    {
        let seq = member_i64(decision, "seq")?;
        let assurance = umbel_store::archive::archived_assurance(
            member(decision, "assurance")?,
            "archived decision `assurance`",
        )?;
        let payload = StoredRecordDecision {
            id: id.to_owned(),
            decision: member_str(decision, "decision")?.to_owned(),
            wording_hash: member_str(decision, "wordingHash")?.to_owned(),
            by: member_str(decision, "by")?.to_owned(),
            at: member_str(decision, "at")?.to_owned(),
            assurance,
            trace_id: optional_str(decision, "traceId").map(str::to_owned),
        };
        insert_record_decision(
            tx, schema, space_id, epoch, ek, lk, seq, ns, &decl.kind, access, &payload,
        )
        .await?;
    }

    Ok(())
}

/// Materialize legacy schema-v1 `records.sealed_meta.standing` into schema-v2 lane tables during
/// `reindex_records` when a record upgraded from v1 does not yet have a `record_lane` row.
///
/// Preserves archived `createdRev`, `createdAt`, `decisions`, and (when the current declaration
/// keeps the same wording / match digest) `affirmedSeq`, `evidence`, and `vectors`. Returns
/// `(lane_id, wording_changed)`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn materialize_legacy_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    ek: &EpochKey,
    lk: &LookupKey,
    rec_uid: i64,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    rev: Rev,
    body: &Value,
    observed_at: &str,
    access: &[String],
    found: &umbel_store::lane::Extracted,
    flags: &[MemoryFlag],
    standing: &Value,
) -> Result<(i64, bool), StoreError> {
    let epoch = head.current_epoch;
    let legacy_decl = check_standing(&decl.kind, standing).map_err(|e| {
        StoreError::Corrupt(format!(
            "legacy v1 standing for `{ns}/{}/{id}`: {e}",
            decl.kind
        ))
    })?;
    let created_rev = Rev::try_from(member_i64(standing, "createdRev")?).map_err(|_| {
        StoreError::Corrupt("legacy v1 standing `createdRev` is negative".to_owned())
    })?;
    let created_at = member_str(standing, "createdAt")?;

    let resolved = resolve_stale_bindings(&legacy_decl, body, standing).map_err(|e| {
        StoreError::Corrupt(format!(
            "legacy v1 standing bindings for `{ns}/{}/{id}`: {e}",
            decl.kind
        ))
    })?;
    let new_wording = found.wording_hash.as_ref().map(|h| h.as_str());

    let archived_affirmed_seq = standing.get("affirmedSeq").and_then(Value::as_i64);
    let mut affirmed_wording: Option<String> = None;

    let s = schema.as_str();
    for decision in member(standing, "decisions")?
        .as_array()
        .into_iter()
        .flatten()
    {
        let seq = member_i64(decision, "seq")?;
        let wording_hash = member_str(decision, "wordingHash")?.to_owned();
        if archived_affirmed_seq == Some(seq) {
            affirmed_wording = Some(wording_hash.clone());
        }
        if let Some(existing_row) = tx
            .query_opt(
                &format!(
                    "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                     WHERE seq OPERATOR(pg_catalog.=) $1"
                ),
                &[&seq],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let existing = open_record_decision_row(&existing_row, space_id, keys)?;
            if existing.mirror.ns != ns
                || existing.mirror.kind != decl.kind
                || existing.mirror.id != id
            {
                return Err(StoreError::Corrupt(format!(
                    "legacy decision seq {seq} collides with another record"
                )));
            }
            continue;
        }
        let assurance = umbel_store::archive::archived_assurance(
            member(decision, "assurance")?,
            "legacy v1 decision `assurance`",
        )
        .map_err(|e| StoreError::Corrupt(e.to_string()))?;
        let payload = StoredRecordDecision {
            id: id.to_owned(),
            decision: member_str(decision, "decision")?.to_owned(),
            wording_hash,
            by: member_str(decision, "by")?.to_owned(),
            at: member_str(decision, "at")?.to_owned(),
            assurance,
            trace_id: optional_str(decision, "traceId").map(str::to_owned),
        };
        insert_record_decision(
            tx, schema, space_id, epoch, ek, lk, seq, ns, &decl.kind, access, &payload,
        )
        .await?;
    }

    let wording_changed = (resolved.wording_bound
        && resolved.wording_hash.as_deref() != new_wording)
        || (archived_affirmed_seq.is_some() && affirmed_wording.as_deref() != new_wording);
    let keep_wording_dependents = resolved.wording_bound && !wording_changed;
    // Amendment A25: preserve `affirmed_seq` whenever wording is established and unchanged, even
    // if `decl.standing` is currently false, so toggling standing back on retains the affirmation.
    let kept_affirmed_seq = if keep_wording_dependents {
        archived_affirmed_seq
    } else {
        None
    };

    let lane_id = crate::lane::next_lane_id(tx, schema).await?;
    crate::lane::codec::insert_record_lane(
        tx,
        schema,
        space_id,
        epoch,
        ek,
        lk,
        &crate::lane::codec::RecordLaneInput {
            lane: lane_id,
            rec_uid,
            ns,
            kind: &decl.kind,
            id,
            rev,
            created_rev,
            created_at,
            updated_at: observed_at,
            extracted: found,
            flags,
            affirmed_seq: kept_affirmed_seq,
            access,
        },
    )
    .await?;

    if keep_wording_dependents
        && let Some(evidence) = standing.get("evidence").filter(|v| !v.is_null())
    {
        let units: Vec<u32> = serde_json::from_value(member(evidence, "units")?.clone())
            .map_err(|e| StoreError::Corrupt(format!("legacy v1 evidence `units`: {e}")))?;
        let stored_ev = StoredRecordEvidence {
            doc: member_str(evidence, "doc")?.to_owned(),
            doc_hash: member_str(evidence, "docHash")?.to_owned(),
            units,
            rule: member_str(evidence, "rule")?.to_owned(),
            speaker: optional_str(evidence, "speaker").map(str::to_owned),
            verbatim: evidence.get("verbatim").and_then(Value::as_bool) == Some(true),
        };
        write_lane_evidence(
            tx, schema, space_id, epoch, ek, lk, lane_id, access, &stored_ev,
        )
        .await?;
        // Lazily backfill `doc_standing` for the cited pre-v2 document if it exists in
        // `documents` so both reader-mode standing evaluation and `check()` see it immediately.
        let doc_lookups = crate::space::all_epoch_lookups(
            crate::seal::LookupDomain::DocId,
            stored_ev.doc.as_bytes(),
            &head.live_epochs,
            keys,
        )?;
        let doc_rows = tx
            .query(
                &format!(
                    "SELECT {} FROM {s}.documents \
                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)",
                    crate::documents_codec::DOC_HEAD_SELECT
                ),
                &[&doc_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for drow in doc_rows {
            let opened_doc = crate::documents_codec::open_document_head(&drow, space_id, keys)?;
            if opened_doc.mirror.id == stored_ev.doc {
                crate::lane::codec::sync_doc_standing_from_head(
                    tx,
                    schema,
                    space_id,
                    epoch,
                    ek,
                    lk,
                    &head.live_epochs,
                    keys,
                    &opened_doc,
                )
                .await?;
                break;
            }
        }
    }

    if resolved.match_bound
        && found.match_digest.is_some()
        && resolved.match_digest == found.match_digest
    {
        for vector in member(standing, "vectors")?
            .as_array()
            .into_iter()
            .flatten()
        {
            let model = member_str(vector, "model")?;
            let bytes = base64url_decode(member_str(vector, "vector")?)?;
            write_lane_vector(
                tx, schema, space_id, epoch, ek, lk, lane_id, model, &bytes, access,
            )
            .await?;
        }
    }

    // Consume legacy v1 `records.sealed_meta.standing` atomically in the same write tx so a later
    // withdraw + lane drop + reindex can never resurrect the original v1 affirmation or export
    // stale standing metadata.
    clear_record_legacy_standing(tx, schema, space_id, keys, rec_uid).await?;

    Ok((lane_id, wording_changed))
}

/// Clear `records.sealed_meta.standing` to `None` in place by `rec_uid` (preserving `rev`,
/// `id_lookup`, `rec_uid`, and existing `DataKey`).
pub(crate) async fn clear_record_legacy_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    rec_uid: i64,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let Some(row) = tx
        .query_opt(
            &format!(
                "SELECT {} FROM {s}.records WHERE rec_uid OPERATOR(pg_catalog.=) $1 FOR UPDATE",
                crate::documents_codec::RECORD_FULL_SELECT
            ),
            &[&rec_uid],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    else {
        return Ok(());
    };
    let (rec, _mirror, mut meta, id_lookup, ep) =
        crate::documents_codec::open_record_full(&row, space_id, keys)?;
    if meta.standing.is_none() {
        return Ok(());
    }
    meta.standing = None;
    let wrapped_key: Vec<u8> = row.get(8);
    let (ek, _) = keys
        .get(&ep)
        .ok_or(StoreError::EpochMissing { epoch: ep })?;
    let pk = crate::composite_row_pk(&[rec.ns.as_bytes(), rec.kind.as_bytes(), &id_lookup]);
    let dk = crate::seal::unwrap_data_key(ek, space_id, ep, "records", &pk, &wrapped_key)?;
    let target = umbel_store::record_target(&rec.ns, &rec.kind, &rec.id);
    let meta_bytes = serde_json::to_vec(&meta)
        .map_err(|e| StoreError::Corrupt(format!("record meta json: {e}")))?;
    let new_sealed_meta = crate::seal::seal_value(
        &dk,
        &crate::seal::ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev: rec.rev,
            column: "sealed_meta",
        },
        &meta_bytes,
        crate::seal::PaddingBucket::Content,
    )?;
    tx.execute(
        &format!("UPDATE {s}.records SET sealed_meta = $1 WHERE rec_uid OPERATOR(pg_catalog.=) $2"),
        &[&new_sealed_meta, &rec_uid],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Preserve legacy v1 `decisions` into `record_decisions` and clear `records.sealed_meta.standing`
/// when `rebuild_chunk` drops an unindexable record, so neither decision history is lost nor stale
/// v1 standing resurfaces on export or a later rebuild.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn preserve_legacy_decisions_and_clear_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    ek: &EpochKey,
    lk: &LookupKey,
    rec_uid: i64,
    ns: &str,
    kind: &str,
    id: &str,
    access: &[String],
    standing: &Value,
) -> Result<(), StoreError> {
    let _ = check_standing(kind, standing).map_err(|e| {
        StoreError::Corrupt(format!("legacy v1 standing for `{ns}/{kind}/{id}`: {e}"))
    })?;
    let s = schema.as_str();
    for decision in member(standing, "decisions")?
        .as_array()
        .into_iter()
        .flatten()
    {
        let seq = member_i64(decision, "seq")?;
        if let Some(existing_row) = tx
            .query_opt(
                &format!(
                    "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                     WHERE seq OPERATOR(pg_catalog.=) $1"
                ),
                &[&seq],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let existing = open_record_decision_row(&existing_row, space_id, keys)?;
            if existing.mirror.ns != ns || existing.mirror.kind != kind || existing.mirror.id != id
            {
                return Err(StoreError::Corrupt(format!(
                    "legacy decision seq {seq} collides with another record"
                )));
            }
            continue;
        }
        let assurance = umbel_store::archive::archived_assurance(
            member(decision, "assurance")?,
            "legacy v1 decision `assurance`",
        )
        .map_err(|e| StoreError::Corrupt(e.to_string()))?;
        let payload = StoredRecordDecision {
            id: id.to_owned(),
            decision: member_str(decision, "decision")?.to_owned(),
            wording_hash: member_str(decision, "wordingHash")?.to_owned(),
            by: member_str(decision, "by")?.to_owned(),
            at: member_str(decision, "at")?.to_owned(),
            assurance,
            trace_id: optional_str(decision, "traceId").map(str::to_owned),
        };
        insert_record_decision(
            tx,
            schema,
            space_id,
            head.current_epoch,
            ek,
            lk,
            seq,
            ns,
            kind,
            access,
            &payload,
        )
        .await?;
    }
    clear_record_legacy_standing(tx, schema, space_id, keys, rec_uid).await
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use umbel_store::{Assurance, Evidence};

    use super::{check_own, check_standing};

    fn declared(evidence: bool) -> Value {
        let assurance = Assurance::declared(
            "work",
            "2026-12-02T08:00:00Z",
            "c1",
            Evidence {
                rule: "entra-passkey".to_owned(),
                acr_claim: "acrs".to_owned(),
                amr: vec!["fido".to_owned()],
            },
        );
        let mut value = serde_json::to_value(assurance).unwrap();
        if !evidence {
            value.as_object_mut().unwrap().remove("evidence");
        }
        value
    }

    fn standing(assurance: Value) -> Value {
        json!({
            "decl": { "keys": [], "kind": "note", "match": null, "standing": true, "text": ["/body"] },
            "createdRev": 1,
            "createdAt": "2026-12-02T08:00:00Z",
            "flags": [],
            "vectors": [],
            "decisions": [{
                "seq": 1,
                "decision": "affirm",
                "wordingHash": "w",
                "by": "ada",
                "at": "2026-12-02T08:00:00Z",
                "assurance": assurance,
            }],
        })
    }

    fn own(assurance: Value) -> Value {
        json!({ "docHash": "h", "by": "ada", "at": "2026-12-02T08:00:00Z", "rev": 1, "assurance": assurance })
    }

    // Issue #3818: serde alone restored one, and standing counted it.
    #[test]
    fn an_import_refuses_a_declared_assurance_without_its_evidence() {
        check_standing("note", &standing(declared(true))).unwrap();
        check_own(&own(declared(true))).unwrap();
        let err = check_standing("note", &standing(declared(false))).unwrap_err();
        assert!(
            matches!(err, umbel_store::StoreError::Invalid(_)),
            "{err:?}"
        );
        assert!(
            err.to_string().contains("archived decision `assurance`"),
            "{err}"
        );
        let err = check_own(&own(declared(false))).unwrap_err();
        assert!(
            matches!(err, umbel_store::StoreError::Invalid(_)),
            "{err:?}"
        );
        assert!(
            err.to_string().contains("archived own `assurance`"),
            "{err}"
        );
    }
}
