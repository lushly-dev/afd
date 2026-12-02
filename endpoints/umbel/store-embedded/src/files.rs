//! Private directories and files (mode 0700 and 0600 on Unix), for a space's stores and the
//! host-state stores alike.

use std::fs::{DirBuilder, OpenOptions};
use std::path::Path;

/// Create `dir` recursively with mode `0700` on Unix, narrowing permissions if wider.
pub(crate) fn ensure_dir_private(dir: &Path) -> std::io::Result<()> {
    if !dir.is_dir() {
        let mut builder = DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(dir)?;
    }
    restrict_mode(dir, 0o700)
}

/// Create `path` (if missing, without truncating) with mode `0600` on Unix, narrowing if wider.
pub(crate) fn ensure_file_private(path: &Path) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?;
    restrict_mode(path, 0o600)
}

/// Clear every permission bit outside `mode` on Unix.
pub(crate) fn restrict_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let current = fs::metadata(path)?.permissions().mode();
        if current & 0o777 & !mode != 0 {
            fs::set_permissions(path, fs::Permissions::from_mode(current & 0o777 & mode))?;
        }
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}
