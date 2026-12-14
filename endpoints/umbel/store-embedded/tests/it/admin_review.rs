//! The embedded `StoreAdmin`'s refusals and round trips that its first review asked for (#3284):
//! an import writes all of an archive or nothing, an archive carries the records lane's and
//! memory's own state, retire destroys only what its store recorded, and `store-check` passes a
//! populated store and finds a change log entry with another hash.

use rusqlite::Connection;
use serde_json::json;
use tempfile::tempdir;
use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, LaneWrite, Pointer, RecordDecision, RecordDecl, Standing, StandingView,
};
use umbel_store::{Assurance, Backend, Expect, FreezeMark, ReaderFilter, RetiredMark, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

const NS: &str = "notes";
const AT: &str = "2026-11-02T10:00:00.000Z";
const PERSON: &str = "human:local";

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 2_000,
    }
}

fn everyone() -> ReaderFilter {
    ReaderFilter::tokens(["space"]).unwrap()
}

fn note() -> RecordDecl {
    RecordDecl {
        kind: "note".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").unwrap()],
        keys: Vec::new(),
        matched: Some(0),
    }
}

fn all() -> StandingView {
    StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec![PERSON.to_owned()],
        admit: vec![Standing::Unverified, Standing::Attested, Standing::Affirmed],
        levels: Vec::new(),
    }
}

fn export_all(space: &umbel_store::SpaceHandle) -> Vec<ArchiveItem> {
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
    items
}

