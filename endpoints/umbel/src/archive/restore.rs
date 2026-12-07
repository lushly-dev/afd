//! `store-restore` space archive v1 reader and streaming importer (phase 6 specification, section
//! 6.2).
//!
//! Validates `manifest.json`, verifies every file's non-symlink regular-file status, SHA-256
//! digest, item count, `archive-item.v1.json` shape, k-way canonical order, and full section 6.1
//! `archive_digest` BEFORE opening or modifying the target space. Imports via a streaming iterator
//! (with in-process key rewrapping via [`super::keys`]), supports production pending-row key
//! binding on PostgreSQL when re-run with `keys=`, verifies post-import `archive_digest` (same
//! kind / same key source) and `content_digest` (all keys available), rebuilds the lexical index
//! and graph when `knowledge-index` is registered, and runs `store-check`.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Weak};

use afd::{CommandContext, CommandError, CommandRegistry};
use serde_json::{Value, json};
use umbel_store::archive::{
    ARCHIVE_VERSION, ArchiveDigestHasher, ArchiveHeads, ArchiveItem, ArchiveManifest,
    ArchiveMemoryKey, ArchiveMemoryKeys, MemoryArchiveState,
};
use umbel_store::{BackendKind, ContentHash, StoreError};

use super::keys::{
    PreparedRestoreKeys, prepare_restore_keys, resolve_keys_path, transform_item_for_import,
};
use super::stream::{CanonicalArchiveStream, TransformingArchiveIter};
use super::{ARCHIVE_FORMAT, restore_invalid};
use crate::commands::backup_files::refusal;
use crate::doctor::CheckStatus;
use crate::store::{Hub, codes, command_error};
use crate::workspace::{EMBEDDED_BACKEND, SpaceId, Workspace};

/// Compact summary produced by streaming verification before touching the target store.
pub(crate) struct VerifiedArchiveSummary {
    pub(crate) manifest: ArchiveManifest,
    pub(crate) total_bytes: u64,
    pub(crate) total_items: u64,
    pub(crate) has_memory: bool,
    pub(crate) live_memory_ids: BTreeSet<String>,
    pub(crate) archive_keys: Vec<(String, ArchiveMemoryKey)>,
}

