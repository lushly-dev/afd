//! Writing a snapshot's archive items, in the order section 2.2's files list them.

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value, json};
use umbel_store::StoreError;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
use umbel_store::memory::format_instant;

use super::lane::{export_own, export_standing};
use crate::error::{Fail, to_u64};

fn sql(error: rusqlite::Error) -> StoreError {
    StoreError::from(Fail::Sql(error))
}

/// The access tokens `change_access` holds for revision `rev`, in byte order.
fn change_tokens(
    statement: &mut rusqlite::Statement<'_>,
    rev: i64,
) -> Result<Vec<String>, StoreError> {
    statement
        .query_map([rev], |r| r.get(0))
        .map_err(sql)?
        .collect::<Result<_, _>>()
        .map_err(sql)
}

pub(super) fn export_documents(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT d.doc, d.rev, d.sensitivity, d.flags, d.record, d.bytes
             FROM documents d ORDER BY d.doc",
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut access_stmt = conn
        .prepare("SELECT token FROM doc_access WHERE doc = ?1 ORDER BY token")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut rows = stmt.query([]).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    while let Some(row) = rows.next().map_err(|e| StoreError::from(Fail::Sql(e)))? {
        let id: String = row.get(0).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let rev = to_u64(row.get(1).map_err(|e| StoreError::from(Fail::Sql(e)))?)?;
        let sensitivity: String = row.get(2).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let flags_raw: String = row.get(3).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let record_raw: String = row.get(4).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let bytes: Vec<u8> = row.get(5).map_err(|e| StoreError::from(Fail::Sql(e)))?;

        let mut flags: Vec<String> = serde_json::from_str(&flags_raw)
            .map_err(|e| StoreError::Corrupt(format!("document flags json: {e}")))?;
        flags.sort();

        let mut record_obj: Map<String, Value> = serde_json::from_str(&record_raw)
            .map_err(|e| StoreError::Corrupt(format!("document record json: {e}")))?;
        let envelope = record_obj
            .remove("envelope")
            .ok_or_else(|| StoreError::Corrupt(format!("document `{id}` has no envelope")))?;
        // Remove fields carried at the top level of ArchiveItem::Document to avoid duplication
        // while keeping collection, path, type, title, status, contentHash, size, meta, etc.
        record_obj.remove("access");
        record_obj.remove("sensitivity");
        record_obj.remove("flags");

        let access: Vec<String> = access_stmt
            .query_map([&id], |r| r.get(0))
            .map_err(|e| StoreError::from(Fail::Sql(e)))?
            .collect::<Result<_, _>>()
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let own = export_own(conn, &id)?;
        let held: Option<String> = conn
            .query_row("SELECT doc_hash FROM doc_held WHERE doc = ?1", [&id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql)?;

        sink(ArchiveItem::Document {
            id,
            rev,
            bytes: base64url_encode(&bytes),
            metadata: Value::Object(record_obj),
            envelope,
            access,
            sensitivity,
            flags,
            own,
            held,
        })?;
    }
    Ok(())
}

pub(super) fn export_records(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT r.ns, r.kind, r.id, r.rev, r.body, r.envelope
             FROM records r ORDER BY r.ns, r.kind, r.id",
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut rows = stmt.query([]).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    while let Some(row) = rows.next().map_err(|e| StoreError::from(Fail::Sql(e)))? {
        let ns: String = row.get(0).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let record_kind: String = row.get(1).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let id: String = row.get(2).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let rev = to_u64(row.get(3).map_err(|e| StoreError::from(Fail::Sql(e)))?)?;
        let body_raw: String = row.get(4).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let env_raw: String = row.get(5).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let body: Value = serde_json::from_str(&body_raw)
            .map_err(|e| StoreError::Corrupt(format!("record body json: {e}")))?;
        let envelope: Value = serde_json::from_str(&env_raw)
            .map_err(|e| StoreError::Corrupt(format!("record envelope json: {e}")))?;
        let standing = export_standing(conn, &ns, &record_kind, &id)?;
        sink(ArchiveItem::Record {
            ns,
            record_kind,
            id,
            rev,
            body,
            envelope,
            standing,
        })?;
    }
    Ok(())
}

fn has_table(conn: &Connection, table: &str) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |r| r.get(0),
    )
    .map_err(sql)
}

