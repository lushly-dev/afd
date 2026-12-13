//! `workspace-backup` and `workspace-restore` (D214, [#1772](https://github.com/lushly-dev/afd/issues/1772)):
//! a copy of everything the host keeps in `state/` but its keys, with a manifest
//! (`schemas/workspace-backup.v1.json`) that says what each file is and how each key file is
//! handled, and the restore of it into a workspace that holds none of it.
//!
//! The journal, the projection marker and every space's events and cursors are copied under the
//! workspace lock, which every append to the journal and the events takes, so they are one cut; a
//! cursor is written by rename apart from that lock, and never points past the events it reads, so
//! a cursor copied there is one the events copied hold. Each SQLite file is
//! copied with `VACUUM INTO`, and each declared space's stores as `store-backup` copies them,
//! after the lock is released: documents and memory are never one transaction with the events
//! (phase 6 section 4.4), so each is consistent with itself, as in use. Derived files are left
//! out and rebuilt: an event stream's index by its readers and `event-rebuild`, memory's index on
//! its first open, a store's write-ahead log and shared memory by SQLite. Key files are never
//! copied (D82): the manifest names each one, and what is lost when it is.

use super::backup_files::{
    Planned, backup_source, damaged, digest, io_error, manifest_file, place, plain_relative,
    refusal, undo,
};
use super::store_backup::{SpaceCopy, copy_space, destination};
use super::store_restore::{
    has_store_files, memory_keys, occupied, plan_space, read_manifest, refuse_memory_without_keys,
    restore_warnings,
};
use super::{Builtin, blocking, returns_object};
use crate::doctor::CheckStatus;
use crate::plugins::LoadedPlugins;
use crate::store::{Hub, codes, command_error};
use crate::workspace::{SpaceId, Workspace};
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ResultOptions,
    Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use umbel_store_embedded::{KEYS_FILE, PRE_MIGRATION_SUFFIX};

use crate::versions::WORKSPACE_BACKUP_VERSION;
use umbel_store_embedded::state::FileEventLog;
use umbel_store_embedded::state::events::SpaceLock;

/// Take `space`'s projection lock, as `event-rebuild` and every catch-up take it.
fn lock_space(
    log: &FileEventLog,
    space: &SpaceId,
    timeout_ms: u64,
) -> Result<SpaceLock, CommandError> {
    log.lock_space(space.as_str()).map_err(|error| {
        crate::events::EventsError::from_state(error, timeout_ms).to_command_error()
    })
}

/// What a key file holds, and what is lost when it is (the manifest's `keys`).
fn key_effect(name: &str) -> &'static str {
    match name {
        "approval.key" => {
            "Signs approval requests: approvals asked before its loss cannot be completed and are asked again"
        }
        "confirmation.key" => {
            "Signs confirmation requests: confirmations asked before its loss are asked again"
        }
        "http.token" => {
            "The HTTP surface's bearer token: a new one is made, and every client is given it again"
        }
        "limits.key" => "Names the rate limits' counters: the counters start again",
        "cursor.key" => {
            "Seals the positions handed to readers: a sealed position given before its loss no longer opens, and its reader starts again from event-list"
        }
        "person.key" => {
            "Signs the person page's sign-ins and forms: those in flight fail, and the person signs in again"
        }
        "relay.key" => {
            "Seals the MCP approval relay's request state: a relayed approval in flight is asked again"
        }
        KEYS_FILE => {
            "Holds this space's memory record keys (D82): without it the space's memory cannot be read; keep it apart from the backup and put it back before the restored memory is opened"
        }
        _ => "A key file: never copied by a backup",
    }
}

/// The kind of a file under `state/` other than a space's stores, or `None` for one a backup
/// leaves out: the lock, a key file, a derived or temporary file, a copy before a migration, and
/// a space's stores, which are copied as a store backup copies them.
fn kind_of(relative: &Path) -> Option<&'static str> {
    // A component that is not UTF-8 makes the whole path one no backup holds.
    let parts: Vec<&str> = relative
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<_>>()?;
    let name = *parts.last()?;
    if name == KEYS_FILE {
        return None;
    }
    // Hidden files are the host's own temporaries (a cursor's `.<key>….tmp`, a restore's staging)
    // or `umbel init`'s `state/.gitignore`, which every workspace has already.
    if parts.iter().any(|part| part.starts_with('.'))
        || name.ends_with("-wal")
        || name.ends_with("-shm")
        || name.ends_with("-journal")
        || name.ends_with(".partial")
        || name.contains(PRE_MIGRATION_SUFFIX)
    {
        return None;
    }
    match parts.as_slice() {
        ["lock"]
        | ["locks", ..]
        | ["cache", ..]
        | ["keys", ..]
        | ["spaces", _, "projection.lock" | "move.lock" | "handle.lock"] => None,
        ["journal.jsonl"] => Some("journal"),
        ["journal", name] if crate::journal::parse_segment_name(name).is_some() => Some("journal"),
        ["projection.pending"] | ["spaces", _, "pending", _] => Some("pending"),
        ["spaces", _, "events.jsonl"] => Some("events"),
        ["spaces", _, "events.idx" | "events.vis.sqlite3"] => None,
        ["spaces", _, "cursors", ..] => Some("cursors"),
        ["spaces", _, "store" | "index", ..] => None,
        ["shared", ..] => Some("shared"),
        ["usage", ..] => Some("usage"),
        _ => Some("state"),
    }
}

/// Every file under `dir`, by its path relative to `base`, sorted.
fn walk(dir: &Path, base: &Path, out: &mut Vec<PathBuf>) -> Result<(), CommandError> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_error(dir, error)),
    };
    for entry in entries {
        let entry = entry.map_err(|e| io_error(dir, e))?;
        let path = entry.path();
        let kind = entry.file_type().map_err(|e| io_error(&path, e))?;
        if kind.is_dir() {
            walk(&path, base, out)?;
        } else if kind.is_file() {
            out.push(path.strip_prefix(base).unwrap_or(&path).to_path_buf());
        }
    }
    out.sort();
    Ok(())
}