/// A space holding a document the host held to its file, an affirmed declared record, a memory
/// record written with an idempotency key, and a capture erasure.
fn populated(dir: &std::path::Path) -> umbel_store::SpaceHandle {
    let backend = EmbeddedBackend::new(dir, opts());
    let space = backend.open_space("main").unwrap();
    let doc = samples::document("notes/held", &["space"], "held text", "tr-1");
    let hash = doc.content_hash.clone();
    space.documents.put_document(doc, Expect::Any).unwrap();
    assert!(space.documents.hold_document("notes/held", &hash).unwrap());
    space
        .documents
        .put_declared_record(
            NS,
            &note(),
            "n-1",
            json!({ "statement": "Tea is better than coffee" }),
            samples::envelope(&["space"], "capture", AT),
            Expect::Absent,
            LaneWrite {
                evidence: None,
                flags: Vec::new(),
                model: None,
                quota: None,
                ..LaneWrite::default()
            },
            &everyone(),
        )
        .unwrap();
    space
        .documents
        .decide_record(
            NS,
            &note(),
            "n-1",
            RecordDecision {
                decision: Decision::Affirm,
                by: PERSON.to_owned(),
                at: AT.to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &all(),
            &everyone(),
        )
        .unwrap();
    let mut batch = samples::memory_batch(
        samples::MEMORY_AT,
        vec![samples::memory_entry(
            1,
            "human:ada",
            &["space"],
            "tea",
            "Ada drinks tea",
        )],
    );
    batch.idempotency = Some("write-1".to_owned());
    space.memory.write(batch).unwrap();
    let memory = Connection::open(backend.space_dir("main").join("store/memory.sqlite3")).unwrap();
    memory
        .execute(
            "INSERT INTO capture_erasures (owner, key_prefix, erased_at, trace_id)
             VALUES ('human:ada', 'chat/s1/', 1764000000000, NULL)",
            [],
        )
        .unwrap();
    space
}

fn standing_of(space: &umbel_store::SpaceHandle) -> Standing {
    space
        .documents
        .read_record(NS, &note(), "n-1", &all(), &everyone())
        .unwrap()
        .unwrap()
        .label
        .unwrap()
        .standing
}

#[test]
fn an_archive_carries_lane_standing_holds_erasures_and_receipts() {
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    let src = populated(src_dir.path());
    assert_eq!(standing_of(&src), Standing::Affirmed);
    let items = export_all(&src);
    let kinds: Vec<&str> = items.iter().map(ArchiveItem::file_name).collect();
    assert!(kinds.contains(&"memory.jsonl"));
    assert!(
        items
            .iter()
            .any(|i| matches!(i, ArchiveItem::MemoryErasure { .. }))
    );
    assert!(
        items
            .iter()
            .any(|i| matches!(i, ArchiveItem::MemoryReceipt { .. }))
    );
    assert!(
        items
            .iter()
            .any(|i| matches!(i, ArchiveItem::Document { held: Some(_), .. }))
    );
    assert!(items.iter().any(|i| matches!(
        i,
        ArchiveItem::Record {
            standing: Some(_),
            ..
        }
    )));

    let dst = EmbeddedBackend::new(dst_dir.path(), opts())
        .provision_space("main")
        .unwrap();
    // The deployer places the key file beside the target first: an import refuses live memory
    // without its keys (D82, section 6.2, D251).
    let backend = |dir: &std::path::Path| EmbeddedBackend::new(dir, opts());
    std::fs::copy(
        backend(src_dir.path())
            .space_dir("main")
            .join("store/memory.keys"),
        backend(dst_dir.path())
            .space_dir("main")
            .join("store/memory.keys"),
    )
    .unwrap();
    let mut iter = items.clone().into_iter().map(Ok);
    dst.admin.import(&mut iter).unwrap();
    assert_eq!(standing_of(&dst), Standing::Affirmed);
    assert_eq!(
        export_all(&dst),
        items,
        "a second export gives the same items"
    );
    assert_eq!(
        src.admin.digest().unwrap().archive,
        dst.admin.digest().unwrap().archive
    );
}

#[test]
fn an_archive_that_names_one_thing_twice_or_lacks_recorded_access_writes_nothing() {
    let src_dir = tempdir().unwrap();
    let src = populated(src_dir.path());
    let items = export_all(&src);
    let duplicate_change = items
        .iter()
        .find(|i| matches!(i, ArchiveItem::MemoryChange { .. }))
        .cloned()
        .unwrap();
    let mut no_access = items.clone();
    for item in &mut no_access {
        if let ArchiveItem::Change { access, .. } = item {
            *access = None;
        }
    }
    let mut twice = items.clone();
    twice.push(duplicate_change);
    for bad in [twice, no_access] {
        let dst_dir = tempdir().unwrap();
        let dst = EmbeddedBackend::new(dst_dir.path(), opts())
            .provision_space("main")
            .unwrap();
        // The keys are in place, so each refusal is the damaged archive's alone.
        crate::support::carry_keys(
            &EmbeddedBackend::new(src_dir.path(), opts()).space_dir("main"),
            &EmbeddedBackend::new(dst_dir.path(), opts()).space_dir("main"),
            "main",
        )
        .unwrap();
        let mut iter = bad.into_iter().map(Ok);
        assert!(matches!(
            dst.admin.import(&mut iter).unwrap_err(),
            StoreError::Invalid(_)
        ));
        assert!(
            dst.documents
                .get_document("notes/held", &everyone())
                .unwrap()
                .is_none()
        );
        // The refusal left the target empty, so the sound archive imports.
        let mut iter = items.clone().into_iter().map(Ok);
        dst.admin.import(&mut iter).unwrap();
    }
}

#[test]
fn a_snapshot_taken_before_a_retire_exports_nothing_after_it() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    let snapshot = space.admin.snapshot().unwrap();
    space
        .admin
        .retire(RetiredMark {
            move_id: "mv-snap".into(),
            target_backend: "pg".into(),
            retired_at: "2026-11-29T13:00:00.000Z".into(),
            completed: false,
        })
        .unwrap();
    let mut emitted = 0;
    let refused = snapshot.export(&mut |_| {
        emitted += 1;
        Ok(())
    });
    assert!(matches!(refused, Err(StoreError::Retired { .. })));
    assert_eq!(emitted, 0);
}

