//! Streaming archive import into an empty space: `store.sqlite3` in one transaction, then
//! `memory.sqlite3` (and, when supplied, `memory.keys`) under a durable `meta.import_in_progress`
//! marker so a crash between commits empties the space on next open or import.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde_json::Value;
use umbel_store::archive::{
    ArchiveItem, ArchiveMemoryKey, ArchiveSortKey, MemoryArchiveState, base64url_decode,
};
use umbel_store::{
    AccessSet, ChangeKind, ContentHash, DocGraph, DocumentWrite, Envelope, Rev, StoreError,
    canonical_json, check_identifier, check_record, record_target,
};

use super::checks::{
    check_key_file, cleanup_interrupted_import_locked, clear_import_mark, clear_memory,
    clear_store, remove_keys_files, remove_memory_files,
};
use super::lane::{check_own, check_standing, import_own, import_standing};
use super::wrapped;
use super::{enum_to_text, is_memory_empty, is_store_tx_empty};
use crate::error::{Fail, to_i64};
use crate::memory::keys::{self, KeyFile, KeyfileExport};
use crate::memory::schema::{MEMORY_SCHEMA, MEMORY_SCHEMA_VERSION};
use crate::move_state::{
    ImportInProgress, check_writable, check_writable_dir, lock_space_exclusive, random_hex_128,
    write_meta_import_in_progress,
};
use crate::time::parse_rfc3339_ms;
use crate::{KEYS_FILE, MEMORY_FILE, STORE_DIR, SqliteMemoryStore, SqliteStore, StoreOptions};

/// Import validated archive items into an empty space (`StoreAdmin::import`).
pub(crate) fn import_items(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    sqlite: &SqliteStore,
    memory: &SqliteMemoryStore,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
) -> Result<(), StoreError> {
    import_items_with_keys(space_dir, space, options, sqlite, memory, items, None)
}

/// Post-import heads and pinned digests computed before releasing the import write fence.
#[derive(Debug, Clone)]
pub struct EmbeddedImportReport {
    /// Document and memory heads committed by the import.
    pub heads: umbel_store::archive::ArchiveHeads,
    /// Post-import `archive_digest`, when requested.
    pub archive_digest: Option<ContentHash>,
    /// Post-import `content_digest`, when requested.
    pub content_digest: Option<ContentHash>,
}

/// Import validated archive items into an empty space, optionally creating `memory.keys`
/// atomically from `provided_keys` (used for cross-backend restores and external `--keys`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn import_items_with_keys(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    sqlite: &SqliteStore,
    memory: &SqliteMemoryStore,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    provided_keys: Option<&KeyfileExport>,
) -> Result<(), StoreError> {
    let _ = import_archive_verified(
        space_dir,
        space,
        options,
        sqlite,
        memory,
        items,
        provided_keys,
        None,
        None,
        None,
        false,
        false,
    )?;
    Ok(())
}

