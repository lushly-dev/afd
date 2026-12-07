//! Memory kept out of Time Machine (phase 3 section 5.4, D87). On macOS: the attribute on
//! `memory.sqlite3` at provisioning and on the temporary key file before its rename, so still there
//! after it; set by a handle's first read and first write on the WAL and shared-memory files and on
//! a database copied into place unmarked; given to the WAL and shared-memory files a documents
//! store's open of `memory.sqlite3` creates; kept on both, which outlive the last connection
//! (#4070); removed by a reader or a writer with the setting `false`, a setting changed on a handle
//! that has already read included; `tmutil isexcluded` agrees where `tmutil` exists. It runs in the
//! `knowledge` job's daily macOS leg and on the owner's Mac before each push. On other systems: no
//! attribute and no error.

// Integration-test helpers fail by panicking; clippy exempts only `#[test]` bodies themselves.
#[cfg(target_os = "macos")]
use crate::support;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;

#[cfg(target_os = "macos")]
use support::open_memory;
use umbel_store::MemoryStore;
use umbel_store::conformance::samples;
use umbel_store_embedded::{SqliteMemoryStore, StoreOptions, is_excluded_from_machine_backup};

fn store(dir: &Path, exclude: bool) -> SqliteMemoryStore {
    SqliteMemoryStore::open(dir, "main", StoreOptions::default())
        .expect("opening")
        .with_machine_backup_exclusion(exclude)
}

fn write(m: &dyn MemoryStore, n: u64) {
    m.write(samples::memory_batch(
        samples::MEMORY_AT,
        vec![samples::memory_entry(
            n,
            "human:ada",
            &["principal:human:ada"],
            "a note",
            &format!("note {n}"),
        )],
    ))
    .expect("a write");
}

fn excluded(path: &Path) -> bool {
    is_excluded_from_machine_backup(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

#[cfg(not(target_os = "macos"))]
#[test]
fn elsewhere_nothing_is_set_and_nothing_fails() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = store(dir.path(), true);
    write(&m, 1);
    for path in m.files() {
        assert!(!excluded(&path), "{}", path.display());
    }
    let m = store(dir.path(), false);
    write(&m, 2);
}

/// The inode of each of `files`.
#[cfg(unix)]
fn inodes(files: &[std::path::PathBuf]) -> Vec<u64> {
    use std::os::unix::fs::MetadataExt;
    files
        .iter()
        .map(|path| {
            std::fs::metadata(path)
                .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
                .ino()
        })
        .collect()
}

/// The WAL and shared-memory files outlive the last connection (#4070): the mark is an attribute
/// of the file, so a file deleted when a writer closes and recreated by a later reader came back
/// unmarked. Here the reader finds the very files the writer had, and the clean close emptied the
/// WAL.
#[cfg(unix)]
#[test]
fn the_wal_and_shared_memory_files_outlive_a_writers_close() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = store(dir.path(), true);
    write(&m, 1);
    let files = m.files();
    let before = inodes(&files);
    drop(m);
    let wal = &files[1];
    assert_eq!(
        std::fs::metadata(wal).expect("the WAL is kept").len(),
        0,
        "a clean last close truncates the WAL"
    );
    let reader = store(dir.path(), true);
    let _ = reader.head().expect("head");
    assert_eq!(before, inodes(&files), "the same files, not new ones");
}

/// A space's open, as the host's is, opens the memory database too, to keep its freeze mark in
/// step, and is then the last connection to close it: it keeps the writer's files as well.
#[cfg(unix)]
#[test]
fn a_documents_store_open_keeps_the_writers_wal_and_shared_memory_files() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = store(dir.path(), true);
    write(&m, 1);
    let files = m.files();
    let before = inodes(&files);
    drop(m);
    drop(
        umbel_store_embedded::SqliteStore::open(dir.path(), "main", StoreOptions::default())
            .expect("the store"),
    );
    assert!(files[1].exists(), "the WAL is kept");
    let reader = store(dir.path(), true);
    let _ = reader.head().expect("head");
    assert_eq!(before, inodes(&files), "the same files, not new ones");
}

#[cfg(target_os = "macos")]
mod macos {
    use std::process::{Command, Stdio};

    use super::*;

    const NAME: &str = "com.apple.metadata:com_apple_backup_excludeItem";

    fn unmark(path: &Path) {
        let status = Command::new("xattr")
            .args(["-d", NAME])
            .arg(path)
            .stderr(Stdio::null())
            .status()
            .expect("xattr");
        assert!(
            status.success(),
            "removing the mark from {}",
            path.display()
        );
        assert!(!excluded(path));
    }