pub(super) fn export_changes(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let query = if has_table(conn, "change_principal")? {
        "SELECT c.rev, c.kind, c.target, c.content_hash, c.trace_id, cp.principal, c.at
         FROM changes c LEFT JOIN change_principal cp ON cp.rev = c.rev ORDER BY c.rev"
    } else {
        "SELECT c.rev, c.kind, c.target, c.content_hash, c.trace_id, NULL, c.at
         FROM changes c ORDER BY c.rev"
    };
    let mut stmt = conn
        .prepare(query)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut access_stmt = conn
        .prepare("SELECT token FROM change_access WHERE rev = ?1 ORDER BY token")
        .map_err(sql)?;
    let mut rows = stmt.query([]).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    while let Some(row) = rows.next().map_err(|e| StoreError::from(Fail::Sql(e)))? {
        let raw_rev: i64 = row.get(0).map_err(sql)?;
        let rev = to_u64(raw_rev)?;
        let change: String = row.get(1).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let target: String = row.get(2).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let content_hash: Option<String> =
            row.get(3).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let trace_id: Option<String> = row.get(4).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let principal: Option<String> = row.get(5).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let at: String = row.get(6).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        sink(ArchiveItem::Change {
            rev,
            change,
            target,
            content_hash,
            trace_id,
            at,
            access: Some(change_tokens(&mut access_stmt, raw_rev)?).filter(|t| !t.is_empty()),
            principal,
        })?;
    }
    Ok(())
}

pub(super) fn export_graph(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let applied = to_u64(
        conn.query_row("SELECT rev FROM graph_applied WHERE id = 1", [], |r| {
            r.get(0)
        })
        .map_err(|e| StoreError::from(Fail::Sql(e)))?,
    )?;
    let mut origin_stmt = conn
        .prepare(
            "SELECT DISTINCT origin FROM nodes
             UNION SELECT DISTINCT origin FROM edges
             ORDER BY origin",
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let origins: Vec<String> = origin_stmt
        .query_map([], |r| r.get(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?
        .collect::<Result<_, _>>()
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if origins.is_empty() {
        return Ok(());
    }
    let rev = applied.max(1);
    let mut node_stmt = conn
        .prepare("SELECT id, kind, label FROM nodes WHERE origin = ?1 ORDER BY id")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut edge_stmt = conn
        .prepare(
            "SELECT from_node, to_node, kind, weight FROM edges
             WHERE origin = ?1 ORDER BY from_node, to_node, kind",
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    for origin in origins {
        let nodes: Vec<Value> = node_stmt
            .query_map([&origin], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "kind": r.get::<_, String>(1)?,
                    "label": r.get::<_, String>(2)?,
                }))
            })
            .map_err(|e| StoreError::from(Fail::Sql(e)))?
            .collect::<Result<_, _>>()
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let edges: Vec<Value> = edge_stmt
            .query_map([&origin], |r| {
                let w = r.get::<_, i64>(3)?;
                Ok(json!({
                    "from": r.get::<_, String>(0)?,
                    "to": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "weight": u64::try_from(w).unwrap_or(0),
                }))
            })
            .map_err(|e| StoreError::from(Fail::Sql(e)))?
            .collect::<Result<_, _>>()
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        sink(ArchiveItem::Graph {
            origin,
            rev,
            contribution: json!({ "nodes": nodes, "edges": edges }),
        })?;
    }
    Ok(())
}

