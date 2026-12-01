//! Reading validated archive items into an empty space: `store.sqlite3` in one transaction,
//! then `memory.sqlite3` in another.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use rusqlite::{TransactionBehavior, params};
use serde_json::{Value, json};
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode};
use umbel_store::{
    AccessSet, ContentHash, DocGraph, DocumentWrite, Envelope, Rev, StoreError, canonical_json,
    check_identifier, check_record, record_target,
};

use super::checks::{check_items, check_key_file, clear_memory, clear_store, remove_memory_files};
use super::lane::{check_own, check_standing, import_own, import_standing};
use super::{enum_to_text, is_memory_empty, is_store_tx_empty};
use crate::error::{Fail, to_i64};
use crate::memory::keys::{self, KeyFile};
use crate::memory::schema::{MEMORY_SCHEMA, MEMORY_SCHEMA_VERSION};
use crate::move_state::{check_writable, check_writable_dir, lock_space_exclusive, random_hex_128};
use crate::time::parse_rfc3339_ms;
use crate::{KEYS_FILE, MEMORY_FILE, STORE_DIR, SqliteMemoryStore, SqliteStore, StoreOptions};

/// Import validated archive items into an empty space.
pub(crate) fn import_items(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    sqlite: &SqliteStore,
    memory: &SqliteMemoryStore,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    // Held for the whole import: no freeze, thaw, retire or memory write can come between the
    // emptiness checks and the writes, or between the two databases' commits.
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    check_writable_dir(space_dir)?;

    let mut all = Vec::new();
    for item in items {
        let item = item?;
        item.validate()?;
        all.push(item);
    }
    check_items(&all)?;

    let mut docs = Vec::new();
    let mut records = Vec::new();
    let mut changes = Vec::new();
    let mut graphs = Vec::new();
    let mut memories = Vec::new();
    let mut memory_keys = Vec::new();
    let mut memory_changes = Vec::new();
    let mut memory_rows = Vec::new();

    for item in all {
        match item {
            ArchiveItem::Document { .. } => docs.push(item),
            ArchiveItem::Record { .. } => records.push(item),
            ArchiveItem::Change { .. } => changes.push(item),
            ArchiveItem::Graph { .. } => graphs.push(item),
            ArchiveItem::Memory { .. } => memories.push(item),
            ArchiveItem::MemoryKey { .. } => memory_keys.push(item),
            ArchiveItem::MemoryChange { .. } => memory_changes.push(item),
            ArchiveItem::MemoryErasure { .. } | ArchiveItem::MemoryReceipt { .. } => {
                memory_rows.push(item);
            }
        }
    }

    // Refuse non-empty memory before touching store.sqlite3 so nothing partial can be written.
    let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    if mem_path.is_file() && !is_memory_empty(&mem_path, options)? {
        return Err(StoreError::Conflict {
            current: Some("target memory store is not empty".to_owned()),
        });
    }

    // Validate memory items up front before committing anything to store.sqlite3.
    let mem_store_id = validate_memory_keys(&memory_keys)?;
    check_key_file(
        &space_dir.join(STORE_DIR).join(KEYS_FILE),
        mem_store_id.as_deref(),
        timeout,
    )?;
    validate_memory_items(&memories)?;
    for item in &memory_changes {
        if let ArchiveItem::MemoryChange { at, .. } = item
            && parse_rfc3339_ms(at).is_none()
        {
            return Err(StoreError::invalid(format!(
                "invalid memory change timestamp `{at}`"
            )));
        }
    }

    // Track access tokens per document/record target so imported changes get accurate change_access.
    let mut target_access: HashMap<String, Vec<String>> = HashMap::new();
    let mut prepared_docs = Vec::with_capacity(docs.len());
    for item in docs {
        let ArchiveItem::Document {
            id,
            rev,
            bytes,
            metadata,
            envelope,
            access,
            sensitivity,
            flags,
            own,
            held,
        } = item
        else {
            unreachable!();
        };
        if let Some(own) = &own {
            check_own(own)?;
        }
        let raw_bytes = base64url_decode(&bytes)?;
        let mut obj = metadata
            .as_object()
            .cloned()
            .ok_or_else(|| StoreError::invalid("document metadata must be an object"))?;
        obj.insert("id".to_owned(), Value::String(id.clone()));
        obj.insert("envelope".to_owned(), envelope);
        obj.insert("access".to_owned(), json!(access));
        obj.insert("sensitivity".to_owned(), Value::String(sensitivity.clone()));
        obj.insert("flags".to_owned(), json!(flags));
        let meta_json = serde_json::to_string(&Value::Object(obj))
            .map_err(|e| StoreError::invalid(format!("document metadata json: {e}")))?;
        let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
        doc.check(space)?;
        let record_json = doc.metadata_json()?;
        let flags_json = serde_json::to_string(&doc.flags)
            .map_err(|e| StoreError::Corrupt(format!("flags json: {e}")))?;
        let status_text = enum_to_text(&doc.status)?;
        let sens_text = enum_to_text(&doc.sensitivity)?;
        target_access.insert(doc.id.clone(), doc.access.tokens().to_vec());
        prepared_docs.push((
            doc,
            rev,
            record_json,
            flags_json,
            status_text,
            sens_text,
            (own, held),
        ));
    }

    let mut prepared_records = Vec::with_capacity(records.len());
    let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
    for item in records {
        let ArchiveItem::Record {
            ns,
            record_kind,
            id,
            rev,
            body,
            envelope,
            standing,
        } = item
        else {
            unreachable!();
        };
        let lane = standing
            .map(|standing| check_standing(&record_kind, &standing).map(|decl| (decl, standing)))
            .transpose()?;
        if let Some((ref decl, _)) = lane {
            let decl_hash = decl.hash();
            let nk = (ns.clone(), record_kind.clone());
            if let Some(prev_hash) = seen_kind_decls.get(&nk) {
                if *prev_hash != decl_hash {
                    return Err(StoreError::invalid(format!(
                        "archive contains conflicting declarations for record kind `{ns}/{record_kind}`"
                    )));
                }
            } else {
                seen_kind_decls.insert(nk, decl_hash);
            }
        }
        let env: Envelope = serde_json::from_value(envelope.clone())
            .map_err(|e| StoreError::invalid(format!("record envelope: {e}")))?;
        check_record(&ns, &record_kind, &id, &body, &env, space)?;
        let access = umbel_store::AccessSet::new(env.access.clone())?;
        let body_json = serde_json::to_string(&body)
            .map_err(|e| StoreError::invalid(format!("record body json: {e}")))?;
        let env_json = serde_json::to_string(&env)
            .map_err(|e| StoreError::invalid(format!("record envelope json: {e}")))?;
        let hash = ContentHash::of(canonical_json(&body).as_bytes());
        let target = record_target(&ns, &record_kind, &id);
        target_access.insert(target, access.tokens().to_vec());
        let principal = env.principal.clone();
        prepared_records.push(PreparedRecord {
            ns,
            kind: record_kind,
            id,
            rev,
            hash,
            body,
            body_json,
            env_json,
            access,
            principal,
            lane,
        });
    }

    let mut prepared_graphs = Vec::with_capacity(graphs.len());
    let mut max_graph_rev: Rev = 0;
    for item in graphs {
        let ArchiveItem::Graph {
            origin,
            rev,
            contribution,
        } = item
        else {
            unreachable!();
        };
        check_identifier("a graph origin", &origin)?;
        let graph: DocGraph = serde_json::from_value(contribution)
            .map_err(|e| StoreError::invalid(format!("graph contribution: {e}")))?;
        max_graph_rev = max_graph_rev.max(rev);
        prepared_graphs.push((origin, graph));
    }

    // Import into `store.sqlite3` in ONE `BEGIN IMMEDIATE` transaction.
    let space_dir_owned = space_dir.to_path_buf();
    sqlite.pool().with_raw(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        check_writable(&tx, &space_dir_owned)?;
        if !is_store_tx_empty(&tx)? {
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            }
            .into());
        }
        for (doc, rev, record_json, flags_json, status_text, sens_text, _) in &prepared_docs {
            tx.execute(
                "INSERT INTO documents (doc, rev, collection, path, doc_type, title, status,
                     content_hash, size, sensitivity, flags, record, bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    doc.id,
                    to_i64(*rev)?,
                    doc.collection,
                    doc.path,
                    doc.doc_type,
                    doc.title,
                    status_text,
                    doc.content_hash.as_str(),
                    to_i64(doc.size)?,
                    sens_text,
                    flags_json,
                    record_json,
                    doc.bytes
                ],
            )?;
            for token in doc.access.tokens() {
                tx.execute(
                    "INSERT INTO doc_access (doc, token) VALUES (?1, ?2)",
                    params![doc.id, token],
                )?;
            }
        }
        for record in &prepared_records {
            let PreparedRecord {
                ns,
                kind,
                id,
                rev,
                hash,
                body_json,
                env_json,
                access,
                ..
            } = record;
            tx.execute(
                "INSERT INTO records (ns, kind, id, rev, content_hash, body, envelope)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    ns,
                    kind,
                    id,
                    to_i64(*rev)?,
                    hash.as_str(),
                    body_json,
                    env_json
                ],
            )?;
            for token in access.tokens() {
                tx.execute(
                    "INSERT INTO record_access (ns, kind, id, token) VALUES (?1, ?2, ?3, ?4)",
                    params![ns, kind, id, token],
                )?;
            }
        }
        // Lane rows hang from `records` and `doc_own` from `documents`, so both follow them.
        let mut kinds_with_missing_standing: std::collections::HashSet<(&str, &str)> =
            std::collections::HashSet::new();
        for record in &prepared_records {
            if let Some((decl, standing)) = &record.lane {
                import_standing(
                    &tx,
                    &record.ns,
                    &record.id,
                    &record.body,
                    record.principal.as_deref(),
                    decl,
                    standing,
                )?;
            } else {
                kinds_with_missing_standing.insert((record.ns.as_str(), record.kind.as_str()));
            }
        }
        // Any declared kind that also has a sibling record without archived `standing` (e.g. from
        // a legacy schema-v1 backup) must stay stale until `reindex_records` indexes the sibling.
        for (ns, kind) in kinds_with_missing_standing {
            tx.execute(
                "UPDATE record_kinds SET stale = 1 WHERE ns = ?1 AND kind = ?2",
                params![ns, kind],
            )?;
        }
        for (doc, _, _, _, _, _, (own, held)) in &prepared_docs {
            if let Some(own) = own {
                import_own(&tx, &doc.id, own)?;
            }
            if let Some(held) = held {
                tx.execute(
                    "INSERT INTO doc_held (doc, doc_hash) VALUES (?1, ?2)",
                    params![doc.id, held],
                )?;
            }
        }
        let mut max_change_rev: Rev = 0;
        for item in &changes {
            let ArchiveItem::Change {
                rev,
                change,
                target,
                content_hash,
                trace_id,
                at,
                access,
                principal,
            } = item
            else {
                unreachable!();
            };
            max_change_rev = max_change_rev.max(*rev);
            let rev_i = to_i64(*rev)?;
            tx.execute(
                "INSERT INTO changes (rev, kind, target, content_hash, trace_id, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![rev_i, change, target, content_hash, trace_id, at],
            )?;
            if let Some(principal) = principal {
                tx.execute(
                    "INSERT INTO change_principal (rev, principal) VALUES (?1, ?2)",
                    params![rev_i, principal],
                )?;
            }
            // The access the change was recorded with; an archive without it (none is written
            // so) takes its target's current access, and a deleted target's falls to `space`.
            let fallback = vec!["space".to_owned()];
            let tokens = access
                .as_ref()
                .or_else(|| target_access.get(target))
                .unwrap_or(&fallback);
            for token in tokens {
                tx.execute(
                    "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
                    params![rev_i, token],
                )?;
            }
        }
        for (origin, graph) in &prepared_graphs {
            for node in &graph.nodes {
                tx.execute(
                    "INSERT INTO nodes (origin, id, kind, label) VALUES (?1, ?2, ?3, ?4)",
                    params![origin, node.id, node.kind, node.label],
                )?;
            }
            for edge in &graph.edges {
                tx.execute(
                    "INSERT INTO edges (origin, from_node, to_node, kind, weight)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![origin, edge.from, edge.to, edge.kind, to_i64(edge.weight)?],
                )?;
            }
        }
        let applied = max_graph_rev.min(max_change_rev);
        tx.execute(
            "UPDATE graph_applied SET rev = ?1 WHERE id = 1",
            [to_i64(applied)?],
        )?;
        tx.commit()?;
        Ok(())
    })?;

    // Import memory items if any exist. `store.sqlite3` has committed, so a failure here
    // returns both databases to the empty state the import found them in.
    if !memories.is_empty() || !memory_changes.is_empty() || !memory_rows.is_empty() {
        let memory_existed = mem_path.is_file();
        let imported = import_memory_items(
            space_dir,
            space,
            options,
            memory,
            mem_store_id,
            &memories,
            &memory_changes,
            &memory_rows,
        );
        if let Err(error) = imported {
            let cleared = if memory_existed {
                clear_memory(&mem_path, timeout)
            } else {
                remove_memory_files(&mem_path)
            };
            memory.reset_cached();
            // A rollback that did not finish is what the operator must act on; it names the
            // import's own failure and each half of the rollback that failed.
            let rollback: Vec<String> = [
                clear_store(sqlite)
                    .err()
                    .map(|e| format!("store.sqlite3: {e}")),
                cleared.err().map(|e| format!("memory.sqlite3: {e}")),
            ]
            .into_iter()
            .flatten()
            .collect();
            if !rollback.is_empty() {
                return Err(StoreError::Io(format!(
                    "the import failed ({error}) and returning the space to empty did not finish ({})",
                    rollback.join("; ")
                )));
            }
            return Err(error);
        }
    }

    Ok(())
}

