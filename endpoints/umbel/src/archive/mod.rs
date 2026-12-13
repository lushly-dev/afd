//! Portable space archives (`space-archive.v1.json` + `archive-item.v1.json`; phase 6
//! specification, sections 2.2, 6.1 and 6.2).
//!
//! - [`backup`]: `store-backup` streaming from a consistent [`umbel_store::SpaceSnapshot`] into an
//!   atomically published `0700` directory with `0600` JSONL files and `manifest.json`.
//! - [`stream`]: `O_NOFOLLOW` regular-file reader and k-way canonical merge stream across archive
//!   JSONL files with per-file SHA-256 and item-count verification.
//! - [`keys`]: in-process memory key extraction, keyring unwrapping, D83 destroyed-key handling,
//!   AD v2 → AD v1 re-sealing and expected `content_digest` computation across all four
//!   backend-kind directions without ever writing plaintext keys to temporary files.
//! - [`restore`]: `store-restore` manifest verification, streaming integrity/digest validation
//!   before writing anything, the memory key rule (every live record's key supplied or
//!   destroyed, D251), transactional streaming import, post-import `archive_digest` and
//!   `content_digest` verification, index/graph rebuild, and post-restore `store-check`.

pub(crate) mod backup;
pub(crate) mod keys;
#[cfg(feature = "store-postgres")]
mod reseal_pg;
pub(crate) mod restore;
pub(crate) mod stream;

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::fs::{self, File};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use afd::CommandError;
use serde_json::{Value, json};

use crate::store::codes;

/// Format identifier reported in `store-backup` and `store-restore` results for space archives.
pub(crate) const ARCHIVE_FORMAT: &str = "space-archive.v1";

/// Maximum bytes accepted/emitted for one archive JSONL line (shared by `store-backup` and
/// `store-restore`). Non-graph files cap at 32 MiB (comfortably accommodating a maximal 16 MiB
/// base64url document + metadata/envelope), while `graph.jsonl` allows up to 512 MiB to handle
/// large `DocGraph` contributions; any single line above the cap is refused at `store-backup`
/// time before an archive is published.
pub(crate) fn max_archive_line_bytes(file_name: &str) -> usize {
    if file_name == "graph.jsonl" {
        512 * 1024 * 1024
    } else {
        32 * 1024 * 1024
    }
}

/// Required plaintext-knowledge disclosure returned by `store-backup` (section 2.2 and 6.2).
pub(crate) const PLAINTEXT_KNOWLEDGE_DISCLOSURE: &str = "Knowledge (documents, records, and graph) is stored in plaintext in this archive; only memory records remain sealed. Protect this archive directory as you protect an embedded store.";

/// Discriminate a space archive v1 manifest (`space-archive.v1.json`) from a D214 embedded
/// physical backup manifest (`store-backup.v1.json`).
#[must_use]
pub(crate) fn is_space_archive_manifest(manifest: &Value) -> bool {
    manifest.get("source").is_some() || manifest.get("digest").is_some()
}

/// Build a `STORE_RESTORE_INVALID` refusal, attaching `details.file` when tied to a specific file.
pub(crate) fn restore_invalid(
    message: impl Into<String>,
    file: Option<&str>,
    suggestion: &str,
) -> CommandError {
    let mut err = CommandError::new(codes::STORE_RESTORE_INVALID, message.into())
        .with_suggestion(suggestion)
        .with_retryable(false);
    if let Some(name) = file {
        let mut details = HashMap::new();
        details.insert("file".to_owned(), json!(name));
        err = err.with_details(details);
    }
    err
}

/// What to pass to `store-restore` when an archive's memory needs keys the target lacks (D251).
pub(crate) const RESTORE_KEYS_SUGGESTION: &str = "Pass keys=<path> naming the memory.keys file kept apart from this backup (embedded memory) or a keyring directory or workspace holding its epochs (PostgreSQL memory). A restore never writes memory it cannot open, so nothing was restored.";

/// `MEMORY_KEYS_MISSING`: the archive holds live memory and no key source was supplied or found
/// (#4539 review row 26, D251).
pub(crate) fn restore_keys_missing(message: impl Into<String>) -> CommandError {
    CommandError::new(codes::MEMORY_KEYS_MISSING, message.into())
        .with_suggestion(RESTORE_KEYS_SUGGESTION)
        .with_retryable(false)
}

