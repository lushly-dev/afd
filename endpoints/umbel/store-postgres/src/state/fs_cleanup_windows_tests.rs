//! Windows tests of `fs_cleanup`: the frozen SQLite snapshot and the verified unlinks.

use std::os::windows::fs::OpenOptionsExt as _;
use std::sync::{Arc, Barrier};
use std::time::Duration;
use umbel_store::StoreError;
use umbel_store::state::NonceStore as _;
use umbel_store_embedded::state::{SqliteNonces, SqliteWriteFreeze};

use super::{
    capture_windows_sqlite_snapshot, safe_unlink_verified_in_dir,
    safe_unlink_verified_windows_sqlite_file,
};

fn identity(path: &std::path::Path) -> std::io::Result<(i128, i128)> {
    umbel_windows::file_id::file_identity(&std::fs::File::open(path)?)
}

/// The Windows leg of `safe_unlink_verified_in_dir_refuses_replaced_inode`: the 128-bit
/// identity of a file replaced at its path refuses the unlink, and its own unlinks it (#4588).
#[test]
fn safe_unlink_verified_in_dir_refuses_a_replaced_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shared = dir.path().join("shared");
    std::fs::create_dir_all(&shared).expect("mkdir shared");
    let db = shared.join("nonces.sqlite3");
    std::fs::write(&db, b"original").expect("write original");
    let original = identity(&db).expect("original identity");

    let replacement = shared.join("nonces.sqlite3.new");
    std::fs::write(&replacement, b"replacement").expect("write replacement");
    std::fs::rename(&replacement, &db).expect("replace db");
    let replaced = identity(&db).expect("replaced identity");
    assert_ne!(original, replaced);

    let err = safe_unlink_verified_in_dir(dir.path(), "shared/nonces.sqlite3", Some(original))
        .expect_err("a replaced file MUST refuse the unlink");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict, got {err:?}"
    );
    assert_eq!(
        std::fs::read(&db).expect("replacement must survive"),
        b"replacement"
    );

    safe_unlink_verified_in_dir(dir.path(), "shared/nonces.sqlite3", Some(replaced))
        .expect("the matching identity must unlink");
    assert!(!db.exists());
}

#[test]
fn windows_sqlite_verified_delete_rejects_waiting_writer_and_active_handle() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("state");
    std::fs::create_dir_all(state_dir.join("shared")).expect("mkdir shared");
    let db_path = state_dir.join("shared/nonces.sqlite3");

    {
        let store = SqliteNonces::new(&db_path, 5_000);
        assert!(store.consume("n1", 60_000, 1_000).expect("seed n1"));
    }

    // 1. Freeze -> prepare clean close -> capture snapshot -> independent waiting SQLite writer
    //    commits in-place after freeze drops (preserving NTFS file_id!). Verified delete MUST
    //    fail with Conflict and preserve the committed row.
    let freeze =
        SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
            .expect("freeze nonces")
            .expect("nonces exists");
    freeze
        .prepare_clean_close_for_verified_delete()
        .expect("prepare clean close");
    let snap = capture_windows_sqlite_snapshot(
        &state_dir,
        "shared/nonces.sqlite3",
        freeze.verified_inode(),
    )
    .expect("capture frozen snapshot");

    let started = Arc::new(Barrier::new(2));
    let started_bg = Arc::clone(&started);
    let db_bg = db_path.clone();
    let writer = std::thread::spawn(move || {
        let w = SqliteNonces::new(&db_bg, 5_000);
        started_bg.wait();
        w.consume("n2-waiting-writer", 60_000, 1_000)
            .expect("waiting writer commits after freeze drops")
    });
    started.wait();
    std::thread::sleep(Duration::from_millis(50));
    drop(freeze);
    assert!(writer.join().expect("join waiting writer"));

    let err = safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)
        .expect_err("waiting writer commit MUST block deletion with Conflict");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict on post-freeze in-place commit, got {err:?}"
    );
    assert!(db_path.is_file(), "modified DB MUST be preserved");
    {
        let check_store = SqliteNonces::new(&db_path, 5_000);
        assert!(
            !check_store
                .consume("n2-waiting-writer", 60_000, 1_000)
                .expect("check n2"),
            "waiting writer's committed nonce MUST remain intact"
        );
    }

    // 2. Active concurrent write handle -> MUST fail with Conflict and preserve DB.
    let freeze2 =
        SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
            .expect("freeze2")
            .expect("nonces exists");
    freeze2
        .prepare_clean_close_for_verified_delete()
        .expect("prepare clean close 2");
    let snap2 = capture_windows_sqlite_snapshot(
        &state_dir,
        "shared/nonces.sqlite3",
        freeze2.verified_inode(),
    )
    .expect("capture snap2");
    drop(freeze2);

    let held_writer = std::fs::OpenOptions::new()
        .write(true)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .open(&db_path)
        .expect("open competing write handle");
    let err_busy = safe_unlink_verified_windows_sqlite_file(&state_dir, &snap2)
        .expect_err("active write handle MUST block deletion");
    assert!(
        matches!(err_busy, StoreError::Conflict { .. }),
        "expected Conflict on active write handle, got {err_busy:?}"
    );
    assert!(db_path.is_file());
    drop(held_writer);

    // 3. Clean unmodified DB with no competing writer -> MUST delete cleanly!
    safe_unlink_verified_windows_sqlite_file(&state_dir, &snap2)
        .expect("unmodified DB deletes cleanly");
    assert!(!db_path.exists());
}