/// Stream-verify every file and digest of a space archive v1 directory without buffering archive
/// items in memory.
///
/// Fails closed with `STORE_RESTORE_INVALID` (naming `details.file` when tied to a specific file),
/// `STORE_BACKUP_UNSUPPORTED` (unsupported manifest version), or `STORE_RESTORE_SPACE_MISMATCH`
/// (wrong space) before the target store is touched.
fn verify_archive_dir(
    backup_dir: &Path,
    expected_space: &SpaceId,
    raw_manifest: Value,
) -> Result<VerifiedArchiveSummary, CommandError> {
    let version = raw_manifest.get("version").and_then(Value::as_u64);
    if version != Some(u64::from(ARCHIVE_VERSION)) {
        return Err(refusal(
            codes::STORE_BACKUP_UNSUPPORTED,
            format!(
                "the archive's manifest version is {}; this build restores version {ARCHIVE_VERSION}",
                version.map_or_else(|| "missing".to_owned(), |v| v.to_string())
            ),
            "Restore this archive with a build that supports its manifest version.",
        ));
    }

    if let Some(space_str) = raw_manifest.get("space").and_then(Value::as_str)
        && space_str != expected_space.as_str()
    {
        return Err(refusal(
            codes::STORE_RESTORE_SPACE_MISMATCH,
            format!("the archive is of space `{space_str}`, not `{expected_space}`"),
            "Restore it into the space it was taken from by passing space=<that space>.",
        ));
    }

    let manifest = ArchiveManifest::from_value(raw_manifest).map_err(|e| {
        restore_invalid(
            format!("invalid space archive manifest: {e}"),
            Some("manifest.json"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;

    if manifest.space != expected_space.as_str() {
        return Err(refusal(
            codes::STORE_RESTORE_SPACE_MISMATCH,
            format!(
                "the archive is of space `{}`, not `{expected_space}`",
                manifest.space
            ),
            "Restore it into the space it was taken from by passing space=<that space>.",
        ));
    }

    let expected_files: BTreeSet<&str> = manifest.files.iter().map(|f| f.name.as_str()).collect();
    let dir_entries = fs::read_dir(backup_dir).map_err(|e| {
        restore_invalid(
            format!("cannot read archive directory: {e}"),
            None,
            "Verify the archive directory is readable and undamaged.",
        )
    })?;
    for entry in dir_entries {
        let entry = entry.map_err(|e| {
            restore_invalid(
                format!("cannot read archive entry: {e}"),
                None,
                "Verify the archive directory is readable and undamaged.",
            )
        })?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name != "manifest.json" && !expected_files.contains(name.as_str()) {
            return Err(restore_invalid(
                format!(
                    "archive directory holds unexpected entry `{name}` not listed in manifest.json"
                ),
                Some(&name),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
    }

    let mut stream = CanonicalArchiveStream::open(backup_dir, &manifest)?;
    let mut digest_hasher = ArchiveDigestHasher::new();
    let mut max_doc_rev: u64 = 0;
    let mut doc_change_count: u64 = 0;
    let mut max_mem_rev: u64 = 0;
    let mut mem_change_count: u64 = 0;
    let mut has_memory = false;
    let mut live_memory_ids: BTreeSet<String> = BTreeSet::new();
    let mut archive_keys: Vec<(String, ArchiveMemoryKey)> = Vec::new();

    while let Some((file_name, item)) = stream.next_with_file()? {
        digest_hasher.push(&item).map_err(|e| {
            restore_invalid(
                format!("digest check failed on `{file_name}`: {e}"),
                Some(file_name),
                "Restore from an undamaged archive written by store-backup.",
            )
        })?;
        match item {
            ArchiveItem::Change { rev, .. } => {
                doc_change_count += 1;
                if rev != doc_change_count {
                    return Err(restore_invalid(
                        format!(
                            "changes.jsonl revisions are not consecutive (expected rev {doc_change_count}, found {rev})"
                        ),
                        Some("changes.jsonl"),
                        "Restore from an undamaged archive written by store-backup.",
                    ));
                }
                max_doc_rev = rev;
            }
            ArchiveItem::MemoryChange { rev, .. } => {
                has_memory = true;
                mem_change_count += 1;
                if rev != mem_change_count {
                    return Err(restore_invalid(
                        format!(
                            "memory-changes.jsonl revisions are not consecutive (expected rev {mem_change_count}, found {rev})"
                        ),
                        Some("memory-changes.jsonl"),
                        "Restore from an undamaged archive written by store-backup.",
                    ));
                }
                max_mem_rev = rev;
            }
            ArchiveItem::Memory { id, state, .. } => {
                has_memory = true;
                if state == MemoryArchiveState::Live {
                    live_memory_ids.insert(id);
                }
            }
            ArchiveItem::MemoryKey { id, key } => {
                has_memory = true;
                archive_keys.push((id, key));
            }
            ArchiveItem::MemoryErasure { .. } | ArchiveItem::MemoryReceipt { .. } => {
                has_memory = true;
            }
            _ => {}
        }
    }

    if max_doc_rev != manifest.heads.documents || max_mem_rev != manifest.heads.memory {
        return Err(restore_invalid(
            format!(
                "archive heads mismatch: items reach documents={max_doc_rev}/memory={max_mem_rev}, manifest declares documents={}/memory={}",
                manifest.heads.documents, manifest.heads.memory
            ),
            Some("manifest.json"),
            "Restore from an undamaged archive written by store-backup.",
        ));
    }

    // Cross-item invariants: exact 1-to-1 `MemoryKey` coverage for every live memory record, and
    // agreement between `memory-keys.jsonl` descriptors and `manifest.memoryKeys`.
    let mut key_ids: BTreeSet<&str> = BTreeSet::new();
    let mut keyfile_store_ids: BTreeSet<&str> = BTreeSet::new();
    let mut wrapped_epochs: BTreeSet<u64> = BTreeSet::new();
    for (id, key) in &archive_keys {
        if !key_ids.insert(id.as_str()) {
            return Err(restore_invalid(
                format!("memory-keys.jsonl names record `{id}` more than once"),
                Some("memory-keys.jsonl"),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
        match key {
            ArchiveMemoryKey::Keyfile { store_id } => {
                keyfile_store_ids.insert(store_id.as_str());
            }
            ArchiveMemoryKey::Wrapped { epoch, .. } => {
                wrapped_epochs.insert(*epoch);
            }
        }
    }
    if keyfile_store_ids.len() > 1 {
        return Err(restore_invalid(
            "memory-keys.jsonl entries disagree on storeId",
            Some("memory-keys.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        ));
    }
    for live_id in &live_memory_ids {
        if !key_ids.contains(live_id.as_str()) {
            return Err(restore_invalid(
                format!("live memory record `{live_id}` has no descriptor in memory-keys.jsonl"),
                Some("memory-keys.jsonl"),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
    }
    for key_id in &key_ids {
        if !live_memory_ids.contains(*key_id) {
            return Err(restore_invalid(
                format!("memory-keys.jsonl names non-live memory record `{key_id}`"),
                Some("memory-keys.jsonl"),
                "Restore from an undamaged archive written by store-backup.",
            ));
        }
    }
    match &manifest.memory_keys {
        ArchiveMemoryKeys::Keyfile { store_id } => {
            // Embedded archives (schema v3, #3701) may carry unresolved PostgreSQL `Wrapped`
            // descriptors alongside or instead of `Keyfile` entries; validate any `Keyfile`
            // entries against `manifest.memoryKeys.storeId`.
            if let Some(&ksid) = keyfile_store_ids.first()
                && ksid != store_id.as_str()
            {
                return Err(restore_invalid(
                    "memory-keys.jsonl storeId does not match manifest.memoryKeys.storeId",
                    Some("manifest.json"),
                    "Restore from an undamaged archive written by store-backup.",
                ));
            }
        }
        ArchiveMemoryKeys::Epochs { epochs } => {
            let declared: BTreeSet<u64> = epochs.iter().copied().collect();
            if declared != wrapped_epochs {
                return Err(restore_invalid(
                    "manifest.memoryKeys.epochs does not match wrapped epochs in memory-keys.jsonl",
                    Some("manifest.json"),
                    "Restore from an undamaged archive written by store-backup.",
                ));
            }
        }
    }

    let computed_digest = digest_hasher.finish();
    if computed_digest != manifest.digest {
        return Err(restore_invalid(
            format!(
                "archive digest mismatch: computed {}, manifest declares {}",
                computed_digest.as_str(),
                manifest.digest.as_str()
            ),
            Some("manifest.json"),
            "Restore from an undamaged archive written by store-backup.",
        ));
    }

    Ok(VerifiedArchiveSummary {
        total_bytes: stream.total_bytes(),
        total_items: stream.total_items(),
        manifest,
        has_memory,
        live_memory_ids,
        archive_keys,
    })
}

/// Execute `store-restore` for a space archive v1 directory.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_archive(
    workspace: Arc<Workspace>,
    stores: Hub,
    registry: Weak<CommandRegistry>,
    loaded: Option<Arc<crate::plugins::LoadedPlugins>>,
    space: SpaceId,
    path: String,
    backup_dir: std::path::PathBuf,
    raw_manifest: Value,
    keys_arg: Option<String>,
    context: CommandContext,
) -> Result<Value, CommandError> {
    let ws_blocking = Arc::clone(&workspace);
    let stores_blocking = Arc::clone(&stores);
    let space_blocking = space.clone();
    let path_blocking = path.clone();

    let imported = crate::commands::blocking(move || {
        // 1. Stream-verify the entire archive BEFORE opening or writing anything to the target.
        let keys_path = keys_arg
            .as_deref()
            .map(|raw| resolve_keys_path(&ws_blocking, raw))
            .transpose()?;
        let verified = verify_archive_dir(&backup_dir, &space_blocking, raw_manifest)?;

        // 2. Check target emptiness without provisioning missing embedded databases. On
        //    PostgreSQL, if the space already holds this archive's heads with pending memory
        //    rows and `keys=` was supplied, bind those pending rows in place (step 4e -> step 6).
        let target_kind = if ws_blocking.config().backends.backend_of(&space_blocking)
            == EMBEDDED_BACKEND
        {
            BackendKind::Embedded
        } else {
            BackendKind::Postgres
        };

        let mut bind_pending_only = false;
        let pre_opened = match target_kind {
            BackendKind::Postgres => {
                let opened = stores_blocking
                    .space(space_blocking.as_str())
                    .map_err(|e| command_error(&e))?;
                let pre_snap = opened.admin.snapshot().map_err(|e| command_error(&e))?;
                let pre_heads = pre_snap.heads();
                drop(pre_snap);
                if pre_heads.documents > 0 || pre_heads.memory > 0 {
                    // Authorize pending-row binding whenever `keys=` is supplied and pending rows
                    // exist; `_pendingArchiveDigest` inside `bind_pending_memory_keys` is the
                    // authoritative guard so ordinary writes or prior partial binds that advanced
                    // `memory_rev` never lock out remaining pending rows.
                    #[cfg(feature = "store-postgres")]
                    let can_bind = keys_path.is_some()
                        && opened
                            .pg_admin
                            .as_ref()
                            .map(|admin| admin.pending_memory_count())
                            .transpose()
                            .map_err(|e| command_error(&e))?
                            .unwrap_or(0)
                            > 0;
                    #[cfg(not(feature = "store-postgres"))]
                    let can_bind = false;

                    if can_bind {
                        bind_pending_only = true;
                    } else {
                        return Err(restore_invalid(
                            format!(
                                "target space `{space_blocking}` is not empty (documents head {}, memory head {})",
                                pre_heads.documents, pre_heads.memory
                            ),
                            None,
                            "Restore only into an empty space.",
                        ));
                    }
                }
                Some(opened)
            }
            BackendKind::Embedded => {
                #[cfg(feature = "store-embedded")]
                {
                    crate::commands::refuse_if_embedded_move_json(
                        &ws_blocking,
                        &space_blocking,
                    )?;
                    stores_blocking
                        .check_peer_backends_not_moving_for_restore(space_blocking.as_str())
                        .map_err(|err| crate::moves::move_error_to_command_error(&err, true))?;
                    let space_dir = ws_blocking.layout().space_state_dir(&space_blocking);
                    let opts = umbel_store_embedded::StoreOptions {
                        lock_timeout_ms: ws_blocking.config().store.lock_timeout_ms,
                    };
                    let verifier = crate::store::embedded::build_move_record_verifier(
                        ws_blocking.config().clone(),
                        ws_blocking.root().to_path_buf(),
                    );
                    if !umbel_store_embedded::is_space_empty_for_restore_with(
                        &space_dir,
                        space_blocking.as_str(),
                        opts,
                        Some(ws_blocking.connection_limit()),
                        Some(&verifier),
                    )
                    .map_err(|e| map_embedded_restore_err(&ws_blocking, &space_blocking, e))?
                    {
                        return Err(restore_invalid(
                            format!("target space `{space_blocking}` is not empty"),
                            None,
                            "Restore only into an empty space.",
                        ));
                    }
                }
                None
            }
        };

        // 3. Prepare memory keys in process (per-descriptor resolution, streaming authentication,
        //    and streaming expected content_digest).
        let prepared = prepare_restore_keys(
            &ws_blocking,
            &stores_blocking,
            &space_blocking,
            target_kind,
            pre_opened.as_deref(),
            &backup_dir,
            &verified,
            keys_path.as_deref(),
        )?;

        // 4. Either bind pending memory rows on PostgreSQL, or open the target space and stream
        //    the verified archive into the transactional backend importer. For embedded targets,
        //    use the restore-specific admission path that checks `move.json` absence and emptiness
        //    under `move.lock` without ever running move reconciliation (D240).
        let opened = match pre_opened {
            Some(opened) => opened,
            None => match target_kind {
                BackendKind::Embedded => {
                    #[cfg(feature = "store-embedded")]
                    {
                        stores_blocking
                            .embedded_space_for_restore(space_blocking.as_str())
                            .map_err(|e| map_embedded_restore_err(&ws_blocking, &space_blocking, e))?
                    }
                    #[cfg(not(feature = "store-embedded"))]
                    {
                        stores_blocking
                            .space(space_blocking.as_str())
                            .map_err(|e| command_error(&e))?
                    }
                }
                BackendKind::Postgres => stores_blocking
                    .space(space_blocking.as_str())
                    .map_err(|e| command_error(&e))?,
            },
        };

        let (
            keys_bound,
            keys_erased,
            memory_keys_status,
            unreadable_memory,
            post_heads,
            actual_archive_digest,
            actual_content_digest,
        ) = if bind_pending_only {
            #[cfg(feature = "store-postgres")]
            {
                let admin = opened
                    .pg_admin
                    .as_ref()
                    .ok_or_else(|| command_error(&StoreError::Unavailable { retryable: false }))?;
                if prepared.pg_keys.is_empty() && prepared.pg_destroyed_keys.is_empty() {
                    return Err(restore_invalid(
                        "supplied keys= provided no matching live keys or destruction markers for pending memory rows",
                        Some("memory-keys.jsonl"),
                        "Supply the memory.keys file that matches this archive.",
                    ));
                }
                // Do not require whole-space `content_digest` equality during a later pending-key
                // bind: non-head-advancing mutations (such as `PgGraphStore::clear`) or ordinary
                // intervening writes can legitimately change digest-covered state after Pass 1.
                // Each pending row is authenticated by `_pendingArchiveDigest == manifest.digest`
                // plus ChaCha20-Poly1305 AEAD verification of its ciphertext and mirror.
                let report = admin
                    .bind_pending_memory_keys(
                        &prepared.pg_keys,
                        &prepared.pg_destroyed_keys,
                        Some(verified.manifest.digest.as_str()),
                        None,
                    )
                    .map_err(map_import_error)?;
                if report.bound == 0 && report.erased == 0 {
                    return Err(restore_invalid(
                        "target space is not empty and none of its pending memory rows matched the supplied keys",
                        Some("memory-keys.jsonl"),
                        "Supply the memory.keys file that matches the pending records in this space.",
                    ));
                }
                let status = if report.still_pending == 0 {
                    "rewrapped"
                } else {
                    "partial"
                };
                let arch_dig = report
                    .archive_digest
                    .as_ref()
                    .map_or_else(|| verified.manifest.digest.as_str().to_owned(), |d| d.as_str().to_owned());
                let cont_dig = report
                    .content_digest
                    .as_ref()
                    .map(|d| d.as_str().to_owned());
                (
                    Some(report.bound),
                    (report.erased > 0).then_some(report.erased),
                    status,
                    report.still_pending,
                    report.heads,
                    arch_dig,
                    cont_dig,
                )
            }
            #[cfg(not(feature = "store-postgres"))]
            {
                return Err(command_error(&StoreError::Unavailable { retryable: false }));
            }
        } else {
            let verified_import = import_prepared_streaming(
                &opened,
                space_blocking.as_str(),
                &backup_dir,
                &verified.manifest,
                &prepared,
            )?;
            let arch_dig = verified_import
                .archive_digest
                .as_ref()
                .map_or_else(
                    || verified.manifest.digest.as_str().to_owned(),
                    |d| d.as_str().to_owned(),
                );
            let cont_dig = verified_import
                .content_digest
                .as_ref()
                .map(|d| d.as_str().to_owned());
            (
                None,
                None,
                prepared.memory_keys_status,
                prepared.unreadable_memory,
                verified_import.heads,
                arch_dig,
                cont_dig,
            )
        };

        // Ensure embedded store files keep private mode `0600` on Unix.
        #[cfg(all(unix, feature = "store-embedded"))]
        if prepared.target_kind == BackendKind::Embedded {
            use std::os::unix::fs::PermissionsExt;
            let store_dir = ws_blocking.layout().space_state_dir(&space_blocking).join("store");
            for file in [
                "store.sqlite3",
                umbel_store_embedded::MEMORY_FILE,
                umbel_store_embedded::KEYS_FILE,
            ] {
                let p = store_dir.join(file);
                if p.is_file() {
                    let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
                }
            }
        }

        Ok(ImportedSummary {
            source_kind: verified.manifest.source.kind,
            target_kind: prepared.target_kind,
            files: verified.manifest.files.len(),
            items: verified.total_items,
            bytes: verified.total_bytes,
            heads: post_heads,
            archive_digest: actual_archive_digest,
            content_digest: actual_content_digest,
            memory: prepared.has_memory,
            memory_keys: memory_keys_status,
            unreadable_memory,
            missing_epochs: prepared.missing_epochs,
            keys_bound,
            keys_erased,
            path: path_blocking,
        })
    })
    .await?;

    // 6. Rebuild search index and graph via `knowledge-index rebuild=true` when registered (skipped
    //    on a keys-only pending-row bind pass). A post-commit index failure surfaces as a warning
    //    rather than `STORE_RESTORE_INVALID`, because the store data is already committed.
    let (index_rebuilt, index_rebuild_error) = if imported.keys_bound.is_none()
        && imported.heads.documents > 0
        && let Some(reg) = registry.upgrade()
        && reg.get("knowledge-index").is_some()
    {
        let rebuilt = reg
            .execute(
                "knowledge-index",
                json!({ "space": space.as_str(), "rebuild": true }),
                Some(context.clone()),
            )
            .await;
        if rebuilt.success {
            (true, None)
        } else {
            let why = rebuilt
                .error
                .map_or_else(|| "unknown error".to_owned(), |e| e.message);
            (false, Some(why))
        }
    } else {
        (false, None)
    };

    // 7. Run `store-check` on the restored space.
    let ws_check = Arc::clone(&workspace);
    let stores_check = Arc::clone(&stores);
    let space_check = space.to_string();
    let now_ms = context.clock().now();
    let checks = crate::commands::blocking(move || {
        crate::commands::store_check::run(
            &ws_check,
            &stores_check,
            &space_check,
            now_ms,
            loaded.as_deref(),
        )
    })
    .await?;

    let healthy = checks.iter().all(|c| c.status != CheckStatus::Fail);
    let mut out = json!({
        "space": space.as_str(),
        "path": imported.path,
        "format": ARCHIVE_FORMAT,
        "sourceKind": imported.source_kind.as_str(),
        "targetKind": imported.target_kind.as_str(),
        "files": imported.files,
        "items": imported.items,
        "bytes": imported.bytes,
        "heads": {
            "documents": imported.heads.documents,
            "memory": imported.heads.memory,
        },
        "archiveDigest": imported.archive_digest,
        "contentDigest": imported.content_digest,
        "memory": imported.memory,
        "memoryKeys": imported.memory_keys,
        "unreadableMemory": imported.unreadable_memory,
        "missingEpochs": imported.missing_epochs,
        "indexRebuilt": index_rebuilt,
        "healthy": healthy,
        "checks": checks,
    });
    if let Some(bound) = imported.keys_bound {
        out["keysBound"] = json!(bound);
    }
    if let Some(erased) = imported.keys_erased {
        out["keysErased"] = json!(erased);
    }
    if let Some(err) = index_rebuild_error {
        out["indexRebuildError"] = json!(err);
    }
    Ok(out)
}

struct ImportedSummary {
    source_kind: BackendKind,
    target_kind: BackendKind,
    files: usize,
    items: u64,
    bytes: u64,
    heads: ArchiveHeads,
    archive_digest: String,
    content_digest: Option<String>,
    memory: bool,
    memory_keys: &'static str,
    unreadable_memory: u64,
    missing_epochs: Vec<u64>,
    keys_bound: Option<u64>,
    keys_erased: Option<u64>,
    path: String,
}

struct VerifiedImportResult {
    heads: ArchiveHeads,
    archive_digest: Option<ContentHash>,
    content_digest: Option<ContentHash>,
}

fn import_prepared_streaming(
    opened: &crate::store::SpaceStores,
    space: &str,
    backup_dir: &Path,
    manifest: &ArchiveManifest,
    prepared: &PreparedRestoreKeys,
) -> Result<VerifiedImportResult, CommandError> {
    let raw_stream = CanonicalArchiveStream::open(backup_dir, manifest)?;
    let mut stream = TransformingArchiveIter::new(raw_stream, |item| {
        transform_item_for_import(space, item, prepared)
    });
    let expected_archive = prepared.verify_archive_digest.then_some(&manifest.digest);
    let expected_content = prepared.expected_content_digest.as_ref();

    let result: Result<VerifiedImportResult, StoreError> = match prepared.target_kind {
        BackendKind::Embedded => {
            #[cfg(feature = "store-embedded")]
            {
                if let Some(admin) = &opened.embedded_admin {
                    admin
                        .import_archive_verified(
                            &mut stream,
                            prepared.embedded_keys.as_ref(),
                            prepared.expected_memory_store_id.as_deref(),
                            expected_archive,
                            expected_content,
                            true,
                            expected_content.is_some(),
                        )
                        .map(|r| VerifiedImportResult {
                            heads: r.heads,
                            archive_digest: r.archive_digest,
                            content_digest: r.content_digest,
                        })
                } else {
                    opened
                        .admin
                        .import(&mut stream)
                        .map(|()| VerifiedImportResult {
                            heads: manifest.heads,
                            archive_digest: None,
                            content_digest: None,
                        })
                }
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                opened
                    .admin
                    .import(&mut stream)
                    .map(|()| VerifiedImportResult {
                        heads: manifest.heads,
                        archive_digest: None,
                        content_digest: None,
                    })
            }
        }
        BackendKind::Postgres => {
            #[cfg(feature = "store-postgres")]
            {
                if let Some(admin) = &opened.pg_admin {
                    admin
                        .import_archive_verified(
                            &mut stream,
                            &prepared.pg_keys,
                            &prepared.pg_destroyed_keys,
                            Some(manifest.digest.as_str()),
                            expected_archive,
                            expected_content,
                        )
                        .map(|r| VerifiedImportResult {
                            heads: r.heads,
                            archive_digest: r.archive_digest,
                            content_digest: r.content_digest,
                        })
                } else {
                    opened
                        .admin
                        .import(&mut stream)
                        .map(|()| VerifiedImportResult {
                            heads: manifest.heads,
                            archive_digest: None,
                            content_digest: None,
                        })
                }
            }
            #[cfg(not(feature = "store-postgres"))]
            {
                opened
                    .admin
                    .import(&mut stream)
                    .map(|()| VerifiedImportResult {
                        heads: manifest.heads,
                        archive_digest: None,
                        content_digest: None,
                    })
            }
        }
    };
    match result {
        Ok(report) => Ok(report),
        Err(err) => {
            if let Some(cmd_err) = stream.take_command_error() {
                return Err(cmd_err);
            }
            Err(map_import_error(err))
        }
    }
}

#[cfg(feature = "store-embedded")]
fn map_embedded_restore_err(
    workspace: &Workspace,
    space: &SpaceId,
    err: StoreError,
) -> CommandError {
    if matches!(
        err,
        StoreError::Conflict {
            current: Some(ref cur),
        } if cur == "move.json"
    ) && let Err(move_err) = crate::commands::refuse_if_embedded_move_json(workspace, space)
    {
        return move_err;
    }
    map_import_error(err)
}

fn map_import_error(err: StoreError) -> CommandError {
    match err {
        StoreError::Conflict {
            current: Some(ref cur),
        } if cur == "move.json" => CommandError::new(
            crate::store::codes::STORE_RESTORE_NOT_EMPTY,
            "target space carries move state (`move.json`)".to_owned(),
        )
        .with_suggestion(
            "This space carries move state (`move.json`); finish or abort the move with `store-move` before restoring.",
        )
        .with_retryable(false),
        StoreError::Conflict { current } => restore_invalid(
            current.unwrap_or_else(|| "target space is not empty".to_owned()),
            None,
            "Restore only into an empty space.",
        ),
        StoreError::Invalid(reason) => restore_invalid(
            reason,
            None,
            "Restore from an undamaged archive written by store-backup.",
        ),
        StoreError::SealInvalid { id } => restore_invalid(
            format!("memory record `{id}` failed authentication during import"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        ),
        StoreError::KeysMismatch => restore_invalid(
            "target space memory.keys belongs to another store",
            Some("memory-keys.jsonl"),
            "Supply the memory.keys file that matches this archive.",
        ),
        other => command_error(&other),
    }
}
