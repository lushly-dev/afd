//! Strict allow-list source inventory and verified-only cleanup for `store-move --state`
//! (phase 6 specification, section 6.4).
//!
//! Every file under `state/` that `store-move --state` will unlink is explicitly inventoried and
//! allow-listed BEFORE any data is copied or deleted. Symlinks, undeclared space directories,
//! unrecognized files (such as a `files` keyring under `state/keys/keyring/` or SQLite backups),
//! and unexpected subdirectories fail closed so cleanup can NEVER destroy unmigrated data.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read as _;
use std::path::Path;

use sha2::{Digest as _, Sha256};
use umbel_store::StoreError;
use umbel_store_postgres::{
    recover_staged_unlinks_in_dir, safe_rmdir_if_empty_in_dir, safe_unlink_verified_in_dir,
};

use crate::backends::state::HOST_KEY_NAMES;
use crate::workspace::Layout;

/// Exact set of relative paths under `state/` verified for removal during `store-move --state`,
/// split into non-key files (removed first) and `state/keys/*` files (removed LAST per 6.4).
#[derive(Debug, Clone, Default)]
pub(crate) struct VerifiedInventory {
    /// Non-key regular files relative to `state/` (sorted).
    pub(crate) non_key_files: Vec<String>,
    /// Key regular files under `state/keys/` relative to `state/` (sorted, unlinked LAST).
    pub(crate) key_files: Vec<String>,
}

/// Active `BEGIN IMMEDIATE` write freezes held over the five embedded SQLite state databases for
/// the full export, verification, and (on Unix) verified-inode unlink lifecycle.
#[cfg(feature = "auth")]
pub(crate) struct FrozenSqliteStores {
    pub(crate) nonces: Option<umbel_store_embedded::state::SqliteWriteFreeze>,
    pub(crate) limits: Option<umbel_store_embedded::state::SqliteWriteFreeze>,
    pub(crate) person: Option<umbel_store_embedded::state::SqliteWriteFreeze>,
    pub(crate) tasks: Option<umbel_store_embedded::state::SqliteWriteFreeze>,
    pub(crate) usage: Option<umbel_store_embedded::state::SqliteWriteFreeze>,
}

#[cfg(feature = "auth")]
impl FrozenSqliteStores {
    pub(crate) fn verify_identities_and_absences(&self, layout: &Layout) -> Result<(), StoreError> {
        let state_dir = layout.state_dir();
        for (freeze, path) in [
            (&self.nonces, layout.nonces_store()),
            (&self.limits, layout.limits_store()),
            (&self.person, layout.person_store()),
            (&self.tasks, layout.tasks_store()),
            (&self.usage, layout.usage_store()),
        ] {
            match freeze {
                Some(f) => f
                    .verify_path_identity(&state_dir)
                    .map_err(|e| StoreError::Invalid(e.to_string()))?,
                None if path.symlink_metadata().is_ok() => return Err(StoreError::Busy),
                None => {}
            }
        }
        Ok(())
    }

    #[cfg(any(unix, windows))]
    pub(crate) fn verified_inodes(&self) -> BTreeMap<String, (i128, i128)> {
        [
            &self.nonces,
            &self.limits,
            &self.person,
            &self.tasks,
            &self.usage,
        ]
        .into_iter()
        .flatten()
        .map(|f| (f.rel_path(), f.verified_inode()))
        .collect()
    }
}

const KNOWN_SHARED_FILES: &[&str] = &[
    "nonces.sqlite3",
    "nonces.sqlite3-wal",
    "nonces.sqlite3-shm",
    "nonces.sqlite3-journal",
    "limits.sqlite3",
    "limits.sqlite3-wal",
    "limits.sqlite3-shm",
    "limits.sqlite3-journal",
    "person.sqlite3",
    "person.sqlite3-wal",
    "person.sqlite3-shm",
    "person.sqlite3-journal",
    "tasks.sqlite3",
    "tasks.sqlite3-wal",
    "tasks.sqlite3-shm",
    "tasks.sqlite3-journal",
];

const KNOWN_USAGE_FILES: &[&str] = &[
    "usage.sqlite3",
    "usage.sqlite3-wal",
    "usage.sqlite3-shm",
    "usage.sqlite3-journal",
];

const KNOWN_SPACE_FILES: &[&str] = &[
    "events.jsonl",
    "events.idx",
    "events.vis.sqlite3",
    "events.vis.sqlite3-journal",
    "events.vis.sqlite3-wal",
    "events.vis.sqlite3-shm",
    "projection.pending",
    "projection.lock",
    "moved.json",
];

fn reject_symlink(path: &Path, rel: &str) -> Result<Option<fs::Metadata>, StoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(StoreError::Invalid(format!(
                    "refusing to migrate or delete symlink `{rel}`; remove or replace it before running `store-move --state`"
                )));
            }
            Ok(Some(meta))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StoreError::Io(format!("stat {rel}: {e}"))),
    }
}