fn slash(path: &Path) -> String {
    path.components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect::<Vec<_>>()
        .join("/")
}

/// Create directory `dir` and any missing ancestors, ensuring a protected owner-only DACL on
/// Windows.
fn ensure_private_dir(dir: &Path) -> Result<(), CommandError> {
    #[cfg(windows)]
    {
        umbel_windows::security::ensure_owner_only_dir(dir).map_err(|e| io_error(dir, e))
    }
    #[cfg(not(windows))]
    {
        fs::create_dir_all(dir).map_err(|e| io_error(dir, e))
    }
}

/// Copy `from` to `to` (a new file), a SQLite database with `VACUUM INTO` and anything else
/// byte for byte, private.
fn copy_file(from: &Path, to: &Path) -> Result<(), CommandError> {
    if let Some(parent) = to.parent() {
        ensure_private_dir(parent)?;
    }
    if from.extension().is_some_and(|ext| ext == "sqlite3") {
        return umbel_store_embedded::copy_database(from, to).map_err(|e| command_error(&e));
    }
    let mut out = crate::archive::create_file_0600(to).map_err(|e| io_error(to, e))?;
    let mut input = fs::File::open(from).map_err(|e| io_error(from, e))?;
    std::io::copy(&mut input, &mut out).map_err(|e| io_error(to, e))?;
    Ok(())
}

/// Copy a move/freeze marker file (`move.json` or `frozen.json`) without following symlinks,
/// refusing non-regular files with `STORE_CORRUPT`. Returns `Ok(true)` when copied, `Ok(false)`
/// when the marker file is absent.
fn copy_marker_nofollow(from: &Path, to: &Path) -> Result<bool, CommandError> {
    match fs::symlink_metadata(from) {
        Ok(meta) if meta.file_type().is_file() => {}
        Ok(_) => {
            return Err(command_error(&umbel_store::StoreError::Corrupt(format!(
                "{} is not a regular file",
                from.display()
            ))));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(io_error(from, err)),
    }
    let display = from
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("marker");
    let mut input = crate::archive::open_regular_nofollow(from, display).map_err(|_| {
        command_error(&umbel_store::StoreError::Corrupt(format!(
            "{} is not a regular file",
            from.display()
        )))
    })?;
    if let Some(parent) = to.parent() {
        ensure_private_dir(parent)?;
    }
    let mut out = crate::archive::create_file_0600(to).map_err(|e| io_error(to, e))?;
    std::io::copy(&mut input, &mut out).map_err(|e| io_error(to, e))?;
    Ok(true)
}

/// The warnings a backup's result carries: the key files it leaves out, and the stores of spaces
/// `umbel.toml` no longer declares (`workspace-migrate` carries them too).
pub(super) fn warnings(data: &Value) -> Vec<Warning> {
    let excluded = data["keysExcluded"].as_u64().unwrap_or(0);
    let mut warnings = vec![Warning::new(
        codes::MEMORY_KEYS_NOT_BACKED_UP,
        format!(
            "The backup holds no key file ({excluded} excluded, each named in its manifest): copy state/keys/ and each space's memory.keys yourself and keep them apart from it; without memory.keys a space's memory cannot be read."
        ),
    )];
    let undeclared: Vec<&str> = data["undeclared"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !undeclared.is_empty() {
        warnings.push(Warning::new(
            codes::WORKSPACE_BACKUP_UNDECLARED,
            format!(
                "The stores of {} are not in the backup: umbel.toml no longer declares them. Their events and cursors are; declare a space again and back up once more to keep its stores.",
                undeclared.join(", ")
            ),
        ));
    }
    warnings
}

pub(super) fn backup(
    workspace: &Workspace,
    stores: &Hub,
    path: &str,
    now: &str,
) -> Result<Value, CommandError> {
    if !workspace.config().backends.space_backends.is_empty() {
        return Err(command_error(&umbel_store::StoreError::Unsupported(
            "workspace-backup copies embedded SQLite/Tantivy spaces only; PostgreSQL space archive backup arrives in phase 6 step 6".to_owned(),
        )));
    }
    let target = destination(workspace, path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| io_error(parent, e))?;
    }
    // Created here and only here, so a failure removes this backup's directory and never one
    // another backup to the same path made first.
    #[cfg(windows)]
    let created = umbel_windows::security::create_owner_only_dir(&target);
    #[cfg(not(windows))]
    let created = {
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&target)
    };
    created.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            refusal(
                codes::STORE_BACKUP_EXISTS,
                format!("path `{path}` already exists"),
                "Name a directory that does not exist; a backup is written to a new one.",
            )
        } else {
            io_error(&target, e)
        }
    })?;
    let outcome = write_backup(workspace, stores, &target, path, now);
    if outcome.is_err() {
        let _ = fs::remove_dir_all(&target);
    }
    outcome
}

