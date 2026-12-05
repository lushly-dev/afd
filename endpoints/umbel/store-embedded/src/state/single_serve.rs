//! Whether a `single`-mode server holds the workspace (#4251).

use super::{SINGLE_SERVE_LOCK_REL, open_state_lock_file_nofollow};

/// Whether a `single`-mode server (`serve --http` or `serve --mcp`) holds
/// `state/locks/single-serve.lock` now, for a backup to say it was taken live. It takes the lock
/// exclusively without waiting and releases it at once. It creates nothing: a workspace whose
/// lock file does not exist has never served and answers `false`, as does one whose lock file
/// cannot be opened. For that instant a single-mode serve guard taken at the same moment is
/// refused, and a running `store-move --state`, which holds the lock exclusively, also answers
/// `true`.
#[must_use]
pub fn single_serve_running(state_dir: &std::path::Path) -> bool {
    let path = state_dir.join(SINGLE_SERVE_LOCK_REL);
    if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
        return false;
    }
    let Ok(file) = open_state_lock_file_nofollow(state_dir, SINGLE_SERVE_LOCK_REL, "backup") else {
        return false;
    };
    matches!(file.try_lock(), Err(std::fs::TryLockError::WouldBlock))
}