/// Import validated archive items into an empty embedded space, verify any expected post-import
/// `archive_digest` / `content_digest` over a WAL snapshot pinned BEFORE the import write fence is
/// released (rolling back cleanly on mismatch), and return the post-import heads and digests.
#[allow(clippy::too_many_arguments)]
pub(crate) fn import_archive_verified(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    sqlite: &SqliteStore,
    memory: &SqliteMemoryStore,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    provided_keys: Option<&KeyfileExport>,
    expected_memory_store_id: Option<&str>,
    expected_archive_digest: Option<&ContentHash>,
    expected_content_digest: Option<&ContentHash>,
    compute_archive_digest: bool,
    compute_content_digest: bool,
) -> Result<EmbeddedImportReport, StoreError> {
    let want_archive_digest = compute_archive_digest || expected_archive_digest.is_some();
    let want_content_digest = compute_content_digest || expected_content_digest.is_some();
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    // Held for the whole import: no freeze, thaw, retire or memory write can come between the
    // emptiness checks and the writes, or between the two databases' commits.
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    check_writable_dir(space_dir)?;
    cleanup_interrupted_import_locked(space_dir, options, Some(sqlite), Some(memory))?;

    let store_dir = space_dir.join(STORE_DIR);
    let mem_path = store_dir.join(MEMORY_FILE);
    let keys_path = store_dir.join(KEYS_FILE);

    // Refuse non-empty memory before touching store.sqlite3 so nothing partial can be written.
    if mem_path.is_file() && !is_memory_empty(&mem_path, options)? {
        return Err(StoreError::Conflict {
            current: Some("target memory store is not empty".to_owned()),
        });
    }
    if provided_keys.is_some() && keys_path.is_file() {
        return Err(StoreError::Conflict {
            current: Some("target space already has a memory.keys file".to_owned()),
        });
    }

    let space_dir_owned = space_dir.to_path_buf();
    let created_keys = provided_keys.is_some();
    let exclude_machine_backup = memory.exclude_machine_backup();

    let memory_stage = sqlite.pool().with_raw(|store_conn| {
        let tx = store_conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        check_writable(&tx, &space_dir_owned)?;
        if !is_store_tx_empty(&tx)? {
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            }
            .into());
        }

        let mut seen: HashSet<ArchiveSortKey> = HashSet::new();
        let mut seen_docs: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
        let mut seen_records: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
        let mut change_history: Vec<ChangeSummary> = Vec::new();
        let mut live_memory: HashSet<String> = HashSet::new();
        let mut erased_memory: HashSet<String> = HashSet::new();
        let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
        let mut kinds_with_missing_standing: HashSet<(String, String)> = HashSet::new();
        let mut inserted_memory_records: HashSet<String> = HashSet::new();
        let mut mem_store_id: Option<String> = expected_memory_store_id.map(str::to_owned);
        let mut max_change_rev: Rev = 0;
        let mut max_graph_rev: Rev = 0;
        let mut pending_mem: Option<PendingMemTx> = None;

        for next in items {
            let item = next?;
            item.validate()?;
            if !seen.insert(item.sort_key()) {
                return Err(StoreError::invalid(format!(
                    "the archive names one {} item twice",
                    item.file_name()
                ))
                .into());
            }
            match item {
                ArchiveItem::Document {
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
                } => {
                    let (doc_id, doc_hash, doc_access) = insert_document_item(
                        &tx,
                        space,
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
                    )?;
                    seen_docs.insert(doc_id, (rev, doc_hash, doc_access));
                }
                ArchiveItem::Record {
                    ns,
                    record_kind,
                    id,
                    rev,
                    body,
                    envelope,
                    standing,
                } => {
                    let target = record_target(&ns, &record_kind, &id);
                    let (rec_hash, rec_access) = insert_record_item(
                        &tx,
                        space,
                        ns,
                        record_kind,
                        id,
                        rev,
                        body,
                        envelope,
                        standing,
                        &mut seen_kind_decls,
                        &mut kinds_with_missing_standing,
                    )?;
                    seen_records.insert(target, (rev, rec_hash, rec_access));
                }
                ArchiveItem::Change {
                    rev,
                    change,
                    target,
                    content_hash,
                    trace_id,
                    at,
                    access,
                    principal,
                } => {
                    let Some(tokens) = access else {
                        return Err(StoreError::invalid(
                            "a change archive item must carry the access it was recorded with",
                        )
                        .into());
                    };
                    max_change_rev = max_change_rev.max(rev);
                    let rev_i = to_i64(rev)?;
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
                    let fallback = ["space".to_owned()];
                    let effective_tokens: Vec<String> = if tokens.is_empty() {
                        fallback.to_vec()
                    } else {
                        tokens
                    };
                    for token in &effective_tokens {
                        tx.execute(
                            "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
                            params![rev_i, token],
                        )?;
                    }
                    let canonical_ch_access = AccessSet::new(effective_tokens)?.tokens().to_vec();
                    change_history.push(ChangeSummary {
                        rev,
                        kind: change,
                        target,
                        content_hash,
                        access: canonical_ch_access,
                    });
                }
                ArchiveItem::Graph {
                    origin,
                    rev,
                    contribution,
                } => {
                    check_identifier("a graph origin", &origin)?;
                    let graph: DocGraph = serde_json::from_value(contribution)
                        .map_err(|e| StoreError::invalid(format!("graph contribution: {e}")))?;
                    max_graph_rev = max_graph_rev.max(rev);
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
                ArchiveItem::MemoryKey { id, key } => match key {
                    ArchiveMemoryKey::Keyfile { store_id: sid } => {
                        if let Some(prev) = &mem_store_id
                            && prev != &sid
                        {
                            return Err(StoreError::invalid(
                                "archive memory-key entries disagree on storeId",
                            )
                            .into());
                        }
                        mem_store_id = Some(sid);
                    }
                    ArchiveMemoryKey::Wrapped { epoch, wrapped } => {
                        let mem = ensure_pending_mem(
                            &mut pending_mem,
                            &store_dir,
                            &mem_path,
                            exclude_machine_backup,
                            timeout,
                        )?;
                        wrapped::record_wrapped_key(mem.conn()?, &id, epoch, &wrapped)?;
                    }
                },
                ArchiveItem::Memory {
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                    ..
                } => {
                    if state == MemoryArchiveState::Live {
                        if erased_memory.contains(&id) {
                            return Err(StoreError::invalid(
                                "the archive holds a memory record both live and erased",
                            )
                            .into());
                        }
                        live_memory.insert(id.clone());
                    } else {
                        if live_memory.contains(&id) {
                            return Err(StoreError::invalid(
                                "the archive holds a memory record both live and erased",
                            )
                            .into());
                        }
                        erased_memory.insert(id.clone());
                    }
                    let mem = ensure_pending_mem(
                        &mut pending_mem,
                        &store_dir,
                        &mem_path,
                        exclude_machine_backup,
                        timeout,
                    )?;
                    insert_memory_item(
                        mem.conn()?,
                        &id,
                        version,
                        state,
                        &metadata,
                        &sealed,
                        aad,
                        &mut inserted_memory_records,
                    )?;
                }
                ArchiveItem::MemoryChange {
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
                } => {
                    let (Some(access), Some(owner), Some(bytes)) = (access, owner, bytes) else {
                        return Err(StoreError::invalid(
                            "a memory-change archive item must carry its access, owner and bytes",
                        )
                        .into());
                    };
                    let at_ms = parse_rfc3339_ms(&at).ok_or_else(|| {
                        StoreError::invalid(format!("invalid memory change timestamp `{at}`"))
                    })?;
                    let mem = ensure_pending_mem(
                        &mut pending_mem,
                        &store_dir,
                        &mem_path,
                        exclude_machine_backup,
                        timeout,
                    )?;
                    insert_memory_change_item(
                        mem.conn()?,
                        rev,
                        &change,
                        &id,
                        record_version,
                        trace_id.as_deref(),
                        at_ms,
                        &access,
                        &owner,
                        agent.as_deref(),
                        bytes,
                        principal.as_deref(),
                    )?;
                }
                ArchiveItem::MemoryErasure {
                    owner,
                    key_prefix,
                    erased_at,
                    trace_id,
                } => {
                    let at_ms = archive_ms(&erased_at)?;
                    let mem = ensure_pending_mem(
                        &mut pending_mem,
                        &store_dir,
                        &mem_path,
                        exclude_machine_backup,
                        timeout,
                    )?;
                    mem.conn()?
                        .execute(
                            "INSERT INTO capture_erasures (owner, key_prefix, erased_at, trace_id)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![owner, key_prefix, at_ms, trace_id],
                        )
                        .map_err(Fail::Sql)?;
                }
                ArchiveItem::MemoryReceipt {
                    owner,
                    authority,
                    key,
                    rev,
                    at,
                    receipt,
                } => {
                    let at_ms = archive_ms(&at)?;
                    let mem = ensure_pending_mem(
                        &mut pending_mem,
                        &store_dir,
                        &mem_path,
                        exclude_machine_backup,
                        timeout,
                    )?;
                    mem.conn()?
                        .execute(
                            "INSERT INTO idempotency (owner, authority, key, rev, at, receipt)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            params![owner, authority, key, to_i64(rev)?, at_ms, receipt],
                        )
                        .map_err(Fail::Sql)?;
                }
            }
        }

        // Validate change-log density (1..=max_change_rev), two-way agreement (revision, content
        // hash, and canonical access set) between the change log and current documents/records,
        // delete-change access/hash agreement, and graph revision bounds (matching PostgreSQL).
        verify_change_history(
            &mut change_history,
            &seen_docs,
            &seen_records,
            max_change_rev,
            max_graph_rev,
        )?;

        // Any declared kind that also has a sibling record without archived `standing` (e.g. from
        // a legacy schema-v1 backup) must stay stale until `reindex_records` indexes the sibling.
        for (ns, kind) in kinds_with_missing_standing {
            tx.execute(
                "UPDATE record_kinds SET stale = 1 WHERE ns = ?1 AND kind = ?2",
                params![ns, kind],
            )?;
        }
        let applied = max_graph_rev.min(max_change_rev);
        tx.execute(
            "UPDATE graph_applied SET rev = ?1 WHERE id = 1",
            [to_i64(applied)?],
        )?;

        if let Some(pending) = pending_mem {
            wrapped::verify_before_commit(pending.conn()?)?;
            if provided_keys.is_none() {
                check_key_file(&keys_path, mem_store_id.as_deref(), timeout)?;
            }
            write_meta_import_in_progress(
                &tx,
                &ImportInProgress {
                    touched_memory: true,
                    memory_existed: pending.existed,
                    memory_initialized: pending.initialized,
                    pre_erasure_seq: pending.pre_erasure_seq,
                    created_keys,
                },
            )?;
            tx.commit()?;
            Ok(Some((pending, mem_store_id)))
        } else {
            // Set `import_in_progress` briefly when post-import verification is requested so no
            // concurrent writer can commit between `tx.commit()` and the pinned snapshot, and so a
            // digest mismatch or crash rolls back `store.sqlite3` without touching any pre-existing
            // empty `memory.sqlite3`.
            if want_archive_digest || want_content_digest {
                write_meta_import_in_progress(
                    &tx,
                    &ImportInProgress {
                        touched_memory: false,
                        memory_existed: false,
                        memory_initialized: false,
                        pre_erasure_seq: 0,
                        created_keys: false,
                    },
                )?;
            }
            tx.commit()?;
            Ok(None)
        }
    })?;

    let mut rollback_state: Option<(bool, bool, bool, i64)> = None;
    if let Some((pending_mem, mem_store_id)) = memory_stage {
        let memory_existed = pending_mem.existed;
        let memory_initialized = pending_mem.initialized;
        let pre_erasure_seq = pending_mem.pre_erasure_seq;
        rollback_state = Some((true, memory_existed, memory_initialized, pre_erasure_seq));
        crate::memory::points::crash("import-after-store");
        let finish = finish_memory_import(
            pending_mem,
            space,
            timeout,
            &mem_path,
            &keys_path,
            mem_store_id,
            provided_keys,
            memory.exclude_machine_backup(),
        );
        if let Err(error) = finish {
            return Err(rollback_embedded_import(
                error,
                &store_dir,
                &mem_path,
                timeout,
                sqlite,
                memory,
                created_keys,
                true,
                memory_existed,
                memory_initialized,
                pre_erasure_seq,
            ));
        }
        memory.reset_cached();
    } else if want_archive_digest || want_content_digest {
        rollback_state = Some((false, false, false, 0));
    }

    // Pin the verification snapshot WHILE `meta.import_in_progress` and `_move_lock` are STILL
    // held, compute and compare any expected digests BEFORE clearing `meta.import_in_progress`,
    // and roll back cleanly to empty if verification fails.
    let report = if want_archive_digest || want_content_digest {
        let verified = (|| -> Result<EmbeddedImportReport, StoreError> {
            let snap =
                super::EmbeddedSpaceSnapshot::open_pinned_for_verify(space_dir, space, options)?;
            use umbel_store::SpaceSnapshot as _;
            let heads = snap.heads();
            let archive_digest = if want_archive_digest {
                let actual = snap.archive_digest_unlocked()?;
                if let Some(exp) = expected_archive_digest
                    && &actual != exp
                {
                    return Err(StoreError::invalid(format!(
                        "restored archive digest mismatch (expected {}, got {})",
                        exp.as_str(),
                        actual.as_str()
                    )));
                }
                Some(actual)
            } else {
                None
            };
            let content_digest = if want_content_digest {
                let actual = snap.content_digest_unlocked()?;
                if let Some(exp) = expected_content_digest
                    && &actual != exp
                {
                    return Err(StoreError::invalid(format!(
                        "restored content digest mismatch (expected {}, got {})",
                        exp.as_str(),
                        actual.as_str()
                    )));
                }
                Some(actual)
            } else {
                None
            };
            Ok(EmbeddedImportReport {
                heads,
                archive_digest,
                content_digest,
            })
        })();
        match verified {
            Ok(report) => {
                clear_import_mark(sqlite)?;
                report
            }
            Err(error) => {
                let (touched_mem, mem_existed, mem_init, pre_seq) =
                    rollback_state.unwrap_or((false, false, false, 0));
                return Err(rollback_embedded_import(
                    error,
                    &store_dir,
                    &mem_path,
                    timeout,
                    sqlite,
                    memory,
                    created_keys && touched_mem,
                    touched_mem,
                    mem_existed,
                    mem_init,
                    pre_seq,
                ));
            }
        }
    } else {
        clear_import_mark(sqlite)?;
        let snap = super::EmbeddedSpaceSnapshot::open_pinned_for_verify(space_dir, space, options)?;
        use umbel_store::SpaceSnapshot as _;
        EmbeddedImportReport {
            heads: snap.heads(),
            archive_digest: None,
            content_digest: None,
        }
    };
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn rollback_embedded_import(
    error: StoreError,
    store_dir: &Path,
    mem_path: &Path,
    timeout: Duration,
    sqlite: &SqliteStore,
    memory: &SqliteMemoryStore,
    created_keys: bool,
    touched_memory: bool,
    memory_existed: bool,
    memory_initialized: bool,
    pre_erasure_seq: i64,
) -> StoreError {
    let keys_cleaned = if created_keys {
        remove_keys_files(store_dir, timeout)
    } else {
        Ok(())
    };
    let cleared = if !touched_memory {
        Ok(())
    } else if memory_existed {
        if mem_path.is_file() {
            clear_memory(mem_path, memory_initialized, pre_erasure_seq, timeout)
        } else {
            Ok(())
        }
    } else {
        remove_memory_files(mem_path)
    };
    if touched_memory {
        memory.reset_cached();
    }
    let store_cleared = if keys_cleaned.is_ok() && cleared.is_ok() {
        clear_store(sqlite)
    } else {
        Ok(())
    };
    let rollback: Vec<String> = [
        keys_cleaned.err().map(|e| format!("memory.keys: {e}")),
        cleared.err().map(|e| format!("memory.sqlite3: {e}")),
        store_cleared.err().map(|e| format!("store.sqlite3: {e}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !rollback.is_empty() {
        StoreError::Io(format!(
            "the import failed ({error}) and returning the space to empty did not finish ({})",
            rollback.join("; ")
        ))
    } else {
        error
    }
}

struct ChangeSummary {
    rev: Rev,
    kind: String,
    target: String,
    content_hash: Option<String>,
    access: Vec<String>,
}

fn verify_change_history(
    changes: &mut [ChangeSummary],
    seen_docs: &HashMap<String, (Rev, String, Vec<String>)>,
    seen_records: &HashMap<String, (Rev, String, Vec<String>)>,
    max_change_rev: Rev,
    max_graph_rev: Rev,
) -> Result<(), Fail> {
    changes.sort_by_key(|c| c.rev);
    let mut expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)> = HashMap::new();
    let mut expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)> = HashMap::new();
    for (idx, ch) in changes.iter().enumerate() {
        let rev = &ch.rev;
        let kind = &ch.kind;
        let target = &ch.target;
        let content_hash = &ch.content_hash;
        let ch_access = &ch.access;
        let expected_rev = u64::try_from(idx + 1).unwrap_or(u64::MAX);
        if *rev != expected_rev {
            return Err(StoreError::invalid(format!(
                "archive change log is not dense: expected rev {expected_rev}, found {rev}"
            ))
            .into());
        }
        let parsed_kind = match kind.as_str() {
            "put" => ChangeKind::Put,
            "delete" => ChangeKind::Delete,
            "record" => ChangeKind::Record,
            "standing" => ChangeKind::Standing,
            other => {
                return Err(StoreError::invalid(format!("unknown change kind `{other}`")).into());
            }
        };
        match parsed_kind {
            ChangeKind::Put => {
                expected_docs.insert(
                    target.clone(),
                    (*rev, content_hash.clone(), ch_access.clone()),
                );
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = expected_docs.remove(target) else {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {rev} targets `{target}` with no live document"
                    ))
                    .into());
                };
                if ch_access != &prev_access {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {rev} access disagrees with deleted document `{target}`"
                    ))
                    .into());
                }
                match (content_hash, &prev_hash) {
                    (Some(dh), Some(ph)) if dh == ph => {}
                    _ => {
                        return Err(StoreError::invalid(format!(
                            "archive delete change rev {rev} contentHash is missing or disagrees with deleted document `{target}`"
                        ))
                        .into());
                    }
                }
            }
            ChangeKind::Record => {
                expected_records.insert(
                    target.clone(),
                    (*rev, content_hash.clone(), ch_access.clone()),
                );
            }
            ChangeKind::Standing => {}
        }
    }
    for (doc_id, (rev, hash, doc_access)) in seen_docs {
        match expected_docs.get(doc_id) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if exp_rev == rev && exp_hash == hash && exp_access == doc_access => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived document `{doc_id}` (rev {rev}) disagrees with the change log"
                ))
                .into());
            }
        }
    }
    for exp_id in expected_docs.keys() {
        if !seen_docs.contains_key(exp_id) {
            return Err(StoreError::invalid(format!(
                "archive change log expects live document `{exp_id}`, which is missing"
            ))
            .into());
        }
    }
    for (target, (rev, hash, rec_access)) in seen_records {
        match expected_records.get(target) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if exp_rev == rev && exp_hash == hash && exp_access == rec_access => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived record `{target}` (rev {rev}) disagrees with the change log"
                ))
                .into());
            }
        }
    }
    for exp_target in expected_records.keys() {
        if !seen_records.contains_key(exp_target) {
            return Err(StoreError::invalid(format!(
                "archive change log expects live record `{exp_target}`, which is missing"
            ))
            .into());
        }
    }
    if max_graph_rev > max_change_rev {
        return Err(StoreError::invalid(format!(
            "archived graph revision ({max_graph_rev}) is past change log head ({max_change_rev})"
        ))
        .into());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn finish_memory_import(
    pending_mem: PendingMemTx,
    space: &str,
    timeout: Duration,
    mem_path: &Path,
    keys_path: &Path,
    archive_store_id: Option<String>,
    provided_keys: Option<&KeyfileExport>,
    exclude_machine_backup: bool,
) -> Result<(), StoreError> {
    let store_id = match (provided_keys, archive_store_id) {
        (Some(bundle), _) => bundle.store_id.clone(),
        (None, Some(id)) => id,
        (None, None) if keys_path.is_file() => keys::identity_of(keys_path, timeout)?,
        (None, None) => random_hex_128()?,
    };
    let mut mem_conn = pending_mem.commit(space, &store_id)?;
    // Apply the configured machine-backup exclusion to `memory.sqlite3` and its WAL/SHM sidecars
    // before rebuilding plaintext FTS data.
    for suffix in ["", "-wal", "-shm"] {
        let side = PathBuf::from(format!("{}{suffix}", mem_path.display()));
        crate::memory::exclusion::apply(&side, exclude_machine_backup)
            .map_err(|e| StoreError::Io(format!("{}: {e}", side.display())))?;
    }
    crate::memory::points::crash("import-after-memory");

    if let Some(bundle) = provided_keys {
        keys::create_with_entries(
            keys_path,
            &bundle.store_id,
            &bundle.entries,
            exclude_machine_backup,
            timeout,
        )
        .map_err(StoreError::from)?;
        crate::memory::points::crash("import-after-keys");
    }

    // If `memory.keys` exists beside `memory.sqlite3` with matching `store_id`, rebuild
    // `record_derived` + `records_fts` now (dropping any row whose key is marked destroyed).
    // Otherwise leave `records_fts` absent so opening after `memory.keys` is placed triggers
    // `rebuild_if_restored`.
    if keys_path.is_file() {
        let kf = KeyFile::new(keys_path.to_path_buf(), timeout);
        kf.with(&store_id, |kc| {
            crate::memory::erase::rebuild(&mut mem_conn, space, kc)
        })
        .map_err(StoreError::from)?;
        let _ = crate::memory::erase::truncate(&mem_conn, false, timeout);
    }
    drop(mem_conn);
    Ok(())
}

/// An open `BEGIN IMMEDIATE` write transaction on `memory.sqlite3` that automatically rolls back
/// (and removes a newly created file) if dropped before [`Self::commit`].
struct PendingMemTx {
    conn: Option<Connection>,
    mem_path: PathBuf,
    existed: bool,
    initialized: bool,
    pre_erasure_seq: i64,
}

impl PendingMemTx {
    fn open(
        store_dir: &Path,
        mem_path: &Path,
        exclude_machine_backup: bool,
        timeout: Duration,
    ) -> Result<Self, StoreError> {
        std::fs::create_dir_all(store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
        let existed = mem_path.is_file();
        crate::memory::pool::create_private(mem_path)
            .map_err(|e| StoreError::Io(format!("{}: {e}", mem_path.display())))?;
        let conn = crate::memory::pool::connect(mem_path, timeout).map_err(StoreError::from)?;
        conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get::<_, String>(0))
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        conn.execute_batch("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;")
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let has_meta: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let user_version: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if user_version > MEMORY_SCHEMA_VERSION {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(StoreError::VersionUnsupported {
                found: user_version,
                supported: MEMORY_SCHEMA_VERSION,
            });
        }
        let pre_erasure_seq = if has_meta {
            if user_version == 0 {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(StoreError::Corrupt(
                    "existing memory database has meta table with user_version 0".to_owned(),
                ));
            }
            if user_version < MEMORY_SCHEMA_VERSION
                && let Err(e) = crate::memory::pool::migrate_in_tx(
                    &conn,
                    mem_path,
                    exclude_machine_backup,
                    user_version,
                )
            {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
            let has_erasure_log: bool = conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erasure_log')",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if has_erasure_log {
                conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM erasure_log", [], |r| {
                    r.get(0)
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?
            } else {
                0
            }
        } else {
            if user_version != 0 {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(StoreError::Corrupt(format!(
                    "existing memory database has no meta table with user_version {user_version}"
                )));
            }
            if super::checks::has_non_sqlite_objects(&conn)? {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(StoreError::Conflict {
                    current: Some("target memory database contains non-umbel tables".to_owned()),
                });
            }
            0
        };
        if !has_meta && let Err(e) = conn.execute_batch(MEMORY_SCHEMA) {
            let _ = conn.execute_batch("ROLLBACK");
            drop(conn);
            if !existed {
                let _ = remove_memory_files(mem_path);
            }
            return Err(StoreError::from(Fail::Sql(e)));
        }
        Ok(Self {
            conn: Some(conn),
            mem_path: mem_path.to_path_buf(),
            existed,
            initialized: has_meta,
            pre_erasure_seq,
        })
    }

    fn conn(&self) -> Result<&Connection, StoreError> {
        self.conn
            .as_ref()
            .ok_or_else(|| StoreError::Corrupt("memory transaction already closed".to_owned()))
    }

    fn commit(mut self, space: &str, store_id: &str) -> Result<Connection, StoreError> {
        let conn = self
            .conn
            .as_ref()
            .ok_or_else(|| StoreError::Corrupt("memory transaction already closed".to_owned()))?;
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('space', ?1)",
            [space],
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('store_traits_version', ?1)",
            [umbel_store::STORE_TRAITS_VERSION.to_string()],
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        conn.pragma_update(None, "user_version", MEMORY_SCHEMA_VERSION)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('store_id', ?1)",
            [store_id],
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        // Drop any pre-existing empty derived tables so `erase::rebuild` (immediately when keys
        // are present, or on the next keyed open) always builds `records_fts` and `record_derived`
        // from the imported records.
        conn.execute_batch(
            "DROP TABLE IF EXISTS records_fts; DROP TABLE IF EXISTS record_derived;",
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        // A late failure of the memory half, after `store.sqlite3` committed (the `testkit` point):
        // the caller returns both databases to empty.
        crate::memory::points::fail("import-memory").map_err(StoreError::from)?;
        conn.execute_batch("COMMIT")
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        self.conn
            .take()
            .ok_or_else(|| StoreError::Corrupt("memory transaction already closed".to_owned()))
    }
}

impl Drop for PendingMemTx {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let _ = conn.execute_batch("ROLLBACK");
            drop(conn);
            if !self.existed {
                let _ = remove_memory_files(&self.mem_path);
            }
        }
    }
}