/// `retire` takes `handle.lock` before it publishes anything, also when a snapshot of this
/// process holds the lock (#3958): while another holder keeps it, the retire answers `Busy` and
/// the space is not marked `retiring`.
#[test]
fn a_retire_that_cannot_take_the_handle_lock_publishes_nothing() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    let space_dir = EmbeddedBackend::new(dir.path(), opts()).space_dir("main");
    let snapshot = space.admin.snapshot().unwrap();
    // A second holder of the shared lock, as a snapshot in another process would be.
    let other = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(space_dir.join("handle.lock"))
        .unwrap();
    other.lock_shared().unwrap();
    let mark = || RetiredMark {
        move_id: "mv-late-lock".into(),
        target_backend: "pg".into(),
        retired_at: "2026-12-03T13:00:00.000Z".into(),
        completed: false,
    };

    assert!(matches!(space.admin.retire(mark()), Err(StoreError::Busy)));
    assert!(
        !space_dir.join("move.json").exists(),
        "a retire that could not take handle.lock must not mark the space retiring"
    );
    assert!(space_dir.join("store/store.sqlite3").is_file());

    drop(other);
    space.admin.retire(mark()).unwrap();
    assert!(!space_dir.join("store/store.sqlite3").exists());
    drop(snapshot);
}

/// While `retire` waits for `handle.lock` it holds no `ConnectionLimit` turn (#3958): the order
/// is `handle.lock`, then the turn, so other work on the same limit is served during the wait.
#[test]
fn a_retire_waiting_for_the_handle_lock_holds_no_connection_turn() {
    let dir = tempdir().unwrap();
    let limit = umbel_store_embedded::ConnectionLimit::new(1);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_connection_limit(limit.clone());
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let space_dir = backend.space_dir("main");
    let snapshot = space.admin.snapshot().unwrap();
    let other = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(space_dir.join("handle.lock"))
        .unwrap();
    other.lock_shared().unwrap();

    std::thread::scope(|scope| {
        let retiring = scope.spawn(|| {
            space.admin.retire(RetiredMark {
                move_id: "mv-turn".into(),
                target_backend: "pg".into(),
                retired_at: AT.into(),
                completed: false,
            })
        });
        // The retire waits the lock timeout (two seconds) for `handle.lock`. Its checks before
        // the wait take a turn for a moment, so the samples start well after them, and through
        // half a second of the wait it must hold no turn. They end a second before the wait
        // does, and stop if a slow host let the retire finish first.
        std::thread::sleep(std::time::Duration::from_millis(500));
        for _ in 0..10 {
            if retiring.is_finished() {
                break;
            }
            assert_eq!(
                limit.in_use(),
                0,
                "a retire waiting for handle.lock must not hold a turn"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(matches!(retiring.join().unwrap(), Err(StoreError::Busy)));
    });
    assert!(!space_dir.join("move.json").exists());
    drop(other);
    drop(snapshot);
}

/// A retire whose record the transition gate would refuse closes nothing (#3958): the record is
/// checked before this process's handles are released, so a live index writer keeps its batch.
#[test]
fn a_retire_refused_for_its_record_leaves_a_live_index_writer_open() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let mut writer = space.index.writer().unwrap();
    writer
        .replace(
            &"notes/doc".to_owned(),
            vec![samples::chunk("notes/doc", 0, "Title", "text", &["space"])],
        )
        .unwrap();

    let refused = space.admin.retire(RetiredMark {
        move_id: "   ".into(),
        target_backend: "pg".into(),
        retired_at: AT.into(),
        completed: false,
    });
    assert!(refused.is_err(), "a blank move id must be refused");
    assert!(!space_dir.join("move.json").exists());
    writer
        .commit(1)
        .expect("the refused retire must leave the writer's batch");
}

#[test]
fn resume_destroys_nothing_on_a_moved_file_the_store_never_recorded() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/keep", &["space"], "keep me", "tr-k"),
            Expect::Any,
        )
        .unwrap();
    let space_dir = backend.space_dir("main");
    let stale = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-stale",
        "targetBackend": "pg",
        "retiredAt": "2026-11-29T13:00:00.000Z"
    });
    std::fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&stale).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        space.admin.retire_resume(),
        Err(StoreError::Corrupt(_))
    ));
    assert!(space_dir.join("store/store.sqlite3").is_file());
}

