//! Memory-record and memory-change row insertion for embedded archive imports.

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, params};
use serde_json::Value;
use umbel_store::archive::{MemoryArchiveState, base64url_decode};
use umbel_store::{AccessSet, Rev, StoreError};

use super::wrapped;
use crate::error::{Fail, to_i64};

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
            let body_b64 = sealed
                .get("body")
                .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
            let body_blob = base64url_decode(body_b64)?;
            let version_blob = sealed
                .get("version")
                .map(|b64| base64url_decode(b64))
                .transpose()?;
            let envelope = obj
                .get("envelope")
                .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?;
            umbel_store::archive::archived_memory_envelope(envelope, id)?;
            let envelope_json = serde_json::to_string(envelope)
                .map_err(|e| StoreError::invalid(format!("envelope json: {e}")))?;

            let is_first_version = !inserted_records.contains(id);
            if is_first_version {
                let agent_json = obj
                    .get("agent")
                    .filter(|v| !v.is_null())
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| StoreError::invalid(format!("agent json: {e}")))?;
                let flags_json =
                    serde_json::to_string(obj.get("flags").unwrap_or(&Value::Array(Vec::new())))
                        .map_err(|e| StoreError::invalid(format!("flags json: {e}")))?;
                let flagged =
                    i64::from(obj.get("flagged").and_then(Value::as_bool).unwrap_or(false));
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
