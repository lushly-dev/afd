//! Embedded [`KeyStore`] over `state/keys/` (phase 2 specification, section 2; phase 6, sections
//! 3.1 and 5.5): one file per key, `<name>.key` (at least [`KEY_BYTES`] raw bytes) or
//! `<name>.token` ([`TOKEN_CHARS`] lowercase hex characters, `http.token`).
//!
//! Several processes may open a new workspace at once. A key is written whole to a temporary file
//! in the same directory (mode 0600 on Unix), synced, and then hard-linked to its final name,
//! which fails with `AlreadyExists` exactly as `create_new` does when another process won. A
//! reader never sees a partly written key, and every process ends with the winner's bytes. A key
//! that exists is never replaced, a short or malformed one included: that is the operator's to
//! repair.
//!
//! The directory is the caller's: this store creates key files in it, never the directory, so a
//! workspace that has not been opened gets no `state/keys/` from a read.

use std::fs;
#[cfg(not(windows))]
use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use umbel_store::state::{KEY_BYTES, KeyStore, StateError, StateResult, TOKEN_CHARS};

use super::{check_blocking, state_failed};

const STORE: &str = "keys";
/// The longest key name.
const MAX_NAME_CHARS: usize = 32;

/// The host keys of one workspace, as files in `state/keys/`.
#[derive(Debug, Clone)]
pub struct FileKeys {
    dir: PathBuf,
}

impl FileKeys {
    /// The keys in `dir` (`state/keys/`). Nothing is read or created until a call.
    #[must_use]
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
        }
    }

    fn acquire_move_guard(&self) -> StateResult<Option<crate::state::StateMoveWriteGuard>> {
        if self.dir.file_name().is_some_and(|n| n == "keys")
            && let Some(state_dir) = self.dir.parent()
            && state_dir.is_dir()
        {
            return crate::state::acquire_state_write_guard(state_dir, STORE).map(Some);
        }
        Ok(None)
    }

    /// The file that holds the key `name`: `<dir>/<name>.key`.
    ///
    /// # Errors
    /// [`StateError::Invalid`] for a name that is not 1 to 32 characters of `[a-z0-9-]`
    /// beginning with a letter.
    pub fn key_path(&self, name: &str) -> StateResult<PathBuf> {
        valid_name(name)?;
        Ok(self.dir.join(format!("{name}.key")))
    }

    /// The file that holds the token `name`: `<dir>/<name>.token`.
    ///
    /// # Errors
    /// As [`Self::key_path`].
    pub fn token_path(&self, name: &str) -> StateResult<PathBuf> {
        valid_name(name)?;
        Ok(self.dir.join(format!("{name}.token")))
    }

    /// Read the token `name` without creating it (`None` when absent).
    ///
    /// # Errors
    /// [`StateError::Corrupt`] for a token that is not [`TOKEN_CHARS`] lowercase hex characters,
    /// [`StateError::Failed`] when it cannot be read.
    pub fn read_token(&self, name: &str) -> StateResult<Option<String>> {
        check_blocking(STORE)?;
        let path = self.token_path(name)?;
        read_token_at(&path)
    }
}

/// `name` is 1 to [`MAX_NAME_CHARS`] of `[a-z0-9-]`, beginning with a letter: never a path.
fn valid_name(name: &str) -> StateResult<()> {
    let mut chars = name.chars();
    let well_formed = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && name.len() <= MAX_NAME_CHARS
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if well_formed {
        Ok(())
    } else {
        Err(StateError::invalid(format!(
            "`{name}` is not a key name: use 1 to {MAX_NAME_CHARS} characters of [a-z0-9-], beginning with a letter"
        )))
    }
}

/// The file name of `path`, for messages that name files, not paths.
fn file_name(path: &Path) -> String {
    path.file_name()
        .map_or_else(String::new, |name| name.to_string_lossy().into_owned())
}

fn failed(path: &Path, error: impl std::fmt::Display) -> StateError {
    state_failed(STORE, format!("{}: {error}", file_name(path)))
}

/// Read the key at `path` (`None` when absent) and check its length.
fn read_key_at(path: &Path) -> StateResult<Option<Vec<u8>>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(failed(path, error)),
    };
    if bytes.len() < KEY_BYTES {
        return Err(StateError::Corrupt {
            store: STORE,
            message: format!(
                "it holds {} bytes; a key needs at least {KEY_BYTES}",
                bytes.len()
            ),
        });
    }
    Ok(Some(bytes))
}

/// Read the token at `path` (`None` when absent) and check its shape.
fn read_token_at(path: &Path) -> StateResult<Option<String>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(failed(path, error)),
    };
    let well_formed = bytes.len() == TOKEN_CHARS
        && bytes
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    if !well_formed {
        return Err(StateError::Corrupt {
            store: STORE,
            message: format!("a token is {TOKEN_CHARS} lowercase hex characters"),
        });
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn random(bytes: &mut [u8], path: &Path) -> StateResult<()> {
    getrandom::fill(bytes).map_err(|error| failed(path, format!("no random bytes: {error}")))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Write `content` to `path` unless the file already exists; either way `path` exists after.
fn create_once(path: &Path, content: &[u8]) -> StateResult<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let mut suffix = [0u8; 8];
    random(&mut suffix, path)?;
    let temporary = dir.join(format!(
        ".{}.{}.{}.tmp",
        file_name(path),
        std::process::id(),
        hex(&suffix)
    ));
    #[cfg(windows)]
    let mut file = umbel_windows::security::create_owner_only_file(&temporary)
        .map_err(|error| failed(path, error))?;
    #[cfg(not(windows))]
    let mut file = {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options
            .open(&temporary)
            .map_err(|error| failed(path, error))?
    };
    let written = file.write_all(content).and_then(|()| file.sync_all());
    drop(file);
    let linked = written.and_then(|()| fs::hard_link(&temporary, path));
    // Best effort: a leftover temporary file holds key bytes only until the next open.
    let _ = fs::remove_file(&temporary);
    match linked {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(failed(path, error)),
    }
}

impl KeyStore for FileKeys {
    fn ensure_key(&self, name: &str) -> StateResult<Vec<u8>> {
        check_blocking(STORE)?;
        let path = self.key_path(name)?;
        if !path.exists() {
            let _move_guard = self.acquire_move_guard()?;
            if !path.exists() {
                let mut bytes = [0u8; KEY_BYTES];
                random(&mut bytes, &path)?;
                create_once(&path, &bytes)?;
            }
        }
        #[cfg(windows)]
        umbel_windows::security::restrict_to_owner_only(&path)
            .map_err(|error| failed(&path, error))?;
        read_key_at(&path)?.ok_or_else(|| failed(&path, "it was removed as it was created"))
    }

    fn read_key(&self, name: &str) -> StateResult<Option<Vec<u8>>> {
        check_blocking(STORE)?;
        read_key_at(&self.key_path(name)?)
    }

    fn ensure_token(&self, name: &str) -> StateResult<String> {
        check_blocking(STORE)?;
        let path = self.token_path(name)?;
        if !path.exists() {
            let _move_guard = self.acquire_move_guard()?;
            if !path.exists() {
                let mut bytes = [0u8; KEY_BYTES];
                random(&mut bytes, &path)?;
                create_once(&path, hex(&bytes).as_bytes())?;
            }
        }
        #[cfg(windows)]
        umbel_windows::security::restrict_to_owner_only(&path)
            .map_err(|error| failed(&path, error))?;
        read_token_at(&path)?.ok_or_else(|| failed(&path, "it was removed as it was created"))
    }
}