fn is_valid_cursor_filename(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    stem.len() == 64
        && stem
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn is_valid_journal_segment_filename(name: &str) -> bool {
    umbel_store_embedded::state::events::parse_segment_name(name).is_some()
}

fn sqlite_sidecar_base(name: &str) -> Option<&str> {
    for suffix in ["-wal", "-shm", "-journal"] {
        if let Some(base) = name.strip_suffix(suffix)
            && base.ends_with(".sqlite3")
        {
            return Some(base);
        }
    }
    None
}

fn is_sqlite_or_lock_path(rel: &str) -> bool {
    rel.ends_with(".sqlite3")
        || rel.ends_with(".sqlite3-wal")
        || rel.ends_with(".sqlite3-shm")
        || rel.ends_with(".sqlite3-journal")
        || rel.ends_with("/projection.lock")
}

/// Stream-hash a regular file in fixed 64 KiB chunks so large unsegmented `events.jsonl` or
/// `journal.jsonl` files never load completely into memory during cutover or cleanup resumption.
/// Returns `(sha256, unix_inode)` where `unix_inode` is `(st_dev, st_ino)` captured from the same
/// opened descriptor that was hashed.
fn hash_file_streaming(
    path: &Path,
    label: &str,
) -> Result<(String, Option<(i128, i128)>), StoreError> {
    let mut file = fs::File::open(path)
        .map_err(|e| StoreError::Io(format!("open {label} for digest: {e}")))?;
    #[cfg(unix)]
    let inode = {
        use std::os::unix::fs::MetadataExt as _;
        let meta = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("stat {label} for digest: {e}")))?;
        Some((i128::from(meta.dev()), i128::from(meta.ino())))
    };
    #[cfg(windows)]
    let inode = {
        Some(
            umbel_windows::file_id::file_identity(&file)
                .map_err(|e| StoreError::Io(format!("file_id {label} for digest: {e}")))?,
        )
    };
    #[cfg(not(any(unix, windows)))]
    let inode = None;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| StoreError::Io(format!("read {label} for digest: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    Ok((format!("sha256:{hex}"), inode))
}

/// Verify that `state/`, `state/shared/`, `state/usage/`, and every SQLite store file (plus any
/// WAL/SHM/journal sidecar) are regular directories/files and NOT symlinks BEFORE opening SQLite
/// write freezes (`BEGIN IMMEDIATE`), so a symlinked directory or file can never direct a writer
/// lock onto an external database outside the workspace.
#[cfg(feature = "auth")]
pub(crate) fn validate_sqlite_freeze_paths_nofollow(layout: &Layout) -> Result<(), StoreError> {
    let state_dir = layout.state_dir();
    if let Some(meta) = reject_symlink(&state_dir, "state")?
        && !meta.is_dir()
    {
        return Err(StoreError::Invalid(
            "unexpected non-directory `state` cannot be migrated by `store-move --state`"
                .to_owned(),
        ));
    }
    for (subdir, files) in [("shared", KNOWN_SHARED_FILES), ("usage", KNOWN_USAGE_FILES)] {
        let dir = state_dir.join(subdir);
        let Some(meta) = reject_symlink(&dir, &format!("state/{subdir}"))? else {
            continue;
        };
        if !meta.is_dir() {
            return Err(StoreError::Invalid(format!(
                "unexpected non-directory `state/{subdir}`"
            )));
        }
        for name in files {
            let p = dir.join(name);
            if let Some(fm) = reject_symlink(&p, &format!("state/{subdir}/{name}"))?
                && !fm.is_file()
            {
                return Err(StoreError::Invalid(format!(
                    "unexpected non-file `state/{subdir}/{name}`"
                )));
            }
        }
    }
    Ok(())
}

/// Refuse `store-move --state` (both fresh reservation and cleanup resumption) on builds compiled
/// without the `auth` feature whenever local `state/shared` or `state/usage` SQLite stores exist,
/// because a non-`auth` build cannot migrate or verify surviving SQLite state databases.
#[cfg(not(feature = "auth"))]
pub(crate) fn refuse_unverifiable_sqlite_without_auth(
    state_dir: &Path,
    verified_non_key_files: Option<&[String]>,
) -> Result<(), StoreError> {
    for dir in ["shared", "usage"] {
        if state_dir.join(dir).symlink_metadata().is_ok() {
            return Err(StoreError::Invalid(format!(
                "local state/{dir} exists, but this umbel build lacks the `auth` feature required to migrate or verify SQLite state stores; refusing to reserve or delete unverified local state"
            )));
        }
    }
    if let Some(files) = verified_non_key_files {
        for rel in files {
            if (rel.starts_with("shared/") || rel.starts_with("usage/"))
                && state_dir.join(rel).symlink_metadata().is_ok()
            {
                return Err(StoreError::Invalid(format!(
                    "surviving SQLite state file `state/{rel}` cannot be verified without the `auth` feature; refusing to delete local state"
                )));
            }
        }
    }
    Ok(())
}

/// Compute canonical SHA-256 digests (and Unix `(st_dev, st_ino)` identities) for every verified
/// flat source file (journal, closed segments, event streams/indexes, cursors, pending markers,
/// keys) so cleanup and cleanup-phase resumption prove no file changed or was replaced before unlink.
#[allow(clippy::type_complexity)]
pub(crate) fn hash_verified_source_files(
    state_dir: &Path,
    non_key_files: &[String],
    key_files: &[String],
) -> Result<(BTreeMap<String, String>, BTreeMap<String, (i128, i128)>), StoreError> {
    let mut out = BTreeMap::new();
    let mut inodes = BTreeMap::new();
    for rel in non_key_files.iter().chain(key_files.iter()) {
        if is_sqlite_or_lock_path(rel) {
            continue;
        }
        let path = state_dir.join(rel);
        let (digest, inode) = hash_file_streaming(&path, &format!("state/{rel}"))?;
        out.insert(rel.clone(), digest);
        if let Some(ino) = inode {
            inodes.insert(rel.clone(), ino);
        }
    }
    Ok((out, inodes))
}

/// Verify that every surviving source file in `expected` still has the exact SHA-256 recorded in
/// the verified receipt before unlinking anything on cleanup-phase resumption, returning the
/// verified Unix `(st_dev, st_ino)` of each surviving file.
pub(crate) fn verify_surviving_source_files(
    state_dir: &Path,
    expected: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, (i128, i128)>, StoreError> {
    let mut inodes = BTreeMap::new();
    for (rel, want) in expected {
        let path = state_dir.join(rel);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(StoreError::Invalid(format!(
                        "surviving source path `state/{rel}` is no longer a regular file"
                    )));
                }
                let (got, inode) = hash_file_streaming(&path, &format!("surviving state/{rel}"))?;
                if &got != want {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "surviving local file `state/{rel}` changed after verification ({got} != {want}); refusing to delete modified local state"
                        )),
                    });
                }
                if let Some(ino) = inode {
                    inodes.insert(rel.clone(), ino);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StoreError::Io(format!("stat surviving state/{rel}: {e}"))),
        }
    }
    Ok(inodes)
}

/// Refuse when `state/journal.ahead.jsonl` exists (regular file or symlink), before any
/// migration copy or resumed cleanup deletes verified local state.
pub(crate) fn reject_journal_ahead(layout: &Layout) -> Result<(), StoreError> {
    if reject_symlink(&layout.journal_ahead_file(), "state/journal.ahead.jsonl")?.is_some() {
        return Err(StoreError::Invalid(
            "state/journal.ahead.jsonl exists (embedder journal policies are not supported in shared mode); settle and remove it before running `store-move --state`"
                .to_owned(),
        ));
    }
    Ok(())
}

