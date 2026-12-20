//! Memory-record and memory-change row insertion for embedded archive imports.

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, params};
use serde_json::Value;
use umbel_store::archive::{MemoryArchiveState, archived_memory_body, base64url_decode};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Rev, StoreError};

use super::wrapped;
use crate::error::{Fail, to_i64};
use crate::memory::import_seals::stage_body_copy;

#[allow(clippy::too_many_arguments)]
pub(super) fn insert_memory_item(
    conn: &Connection,
    id: &str,
    version: u32,
    state: MemoryArchiveState,
    metadata: &Value,
    sealed: &BTreeMap<String, String>,
    aad: u32,
    inserted_records: &mut HashSet<String>,
    max_created_rev: &mut i64,
) -> Result<(), Fail> {
    match state {
        MemoryArchiveState::Live => {
            let obj = metadata
                .as_object()
                .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
            let req_str = |k: &str| -> Result<String, StoreError> {
                obj.get(k)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| StoreError::invalid(format!("memory metadata missing `{k}`")))
            };
            let opt_str = |k: &str| -> Option<String> {
                obj.get(k).and_then(Value::as_str).map(str::to_owned)
            };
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
            let expires = req_i64("expires")?;
            let created_rev = req_i64("createdRev")?;
            umbel_store::archive::archived_memory_created_rev(created_rev, id)?;
            // Every live version counts toward the head check, as on PostgreSQL (#4539 row 20).
            *max_created_rev = (*max_created_rev).max(created_rev);
            let stored_bytes = req_i64("storedBytes")?;
            let valid_from = req_i64("validFrom")?;
            let recorded_at = req_i64("recordedAt")?;
            let access_arr: Vec<String> = serde_json::from_value(
                obj.get("access")
                    .cloned()
                    .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
            )
            .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
            let access_set = AccessSet::new(access_arr)?;
            let body_blob = archived_memory_body(sealed)?;
            // An empty version blob is no sealed part, as PostgreSQL's importer reads it (#4735).
            let version_blob = sealed
                .get("version")
                .map(|b64| base64url_decode(b64))
                .transpose()?
                .filter(|blob| !blob.is_empty());
            let envelope = obj
                .get("envelope")
                .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?;
            umbel_store::archive::archived_memory_envelope(envelope, id)?;
            let envelope_json = serde_json::to_string(envelope)
                .map_err(|e| StoreError::invalid(format!("envelope json: {e}")))?;

            let is_first_version = !inserted_records.contains(id);
            if is_first_version {
                let agent_json = umbel_store::archive::archived_memory_agent(metadata)?
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| StoreError::invalid(format!("agent json: {e}")))?;
                // Each flag a finding this store knows, and a missing `flagged` read from the
                // flags, as PostgreSQL's importer does (#4539 row 21).
                let flag_names: Vec<String> = obj
                    .get("flags")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|e| StoreError::invalid(format!("memory flags: {e}")))?
                    .unwrap_or_default();
                if let Some(unknown) = flag_names.iter().find(|n| MemoryFlag::parse(n).is_none()) {
                    return Err(StoreError::invalid(format!("unknown flag `{unknown}`")).into());
                }
                let flags_json = serde_json::to_string(&flag_names)
                    .map_err(|e| StoreError::invalid(format!("flags json: {e}")))?;
                let flagged = i64::from(
                    obj.get("flagged")
                        .and_then(Value::as_bool)
                        .unwrap_or(!flag_names.is_empty()),
                );
                let access_json = serde_json::to_string(access_set.tokens())
                    .map_err(|e| StoreError::invalid(format!("access json: {e}")))?;
                let supersedes_json = serde_json::to_string(
                    obj.get("supersedes").unwrap_or(&Value::Array(Vec::new())),
                )
                .map_err(|e| StoreError::invalid(format!("supersedes json: {e}")))?;

                conn.execute(
                    "INSERT INTO records (id, class, owner, project, agent_id, agent, session,
                         capture_key, flags, flagged, expires, created_rev, stored_bytes,
                         indexed, sensitivity, access, supersedes, sealed)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, ?14, ?15, ?16, ?17)",
                    params![
                        id,
                        class,
                        owner,
                        opt_str("project"),
                        opt_str("agentId"),
                        agent_json,
                        opt_str("session"),
                        opt_str("captureKey"),
                        flags_json,
                        flagged,
                        expires,
                        created_rev,
                        stored_bytes,
                        sensitivity,
                        access_json,
                        supersedes_json,
                        body_blob,
                    ],
                )?;

                for token in access_set.tokens() {
                    conn.execute(
                        "INSERT INTO record_access (id, token) VALUES (?1, ?2)",
                        params![id, token],
                    )?;
                }
                if let Some(obs_list) = obj.get("observations").and_then(Value::as_array) {
                    for obs in obs_list {
                        let obs_session = obs
                            .get("session")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let obs_at = obs.get("at").and_then(Value::as_i64).unwrap_or(0);
                        conn.execute(
                            "INSERT INTO observations (id, session, at) VALUES (?1, ?2, ?3)",
                            params![id, obs_session, obs_at],
                        )?;
                    }
                }
                inserted_records.insert(id.to_owned());
            } else if aad == 1 {
                stage_body_copy(conn, id, version, &body_blob)?;
            }

            let has_nonempty_version = version_blob.as_ref().is_some_and(|b| !b.is_empty());
            conn.execute(
                "INSERT INTO versions (id, record_version, valid_from, valid_until, recorded_at,
                     recorded_until, authority, inv_at, inv_by, inv_reason, superseded_by,
                     envelope, sealed)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    id,
                    version,
                    valid_from,
                    opt_i64("validUntil"),
                    recorded_at,
                    opt_i64("recordedUntil"),
                    authority,
                    opt_i64("invAt"),
                    opt_str("invBy"),
                    opt_str("invReason"),
                    opt_str("supersededBy"),
                    envelope_json,
                    version_blob,
                ],
            )?;
            wrapped::record_memory_item(
                conn,
                id,
                version,
                aad,
                sealed,
                has_nonempty_version,
                is_first_version,
            )?;
        }
        MemoryArchiveState::Tombstone | MemoryArchiveState::Destroyed => {
            let obj = metadata.as_object();
            let erased_at = obj
                .and_then(|o| o.get("erasedAt"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let trace_id = obj
                .and_then(|o| o.get("traceId"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let kind = obj
                .and_then(|o| o.get("tombstoneKind"))
                .and_then(Value::as_str)
                .unwrap_or("forget");
            conn.execute(
                "INSERT OR IGNORE INTO tombstones (id, erased_at, trace_id, kind)
                 VALUES (?1, ?2, ?3, ?4)",
                params![id, erased_at, trace_id, kind],
            )?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn insert_memory_change_item(
    conn: &Connection,
    rev: Rev,
    change: &str,
    id: &str,
    record_version: u32,
    trace_id: Option<&str>,
    at_ms: i64,
    access: &[String],
    owner: &str,
    agent: Option<&str>,
    bytes: u64,
    principal: Option<&str>,
) -> Result<(), Fail> {
    let rev_i = to_i64(rev)?;
    conn.execute(
        "INSERT INTO changes (rev, kind, id, record_version, trace_id, at, owner, agent, bytes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rev_i,
            change,
            id,
            record_version,
            trace_id,
            at_ms,
            owner,
            agent,
            to_i64(bytes)?
        ],
    )?;
    if let Some(actor) = principal.filter(|a| !a.is_empty()) {
        conn.execute(
            "INSERT INTO change_actor (rev, actor) VALUES (?1, ?2)",
            params![rev_i, actor],
        )?;
    }
    let fallback = ["space".to_owned()];
    let access_tokens = if access.is_empty() {
        &fallback[..]
    } else {
        access
    };
    for token in access_tokens {
        conn.execute(
            "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
            params![rev_i, token],
        )?;
    }
    Ok(())
}

/// The memory change log's own checks once every item is in, as PostgreSQL's importer makes them
/// (#4539 row 20): revisions 1 to n with none missing, and no live version's `createdRev`
/// (`max_created`, the highest of them) past the head.
pub(super) fn check_memory_change_log(conn: &Connection, max_created: i64) -> Result<(), Fail> {
    let (count, max_rev): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(MAX(rev), 0) FROM changes",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if max_rev != count {
        let missing: i64 = conn.query_row(
            "SELECT COALESCE(MIN(c.rev + 1), 1) FROM (SELECT 0 AS rev UNION ALL SELECT rev FROM changes) c
             WHERE NOT EXISTS (SELECT 1 FROM changes n WHERE n.rev = c.rev + 1)",
            [],
            |row| row.get(0),
        )?;
        return Err(StoreError::invalid(format!(
            "archive memory change log is not dense: missing rev {missing}"
        ))
        .into());
    }
    if max_created > count {
        return Err(StoreError::invalid(format!(
            "archived memory createdRev ({max_created}) exceeds memory change log head ({count})"
        ))
        .into());
    }
    Ok(())
}