pub(super) fn export_memory_items(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let mut obs_stmt = conn
        .prepare("SELECT session, at FROM observations WHERE id = ?1 ORDER BY rowid")
        .map_err(sql)?;
    let has_unresolved =
        has_table(conn, "unresolved_pg_records")? && has_table(conn, "unresolved_pg_versions")?;
    let live_query = if has_unresolved {
        "SELECT r.id, r.class, r.owner, r.project, r.agent_id, r.agent, r.session,
                r.capture_key, r.flags, r.flagged, r.expires, r.created_rev, r.stored_bytes,
                r.sensitivity, r.access, r.supersedes, r.sealed,
                v.record_version, v.valid_from, v.valid_until, v.recorded_at, v.recorded_until,
                v.authority, v.inv_at, v.inv_by, v.inv_reason, v.superseded_by, v.envelope,
                v.sealed,
                COALESCE(ur.aad_version, 1), ur.record_mirror, uv.version_mirror
         FROM records r
         JOIN versions v ON v.id = r.id
         LEFT JOIN unresolved_pg_records ur ON ur.id = r.id
         LEFT JOIN unresolved_pg_versions uv
                ON uv.id = v.id AND uv.record_version = v.record_version
         ORDER BY r.id, v.record_version"
    } else {
        "SELECT r.id, r.class, r.owner, r.project, r.agent_id, r.agent, r.session,
                r.capture_key, r.flags, r.flagged, r.expires, r.created_rev, r.stored_bytes,
                r.sensitivity, r.access, r.supersedes, r.sealed,
                v.record_version, v.valid_from, v.valid_until, v.recorded_at, v.recorded_until,
                v.authority, v.inv_at, v.inv_by, v.inv_reason, v.superseded_by, v.envelope,
                v.sealed,
                1, NULL, NULL
         FROM records r JOIN versions v ON v.id = r.id
         ORDER BY r.id, v.record_version"
    };
    let mut live_stmt = conn.prepare(live_query).map_err(sql)?;
    let mut tomb_stmt = conn
        .prepare("SELECT id, erased_at, trace_id, kind FROM tombstones ORDER BY id")
        .map_err(sql)?;

    let mut live_rows = live_stmt.query([]).map_err(sql)?;
    let mut tomb_rows = tomb_stmt.query([]).map_err(sql)?;

    let mut next_live = read_next_live(&mut live_rows, &mut obs_stmt)?;
    let mut next_tomb = read_next_tomb(&mut tomb_rows)?;

    // Merge-stream both ordered cursors so live records and tombstones emit in exact
    // `ArchiveItem::sort_key()` order with O(1) memory.
    loop {
        match (next_live, next_tomb) {
            (Some(live), Some(tomb)) => {
                if live.sort_key() <= tomb.sort_key() {
                    next_live = read_next_live(&mut live_rows, &mut obs_stmt)?;
                    next_tomb = Some(tomb);
                    sink(live)?;
                } else {
                    next_live = Some(live);
                    next_tomb = read_next_tomb(&mut tomb_rows)?;
                    sink(tomb)?;
                }
            }
            (Some(live), None) => {
                next_live = read_next_live(&mut live_rows, &mut obs_stmt)?;
                next_tomb = None;
                sink(live)?;
            }
            (None, Some(tomb)) => {
                next_live = None;
                next_tomb = read_next_tomb(&mut tomb_rows)?;
                sink(tomb)?;
            }
            (None, None) => break,
        }
    }
    Ok(())
}

