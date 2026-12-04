//! Directories for the integration tests, made with mode `0755` on Unix, so the umask can only
//! narrow them and they are never group- or world-writable (#4051). The desktop refuses a data or
//! lock directory its group or others can write, so a test directory made with the default mode
//! under a umask of `0002` (`0775`) failed closed where CI's `0022` passed.
//! The crate's own tests use `crate::test_dir`, which does the same.

pub fn test_dir() -> tempfile::TempDir {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o755));
    }
    builder.tempdir().expect("test directory")
}

/// `std::fs::create_dir_all` with each new directory made with mode `0755` on Unix (at most `0755`).
#[allow(dead_code)] // bridge, origin and store make no subdirectories.
pub fn create_dir_all(path: impl AsRef<std::path::Path>) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o755);
    }
    builder.create(path)
}