/// Inventory EVERY removable file under `<workspace>/state/` before copying anything, refusing
/// symlinks, `journal.ahead.jsonl`, undeclared spaces, and any unrecognized file or directory.
pub(crate) fn inventory_local_state(
    layout: &Layout,
    declared_spaces: &[String],
) -> Result<VerifiedInventory, StoreError> {
    let state_dir = layout.state_dir();
    let Some(state_meta) = reject_symlink(&state_dir, "state")? else {
        return Ok(VerifiedInventory::default());
    };
    if !state_meta.is_dir() {
        return Err(StoreError::Invalid(
            "workspace `state` path is not a directory".to_owned(),
        ));
    }
    reject_journal_ahead(layout)?;

    let mut non_key = BTreeSet::new();
    let mut key_files = BTreeSet::new();

    // 1. Enumerate EVERY top-level entry of `state/` without following symlinks so no unexpected
    //    file, directory, or symlink can slip past the allow-list (section 6.4).
    for entry in
        fs::read_dir(&state_dir).map_err(|e| StoreError::Io(format!("read state/: {e}")))?
    {
        let entry = entry.map_err(|e| StoreError::Io(format!("read state/: {e}")))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = format!("state/{name}");
        let meta = reject_symlink(&entry.path(), &rel)?
            .ok_or_else(|| StoreError::Io(format!("vanished {rel}")))?;
        match name.as_str() {
            "journal.ahead.jsonl" => {
                return Err(StoreError::Invalid(
                    "state/journal.ahead.jsonl exists (embedder journal policies are not supported in shared mode); settle and remove it before running `store-move --state`"
                        .to_owned(),
                ));
            }
            "journal.jsonl" | "projection.pending" | "moved.json" => {
                if !meta.is_file() {
                    return Err(StoreError::Invalid(format!(
                        "unexpected non-file `{rel}` cannot be migrated by `store-move --state`"
                    )));
                }
                non_key.insert(name);
            }
            "lock" | ".gitignore" | "state-move.json" => {
                if !meta.is_file() {
                    return Err(StoreError::Invalid(format!(
                        "unexpected non-file `{rel}` cannot be migrated by `store-move --state`"
                    )));
                }
            }
            "cache" | "locks" => {
                if !meta.is_dir() {
                    return Err(StoreError::Invalid(format!(
                        "unexpected non-directory `{rel}` cannot be migrated by `store-move --state`"
                    )));
                }
            }
            "shared" | "usage" | "journal" | "spaces" | "keys" => {
                if !meta.is_dir() {
                    return Err(StoreError::Invalid(format!(
                        "unexpected non-directory `{rel}` cannot be migrated by `store-move --state`"
                    )));
                }
            }
            _ => {
                return Err(StoreError::Invalid(format!(
                    "unaccounted-for entry `{rel}` cannot be migrated by `store-move --state`; move or remove it first"
                )));
            }
        }
    }

    // 2. `state/shared/` — allow-list only the four SQLite stores and their journal/WAL siblings.
    inventory_flat_allowlist(
        &state_dir.join("shared"),
        "shared",
        KNOWN_SHARED_FILES,
        &mut non_key,
    )?;

    // 3. `state/usage/` — allow-list only `usage.sqlite3` and its journal/WAL siblings.
    inventory_flat_allowlist(
        &state_dir.join("usage"),
        "usage",
        KNOWN_USAGE_FILES,
        &mut non_key,
    )?;

    // 4. `state/journal/` — allow-list only regular closed segment files.
    let journal_dir = state_dir.join("journal");
    if let Some(meta) = reject_symlink(&journal_dir, "state/journal")? {
        if !meta.is_dir() {
            return Err(StoreError::Invalid(
                "unexpected non-directory `state/journal`".to_owned(),
            ));
        }
        for entry in fs::read_dir(&journal_dir)
            .map_err(|e| StoreError::Io(format!("read state/journal: {e}")))?
        {
            let entry = entry.map_err(|e| StoreError::Io(format!("read state/journal: {e}")))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = format!("journal/{name}");
            let em = reject_symlink(&entry.path(), &format!("state/{rel}"))?
                .ok_or_else(|| StoreError::Io(format!("vanished state/{rel}")))?;
            if !em.is_file() || !is_valid_journal_segment_filename(&name) {
                return Err(StoreError::Invalid(format!(
                    "unaccounted-for entry `state/{rel}` inside state/journal/ cannot be migrated by `store-move --state`; move or remove it first"
                )));
            }
            non_key.insert(rel);
        }
    }

    // 5. `state/spaces/` — ONLY declared spaces, strictly allow-listed files/subdirs, zero symlinks.
    let declared: BTreeSet<&str> = declared_spaces.iter().map(String::as_str).collect();
    let spaces_dir = layout.space_states_dir();
    if let Some(meta) = reject_symlink(&spaces_dir, "state/spaces")? {
        if !meta.is_dir() {
            return Err(StoreError::Invalid(
                "unexpected non-directory `state/spaces`".to_owned(),
            ));
        }
        let mut undeclared = Vec::new();
        for entry in fs::read_dir(&spaces_dir)
            .map_err(|e| StoreError::Io(format!("read state/spaces: {e}")))?
        {
            let entry = entry.map_err(|e| StoreError::Io(format!("read state/spaces: {e}")))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let sp_rel = format!("state/spaces/{name}");
            let sp_meta = reject_symlink(&entry.path(), &sp_rel)?
                .ok_or_else(|| StoreError::Io(format!("vanished {sp_rel}")))?;
            if !declared.contains(name.as_str()) {
                undeclared.push(sp_rel);
                continue;
            }
            if !sp_meta.is_dir() {
                return Err(StoreError::Invalid(format!(
                    "unexpected non-directory `{sp_rel}`"
                )));
            }
            for sp_entry in fs::read_dir(entry.path())
                .map_err(|e| StoreError::Io(format!("read {sp_rel}: {e}")))?
            {
                let sp_entry =
                    sp_entry.map_err(|e| StoreError::Io(format!("read {sp_rel}: {e}")))?;
                let child = sp_entry.file_name().to_string_lossy().into_owned();
                let child_rel = format!("spaces/{name}/{child}");
                let cm = reject_symlink(&sp_entry.path(), &format!("state/{child_rel}"))?
                    .ok_or_else(|| StoreError::Io(format!("vanished state/{child_rel}")))?;
                if child == "cursors" {
                    if !cm.is_dir() {
                        return Err(StoreError::Invalid(format!(
                            "unexpected non-directory `state/{child_rel}`"
                        )));
                    }
                    for c_entry in fs::read_dir(sp_entry.path())
                        .map_err(|e| StoreError::Io(format!("read state/{child_rel}: {e}")))?
                    {
                        let c_entry = c_entry
                            .map_err(|e| StoreError::Io(format!("read state/{child_rel}: {e}")))?;
                        let cname = c_entry.file_name().to_string_lossy().into_owned();
                        let crel = format!("{child_rel}/{cname}");
                        let cmeta = reject_symlink(&c_entry.path(), &format!("state/{crel}"))?
                            .ok_or_else(|| StoreError::Io(format!("vanished state/{crel}")))?;
                        if !cmeta.is_file() || !is_valid_cursor_filename(&cname) {
                            return Err(StoreError::Invalid(format!(
                                "unaccounted-for file `state/{crel}` in cursors directory cannot be migrated; move or remove it first"
                            )));
                        }
                        non_key.insert(crel);
                    }
                } else if child == "pending" {
                    if !cm.is_dir() {
                        return Err(StoreError::Invalid(format!(
                            "unexpected non-directory `state/{child_rel}`"
                        )));
                    }
                    for p_entry in fs::read_dir(sp_entry.path())
                        .map_err(|e| StoreError::Io(format!("read state/{child_rel}: {e}")))?
                    {
                        let p_entry = p_entry
                            .map_err(|e| StoreError::Io(format!("read state/{child_rel}: {e}")))?;
                        let pname = p_entry.file_name().to_string_lossy().into_owned();
                        let prel = format!("{child_rel}/{pname}");
                        let pmeta = reject_symlink(&p_entry.path(), &format!("state/{prel}"))?
                            .ok_or_else(|| StoreError::Io(format!("vanished state/{prel}")))?;
                        if !pmeta.is_file()
                            || umbel_store_embedded::state::events::parse_pending_name(&pname)
                                .is_none()
                        {
                            return Err(StoreError::Invalid(format!(
                                "unaccounted-for entry `state/{prel}` in pending directory; move or remove it first"
                            )));
                        }
                        non_key.insert(prel);
                    }
                } else if KNOWN_SPACE_FILES.contains(&child.as_str()) {
                    if !cm.is_file() {
                        return Err(StoreError::Invalid(format!(
                            "unexpected non-file `state/{child_rel}`"
                        )));
                    }
                    if let Some(base) = sqlite_sidecar_base(&child)
                        && !entry.path().join(base).is_file()
                    {
                        return Err(StoreError::Invalid(format!(
                            "orphan SQLite sidecar `state/{child_rel}` exists without `state/spaces/{name}/{base}`; recover or remove it before running `store-move --state`"
                        )));
                    }
                    non_key.insert(child_rel);
                } else {
                    return Err(StoreError::Invalid(format!(
                        "unaccounted-for local file or directory `state/{child_rel}` cannot be migrated by `store-move --state`; move or remove it first"
                    )));
                }
            }
        }
        if !undeclared.is_empty() {
            undeclared.sort();
            return Err(StoreError::Invalid(format!(
                "undeclared space state directories found under state/spaces/: {}; re-declare them in umbel.toml or archive and remove them before running `store-move --state` so their event history and cursors are not lost",
                undeclared.join(", ")
            )));
        }
    }

    // 6. `state/keys/` — allow-list ONLY the six host keys (`<name>.key`) plus `http.token`
    //    (refusing e.g. `state/keys/keyring/` files keyring or unknown keys).
    let keys_dir = layout.keys_dir();
    if let Some(meta) = reject_symlink(&keys_dir, "state/keys")? {
        if !meta.is_dir() {
            return Err(StoreError::Invalid(
                "unexpected non-directory `state/keys`".to_owned(),
            ));
        }
        let mut allowed_keys: BTreeSet<String> =
            HOST_KEY_NAMES.iter().map(|n| format!("{n}.key")).collect();
        allowed_keys.insert("http.token".to_owned());
        for entry in
            fs::read_dir(&keys_dir).map_err(|e| StoreError::Io(format!("read state/keys: {e}")))?
        {
            let entry = entry.map_err(|e| StoreError::Io(format!("read state/keys: {e}")))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = format!("keys/{name}");
            let km = reject_symlink(&entry.path(), &format!("state/{rel}"))?
                .ok_or_else(|| StoreError::Io(format!("vanished state/{rel}")))?;
            if !km.is_file() || !allowed_keys.contains(&name) {
                return Err(StoreError::Invalid(format!(
                    "unaccounted-for entry `state/{rel}` inside state/keys/ cannot be migrated by `store-move --state`; move or remove it first"
                )));
            }
            key_files.insert(rel);
        }
    }

    Ok(VerifiedInventory {
        non_key_files: non_key.into_iter().collect(),
        key_files: key_files.into_iter().collect(),
    })
}