fn read_next_live(
    rows: &mut rusqlite::Rows<'_>,
    obs_stmt: &mut rusqlite::Statement<'_>,
) -> Result<Option<ArchiveItem>, StoreError> {
    let Some(row) = rows.next().map_err(sql)? else {
        return Ok(None);
    };
    let id: String = row.get(0).map_err(sql)?;
    let class: String = row.get(1).map_err(sql)?;
    let owner: String = row.get(2).map_err(sql)?;
    let project: Option<String> = row.get(3).map_err(sql)?;
    let agent_id: Option<String> = row.get(4).map_err(sql)?;
    let agent_raw: Option<String> = row.get(5).map_err(sql)?;
    let session: Option<String> = row.get(6).map_err(sql)?;
    let capture_key: Option<String> = row.get(7).map_err(sql)?;
    let flags_raw: String = row.get(8).map_err(sql)?;
    let flagged: i64 = row.get(9).map_err(sql)?;
    let expires: i64 = row.get(10).map_err(sql)?;
    let created_rev: i64 = row.get(11).map_err(sql)?;
    let stored_bytes: i64 = row.get(12).map_err(sql)?;
    let sensitivity: String = row.get(13).map_err(sql)?;
    let access_raw: String = row.get(14).map_err(sql)?;
    let supersedes_raw: String = row.get(15).map_err(sql)?;
    let body_sealed: Vec<u8> = row.get(16).map_err(sql)?;
    let version: u32 = row.get(17).map_err(sql)?;
    let valid_from: i64 = row.get(18).map_err(sql)?;
    let valid_until: Option<i64> = row.get(19).map_err(sql)?;
    let recorded_at: i64 = row.get(20).map_err(sql)?;
    let recorded_until: Option<i64> = row.get(21).map_err(sql)?;
    let authority: String = row.get(22).map_err(sql)?;
    let inv_at: Option<i64> = row.get(23).map_err(sql)?;
    let inv_by: Option<String> = row.get(24).map_err(sql)?;
    let inv_reason: Option<String> = row.get(25).map_err(sql)?;
    let superseded_by: Option<String> = row.get(26).map_err(sql)?;
    let envelope_raw: String = row.get(27).map_err(sql)?;
    let version_sealed: Option<Vec<u8>> = row.get(28).map_err(sql)?;
    let aad_raw: i64 = row.get(29).map_err(sql)?;
    let aad = u32::try_from(aad_raw)
        .ok()
        .filter(|&v| v == 1 || v == 2)
        .ok_or_else(|| {
            StoreError::Corrupt(format!(
                "memory record `{id}` has invalid aad_version {aad_raw}"
            ))
        })?;
    let record_mirror: Option<Vec<u8>> = row.get(30).map_err(sql)?;
    let version_mirror: Option<Vec<u8>> = row.get(31).map_err(sql)?;
    if aad == 2 {
        if record_mirror.as_ref().is_none_or(Vec::is_empty) {
            return Err(StoreError::Corrupt(format!(
                "AD v2 memory record `{id}` is missing record_mirror"
            )));
        }
        if version_mirror.as_ref().is_none_or(Vec::is_empty) {
            return Err(StoreError::Corrupt(format!(
                "AD v2 memory record `{id}` version {version} is missing version_mirror"
            )));
        }
    } else if record_mirror.is_some() || version_mirror.is_some() {
        return Err(StoreError::Corrupt(format!(
            "AD v1 memory record `{id}` carries unexpected mirror data"
        )));
    }

    let agent: Value = match agent_raw {
        Some(raw) => serde_json::from_str(&raw)
            .map_err(|e| StoreError::Corrupt(format!("memory agent json: {e}")))?,
        None => Value::Null,
    };
    let flags: Value = serde_json::from_str(&flags_raw)
        .map_err(|e| StoreError::Corrupt(format!("memory flags json: {e}")))?;
    let access: Value = serde_json::from_str(&access_raw)
        .map_err(|e| StoreError::Corrupt(format!("memory access json: {e}")))?;
    let supersedes: Value = serde_json::from_str(&supersedes_raw)
        .map_err(|e| StoreError::Corrupt(format!("memory supersedes json: {e}")))?;
    let envelope: Value = serde_json::from_str(&envelope_raw)
        .map_err(|e| StoreError::Corrupt(format!("memory envelope json: {e}")))?;
    let observations: Vec<Value> = obs_stmt
        .query_map([&id], |r| {
            Ok(json!({
                "session": r.get::<_, Option<String>>(0)?,
                "at": r.get::<_, i64>(1)?,
            }))
        })
        .map_err(sql)?
        .collect::<Result<_, _>>()
        .map_err(sql)?;

    let mut sealed = BTreeMap::new();
    sealed.insert("body".to_owned(), base64url_encode(&body_sealed));
    if let Some(blob) = version_sealed {
        sealed.insert("version".to_owned(), base64url_encode(&blob));
    }
    if let Some(blob) = record_mirror {
        sealed.insert("recordMirror".to_owned(), base64url_encode(&blob));
    }
    if let Some(blob) = version_mirror {
        sealed.insert("versionMirror".to_owned(), base64url_encode(&blob));
    }

    let metadata = json!({
        "class": class,
        "owner": owner,
        "project": project,
        "agentId": agent_id,
        "agent": agent,
        "session": session,
        "captureKey": capture_key,
        "flags": flags,
        "flagged": flagged != 0,
        "expires": expires,
        "createdRev": created_rev,
        "storedBytes": stored_bytes,
        "sensitivity": sensitivity,
        "access": access,
        "supersedes": supersedes,
        "validFrom": valid_from,
        "validUntil": valid_until,
        "recordedAt": recorded_at,
        "recordedUntil": recorded_until,
        "authority": authority,
        "invAt": inv_at,
        "invBy": inv_by,
        "invReason": inv_reason,
        "supersededBy": superseded_by,
        "envelope": envelope,
        "observations": observations,
    });
    Ok(Some(ArchiveItem::Memory {
        id,
        version,
        state: MemoryArchiveState::Live,
        metadata,
        sealed,
        aad,
        capture_erased: None,
    }))
}