fn write_backup(
    workspace: &Workspace,
    stores: &Hub,
    target: &Path,
    path: &str,
    now: &str,
) -> Result<Value, CommandError> {
    let layout = workspace.layout();
    let state = layout.state_dir();
    // (name in the backup, kind, file written)
    let mut files: Vec<(String, &'static str, PathBuf)> = Vec::new();
    let mut copy = |relative: &Path, kind: &'static str| -> Result<(), CommandError> {
        let name = format!("state/{}", slash(relative));
        let to = target.join(&name);
        let from = state.join(relative);
        if !from.is_file() {
            // Removed since the walk listed it (a cursor replaced by rename, a store retired).
            return Ok(());
        }
        copy_file(&from, &to)?;
        files.push((name, kind, to));
        Ok(())
    };
    let mut everything = Vec::new();
    // The journal, closed segments, pending markers, events and cursors: one cut, under the
    // workspace lock and every declared space's projection lock (in sorted order).
    {
        let _lock = workspace.lock().map_err(|e| e.to_command_error())?;
        let mut sorted_spaces: Vec<SpaceId> = workspace
            .config()
            .spaces
            .iter()
            .map(|space| space.id.clone())
            .collect();
        sorted_spaces.sort();
        let timeout_ms = workspace.config().journal.lock_timeout_ms;
        let log = crate::journal::file_log(layout, &workspace.config().journal, None);
        let mut _space_locks = Vec::with_capacity(sorted_spaces.len());
        for space in &sorted_spaces {
            _space_locks.push(lock_space(&log, space, timeout_ms)?);
        }
        walk(&state, &state, &mut everything)?;
        for relative in &everything {
            if let Some(kind @ ("journal" | "pending" | "events" | "cursors")) = kind_of(relative) {
                copy(relative, kind)?;
            }
        }
    }
    // Collect any undeclared space directories that carry `move.json` or `frozen.json` (checked
    // via `symlink_metadata` independently of file type so even a lone symlinked marker reaches
    // `copy_marker_nofollow` and is refused with `STORE_CORRUPT`, D240) while keeping undeclared
    // store payloads excluded.
    let mut undeclared_marker_spaces: BTreeSet<String> = BTreeSet::new();
    for relative in &everything {
        if let Some(kind @ ("shared" | "usage" | "state")) = kind_of(relative) {
            // D240: `spaces/<space>/move.json` and `frozen.json` are copied below under each
            // space's shared `move.lock` paired with its SQLite backup cut, never unlocked here.
            if let Some(["spaces", _, "move.json" | "frozen.json"]) = relative
                .components()
                .map(|c| c.as_os_str().to_str())
                .collect::<Option<Vec<_>>>()
                .as_deref()
            {
                continue;
            }
            copy(relative, kind)?;
        }
    }
    for entry in fs::read_dir(layout.space_states_dir())
        .into_iter()
        .flatten()
        .flatten()
    {
        if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let space_name = entry.file_name().to_string_lossy().into_owned();
        if workspace.has_space(&space_name) {
            continue;
        }
        let path = entry.path();
        if fs::symlink_metadata(path.join("move.json")).is_ok()
            || fs::symlink_metadata(path.join("frozen.json")).is_ok()
        {
            undeclared_marker_spaces.insert(space_name);
        }
    }
    // Each declared space's stores, as store-backup copies them, paired with its `move.json` /
    // `frozen.json` markers under one uninterrupted shared `move.lock` per space (D240).
    let mut memory_spaces = Vec::new();
    let mut spaces = Vec::new();
    let move_lock_timeout =
        std::time::Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let map_backup_lock_err = |space_name: &str, err: umbel_store::StoreError| match err {
        umbel_store::StoreError::Busy => CommandError::new(
            codes::SPACE_MOVING,
            format!("space `{space_name}` is currently moving or busy"),
        )
        .with_suggestion("Retry `workspace-backup` once the move finishes or aborts.")
        .with_retryable(true),
        other => command_error(&other),
    };
    let store_opts = umbel_store_embedded::StoreOptions {
        lock_timeout_ms: workspace.config().store.lock_timeout_ms,
    };
    for space in &workspace.config().spaces {
        let dir = layout.space_state_dir(&space.id);
        if !dir.exists() {
            continue;
        }
        // D240: refuse transitioning `move.json` (`copying`, `verified`, `aborted`, `retiring`)
        // BEFORE running reconciliation or opening stores so `workspace-backup` can never switch
        // a `verified` target or advance an in-flight move.
        let pre_probe = umbel_store_embedded::read_embedded_fast_probe_with_limit(
            &dir,
            store_opts,
            Some(workspace.connection_limit()),
        )
        .map_err(|err| map_backup_lock_err(space.id.as_str(), err))?;
        if pre_probe.move_file_transitioning {
            return Err(map_backup_lock_err(
                space.id.as_str(),
                umbel_store::StoreError::Busy,
            ));
        }
        // Complete any pending non-transitioning move reconciliation (e.g., `switched -> retired`
        // CAS) AND any crashed `meta.import_in_progress` recovery BEFORE taking shared `move.lock`,
        // using backup-safe paths that refuse transitioning states (`copying`, `verified`,
        // `aborted`, `retiring`) UNDER the lock authorizing each mutation (D240).
        let has_move_evidence = pre_probe.retired
            || pre_probe.frozen
            || pre_probe.move_record_json.is_some()
            || pre_probe
                .doc_store_id
                .as_deref()
                .or(pre_probe.move_file_store_id.as_deref())
                .is_some_and(|s| crate::moves::record::parse_move_bound_store_id(s).is_some());
        if has_store_files(&dir).is_some()
            && (crate::backends::has_backend_config(workspace.config()) || has_move_evidence)
        {
            match stores.reconcile_space_for_backup(space.id.as_str()) {
                Ok(()) => {}
                Err(crate::moves::MoveError::Moved { .. }) => {}
                Err(crate::moves::MoveError::Store(umbel_store::StoreError::Busy)) => {
                    return Err(map_backup_lock_err(
                        space.id.as_str(),
                        umbel_store::StoreError::Busy,
                    ));
                }
                Err(err) => {
                    return Err(crate::moves::move_error_to_command_error(&err, true));
                }
            }
        }
        if has_store_files(&dir).is_some() {
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            umbel_store_embedded::recover_import_only_for_backup(
                &dir,
                space.id.as_str(),
                store_opts,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(|err| map_backup_lock_err(space.id.as_str(), err))?;
        }
        let _move_guard = umbel_store_embedded::lock_space_for_backup(&dir, move_lock_timeout)
            .map_err(|err| map_backup_lock_err(space.id.as_str(), err))?;
        // Re-check store presence under `_move_guard` so a retirement completed just before
        // locking is copied as a tombstone marker only.
        if has_store_files(&dir).is_some() {
            let base = format!("spaces/{}", space.id);
            let SpaceCopy {
                files: copied,
                memory,
            } = copy_space(stores, space.id.as_str(), &target.join(&base), &_move_guard)?;
            for (name, file) in copied {
                let kind = if name == "store.sqlite3" {
                    "store"
                } else if name == umbel_store_embedded::MEMORY_FILE {
                    "memory"
                } else {
                    "index"
                };
                files.push((format!("{base}/{name}"), kind, file));
            }
            if memory {
                memory_spaces.push(space.id.to_string());
            }
            spaces.push(space.id.to_string());
        }
        for marker in ["move.json", "frozen.json"] {
            let marker_path = dir.join(marker);
            if let Ok(rel) = marker_path.strip_prefix(&state) {
                let name = format!("state/{}", slash(rel));
                let to = target.join(&name);
                if copy_marker_nofollow(&marker_path, &to)? {
                    files.push((name, "state", to));
                }
            }
        }
    }
    // Preserve move tombstones/freeze markers for undeclared space directories under shared
    // `move.lock` while keeping undeclared store payloads excluded (D240).
    for space_name in &undeclared_marker_spaces {
        let dir = layout.space_states_dir().join(space_name);
        if !fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_dir()) {
            continue;
        }
        let _move_guard = umbel_store_embedded::lock_space_for_backup(&dir, move_lock_timeout)
            .map_err(|err| map_backup_lock_err(space_name, err))?;
        for marker in ["move.json", "frozen.json"] {
            let marker_path = dir.join(marker);
            if let Ok(rel) = marker_path.strip_prefix(&state) {
                let name = format!("state/{}", slash(rel));
                let to = target.join(&name);
                if copy_marker_nofollow(&marker_path, &to)? {
                    files.push((name, "state", to));
                }
            }
        }
    }
    // A space directory the configuration no longer declares: its events and cursors are copied,
    // its stores are not (no host opens them), and the backup says so.
    let mut undeclared = Vec::new();
    for entry in fs::read_dir(layout.space_states_dir())
        .into_iter()
        .flatten()
        .flatten()
    {
        if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if fs::symlink_metadata(entry.path().join("store")).is_ok_and(|m| m.file_type().is_dir())
            && !workspace.has_space(&name)
        {
            undeclared.push(name);
        }
    }
    undeclared.sort();
    // The key files, by name, never their bytes.
    let mut keys = Vec::new();
    let mut key_files = Vec::new();
    walk(&layout.keys_dir(), &state, &mut key_files)?;
    for space in &workspace.config().spaces {
        let file = layout
            .space_state_dir(&space.id)
            .join("store")
            .join(KEYS_FILE);
        if file.is_file() {
            key_files.push(file.strip_prefix(&state).unwrap_or(&file).to_path_buf());
        }
    }
    for relative in key_files {
        let name = relative
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        keys.push(json!({
            "path": format!("state/{}", slash(&relative)),
            "handling": "excluded",
            "effect": key_effect(name),
        }));
    }
    let mut listed = Vec::new();
    let mut bytes = 0u64;
    for (name, kind, file) in &files {
        let (sha256, size) = digest(file)?;
        bytes += size;
        listed.push(json!({ "path": name, "kind": kind, "bytes": size, "sha256": sha256 }));
    }
    let config = digest(&layout.config_file())?.0;
    let manifest = json!({
        "version": WORKSPACE_BACKUP_VERSION,
        "scope": "workspace",
        "createdAt": now,
        "config": { "sha256": config },
        "spaces": spaces,
        "files": listed,
        "keys": keys,
        "derived": ["events.idx", "events.vis.sqlite3", "memory index", "write-ahead logs"],
    });
    let manifest_path = target.join("manifest.json");
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
    )
    .map_err(|e| io_error(&manifest_path, e))?;
    Ok(json!({
        "path": path,
        "files": files.len(),
        "bytes": bytes,
        "spaces": manifest["spaces"],
        "memory": memory_spaces,
        "keysExcluded": manifest["keys"].as_array().map_or(0, Vec::len),
        "undeclared": undeclared,
        "manifest": "manifest.json",
    }))
}

