//! Anchored bearer-token loading, first-use creation, and generation-gated live reload for
//! mode-`none` HTTP surfaces.
//!
//! All file opens walk `workspace_root -> state -> keys` with `O_DIRECTORY | O_NOFOLLOW` on Unix
//! and open target files with `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, validating regular non-FIFO
//! file type and owner-only (`0600`) permissions on the opened descriptor before reading bounded
//! bytes.

use std::net::SocketAddr;
use std::path::Path;
#[cfg(not(any(unix, windows)))]
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::HostError;
use crate::workspace::{Workspace, WorkspaceError};

use super::{
    LOOPBACK_CHALLENGE_HEADER, LOOPBACK_CHALLENGE_PROOF_HEADER, Request, challenge_mac,
    decode_hex32, hex_lower, json_response,
};

pub(crate) const HTTP_TOKEN_GENERATION_FILE: &str = "http.token.generation";
const HTTP_TOKEN_GEN_DOMAIN: &[u8] = b"umbel-http-token-gen/1\0";
const REKEY_LOCK_FILE: &str = ".rekey.lock";

/// Format the generation marker written alongside `state/keys/http.token` on `store-rekey
/// hostKeys=true`: `<32-hex-generation>:<64-hex-tag>` binding the generation id to the rotated
/// token without exposing the raw token or its bare SHA-256 digest.
#[cfg(feature = "store-postgres")]
pub(crate) fn format_http_token_generation_marker(gen_hex: &str, token_hex: &str) -> String {
    let tag = compute_generation_binding(gen_hex, token_hex);
    format!("{gen_hex}:{}", hex_lower(&tag))
}

fn compute_generation_binding(gen_hex: &str, token_hex: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(HTTP_TOKEN_GEN_DOMAIN);
    hasher.update(gen_hex.as_bytes());
    hasher.update(b"\0");
    hasher.update(token_hex.as_bytes());
    hasher.finalize().into()
}

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter()
        .zip(b.iter())
        .fold(0u8, |diff, (x, y)| diff | (x ^ y))
        == 0
}