fn validate_memory_items(memories: &[ArchiveItem]) -> Result<(), StoreError> {
    for item in memories {
        let ArchiveItem::Memory {
            state,
            metadata,
            sealed,
            ..
        } = item
        else {
            unreachable!();
        };
        if matches!(state, MemoryArchiveState::Live) {
            let obj = metadata
                .as_object()
                .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
            for key in ["class", "owner", "sensitivity", "authority"] {
                if obj.get(key).and_then(Value::as_str).is_none() {
                    return Err(StoreError::invalid(format!(
                        "memory metadata missing `{key}`"
                    )));
                }
            }
            for key in [
                "expires",
                "createdRev",
                "storedBytes",
                "validFrom",
                "recordedAt",
            ] {
                if obj.get(key).and_then(Value::as_i64).is_none() {
                    return Err(StoreError::invalid(format!(
                        "memory metadata missing `{key}`"
                    )));
                }
            }
            let access_arr: Vec<String> = serde_json::from_value(
                obj.get("access")
                    .cloned()
                    .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
            )
            .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
            AccessSet::new(access_arr)?;
            if obj.get("envelope").is_none() {
                return Err(StoreError::invalid("memory metadata missing `envelope`"));
            }
            let body_b64 = sealed
                .get("body")
                .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
            base64url_decode(body_b64)?;
            if let Some(version_b64) = sealed.get("version") {
                base64url_decode(version_b64)?;
            }
        }
    }
    Ok(())
}