/// Whether the manifest's files hold `space`'s stores (`spaces/<space>/…`), not only its events.
fn manifest_has_stores(files: &[Value], space: &str) -> bool {
    let prefix = format!("spaces/{space}/");
    files
        .iter()
        .filter_map(|entry| entry.get("path").and_then(Value::as_str))
        .any(|path| path.starts_with(&prefix))
}

/// Where the backup's journal is put before it is merged: hidden, so no backup copies it.
const JOURNAL_STAGED: &str = ".restore-journal.jsonl";

/// Put the restored journal beneath the one the workspace has kept since it was made: with the
/// workspace lock held by the caller, the backup's lines and then the workspace's are written to a
/// new file, synced, and renamed over `state/journal.jsonl`. The workspace's own lines are
/// renumbered after the backup's last `seq`, so the next entry follows the restored events'
/// `journal_seq` and is projected; those lines were never projected into the restored streams.
/// Answers the journal as it was, for [`unmerge_journal`].
fn merge_journal(workspace: &Workspace) -> Result<Option<Vec<u8>>, CommandError> {
    let layout = workspace.layout();
    let staged = layout.state_dir().join(JOURNAL_STAGED);
    let journal = layout.journal_file();
    let outcome = (|| {
        let restored = match fs::read(&staged) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(io_error(&staged, error)),
        };
        let previous = match fs::read(&journal) {
            Ok(since) => Some(since),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(io_error(&journal, error)),
        };
        // Only whole entries are kept. A line cut short by a crash mid-append is dropped from
        // either journal: once a newline follows it, every reader of the journal refuses the
        // file, and every append after it fails.
        let entry = |line: &[u8]| match serde_json::from_slice::<Value>(line) {
            Ok(Value::Object(entry)) if entry.get("seq").is_some_and(Value::is_u64) => Some(entry),
            _ => None,
        };
        let mut bytes = Vec::with_capacity(restored.len());
        let mut next = crate::journal::reader(layout)
            .closed_segments()
            .map_err(|e| io_error(&layout.journal_segments_dir(), e))?
            .last()
            .map_or(0, |seg| seg.last_seq);
        for line in restored.split(|b| *b == b'\n') {
            if let Some(found) = entry(line) {
                next = next.max(found["seq"].as_u64().unwrap_or(0));
                bytes.extend_from_slice(line);
                bytes.push(b'\n');
            }
        }
        for line in previous
            .iter()
            .flat_map(|since| since.split(|b| *b == b'\n'))
        {
            if let Some(mut found) = entry(line) {
                next += 1;
                found.insert("seq".to_owned(), json!(next));
                bytes.extend_from_slice(
                    &serde_json::to_vec(&found).map_err(|e| io_error(&journal, e))?,
                );
                bytes.push(b'\n');
            }
        }
        write_journal(&journal, &bytes)?;
        Ok(previous)
    })();
    let _ = fs::remove_file(&staged);
    outcome
}