    /// What `tmutil isexcluded` says, when `tmutil` exists.
    fn tmutil_says(path: &Path) -> Option<bool> {
        let output = Command::new("tmutil")
            .arg("isexcluded")
            .arg(path)
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).contains("[Excluded]"))
    }

    /// `tmutil isexcluded` agrees, when `tmutil` exists and the directory is not excluded as a
    /// whole: macOS excludes the temporary folders, so an unmarked control file there would read
    /// as excluded too, and the answer would say nothing about the mark.
    fn tmutil_agrees(path: &Path, expected: bool) {
        let control = path.with_file_name("tmutil-control");
        std::fs::write(&control, b"").expect("a control file");
        let control_excluded = tmutil_says(&control);
        let _ = std::fs::remove_file(&control);
        if control_excluded != Some(false) {
            return;
        }
        let said = tmutil_says(path);
        assert_eq!(said, Some(expected), "{}", path.display());
    }

    /// A directory outside the system's temporary folders, which Time Machine excludes whole, so
    /// that `tmutil` can tell a marked file from an unmarked one.
    fn included_dir() -> tempfile::TempDir {
        tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("a directory in the target")
    }

    #[test]
    fn provisioning_marks_both_files_and_a_writers_open_marks_the_rest() {
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        for path in m.files() {
            assert!(path.exists(), "{}", path.display());
            assert!(excluded(&path), "{}", path.display());
            tmutil_agrees(&path, true);
        }
        // A writer's open puts it back where it is missing.
        let [db, wal, shm, keys] = <[PathBuf; 4]>::try_from(m.files()).expect("four files");
        for path in [&wal, &shm, &keys] {
            unmark(path);
        }
        let again = store(dir.path(), true);
        write(&again, 2);
        for path in [&db, &wal, &shm, &keys] {
            assert!(excluded(path), "{}", path.display());
        }
    }

    #[test]
    fn a_reader_after_the_writer_closes_finds_every_file_marked() {
        // The doctor's case (#4070): the host's cache drops the writer's store once its id
        // changes, and the doctor reads through a new one that never writes.
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        let reader = store(dir.path(), true);
        let _ = reader.head().expect("head");
        for path in &files {
            assert!(path.exists(), "{}", path.display());
            assert!(excluded(path), "{}", path.display());
        }
    }

    /// Delete the WAL and shared-memory files among `files`, as an older release's clean
    /// shutdown did, and check that both are gone. A release that deletes them itself left
    /// nothing to delete.
    fn remove_sidecars(files: &[PathBuf]) {
        for path in &files[1..3] {
            match std::fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => panic!("{}: {e}", path.display()),
            }
            assert!(!path.exists(), "{}", path.display());
        }
    }

    #[test]
    fn a_reader_marks_the_sidecars_an_older_release_left_none_of() {
        // The upgrade path (#4070): an older release's clean shutdown deleted the WAL and
        // shared-memory files, so the first open after the upgrade creates them, here a reader's
        // that never writes. Its first open marks them.
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        remove_sidecars(&files);
        let reader = store(dir.path(), true);
        let _ = reader.head().expect("head");
        for path in &files {
            assert!(path.exists(), "{}", path.display());
            assert!(excluded(path), "{}", path.display());
            tmutil_agrees(path, true);
        }
    }

    #[test]
    fn a_documents_store_open_marks_the_sidecars_it_creates() {
        // The upgrade path through the documents store (#4070): its open syncs the freeze mark
        // into `memory.sqlite3` outside the memory store, creating the WAL and shared-memory
        // files an older release's clean shutdown deleted. They take the database's mark when
        // that open closes, before any memory reader opens.
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        remove_sidecars(&files);
        drop(
            umbel_store_embedded::SqliteStore::open(dir.path(), "main", StoreOptions::default())
                .expect("the store"),
        );
        for path in &files[1..3] {
            assert!(path.exists(), "{}", path.display());
            assert!(excluded(path), "{}", path.display());
            tmutil_agrees(path, true);
        }
    }

    #[test]
    fn the_setting_changed_on_a_handle_that_has_read_applies_at_its_next_read() {
        // A read takes the handle's first pass over the files; a setting changed afterwards on
        // the same handle is applied by the next read, not left behind it.
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        let reader = store(dir.path(), true);
        let _ = reader.head().expect("head");
        for path in &files {
            assert!(excluded(path), "{}", path.display());
        }
        let reader = reader.with_machine_backup_exclusion(false);
        let _ = reader.head().expect("head");
        for path in &files {
            assert!(!excluded(path), "{}", path.display());
            tmutil_agrees(path, false);
        }
    }

    #[test]
    fn a_reader_with_the_setting_off_removes_the_mark() {
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        let reader = store(dir.path(), false);
        let _ = reader.head().expect("head");
        for path in &files {
            assert!(!excluded(path), "{}", path.display());
        }
    }

    #[test]
    fn a_writer_after_reads_marks_a_key_file_put_back_since() {
        // A file missing at the handle's first read, here `memory.keys` moved away and put back
        // by hand without its mark, is marked by the handle's first write.
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        let keys = &files[3];
        let aside = keys.with_file_name("memory.keys.aside");
        std::fs::rename(keys, &aside).expect("moving the key file aside");
        let handle = store(dir.path(), true);
        // The head needs no key file: this read opens the store and takes its first pass.
        let _ = handle.head().expect("head");
        std::fs::rename(&aside, keys).expect("putting the key file back");
        unmark(keys);
        write(&handle, 2);
        assert!(excluded(keys), "{}", keys.display());
    }

    #[test]
    fn the_key_file_is_marked_before_its_rename() {
        // A crash right after the rename, before any writer's open: the mark the temporary file
        // carried is what the key file has.
        let dir = tempfile::tempdir().expect("a temporary directory");
        let exe = std::env::current_exe().expect("the test binary");
        // The child runs in a directory of its own, not the crate's, so a core dump lands outside
        // the checkout and outside `dir`; the crash point turns dumps off, which the check below
        // holds it to where the host allows them (#2898).
        let cwd = tempfile::tempdir().expect("a working directory for the child");
        let status = Command::new(exe)
            .args([
                "--exact",
                "memory_machine_backup::macos::machine_backup_child",
                "--nocapture",
            ])
            .current_dir(cwd.path())
            .env("UMBEL_MB_CHILD", dir.path())
            .env("UMBEL_TEST_CRASH_AT", "provision-keys")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("the child");
        assert!(!status.success(), "the child aborts after the rename");
        assert!(
            std::fs::read_dir(cwd.path())
                .expect("the child's working directory")
                .next()
                .is_none(),
            "the child left a file where it ran: a core dump the crash point should have turned off"
        );
        let store_dir = dir.path().join("store");
        assert!(excluded(&store_dir.join("memory.keys")), "the key file");
        assert!(
            excluded(&store_dir.join("memory.sqlite3")),
            "the database, from step 1"
        );
    }

    #[test]
    fn machine_backup_child() {
        let Ok(dir) = std::env::var("UMBEL_MB_CHILD") else {
            return;
        };
        write(&store(Path::new(&dir), true), 1);
    }

    #[test]
    fn a_database_copied_into_place_unmarked_is_marked_by_a_writer() {
        let dir = tempfile::tempdir().expect("a temporary directory");
        let copy = tempfile::tempdir().expect("a backup directory");
        let m = store(dir.path(), true);
        write(&m, 1);
        m.backup(copy.path()).expect("backup");
        assert!(
            !excluded(&copy.path().join("memory.sqlite3")),
            "a backup is not excluded"
        );
        drop(m);
        support::restore_memory(dir.path(), "main", copy.path()).expect("restore");
        let db = dir.path().join("store").join("memory.sqlite3");
        assert!(!excluded(&db), "restored by hand, unmarked");
        // A reader's first open marks it (#4070).
        let reader = open_memory(dir.path(), "main", StoreOptions::default()).expect("opening");
        let _ = reader.head().expect("head");
        assert!(excluded(&db), "marked by the reader's first open");
        drop(reader);
        // And so does a writer's.
        unmark(&db);
        let m = store(dir.path(), true);
        write(&m, 2);
        assert!(excluded(&db), "marked by the writer's open");
        tmutil_agrees(&db, true);
    }

    #[test]
    fn the_setting_off_removes_the_mark_at_the_next_write() {
        let dir = included_dir();
        let m = store(dir.path(), true);
        write(&m, 1);
        let files = m.files();
        drop(m);
        let off = store(dir.path(), false);
        write(&off, 2);
        for path in &files {
            assert!(!excluded(path), "{}", path.display());
            tmutil_agrees(path, false);
        }
        // And a store provisioned with it off never marks.
        let fresh = tempfile::tempdir().expect("a temporary directory");
        let m = store(fresh.path(), false);
        write(&m, 1);
        for path in m.files() {
            assert!(!excluded(&path), "{}", path.display());
        }
    }
}