fn validate_memory_keys(keys: &[ArchiveItem]) -> Result<Option<String>, StoreError> {
    let mut store_id: Option<String> = None;
    for item in keys {
        let ArchiveItem::MemoryKey { key, .. } = item else {
            unreachable!();
        };
        match key {
            ArchiveMemoryKey::Keyfile { store_id: sid } => {
                if let Some(prev) = &store_id
                    && prev != sid
                {
                    return Err(StoreError::invalid(
                        "archive memory-key entries disagree on storeId",
                    ));
                }
                store_id = Some(sid.clone());
            }
            ArchiveMemoryKey::Wrapped { .. } => {
                return Err(StoreError::Unsupported(
                    "the embedded backend cannot import epoch-wrapped memory keys".to_owned(),
                ));
            }
        }
    }
    Ok(store_id)
}

#[allow(clippy::too_many_arguments)]
fn import_memory_items(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    memory: &SqliteMemoryStore,
    archive_store_id: Option<String>,
    memories: &[ArchiveItem],
    memory_changes: &[ArchiveItem],
    memory_rows: &[ArchiveItem],
) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    std::fs::create_dir_all(&store_dir)
        .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    let mem_path = store_dir.join(MEMORY_FILE);
    let keys_path = store_dir.join(KEYS_FILE);
    let timeout = Duration::from_millis(options.lock_timeout_ms);

    let store_id = match archive_store_id {
        Some(id) => id,
        None if keys_path.is_file() => keys::identity_of(&keys_path, timeout)?,
        None => random_hex_128()?,
    };

    // Create memory.sqlite3 with 0600 permissions, WAL, and MEMORY_SCHEMA (no records_fts yet).
    crate::memory::pool::create_private(&mem_path)
        .map_err(|e| StoreError::Io(format!("{}: {e}", mem_path.display())))?;
    let mut conn = crate::memory::pool::connect(&mem_path, timeout).map_err(StoreError::from)?;
    conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get::<_, String>(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;

    let mut rec_meta: HashMap<String, (String, Option<String>, Vec<String>)> = HashMap::new();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let has_meta: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if !has_meta {
        tx.execute_batch(MEMORY_SCHEMA)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    let mut inserted_records: HashMap<String, ()> = HashMap::new();
    for item in memories {
        let ArchiveItem::Memory {
            id,
            version,
            state,
            metadata,
            sealed,
            ..
        } = item
        else {
            unreachable!();
        };
        match state {
            MemoryArchiveState::Live => {
                let obj = metadata
                    .as_object()
                    .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
                let req_str = |k: &str| -> Result<String, StoreError> {
                    obj.get(k)
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            StoreError::invalid(format!("memory metadata missing `{k}`"))
                        })
                };
                let opt_str = |k: &str| -> Option<String> {
                    obj.get(k).and_then(Value::as_str).map(str::to_owned)
                };
                let req_i64 = |k: &str| -> Result<i64, StoreError> {
                    obj.get(k).and_then(Value::as_i64).ok_or_else(|| {
                        StoreError::invalid(format!("memory metadata missing `{k}`"))
                    })
                };
                let opt_i64 = |k: &str| -> Option<i64> { obj.get(k).and_then(Value::as_i64) };

                let class = req_str("class")?;
                let owner = req_str("owner")?;
                let agent_id = opt_str("agentId");
                let access_arr: Vec<String> = serde_json::from_value(
                    obj.get("access")
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
                )
                .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
                let access_set = AccessSet::new(access_arr.clone())?;
                rec_meta.insert(
                    id.clone(),
                    (
                        owner.clone(),
                        agent_id.clone(),
                        access_set.tokens().to_vec(),
                    ),
                );

                if !inserted_records.contains_key(id) {
                    let body_b64 = sealed
                        .get("body")
                        .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
                    let body_blob = base64url_decode(body_b64)?;
                    let agent_json = obj
                        .get("agent")
                        .filter(|v| !v.is_null())
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|e| StoreError::invalid(format!("agent json: {e}")))?;
                    let flags_json = serde_json::to_string(
                        obj.get("flags").unwrap_or(&Value::Array(Vec::new())),
                    )
                    .map_err(|e| StoreError::invalid(format!("flags json: {e}")))?;
                    let flagged =
                        i64::from(obj.get("flagged").and_then(Value::as_bool).unwrap_or(false));
                    let access_json = serde_json::to_string(access_set.tokens())
                        .map_err(|e| StoreError::invalid(format!("access json: {e}")))?;
                    let supersedes_json = serde_json::to_string(
                        obj.get("supersedes").unwrap_or(&Value::Array(Vec::new())),
                    )
                    .map_err(|e| StoreError::invalid(format!("supersedes json: {e}")))?;

                    tx.execute(
                        "INSERT INTO records (id, class, owner, project, agent_id, agent, session,
                             capture_key, flags, flagged, expires, created_rev, stored_bytes,
                             indexed, sensitivity, access, supersedes, sealed)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, ?14, ?15, ?16, ?17)",
                        params![
                            id,
                            class,
                            owner,
                            opt_str("project"),
                            agent_id,
                            agent_json,
                            opt_str("session"),
                            opt_str("captureKey"),
                            flags_json,
                            flagged,
                            req_i64("expires")?,
                            req_i64("createdRev")?,
                            req_i64("storedBytes")?,
                            req_str("sensitivity")?,
                            access_json,
                            supersedes_json,
                            body_blob,
                        ],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;

                    for token in access_set.tokens() {
                        tx.execute(
                            "INSERT INTO record_access (id, token) VALUES (?1, ?2)",
                            params![id, token],
                        )
                        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                    }
                    if let Some(obs_list) = obj.get("observations").and_then(Value::as_array) {
                        for obs in obs_list {
                            let obs_session = obs
                                .get("session")
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                            let obs_at = obs.get("at").and_then(Value::as_i64).unwrap_or(0);
                            tx.execute(
                                "INSERT INTO observations (id, session, at) VALUES (?1, ?2, ?3)",
                                params![id, obs_session, obs_at],
                            )
                            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                        }
                    }
                    inserted_records.insert(id.clone(), ());
                }

                let envelope_json =
                    serde_json::to_string(obj.get("envelope").ok_or_else(|| {
                        StoreError::invalid("memory metadata missing `envelope`")
                    })?)
                    .map_err(|e| StoreError::invalid(format!("envelope json: {e}")))?;
                let version_blob = sealed
                    .get("version")
                    .map(|b64| base64url_decode(b64))
                    .transpose()?;
                tx.execute(
                    "INSERT INTO versions (id, record_version, valid_from, valid_until, recorded_at,
                         recorded_until, authority, inv_at, inv_by, inv_reason, superseded_by,
                         envelope, sealed)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        id,
                        version,
                        req_i64("validFrom")?,
                        opt_i64("validUntil"),
                        req_i64("recordedAt")?,
                        opt_i64("recordedUntil"),
                        req_str("authority")?,
                        opt_i64("invAt"),
                        opt_str("invBy"),
                        opt_str("invReason"),
                        opt_str("supersededBy"),
                        envelope_json,
                        version_blob,
                    ],
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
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
                tx.execute(
                    "INSERT OR IGNORE INTO tombstones (id, erased_at, trace_id, kind)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![id, erased_at, trace_id, kind],
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
        }
    }

    for item in memory_changes {
        let ArchiveItem::MemoryChange {
            rev,
            change,
            id,
            record_version,
            trace_id,
            at,
            access,
            owner,
            agent,
            bytes,
            principal,
        } = item
        else {
            unreachable!();
        };
        let at_ms = parse_rfc3339_ms(at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory change timestamp `{at}`"))
        })?;
        let rev_i = to_i64(*rev)?;
        // What the change was recorded with: its owner, agent, bytes and access. An archive
        // without them takes the record's current owner, agent and access, and charges nothing.
        let current = rec_meta.get(id);
        let recorded = owner.is_some();
        let owner = owner
            .as_deref()
            .or_else(|| current.map(|(o, _, _)| o.as_str()))
            .unwrap_or("");
        let agent = if recorded {
            agent.as_deref()
        } else {
            current.and_then(|(_, a, _)| a.as_deref())
        };
        let tokens = access
            .as_deref()
            .or_else(|| current.map(|(_, _, t)| t.as_slice()))
            .unwrap_or(&[]);
        let bytes = to_i64(bytes.unwrap_or(0))?;
        tx.execute(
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
                bytes
            ],
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if let Some(actor) = principal.as_deref().filter(|a| !a.is_empty()) {
            tx.execute(
                "INSERT INTO change_actor (rev, actor) VALUES (?1, ?2)",
                params![rev_i, actor],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
        let fallback = ["space".to_owned()];
        let access_tokens = if tokens.is_empty() {
            &fallback[..]
        } else {
            tokens
        };
        for token in access_tokens {
            tx.execute(
                "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
                params![rev_i, token],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
    }

    for item in memory_rows {
        match item {
            ArchiveItem::MemoryErasure {
                owner,
                key_prefix,
                erased_at,
                trace_id,
            } => {
                tx.execute(
                    "INSERT INTO capture_erasures (owner, key_prefix, erased_at, trace_id)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![owner, key_prefix, archive_ms(erased_at)?, trace_id],
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
            ArchiveItem::MemoryReceipt {
                owner,
                authority,
                key,
                rev,
                at,
                receipt,
            } => {
                tx.execute(
                    "INSERT INTO idempotency (owner, authority, key, rev, at, receipt)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        owner,
                        authority,
                        key,
                        to_i64(*rev)?,
                        archive_ms(at)?,
                        receipt
                    ],
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
            _ => {}
        }
    }

    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('space', ?1)",
        [space],
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('store_traits_version', ?1)",
        [umbel_store::STORE_TRAITS_VERSION.to_string()],
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.pragma_update(None, "user_version", MEMORY_SCHEMA_VERSION)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('store_id', ?1)",
        [&store_id],
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    // A late failure of the memory half, after `store.sqlite3` committed (the `testkit` point):
    // the caller returns both databases to empty.
    crate::memory::points::fail("import-memory").map_err(StoreError::from)?;
    tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;

    // If `memory.keys` already exists beside `memory.sqlite3` with matching `store_id`, rebuild
    // `record_derived` + `records_fts` now (dropping any row whose key is marked destroyed).
    // Otherwise leave `records_fts` absent so opening after `memory.keys` is placed triggers
    // `rebuild_if_restored`.
    if keys_path.is_file() {
        let kf = KeyFile::new(keys_path, timeout);
        kf.with(&store_id, |kc| {
            crate::memory::erase::rebuild(&mut conn, space, kc)
        })
        .map_err(StoreError::from)?;
        let _ = crate::memory::erase::truncate(&conn, false, timeout);
    }
    // Reset any cached unprovisioned state on the open memory handle.
    memory.reset_cached();
    Ok(())
}

/// One archived record, checked and ready to write.
struct PreparedRecord {
    ns: String,
    kind: String,
    id: String,
    rev: Rev,
    hash: ContentHash,
    body: Value,
    body_json: String,
    env_json: String,
    access: AccessSet,
    principal: Option<String>,
    lane: Option<(umbel_store::lane::RecordDecl, Value)>,
}

/// An archive timestamp as epoch milliseconds.
fn archive_ms(text: &str) -> Result<i64, StoreError> {
    parse_rfc3339_ms(text)
        .ok_or_else(|| StoreError::invalid(format!("invalid archive timestamp `{text}`")))
}