fn inventory_flat_allowlist(
    dir: &Path,
    subdir: &str,
    allowed: &[&str],
    out: &mut BTreeSet<String>,
) -> Result<(), StoreError> {
    let Some(meta) = reject_symlink(dir, &format!("state/{subdir}"))? else {
        return Ok(());
    };
    if !meta.is_dir() {
        return Err(StoreError::Invalid(format!(
            "unexpected non-directory `state/{subdir}`"
        )));
    }
    let mut seen_names = BTreeSet::new();
    for entry in
        fs::read_dir(dir).map_err(|e| StoreError::Io(format!("read state/{subdir}: {e}")))?
    {
        let entry = entry.map_err(|e| StoreError::Io(format!("read state/{subdir}: {e}")))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = format!("{subdir}/{name}");
        let em = reject_symlink(&entry.path(), &format!("state/{rel}"))?
            .ok_or_else(|| StoreError::Io(format!("vanished state/{rel}")))?;
        if !em.is_file() || !allowed.contains(&name.as_str()) {
            return Err(StoreError::Invalid(format!(
                "unaccounted-for entry `state/{rel}` cannot be migrated by `store-move --state`; move or remove it first"
            )));
        }
        seen_names.insert(name);
    }
    for name in &seen_names {
        if let Some(base) = sqlite_sidecar_base(name)
            && !seen_names.contains(base)
        {
            return Err(StoreError::Invalid(format!(
                "orphan SQLite sidecar `state/{subdir}/{name}` exists without `state/{subdir}/{base}`; recover or remove it before running `store-move --state`"
            )));
        }
        out.insert(format!("{subdir}/{name}"));
    }
    Ok(())
}

/// Capture OS file identities (`(st_dev, st_ino)` on Unix; `(volume_serial, 128-bit file_id)` on
/// Windows) and content+mtime proofs (`sha256:<hex>:<sec>:<nsec>`) for removable auxiliary files
/// (`events.vis.sqlite3` and `projection.lock`) so cleanup and crash recovery defeat Unix inode
/// reuse and NEVER delete a replacement file at those paths (B3).
#[cfg(any(unix, windows))]
#[allow(clippy::type_complexity)]
pub(crate) fn capture_auxiliary_file_identities(
    state_dir: &Path,
    non_key_files: &[String],
) -> Result<
    (
        BTreeMap<String, (i128, i128)>,
        BTreeMap<String, [String; 3]>,
    ),
    StoreError,
> {
    let mut inodes = BTreeMap::new();
    let mut persisted = BTreeMap::new();
    for rel in non_key_files {
        if !(rel.ends_with("/events.vis.sqlite3") || rel.ends_with("/projection.lock")) {
            continue;
        }
        let Some((id, proof)) =
            hash_regular_file_nofollow_with_identity(&state_dir.join(rel), rel)?
        else {
            continue;
        };
        inodes.insert(rel.clone(), id);
        persisted.insert(rel.clone(), [id.0.to_string(), id.1.to_string(), proof]);
    }
    Ok((inodes, persisted))
}

/// Recover any interrupted `.umbel-unlink-*` staging directories across the allow-listed state
/// subdirectories after the move receipt has been verified against PostgreSQL.
pub(crate) fn recover_staged_unlinks_for_receipt(
    layout: &Layout,
    declared_spaces: &[String],
    non_key_files: &[String],
    key_files: &[String],
    verified_cleanup_inodes: &BTreeMap<String, [String; 3]>,
) -> Result<bool, StoreError> {
    let mut parents = vec![
        String::new(),
        "shared".to_owned(),
        "usage".to_owned(),
        "journal".to_owned(),
        "keys".to_owned(),
    ];
    for space in declared_spaces {
        parents.push(format!("spaces/{space}"));
        parents.push(format!("spaces/{space}/cursors"));
        parents.push(format!("spaces/{space}/pending"));
    }
    let verified: BTreeSet<String> = non_key_files
        .iter()
        .chain(key_files.iter())
        .chain(verified_cleanup_inodes.keys())
        .cloned()
        .collect();
    recover_staged_unlinks_in_dir(&layout.state_dir(), &parents, &verified)
}