/// Put the journal back as [`merge_journal`] found it, when a later step of the restore fails.
/// Caller must hold `workspace.lock()`.
fn unmerge_journal_locked(workspace: &Workspace, previous: Option<Vec<u8>>) {
    let journal = workspace.layout().journal_file();
    match previous {
        Some(bytes) => {
            let _ = write_journal(&journal, &bytes);
        }
        None => {
            let _ = fs::remove_file(&journal);
        }
    }
}

/// Write `bytes` as the journal: a new file beside it, synced, renamed over it.
fn write_journal(journal: &Path, bytes: &[u8]) -> Result<(), CommandError> {
    use std::io::Write;
    let merged = journal.with_file_name(".restore-journal.merged");
    #[cfg(windows)]
    let open_merged = {
        let _ = fs::remove_file(&merged);
        umbel_windows::security::create_owner_only_file(&merged)
    };
    #[cfg(not(windows))]
    let open_merged = {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&merged)
    };
    let written = open_merged
        .and_then(|mut out| out.write_all(bytes).and_then(|()| out.sync_all()))
        .and_then(|()| fs::rename(&merged, journal));
    if written.is_err() {
        let _ = fs::remove_file(&merged);
    }
    written.map_err(|e| io_error(journal, e))
}

fn restore(
    workspace: &Workspace,
    stores: &Hub,
    path: &str,
    now_ms: i64,
    loaded: Option<&LoadedPlugins>,
) -> Result<Value, CommandError> {
    if !workspace.config().backends.space_backends.is_empty() {
        return Err(command_error(&umbel_store::StoreError::Unsupported(
            "workspace-restore restores embedded SQLite/Tantivy spaces only; PostgreSQL archive restore arrives in phase 6 step 6".to_owned(),
        )));
    }
    let backup = backup_source(workspace, path)?;
    let manifest = read_manifest(&backup)?;
    if manifest.get("scope").and_then(Value::as_str) != Some("workspace") {
        return Err(refusal(
            codes::STORE_BACKUP_UNSUPPORTED,
            "the backup is not a workspace backup".to_owned(),
            "Restore a store-backup directory with store-restore.",
        ));
    }
    let version = manifest.get("version").and_then(Value::as_u64);
    if version != Some(u64::from(WORKSPACE_BACKUP_VERSION)) {
        return Err(refusal(
            codes::STORE_BACKUP_UNSUPPORTED,
            format!(
                "the backup's manifest version is {}; this build restores {WORKSPACE_BACKUP_VERSION}",
                version.map_or_else(|| "missing".to_owned(), |v| v.to_string())
            ),
            "Restore it with a build that reads that version.",
        ));
    }
    let layout = workspace.layout();
    let root = workspace.root();
    let files = manifest
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| damaged("manifest.json", "lists no files"))?;
    let mut planned = Vec::new();
    let mut spaces = BTreeSet::new();
    let mut journal = false;
    let mut seen = BTreeSet::new();
    let mut marker_only_spaces = BTreeSet::new();
    for entry in files {
        let (name, bytes, sha256) = manifest_file(entry)
            .ok_or_else(|| damaged("manifest.json", "has a malformed file entry"))?;
        if !plain_relative(name) {
            return Err(damaged(name, "is not a plain relative path"));
        }
        if !seen.insert(name) {
            return Err(damaged(name, "is listed twice"));
        }
        if let Some(rest) = name.strip_prefix("spaces/") {
            let Some((space, _file)) = rest.split_once('/') else {
                return Err(damaged(name, "names a space but no file of it"));
            };
            spaces.insert(space.to_owned());
            continue;
        }
        let relative = name
            .strip_prefix("state/")
            .ok_or_else(|| damaged(name, "is neither under state/ nor a space's stores"))?;
        // Classified as written and lowercased, so a name that a case-insensitive file system
        // would put among the key files (`state/Keys/…`) is refused as they are.
        let kind = kind_of(Path::new(relative));
        // A space's events and cursors go back only into a space the workspace declares.
        // Marker-only entries (`state/spaces/<space>/move.json` or `frozen.json`) may belong to
        // a retired undeclared space (D240) and round-trip without requiring declaration.
        let rel_parts: Vec<&str> = Path::new(relative)
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect();
        if rel_parts
            .first()
            .is_some_and(|first| first.eq_ignore_ascii_case("spaces"))
        {
            if rel_parts[0] != "spaces" {
                return Err(damaged(name, "is a file a workspace backup never holds"));
            }
            match rel_parts.as_slice() {
                ["spaces", space, "move.json" | "frozen.json"] => {
                    marker_only_spaces.insert((*space).to_owned());
                }
                ["spaces", _, tail]
                    if tail.eq_ignore_ascii_case("move.json")
                        || tail.eq_ignore_ascii_case("frozen.json") =>
                {
                    return Err(damaged(name, "is a file a workspace backup never holds"));
                }
                ["spaces", space, ..] => {
                    spaces.insert((*space).to_owned());
                }
                _ => {
                    return Err(damaged(name, "is a file a workspace backup never holds"));
                }
            }
        }
        if kind.is_none()
            || kind_of(Path::new(&relative.to_lowercase())) != kind
            || entry.get("kind").and_then(Value::as_str) != kind
        {
            return Err(damaged(name, "is a file a workspace backup never holds"));
        }
        // The active journal is restored beneath what the workspace has journaled since it was
        // made (a failed restore included): staged here, merged under the lock below. Closed
        // segments are restored straight into `state/journal/` and still trigger `merge_journal`
        // so workspace-local entries are renumbered past them.
        let to = if kind == Some("journal") {
            journal = true;
            if relative == "journal.jsonl" {
                layout.state_dir().join(JOURNAL_STAGED)
            } else {
                root.join(name)
            }
        } else {
            root.join(name)
        };
        planned.push(Planned {
            name: name.to_owned(),
            from: backup.join(name),
            to,
            bytes,
            sha256: sha256.to_owned(),
        });
    }
    let mut marker_only_ids = Vec::new();
    for space in &marker_only_spaces {
        if spaces.contains(space) {
            continue;
        }
        let id = SpaceId::parse(space).map_err(|e| damaged(space, &e.to_string()))?;
        let dir = layout.space_state_dir(&id);
        if let Some(present) = occupied(&dir) {
            return Err(refusal(
                codes::STORE_RESTORE_NOT_EMPTY,
                format!("{} already exists", present.display()),
                "A workspace restore writes only into a workspace that holds none of what it restores: restore into a new workspace, or move state/ aside (keep state/keys/ and each memory.keys).",
            ));
        }
        marker_only_ids.push(id);
    }
    let mut ids = Vec::new();
    let mut with_memory = Vec::new();
    for space in &spaces {
        if !workspace.has_space(space) {
            return Err(refusal(
                codes::STORE_RESTORE_SPACE_MISMATCH,
                format!(
                    "the backup holds the space `{space}`, which this workspace does not declare"
                ),
                "Declare the space in umbel.toml as it was when the backup was taken, then retry.",
            ));
        }
        let id = SpaceId::parse(space).map_err(|e| damaged(space, &e.to_string()))?;
        let dir = layout.space_state_dir(&id);
        if let Some(present) = occupied(&dir) {
            return Err(refusal(
                codes::STORE_RESTORE_NOT_EMPTY,
                format!("{} already exists", present.display()),
                "A workspace restore writes only into a workspace that holds none of what it restores: restore into a new workspace, or move state/ aside (keep state/keys/ and each memory.keys).",
            ));
        }
        if !manifest_has_stores(files, space) {
            ids.push((id, 0));
            continue;
        }
        let plan = plan_space(&manifest, &backup, &dir, &format!("spaces/{space}/"))?;
        if plan.memory {
            with_memory.push((dir, space));
        }
        planned.extend(plan.files);
        ids.push((id, plan.index_retired));
    }
    // Once the whole manifest is checked, memory without its key file is refused before any file
    // is placed (#4539 row 26, D251), and again under the locks below.
    for (dir, space) in &with_memory {
        refuse_memory_without_keys(true, dir, space)?;
    }
    let state = layout.state_dir();
    // Hold the workspace journal lock and projection locks (in sorted SpaceId order, matching
    // `Projector::rebuild`) across destination emptiness verification, file placement, journal
    // merge, store validation, and any rollback. When restoring the journal (which renumbers the
    // destination workspace's journal globally), lock every declared destination space so no
    // omitted space's projector can consume a renumbered entry before validation/rollback finishes.
    let lock = workspace.lock().map_err(|e| e.to_command_error())?;
    let timeout_ms = workspace.config().journal.lock_timeout_ms;
    let mut lock_ids: BTreeSet<SpaceId> = ids.iter().map(|(id, _)| id.clone()).collect();
    for id in &marker_only_ids {
        lock_ids.insert(id.clone());
    }
    if journal {
        for space in workspace.spaces() {
            lock_ids.insert(space.id.clone());
        }
    }
    let log = crate::journal::file_log(layout, &workspace.config().journal, None);
    let mut space_locks = Vec::with_capacity(lock_ids.len());
    for id in &lock_ids {
        space_locks.push(lock_space(&log, id, timeout_ms)?);
    }
    // Re-check destination state under lock (including marker-only spaces, D240) so a concurrent
    // rotation or store creation cannot slip between pre-flight checks and placement.
    for id in ids.iter().map(|(id, _)| id).chain(marker_only_ids.iter()) {
        let dir = layout.space_state_dir(id);
        if let Some(present) = occupied(&dir) {
            return Err(refusal(
                codes::STORE_RESTORE_NOT_EMPTY,
                format!("{} already exists", present.display()),
                "A workspace restore writes only into a workspace that holds none of what it restores: restore into a new workspace, or move state/ aside (keep state/keys/ and each memory.keys).",
            ));
        }
    }
    // A key file removed since the pre-flight check would leave memory unreadable.
    for (dir, space) in &with_memory {
        refuse_memory_without_keys(true, dir, space)?;
    }
    if let Some(present) = log
        .closed_segments()
        .map_err(|e| io_error(&layout.journal_segments_dir(), e))?
        .first()
    {
        return Err(refusal(
            codes::STORE_RESTORE_NOT_EMPTY,
            format!("{} already exists", present.path.display()),
            "A workspace restore writes only into a workspace that holds none of what it restores: restore into a new workspace, or move state/ aside (keep state/keys/ and each memory.keys).",
        ));
    }
    // Remove any stale derived event indexes left beside restored spaces before placing the
    // restored files, under the held space projection locks (#3298).
    for (id, _) in &ids {
        let dir = layout.space_state_dir(id);
        for name in [
            "events.idx",
            "events.vis.sqlite3",
            "events.vis.sqlite3-journal",
            "events.vis.sqlite3-wal",
            "events.vis.sqlite3-shm",
        ] {
            let _ = fs::remove_file(dir.join(name));
        }
    }
    let bytes = place(&planned, &backup, &state, &state.join(".restore-staging"))?;
    // Merged before the checks, which read the journal, so they see the restored entries.
    let previous = if journal {
        match merge_journal(workspace) {
            Ok(previous) => Some(previous),
            Err(error) => {
                undo(&planned);
                return Err(error);
            }
        }
    } else {
        None
    };
    // Past this point a failure removes what was put in place and puts the journal back under the
    // still-held locks, so no concurrent append can be overwritten by rollback.
    let mut checked = Vec::new();
    let mut warnings = Vec::new();
    for (id, index_retired) in &ids {
        if !layout
            .space_state_dir(id)
            .join("store")
            .join("store.sqlite3")
            .is_file()
        {
            continue;
        }
        // A backup taken before the collapse to one version (D259) is restored as it was taken:
        // its stores open again only after `umbel workspace migrate`, which this restore names.
        if let Err(umbel_store::StoreError::MigrationRequired(what)) =
            umbel_store_embedded::collapse::check_collapsed(
                &layout.space_state_dir(id),
                std::time::Duration::from_millis(workspace.config().store.lock_timeout_ms),
            )
        {
            warnings.push(Warning::new(
                crate::workspace::codes::WORKSPACE_MIGRATION_REQUIRED,
                format!(
                    "space `{id}`: {what}, which this umbel no longer reads; its stores were restored without their check. Run `umbel workspace migrate backup=<dir>` to move the workspace to the versions this umbel reads"
                ),
            ));
            checked.push(json!({
                "space": id.as_str(),
                "indexRetired": index_retired,
                "migrationRequired": true,
                "checks": [],
            }));
            continue;
        }
        let checks = match stores
            .space(id.as_str())
            .map_err(|error| command_error(&error))
            .and_then(|_| super::store_check::run(workspace, stores, id.as_str(), now_ms, loaded))
        {
            Ok(checks) => checks,
            Err(error) => {
                undo(&planned);
                if let Some(previous) = previous {
                    unmerge_journal_locked(workspace, previous);
                }
                return Err(error);
            }
        };
        let keys = layout.space_state_dir(id).join("store").join(KEYS_FILE);
        let memory = layout
            .space_state_dir(id)
            .join("store")
            .join(umbel_store_embedded::MEMORY_FILE)
            .is_file();
        let data = json!({
            "space": id.as_str(),
            "memoryKeys": memory_keys(memory, &keys),
            "indexRetired": index_retired,
            "healthy": checks.iter().all(|check| check.status != CheckStatus::Fail),
            "checks": checks,
        });
        warnings.extend(restore_warnings(&data, id.as_str()));
        checked.push(data);
    }
    drop(space_locks);
    drop(lock);
    let config = digest(&layout.config_file())?.0;
    if manifest["config"]["sha256"].as_str() != Some(config.as_str()) {
        warnings.push(Warning::new(
            codes::WORKSPACE_RESTORE_CONFIG_CHANGED,
            "umbel.toml is not the configuration the backup was taken under: check its spaces, access and plugins against the one that was",
        ));
    }
    let missing: Vec<String> = manifest["keys"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|key| key["path"].as_str())
        .filter(|key| plain_relative(key) && key.starts_with("state/"))
        .filter(|key| !root.join(key).is_file())
        .map(str::to_owned)
        .collect();
    Ok(json!({
        "path": path,
        "files": planned.len(),
        "bytes": bytes,
        "spaces": checked,
        "keysMissing": missing,
        "warnings": warnings.iter().map(|w| json!({"code": w.code, "message": w.message})).collect::<Vec<_>>(),
    }))
}