#[cfg(unix)]
#[test]
fn retire_refuses_a_linked_store_directory_and_changes_nothing() {
    let dir = tempdir().unwrap();
    let elsewhere = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    {
        let space = backend.open_space("main").unwrap();
        space
            .documents
            .put_document(
                samples::document("notes/linked", &["space"], "linked", "tr-l"),
                Expect::Any,
            )
            .unwrap();
    }
    let target = elsewhere.path().join("store");
    std::fs::rename(space_dir.join("store"), &target).unwrap();
    std::os::unix::fs::symlink(&target, space_dir.join("store")).unwrap();
    let space = backend.open_space("main").unwrap();
    assert!(matches!(
        space.admin.retire(RetiredMark {
            move_id: "mv-link".into(),
            target_backend: "pg".into(),
            retired_at: "2026-11-29T13:00:00.000Z".into(),
            completed: false,
        }),
        Err(StoreError::Corrupt(_))
    ));
    assert!(target.join("store.sqlite3").is_file());
    assert!(!space_dir.join("move.json").exists());
}

#[test]
fn check_passes_a_populated_store_and_finds_a_change_with_another_hash() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    let report = space.admin.check().unwrap();
    assert!(report.healthy(), "findings: {:?}", report.findings);
    let db = EmbeddedBackend::new(dir.path(), opts())
        .space_dir("main")
        .join("store/store.sqlite3");
    let conn = Connection::open(db).unwrap();
    conn.execute(
        "UPDATE changes SET content_hash = ?1 WHERE target = 'notes/held'",
        [format!("sha256:{}", "0".repeat(64))],
    )
    .unwrap();
    let report = space.admin.check().unwrap();
    assert!(!report.healthy(), "a change with another hash passed");
}

#[test]
fn freeze_refuses_record_deletion_hold_and_memory_writes() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    space
        .admin
        .freeze(FreezeMark {
            move_id: "mv-freeze".into(),
            target_backend: "pg".into(),
            frozen_at: "2026-11-29T13:00:00.000Z".into(),
        })
        .unwrap();
    let doc = samples::document("notes/held", &["space"], "held text", "tr-1");
    let frozen = |result: Result<(), StoreError>| {
        assert!(matches!(result, Err(StoreError::Frozen)), "{result:?}");
    };
    frozen(
        space
            .documents
            .put_record(
                NS,
                "plain",
                "r-1",
                json!({ "a": 1 }),
                samples::envelope(&["space"], "tr-r", AT),
                Expect::Any,
            )
            .map(|_| ()),
    );
    frozen(
        space
            .documents
            .hold_document("notes/held", &doc.content_hash)
            .map(|_| ()),
    );
    frozen(
        space
            .documents
            .delete_document(
                "notes/held",
                Expect::Any,
                samples::envelope(&["space"], "tr-d", AT),
            )
            .map(|_| ()),
    );
    frozen(
        space
            .memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(2, "human:ada", &["space"], "x", "y")],
            ))
            .map(|_| ()),
    );
    // Reads still answer.
    assert!(
        space
            .documents
            .get_document("notes/held", &everyone())
            .unwrap()
            .is_some()
    );
}

#[test]
fn a_retire_killed_after_its_store_database_went_is_finished_from_memorys_mark() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    {
        let space = populated(dir.path());
        drop(space);
    }
    let store_sid: String = Connection::open(space_dir.join("store/store.sqlite3"))
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let mem_sid: String = Connection::open(space_dir.join("store/memory.sqlite3"))
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap();
    // D240: Step 1 wrote `move.json` (`retiring`) recording both `storeId` and `memoryStoreId`;
    // step 3 removed `store.sqlite3` first and crashed before `memory.sqlite3`.
    let retiring = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-step3",
        "storeId": store_sid,
        "memoryStoreId": mem_sid,
        "targetBackend": "pg",
        "retiredAt": "2026-11-29T13:00:00.000Z"
    });
    std::fs::write(space_dir.join("move.json"), retiring.to_string()).unwrap();
    std::fs::remove_file(space_dir.join("store/store.sqlite3")).unwrap();
    assert!(matches!(
        backend.open_space("main").err(),
        Some(StoreError::Retired { .. })
    ));
    assert!(!space_dir.join("store/memory.sqlite3").exists());
    let done: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(space_dir.join("move.json")).unwrap())
            .unwrap();
    assert_eq!(done["state"], "retired");
}