/// Delete ONLY the exact verified files from `non_key_files` first (plus WAL/SHM sidecars of
/// verified `.sqlite3` databases), then `key_files` LAST (section 6.4), using `O_NOFOLLOW`
/// directory-relative unlinks with exact Unix `(st_dev, st_ino)` verification (and pinned parent
/// directory handles on Windows) and empty-directory pruning (never `fs::remove_dir_all`).
#[cfg(all(feature = "auth", windows))]
pub(crate) fn delete_frozen_sqlite_stores_windows(
    layout: &Layout,
    frozen: FrozenSqliteStores,
    verified_non_key_files: &[String],
) -> Result<(), StoreError> {
    use umbel_store_postgres::state::{
        capture_windows_sqlite_snapshot, safe_unlink_verified_windows_sqlite_file,
    };

    let state_dir = layout.state_dir();
    let stores = [
        frozen.nonces,
        frozen.limits,
        frozen.person,
        frozen.tasks,
        frozen.usage,
    ];
    for slot in stores {
        let Some(freeze) = slot else {
            continue;
        };
        let rel = freeze.rel_path();
        if !verified_non_key_files.iter().any(|p| p == &rel) {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "refusing to unlink unverified SQLite store `{rel}` on Windows"
                )),
            });
        }
        freeze
            .prepare_clean_close_for_verified_delete()
            .map_err(super::state_abort::map_state)?;
        let snap = capture_windows_sqlite_snapshot(&state_dir, &rel, freeze.verified_inode())?;
        drop(freeze);
        safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)?;
    }
    Ok(())
}

/// Checkpoint each frozen SQLite store and switch it to `journal_mode = MEMORY` while still
/// holding SQLite's EXCLUSIVE lock on Unix, so old `-wal`/`-shm` sidecars are removed before the
/// database file is unlinked and `drop(sqlite_freezes)` performs zero path-based sidecar unlinks
/// on close (B3).
#[cfg(feature = "auth")]
pub(crate) fn lock_layout_sqlite_store(
    state_dir: &Path,
    path: &Path,
    timeout_ms: u64,
) -> Result<Option<umbel_store_embedded::state::SqliteWriteFreeze>, StoreError> {
    let rel = path.strip_prefix(state_dir).map_err(|_| {
        StoreError::Invalid(format!(
            "SQLite store path `{}` is outside state dir `{}`",
            path.display(),
            state_dir.display()
        ))
    })?;
    let mut comps = rel.components();
    let (Some(std::path::Component::Normal(sub)), Some(std::path::Component::Normal(file)), None) =
        (comps.next(), comps.next(), comps.next())
    else {
        return Err(StoreError::Invalid(format!(
            "unexpected SQLite store layout path `{}`",
            rel.display()
        )));
    };
    let (Some(subdir), Some(filename)) = (sub.to_str(), file.to_str()) else {
        return Err(StoreError::Invalid(format!(
            "non-UTF-8 SQLite store layout path `{}`",
            rel.display()
        )));
    };
    umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        state_dir, subdir, filename, timeout_ms,
    )
    .map_err(super::state_abort::map_state)
}

/// Capture exact OS file identities and content/metadata proofs for any surviving
/// `-wal`/`-shm`/`-journal` sidecars belonging to verified `.sqlite3` databases in `base_inodes`
/// still present at their verified identity, BEFORE unlinking any `.sqlite3` file (B3).
/// `-wal`, `-journal`, and non-frozen `-shm` sidecars are stream-hashed with `O_NOFOLLOW`; `-shm`
/// of actively frozen SQLite DBs (`frozen_bases`) uses stat-only metadata proof so POSIX `fcntl`
/// locks held by `SqliteWriteFreeze` are never disturbed. Re-verifies each base `.sqlite3` OS
/// identity after capturing each sidecar.
#[cfg(any(unix, windows))]
pub(crate) fn capture_verified_sqlite_sidecar_identities(
    state_dir: &Path,
    base_inodes: &BTreeMap<String, (i128, i128)>,
    frozen_bases: &BTreeMap<String, (i128, i128)>,
    verified_inodes: &mut BTreeMap<String, (i128, i128)>,
) -> Result<BTreeMap<String, [String; 3]>, StoreError> {
    let bases: Vec<(String, (i128, i128))> = base_inodes
        .iter()
        .filter(|(rel, _)| rel.ends_with(".sqlite3"))
        .map(|(rel, id)| (rel.clone(), *id))
        .collect();
    let mut persisted = BTreeMap::new();
    for (base, expected_base_id) in bases {
        let is_frozen = frozen_bases.contains_key(&base);
        for suffix in ["-wal", "-shm", "-journal"] {
            let sidecar_rel = format!("{base}{suffix}");
            let sidecar_path = state_dir.join(&sidecar_rel);
            let captured = if suffix == "-shm" && is_frozen {
                stat_regular_file_identity_and_meta(&sidecar_path, &sidecar_rel)?
            } else {
                hash_regular_file_nofollow_with_identity(&sidecar_path, &sidecar_rel)?
            };
            let Some((sidecar_id, proof)) = captured else {
                continue;
            };
            let Some((cur_base_id, _)) =
                stat_regular_file_identity_and_meta(&state_dir.join(&base), &base)?
            else {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "SQLite database `state/{base}` disappeared while capturing sidecar `{sidecar_rel}` identity"
                    )),
                });
            };
            if cur_base_id != expected_base_id {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "SQLite database `state/{base}` changed identity while capturing sidecar `{sidecar_rel}` identity"
                    )),
                });
            }
            verified_inodes.insert(sidecar_rel.clone(), sidecar_id);
            persisted.insert(
                sidecar_rel,
                [sidecar_id.0.to_string(), sidecar_id.1.to_string(), proof],
            );
        }
    }
    Ok(persisted)
}

#[cfg(any(unix, windows))]
fn is_valid_cleanup_proof(rel: &str, proof: &str) -> bool {
    let mut parts = proof.split(':');
    match parts.next() {
        Some("sha256") => {
            let (Some(hex), Some(sec), Some(nsec), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                return false;
            };
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                && sec.parse::<i128>().is_ok()
                && nsec.parse::<u32>().is_ok()
        }
        Some("meta") if rel.ends_with("-shm") => {
            let (Some(len), Some(sec), Some(nsec), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                return false;
            };
            len.parse::<u64>().is_ok() && sec.parse::<i128>().is_ok() && nsec.parse::<u32>().is_ok()
        }
        _ => false,
    }
}

