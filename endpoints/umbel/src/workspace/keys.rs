//! Race-safe key files (specification section 2), through the embedded backend's
//! [`FileKeys`], the one implementation of `state/keys/` (phase 6, section 3.1; #3284).
//!
//! Several processes may open a new workspace at once. A key is written to a temporary file in
//! the same directory (mode 0600 on Unix) and then hard-linked to its final name, which fails
//! with `AlreadyExists` exactly as `create_new` does when another process won. A reader never
//! sees a partly written key, and every process ends with the winner's bytes.

use std::io::ErrorKind;
use std::path::Path;

use umbel_store::state::{KeyStore, StateError};
use umbel_store_embedded::state::FileKeys;

use super::error::WorkspaceError;

/// The size of the approval and confirmation keys, and the minimum a key file may hold.
pub const KEY_BYTES: usize = umbel_store::state::KEY_BYTES;
/// The length of `http.token`: 32 random bytes as lowercase hex.
pub const TOKEN_CHARS: usize = umbel_store::state::TOKEN_CHARS;

/// The store holding `path` (`<dir>/<name>.key` or `<dir>/<name>.token`) and the key's name.
fn store_of(path: &Path) -> (FileKeys, String) {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    (FileKeys::new(dir), name)
}

/// A key store's failure as the workspace reports it, naming `path`.
fn workspace_error(path: &Path, error: StateError) -> WorkspaceError {
    let file = path
        .file_name()
        .map(|name| format!("{}: ", name.to_string_lossy()))
        .unwrap_or_default();
    match error {
        StateError::Corrupt { message, .. } => WorkspaceError::key_invalid(path, message),
        StateError::Failed { message, .. } | StateError::Unavailable { message, .. } => {
            let message = message.strip_prefix(&file).unwrap_or(&message).to_owned();
            WorkspaceError::unwritable(path, message)
        }
        other => WorkspaceError::unwritable(path, other),
    }
}

/// Run a key store call where it is made, as the host always read its key files: one small
/// local file, from setup code and requests alike (a Tokio `LocalSet` included, where moving it
/// off the runtime is not allowed), so the store's blocking check is told it may block here. A
/// key store that waits on a network is called off the runtime instead (the specification's
/// follow-ups).
fn inline<T>(
    path: &Path,
    work: impl FnOnce(&FileKeys, &str) -> Result<T, StateError>,
) -> Result<T, WorkspaceError> {
    let (store, name) = store_of(path);
    umbel_store::blocking::in_blocking(|| work(&store, &name))
        .map_err(|error| workspace_error(path, error))
}

/// Read the key at `path`, creating it first when missing.
pub(crate) fn ensure_key(path: &Path) -> Result<Vec<u8>, WorkspaceError> {
    inline(path, |store, name| store.ensure_key(name))
}

/// Read `http.token`, creating it first when missing.
pub(crate) fn ensure_token(path: &Path) -> Result<String, WorkspaceError> {
    inline(path, |store, name| store.ensure_token(name))
}

/// Read a key file and check its length.
pub(crate) fn read_key(path: &Path) -> Result<Vec<u8>, WorkspaceError> {
    inline(path, |store, name| store.read_key(name))?.ok_or_else(|| {
        WorkspaceError::unwritable(
            path,
            std::io::Error::new(ErrorKind::NotFound, "the file does not exist"),
        )
    })
}

/// Read `http.token` and check its shape.
pub(crate) fn read_token(path: &Path) -> Result<String, WorkspaceError> {
    inline(path, |store, name| store.read_token(name))?.ok_or_else(|| {
        WorkspaceError::unwritable(
            path,
            std::io::Error::new(ErrorKind::NotFound, "the file does not exist"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_key_is_created_once_and_read_after() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.key");
        let first = ensure_key(&path).unwrap();
        assert_eq!(first.len(), KEY_BYTES);
        assert_eq!(ensure_key(&path).unwrap(), first);
        let leftovers: Vec<_> = fs::read_dir(dir.path()).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no temporary file stays behind");
    }

    #[test]
    fn a_short_key_is_invalid_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.key");
        fs::write(&path, [0u8; 16]).unwrap();
        let error = ensure_key(&path).unwrap_err();
        assert_eq!(error.code(), "WORKSPACE_KEY_INVALID");
        assert!(error.message().contains("a.key"));
        assert_eq!(fs::read(&path).unwrap().len(), 16);
    }

    #[test]
    fn a_token_is_64_lowercase_hex_characters() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("http.token");
        let token = ensure_token(&path).unwrap();
        assert_eq!(token.len(), TOKEN_CHARS);
        fs::write(&path, "ABC").unwrap();
        assert_eq!(
            ensure_token(&path).unwrap_err().code(),
            "WORKSPACE_KEY_INVALID"
        );
    }

    #[test]
    fn a_key_is_read_inside_a_local_set_on_a_multi_thread_runtime() {
        // `block_in_place` panics in a `LocalSet`; a key read never moves off the runtime.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.key");
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .build()
            .unwrap();
        let local = tokio::task::LocalSet::new();
        let key = local
            .block_on(&runtime, async { ensure_key(&path) })
            .unwrap();
        assert_eq!(key.len(), KEY_BYTES);
        assert_eq!(read_key(&path).unwrap(), key);
    }
}