#[test]
fn a_memory_database_without_its_schema_records_nothing_and_resume_finishes() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    {
        let space = backend.open_space("main").unwrap();
        space
            .documents
            .put_document(
                samples::document("notes/doc", &["space"], "text", "tr-1"),
                Expect::Any,
            )
            .unwrap();
    }
    let store_sid: String = Connection::open(space_dir.join("store/store.sqlite3"))
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap();
    // A provision cut short: the file exists, its schema never committed (user_version == 0).
    Connection::open(space_dir.join("store/memory.sqlite3"))
        .unwrap()
        .execute_batch("PRAGMA journal_mode = WAL")
        .unwrap();
    let retiring = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-schemaless",
        "storeId": store_sid,
        "targetBackend": "pg",
        "retiredAt": "2026-11-29T13:00:00.000Z"
    });
    std::fs::write(space_dir.join("move.json"), retiring.to_string()).unwrap();
    std::fs::remove_file(space_dir.join("store/store.sqlite3")).unwrap();
    assert!(matches!(
        backend.open_space("main").err(),
        Some(StoreError::Retired { .. })
    ));
    let done: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(space_dir.join("move.json")).unwrap())
            .unwrap();
    assert_eq!(done["state"], "retired");
    // Step 3 ran to its end: nothing of the store is left, the schema-less database included.
    let left: Vec<_> = std::fs::read_dir(space_dir.join("store"))
        .map(|entries| entries.map(|entry| entry.unwrap().file_name()).collect())
        .unwrap_or_default();
    assert!(left.is_empty(), "store/ still holds {left:?}");
}

#[test]
fn snapshot_export_callback_reentering_digest_returns_busy_instead_of_deadlocking() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let snap = space.admin.snapshot().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut nested = None;
        let outcome = snap.export(&mut |_item| {
            if nested.is_none() {
                nested = Some(snap.archive_digest());
            }
            Ok(())
        });
        let _ = tx.send((outcome, nested));
    });
    let (outcome, nested) = rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("re-entrant digest from export callback deadlocked");
    assert!(outcome.is_ok(), "outer export should complete: {outcome:?}");
    assert!(
        matches!(nested, Some(Err(StoreError::Busy))),
        "re-entrant digest from export callback must return Busy instead of deadlocking, got {nested:?}"
    );
}

#[test]
fn retire_releases_same_process_index_writer_and_removes_index() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let mut writer = space.index.writer().unwrap();
    writer
        .replace(
            &"notes/doc".to_owned(),
            vec![samples::chunk("notes/doc", 0, "Title", "text", &["space"])],
        )
        .unwrap();
    // Hold the uncommitted writer open across retirement.
    space
        .admin
        .retire(RetiredMark {
            move_id: "mv-open-writer".into(),
            target_backend: "pg".into(),
            retired_at: AT.into(),
            completed: false,
        })
        .unwrap();
    assert!(!space_dir.join("index").exists());
    assert!(matches!(writer.commit(1), Err(StoreError::Retired { .. })));
}

#[test]
fn retire_returns_busy_without_destroying_keys_when_external_handle_lock_is_held() {
    let dir = tempdir().unwrap();
    let short_opts = StoreOptions {
        lock_timeout_ms: 150,
    };
    let backend = EmbeddedBackend::new(dir.path(), short_opts);
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Keep keys intact while another process holds a snapshot",
                "ephemeral",
            )],
        ))
        .unwrap();

    // Hold `<space_dir>/handle.lock` shared outside the same-process registry, simulating another
    // process pinning `store.sqlite3` with a live snapshot or index writer.
    let external_lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .unwrap();
    external_lock.lock_shared().unwrap();

    let err = space
        .admin
        .retire(RetiredMark {
            move_id: "mv-external-handle".into(),
            target_backend: "pg".into(),
            retired_at: AT.into(),
            completed: false,
        })
        .expect_err("retire must return Busy while external handle.lock is held");
    assert!(
        matches!(err, StoreError::Busy),
        "expected Busy, got {err:?}"
    );
    assert!(
        !space_dir.join("move.json").exists(),
        "retire must not write move.json when pre-check sees an external pinning handle"
    );
    assert!(
        space_dir.join("store/memory.keys").is_file(),
        "memory.keys must stay intact when retire fails before step 1"
    );
    drop(external_lock);

    // Once the external handle releases, retirement completes cleanly.
    space
        .admin
        .retire(RetiredMark {
            move_id: "mv-external-handle".into(),
            target_backend: "pg".into(),
            retired_at: AT.into(),
            completed: false,
        })
        .unwrap();
    assert!(!space_dir.join("store/store.sqlite3").exists());
    assert!(!space_dir.join("store/memory.keys").exists());
}