fn read_next_tomb(rows: &mut rusqlite::Rows<'_>) -> Result<Option<ArchiveItem>, StoreError> {
    let Some(row) = rows.next().map_err(sql)? else {
        return Ok(None);
    };
    let id: String = row.get(0).map_err(sql)?;
    let erased_at: i64 = row.get(1).map_err(sql)?;
    let trace_id: Option<String> = row.get(2).map_err(sql)?;
    let kind: String = row.get(3).map_err(sql)?;
    Ok(Some(ArchiveItem::Memory {
        id,
        version: 1,
        state: MemoryArchiveState::Tombstone,
        metadata: json!({
            "erasedAt": erased_at,
            "traceId": trace_id,
            "tombstoneKind": kind,
        }),
        sealed: BTreeMap::new(),
        aad: 1,
        capture_erased: None,
    }))
}

pub(super) fn export_memory_keys(
    conn: &Connection,
    store_id: &str,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let query = if has_table(conn, "unresolved_pg_records")?
        && has_table(conn, "unresolved_pg_versions")?
    {
        "SELECT r.id, ur.epoch, ur.wrapped_key
         FROM records r
         LEFT JOIN unresolved_pg_records ur ON ur.id = r.id
         ORDER BY r.id"
    } else {
        "SELECT r.id, NULL, NULL FROM records r ORDER BY r.id"
    };
    let mut stmt = conn.prepare(query).map_err(sql)?;
    let mut rows = stmt.query([]).map_err(sql)?;
    while let Some(row) = rows.next().map_err(sql)? {
        let id: String = row.get(0).map_err(sql)?;
        let epoch: Option<i64> = row.get(1).map_err(sql)?;
        let wrapped: Option<Vec<u8>> = row.get(2).map_err(sql)?;
        let key = match (epoch, wrapped) {
            (Some(epoch), Some(wrapped)) => ArchiveMemoryKey::Wrapped {
                epoch: to_u64(epoch)?,
                wrapped: base64url_encode(&wrapped),
            },
            (None, None) => ArchiveMemoryKey::Keyfile {
                store_id: store_id.to_owned(),
            },
            _ => {
                return Err(StoreError::Corrupt(format!(
                    "unresolved_pg_records row for `{id}` is incomplete"
                )));
            }
        };
        sink(ArchiveItem::MemoryKey { id, key })?;
    }
    Ok(())
}

