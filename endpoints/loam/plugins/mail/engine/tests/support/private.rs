//! Who may use a file or directory the engine made. A failure names the line
//! that asked, not the path.
#![allow(clippy::expect_used, dead_code, unreachable_pub)]

use std::path::Path;

/// Fails unless `path` is a file, and no link to one, that is its owner's
/// alone: mode `0600`, and on Windows an access list that names only the owner.
#[track_caller]
pub fn assert_private_file(path: &Path) {
    let metadata = path.symlink_metadata().expect("metadata");
    assert!(metadata.is_file(), "it is not a file");
    assert_private(path, &metadata, 0o600);
}

/// Fails unless `path` is a directory, and no link to one, that is its
/// owner's alone: mode `0700`, and on Windows an access list that names only
/// the owner, for what is made in it too.
#[track_caller]
pub fn assert_private_dir(path: &Path) {
    let metadata = path.symlink_metadata().expect("metadata");
    assert!(metadata.is_dir(), "it is not a directory");
    assert_private(path, &metadata, 0o700);
}

/// Lets everyone read what is at `path`, by an entry of its own on Windows.
pub fn open_to_others(path: &Path) {
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = path.metadata().expect("metadata");
        let mode = if metadata.is_dir() { 0o755 } else { 0o644 };
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("its mode");
    }
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").expect("SystemRoot");
        let icacls = Path::new(&root).join("System32/icacls.exe");
        let granted = std::process::Command::new(icacls)
            .arg(path)
            .args(["/grant", "*S-1-1-0:R"])
            .output()
            .expect("icacls runs");
        assert!(granted.status.success(), "{granted:?}");
        assert!(!loam_mail_windows::is_owner_only(path).expect("its access list"));
    }
}

#[cfg(not(windows))]
#[track_caller]
fn assert_private(_path: &Path, metadata: &std::fs::Metadata, expected: u32) {
    use std::os::unix::fs::PermissionsExt;
    let mode = metadata.permissions().mode() & 0o777;
    assert_eq!(mode, expected, "its mode, {mode:o}, is not {expected:o}");
}

#[cfg(windows)]
#[track_caller]
fn assert_private(path: &Path, _metadata: &std::fs::Metadata, _expected: u32) {
    assert!(
        loam_mail_windows::is_owner_only(path).expect("its access list"),
        "it is open to others"
    );
}