/// The environment variable that makes [`idle_child_entry`] the child of
/// [`retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle`], naming the
/// workspace root.
const IDLE_CHILD_ROOT: &str = "UMBEL_ADMIN_REVIEW_IDLE_CHILD_ROOT";

/// Timeout shared by the parent and child in
/// [`retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle`]: both
/// processes use the store's default timeout (`StoreOptions::default()`, as processes on one
/// workspace do, #4578), keeping the 500 ms Windows idle lease while leaving realistic headroom
/// on a loaded Windows runner for reaper wakeup and closing both SQLite WAL databases (#5196).
fn shared_opts() -> StoreOptions {
    StoreOptions::default()
}

/// The child: opens the space, uses its documents, memory and key file so each keeps an idle
/// connection, says so, and keeps the handle open, idle, until told to go or twenty seconds pass.
#[test]
fn idle_child_entry() {
    let Ok(root) = std::env::var(IDLE_CHILD_ROOT) else {
        return;
    };
    let root = std::path::PathBuf::from(root);
    let backend = EmbeddedBackend::new(&root, shared_opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/child", &["space"], "from the child", "tr-child"),
            Expect::Any,
        )
        .unwrap();
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                2,
                "human:ada",
                &["space"],
                "Written by the child, which then stays idle",
                "tr-child-memory",
            )],
        ))
        .unwrap();
    // The connections are kept: on Windows under a lease, `handle.lock` held shared, which a
    // second handle of this process cannot take exclusively; elsewhere without one (#4520).
    let probe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .unwrap();
    assert_eq!(
        probe.try_lock().is_err(),
        cfg!(windows),
        "idle connections hold handle.lock shared on Windows only"
    );
    drop(probe);
    std::fs::write(space_dir.join("child-idle.flag"), b"idle").unwrap();
    let release = space_dir.join("child-release.flag");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !release.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(
        release.exists(),
        "the parent retired the space and released the child"
    );
    drop(space);
}

/// #3738 with #4520: another process that used the space and keeps it open, idle, holds its
/// idle connections only under a lease that lapses, so a retire here still deletes the files on
/// Windows, where an open connection would keep them.
#[test]
fn retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), shared_opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Written here before the child opens the space",
                "tr-memory",
            )],
        ))
        .unwrap();

    // This process's idle connections are closed, so what the child finds held is its own.
    umbel_store_embedded::close_idle_connections(&space_dir);
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "admin_review::idle_child_entry", "--nocapture"])
        .env(IDLE_CHILD_ROOT, dir.path())
        .spawn()
        .unwrap();
    let idle = space_dir.join("child-idle.flag");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !idle.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(idle.exists(), "the child opened and used the space");

    let retired = space.admin.retire(RetiredMark {
        move_id: "mv-idle-child".into(),
        target_backend: "pg".into(),
        retired_at: AT.into(),
        completed: false,
    });
    std::fs::write(space_dir.join("child-release.flag"), b"go").unwrap();
    let status = child.wait().unwrap();
    retired.unwrap();
    assert!(status.success(), "the child exits cleanly: {status}");
    for file in [
        "store/store.sqlite3",
        "store/store.sqlite3-wal",
        "store/memory.sqlite3",
        "store/memory.sqlite3-wal",
        "store/memory.keys",
    ] {
        assert!(!space_dir.join(file).exists(), "{file} is deleted");
    }
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(mf["state"], "retired");
}