/// Verify receipt-authenticated persisted cleanup files (`[dev_or_vol, ino_or_idx, proof]`) on
/// disk before unlinking them during crash recovery (B3). Live sidecars of surviving frozen SQLite
/// databases in `frozen_bases` are skipped here (their base was semantically verified and live
/// sidecars are refreshed directly). Every other surviving entry must match BOTH OS identity AND
/// content/metadata proof, failing closed with `Conflict` even under exact Unix inode reuse.
#[cfg(any(unix, windows))]
pub(crate) fn verify_surviving_cleanup_files(
    state_dir: &Path,
    persisted: &BTreeMap<String, [String; 3]>,
    verified_non_key_files: &[String],
    frozen_bases: &BTreeMap<String, (i128, i128)>,
) -> Result<BTreeMap<String, (i128, i128)>, StoreError> {
    let mut out = BTreeMap::new();
    for (rel, [dev_s, ino_s, proof]) in persisted {
        let is_aux = (rel.ends_with("/events.vis.sqlite3") || rel.ends_with("/projection.lock"))
            && verified_non_key_files.iter().any(|p| p == rel);
        let sidecar_base = sqlite_sidecar_base(rel);
        let is_sidecar =
            sidecar_base.is_some_and(|base| verified_non_key_files.iter().any(|p| p == base));
        if !is_aux && !is_sidecar {
            return Err(StoreError::Corrupt(format!(
                "state/state-move.json verifiedCleanupInodes contains unverified entry `{rel}`"
            )));
        }
        let want_dev: i128 = dev_s.parse().map_err(|_| {
            StoreError::Corrupt(format!(
                "state/state-move.json verifiedCleanupInodes entry `{rel}` has invalid device/volume id"
            ))
        })?;
        let want_ino: i128 = ino_s.parse().map_err(|_| {
            StoreError::Corrupt(format!(
                "state/state-move.json verifiedCleanupInodes entry `{rel}` has invalid inode/file index"
            ))
        })?;
        if !is_valid_cleanup_proof(rel, proof) {
            return Err(StoreError::Corrupt(format!(
                "state/state-move.json verifiedCleanupInodes entry `{rel}` has invalid proof"
            )));
        }
        if sidecar_base.is_some_and(|base| frozen_bases.contains_key(base)) {
            continue;
        }
        let path = state_dir.join(rel);
        let observed = if proof.starts_with("sha256:") {
            hash_regular_file_nofollow_with_identity(&path, rel)?
        } else {
            stat_regular_file_identity_and_meta(&path, rel)?
        };
        let Some((got_id, got_proof)) = observed else {
            continue;
        };
        if got_id != (want_dev, want_ino) || got_proof != *proof {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "surviving local cleanup file `state/{rel}` changed after verification; refusing to delete modified or replaced local state"
                )),
            });
        }
        out.insert(rel.clone(), got_id);
    }
    Ok(out)
}

#[cfg(any(unix, windows))]
fn format_mtime(meta: &fs::Metadata) -> (i128, u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        (
            i128::from(meta.mtime()),
            u32::try_from(meta.mtime_nsec()).unwrap_or(0),
        )
    }
    #[cfg(not(unix))]
    {
        match meta.modified() {
            Ok(t) => match t.duration_since(std::time::UNIX_EPOCH) {
                Ok(d) => (i128::from(d.as_secs()), d.subsec_nanos()),
                Err(e) => {
                    let d = e.duration();
                    (-i128::from(d.as_secs()), d.subsec_nanos())
                }
            },
            Err(_) => (0, 0),
        }
    }
}

#[cfg(any(unix, windows))]
type CleanupProof = ((i128, i128), String);

#[cfg(any(unix, windows))]
fn hash_regular_file_nofollow_with_identity(
    path: &Path,
    rel: &str,
) -> Result<Option<CleanupProof>, StoreError> {
    #[cfg(unix)]
    let (mut file, id, mtime) = {
        use rustix::fs::{CWD, Mode, OFlags, openat};
        use rustix::io::Errno;
        use std::os::unix::fs::MetadataExt as _;

        let fd = match openat(
            CWD,
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP) => {
                return Err(StoreError::Invalid(format!(
                    "state path `state/{rel}` is a symlink or non-regular file"
                )));
            }
            Err(err) => return Err(StoreError::Io(format!("open state/{rel}: {err}"))),
        };
        let file = fs::File::from(fd);
        let meta = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("stat state/{rel}: {e}")))?;
        if !meta.is_file() {
            return Err(StoreError::Invalid(format!(
                "state path `state/{rel}` is a symlink or non-regular file"
            )));
        }
        (
            file,
            (i128::from(meta.dev()), i128::from(meta.ino())),
            format_mtime(&meta),
        )
    };
    #[cfg(windows)]
    let (mut file, id, mtime) = {
        use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
        let file = match fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x0020_0000)
            .share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004)
            .open(path)
        {
            Ok(h) => h,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(StoreError::Io(format!("open state/{rel}: {e}"))),
        };
        let hm = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("metadata state/{rel}: {e}")))?;
        if (hm.file_attributes() & 0x0400) != 0 || !hm.is_file() {
            return Err(StoreError::Invalid(format!(
                "state path `state/{rel}` is a symlink or non-regular file"
            )));
        }
        let id = umbel_windows::file_id::file_identity(&file)
            .map_err(|e| StoreError::Io(format!("file_id state/{rel}: {e}")))?;
        (file, id, format_mtime(&hm))
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| StoreError::Io(format!("read state/{rel}: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let hex: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Ok(Some((id, format!("sha256:{hex}:{}:{}", mtime.0, mtime.1))))
}

#[cfg(any(unix, windows))]
fn stat_regular_file_identity_and_meta(
    path: &Path,
    rel: &str,
) -> Result<Option<CleanupProof>, StoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(StoreError::Invalid(format!(
                    "state path `state/{rel}` is a symlink or non-regular file"
                )));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt as _;
                let (sec, nsec) = format_mtime(&meta);
                Ok(Some((
                    (i128::from(meta.dev()), i128::from(meta.ino())),
                    format!("meta:{}:{sec}:{nsec}", meta.len()),
                )))
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
                let h = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x0020_0000)
                    .share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004)
                    .open(path)
                    .map_err(|e| StoreError::Io(format!("open state/{rel}: {e}")))?;
                let hm = h
                    .metadata()
                    .map_err(|e| StoreError::Io(format!("metadata state/{rel}: {e}")))?;
                if (hm.file_attributes() & 0x0400) != 0 || !hm.is_file() {
                    return Err(StoreError::Invalid(format!(
                        "state path `state/{rel}` is a symlink or non-regular file"
                    )));
                }
                let id = umbel_windows::file_id::file_identity(&h)
                    .map_err(|e| StoreError::Io(format!("file_id state/{rel}: {e}")))?;
                let (sec, nsec) = format_mtime(&hm);
                Ok(Some((id, format!("meta:{}:{sec}:{nsec}", hm.len()))))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StoreError::Io(format!("stat state/{rel}: {e}"))),
    }
}

