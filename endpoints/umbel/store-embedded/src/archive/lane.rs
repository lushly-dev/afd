//! The record lane's own state in an archive: a record's `standing` object and a document's
//! `own` mark. What the lane derives from a declaration and a body (terms, keys, quota charges)
//! is not archived; an import derives it again, so another backend need not share these tables.

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use umbel_store::StoreError;
use umbel_store::archive::{
    ArchivedDecision, ArchivedOwn, ArchivedStanding, StandingImportPlan, base64url_encode,
    unindexed_standing_json,
};

use crate::error::Fail;
use crate::lane::import_lane_row;

fn sql(error: rusqlite::Error) -> StoreError {
    StoreError::from(Fail::Sql(error))
}

fn parse(column: &str, text: &str) -> Result<Value, StoreError> {
    serde_json::from_str(text).map_err(|e| StoreError::Corrupt(format!("{column} json: {e}")))
}

fn to_json_text<T: serde::Serialize>(value: &T) -> Result<String, StoreError> {
    serde_json::to_string(value).map_err(|e| StoreError::invalid(format!("standing json: {e}")))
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
        return Ok(Some(unindexed_standing_json(
            &parse("record kind declaration", &decl)?,
            stale != 0,
            decisions,
        )));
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

fn insert_decisions(
    tx: &Transaction<'_>,
    ns: &str,
    kind: &str,
    id: &str,
    decisions: &[ArchivedDecision],
) -> Result<(), Fail> {
    for decision in decisions {
        tx.execute(
            "INSERT INTO record_decisions (seq, ns, kind, id, decision, wording_hash, by, at, assurance, trace_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                decision.seq,
                ns,
                kind,
                id,
                decision.decision.as_str(),
                decision.wording_hash,
                decision.by,
                decision.at,
                to_json_text(&decision.assurance)?,
                decision.trace_id,
            ],
        )?;
    }
    Ok(())
}

/// Write a record's lane rows from its validated [`ArchivedStanding`], inside the import's
/// transaction. The record's `records` row is already written.
pub(super) fn import_standing(
    tx: &Transaction<'_>,
    ns: &str,
    id: &str,
    body: &Value,
    principal: Option<&str>,
    standing: &ArchivedStanding,
) -> Result<(), Fail> {
    let decl = &standing.decl;
    match standing.plan_import(body)? {
        StandingImportPlan::Unindexed { effective_stale } => {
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
            insert_decisions(tx, ns, &decl.kind, id, &standing.decisions)?;
            Ok(())
        }
        StandingImportPlan::Indexed(plan) => {
            let lane = import_lane_row(
                tx,
                ns,
                decl,
                id,
                principal,
                standing.created_rev,
                &standing.created_at,
                &standing.flags,
                plan.effective_affirmed_seq,
                &plan.extracted,
            )?;
            if plan.effective_kind_stale {
                tx.execute(
                    "UPDATE record_kinds SET stale = 1 WHERE ns = ?1 AND kind = ?2",
                    params![ns, decl.kind],
                )?;
            }
            if plan.keep_evidence
                && let Some(evidence) = &standing.evidence
            {
                tx.execute(
                    "INSERT INTO record_evidence (lane, doc, doc_hash, units, rule, speaker, verbatim)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        lane,
                        evidence.doc,
                        evidence.doc_hash,
                        to_json_text(&evidence.units)?,
                        evidence.rule,
                        evidence.speaker,
                        i64::from(evidence.verbatim),
                    ],
                )?;
            }
            if plan.keep_vectors {
                for vector in &standing.vectors {
                    tx.execute(
                        "INSERT INTO record_vectors (lane, model, vector) VALUES (?1, ?2, ?3)",
                        params![lane, vector.model, vector.vector],
                    )?;
                }
            }
            insert_decisions(tx, ns, &decl.kind, id, &standing.decisions)?;
            Ok(())
        }
    }
}

/// Write a document's `doc_own` mark inside the import's transaction.
pub(super) fn import_own(tx: &Transaction<'_>, doc: &str, own: &ArchivedOwn) -> Result<(), Fail> {
    tx.execute(
        "INSERT INTO doc_own (doc, doc_hash, speaker, rev, by, at, assurance, trace_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            doc,
            own.doc_hash,
            own.speaker,
            own.rev,
            own.by,
            own.at,
            to_json_text(&own.assurance)?,
            own.trace_id,
        ],
    )?;
    Ok(())
}
