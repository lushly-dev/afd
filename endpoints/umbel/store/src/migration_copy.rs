//! The copy before a migration (D214, [#1772](https://github.com/lushly-dev/afd/issues/1772)):
//! before a database at an older schema version is migrated at open, the file is copied whole
//! beside it, so a migration that goes wrong, or a host that must be rolled back, has the store as
//! it was.
//!
//! The one implementation of the file handling, for the embedded backend's space stores and the
//! host's shared stores alike ([#2988](https://github.com/lushly-dev/afd/issues/2988)): the
//! names, the private `.partial` file, the flush and the link. This crate links no database, so
//! the caller passes the snapshot itself (for SQLite, `VACUUM INTO` on a read-only connection of
//! its own), and the crate still builds for `wasm32-wasip2`.

use std::io;
use std::path::{Path, PathBuf};

/// The suffix of a copy taken before a migration: `<file>.v<version>.pre-migration`.
pub const PRE_MIGRATION_SUFFIX: &str = ".pre-migration";

/// Where the first copy of `path` at schema version `from` goes: `<file>.v<from>.pre-migration`,
/// beside it. A later copy from the same version goes to `<file>.v<from>.<n>.pre-migration`.
#[must_use]
pub fn pre_migration_path(path: &Path, from: u32) -> PathBuf {
    numbered(path, from, 1)
}

fn numbered(path: &Path, from: u32, n: u32) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    if n == 1 {
        name.push(format!(".v{from}{PRE_MIGRATION_SUFFIX}"));
    } else {
        name.push(format!(".v{from}.{n}{PRE_MIGRATION_SUFFIX}"));
    }
    path.with_file_name(name)
}

/// Write `dest`, which must not exist, through `snapshot`, so that it exists only whole and is
/// private: `<dest>.partial` is created empty with mode 0600 (replacing one a crash left), handed
/// to `snapshot` to fill, synced, then linked to `dest`. The partial file is removed whatever
/// happens.
///
/// # Errors
/// The first error of the steps, `snapshot`'s included, or `AlreadyExists` when `dest` exists.
pub fn write_whole(dest: &Path, snapshot: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
    let mut partial = dest.as_os_str().to_os_string();
    partial.push(".partial");
    let partial = PathBuf::from(partial);
    match std::fs::remove_file(&partial) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    // `VACUUM INTO` writes into a file that does not exist or is empty: create it private first,
    // so the copy never has a wider mode than the store.
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&partial).map(drop)?;
    let written = snapshot(&partial)
        .and_then(|()| {
            // Opened to write: Windows refuses to flush a handle opened only to read.
            std::fs::OpenOptions::new()
                .write(true)
                .open(&partial)
                .and_then(|file| file.sync_all())
        })
        // A link, not a rename: it refuses to replace a `dest` that exists.
        .and_then(|()| std::fs::hard_link(&partial, dest));
    let _ = std::fs::remove_file(&partial);
    written
}

/// Copy the database at `path`, at schema version `from`, beside it with [`write_whole`] and
/// `snapshot`, to [`pre_migration_path`] or, when a copy from that version is already there (an
/// earlier upgrade, or an attempt that rolled back), to the next free
/// `<file>.v<from>.<n>.pre-migration`: no copy is ever reused or replaced, so each one is the
/// store its own migration started from. Call it while another connection holds the write lock
/// the migration runs under (`BEGIN IMMEDIATE`, not yet written): the snapshot then sees exactly
/// the store the migration starts from. Answers the copy's path.
///
/// # Errors
/// An error naming `path` and `from` when the copy cannot be written. The caller must not
/// migrate then.
pub fn copy_before_migration(
    path: &Path,
    from: u32,
    snapshot: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let fail = |error: io::Error| {
        io::Error::new(
            error.kind(),
            format!(
                "the copy before migrating {} from version {from}: {error}",
                path.display()
            ),
        )
    };
    let copy = (1..=1000)
        .map(|n| numbered(path, from, n))
        .find(|candidate| !candidate.exists())
        .ok_or_else(|| {
            fail(io::Error::other(
                "a thousand copies from this version are already there",
            ))
        })?;
    write_whole(&copy, snapshot).map_err(fail)?;
    Ok(copy)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_copy_is_named_after_the_file_and_version() {
        assert_eq!(
            pre_migration_path(Path::new("/w/state/store.sqlite3"), 4),
            PathBuf::from("/w/state/store.sqlite3.v4.pre-migration")
        );
        assert_eq!(
            numbered(Path::new("/w/person.sqlite3"), 2, 3),
            PathBuf::from("/w/person.sqlite3.v2.3.pre-migration")
        );
    }

    #[test]
    fn a_failed_snapshot_leaves_nothing() {
        let dir = tempfile_dir();
        let path = dir.join("a.sqlite3");
        let error = copy_before_migration(&path, 1, |_| Err(io::Error::other("refused")))
            .expect_err("refused");
        assert!(
            error.to_string().contains("from version 1: refused"),
            "{error}"
        );
        assert!(!pre_migration_path(&path, 1).exists());
        assert!(!dir.join("a.sqlite3.v1.pre-migration.partial").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_written_copy_is_whole_and_the_next_one_is_numbered() {
        let dir = tempfile_dir();
        let path = dir.join("a.sqlite3");
        std::fs::write(dir.join("a.sqlite3.v1.pre-migration.partial"), b"cut short")
            .expect("partial");
        let write = |p: &Path| std::fs::write(p, b"whole");
        let first = copy_before_migration(&path, 1, write).expect("first");
        assert_eq!(first, pre_migration_path(&path, 1));
        assert_eq!(std::fs::read(&first).expect("read"), b"whole");
        let second = copy_before_migration(&path, 1, write).expect("second");
        assert_eq!(second, dir.join("a.sqlite3.v1.2.pre-migration"));
        assert!(!dir.join("a.sqlite3.v1.pre-migration.partial").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fresh directory without the `tempfile` crate, which this crate takes only for
    /// `conformance`.
    fn tempfile_dir() -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "umbel-store-migration-copy-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        dir
    }
}