/// Delete ONLY the exact verified files from `non_key_files` first (plus identity-verified
/// WAL/SHM sidecars of verified `.sqlite3` databases), then `key_files` LAST (section 6.4), using
/// `O_NOFOLLOW` directory-relative unlinks with exact Unix `(st_dev, st_ino)` verification (and
/// pinned parent directory handles on Windows) and empty-directory pruning (never
/// `fs::remove_dir_all`).
pub(crate) fn delete_verified_local_state_keys_last(
    layout: &Layout,
    declared_spaces: &[String],
    non_key_files: &[String],
    key_files: &[String],
    verified_inodes: &BTreeMap<String, (i128, i128)>,
) -> Result<(), StoreError> {
    let state_dir = layout.state_dir();

    // 1. Unlink verified non-key files and any captured `-wal`/`-shm` sidecars STRICTLY by their
    //    verified OS file identity (`Some(ino)`), unlinking each path at most once. Never perform
    //    an identity-free unlink on Unix or Windows so any replacement SQLite database or sidecar
    //    created after the original database is removed is always preserved (B3).
    #[cfg(any(unix, windows))]
    {
        let mut unlinked = BTreeSet::new();
        for rel in non_key_files {
            if let Some(ino) = verified_inodes.get(rel).copied() {
                safe_unlink_verified_in_dir(&state_dir, rel, Some(ino))?;
                unlinked.insert(rel.clone());
            }
        }
        for rel in non_key_files {
            if rel.ends_with(".sqlite3") {
                for suffix in ["-wal", "-shm", "-journal"] {
                    let sidecar = format!("{rel}{suffix}");
                    if !unlinked.contains(&sidecar)
                        && let Some(ino) = verified_inodes.get(&sidecar).copied()
                    {
                        safe_unlink_verified_in_dir(&state_dir, &sidecar, Some(ino))?;
                        unlinked.insert(sidecar);
                    }
                }
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = verified_inodes;
        for rel in non_key_files {
            safe_unlink_verified_in_dir(&state_dir, rel, None)?;
        }
        for rel in non_key_files {
            if rel.ends_with(".sqlite3") {
                safe_unlink_verified_in_dir(&state_dir, &format!("{rel}-wal"), None)?;
                safe_unlink_verified_in_dir(&state_dir, &format!("{rel}-shm"), None)?;
                safe_unlink_verified_in_dir(&state_dir, &format!("{rel}-journal"), None)?;
            }
        }
    }

    // 2. Prune empty non-key directories cleanly via `O_NOFOLLOW` relative `unlinkat(REMOVEDIR)`.
    safe_rmdir_if_empty_in_dir(&state_dir, "shared")?;
    safe_rmdir_if_empty_in_dir(&state_dir, "usage")?;
    safe_rmdir_if_empty_in_dir(&state_dir, "journal")?;
    for space in declared_spaces {
        safe_rmdir_if_empty_in_dir(&state_dir, &format!("spaces/{space}/pending"))?;
        safe_rmdir_if_empty_in_dir(&state_dir, &format!("spaces/{space}/cursors"))?;
        safe_rmdir_if_empty_in_dir(&state_dir, &format!("spaces/{space}"))?;
    }
    safe_rmdir_if_empty_in_dir(&state_dir, "spaces")?;

    // 3. Unlink verified `state/keys/*` files LAST (section 6.4) and prune `state/keys/` if empty.
    #[cfg(any(unix, windows))]
    for rel in key_files {
        if let Some(ino) = verified_inodes.get(rel).copied() {
            safe_unlink_verified_in_dir(&state_dir, rel, Some(ino))?;
        }
    }
    #[cfg(not(any(unix, windows)))]
    for rel in key_files {
        safe_unlink_verified_in_dir(&state_dir, rel, None)?;
    }
    safe_rmdir_if_empty_in_dir(&state_dir, "keys")?;

    Ok(())
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    /// Each identity the inventory records is the 128-bit one, which ReFS keeps unique (#4588).
    #[test]
    fn a_replaced_file_has_a_different_identity_on_every_capture() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("projection.lock");
        fs::write(&path, b"same-length-body-a").expect("write original");
        let expected = {
            let file = fs::File::open(&path).expect("open original");
            umbel_windows::file_id::file_identity(&file).expect("identity")
        };
        let captures = |path: &Path| {
            let streamed = hash_file_streaming(path, "projection.lock")
                .expect("hash")
                .1
                .expect("streamed identity");
            let hashed = hash_regular_file_nofollow_with_identity(path, "projection.lock")
                .expect("hash nofollow")
                .expect("present")
                .0;
            let stated = stat_regular_file_identity_and_meta(path, "projection.lock")
                .expect("stat")
                .expect("present")
                .0;
            [streamed, hashed, stated]
        };
        let before = captures(&path);
        assert_eq!(before, [expected; 3]);

        let swap = dir.path().join("projection.lock.swap");
        fs::write(&swap, b"same-length-body-b").expect("write swap");
        fs::rename(&swap, &path).expect("replace file");
        for (old, new) in before.iter().zip(captures(&path)) {
            assert_ne!(*old, new, "a replaced file must not match");
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt as _;

    #[test]
    fn delete_verified_local_state_preserves_unverified_replacement_sqlite_sidecars() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let layout = Layout::new(tmp.path());
        let shared = layout.state_dir().join("shared");
        fs::create_dir_all(&shared).expect("mkdir shared");

        // Original database + sidecars captured before cleanup.
        let db = shared.join("nonces.sqlite3");
        let wal = shared.join("nonces.sqlite3-wal");
        let shm = shared.join("nonces.sqlite3-shm");
        fs::write(&db, b"orig-db").expect("write orig db");
        let orig_db_meta = fs::symlink_metadata(&db).expect("stat orig db");
        let orig_db_id = (
            i128::from(orig_db_meta.dev()),
            i128::from(orig_db_meta.ino()),
        );

        // Case 1: Suppose original `nonces.sqlite3` was removed and a replacement database created
        // a brand-new `-wal` and `-shm` whose identities were NEVER verified.
        fs::remove_file(&db).expect("remove orig db");
        fs::write(&wal, b"replacement-wal-committed-rows").expect("write repl wal");
        fs::write(&shm, b"replacement-shm").expect("write repl shm");
        let mut verified = BTreeMap::new();
        verified.insert("shared/nonces.sqlite3".to_owned(), orig_db_id);

        delete_verified_local_state_keys_last(
            &layout,
            &[],
            &[
                "shared/nonces.sqlite3".to_owned(),
                "shared/nonces.sqlite3-wal".to_owned(),
                "shared/nonces.sqlite3-shm".to_owned(),
            ],
            &[],
            &verified,
        )
        .expect("cleanup ignores unverified replacement sidecars");
        assert_eq!(
            fs::read(&wal).expect("replacement WAL must survive"),
            b"replacement-wal-committed-rows"
        );
        assert_eq!(
            fs::read(&shm).expect("replacement SHM must survive"),
            b"replacement-shm"
        );

        // Case 2: If an old WAL identity WAS captured and then replaced by a new inode, cleanup
        // MUST fail closed with Conflict and preserve the replacement WAL.
        let repl_wal_meta = fs::symlink_metadata(&wal).expect("stat repl wal");
        let fake_old_wal_id = (
            i128::from(repl_wal_meta.dev()),
            i128::from(repl_wal_meta.ino()).wrapping_add(1),
        );
        verified.insert("shared/nonces.sqlite3-wal".to_owned(), fake_old_wal_id);
        let err = delete_verified_local_state_keys_last(
            &layout,
            &[],
            &[
                "shared/nonces.sqlite3".to_owned(),
                "shared/nonces.sqlite3-wal".to_owned(),
            ],
            &[],
            &verified,
        )
        .expect_err("replaced WAL inode must conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        assert_eq!(
            fs::read(&wal).expect("replacement WAL must still survive"),
            b"replacement-wal-committed-rows"
        );

        // Case 3: When DB + sidecars (`-wal`, `-shm`, `-journal`) ARE captured via
        // `capture_verified_sqlite_sidecar_identities`, all are deleted cleanly by verified
        // identity, AND persisted sidecar identities allow crash recovery after the base DB was
        // already unlinked while still rejecting replaced sidecar inodes.
        let vis_dir = layout.state_dir().join("spaces/main");
        fs::create_dir_all(&vis_dir).expect("mkdir spaces/main");
        let vis_db = vis_dir.join("events.vis.sqlite3");
        let vis_journal = vis_dir.join("events.vis.sqlite3-journal");
        fs::write(&db, b"verified-db").expect("write verified db");
        fs::write(&vis_db, b"verified-vis-db").expect("write vis db");
        fs::write(&vis_journal, b"verified-vis-journal").expect("write vis journal");
        let db_meta = fs::symlink_metadata(&db).expect("stat db");
        let vis_meta = fs::symlink_metadata(&vis_db).expect("stat vis db");
        let mut verified_all = BTreeMap::new();
        verified_all.insert(
            "shared/nonces.sqlite3".to_owned(),
            (i128::from(db_meta.dev()), i128::from(db_meta.ino())),
        );
        verified_all.insert(
            "spaces/main/events.vis.sqlite3".to_owned(),
            (i128::from(vis_meta.dev()), i128::from(vis_meta.ino())),
        );
        let all_bases = verified_all.clone();
        let mut frozen_only = BTreeMap::new();
        frozen_only.insert(
            "shared/nonces.sqlite3".to_owned(),
            all_bases["shared/nonces.sqlite3"],
        );
        let persisted = capture_verified_sqlite_sidecar_identities(
            &layout.state_dir(),
            &all_bases,
            &frozen_only,
            &mut verified_all,
        )
        .expect("capture verified sidecars");
        assert!(persisted["shared/nonces.sqlite3-wal"][2].starts_with("sha256:"));
        assert!(persisted["shared/nonces.sqlite3-shm"][2].starts_with("meta:"));
        assert!(persisted["spaces/main/events.vis.sqlite3-journal"][2].starts_with("sha256:"));

        // Simulate crash AFTER base DBs were unlinked, leaving original `-wal`, `-shm`, and
        // `-journal` on disk, plus a staged `-wal` whose path is ONLY in `persisted`:
        // staged-unlink recovery and cleanup retry MUST finish without Conflict.
        let non_keys = vec![
            "shared/nonces.sqlite3".to_owned(),
            "spaces/main/events.vis.sqlite3".to_owned(),
            "spaces/main/events.vis.sqlite3-journal".to_owned(),
        ];
        let stage_dir = shared.join(".umbel-unlink-test-wal");
        fs::create_dir_all(&stage_dir).expect("mkdir stage");
        fs::rename(&wal, stage_dir.join("nonces.sqlite3-wal")).expect("stage wal");
        let _ = recover_staged_unlinks_for_receipt(
            &layout,
            &["main".to_owned()],
            &non_keys,
            &[],
            &persisted,
        )
        .expect("staged sidecar in verifiedCleanupInodes must recover cleanly");
        assert!(
            wal.exists(),
            "staged WAL must restore before verified unlink"
        );

        fs::remove_file(&db).expect("simulate pre-crash unlink of nonces.sqlite3");
        fs::remove_file(&vis_db).expect("simulate pre-crash unlink of events.vis.sqlite3");
        let empty_frozen = BTreeMap::new();
        let mut recovered = verify_surviving_cleanup_files(
            &layout.state_dir(),
            &persisted,
            &non_keys,
            &empty_frozen,
        )
        .expect("verify surviving persisted sidecars");
        let _ = capture_verified_sqlite_sidecar_identities(
            &layout.state_dir(),
            &empty_frozen,
            &empty_frozen,
            &mut recovered,
        )
        .expect("capture on retry with no frozen bases");
        delete_verified_local_state_keys_last(
            &layout,
            &["main".to_owned()],
            &non_keys,
            &[],
            &recovered,
        )
        .expect("crash retry deletes leftover original -wal/-shm/-journal cleanly");
        assert!(!db.exists());
        assert!(!wal.exists());
        assert!(!shm.exists());
        assert!(!vis_db.exists());
        assert!(!vis_journal.exists());

        // Case 4: Replacement `events.vis.sqlite3` under BOTH different inode AND simulated exact
        // Unix inode reuse (same `(dev, ino)` AND same mtime, different content!) MUST fail closed
        // with Conflict and preserve BOTH the replacement DB and its WAL.
        fs::create_dir_all(&vis_dir).expect("recreate spaces/main");
        fs::write(&vis_db, b"orig-vis").expect("orig vis");
        let vis_non_keys = vec!["spaces/main/events.vis.sqlite3".to_owned()];
        let (_, orig_persisted) =
            capture_auxiliary_file_identities(&layout.state_dir(), &vis_non_keys)
                .expect("capture orig vis");
        fs::remove_file(&vis_db).expect("remove orig vis");
        let vis_wal = vis_dir.join("events.vis.sqlite3-wal");
        fs::write(&vis_db, b"replacement-vis-db").expect("write repl vis db");
        fs::write(&vis_wal, b"replacement-vis-wal").expect("write repl vis wal");
        // (4a) Normal replacement (different inode or mtime/content):
        let err = verify_surviving_cleanup_files(
            &layout.state_dir(),
            &orig_persisted,
            &vis_non_keys,
            &empty_frozen,
        )
        .expect_err("replacement events.vis.sqlite3 must conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        // (4b) Exact Unix inode reuse + identical mtime (only content differs):
        let repl_meta = fs::symlink_metadata(&vis_db).expect("stat repl vis");
        let (repl_sec, repl_nsec) = format_mtime(&repl_meta);
        let orig_sha = orig_persisted["spaces/main/events.vis.sqlite3"][2]
            .split(':')
            .nth(1)
            .expect("orig sha256");
        let mut reused_inode_persisted = BTreeMap::new();
        reused_inode_persisted.insert(
            "spaces/main/events.vis.sqlite3".to_owned(),
            [
                i128::from(repl_meta.dev()).to_string(),
                i128::from(repl_meta.ino()).to_string(),
                format!("sha256:{orig_sha}:{repl_sec}:{repl_nsec}"),
            ],
        );
        let err = verify_surviving_cleanup_files(
            &layout.state_dir(),
            &reused_inode_persisted,
            &vis_non_keys,
            &empty_frozen,
        )
        .expect_err("exact inode reuse with different content must conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        assert_eq!(
            fs::read(&vis_db).expect("repl vis survives"),
            b"replacement-vis-db"
        );
        assert_eq!(
            fs::read(&vis_wal).expect("repl vis wal survives"),
            b"replacement-vis-wal"
        );

        // Case 5: Legacy v3 receipt compatibility — empty `verifiedCleanupInodes` produces the
        // exact legacy v3 digest without the `verifiedCleanupInodes` field.
        let legacy_digest = super::super::state_abort::digest_json(&serde_json::json!({
            "v": 3,
            "moveId": "m-legacy",
            "target": "pg",
            "targetSystemId": "sys1",
            "targetDatabase": "db1",
            "keyringSystemId": "ksys1",
            "keyringDatabase": "kdb1",
            "schema": "us_abc",
            "counts": {},
            "digests": {},
            "verifiedNonKeyFiles": [],
            "verifiedKeyFiles": [],
            "verifiedFileDigests": {},
        }));
        let computed = super::super::state_abort::compute_receipt_digest(
            "m-legacy",
            "pg",
            "sys1",
            "db1",
            "ksys1",
            "kdb1",
            "us_abc",
            &serde_json::json!({}),
            &serde_json::json!({}),
            &[],
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(computed, legacy_digest);
    }
}