#[test]
fn windows_sqlite_snapshot_and_delete_crosses_1gib_lock_byte_page() {
    use std::io::{Read as _, Seek as _, Write as _};
    use umbel_store::state::NonceStore as _;
    use umbel_store_embedded::state::{SqliteNonces, SqliteWriteFreeze};

    use super::{
        SQLITE_WIN_LOCK_BYTE_END, SQLITE_WIN_LOCK_BYTE_START, capture_windows_sqlite_snapshot,
        safe_unlink_verified_windows_sqlite_file,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("state");
    std::fs::create_dir_all(state_dir.join("shared")).expect("mkdir shared");
    let db_path = state_dir.join("shared/nonces.sqlite3");
    {
        let store = SqliteNonces::new(&db_path, 5_000);
        assert!(store.consume("big-n1", 60_000, 1_000).expect("seed big-n1"));
    }
    // Extend the SQLite file past the 1 GiB lock-byte range (`0x4000_0000..0x4000_0200`) and
    // write a sentinel after the lock-byte region so both sides of the boundary are hashed.
    {
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&db_path)
            .expect("open db to extend");
        f.set_len(SQLITE_WIN_LOCK_BYTE_END + 4096)
            .expect("extend db past 1 GiB");
        f.seek(std::io::SeekFrom::Start(SQLITE_WIN_LOCK_BYTE_END + 16))
            .expect("seek past lock byte");
        f.write_all(b"post-lock-byte-sentinel")
            .expect("write sentinel");
        f.sync_all().expect("sync extended db");
    }

    let freeze =
        SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
            .expect("freeze >1GiB nonces")
            .expect("nonces exists");
    freeze
        .prepare_clean_close_for_verified_delete()
        .expect("prepare clean close on >1GiB db");

    // Prove SQLite's Windows VFS holds a mandatory `LockFileEx` lock inside the lock-byte page
    // that denies a second handle's read (ERROR_LOCK_VIOLATION = 33), so the snapshot below must
    // skip the page. In WAL mode with `locking_mode = EXCLUSIVE` the lock goes straight from
    // SHARED to EXCLUSIVE, taking neither the pending byte (`0x4000_0000`) nor the reserved byte
    // (`0x4000_0001`), so exactly the shared range `[0x4000_0002, 0x4000_0200)` is locked.
    {
        let mut probe = std::fs::File::open(&db_path).expect("open probe handle");
        let mut locked = Vec::new();
        for offset in SQLITE_WIN_LOCK_BYTE_START..SQLITE_WIN_LOCK_BYTE_END {
            probe
                .seek(std::io::SeekFrom::Start(offset))
                .expect("seek into the lock-byte page");
            let mut byte = [0u8; 1];
            match probe.read(&mut byte) {
                Ok(_) => {}
                Err(e) if e.raw_os_error() == Some(33) => locked.push(offset),
                Err(e) => panic!("read at {offset:#x} failed other than by a lock: {e:?}"),
            }
        }
        assert_eq!(
            locked,
            (SQLITE_WIN_LOCK_BYTE_START + 2..SQLITE_WIN_LOCK_BYTE_END).collect::<Vec<_>>(),
            "a second handle's reads were refused at other bytes than SQLite's shared range"
        );
    }

    let snap = capture_windows_sqlite_snapshot(
        &state_dir,
        "shared/nonces.sqlite3",
        freeze.verified_inode(),
    )
    .expect("capture_windows_sqlite_snapshot MUST succeed across 1 GiB lock-byte page");
    drop(freeze);

    safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)
        .expect("safe_unlink_verified_windows_sqlite_file MUST delete >1GiB DB cleanly");
    assert!(!db_path.exists());
}

/// A frozen database's snapshot refuses another file's identity, and its verified unlink refuses
/// a byte-identical copy put at its path after the freeze closed: only the 128-bit identity tells
/// the two apart (#4588). The `-shm` identity goes through `safe_unlink_verified_in_dir`, which
/// `safe_unlink_verified_in_dir_refuses_a_replaced_file` covers.
#[test]
fn a_replaced_database_refuses_the_snapshot_and_the_verified_unlink() {
    let dir = tempfile::tempdir().expect("tempdir");
    let state_dir = dir.path().join("state");
    std::fs::create_dir_all(state_dir.join("shared")).expect("mkdir shared");
    let db_path = state_dir.join("shared/nonces.sqlite3");
    {
        let store = SqliteNonces::new(&db_path, 5_000);
        assert!(store.consume("n1", 60_000, 1_000).expect("seed n1"));
    }
    let freeze =
        SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
            .expect("freeze nonces")
            .expect("nonces exists");
    freeze
        .prepare_clean_close_for_verified_delete()
        .expect("prepare clean close");

    let other = dir.path().join("other.sqlite3");
    std::fs::write(&other, b"another file").expect("write other");
    let err = capture_windows_sqlite_snapshot(
        &state_dir,
        "shared/nonces.sqlite3",
        identity(&other).expect("other identity"),
    )
    .expect_err("a snapshot expecting another file MUST be refused");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict, got {err:?}"
    );

    let snap = capture_windows_sqlite_snapshot(
        &state_dir,
        "shared/nonces.sqlite3",
        freeze.verified_inode(),
    )
    .expect("capture frozen snapshot");
    drop(freeze);
    let copy = state_dir.join("shared/nonces.sqlite3.copy");
    std::fs::copy(&db_path, &copy).expect("copy database");
    std::fs::rename(&copy, &db_path).expect("replace database with its copy");
    assert_ne!(identity(&db_path).expect("replaced identity"), snap.file_id);

    let err = safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)
        .expect_err("a replaced database MUST refuse the verified unlink");
    assert!(
        matches!(&err, StoreError::Conflict { current: Some(m) } if m.contains("file identity changed")),
        "expected an identity Conflict, got {err:?}"
    );
    assert!(db_path.is_file(), "the replacement MUST be preserved");
}
