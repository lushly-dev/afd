//! Handle-based regular-file readers with bounded reads and symlink/FIFO/reparse-point refusal.
//!
//! Shared across SQL dump verification (`verify.rs`), TLS CA bundle loading (`connect.rs`), and
//! host credential/config file loading (`umbel::backends`).

use std::fs::File;
use std::io::Read as _;
use std::path::Path;

use umbel_store::StoreError;
use zeroize::Zeroizing;

/// Open `path` without following symlinks/reparse points or blocking on FIFOs/devices, validate
/// the opened handle refers to a regular file, and optionally require owner-only (`0600`) mode on
/// Unix secret files.
fn open_regular_file_checked(
    path: &Path,
    label: &str,
    require_owner_only: bool,
) -> Result<File, StoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
        let flags = (rustix::fs::OFlags::NOFOLLOW
            | rustix::fs::OFlags::NONBLOCK
            | rustix::fs::OFlags::CLOEXEC)
            .bits() as i32;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(flags)
            .open(path)
            .map_err(|e| {
                StoreError::Invalid(format!("cannot open {label} `{}`: {e}", path.display()))
            })?;
        let meta = file.metadata().map_err(|e| {
            StoreError::Io(format!("cannot stat {label} `{}`: {e}", path.display()))
        })?;
        if !meta.file_type().is_file() || meta.file_type().is_fifo() {
            return Err(StoreError::Invalid(format!(
                "{label} `{}` must be a regular file",
                path.display()
            )));
        }
        if require_owner_only && (meta.permissions().mode() & 0o7777) != 0o600 {
            return Err(StoreError::Invalid(format!(
                "{label} `{}` must have exact mode 0600",
                path.display()
            )));
        }
        Ok(file)
    }
    #[cfg(windows)]
    {
        let _ = require_owner_only;
        umbel_windows::security::open_regular_file_no_reparse(path).map_err(|e| {
            StoreError::Invalid(format!("cannot open {label} `{}`: {e}", path.display()))
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = require_owner_only;
        let meta = std::fs::symlink_metadata(path).map_err(|e| {
            StoreError::Invalid(format!("cannot stat {label} `{}`: {e}", path.display()))
        })?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(StoreError::Invalid(format!(
                "{label} `{}` must be a regular file",
                path.display()
            )));
        }
        File::open(path).map_err(|e| {
            StoreError::Invalid(format!("cannot open {label} `{}`: {e}", path.display()))
        })
    }
}

/// Read at most `max_bytes` from a verified regular file at `path` (refusing symlinks, reparse
/// points, FIFOs, devices, and oversized files).
///
/// # Errors
/// [`StoreError::Invalid`] if `path` cannot be opened as a regular file, [`StoreError::TooLarge`]
/// if the file exceeds `max_bytes`, or [`StoreError::Io`] on read failure.
pub fn read_regular_file_capped(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, StoreError> {
    let file = open_regular_file_checked(path, label, false)?;
    let mut out = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|e| StoreError::Io(format!("cannot read {label} `{}`: {e}", path.display())))?;
    if out.len() as u64 > max_bytes {
        return Err(StoreError::TooLarge(format!(
            "{label} `{}` exceeds the {max_bytes}-byte limit",
            path.display()
        )));
    }
    Ok(out)
}

/// Read at most `max_bytes` from a secret file at `path` into a zeroizing buffer, refusing
/// symlinks, reparse points, FIFOs, devices, group/world-accessible Unix modes, and oversized
/// files.
///
/// # Errors
/// [`StoreError::Invalid`] if `path` is not an owner-only regular file, [`StoreError::TooLarge`]
/// if it exceeds `max_bytes`, or [`StoreError::Io`] on read failure.
pub fn read_secret_file_capped(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let file = open_regular_file_checked(path, label, true)?;
    let mut out = Zeroizing::new(Vec::new());
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|e| StoreError::Io(format!("cannot read {label} `{}`: {e}", path.display())))?;
    if out.len() as u64 > max_bytes {
        return Err(StoreError::TooLarge(format!(
            "{label} `{}` exceeds the {max_bytes}-byte limit",
            path.display()
        )));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regular_and_secret_file_guards_enforce_caps_symlinks_fifos_and_modes() {
        let dir = tempfile::tempdir().expect("tempdir");

        // Regular file within cap succeeds; oversized file fails with TooLarge.
        let ok_path = dir.path().join("ca.pem");
        std::fs::write(&ok_path, b"cert-body").expect("write ok");
        assert_eq!(
            read_regular_file_capped(&ok_path, 32, "ca_file").expect("read ok"),
            b"cert-body"
        );
        assert!(matches!(
            read_regular_file_capped(&ok_path, 4, "ca_file"),
            Err(StoreError::TooLarge(_))
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            use std::time::{Duration, Instant};

            // Symlink rejected without following.
            let link_path = dir.path().join("ca-link.pem");
            symlink(&ok_path, &link_path).expect("symlink");
            assert!(matches!(
                read_regular_file_capped(&link_path, 64, "ca_file"),
                Err(StoreError::Invalid(_))
            ));

            // FIFO rejected immediately without blocking.
            let fifo_path = dir.path().join("pw.fifo");
            let status = std::process::Command::new("mkfifo")
                .arg(&fifo_path)
                .status()
                .expect("mkfifo");
            assert!(status.success(), "mkfifo failed");
            let started = Instant::now();
            assert!(matches!(
                read_secret_file_capped(&fifo_path, 64, "password_file"),
                Err(StoreError::Invalid(_))
            ));
            assert!(started.elapsed() < Duration::from_secs(2));

            // Non-0600 secret files (0644 and owner-executable 0700) rejected; exact 0600 accepted.
            let secret_path = dir.path().join("pw.txt");
            std::fs::write(&secret_path, b"s3cr3t\n").expect("write secret");
            std::fs::set_permissions(&secret_path, std::fs::Permissions::from_mode(0o644))
                .expect("chmod 0644");
            assert!(matches!(
                read_secret_file_capped(&secret_path, 64, "password_file"),
                Err(StoreError::Invalid(_))
            ));
            std::fs::set_permissions(&secret_path, std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
            assert!(matches!(
                read_secret_file_capped(&secret_path, 64, "password_file"),
                Err(StoreError::Invalid(_))
            ));
            std::fs::set_permissions(&secret_path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
            assert_eq!(
                &*read_secret_file_capped(&secret_path, 64, "password_file").expect("read 0600"),
                b"s3cr3t\n"
            );
        }
    }
}
