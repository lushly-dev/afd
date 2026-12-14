//! `store-backup` space archive v1 writer (phase 6 specification, sections 2.2 and 6.2).
//!
//! Captures a consistent snapshot via [`umbel_store::StoreAdmin::snapshot`] without freezing
//! writes, streams each [`ArchiveItem`] into its per-category JSONL file inside a mode-`0700`
//! sibling staging directory (mode-`0600` files), computes per-file SHA-256 digests and the
//! section 6.1 archive digest, writes `manifest.json`, fsyncs every file and the directory, and
//! atomically renames the directory into place.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use afd::CommandError;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use umbel_store::archive::{
    ARCHIVE_FILES, ARCHIVE_VERSION, ArchiveDigestHasher, ArchiveFileEntry, ArchiveItem,
    ArchiveManifest, ArchiveMemoryKey, ArchiveMemoryKeys, ArchiveSource,
};
use umbel_store::{BackendKind, STORE_TRAITS_VERSION, StoreError};

use super::{
    ARCHIVE_FORMAT, PLAINTEXT_KNOWLEDGE_DISCLOSURE, create_dir_0700, create_file_0600,
    max_archive_line_bytes, rename_dir_noreplace, sha256_hex, staging_suffix, sync_dir,
};
use crate::commands::backup_files::{backup_destination, io_error, refusal};
use crate::commands::backup_live::{PresenceSnapshot, workspace_live_error};
use crate::store::{Hub, codes, command_error};
use crate::workspace::{EMBEDDED_BACKEND, SpaceId, Workspace};

/// Active buffered writer and SHA-256 hasher for one archive JSONL file.
struct FileWriter {
    path: PathBuf,
    writer: BufWriter<File>,
    hasher: Sha256,
    items: u64,
    bytes: u64,
}

impl FileWriter {
    fn create(dir: &Path, name: &str) -> Result<Self, CommandError> {
        let path = dir.join(name);
        let file = create_file_0600(&path).map_err(|e| io_error(&path, e))?;
        Ok(Self {
            path,
            writer: BufWriter::new(file),
            hasher: Sha256::new(),
            items: 0,
            bytes: 0,
        })
    }

    fn write_line(&mut self, file_name: &str, line: &str) -> Result<(), CommandError> {
        let raw = line.as_bytes();
        let limit = max_archive_line_bytes(file_name);
        if raw.len().saturating_add(1) > limit {
            return Err(refusal(
                afd::error_codes::VALIDATION_ERROR,
                format!(
                    "archive item in `{file_name}` is {} bytes, exceeding the {limit} byte line limit",
                    raw.len().saturating_add(1)
                ),
                "Reduce oversized graph contributions or split oversized items before taking a space archive.",
            ));
        }
        self.writer
            .write_all(raw)
            .and_then(|()| self.writer.write_all(b"\n"))
            .map_err(|e| io_error(&self.path, e))?;
        self.hasher.update(raw);
        self.hasher.update(b"\n");
        self.items += 1;
        self.bytes += (raw.len() + 1) as u64;
        Ok(())
    }

    fn finish(mut self, name: &str) -> Result<(ArchiveFileEntry, u64), CommandError> {
        self.writer.flush().map_err(|e| io_error(&self.path, e))?;
        let file = self
            .writer
            .into_inner()
            .map_err(|e| io_error(&self.path, e.into_error()))?;
        file.sync_all().map_err(|e| io_error(&self.path, e))?;
        Ok((
            ArchiveFileEntry {
                name: name.to_owned(),
                items: self.items,
                sha256: sha256_hex(&self.hasher.finalize()),
            },
            self.bytes,
        ))
    }
}

/// Remove the staging directory if dropped before the final rename succeeds.
struct StagingGuard {
    path: Option<PathBuf>,
}