/// `MEMORY_KEY_ABSENT`: the supplied key file has no entry for a live memory record (D251).
pub(crate) fn restore_key_absent(id: &str) -> CommandError {
    CommandError::new(
        codes::MEMORY_KEY_ABSENT,
        format!("the supplied keys hold no key for live memory record `{id}`"),
    )
    .with_suggestion(
        "Pass keys=<path> naming the memory.keys file taken with or after this backup; it must hold a key or a forget marker for every live memory record. Nothing was restored.",
    )
    .with_retryable(false)
}

/// `KEYRING_EPOCH_MISSING`: live memory records are wrapped under epochs no supplied keyring
/// holds (D251). `details.epochs` names them.
pub(crate) fn restore_epoch_missing(epochs: &[u64]) -> CommandError {
    let list = epochs
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let mut details = HashMap::new();
    details.insert("epochs".to_owned(), json!(epochs));
    CommandError::new(
        codes::KEYRING_EPOCH_MISSING,
        format!("live memory records are wrapped under keyring epochs no supplied keyring holds: {list}"),
    )
    .with_suggestion(
        "Pass keys=<path> naming a keyring directory or workspace that still holds these epochs. Memory whose epoch was destroyed cannot be restored, so nothing was restored.",
    )
    .with_retryable(false)
    .with_details(details)
}

/// Format raw SHA-256 bytes as 64 lowercase hex characters (`space-archive.v1.json` file digest).
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// Generate a unique process-local suffix for atomic staging directories.
pub(crate) fn staging_suffix() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!("{}-{n}-{nanos:x}", std::process::id())
}

/// Open `path` for reading without following symlinks and without blocking on FIFOs, verifying
/// that the opened file descriptor refers to a regular file.
pub(crate) fn open_regular_nofollow(path: &Path, display_name: &str) -> Result<File, CommandError> {
    let fail = |why: &str| {
        restore_invalid(
            format!("archive file `{display_name}` {why}"),
            Some(display_name),
            "Restore from an undamaged archive written by store-backup.",
        )
    };

    #[cfg(unix)]
    let file = {
        use rustix::fs::{Mode, OFlags, open};
        let fd = open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| fail(&format!("cannot be opened as a regular file ({e})")))?;
        File::from(fd)
    };

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| fail(&format!("cannot be opened as a regular file ({e})")))?;
        let meta = file
            .metadata()
            .map_err(|e| fail(&format!("metadata unreadable ({e})")))?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(fail("is a symbolic link or reparse point"));
        }
        file
    };

    #[cfg(not(any(unix, windows)))]
    let file = {
        let sym = fs::symlink_metadata(path).map_err(|_| fail("is missing or unreadable"))?;
        if !sym.file_type().is_file() {
            return Err(fail("is not a regular file"));
        }
        File::open(path).map_err(|e| fail(&format!("cannot be opened ({e})")))?
    };

    let meta = file
        .metadata()
        .map_err(|e| fail(&format!("metadata unreadable ({e})")))?;
    if !meta.file_type().is_file() {
        return Err(fail("is not a regular file"));
    }
    Ok(file)
}

/// Publish staging directory `from` to `to` without replacing an existing directory (empty or
/// non-empty). Uses atomic kernel no-replace rename (`renameat_with(NOREPLACE)`, i.e.
/// `RENAME_EXCL` on macOS and `RENAME_NOREPLACE` on Linux) on Linux and macOS; on other OSes
/// without a kernel no-replace directory rename, falls back to an existence check + `fs::rename`.
pub(crate) fn rename_dir_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(all(unix, any(target_os = "macos", target_os = "linux")))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(std::io::Error::from)
    }
    #[cfg(not(all(unix, any(target_os = "macos", target_os = "linux"))))]
    {
        if to.symlink_metadata().is_ok() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "target directory already exists",
            ));
        }
        fs::rename(from, to)
    }
}

/// Create directory `path` with owner-only permissions (`0700` on Unix, protected owner-only DACL
/// on Windows).
pub(crate) fn create_dir_0700(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        umbel_windows::security::create_owner_only_dir(path)
    }
    #[cfg(not(windows))]
    {
        fs::create_dir(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }
}

/// Create a brand-new regular file at `path` with owner-only permissions (`0600` on Unix,
/// protected owner-only DACL on Windows).
pub(crate) fn create_file_0600(path: &Path) -> std::io::Result<File> {
    #[cfg(windows)]
    {
        umbel_windows::security::create_owner_only_file(path)
    }
    #[cfg(not(windows))]
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(path)
    }
}

/// fsync `dir` on Unix so renames and directory entries survive a crash.
pub(crate) fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        File::open(dir)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}