pub(super) fn now_text(context: &CommandContext) -> String {
    chrono::DateTime::from_timestamp_millis(context.clock().now())
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn path_of(input: &Value, what: &str) -> Result<String, CommandError> {
    input
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            refusal(
                afd::error_codes::VALIDATION_ERROR,
                "path is required".to_owned(),
                what,
            )
        })
}

struct Backup {
    workspace: Arc<Workspace>,
    stores: Hub,
}

#[async_trait]
impl CommandHandler for Backup {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(refused) = super::operator_only(&self.workspace, &context, "workspace-backup") {
            return failure(refused);
        }
        let path = match path_of(&input, "Name a new directory inside the workspace.") {
            Ok(path) => path,
            Err(error) => return failure(error),
        };
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        let now = now_text(&context);
        match blocking(move || backup(&workspace, &stores, &path, &now)).await {
            Ok(data) => {
                let options = ResultOptions {
                    warnings: Some(warnings(&data)),
                    ..ResultOptions::default()
                };
                success_with(data, options)
            }
            Err(error) => failure(error),
        }
    }
}

struct Restore {
    workspace: Arc<Workspace>,
    stores: Hub,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
}

#[async_trait]
impl CommandHandler for Restore {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(refused) = super::operator_only(&self.workspace, &context, "workspace-restore")
        {
            return failure(refused);
        }
        let path = match path_of(&input, "Name the directory workspace-backup wrote.") {
            Ok(path) => path,
            Err(error) => return failure(error),
        };
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        let loaded = self.loaded.get().cloned();
        let now = context.clock().now();
        match blocking(move || restore(&workspace, &stores, &path, now, loaded.as_deref())).await {
            Ok(mut data) => {
                let warnings: Vec<Warning> = data["warnings"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|w| {
                        Warning::new(
                            w["code"].as_str().unwrap_or_default(),
                            w["message"].as_str().unwrap_or_default(),
                        )
                    })
                    .collect();
                if let Some(map) = data.as_object_mut() {
                    map.remove("warnings");
                }
                let options = ResultOptions {
                    warnings: (!warnings.is_empty()).then_some(warnings),
                    ..ResultOptions::default()
                };
                success_with(data, options)
            }
            Err(error) => failure(error),
        }
    }
}