fn is_lower_hex(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decode_hex64_lower(s: &str) -> Option<[u8; 32]> {
    if !is_lower_hex(s, 64) {
        return None;
    }
    let mut out = [0u8; 32];
    let bytes = s.as_bytes();
    for (dst, &[hi_b, lo_b]) in out.iter_mut().zip(bytes.as_chunks::<2>().0) {
        let hi = hex_nibble_lower(hi_b)?;
        let lo = hex_nibble_lower(lo_b)?;
        *dst = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble_lower(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn parse_generation_marker(raw: &str) -> Option<(String, [u8; 32])> {
    let trimmed = raw.trim();
    let (gen_hex, tag_hex) = trimmed.split_once(':')?;
    if !is_lower_hex(gen_hex, 32) {
        return None;
    }
    let tag = decode_hex64_lower(tag_hex)?;
    Some((gen_hex.to_owned(), tag))
}

/// If `token_file` sits under `<root>/state/keys/<file>`, return `Some((root, filename))` so both
/// `state` and `keys` are traversed step-by-step with `O_NOFOLLOW`. Otherwise return `None`
/// (custom flat directory used by focused unit tests).
fn split_workspace_state_keys(token_file: &Path) -> Option<(&Path, &str)> {
    let filename = token_file.file_name()?.to_str()?;
    let keys_dir = token_file.parent()?;
    if keys_dir.file_name().and_then(|n| n.to_str()) != Some("keys") {
        return None;
    }
    let state_dir = keys_dir.parent()?;
    if state_dir.file_name().and_then(|n| n.to_str()) != Some("state") {
        return None;
    }
    let root = state_dir.parent()?;
    if root.as_os_str().is_empty() {
        return None;
    }
    Some((root, filename))
}

#[cfg(unix)]
fn open_anchored_keys_dir(token_file: &Path) -> Result<Option<rustix::fd::OwnedFd>, ()> {
    use rustix::fs::{Mode, OFlags, open, openat};
    use rustix::io::Errno;

    let step_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    if let Some((root, _)) = split_workspace_state_keys(token_file) {
        let root_fd = match open(
            root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(()),
        };
        let state_fd = match openat(&root_fd, "state", step_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(()),
        };
        let keys_fd = match openat(&state_fd, "keys", step_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(()),
        };
        return Ok(Some(keys_fd));
    }

    let keys_dir = token_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    match open(keys_dir, step_flags, Mode::empty()) {
        Ok(fd) => Ok(Some(fd)),
        Err(Errno::NOENT) => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(unix)]
fn open_or_create_anchored_keys_dir(root: &Path) -> Result<rustix::fd::OwnedFd, ()> {
    use rustix::fs::{Mode, OFlags, mkdirat, open, openat};
    use rustix::io::Errno;

    let step_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let dir_mode = Mode::from_raw_mode(0o700);
    let root_fd = open(
        root,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| ())?;
    let state_fd = match openat(&root_fd, "state", step_flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => {
            match mkdirat(&root_fd, "state", dir_mode) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(_) => return Err(()),
            }
            openat(&root_fd, "state", step_flags, Mode::empty()).map_err(|_| ())?
        }
        Err(_) => return Err(()),
    };
    let keys_fd = match openat(&state_fd, "keys", step_flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => {
            match mkdirat(&state_fd, "keys", dir_mode) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(_) => return Err(()),
            }
            openat(&state_fd, "keys", step_flags, Mode::empty()).map_err(|_| ())?
        }
        Err(_) => return Err(()),
    };
    Ok(keys_fd)
}

#[cfg(unix)]
fn read_key_file_in_fd(
    dir_fd: &rustix::fd::OwnedFd,
    filename: &str,
    max_len: u64,
) -> Result<Option<String>, ()> {
    use rustix::fs::{Mode, OFlags, openat};
    use rustix::io::Errno;
    use std::io::Read as _;
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};

    let fd = match openat(
        dir_fd,
        filename,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => return Ok(None),
        Err(_) => return Err(()),
    };
    let file = std::fs::File::from(fd);
    let meta = file.metadata().map_err(|_| ())?;
    if !meta.file_type().is_file() || meta.file_type().is_fifo() || meta.len() > max_len {
        return Err(());
    }
    if (meta.permissions().mode() & 0o077) != 0 {
        return Err(());
    }
    let mut raw = String::new();
    let mut limited = file.take(max_len + 1);
    limited.read_to_string(&mut raw).map_err(|_| ())?;
    if raw.len() as u64 > max_len {
        return Err(());
    }
    Ok(Some(raw))
}

#[cfg(windows)]
fn open_anchored_keys_dir_windows(token_file: &Path) -> Result<Option<std::fs::File>, ()> {
    if let Some((root, _)) = split_workspace_state_keys(token_file) {
        let state_dir = root.join("state");
        let state_handle = match umbel_windows::security::open_pinned_dir_no_reparse(&state_dir) {
            Ok(h) => h,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        };
        return match umbel_windows::security::open_pinned_subdir_in_dir(&state_handle, "keys") {
            Ok(dir) => Ok(Some(dir)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(()),
        };
    }
    let keys_dir = token_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    match umbel_windows::security::open_pinned_dir_no_reparse(&keys_dir) {
        Ok(dir) => Ok(Some(dir)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(windows)]
fn read_key_file_in_windows_dir(
    keys_dir: &std::fs::File,
    filename: &str,
    max_len: u64,
) -> Result<Option<String>, ()> {
    use std::io::Read as _;
    let file = match umbel_windows::security::open_regular_secret_in_dir(keys_dir, filename) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let fmeta = file.metadata().map_err(|_| ())?;
    if !fmeta.file_type().is_file() || fmeta.len() > max_len {
        return Err(());
    }
    let mut raw = String::new();
    let mut limited = file.take(max_len + 1);
    limited.read_to_string(&mut raw).map_err(|_| ())?;
    if raw.len() as u64 > max_len {
        return Err(());
    }
    Ok(Some(raw))
}

#[cfg(not(any(unix, windows)))]
fn validate_keys_dir_non_unix(token_file: &Path) -> Result<Option<PathBuf>, ()> {
    if let Some((root, _)) = split_workspace_state_keys(token_file) {
        let state_dir = root.join("state");
        match std::fs::symlink_metadata(&state_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => return Err(()),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        }
        let keys_dir = state_dir.join("keys");
        match std::fs::symlink_metadata(&keys_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => return Err(()),
            Ok(_) => return Ok(Some(keys_dir)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        }
    }
    let keys_dir = token_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    match std::fs::symlink_metadata(&keys_dir) {
        Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => Err(()),
        Ok(_) => Ok(Some(keys_dir)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(not(any(unix, windows)))]
fn read_anchored_key_file(
    token_file: &Path,
    filename: &str,
    max_len: u64,
) -> Result<Option<String>, ()> {
    use std::io::Read as _;

    let Some(keys_dir) = validate_keys_dir_non_unix(token_file)? else {
        return Ok(None);
    };
    let path = keys_dir.join(filename);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > max_len {
        return Err(());
    }
    let file = match std::fs::OpenOptions::new().read(true).open(&path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let fmeta = file.metadata().map_err(|_| ())?;
    if !fmeta.file_type().is_file() || fmeta.len() > max_len {
        return Err(());
    }
    let mut raw = String::new();
    let mut limited = file.take(max_len + 1);
    limited.read_to_string(&mut raw).map_err(|_| ())?;
    if raw.len() as u64 > max_len {
        return Err(());
    }
    Ok(Some(raw))
}

/// Create `http.token` once inside `state/keys/` under `.rekey.lock` using anchored `O_NOFOLLOW`
/// directory descriptors and nonblocking reads (never falling back to blocking path-based
/// `fs::read`). If this call creates a fresh token while a stale `http.token.generation` exists
/// from a prior rotation (for example after deleting a damaged `http.token`), unlinks the stale
/// marker before syncing so startup does not lock itself out.
#[cfg(unix)]
fn create_token_anchored_and_clear_stale_marker(
    workspace_root: &Path,
    token_path: &Path,
    token_filename: &str,
    existing_pinned: Option<PinnedKeysDir>,
) -> Result<(String, PinnedKeysDir), HostError> {
    use rustix::fs::{AtFlags, Mode, OFlags, fsync, linkat, openat, unlinkat};
    use rustix::io::Errno;
    use std::io::Write as _;
    use std::os::unix::fs::PermissionsExt;

    // Refuse creating `http.token` or `state/keys/` while `store-move --state` is active or after
    // cutover completed, and hold the shared `state/locks/state-move.lock` write guard BEFORE
    // creating `state/keys/` so an exclusive move lock rejects before any directory creation.
    let state_dir = workspace_root.join("state");
    if umbel_store_embedded::state::state_move_fenced(&state_dir) {
        return Err(HostError::from(WorkspaceError::lock_timeout(0)));
    }
    if existing_pinned.is_none()
        && let Ok(m) = std::fs::symlink_metadata(&state_dir)
        && (m.file_type().is_symlink() || !m.file_type().is_dir())
    {
        return Err(HostError::from(WorkspaceError::key_invalid(
            token_path,
            "state must be a regular directory with no symlinks on its path",
        )));
    }
    let _state_move_guard = umbel_store_embedded::state::acquire_state_write_guard(
        &state_dir, "keys",
    )
    .map_err(|err| match err {
        umbel_store::state::StateError::Timeout { .. } => {
            HostError::from(WorkspaceError::lock_timeout(0))
        }
        other => HostError::from(WorkspaceError::unwritable(token_path, other)),
    })?;
    let keys_fd = match existing_pinned {
        Some(PinnedKeysDir::Fd(fd)) => fd,
        _ => open_or_create_anchored_keys_dir(workspace_root).map_err(|()| {
            HostError::from(WorkspaceError::key_invalid(
                token_path,
                "state/keys must be a regular directory with no symlinks on its path",
            ))
        })?,
    };

    // Serialize first-use creation with concurrent startups and `store-rekey hostKeys=true`.
    let lock_fd = openat(
        &keys_fd,
        REKEY_LOCK_FILE,
        OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::from_raw_mode(0o600),
    )
    .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let lock_file = std::fs::File::from(lock_fd);
    let lock_meta = lock_file
        .metadata()
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    if !lock_meta.file_type().is_file() || (lock_meta.permissions().mode() & 0o077) != 0 {
        return Err(HostError::from(WorkspaceError::key_invalid(
            token_path,
            "state/keys/.rekey.lock must be a regular mode-0600 file",
        )));
    }
    lock_file
        .lock()
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;

    // Re-check under the lock: a racing creator may already have published `http.token`.
    match read_key_file_in_fd(&keys_fd, token_filename, 4096) {
        Ok(Some(raw)) if is_lower_hex(&raw, 64) => return Ok((raw, PinnedKeysDir::Fd(keys_fd))),
        Ok(Some(_)) => {
            return Err(HostError::from(WorkspaceError::key_invalid(
                token_path,
                "a token is 64 lowercase hex characters",
            )));
        }
        Err(()) => {
            return Err(HostError::from(WorkspaceError::key_invalid(
                token_path,
                "http.token must be a regular owner-only (0600) file with no symlinks or FIFOs on its path",
            )));
        }
        Ok(None) => {}
    }

    let mut raw_bytes = [0u8; 32];
    getrandom::fill(&mut raw_bytes)
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let encoded = hex_lower(&raw_bytes);
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix)
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let tmp_name = format!(".{token_filename}.init-{}", hex_lower(&suffix));

    let tmp_fd = openat(
        &keys_fd,
        &tmp_name,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::from_raw_mode(0o600),
    )
    .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let mut tmp_file = std::fs::File::from(tmp_fd);
    if let Err(err) = tmp_file
        .write_all(encoded.as_bytes())
        .and_then(|()| tmp_file.sync_all())
    {
        drop(tmp_file);
        let _ = unlinkat(&keys_fd, &tmp_name, AtFlags::empty());
        return Err(HostError::from(WorkspaceError::unwritable(token_path, err)));
    }
    drop(tmp_file);

    // While holding `.rekey.lock` and while `http.token` is confirmed absent, remove and sync any
    // stale `http.token.generation` left from a previous rotation BEFORE publishing the new token,
    // so an interruption between operations can never leave a new token paired with a stale marker.
    match unlinkat(&keys_fd, HTTP_TOKEN_GENERATION_FILE, AtFlags::empty()) {
        Ok(()) => {
            fsync(&keys_fd)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
        }
        Err(Errno::NOENT) => {}
        Err(e) => {
            return Err(HostError::from(WorkspaceError::unwritable(token_path, e)));
        }
    }

    let link_res = linkat(
        &keys_fd,
        &tmp_name,
        &keys_fd,
        token_filename,
        AtFlags::empty(),
    );
    let _ = unlinkat(&keys_fd, &tmp_name, AtFlags::empty());
    match link_res {
        Ok(()) => {
            fsync(&keys_fd)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
        }
        Err(Errno::EXIST) => {}
        Err(e) => {
            return Err(HostError::from(WorkspaceError::unwritable(token_path, e)));
        }
    }

    match read_key_file_in_fd(&keys_fd, token_filename, 4096) {
        Ok(Some(raw)) if is_lower_hex(&raw, 64) => Ok((raw, PinnedKeysDir::Fd(keys_fd))),
        _ => Err(HostError::from(WorkspaceError::key_invalid(
            token_path,
            "http.token must be a regular mode-0600 file of 64 lowercase hex characters",
        ))),
    }
}

#[cfg(not(unix))]
fn create_token_anchored_and_clear_stale_marker(
    workspace_root: &Path,
    token_path: &Path,
    token_filename: &str,
    existing_pinned: Option<PinnedKeysDir>,
) -> Result<(String, PinnedKeysDir), HostError> {
    use std::io::Write as _;

    let state_dir = workspace_root.join("state");
    if umbel_store_embedded::state::state_move_fenced(&state_dir) {
        return Err(HostError::from(WorkspaceError::lock_timeout(0)));
    }
    let keys_dir = state_dir.join("keys");
    if existing_pinned.is_none() {
        #[cfg(windows)]
        match umbel_windows::security::open_dir_no_reparse(&state_dir) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(HostError::from(WorkspaceError::key_invalid(
                    token_path,
                    "state must be a regular directory with no reparse points",
                )));
            }
        }
        #[cfg(not(windows))]
        if let Ok(m) = std::fs::symlink_metadata(&state_dir)
            && (m.file_type().is_symlink() || !m.file_type().is_dir())
        {
            return Err(HostError::from(WorkspaceError::key_invalid(
                token_path,
                "state must be a regular directory with no symlinks",
            )));
        }
    }
    let _state_move_guard = umbel_store_embedded::state::acquire_state_write_guard(
        &state_dir, "keys",
    )
    .map_err(|err| match err {
        umbel_store::state::StateError::Timeout { .. } => {
            HostError::from(WorkspaceError::lock_timeout(0))
        }
        other => HostError::from(WorkspaceError::unwritable(token_path, other)),
    })?;
    let pinned = match existing_pinned {
        Some(existing) => existing,
        None => {
            std::fs::create_dir_all(&keys_dir)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
            #[cfg(windows)]
            {
                let state_handle = umbel_windows::security::open_pinned_dir_no_reparse(&state_dir)
                    .map_err(|_| {
                        HostError::from(WorkspaceError::key_invalid(
                            token_path,
                            "state must be a regular directory with no reparse points",
                        ))
                    })?;
                let dir_handle =
                    umbel_windows::security::open_pinned_subdir_in_dir(&state_handle, "keys")
                        .map_err(|_| {
                            HostError::from(WorkspaceError::key_invalid(
                                token_path,
                                "state/keys must be a regular directory with no reparse points",
                            ))
                        })?;
                PinnedKeysDir::Windows(dir_handle)
            }
            #[cfg(not(windows))]
            {
                PinnedKeysDir::Path(std::fs::canonicalize(&keys_dir).unwrap_or(keys_dir.clone()))
            }
        }
    };

    #[cfg(windows)]
    let lock_path = match &pinned {
        PinnedKeysDir::Windows(dir_handle) => {
            umbel_windows::security::child_path_in_dir(dir_handle, REKEY_LOCK_FILE)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?
        }
        // Only the test-only variants reach this arm; a Windows build has just `Windows`.
        #[cfg(test)]
        _ => keys_dir.join(REKEY_LOCK_FILE),
    };
    #[cfg(not(windows))]
    let lock_path = keys_dir.join(REKEY_LOCK_FILE);
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    lock_file
        .lock()
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;

    if let Ok(Some(raw)) = pinned.read_file(token_filename, 4096) {
        if is_lower_hex(&raw, 64) {
            return Ok((raw, pinned));
        }
        return Err(HostError::from(WorkspaceError::key_invalid(
            token_path,
            "a token is 64 lowercase hex characters",
        )));
    }

    let mut raw_bytes = [0u8; 32];
    getrandom::fill(&mut raw_bytes)
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let encoded = hex_lower(&raw_bytes);
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix)
        .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
    let tmp_name = format!(".{token_filename}.init-{}", hex_lower(&suffix));
    #[cfg(windows)]
    let (mut tmp, tmp_path, pinned_token_path, pinned_gen_path) = match &pinned {
        PinnedKeysDir::Windows(dir_handle) => {
            let tmp_f =
                umbel_windows::security::create_owner_only_file_in_dir(dir_handle, &tmp_name)
                    .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
            let tmp_p = umbel_windows::security::child_path_in_dir(dir_handle, &tmp_name)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
            let tok_p = umbel_windows::security::child_path_in_dir(dir_handle, token_filename)
                .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
            let gen_p =
                umbel_windows::security::child_path_in_dir(dir_handle, HTTP_TOKEN_GENERATION_FILE)
                    .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
            (tmp_f, tmp_p, tok_p, gen_p)
        }
        #[cfg(test)]
        _ => unreachable!(),
    };
    #[cfg(not(windows))]
    let (mut tmp, tmp_path, pinned_token_path, pinned_gen_path) = {
        let tmp_p = keys_dir.join(&tmp_name);
        let tmp_f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_p)
            .map_err(|e| HostError::from(WorkspaceError::unwritable(token_path, e)))?;
        (
            tmp_f,
            tmp_p,
            token_path.to_path_buf(),
            keys_dir.join(HTTP_TOKEN_GENERATION_FILE),
        )
    };
    if let Err(e) = tmp
        .write_all(encoded.as_bytes())
        .and_then(|()| tmp.sync_all())
    {
        drop(tmp);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(HostError::from(WorkspaceError::unwritable(token_path, e)));
    }
    drop(tmp);
    if let Err(e) = std::fs::remove_file(&pinned_gen_path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(HostError::from(WorkspaceError::unwritable(token_path, e)));
    }
    let link_res = std::fs::hard_link(&tmp_path, &pinned_token_path);
    let _ = std::fs::remove_file(&tmp_path);
    match link_res {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(HostError::from(WorkspaceError::unwritable(token_path, e)));
        }
    }
    match pinned.read_file(token_filename, 4096) {
        Ok(Some(raw)) if is_lower_hex(&raw, 64) => Ok((raw, pinned)),
        _ => Err(HostError::from(WorkspaceError::key_invalid(
            token_path,
            "http.token must be a regular file of 64 lowercase hex characters",
        ))),
    }
}

/// Load or race-safely create `state/keys/http.token` for HTTP startup using anchored,
/// nonblocking descriptor checks on both `state` and `state/keys`, returning BOTH the initial
/// token AND the single pinned directory handle captured for `Bearer` reloads.
pub(super) fn load_startup_http_token(
    workspace: &Workspace,
) -> Result<(String, PinnedKeysDir), HostError> {
    let token_path = workspace.layout().http_token();
    let token_filename = token_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("http.token");
    match PinnedKeysDir::open_existing(&token_path) {
        Ok(Some(pinned)) => match pinned.read_file(token_filename, 4096) {
            Ok(Some(raw)) => {
                if !is_lower_hex(&raw, 64) {
                    return Err(HostError::from(WorkspaceError::key_invalid(
                        &token_path,
                        "a token is 64 lowercase hex characters",
                    )));
                }
                Ok((raw, pinned))
            }
            Ok(None) => create_token_anchored_and_clear_stale_marker(
                workspace.root(),
                &token_path,
                token_filename,
                Some(pinned),
            ),
            Err(()) => Err(HostError::from(WorkspaceError::key_invalid(
                &token_path,
                "http.token must be a regular owner-only (0600) file with no symlinks or FIFOs on its path",
            ))),
        },
        Ok(None) => create_token_anchored_and_clear_stale_marker(
            workspace.root(),
            &token_path,
            token_filename,
            None,
        ),
        Err(()) => Err(HostError::from(WorkspaceError::key_invalid(
            &token_path,
            "http.token must be a regular owner-only (0600) file with no symlinks or FIFOs on its path",
        ))),
    }
}

/// Pinned handle/identity of the workspace's `state/keys/` directory captured once at startup so
/// repointing a workspace-root symlink after startup can never redirect a running listener to
/// another workspace's bearer token.
#[derive(Debug)]
pub(super) enum PinnedKeysDir {
    #[cfg(test)]
    InMemory,
    #[cfg(test)]
    Unavailable,
    #[cfg(unix)]
    Fd(rustix::fd::OwnedFd),
    #[cfg(windows)]
    Windows(std::fs::File),
    #[cfg(not(any(unix, windows)))]
    Path(PathBuf),
}

impl PinnedKeysDir {
    fn open_existing(token_file: &Path) -> Result<Option<Self>, ()> {
        #[cfg(unix)]
        {
            open_anchored_keys_dir(token_file).map(|opt| opt.map(Self::Fd))
        }
        #[cfg(windows)]
        {
            open_anchored_keys_dir_windows(token_file).map(|opt| opt.map(Self::Windows))
        }
        #[cfg(not(any(unix, windows)))]
        {
            validate_keys_dir_non_unix(token_file)
                .map(|opt| opt.map(|dir| Self::Path(std::fs::canonicalize(&dir).unwrap_or(dir))))
        }
    }

    #[cfg(test)]
    fn open_for_startup(token_file: &Path) -> Self {
        match Self::open_existing(token_file) {
            Ok(Some(pinned)) => pinned,
            Ok(None) | Err(()) => Self::Unavailable,
        }
    }

    fn read_file(&self, filename: &str, max_len: u64) -> Result<Option<String>, ()> {
        match self {
            #[cfg(test)]
            Self::InMemory => Ok(None),
            #[cfg(test)]
            Self::Unavailable => Err(()),
            #[cfg(unix)]
            Self::Fd(fd) => read_key_file_in_fd(fd, filename, max_len),
            #[cfg(windows)]
            Self::Windows(dir) => read_key_file_in_windows_dir(dir, filename, max_len),
            #[cfg(not(any(unix, windows)))]
            Self::Path(dir) => read_anchored_key_file(&dir.join(filename), filename, max_len),
        }
    }
}

fn read_generation_in_pinned(pinned: &PinnedKeysDir) -> Result<Option<(String, [u8; 32])>, ()> {
    let Some(raw) = pinned.read_file(HTTP_TOKEN_GENERATION_FILE, 256)? else {
        return Ok(None);
    };
    parse_generation_marker(&raw).map(Some).ok_or(())
}

fn read_token_in_pinned(pinned: &PinnedKeysDir, token_filename: &str) -> Option<String> {
    let raw = pinned.read_file(token_filename, 4096).ok().flatten()?;
    let trimmed = raw.trim();
    if !is_lower_hex(trimmed, 64) {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Read `(generation, binding_tag, token_digest)` from `pinned` and verify that `http.token`
/// matches the published generation marker, retrying briefly if a rotation commits concurrently
/// between the marker read and the token read.
fn load_verified_pair_in_pinned(
    pinned: &PinnedKeysDir,
    token_filename: &str,
) -> Option<(String, [u8; 32], [u8; 32])> {
    for _ in 0..3 {
        let Ok(Some((gen_hex, expected_tag))) = read_generation_in_pinned(pinned) else {
            return None;
        };
        let Some(token_hex) = read_token_in_pinned(pinned, token_filename) else {
            continue;
        };
        let actual_tag = compute_generation_binding(&gen_hex, &token_hex);
        if ct_eq_32(&actual_tag, &expected_tag) {
            let digest: [u8; 32] = Sha256::digest(token_hex.as_bytes()).into();
            return Some((gen_hex, expected_tag, digest));
        }
    }
    None
}

struct BearerState {
    digest: [u8; 32],
    generation: Option<String>,
    generation_tag: Option<[u8; 32]>,
    failed_initial_gen: bool,
}

/// The stored token as a digest (reloaded when `store-rekey hostKeys=true` advances the bound
/// `state/keys/http.token.generation`), and the body of a refusal.
pub(super) struct Bearer {
    state: Mutex<BearerState>,
    pinned_dir: PinnedKeysDir,
    token_filename: String,
    disk_backed: bool,
    refusal: String,
    bound_addr: Arc<OnceLock<SocketAddr>>,
}

enum DigestState {
    /// Active verified bearer token digest (matches `http.token` on disk when disk-backed).
    Active([u8; 32]),
    /// `http.token` on disk is a valid regular mode-0600 file whose contents no longer match the
    /// host's cached digest (partial rotation or external token replacement without a matching
    /// marker). `permits()` refuses all tokens (revoking the old bearer), while loopback
    /// challenge proofs on 401 still prove this listener is the host holding the superseded token
    /// so `loam-os` reports `UNAUTHORIZED` instead of misclassifying it as a port squatter.
    Superseded([u8; 32]),
    /// Unreadable, symlinked, FIFO, wide-mode, missing, or corrupted token/marker state.
    /// Both `permits()` and loopback challenge proofs fail closed.
    Unavailable,
}

impl Bearer {
    pub(super) fn new_pinned(
        token: &str,
        pinned_dir: PinnedKeysDir,
        token_file: &Path,
        bound_addr: Arc<OnceLock<SocketAddr>>,
    ) -> Self {
        Self::new_with_pinned(token, pinned_dir, token_file, bound_addr, true)
    }

    #[cfg(test)]
    pub(super) fn new(
        token: &str,
        token_file: &Path,
        bound_addr: Arc<OnceLock<SocketAddr>>,
    ) -> Self {
        let pinned_dir = PinnedKeysDir::open_for_startup(token_file);
        Self::new_with_pinned(token, pinned_dir, token_file, bound_addr, true)
    }

    #[cfg(test)]
    pub(super) fn new_in_memory(
        token: &str,
        token_file: &Path,
        bound_addr: Arc<OnceLock<SocketAddr>>,
    ) -> Self {
        Self::new_with_pinned(
            token,
            PinnedKeysDir::InMemory,
            token_file,
            bound_addr,
            false,
        )
    }

    fn new_with_pinned(
        token: &str,
        pinned_dir: PinnedKeysDir,
        token_file: &Path,
        bound_addr: Arc<OnceLock<SocketAddr>>,
        disk_backed: bool,
    ) -> Self {
        let token_filename = token_file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("http.token")
            .to_owned();
        let initial_digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let (digest, generation, generation_tag, failed_initial_gen) = if !disk_backed {
            (initial_digest, None, None, false)
        } else {
            match read_generation_in_pinned(&pinned_dir) {
                Ok(None) => (initial_digest, None, None, false),
                Err(()) => (initial_digest, None, None, true),
                Ok(Some((gen_hex, expected_tag))) => {
                    let actual_tag = compute_generation_binding(&gen_hex, token.trim());
                    if ct_eq_32(&actual_tag, &expected_tag) {
                        (initial_digest, Some(gen_hex), Some(expected_tag), false)
                    } else if let Some((fresh_gen, fresh_tag, fresh_digest)) =
                        load_verified_pair_in_pinned(&pinned_dir, &token_filename)
                    {
                        (fresh_digest, Some(fresh_gen), Some(fresh_tag), false)
                    } else {
                        (initial_digest, None, None, true)
                    }
                }
            }
        };
        Self {
            state: Mutex::new(BearerState {
                digest,
                generation,
                generation_tag,
                failed_initial_gen,
            }),
            pinned_dir,
            token_filename,
            disk_backed,
            refusal: json!({
                "error": "UNAUTHORIZED",
                "suggestion": format!(
                    "Send Authorization: Bearer <token>; the token is in {}, readable by the workspace owner.",
                    token_file.display()
                ),
            })
            .to_string(),
            bound_addr,
        }
    }

    fn resolve_digest(&self) -> DigestState {
        let marker = read_generation_in_pinned(&self.pinned_dir);
        let cached_if_unchanged = {
            let guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match marker {
                Err(()) => return DigestState::Unavailable,
                Ok(None) => {
                    if guard.generation.is_some() || guard.failed_initial_gen {
                        return DigestState::Unavailable;
                    }
                    Some(guard.digest)
                }
                Ok(Some((ref cur_gen, cur_tag))) => {
                    if !guard.failed_initial_gen
                        && guard.generation.as_deref() == Some(cur_gen.as_str())
                        && guard.generation_tag == Some(cur_tag)
                    {
                        Some(guard.digest)
                    } else {
                        None
                    }
                }
            }
        };
        if let Some(cached) = cached_if_unchanged {
            if !self.disk_backed {
                return DigestState::Active(cached);
            }
            // Verify the published `http.token` on disk still matches the cached digest so a
            // partial rotation (token replaced, marker unchanged) or uncoordinated overwrite
            // immediately revokes the old bearer token instead of continuing to accept it.
            let Some(disk_token) = read_token_in_pinned(&self.pinned_dir, &self.token_filename)
            else {
                return DigestState::Unavailable;
            };
            let disk_digest: [u8; 32] = Sha256::digest(disk_token.as_bytes()).into();
            return if ct_eq_32(&disk_digest, &cached) {
                DigestState::Active(cached)
            } else {
                DigestState::Superseded(cached)
            };
        }
        let Some((fresh_gen, fresh_tag, fresh_digest)) =
            load_verified_pair_in_pinned(&self.pinned_dir, &self.token_filename)
        else {
            return DigestState::Unavailable;
        };
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.digest = fresh_digest;
        guard.generation = Some(fresh_gen);
        guard.generation_tag = Some(fresh_tag);
        guard.failed_initial_gen = false;
        DigestState::Active(guard.digest)
    }

    /// Return the active bearer token digest, reloading from `http.token` when `store-rekey
    /// hostKeys=true` advances `http.token.generation` and validating that the cached digest still
    /// matches the published `http.token` on disk. Fails closed (`None`) if `state`, `state/keys`,
    /// `http.token`, or `http.token.generation` is a FIFO, symlink, overly permissive, deleted,
    /// replaced without advancing a matching marker, or mismatched.
    pub(super) fn current_digest(&self) -> Option<[u8; 32]> {
        match self.resolve_digest() {
            DigestState::Active(digest) => Some(digest),
            DigestState::Superseded(_) | DigestState::Unavailable => None,
        }
    }

    fn challenge_digest(&self) -> Option<[u8; 32]> {
        match self.resolve_digest() {
            DigestState::Active(digest) | DigestState::Superseded(digest) => Some(digest),
            DigestState::Unavailable => None,
        }
    }

    /// Whether the request carries the token. Both sides are hashed first, so the comparison's
    /// time does not depend on how much of the token matches.
    pub(super) fn permits(&self, headers: &HeaderMap) -> bool {
        let Some(value) = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
        else {
            return false;
        };
        let Some((scheme, presented)) = value.split_once(' ') else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case("bearer") {
            return false;
        }
        let Some(expected) = self.current_digest() else {
            return false;
        };
        let presented: [u8; 32] = Sha256::digest(presented.trim().as_bytes()).into();
        ct_eq_32(&presented, &expected)
    }

    pub(super) fn refuse(&self, headers: &HeaderMap) -> Response {
        let mut response = json_response(StatusCode::UNAUTHORIZED, &self.refusal);
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            header::HeaderValue::from_static("Bearer realm=\"umbel\""),
        );
        if let Some(&addr) = self.bound_addr.get()
            && let Some(nonce_hex) = headers
                .get(LOOPBACK_CHALLENGE_HEADER)
                .and_then(|value| value.to_str().ok())
            && let Some(nonce) = decode_hex32(nonce_hex)
            && let Some(digest) = self.challenge_digest()
        {
            let proof = hex_lower(&challenge_mac(&digest, addr, &nonce));
            if let Ok(value) = header::HeaderValue::from_str(&proof) {
                response
                    .headers_mut()
                    .insert(LOOPBACK_CHALLENGE_PROOF_HEADER, value);
            }
        }
        response
    }
}

/// Host-owned request extension inserted by [`require_bearer`] only after validating the
/// workspace's mode-`none` bearer token (#4672). A directly served `Host::mcp_server()` without
/// Umbel's HTTP router never attaches this, so `for_of_local` refuses unauthenticated HTTP calls.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LoopbackBearerVerified;

pub(super) async fn require_bearer(
    State(bearer): State<Arc<Bearer>>,
    mut request: Request,
    next: Next,
) -> Response {
    request.extensions_mut().remove::<LoopbackBearerVerified>();
    if bearer.permits(request.headers()) {
        request.extensions_mut().insert(LoopbackBearerVerified);
        next.run(request).await
    } else {
        bearer.refuse(request.headers())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_startup_race_adopts_bound_generation_pair_and_rejects_revoked_token() {
        let dir = tempfile::tempdir().unwrap();
        let keys_dir = dir.path();
        let old_token = "a".repeat(64);
        let new_token = "b".repeat(64);
        let gen_hex = "0123456789abcdef0123456789abcdef";
        let tag = compute_generation_binding(gen_hex, &new_token);
        let token_path = keys_dir.join("http.token");
        let gen_path = keys_dir.join(HTTP_TOKEN_GENERATION_FILE);
        std::fs::write(&token_path, &new_token).unwrap();
        std::fs::write(&gen_path, format!("{gen_hex}:{}", hex_lower(&tag))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
            std::fs::set_permissions(&gen_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let bearer = Bearer::new(&old_token, &token_path, Arc::new(OnceLock::new()));
        let expected_new: [u8; 32] = Sha256::digest(new_token.as_bytes()).into();
        let old_digest: [u8; 32] = Sha256::digest(old_token.as_bytes()).into();
        assert_eq!(bearer.current_digest(), Some(expected_new));
        assert_ne!(bearer.current_digest(), Some(old_digest));
        let mut old_headers = HeaderMap::new();
        old_headers.insert(
            header::AUTHORIZATION,
            header::HeaderValue::from_str(&format!("Bearer {old_token}")).unwrap(),
        );
        let mut new_headers = HeaderMap::new();
        new_headers.insert(
            header::AUTHORIZATION,
            header::HeaderValue::from_str(&format!("Bearer {new_token}")).unwrap(),
        );
        assert!(
            !bearer.permits(&old_headers),
            "revoked startup token must be refused by permits()"
        );
        assert!(
            bearer.permits(&new_headers),
            "rotated token adopted at startup must be accepted by permits()"
        );

        let bad_gen = "fedcba9876543210fedcba9876543210";
        let bogus_tag = compute_generation_binding(bad_gen, &"c".repeat(64));
        std::fs::write(&gen_path, format!("{bad_gen}:{}", hex_lower(&bogus_tag))).unwrap();
        assert!(
            bearer.current_digest().is_none(),
            "mismatched generation binding tag must fail closed"
        );
        assert!(
            !bearer.permits(&new_headers),
            "mismatched generation binding tag must be refused by permits()"
        );

        // Production `Bearer::new` is unconditionally disk-backed even if `http.token` was absent
        // or unreadable at construction time: it must fail closed rather than silently trusting
        // the cached startup token.
        let missing_path = keys_dir.join("missing.token");
        let missing_bearer = Bearer::new(&old_token, &missing_path, Arc::new(OnceLock::new()));
        assert!(
            !missing_bearer.permits(&old_headers),
            "production bearer must fail closed when token file is missing on disk"
        );
    }

    #[cfg(unix)]
    #[test]
    fn bearer_refuses_fifo_and_wide_permissions_without_stalling() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let dir = tempfile::tempdir().unwrap();
        let keys_dir = dir.path();
        let token = "d".repeat(64);
        let token_path = keys_dir.join("http.token");
        let gen_path = keys_dir.join(HTTP_TOKEN_GENERATION_FILE);
        std::fs::write(&token_path, &token).unwrap();
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let status = Command::new("mkfifo")
            .arg(&gen_path)
            .status()
            .expect("spawn mkfifo");
        assert!(status.success(), "mkfifo failed");

        let start = std::time::Instant::now();
        let bearer = Bearer::new(&token, &token_path, Arc::new(OnceLock::new()));
        assert!(
            bearer.current_digest().is_none(),
            "FIFO at http.token.generation must fail closed"
        );
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "FIFO check must not block authentication"
        );

        std::fs::remove_file(&gen_path).unwrap();
        let gen_hex = "11111111111111111111111111111111";
        let tag = compute_generation_binding(gen_hex, &token);
        std::fs::write(&gen_path, format!("{gen_hex}:{}", hex_lower(&tag))).unwrap();
        std::fs::set_permissions(&gen_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(
            bearer.current_digest().is_none(),
            "group/world-readable http.token.generation (0644) must fail closed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn host_http_server_refuses_fifo_symlink_state_symlink_and_wide_http_token() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::process::Command;

        let valid_token = "a".repeat(64);
        let dir = tempfile::tempdir().unwrap();
        let ws_root = dir.path();
        crate::Workspace::init(ws_root, None).expect("init workspace");
        let keys_dir = ws_root.join("state").join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let token_path = keys_dir.join("http.token");
        let _ = std::fs::remove_file(&token_path);

        // 1. FIFO at `http.token` with no writer must be refused immediately without stalling.
        let status = Command::new("mkfifo")
            .arg(&token_path)
            .status()
            .expect("run mkfifo");
        assert!(status.success(), "mkfifo failed");
        let host = crate::HostBuilder::open(ws_root)
            .expect("open host builder")
            .seal()
            .expect("seal host");
        let started = std::time::Instant::now();
        let err = match host.http_server() {
            Ok(_) => panic!("FIFO http.token must be refused at startup"),
            Err(e) => e,
        };
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert_eq!(err.code(), "WORKSPACE_KEY_INVALID");

        // 2. Symlinked `http.token` must be refused at startup.
        std::fs::remove_file(&token_path).unwrap();
        let outside = dir.path().join("outside.token");
        std::fs::write(&outside, &valid_token).unwrap();
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&outside, &token_path).unwrap();
        let err = match host.http_server() {
            Ok(_) => panic!("symlinked http.token must be refused at startup"),
            Err(e) => e,
        };
        assert_eq!(err.code(), "WORKSPACE_KEY_INVALID");

        // 3. Overly permissive (0644) `http.token` must be refused at startup.
        std::fs::remove_file(&token_path).unwrap();
        std::fs::write(&token_path, &valid_token).unwrap();
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let err = match host.http_server() {
            Ok(_) => panic!("0644 http.token must be refused at startup"),
            Err(e) => e,
        };
        assert_eq!(err.code(), "WORKSPACE_KEY_INVALID");

        // 4. Mode 0600 regular `http.token` starts cleanly.
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(
            host.http_server().is_ok(),
            "regular 0600 http.token must start cleanly"
        );

        // 5. Symlinked `state` directory must be refused at startup (Astra Blocker 3).
        let state_dir = ws_root.join("state");
        let moved_state = dir.path().join("external-state");
        std::fs::rename(&state_dir, &moved_state).unwrap();
        symlink(&moved_state, &state_dir).unwrap();
        let err = match host.http_server() {
            Ok(_) => panic!("symlinked state dir must be refused at startup"),
            Err(e) => e,
        };
        assert_eq!(err.code(), "WORKSPACE_KEY_INVALID");
    }

    #[test]
    fn running_router_revokes_old_token_on_partial_rotation_and_delete_recovery_clears_stale_marker()
     {
        use axum::body::Body;
        use axum::http::Request as HttpRequest;
        use tower::ServiceExt as _;

        let dir = tempfile::tempdir().unwrap();
        let ws_root = dir.path();
        crate::Workspace::init(ws_root, None).expect("init workspace");
        let host = crate::HostBuilder::open(ws_root)
            .expect("open host")
            .seal()
            .expect("seal host");
        let rt = tokio::runtime::Runtime::new().unwrap();

        // First startup creates `http.token` via anchored nonblocking creation.
        let router = host.http_router().expect("first startup router");
        let token_path = ws_root.join("state").join("keys").join("http.token");
        let marker_path = ws_root
            .join("state")
            .join("keys")
            .join(HTTP_TOKEN_GENERATION_FILE);
        let tok1 = std::fs::read_to_string(&token_path).unwrap();

        // Publish a bound generation marker for `tok1`, confirm running router accepts `tok1`.
        let gen1 = "11111111111111111111111111111111";
        let tag1 = compute_generation_binding(gen1, tok1.trim());
        std::fs::write(&marker_path, format!("{gen1}:{}", hex_lower(&tag1))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&marker_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        rt.block_on(async {
            let req = HttpRequest::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {}", tok1.trim()))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(req).await.unwrap().status(),
                StatusCode::OK
            );
        });

        // Astra Blocker 1: simulate partial rotation where `http.token` replaced with `tok2`
        // while `http.token.generation` stayed at `gen1`. The ALREADY-RUNNING router MUST
        // immediately reject the revoked old token `tok1` AND reject `tok2` until marker matches!
        let tok2 = "2".repeat(64);
        std::fs::write(&token_path, &tok2).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        rt.block_on(async {
            let req_old = HttpRequest::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {}", tok1.trim()))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(req_old).await.unwrap().status(),
                StatusCode::UNAUTHORIZED,
                "running server must revoke old token once http.token changed even if marker stayed stale"
            );
            let req_new = HttpRequest::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {tok2}"))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(req_new).await.unwrap().status(),
                StatusCode::UNAUTHORIZED,
                "running server must fail closed until marker matches new token"
            );
        });

        // Republish matching marker `gen2` for `tok2`: the SAME running router now accepts `tok2`!
        let gen2 = "22222222222222222222222222222222";
        let tag2 = compute_generation_binding(gen2, &tok2);
        std::fs::write(&marker_path, format!("{gen2}:{}", hex_lower(&tag2))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&marker_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        rt.block_on(async {
            let req_ok = HttpRequest::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {tok2}"))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(req_ok).await.unwrap().status(),
                StatusCode::OK,
                "same running router must accept tok2 once matching marker is republished"
            );
        });

        // Opus Blocker 1: delete `http.token` while `http.token.generation` (`gen2`) still exists,
        // then restart `Host::http_router()`. Startup creates a fresh token AND clears the stale
        // marker so the restarted server accepts the new token with 200 OK (no lockout!).
        std::fs::remove_file(&token_path).unwrap();
        let restarted = host
            .http_router()
            .expect("restarted router after token delete");
        let tok3 = std::fs::read_to_string(&token_path).unwrap();
        assert_ne!(tok3.trim(), tok2);
        assert!(
            !marker_path.exists(),
            "stale generation marker must be cleared on fresh token creation"
        );
        rt.block_on(async {
            let req = HttpRequest::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {}", tok3.trim()))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                restarted.oneshot(req).await.unwrap().status(),
                StatusCode::OK,
                "restarted server after deleting http.token must accept recreated token"
            );
        });
    }

    #[test]
    fn first_use_http_token_refuses_active_state_move_marker_and_lock() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\n\n[spaces.main]\ntitle = \"Main\"\n",
        )
        .unwrap();
        let located = crate::workspace::Located {
            root: dir.path().to_path_buf(),
            found_by: crate::workspace::FoundBy::Flag,
        };
        let ws = crate::workspace::Workspace::open_located_without_state_init(
            &located,
            &crate::workspace::Overrides::default(),
        )
        .unwrap();
        let state_dir = dir.path().join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let marker = state_dir.join("state-move.json");
        std::fs::write(&marker, b"{}").unwrap();

        let marker_err = load_startup_http_token(&ws).expect_err(
            "load_startup_http_token must refuse first-use creation when state-move.json exists",
        );
        assert!(
            marker_err.to_string().contains("WORKSPACE_LOCK_TIMEOUT")
                || marker_err.to_string().contains("state-move"),
            "unexpected marker error: {marker_err}"
        );
        assert!(!state_dir.join("keys").join("http.token").exists());
        std::fs::remove_file(&marker).unwrap();

        let locks_dir = state_dir.join("locks");
        std::fs::create_dir_all(&locks_dir).unwrap();
        let lock_file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(locks_dir.join("state-move.lock"))
            .unwrap();
        lock_file.lock().unwrap();

        let lock_err = load_startup_http_token(&ws).expect_err(
            "load_startup_http_token must refuse first-use creation while state-move.lock is held",
        );
        assert!(
            lock_err.to_string().contains("state-move")
                || lock_err.to_string().contains("WORKSPACE_LOCK_TIMEOUT"),
            "unexpected lock error: {lock_err}"
        );
        assert!(
            !state_dir.join("keys").exists(),
            "state/keys directory must not be created while state-move.lock is held"
        );
        drop(lock_file);
    }
}
