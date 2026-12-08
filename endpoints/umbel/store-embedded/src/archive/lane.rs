//! The record lane's own state in an archive: a record's `standing` object and a document's
//! `own` mark. What the lane derives from a declaration and a body (terms, keys, quota charges)
//! is not archived; an import derives it again, so another backend need not share these tables.

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use umbel_store::StoreError;
use umbel_store::archive::{base64url_decode, base64url_encode};
use umbel_store::lane::RecordDecl;
use umbel_store::memory::MemoryFlag;

use crate::error::Fail;
use crate::lane::import_lane_row;

fn sql(error: rusqlite::Error) -> StoreError {
    StoreError::from(Fail::Sql(error))
}

fn parse(column: &str, text: &str) -> Result<Value, StoreError> {
    serde_json::from_str(text).map_err(|e| StoreError::Corrupt(format!("{column} json: {e}")))
}

fn text(value: &Value) -> Result<String, StoreError> {
    serde_json::to_string(value).map_err(|e| StoreError::invalid(format!("standing json: {e}")))
}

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

/// A record's lane state, or `None` when it has neither a lane row nor retained decisions.
pub(super) fn export_standing(
    conn: &Connection,
    ns: &str,
    kind: &str,
    id: &str,
) -> Result<Option<Value>, StoreError> {
    let row = conn
        .query_row(
            "SELECT l.lane, l.created_rev, l.created_at, l.flags, l.affirmed_seq,
                    l.wording_hash, l.match_digest, k.decl, k.stale
             FROM record_lane l JOIN record_kinds k ON k.ns = l.ns AND k.kind = l.kind
             WHERE l.ns = ?1 AND l.kind = ?2 AND l.id = ?3",
            params![ns, kind, id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<Vec<u8>>>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, i64>(8)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?;
    let Some((
        lane,
        created_rev,
        created_at,
        flags,
        affirmed_seq,
        wording_hash,
        match_digest,
        decl,
        stale,
    )) = row
    else {
        // Preserve the kind's declaration, ready/stale state, and any retained `record_decisions`
        // for unindexed records of a declared kind (even when `decisions` is empty, so a ready
        // kind with only unindexed records does not restore as stale). `createdRev: 0` and
        // `createdAt: "1970-01-01T00:00:00.000Z"` are constant placeholders ignored by import.
        let kind_row = conn
            .query_row(
                "SELECT decl, stale FROM record_kinds WHERE ns = ?1 AND kind = ?2",
                params![ns, kind],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(sql)?;
        let Some((decl, stale)) = kind_row else {
            return Ok(None);
        };
        let decisions = export_decisions(conn, ns, kind, id)?;
        return Ok(Some(json!({
            "decl": parse("record kind declaration", &decl)?,
            "kindStale": stale != 0,
            "unindexed": true,
            "createdRev": 0,
            "createdAt": "1970-01-01T00:00:00.000Z",
            "flags": [],
            "affirmedSeq": Value::Null,
            "evidence": Value::Null,
            "vectors": [],
            "decisions": decisions,
        })));
    };
    let evidence = conn
        .query_row(
            "SELECT doc, doc_hash, units, rule, speaker, verbatim FROM record_evidence
             WHERE lane = ?1",
            [lane],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?
        .map(|(doc, doc_hash, units, rule, speaker, verbatim)| {
            Ok::<_, StoreError>(json!({
                "doc": doc,
                "docHash": doc_hash,
                "units": parse("evidence units", &units)?,
                "rule": rule,
                "speaker": speaker,
                "verbatim": verbatim != 0,
            }))
        })
        .transpose()?;
    let mut vectors = Vec::new();
    let mut statement = conn
        .prepare("SELECT model, vector FROM record_vectors WHERE lane = ?1 ORDER BY model")
        .map_err(sql)?;
    let mut rows = statement.query([lane]).map_err(sql)?;
    while let Some(row) = rows.next().map_err(sql)? {
        let model: String = row.get(0).map_err(sql)?;
        let vector: Vec<u8> = row.get(1).map_err(sql)?;
        vectors.push(json!({ "model": model, "vector": base64url_encode(&vector) }));
    }
    let out = json!({
        "decl": parse("record kind declaration", &decl)?,
        "kindStale": stale != 0,
        "createdRev": created_rev,
        "createdAt": created_at,
        "flags": parse("lane flags", &flags)?,
        "affirmedSeq": affirmed_seq,
        "evidence": evidence,
        "vectors": vectors,
        "decisions": export_decisions(conn, ns, kind, id)?,
        "laneWordingHash": wording_hash,
        "laneMatchDigest": match_digest.as_ref().map(|d| base64url_encode(d)),
    });
    Ok(Some(out))
}

fn export_decisions(
    conn: &Connection,
    ns: &str,
    kind: &str,
    id: &str,
) -> Result<Vec<Value>, StoreError> {
    let mut statement = conn
        .prepare(
            "SELECT seq, decision, wording_hash, by, at, assurance, trace_id FROM record_decisions
             WHERE ns = ?1 AND kind = ?2 AND id = ?3 ORDER BY seq",
        )
        .map_err(sql)?;
    let mut rows = statement.query(params![ns, kind, id]).map_err(sql)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(sql)? {
        let assurance: String = row.get(5).map_err(sql)?;
        out.push(json!({
            "seq": row.get::<_, i64>(0).map_err(sql)?,
            "decision": row.get::<_, String>(1).map_err(sql)?,
            "wordingHash": row.get::<_, String>(2).map_err(sql)?,
            "by": row.get::<_, String>(3).map_err(sql)?,
            "at": row.get::<_, String>(4).map_err(sql)?,
            "assurance": parse("decision assurance", &assurance)?,
            "traceId": row.get::<_, Option<String>>(6).map_err(sql)?,
        }));
    }
    Ok(out)
}

/// A document's `doc_own` mark, if it has one.
pub(super) fn export_own(conn: &Connection, doc: &str) -> Result<Option<Value>, StoreError> {
    conn.query_row(
        "SELECT doc_hash, speaker, rev, by, at, assurance, trace_id FROM doc_own WHERE doc = ?1",
        [doc],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        },
    )
    .optional()
    .map_err(sql)?
    .map(|(doc_hash, speaker, rev, by, at, assurance, trace_id)| {
        Ok(json!({
            "docHash": doc_hash,
            "speaker": speaker,
            "rev": rev,
            "by": by,
            "at": at,
            "assurance": parse("own assurance", &assurance)?,
            "traceId": trace_id,
        }))
    })
    .transpose()
}

/// Check an archived `standing` object's shape and declaration before anything is written.
pub(super) fn check_standing(kind: &str, standing: &Value) -> Result<RecordDecl, StoreError> {
    let decl = RecordDecl::from_json(member(standing, "decl")?)?;
    if decl.kind != kind {
        return Err(StoreError::invalid(
            "archived standing declares another kind than its record's",
        ));
    }
    member_i64(standing, "createdRev")?;
    member_str(standing, "createdAt")?;
    // Each flag a finding this store knows, and each evidence unit a number, as PostgreSQL's
    // importer requires (#4539 row 19).
    let flag_names: Vec<String> = serde_json::from_value(member(standing, "flags")?.clone())
        .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
    if let Some(unknown) = flag_names.iter().find(|n| MemoryFlag::parse(n).is_none()) {
        return Err(StoreError::invalid(format!(
            "archived standing `flags`: a lane row holds the unknown finding `{unknown}`"
        )));
    }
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

/// Write a record's lane rows from its archived `standing`, inside the import's transaction.
/// The record's `records` row is already written.
#[allow(clippy::too_many_arguments)]
pub(super) fn import_standing(
    tx: &Transaction<'_>,
    ns: &str,
    id: &str,
    body: &Value,
    principal: Option<&str>,
    decl: &RecordDecl,
    standing: &Value,
) -> Result<(), Fail> {
    let affirmed = standing.get("affirmedSeq").and_then(Value::as_i64);
    let kind_stale = member(standing, "kindStale")?.as_bool() == Some(true);
    let unindexed = standing.get("unindexed").and_then(Value::as_bool) == Some(true);

    if unindexed {
        // If an `unindexed: true` record's body now extracts cleanly (e.g. edited on legacy v1
        // without clearing `unindexed`), promote the kind to stale so `reindex_records` indexes it
        // rather than reporting `Ready` while omitting an indexable record.
        let effective_stale = kind_stale || umbel_store::lane::extract(decl, body).is_ok();
        let hash = decl.hash();
        tx.execute(
            "INSERT OR IGNORE INTO record_kinds (ns, kind, decl_hash, decl, stale)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                ns,
                decl.kind,
                hash.as_str(),
                umbel_store::canonical_json(&decl.to_json()),
                i64::from(effective_stale),
            ],
        )?;
        if effective_stale {
            tx.execute(
                "UPDATE record_kinds SET stale = 1 WHERE ns = ?1 AND kind = ?2",
                params![ns, decl.kind],
            )?;
        }
        for decision in member(standing, "decisions")?
            .as_array()
            .into_iter()
            .flatten()
        {
            tx.execute(
                "INSERT INTO record_decisions (seq, ns, kind, id, decision, wording_hash, by, at, assurance, trace_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    member_i64(decision, "seq")?,
                    ns,
                    decl.kind,
                    id,
                    member_str(decision, "decision")?,
                    member_str(decision, "wordingHash")?,
                    member_str(decision, "by")?,
                    member_str(decision, "at")?,
                    text(member(decision, "assurance")?)?,
                    optional_str(decision, "traceId"),
                ],
            )?;
        }
        return Ok(());
    }

    // Always establish wording/match bindings before retaining evidence, affirmations, vectors,
    // or scan flags (even when `kindStale: false`, so a direct restore of a legacy PostgreSQL
    // schema-v1 backup whose `put_record` edited a body—including making it unindexable or adding
    // scannable text—promotes the kind to stale and fails closed until `reindex_records` runs).
    let resolved = umbel_store::lane::resolve_stale_bindings(decl, body, standing)?;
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
        effective_affirmed,
        keep_evidence,
        keep_vectors,
        lane_wording_override,
        lane_match_override,
    ) = if effective_kind_stale {
        let eff_aff = if resolved.wording_bound {
            affirmed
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
        (affirmed, true, match_verified, None, None)
    };

    let lane = import_lane_row(
        tx,
        ns,
        decl,
        id,
        body,
        principal,
        umbel_store::Rev::try_from(member_i64(standing, "createdRev")?)
            .map_err(|_| StoreError::invalid("archived standing `createdRev` is negative"))?,
        member_str(standing, "createdAt")?,
        &text(member(standing, "flags")?)?,
        effective_affirmed,
        effective_kind_stale,
        lane_wording_override.as_ref().map(|opt| opt.as_deref()),
        lane_match_override,
    )?;
    if effective_kind_stale {
        tx.execute(
            "UPDATE record_kinds SET stale = 1 WHERE ns = ?1 AND kind = ?2",
            params![ns, decl.kind],
        )?;
    }
    if keep_evidence && let Some(evidence) = standing.get("evidence").filter(|v| !v.is_null()) {
        tx.execute(
            "INSERT INTO record_evidence (lane, doc, doc_hash, units, rule, speaker, verbatim)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                lane,
                member_str(evidence, "doc")?,
                member_str(evidence, "docHash")?,
                text(member(evidence, "units")?)?,
                member_str(evidence, "rule")?,
                optional_str(evidence, "speaker"),
                i64::from(evidence.get("verbatim").and_then(Value::as_bool) == Some(true)),
            ],
        )?;
    }
    if keep_vectors {
        for vector in member(standing, "vectors")?
            .as_array()
            .into_iter()
            .flatten()
        {
            tx.execute(
                "INSERT INTO record_vectors (lane, model, vector) VALUES (?1, ?2, ?3)",
                params![
                    lane,
                    member_str(vector, "model")?,
                    base64url_decode(member_str(vector, "vector")?)?
                ],
            )?;
        }
    }
    for decision in member(standing, "decisions")?
        .as_array()
        .into_iter()
        .flatten()
    {
        tx.execute(
            "INSERT INTO record_decisions (seq, ns, kind, id, decision, wording_hash, by, at, assurance, trace_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                member_i64(decision, "seq")?,
                ns,
                decl.kind,
                id,
                member_str(decision, "decision")?,
                member_str(decision, "wordingHash")?,
                member_str(decision, "by")?,
                member_str(decision, "at")?,
                text(member(decision, "assurance")?)?,
                optional_str(decision, "traceId"),
            ],
        )?;
    }
    Ok(())
}

/// Check an archived `own` mark's shape before anything is written.
pub(super) fn check_own(own: &Value) -> Result<(), StoreError> {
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

/// Write a document's `doc_own` mark inside the import's transaction.
pub(super) fn import_own(tx: &Transaction<'_>, doc: &str, own: &Value) -> Result<(), Fail> {
    tx.execute(
        "INSERT INTO doc_own (doc, doc_hash, speaker, rev, by, at, assurance, trace_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            doc,
            member_str(own, "docHash")?,
            optional_str(own, "speaker"),
            member_i64(own, "rev")?,
            member_str(own, "by")?,
            member_str(own, "at")?,
            text(member(own, "assurance")?)?,
            optional_str(own, "traceId"),
        ],
    )?;
    Ok(())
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

    // Issue #3818: the import only checked the member was there.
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