impl StagingGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Execute `store-backup` for `space` into `path` (space archive v1).
pub(crate) fn run(
    workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    path: &str,
    now: &str,
    require_quiet: bool,
) -> Result<Value, CommandError> {
    let target = backup_destination(workspace, path)?;
    let at_start = PresenceSnapshot::probe(workspace);
    if require_quiet && !at_start.is_none() {
        return Err(workspace_live_error("start", &at_start, 0));
    }
    let parent = target
        .parent()
        .ok_or_else(|| io_error(&target, "target has no parent directory"))?;
    fs::create_dir_all(parent).map_err(|e| io_error(parent, e))?;

    let backend_id = workspace.config().backends.backend_of(space).to_owned();
    let backend_kind = if backend_id == EMBEDDED_BACKEND {
        BackendKind::Embedded
    } else {
        BackendKind::Postgres
    };

    let opened = stores
        .space(space.as_str())
        .map_err(|e| command_error(&e))?;
    let snapshot = opened.admin.snapshot().map_err(|e| command_error(&e))?;
    let heads = snapshot.heads();
    let store_id = snapshot.store_id().to_owned();

    let staging = parent.join(format!(".store-backup-{}.tmp", staging_suffix()));
    create_dir_0700(&staging).map_err(|e| io_error(&staging, e))?;
    let mut guard = StagingGuard::new(staging.clone());

    let mut writers: BTreeMap<&'static str, FileWriter> = BTreeMap::new();
    let mut digest_hasher = ArchiveDigestHasher::new();
    let mut has_memory = false;
    let mut wrapped_epochs: BTreeSet<u64> = BTreeSet::new();
    let mut keyfile_store_id: Option<String> = None;
    let mut total_items: u64 = 0;

    let mut export_err: Option<CommandError> = None;
    let export_res = snapshot.export(&mut |item| {
        digest_hasher.push(&item)?;
        match &item {
            ArchiveItem::Memory { .. }
            | ArchiveItem::MemoryChange { .. }
            | ArchiveItem::MemoryErasure { .. }
            | ArchiveItem::MemoryReceipt { .. } => {
                has_memory = true;
            }
            ArchiveItem::MemoryKey { key, .. } => {
                has_memory = true;
                match key {
                    ArchiveMemoryKey::Keyfile { store_id: sid } => {
                        if let Some(prev) = &keyfile_store_id
                            && prev != sid
                        {
                            let err = StoreError::Corrupt(
                                "snapshot memory-key entries disagree on storeId".to_owned(),
                            );
                            export_err = Some(command_error(&err));
                            return Err(err);
                        }
                        keyfile_store_id = Some(sid.clone());
                    }
                    ArchiveMemoryKey::Wrapped { epoch, .. } => {
                        wrapped_epochs.insert(*epoch);
                    }
                }
            }
            _ => {}
        }
        let file_name = item.file_name();
        let line = match serde_json::to_string(&item) {
            Ok(line) => line,
            Err(e) => {
                let err = StoreError::Corrupt(format!("archive item json: {e}"));
                export_err = Some(command_error(&err));
                return Err(err);
            }
        };
        let writer = match writers.entry(file_name) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(v) => {
                match FileWriter::create(&staging, file_name) {
                    Ok(w) => v.insert(w),
                    Err(cmd_err) => {
                        export_err = Some(cmd_err);
                        return Err(StoreError::Io(format!("create archive file {file_name}")));
                    }
                }
            }
        };
        if let Err(cmd_err) = writer.write_line(file_name, &line) {
            export_err = Some(cmd_err);
            return Err(StoreError::Io(format!("write archive file {file_name}")));
        }
        total_items += 1;
        Ok(())
    });

    if let Some(err) = export_err {
        return Err(err);
    }
    export_res.map_err(|e| command_error(&e))?;

    // `space-archive.v1.json` requires `files` to have at least one entry even for an empty space.
    if writers.is_empty() {
        writers.insert(
            "documents.jsonl",
            FileWriter::create(&staging, "documents.jsonl")?,
        );
    }

    let mut manifest_files = Vec::with_capacity(writers.len());
    let mut total_bytes: u64 = 0;
    for &file_name in ARCHIVE_FILES {
        if let Some(writer) = writers.remove(file_name) {
            let (entry, file_bytes) = writer.finish(file_name)?;
            total_bytes += file_bytes;
            manifest_files.push(entry);
        }
    }

    let archive_digest = digest_hasher.finish();
    let manifest_memory_keys = match backend_kind {
        BackendKind::Postgres => ArchiveMemoryKeys::Epochs {
            epochs: wrapped_epochs.into_iter().collect(),
        },
        BackendKind::Embedded => ArchiveMemoryKeys::Keyfile {
            store_id: keyfile_store_id
                .or_else(|| snapshot.memory_store_id().map(str::to_owned))
                .unwrap_or_else(|| store_id.clone()),
        },
    };

    let manifest = ArchiveManifest {
        version: ARCHIVE_VERSION,
        space: space.as_str().to_owned(),
        created_at: now.to_owned(),
        source: ArchiveSource {
            kind: backend_kind,
            store_traits: STORE_TRAITS_VERSION,
            store_id,
        },
        heads,
        files: manifest_files,
        memory_keys: manifest_memory_keys,
        digest: archive_digest,
        keys: "excluded".to_owned(),
    };
    manifest.validate().map_err(|e| command_error(&e))?;

    let manifest_path = staging.join("manifest.json");
    let mut manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| command_error(&StoreError::Corrupt(format!("manifest json: {e}"))))?;
    manifest_bytes.push(b'\n');
    {
        let mut mf = create_file_0600(&manifest_path).map_err(|e| io_error(&manifest_path, e))?;
        mf.write_all(&manifest_bytes)
            .and_then(|()| mf.sync_all())
            .map_err(|e| io_error(&manifest_path, e))?;
    }
    sync_dir(&staging).map_err(|e| io_error(&staging, e))?;

    rename_dir_noreplace(&staging, &target).map_err(|e| {
        if matches!(
            e.kind(),
            std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::DirectoryNotEmpty
        ) {
            refusal(
                codes::STORE_BACKUP_EXISTS,
                format!("path `{path}` already exists"),
                "Name a directory that does not exist; a backup is written to a new one.",
            )
        } else {
            io_error(&target, e)
        }
    })?;
    guard.disarm();
    sync_dir(parent).map_err(|e| io_error(parent, e))?;

    crate::commands::backup_live::run_backup_hook(
        &workspace.layout().state_dir(),
        crate::commands::backup_live::BackupHookPoint::AfterStores,
    );
    let at_end = PresenceSnapshot::probe(workspace);
    if require_quiet && !at_end.is_none() {
        let _ = fs::remove_dir_all(&target);
        return Err(workspace_live_error("end", &at_end, 0));
    }

    Ok(json!({
        "space": space.as_str(),
        "path": path,
        "format": ARCHIVE_FORMAT,
        "backend": backend_id,
        "backendKind": backend_kind.as_str(),
        "files": manifest.files.len(),
        "items": total_items,
        "bytes": total_bytes,
        "manifest": "manifest.json",
        "digest": manifest.digest.as_str(),
        "heads": {
            "documents": heads.documents,
            "memory": heads.memory,
        },
        "memory": has_memory,
        "keys": "excluded",
        "plaintextKnowledge": true,
        "disclosure": PLAINTEXT_KNOWLEDGE_DISCLOSURE,
        "live": {
            "servers": {
                "atStart": at_start.to_json(),
                "atEnd": at_end.to_json(),
            },
        },
    }))
}