/// `workspace-backup`.
pub(crate) fn workspace_backup(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "workspace-backup",
        "Copy everything the host keeps in state/ but its key files into a new directory inside the workspace: the journal, events and cursors as one cut, the shared and usage stores, and every space's stores, with a manifest that names each file's kind and SHA-256 and each key file left out",
        vec![],
        Backup { workspace, stores },
    )
    .with_category("workspace")
    .with_returns(returns_object(
        "path, files, bytes, spaces, memory, keysExcluded, undeclared and manifest",
    ))
    .as_mutation()
    .with_expose(super::cli_only());
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "minLength": 1,
                    "description": "A new directory inside the workspace, outside state/; it must not exist"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}

/// `workspace-restore`.
pub(crate) fn workspace_restore(
    workspace: Arc<Workspace>,
    stores: Hub,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "workspace-restore",
        "Put a workspace-backup directory back into a workspace that holds none of its files, checking every file's SHA-256, then check each space's stores; key files are never in a backup and stay where they are kept",
        vec![],
        Restore {
            workspace,
            stores,
            loaded,
        },
    )
    .with_category("workspace")
    .with_returns(returns_object(
        "path, files, bytes, spaces (each with its checks) and keysMissing",
    ))
    .as_mutation()
    .with_expose(super::cli_only());
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "minLength": 1,
                    "description": "The directory workspace-backup wrote, inside the workspace and outside state/"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_file_under_state_has_its_kind_or_is_left_out() {
        for (path, kind) in [
            ("journal.jsonl", Some("journal")),
            ("projection.pending", Some("pending")),
            ("spaces/main/events.jsonl", Some("events")),
            ("spaces/main/cursors/abc.json", Some("cursors")),
            ("shared/person.sqlite3", Some("shared")),
            ("usage/usage.sqlite3", Some("usage")),
            ("spaces/main/records/eval.json", Some("state")),
            ("spaces/main/move.json", Some("state")),
            ("spaces/main/frozen.json", Some("state")),
            ("spaces/main/move.lock", None),
            ("spaces/main/handle.lock", None),
            ("lock", None),
            ("keys/http.token", None),
            ("spaces/main/events.idx", None),
            ("spaces/main/events.vis.sqlite3", None),
            ("spaces/main/store/store.sqlite3", None),
            ("spaces/main/store/memory.keys", None),
            ("spaces/main/index/v2/meta.json", None),
            ("shared/person.sqlite3-wal", None),
            ("shared/person.sqlite3.v1.pre-migration", None),
            (".restore-staging/0", None),
        ] {
            assert_eq!(kind_of(Path::new(path)), kind, "{path}");
        }
    }

    #[test]
    fn workspace_backup_refuses_transitioning_move_json_with_retryable_space_moving() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        )
        .expect("write umbel.toml");
        let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
        let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
        let space_dir = ws
            .layout()
            .space_state_dir(&SpaceId::parse("main").unwrap());
        fs::create_dir_all(&space_dir).expect("mkdir space");
        fs::write(
            space_dir.join("move.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "state": "copying",
                "moveId": "mv-bk-1",
                "storeId": "mv:mv-bk-1:aaaa",
                "moveRecord": "{}"
            }))
            .unwrap(),
        )
        .expect("write copying move.json");

        let err = backup(&ws, &stores, "backups/b1", "2026-12-01T00:00:00.000Z")
            .expect_err("workspace-backup must refuse transitioning move.json");
        assert_eq!(err.code, codes::SPACE_MOVING);
        assert_eq!(err.retryable, Some(true));
        assert!(!dir.path().join("backups/b1").exists());
    }

    #[test]
    fn workspace_backup_copies_retired_move_json_without_opening_store() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        )
        .expect("write umbel.toml");
        let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
        let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
        let space_dir = ws
            .layout()
            .space_state_dir(&SpaceId::parse("main").unwrap());
        fs::create_dir_all(&space_dir).expect("mkdir space");
        fs::write(
            space_dir.join("move.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "state": "retired",
                "moveId": "mv-bk-2",
                "targetBackend": "pg1",
                "retiredAt": "2026-12-01T00:01:00.000Z",
                "aborted": false
            }))
            .unwrap(),
        )
        .expect("write retired move.json");

        let res = backup(&ws, &stores, "backups/b2", "2026-12-01T00:02:00.000Z")
            .expect("workspace-backup must copy retired move.json cleanly");
        assert!(
            dir.path()
                .join("backups/b2/state/spaces/main/move.json")
                .is_file()
        );
        assert_eq!(res["spaces"], json!([]));
    }
}
