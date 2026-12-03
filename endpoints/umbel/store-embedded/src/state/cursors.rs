//! Embedded [`CursorStore`] over `state/spaces/<space>/cursors/<cursor-key>.json` (phase 0
//! specification, section 6; phase 6, section 3.1): one file per space, principal and consumer,
//! as `schemas/cursor-file.v0.json` gives it, written by atomic rename.
//!
//! `<cursor-key>` is the lowercase hex SHA-256 the host derives from the principal and the
//! consumer, so no caller-chosen string becomes a path; this store refuses any other key, and
//! any space id outside `^[a-z][a-z0-9-]{0,62}$`. No lock: the last writer wins, and a reader sees
//! the old file or the new one, never a mix. The file is pretty-printed JSON with a final newline.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use umbel_store::state::{CursorRecord, CursorStore, StateError, StateResult, StoredCursor};

use super::{check_blocking, state_failed, valid_space};

const STORE: &str = "cursors";
/// The length of a cursor key: a SHA-256 in lowercase hex.
const KEY_CHARS: usize = 64;

/// The event cursors of one workspace, as files under `state/spaces/`.
#[derive(Debug, Clone)]
pub struct FileCursors {
    spaces_dir: PathBuf,
}

impl FileCursors {
    /// The cursors under `spaces_dir` (`state/spaces/`). Nothing is read or created until a call.
    #[must_use]
    pub fn new(spaces_dir: &Path) -> Self {
        Self {
            spaces_dir: spaces_dir.to_path_buf(),
        }
    }

    /// `state/spaces/<space>/cursors/`.
    ///
    /// # Errors
    /// [`StateError::Invalid`] for a space id that is not one.
    pub fn dir(&self, space: &str) -> StateResult<PathBuf> {
        valid_space(space)?;
        Ok(self.spaces_dir.join(space).join("cursors"))
    }

    /// `state/spaces/<space>/cursors/<key>.json`.
    ///
    /// # Errors
    /// [`StateError::Invalid`] for a space id or a key that is not one.
    pub fn file(&self, space: &str, key: &str) -> StateResult<PathBuf> {
        valid_key(key)?;
        Ok(self.dir(space)?.join(format!("{key}.json")))
    }
}

/// A cursor key: 64 lowercase hex characters.
fn valid_key(key: &str) -> StateResult<()> {
    if key.len() == KEY_CHARS && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(())
    } else {
        Err(StateError::invalid(
            "a cursor key is 64 lowercase hex characters",
        ))
    }
}

/// The record in the file at `path` (`None` when absent).
fn read_file(path: &Path, key: &str) -> StateResult<Option<CursorRecord>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(state_failed(STORE, format!("{key}.json: {error}"))),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| StateError::Corrupt {
            store: STORE,
            message: format!("{key}.json: not a cursor file: {error}"),
        })
}

impl CursorStore for FileCursors {
    fn read(
        &self,
        space: &str,
        key: &str,
        legacy_keys: &[String],
    ) -> StateResult<Option<StoredCursor>> {
        check_blocking(STORE)?;
        for key in std::iter::once(key).chain(legacy_keys.iter().map(String::as_str)) {
            if let Some(record) = read_file(&self.file(space, key)?, key)? {
                return Ok(Some(StoredCursor {
                    key: key.to_owned(),
                    record,
                }));
            }
        }
        Ok(None)
    }

    fn write(&self, space: &str, key: &str, record: &CursorRecord) -> StateResult<()> {
        check_blocking(STORE)?;
        let target = self.file(space, key)?;
        let dir = self.dir(space)?;
        // Always open/create `state/locks/state-move.lock` and hold a shared lock through the
        // atomic rename so `store-move --state` can never race a concurrent first cursor write.
        let _move_shared_guard = if self.spaces_dir.file_name().and_then(|name| name.to_str())
            == Some("spaces")
            && let Some(state_dir) = self.spaces_dir.parent()
        {
            Some(super::acquire_state_write_guard(state_dir, STORE)?)
        } else {
            None
        };
        let failed = |error: std::io::Error| state_failed(STORE, format!("{key}.json: {error}"));
        let mut text = serde_json::to_string_pretty(record)
            .map_err(|error| state_failed(STORE, format!("{key}.json: {error}")))?;
        text.push('\n');
        fs::create_dir_all(&dir).map_err(|error| state_failed(STORE, error))?;
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix).map_err(|error| {
            state_failed(STORE, format!("{key}.json: no random bytes: {error}"))
        })?;
        let suffix: String = suffix.iter().map(|byte| format!("{byte:02x}")).collect();
        let temporary = dir.join(format!(".{key}.{}.{suffix}.tmp", std::process::id()));
        let written = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .and_then(|mut handle| {
                handle
                    .write_all(text.as_bytes())
                    .and_then(|()| handle.sync_all())
            })
            .and_then(|()| fs::rename(&temporary, &target));
        if let Err(error) = written {
            let _ = fs::remove_file(&temporary);
            return Err(failed(error));
        }
        Ok(())
    }
}