fn ensure_pending_mem<'a>(
    slot: &'a mut Option<PendingMemTx>,
    store_dir: &Path,
    mem_path: &Path,
    exclude_machine_backup: bool,
    timeout: Duration,
) -> Result<&'a PendingMemTx, StoreError> {
    if slot.is_none() {
        *slot = Some(PendingMemTx::open(
            store_dir,
            mem_path,
            exclude_machine_backup,
            timeout,
        )?);
    }
    slot.as_ref()
        .ok_or_else(|| StoreError::Corrupt("memory transaction not opened".to_owned()))
}

#[allow(clippy::too_many_arguments)]
fn insert_document_item(
    tx: &Transaction<'_>,
    space: &str,
    id: String,
    rev: Rev,
    bytes: String,
    metadata: Value,
    envelope: Value,
    access: Vec<String>,
    sensitivity: String,
    flags: Vec<String>,
    own: Option<Value>,
    held: Option<String>,
) -> Result<(String, String, Vec<String>), Fail> {
    if let Some(own) = &own {
        check_own(own)?;
    }
    let raw_bytes = base64url_decode(&bytes)?;
    let mut obj = metadata
        .as_object()
        .cloned()
        .ok_or_else(|| StoreError::invalid("document metadata must be an object"))?;
    obj.insert("id".to_owned(), Value::String(id));
    obj.insert("envelope".to_owned(), envelope);
    obj.insert("access".to_owned(), serde_json::json!(access));
    obj.insert("sensitivity".to_owned(), Value::String(sensitivity));
    obj.insert("flags".to_owned(), serde_json::json!(flags));
    let meta_json = serde_json::to_string(&Value::Object(obj))
        .map_err(|e| StoreError::invalid(format!("document metadata json: {e}")))?;
    let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
    doc.check(space)?;
    let record_json = doc.metadata_json()?;
    let flags_json = serde_json::to_string(&doc.flags)
        .map_err(|e| StoreError::Corrupt(format!("flags json: {e}")))?;
    let status_text = enum_to_text(&doc.status)?;
    let sens_text = enum_to_text(&doc.sensitivity)?;
    tx.execute(
        "INSERT INTO documents (doc, rev, collection, path, doc_type, title, status,
             content_hash, size, sensitivity, flags, record, bytes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            doc.id,
            to_i64(rev)?,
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
    if let Some(own) = &own {
        import_own(tx, &doc.id, own)?;
    }
    if let Some(held) = &held {
        tx.execute(
            "INSERT INTO doc_held (doc, doc_hash) VALUES (?1, ?2)",
            params![doc.id, held],
        )?;
    }
    Ok((
        doc.id,
        doc.content_hash.as_str().to_owned(),
        doc.access.tokens().to_vec(),
    ))
}

#[allow(clippy::too_many_arguments)]
fn insert_record_item(
    tx: &Transaction<'_>,
    space: &str,
    ns: String,
    record_kind: String,
    id: String,
    rev: Rev,
    body: Value,
    envelope: Value,
    standing: Option<Value>,
    seen_kind_decls: &mut HashMap<(String, String), ContentHash>,
    kinds_with_missing_standing: &mut HashSet<(String, String)>,
) -> Result<(String, Vec<String>), Fail> {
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
                ))
                .into());
            }
        } else {
            seen_kind_decls.insert(nk, decl_hash);
        }
    }
    let env: Envelope = serde_json::from_value(envelope)
        .map_err(|e| StoreError::invalid(format!("record envelope: {e}")))?;
    check_record(&ns, &record_kind, &id, &body, &env, space)?;
    let access = AccessSet::new(env.access.clone())?;
    let body_json = serde_json::to_string(&body)
        .map_err(|e| StoreError::invalid(format!("record body json: {e}")))?;
    let env_json = serde_json::to_string(&env)
        .map_err(|e| StoreError::invalid(format!("record envelope json: {e}")))?;
    let hash = ContentHash::of(canonical_json(&body).as_bytes());
    tx.execute(
        "INSERT INTO records (ns, kind, id, rev, content_hash, body, envelope)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            ns,
            record_kind,
            id,
            to_i64(rev)?,
            hash.as_str(),
            body_json,
            env_json
        ],
    )?;
    for token in access.tokens() {
        tx.execute(
            "INSERT INTO record_access (ns, kind, id, token) VALUES (?1, ?2, ?3, ?4)",
            params![ns, record_kind, id, token],
        )?;
    }
    if let Some((decl, standing)) = &lane {
        import_standing(
            tx,
            &ns,
            &id,
            &body,
            env.principal.as_deref(),
            decl,
            standing,
        )?;
    } else {
        kinds_with_missing_standing.insert((ns, record_kind));
    }
    Ok((hash.as_str().to_owned(), access.tokens().to_vec()))
}

#[allow(clippy::too_many_arguments)]
fn insert_memory_item(
    conn: &Connection,
    id: &str,
    version: u32,
    state: MemoryArchiveState,
    metadata: &Value,
    sealed: &std::collections::BTreeMap<String, String>,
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
fn insert_memory_change_item(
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

/// An archive timestamp as epoch milliseconds.
fn archive_ms(text: &str) -> Result<i64, StoreError> {
    parse_rfc3339_ms(text)
        .ok_or_else(|| StoreError::invalid(format!("invalid archive timestamp `{text}`")))
}
