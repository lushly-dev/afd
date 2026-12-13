//! Private directories and files (mode 0700 and 0600 on Unix; protected owner-only DACL on
//! Windows), for a space's stores and the host-state stores alike.

#[cfg(not(windows))]
use std::fs::{DirBuilder, OpenOptions};
use std::path::Path;

/// Create `dir` recursively with owner-only permissions (`0700` on Unix, protected owner-only
/// `(OI)(CI)` DACL on Windows), narrowing permissions if wider.
///
/// On Windows, an existing directory reparse point (symbolic link or junction) resolving to an
/// existing directory is left untouched rather than following the link to rewrite an external
/// target's ACL: managed files created beneath it still receive protected owner-only DACLs, and
/// callers that detect redirected space/store links (#4520) remain able to open through them.
#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
pub(crate) fn ensure_dir_private(dir: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if is_existing_dir_reparse_point(dir)? {
            return Ok(());
        }
        umbel_windows::security::ensure_owner_only_dir(dir)
    }
    #[cfg(not(windows))]
    {
        if !dir.is_dir() {
            let mut builder = DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            builder.create(dir)?;
        }
        restrict_mode(dir, 0o700)
    }
}

#[cfg(windows)]
#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
fn is_existing_dir_reparse_point(dir: &Path) -> std::io::Result<bool> {
    use std::os::windows::fs::MetadataExt as _;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const DIR_REPARSE_POINT: u32 = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT;
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    };
    if meta.file_attributes() & DIR_REPARSE_POINT != DIR_REPARSE_POINT {
        return Ok(false);
    }
    Ok(std::fs::metadata(dir).is_ok_and(|target| target.is_dir()))
}

/// Create `path` (if missing, without truncating) with owner-only permissions (`0600` on Unix,
/// protected owner-only DACL on Windows), narrowing if wider.
#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
pub(crate) fn ensure_file_private(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        umbel_windows::security::ensure_owner_only_file(path)
    }
    #[cfg(not(windows))]
    {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(false);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(path)?;
        restrict_mode(path, 0o600)
    }
}

/// Clear every permission bit outside `mode` on Unix, or narrow the DACL to owner-only on Windows.
#[cfg(any(not(windows), feature = "store"))]
#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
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
    #[cfg(windows)]
    {
        let _ = mode;
        umbel_windows::security::restrict_to_owner_only(path)?;
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (path, mode);
    Ok(())
}