pub(super) fn export_memory_changes(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let query = if has_table(conn, "change_actor")? {
        "SELECT c.rev, c.kind, c.id, c.record_version, c.trace_id, c.at, c.owner, c.agent, c.bytes, ca.actor
         FROM changes c
         LEFT JOIN change_actor ca ON ca.rev = c.rev
         ORDER BY c.rev"
    } else {
        // Unmigrated or frozen v1 memory.sqlite3: project the same v1 -> v2 actor attribution
        // without mutating the read-only snapshot connection (#3406).
        "SELECT c.rev, c.kind, c.id, c.record_version, c.trace_id, c.at, c.owner, c.agent, c.bytes,
                CASE
                    WHEN c.kind IN ('created', 'observed') AND c.owner <> '' THEN c.owner
                    WHEN c.kind = 'invalidated' THEN (
                        SELECT v.inv_by FROM versions v
                        WHERE v.id = c.id AND v.record_version = c.record_version
                    )
                    WHEN c.kind = 'confirmed' THEN (
                        SELECT json_extract(v.envelope, '$.confirmation.by') FROM versions v
                        WHERE v.id = c.id AND v.record_version = c.record_version
                    )
                    ELSE NULL
                END
         FROM changes c
         ORDER BY c.rev"
    };
    let mut stmt = conn
        .prepare(query)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut access_stmt = conn
        .prepare("SELECT token FROM change_access WHERE rev = ?1 ORDER BY token")
        .map_err(sql)?;
    let mut rows = stmt.query([]).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    while let Some(row) = rows.next().map_err(|e| StoreError::from(Fail::Sql(e)))? {
        let rev = to_u64(row.get(0).map_err(|e| StoreError::from(Fail::Sql(e)))?)?;
        let change: String = row.get(1).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let id: String = row.get(2).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let record_version: u32 = row.get(3).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let trace_id: Option<String> = row.get(4).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let at_ms: i64 = row.get(5).map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let raw_rev: i64 = row.get(0).map_err(sql)?;
        let owner: String = row.get(6).map_err(sql)?;
        let agent: Option<String> = row.get(7).map_err(sql)?;
        let bytes: i64 = row.get(8).map_err(sql)?;
        let principal: Option<String> = row.get(9).map_err(sql)?;
        let access = change_tokens(&mut access_stmt, raw_rev)?;
        sink(ArchiveItem::MemoryChange {
            rev,
            change,
            id,
            record_version,
            trace_id,
            at: format_instant(at_ms),
            access: (!access.is_empty()).then_some(access),
            owner: (!owner.is_empty()).then_some(owner),
            agent,
            bytes: Some(to_u64(bytes)?),
            principal,
        })?;
    }
    Ok(())
}

/// The capture key prefixes forgets erased (`capture_erasures`), by owner and prefix.
pub(super) fn export_memory_erasures(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT owner, key_prefix, erased_at, trace_id FROM capture_erasures
             ORDER BY owner, key_prefix",
        )
        .map_err(sql)?;
    let mut rows = stmt.query([]).map_err(sql)?;
    while let Some(row) = rows.next().map_err(sql)? {
        sink(ArchiveItem::MemoryErasure {
            owner: row.get(0).map_err(sql)?,
            key_prefix: row.get(1).map_err(sql)?,
            erased_at: format_instant(row.get(2).map_err(sql)?),
            trace_id: row.get(3).map_err(sql)?,
        })?;
    }
    Ok(())
}

/// The memory writes' idempotency receipts, by owner, authority and key.
pub(super) fn export_memory_receipts(
    conn: &Connection,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT owner, authority, key, rev, at, receipt FROM idempotency
             ORDER BY owner, authority, key",
        )
        .map_err(sql)?;
    let mut rows = stmt.query([]).map_err(sql)?;
    while let Some(row) = rows.next().map_err(sql)? {
        sink(ArchiveItem::MemoryReceipt {
            owner: row.get(0).map_err(sql)?,
            authority: row.get(1).map_err(sql)?,
            key: row.get(2).map_err(sql)?,
            rev: to_u64(row.get(3).map_err(sql)?)?,
            at: format_instant(row.get(4).map_err(sql)?),
            receipt: row.get(5).map_err(sql)?,
        })?;
    }
    Ok(())
}