#[test]
fn document_write_waits_on_move_lock_and_fails_busy_during_exclusive_move() {
    let dir = tempdir().unwrap();
    let short_opts = StoreOptions {
        lock_timeout_ms: 150,
    };
    let backend = EmbeddedBackend::new(dir.path(), short_opts);
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    let move_lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(space_dir.join("move.lock"))
        .unwrap();
    move_lock.lock().unwrap();
    let err = space
        .documents
        .put_document(
            samples::document("notes/blocked", &["space"], "text", "tr-1"),
            Expect::Any,
        )
        .expect_err("document write must respect exclusive move.lock");
    assert!(
        matches!(err, StoreError::Busy),
        "expected Busy, got {err:?}"
    );
}

/// A freeze finishes an erasure a crash interrupted under its own exclusive `move.lock`, without
/// waiting on a second `move.lock` of its own, so the frozen space holds no row whose key is gone
/// (#3935).
#[test]
fn freeze_finishes_an_interrupted_erasure_under_its_move_lock() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    let store = EmbeddedBackend::new(dir.path(), opts())
        .space_dir("main")
        .join("store");
    let id = samples::memory_id(1);
    // A forget's step 2: the key is destroyed and its marker unsettled, the rows still stand.
    Connection::open(store.join("memory.keys"))
        .unwrap()
        .execute(
            "UPDATE record_keys SET key = NULL, destroyed_at = 1764000000000, kind = 'forget', \
             settled = 0 WHERE id = ?1",
            [&id],
        )
        .unwrap();
    let rows = || -> i64 {
        Connection::open(store.join("memory.sqlite3"))
            .unwrap()
            .query_row("SELECT COUNT(*) FROM records WHERE id = ?1", [&id], |r| {
                r.get(0)
            })
            .unwrap()
    };
    assert_eq!(rows(), 1, "the interrupted forget left its rows");
    space
        .admin
        .freeze(FreezeMark {
            move_id: "mv-erase".into(),
            target_backend: "pg".into(),
            frozen_at: "2026-11-29T13:00:00.000Z".into(),
        })
        .unwrap();
    assert_eq!(
        rows(),
        0,
        "the freeze finished the forget before marking the space"
    );
    let settled: i64 = Connection::open(store.join("memory.keys"))
        .unwrap()
        .query_row(
            "SELECT settled FROM record_keys WHERE id = ?1",
            [&id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(settled, 1, "the marker settled");
}

/// A freeze that cannot finish an interrupted erasure, here because another connection holds
/// `memory.keys` exclusively, answers `Busy` and publishes no freeze mark (#3935).
#[test]
fn a_freeze_that_cannot_finish_an_erasure_publishes_nothing() {
    let dir = tempdir().unwrap();
    let space = populated(dir.path());
    let store = EmbeddedBackend::new(dir.path(), opts())
        .space_dir("main")
        .join("store");
    let id = samples::memory_id(1);
    let keys = Connection::open(store.join("memory.keys")).unwrap();
    keys.execute(
        "UPDATE record_keys SET key = NULL, destroyed_at = 1764000000000, kind = 'forget', \
         settled = 0 WHERE id = ?1",
        [&id],
    )
    .unwrap();
    keys.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let mark = || FreezeMark {
        move_id: "mv-busy".into(),
        target_backend: "pg".into(),
        frozen_at: "2026-11-29T13:00:00.000Z".into(),
    };
    let refused = space.admin.freeze(mark());
    assert!(
        matches!(refused, Err(StoreError::Busy)),
        "expected Busy, got {refused:?}"
    );
    keys.execute_batch("COMMIT").unwrap();
    drop(keys);
    // Nothing was marked: a write still lands, and a retry freezes once the erasure finishes.
    space
        .documents
        .put_document(
            samples::document("notes/after", &["space"], "text", "tr-2"),
            Expect::Any,
        )
        .unwrap();
    space.admin.freeze(mark()).unwrap();
}
