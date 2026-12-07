//! The ordering and passthrough `#4094` fixed, driven through the admin handle's test seams
//! (`#4110`): no writer starts an erasure between a freeze's roll-forward and its mark (`#3935`),
//! and a check returns a lock wait, an unreachable backend, a freeze or a retirement that one of
//! its reads meets past the gate, rather than reporting it as damage (`#3934`).

use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::Connection;
use tempfile::tempdir;
use umbel_store::conformance::samples;
use umbel_store::memory::{Forget, ForgetSelector};
use umbel_store::{CheckSeverity, Expect, FreezeMark, StoreAdmin, StoreError};
use umbel_store_embedded::{EmbeddedBackend, EmbeddedSpace, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        // Far past the half second the freeze test waits, so a slow runner cannot time its
        // forget out before the test looks.
        lock_timeout_ms: 10_000,
    }
}

/// A space holding a document and one memory record of `human:ada`.
fn space(dir: &std::path::Path) -> EmbeddedSpace {
    let space = EmbeddedBackend::new(dir, opts())
        .open_space_concrete("main")
        .unwrap();
    space
        .handle
        .documents
        .put_document(
            samples::document("notes/a", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    space
        .handle
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "tea",
                "Ada drinks tea",
            )],
        ))
        .unwrap();
    space
}

fn mark() -> FreezeMark {
    FreezeMark {
        move_id: "mv-seam".into(),
        target_backend: "pg".into(),
        frozen_at: "2026-11-29T13:00:00.000Z".into(),
    }
}

/// A forget sent while the freeze stands between its roll-forward and its mark does not run: it
/// waits on `move.lock`, which the freeze holds exclusively, and once the freeze ends it finds the
/// space frozen. Had the roll-forward run before the lock, as it did before `#3935`, the forget
/// would erase the record there, and a crash in it would leave the frozen space a record whose key
/// is gone but whose rows remain.
#[test]
fn no_erasure_starts_between_a_freezes_roll_forward_and_its_mark() {
    let dir = tempdir().unwrap();
    let space = space(dir.path());
    let store = dir.path().join("main").join("store");
    let id = samples::memory_id(1);

    let (reached, at_hook) = mpsc::channel::<()>();
    let (release, released) = mpsc::channel::<()>();
    let reached = Mutex::new(reached);
    let released = Mutex::new(released);
    space.admin.set_freeze_hook(Arc::new(move || {
        let _ = reached.lock().unwrap().send(());
        let _ = released.lock().unwrap().recv();
    }));
    let freezing = {
        let admin = Arc::clone(&space.admin);
        std::thread::spawn(move || admin.freeze(mark()))
    };
    at_hook
        .recv_timeout(Duration::from_secs(10))
        .expect("the freeze reached its hook");

    let forgetting = {
        let memory = Arc::clone(&space.handle.memory);
        let id = id.clone();
        std::thread::spawn(move || {
            memory.forget(Forget {
                owner: "human:ada".into(),
                equivalents: Vec::new(),
                selector: ForgetSelector::Ids(vec![id]),
                at: samples::MEMORY_AT + 1,
                trace_id: Some("tr-forget".into()),
            })
        })
    };
    // Well inside the lock timeout: a forget that waits on `move.lock` is still waiting.
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !forgetting.is_finished(),
        "a forget ran while the freeze stood between its roll-forward and its mark: {:?}",
        forgetting.join()
    );
    release.send(()).unwrap();
    freezing.join().unwrap().expect("the freeze");
    let forgot = forgetting.join().unwrap();
    assert!(
        matches!(forgot, Err(StoreError::Frozen | StoreError::Busy)),
        "expected Frozen or Busy, got {forgot:?}"
    );

    let rows: i64 = Connection::open(store.join("memory.sqlite3"))
        .unwrap()
        .query_row("SELECT COUNT(*) FROM records WHERE id = ?1", [&id], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(rows, 1, "the record stands in the frozen space");
    let destroyed: Option<i64> = Connection::open(store.join("memory.keys"))
        .unwrap()
        .query_row(
            "SELECT destroyed_at FROM record_keys WHERE id = ?1",
            [&id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        destroyed, None,
        "the record's key stands in the frozen space"
    );
}

/// Each read a check makes past its gate, by the name its seam knows it by.
const READS: [&str; 8] = [
    "integrity",
    "change-log",
    "index",
    "access",
    "head",
    "index-applied",
    "graph-applied",
    "memory",
];

fn fault_at(space: &EmbeddedSpace, at: &'static str, error: StoreError) {
    space
        .admin
        .set_check_fault(Arc::new(move |point| (point == at).then(|| error.clone())));
}

/// A lock wait, an unreachable backend, a freeze or a retirement that any of a check's reads
/// (SQLite's, the index's and memory's) meets past the gate is returned from `check`, not
/// reported as a finding that says to restore from a backup (`#3934`). Its unit test covers
/// `not_a_finding` alone; this one fails if any read's match stops passing the error through.
#[test]
fn a_check_returns_what_its_reads_meet_past_the_gate() {
    let dir = tempdir().unwrap();
    let space = space(dir.path());
    let clean = space.admin.check().expect("a clean check");
    assert!(
        clean
            .findings
            .iter()
            .all(|f| f.severity != CheckSeverity::Fail),
        "{clean:?}"
    );
    for at in READS {
        for error in [
            StoreError::Busy,
            StoreError::Unavailable { retryable: true },
            StoreError::Frozen,
            StoreError::Retired { to: None },
        ] {
            fault_at(&space, at, error.clone());
            let checked = space.admin.check();
            assert_eq!(
                checked.as_ref().err(),
                Some(&error),
                "{at} met {error:?}: {checked:?}"
            );
        }
    }
}

/// The seam's control: damage or an unreadable file that a read meets stays a failed finding,
/// so the test above fails for the passthrough and not because every error escapes.
#[test]
fn a_check_still_reports_damage_its_reads_meet() {
    let dir = tempdir().unwrap();
    let space = space(dir.path());
    for at in READS {
        fault_at(&space, at, StoreError::Io("short read".to_owned()));
        let report = space
            .admin
            .check()
            .unwrap_or_else(|e| panic!("{at}: {e:?}"));
        assert!(
            report
                .findings
                .iter()
                .any(|f| f.severity == CheckSeverity::Fail),
            "{at}: {report:?}"
        );
    }
}
