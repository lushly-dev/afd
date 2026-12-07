//! Regression tests for PR 1 embedded move recovery, durability, concurrency, and open-auth
//! guards (Opus 5.5 + GPT-6.2 Astra round 1 findings).

use std::sync::{Arc, Barrier};
use std::time::Duration;

use umbel_store::archive::{MoveAuxState, MoveErasureAck};
use umbel_store::conformance::samples;
use umbel_store::memory::{
    AsOf, EraseRequest, Forget, ForgetSelector, MemoryList, ReadFlags, ScopeQuery,
};
use umbel_store::outbox::ErasureNotice;
use umbel_store::{Backend as _, Expect, ReaderFilter, RetiredMark, StoreError};
use umbel_store_embedded::{ConnectionLimit, EmbeddedBackend, MoveRecordVerifier, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 5000,
    }
}

fn accept_verifier(expected_mac: &'static str) -> MoveRecordVerifier {
    Arc::new(move |_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) != Some(expected_mac) {
            return Err(StoreError::Corrupt("embedded MAC mismatch".to_owned()));
        }
        Ok(())
    })
}

fn write_sample_memory(
    mem: &dyn umbel_store::MemoryStore,
    n: u64,
    subject: &str,
    text: &str,
) -> String {
    let mut entry = samples::memory_entry(n, "human:ada", &["space"], subject, text);
    entry.scope.space = "main".to_owned();
    entry.envelope.space = "main".to_owned();
    let batch = samples::memory_batch(samples::MEMORY_AT + n as i64, vec![entry]);
    let out = mem.write(batch).unwrap();
    out.entries[0].id.clone()
}

/// Astra BLOCKER #5: `transition_embedded_move_record_cas` MUST open SQLite through the backend's
/// configured write connection (`secure_delete=ON`, `synchronous=FULL`, macOS `fullfsync=ON`),
/// so overwritten move-record bytes are zeroed in freed pages after checkpoint.
#[test]
fn move_record_cas_uses_backend_secure_delete_and_full_sync_connection() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-durability";
    let canary = "MOVE-CAS-CANARY-BYTES-".repeat(64);
    let v_460: MoveRecordVerifier = Arc::new(|_, _, _| Ok(()));
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &v_460,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "note": canary,
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": "hmac-sha256:c1"
            })
            .to_string())
        },
    )
    .unwrap();

    // Transition to a short replacement record via `transition_embedded_move_record_cas`.
    let next = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "verified",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": "hmac-sha256:c2"
    })
    .to_string();
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &next,
        None,
        Some(&v_460),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    )
    .unwrap();

    let store_db = space_dir.join("store/store.sqlite3");
    let conn = rusqlite::Connection::open(&store_db).unwrap();
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    drop(conn);

    let bytes = std::fs::read(&store_db).unwrap();
    let needle = b"MOVE-CAS-CANARY-BYTES-";
    assert!(
        !bytes.windows(needle.len()).any(|w| w == needle),
        "transition_embedded_move_record_cas MUST use backend connection pragmas (secure_delete/fullfsync)"
    );
}

/// Astra BLOCKER #6 + Opus IMPROVEMENTS #2 & #3:
/// - Importing aux into a target that has an existing unprovisioned 0-byte `memory.sqlite3` file
///   MUST provision its schema + `meta.store_id` + `memory.keys` so ordinary memory reads work.
/// - Erasure outbox round-trip preserves `erasure_notices` (`seq`, `at`), `erasure_acks`, sets
///   `sqlite_sequence` to at least `max(notice.seq, ack.seq)` so subsequent forgets land strictly
///   above every ack, and falls back to tombstones when `erasure_log` is absent.
#[test]
fn aux_import_provisions_empty_memory_file_and_preserves_erasure_outbox_ack_floor() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-aux-r1";
    let mac = "hmac-sha256:valid-aux";
    let verifier = accept_verifier(mac);

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();

    // Simulate crash after creating an empty unprovisioned `memory.sqlite3` file.
    std::fs::write(space_dir.join("store/memory.sqlite3"), b"").unwrap();

    let aux = MoveAuxState {
        erase_requests: vec![EraseRequest {
            id: "x-abcdef0123456789abcd".to_owned(),
            target: "human:ada".to_owned(),
            plan: format!("sha256:{}", "b".repeat(64)),
            first: "human:op".to_owned(),
            at: 100,
            expires_at: 9_999_999,
        }],
        erasure_notices: vec![ErasureNotice {
            seq: 2,
            ids: vec!["m-old".to_owned()],
            at: 200,
        }],
        erasure_acks: vec![MoveErasureAck {
            instance: "inst-a".to_owned(),
            seq: 5,
        }],
        ..MoveAuxState::default()
    };
    umbel_store_embedded::import_embedded_move_aux_for_move(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &aux,
        None,
        Some(&verifier),
    )
    .unwrap();

    // Switch target legally (`copying -> verified -> switched`) and verify ordinary memory
    // operations work (not NotProvisioned).
    let verified = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "verified",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": mac
    })
    .to_string();
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &verified,
        None,
        Some(&verifier),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    )
    .unwrap();
    let switched = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "switched",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": mac
    })
    .to_string();
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["verified"],
        &switched,
        None,
        Some(&verifier),
        |_| Ok((move_id.to_owned(), "verified".to_owned())),
    )
    .unwrap();

    let backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(Arc::clone(&verifier));
    let sp = backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let listed = sp
        .memory
        .list(
            &MemoryList {
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                push: None,
                as_of: AsOf::at(samples::MEMORY_AT + 1000),
                flags: ReadFlags::at(samples::MEMORY_AT + 1000),
                limit: 10,
                after: None,
                order: Default::default(),
            },
            &reader,
        )
        .unwrap();
    assert!(listed.items.is_empty());

    // Write + forget a record: its new `erasure_log` seq MUST be > 5 (above `inst-a`'s ack)!
    let mem_id = write_sample_memory(sp.memory.as_ref(), 2, "fresh", "fresh body");
    sp.memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![mem_id.clone()]),
            at: samples::MEMORY_AT + 2000,
            trace_id: Some("t-1".to_owned()),
        })
        .unwrap();
    let pending = sp.memory.erasures_after("inst-a", 10).unwrap();
    assert_eq!(pending.len(), 1, "inst-a MUST see new erasure above ack 5");
    assert!(
        pending[0].seq > 5,
        "new erasure seq {} must exceed ack 5",
        pending[0].seq
    );
    assert_eq!(pending[0].ids, vec![mem_id.clone()]);

    // Round-trip export verifies both notices and acks survive intact.
    let exported = umbel_store_embedded::export_embedded_move_aux(
        &space_dir,
        "main",
        opts(),
        500,
        None,
        None,
        Some(&verifier),
    )
    .unwrap();
    assert_eq!(exported.erasure_notices.len(), 2);
    assert_eq!(exported.erasure_notices[0].seq, 2);
    assert_eq!(exported.erasure_notices[0].at, 200);
    assert_eq!(exported.erasure_acks, aux.erasure_acks);

    // Tombstone fallback when `erasure_log` table is absent.
    drop(sp);
    let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3")).unwrap();
    conn.execute("DROP TABLE erasure_log", []).unwrap();
    drop(conn);
    let fallback = umbel_store_embedded::export_embedded_move_aux(
        &space_dir,
        "main",
        opts(),
        500,
        None,
        None,
        Some(&verifier),
    )
    .unwrap();
    assert_eq!(fallback.erasure_notices.len(), 1);
    assert_eq!(fallback.erasure_notices[0].ids, vec![mem_id]);
}

/// Astra BLOCKER #7: `export_embedded_move_aux` MUST re-sample `memory.sqlite3` existence AFTER
/// acquiring `move.lock` shared, so a concurrent copy that creates memory and transitions to
/// `verified` while export waits on `move.lock` is never silently skipped.
#[test]
fn aux_export_resamples_memory_db_after_acquiring_move_lock() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-aux-race";
    let mac = "hmac-sha256:valid-race";
    let verifier = accept_verifier(mac);

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();
    assert!(!space_dir.join("store/memory.sqlite3").exists());

    // Hold `move.lock` exclusively so `export_embedded_move_aux` blocks before reading.
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("move.lock"))
        .unwrap();
    lock_file.lock().unwrap();

    let sdir_t = space_dir.clone();
    let sid_t = sid.clone();
    let verifier_t = Arc::clone(&verifier);
    let barrier = Arc::new(Barrier::new(2));
    let b_t = Arc::clone(&barrier);
    let handle = std::thread::spawn(move || {
        b_t.wait();
        umbel_store_embedded::export_embedded_move_aux(
            &sdir_t,
            "main",
            opts(),
            100,
            Some((move_id, &sid_t, &["copying", "verified"])),
            None,
            Some(&verifier_t),
        )
    });

    // Wait until the exporter thread is running (and blocked on `move.lock`), then create and
    // populate `memory.sqlite3` directly while still holding `move.lock`, and release the lock.
    barrier.wait();
    std::thread::sleep(Duration::from_millis(60));
    let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3")).unwrap();
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS erasure_swept (instance TEXT PRIMARY KEY, seq INTEGER NOT NULL) STRICT, WITHOUT ROWID;
         INSERT INTO erasure_swept (instance, seq) VALUES ('inst-race', 7);",
    )
    .unwrap();
    drop(conn);
    lock_file.unlock().unwrap();

    let exported = handle.join().unwrap().unwrap();
    assert_eq!(
        exported.erasure_acks,
        vec![MoveErasureAck {
            instance: "inst-race".to_owned(),
            seq: 7
        }],
        "export_embedded_move_aux MUST observe memory.sqlite3 created before move.lock released"
    );
}

/// Astra BLOCKER #9: `MemoryPool::read` on a docs-only space (absent `memory.sqlite3`) MUST
/// acquire a `ConnectionLimit` turn BEFORE probing `store.sqlite3`, so a saturated limit returns
/// `StoreError::Busy` instead of bypassing the cap.
#[test]
fn memory_read_acquires_connection_limit_before_probing_store_db() {
    let dir = tempfile::tempdir().unwrap();
    let limit = ConnectionLimit::new(1);
    let tight = StoreOptions {
        lock_timeout_ms: 80,
    };
    let backend = EmbeddedBackend::new(dir.path(), tight).with_connection_limit(limit.clone());
    let sp = backend.open_space("main").unwrap();
    let mut doc = samples::document("notes/cap", &["space"], "body", "d1");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    sp.documents.put_document(doc, Expect::Any).unwrap();
    assert!(
        !backend
            .space_dir("main")
            .join("store/memory.sqlite3")
            .exists()
    );

    // Occupy the single `ConnectionLimit` slot deterministically using `ConnectionLimit::hold()`.
    let _hold = limit.hold();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let res = sp.memory.get(
        "m-absent",
        AsOf::at(samples::MEMORY_AT),
        ReadFlags::at(samples::MEMORY_AT),
        &reader,
    );
    drop(_hold);

    assert!(
        matches!(res, Err(StoreError::Busy)),
        "absent-memory read MUST acquire ConnectionLimit turn before probing store.sqlite3 (got {res:?})"
    );
}

/// Astra R2 #4: Reopening a completed retirement whose `moved.json` carries a preserved
/// `moveRecord` with a tampered MAC MUST return `StoreError::Corrupt` (NOT `Retired`).
#[test]
fn reopen_completed_moved_json_verifies_preserved_move_record_mac() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    std::fs::create_dir_all(&space_dir).unwrap();
    let mac = "hmac-sha256:good-mac";
    let verifier = accept_verifier(mac);

    let bad_record = serde_json::json!({
        "version": 1,
        "id": "mv-tampered-moved",
        "space": "main",
        "state": "retired",
        "from": { "backend": "embedded", "storeId": "sid-src-1" },
        "to": { "backend": "pg1", "storeId": "mv:mv-tampered-moved:abc" },
        "mac": "hmac-sha256:TAMPERED"
    })
    .to_string();
    let moved_json = serde_json::json!({
        "moveId": "mv-tampered-moved",
        "targetBackend": "pg1",
        "retiredAt": "2026-12-01T06:00:00.000Z",
        "completed": true,
        "aborted": false,
        "moveRecord": bad_record
    });
    std::fs::write(space_dir.join("moved.json"), moved_json.to_string()).unwrap();

    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier);
    assert!(
        matches!(backend.open_space("main"), Err(StoreError::Corrupt(_))),
        "reopen of moved.json with tampered moveRecord MAC MUST fail Corrupt"
    );
}

/// Astra R2 #5 + #6: Both `inspect_embedded_move_state` and `EmbeddedBackend::open_space` MUST
/// serialize with exclusive `move.lock`, so neither can observe a torn half-retired state.
#[test]
fn inspect_and_open_space_serialize_with_exclusive_move_lock() {
    let dir = tempfile::tempdir().unwrap();
    let tight = StoreOptions {
        lock_timeout_ms: 80,
    };
    let backend = EmbeddedBackend::new(dir.path(), tight);
    let space_dir = backend.space_dir("main");
    let sp = backend.open_space("main").unwrap();
    drop(sp);

    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("move.lock"))
        .unwrap();
    lock_file.lock().unwrap();

    assert!(
        matches!(
            umbel_store_embedded::inspect_embedded_move_state(&space_dir, tight),
            Err(StoreError::Busy)
        ),
        "inspect_embedded_move_state MUST wait on exclusive move.lock"
    );
    assert!(
        matches!(backend.open_space("main"), Err(StoreError::Busy)),
        "open_space MUST wait on exclusive move.lock"
    );
    lock_file.unlock().unwrap();
}

/// R3 Blocker #1 (Opus + Astra): `SqliteMemoryStore::check()` MUST run the FTS5 integrity-check
/// outside `snap_tx` so concurrent memory writers do not cause `SQLITE_BUSY_SNAPSHOT` (reported
/// falsely as a corrupt `store.memory_index`) and are not blocked across the full seal scan.
#[test]
fn memory_check_does_not_fail_fts_under_concurrent_writers() {
    let dir = tempfile::tempdir().unwrap();
    let opts_tight = StoreOptions {
        lock_timeout_ms: 500,
    };
    let backend = EmbeddedBackend::new(dir.path(), opts_tight);
    let sp = backend.open_space_concrete("main").unwrap();
    for i in 1..=25 {
        write_sample_memory(sp.sqlite_memory.as_ref(), i, &format!("seed-{i}"), "body");
    }

    // Deterministic check: while another writer holds a write transaction on `memory.sqlite3`,
    // `check()` MUST return `Err(StoreError::Busy)` rather than `Ok(MemoryCheck { fts: Some(...) })`
    // (which `admin.rs` would misreport as a corrupt FTS5 index!).
    let tight_backend = EmbeddedBackend::new(
        dir.path(),
        StoreOptions {
            lock_timeout_ms: 80,
        },
    );
    let tight_sp = tight_backend.open_space_concrete("main").unwrap();
    let mem_db = dir.path().join("main/store/memory.sqlite3");
    let writer_conn = rusqlite::Connection::open(&mem_db).unwrap();
    writer_conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let busy_res = tight_sp.sqlite_memory.check();
    writer_conn.execute_batch("ROLLBACK;").unwrap();
    drop(writer_conn);
    assert!(
        matches!(busy_res, Err(StoreError::Busy)),
        "check() under active memory write lock MUST return Busy, never false FTS failure (got {busy_res:?})"
    );

    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_w = std::sync::Arc::clone(&stop);
    let mem_w = std::sync::Arc::clone(&sp.sqlite_memory);
    let writer = std::thread::spawn(move || {
        let mut n = 100_u64;
        while !stop_w.load(std::sync::atomic::Ordering::Relaxed) {
            let mut entry = samples::memory_entry(
                n,
                "human:ada",
                &["space"],
                &format!("conc-{n}"),
                &format!("body {n}"),
            );
            entry.scope.space = "main".to_owned();
            entry.envelope.space = "main".to_owned();
            let batch = samples::memory_batch(samples::MEMORY_AT + n as i64, vec![entry]);
            let _ = umbel_store::MemoryStore::write(mem_w.as_ref(), batch);
            n += 1;
        }
    });

    for _ in 0..20 {
        match sp.sqlite_memory.check() {
            Ok(check) => {
                assert!(
                    check.fts.is_none(),
                    "concurrent writer MUST NOT trigger false FTS integrity failure: {:?}",
                    check.fts
                );
            }
            Err(StoreError::Busy) => {}
            Err(other) => panic!("unexpected check error under concurrent writers: {other:?}"),
        }
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    writer.join().unwrap();
}

/// R3 Blocker #4 (Astra): A stale handle from a previous move target X calling
/// `import_archive_for_move` MUST verify target identity under the exclusive lock BEFORE running
/// `cleanup_interrupted_import_locked`, so it cannot destroy a replacement target Y's pending
/// import files.
#[test]
fn stale_move_import_does_not_wipe_replacement_targets_interrupted_import() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let mac = "hmac-sha256:good-r3-b4";
    let verifier = accept_verifier(mac);
    let backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(Arc::clone(&verifier));

    let sid_x = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        "mv-x-b4",
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-x-b4",
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();
    let stale_x = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();

    // Retire X (with signed `aborted` record) and prepare replacement target Y.
    let aborted_x = serde_json::json!({
        "version": 1,
        "id": "mv-x-b4",
        "space": "main",
        "from": { "backend": "pg1", "storeId": "pg-src-b4" },
        "to": { "backend": "embedded", "storeId": sid_x },
        "state": "aborted",
        "mac": mac
    })
    .to_string();
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-x-b4".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T11:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid_x),
        true,
        Some(&aborted_x),
        opts(),
        None,
        Some(&verifier),
    )
    .unwrap();
    let _sid_y = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-y-b4",
        opts(),
        None,
        Some(&verifier),
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-y-b4",
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();

    // Stage an in-progress import marker + memory file on Y.
    let mem_y = space_dir.join("store/memory.sqlite3");
    std::fs::write(&mem_y, b"replacement-target-staged-memory").unwrap();
    let conn_y = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn_y
        .execute(
            "INSERT INTO meta (key, value) VALUES ('import_in_progress', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            [serde_json::json!({
                "touched_memory": true,
                "memory_existed": false,
                "memory_initialized": false,
                "pre_erasure_seq": 0,
                "created_keys": false
            })
            .to_string()],
        )
        .unwrap();
    drop(conn_y);

    // Delayed retry from stale X MUST fail with `Busy` and leave Y's memory file & marker intact!
    let mut empty = std::iter::empty::<Result<umbel_store::archive::ArchiveItem, StoreError>>();
    let res = stale_x.admin.import_archive_for_move(
        &mut empty, None, None, None, None, false, false, "mv-x-b4", &sid_x,
    );
    assert!(
        matches!(res, Err(StoreError::Busy)),
        "stale move import MUST fail Busy (got {res:?})"
    );
    assert!(
        mem_y.exists(),
        "stale move import MUST NOT unlink replacement target Y's memory.sqlite3"
    );
}

/// R3 Blocker #7 (Astra): Move-target operations (`verify_embedded_copying_target`,
/// `read_embedded_graph_applied`, `set_embedded_graph_applied_for_move`,
/// `export_embedded_move_aux`, `import_embedded_move_aux_for_move`, `applied_for_move`,
/// `begin_write_for_move`) MUST reject a `copying` target whose `meta.import_in_progress` is set.
#[test]
fn move_target_operations_fence_import_in_progress() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-fence-iip";
    let mac = "hmac-sha256:good-b7";
    let verifier = accept_verifier(mac);

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();
    let backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier.clone());
    let sp = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();

    // Inject `meta.import_in_progress` (simulating crash at `import-after-store`).
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('import_in_progress', ?1) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [serde_json::json!({
            "touched_memory": true,
            "memory_existed": false,
            "memory_initialized": false,
            "pre_erasure_seq": 0,
            "created_keys": false
        })
        .to_string()],
    )
    .unwrap();
    drop(conn);

    assert!(matches!(
        umbel_store_embedded::verify_embedded_copying_target(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            None,
            Some(&verifier),
        ),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        umbel_store_embedded::read_embedded_graph_applied(
            &space_dir,
            "main",
            opts(),
            Some((move_id, &sid, &["copying"])),
            None,
            Some(&verifier),
        ),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        umbel_store_embedded::set_embedded_graph_applied_for_move(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            0,
            None,
            Some(&verifier),
        ),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        umbel_store_embedded::export_embedded_move_aux(
            &space_dir,
            "main",
            opts(),
            1000,
            Some((move_id, &sid, &["copying"])),
            None,
            Some(&verifier),
        ),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        umbel_store_embedded::import_embedded_move_aux_for_move(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            &umbel_store::archive::MoveAuxState::default(),
            None,
            Some(&verifier),
        ),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        sp.tantivy.applied_for_move(move_id, &sid, &["copying"]),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        sp.tantivy.begin_write_for_move(move_id, &sid),
        Err(StoreError::Busy)
    ));
}

/// R3 Blocker #8 (Astra): After `import_archive_for_move` persists a distinct memory `store_id`
/// (e.g., from a PG -> embedded keyfile bundle), `import_embedded_move_aux_for_move` MUST succeed
/// on the same authenticated copying target rather than returning `Busy`.
#[test]
fn aux_import_accepts_distinct_memory_store_id_from_move_archive_import() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-distinct-mem-sid";
    let mac = "hmac-sha256:good-b8";
    let verifier = accept_verifier(mac);

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();
    let backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier.clone());
    let sp = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();

    // Import an archive containing a memory receipt and a keyfile bundle with a DISTINCT random
    // `memory_store_id` (matching PG -> embedded move copy in `channel.rs`).
    let distinct_mem_sid = umbel_store_embedded::new_keyfile_store_id().unwrap();
    assert_ne!(distinct_mem_sid, sid);
    let bundle = umbel_store_embedded::KeyfileExport {
        store_id: distinct_mem_sid.clone(),
        entries: std::collections::HashMap::new(),
    };
    let items = vec![Ok(umbel_store::archive::ArchiveItem::MemoryReceipt {
        owner: "owner-1".to_owned(),
        authority: "user".to_owned(),
        key: "idem-1".to_owned(),
        rev: 1,
        at: "2026-12-01T14:00:00.000Z".to_owned(),
        receipt: serde_json::json!({"ok": true}).to_string(),
    })];
    let mut iter = items.into_iter();
    sp.admin
        .import_archive_for_move(
            &mut iter,
            Some(&bundle),
            Some(&distinct_mem_sid),
            None,
            None,
            false,
            false,
            move_id,
            &sid,
        )
        .unwrap();

    // Now import memory aux (erasure notices & acks) on the same authenticated target.
    let aux = umbel_store::archive::MoveAuxState {
        erasure_notices: vec![umbel_store::outbox::ErasureNotice {
            seq: 4,
            ids: vec!["m-erased-1".to_owned()],
            at: 4000,
        }],
        erasure_acks: vec![umbel_store::archive::MoveErasureAck {
            instance: "inst-a".to_owned(),
            seq: 4,
        }],
        ..Default::default()
    };
    umbel_store_embedded::import_embedded_move_aux_for_move(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &aux,
        None,
        Some(&verifier),
    )
    .expect("import_embedded_move_aux_for_move MUST accept distinct memory store_id from import_archive_for_move");

    let exported = umbel_store_embedded::export_embedded_move_aux(
        &space_dir,
        "main",
        opts(),
        1000,
        Some((move_id, &sid, &["copying"])),
        None,
        Some(&verifier),
    )
    .unwrap();
    assert_eq!(exported.erasure_notices.len(), 1);
    assert_eq!(exported.erasure_notices[0].seq, 4);
    assert_eq!(exported.erasure_acks.len(), 1);
}

/// R3 Blocker #10 (Astra): Move-specific lexical reads (`applied_for_move`,
/// `indexed_docs_for_move`, `chunks_for_move`) and `begin_write_for_move` MUST acquire the
/// configured `ConnectionLimit` before opening SQLite (D204).
#[test]
fn move_lexical_reads_and_begin_write_respect_connection_limit() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-lex-limit";
    let mac = "hmac-sha256:good-b10";
    let verifier = accept_verifier(mac);
    let tight = StoreOptions {
        lock_timeout_ms: 80,
    };

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        tight,
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();

    let limit = ConnectionLimit::new(1);
    let backend = EmbeddedBackend::new(dir.path(), tight)
        .with_connection_limit(limit.clone())
        .with_move_record_verifier(verifier);
    let sp = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();

    let hold = limit.hold();
    assert!(
        matches!(
            sp.tantivy.applied_for_move(move_id, &sid, &["copying"]),
            Err(StoreError::Busy)
        ),
        "applied_for_move MUST wait on ConnectionLimit"
    );
    assert!(
        matches!(
            sp.tantivy
                .indexed_docs_for_move(&reader, move_id, &sid, &["copying"]),
            Err(StoreError::Busy)
        ),
        "indexed_docs_for_move MUST wait on ConnectionLimit"
    );
    assert!(
        matches!(
            sp.tantivy
                .chunks_for_move("notes/a", &reader, move_id, &sid, &["copying"]),
            Err(StoreError::Busy)
        ),
        "chunks_for_move MUST wait on ConnectionLimit"
    );
    assert!(
        matches!(
            sp.tantivy.begin_write_for_move(move_id, &sid),
            Err(StoreError::Busy)
        ),
        "begin_write_for_move MUST wait on ConnectionLimit"
    );
    drop(hold);

    assert_eq!(
        sp.tantivy
            .applied_for_move(move_id, &sid, &["copying"])
            .unwrap(),
        0
    );
}

/// Opus R3 Improvement #4: Same-move retire retries MUST preserve committed `aborted = false`
/// even if a retry passes `aborted = true` (in addition to preserving `aborted = true` when a
/// retry passes `aborted = false`).
#[test]
fn path_level_retire_retry_preserves_committed_non_aborted_disposition() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let sp = backend.open_space("main").unwrap();
    drop(sp);

    let move_id = "mv-keep-not-aborted";
    let mac = "hmac-sha256:keep-not-aborted";
    let verifier = accept_verifier(mac);
    let src_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    let src_rec = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "from": { "backend": "embedded", "storeId": src_sid },
        "to": { "backend": "pg1", "storeId": "pg-dst" },
        "state": "switched",
        "mac": mac
    })
    .to_string();
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: move_id.to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T15:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&src_sid),
        false,
        Some(&src_rec),
        opts(),
        None,
        Some(&verifier),
    )
    .unwrap();

    // Retry with `aborted = true`: MUST NOT flip committed `aborted = false` to `true`!
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: move_id.to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T15:05:00.000Z".to_owned(),
            completed: false,
        },
        None,
        true,
        Some(&src_rec),
        opts(),
        None,
        Some(&verifier),
    )
    .unwrap();

    let st = umbel_store_embedded::inspect_embedded_move_state(&space_dir, opts()).unwrap();
    assert!(
        !st.retired_aborted,
        "same-move retire retry with aborted=true MUST NOT overwrite committed aborted=false"
    );
}

/// Astra R3 Improvement #1: `inspect_embedded_move_state` on a populated space without `move.lock`
/// MUST stay strictly read-only and MUST NOT create `move.lock`.
#[test]
fn inspect_embedded_move_state_does_not_create_move_lock_on_populated_space() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let store = umbel_store_embedded::SqliteStore::open(&space_dir, "main", opts()).unwrap();
    let mut doc = samples::document("notes/ro", &["space"], "body", "d1");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    umbel_store::DocumentStore::put_document(&store, doc, Expect::Any).unwrap();
    drop(store);
    let _ = std::fs::remove_file(space_dir.join("move.lock"));
    assert!(!space_dir.join("move.lock").exists());

    let st = umbel_store_embedded::inspect_embedded_move_state(&space_dir, opts()).unwrap();
    assert!(st.has_store_db);
    assert!(!st.empty);
    assert!(
        !space_dir.join("move.lock").exists(),
        "read-only inspect_embedded_move_state MUST NOT create move.lock"
    );
}

/// R4 Blocker #2 (Astra + Opus): `transition_embedded_move_record_cas` MUST fence forward
/// transitions (`copying -> verified`) while `meta.import_in_progress` is set, while still
/// permitting `copying -> aborted`.
#[test]
fn transition_cas_fences_import_in_progress_on_forward_transition() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-r4-b2";
    let mac = "hmac-sha256:r4-b2";
    let verifier = accept_verifier(mac);
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": mac
            })
            .to_string())
        },
    )
    .unwrap();

    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('import_in_progress', ?1) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [serde_json::json!({
            "touched_memory": true,
            "memory_existed": false,
            "memory_initialized": false,
            "pre_erasure_seq": 0,
            "created_keys": false
        })
        .to_string()],
    )
    .unwrap();
    drop(conn);

    let verified_rec = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "verified",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": mac
    })
    .to_string();
    let v_2821 = accept_verifier(mac);
    let res = umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &verified_rec,
        None,
        Some(&v_2821),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    );
    assert!(
        matches!(res, Err(StoreError::Busy)),
        "forward transition copying->verified MUST fail Busy while import_in_progress is set (got {res:?})"
    );

    // Aborting a crashed import (`copying -> aborted`) remains allowed.
    let aborted_rec = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "aborted",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": mac
    })
    .to_string();
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &aborted_rec,
        None,
        Some(&v_2821),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    )
    .expect("abort transition copying->aborted must still succeed when import crashed");
}

/// R4 Blocker #4 (Astra + Opus): Direct `SqliteMemoryStore::open`, `provision_space`, and
/// `is_space_empty_readonly` MUST NOT run interrupted-import cleanup on an unauthenticated or
/// tampered move target.
#[test]
fn direct_memory_open_provision_and_is_space_empty_do_not_wipe_unauthenticated_move_import() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-r4-b4";
    let setup_v = accept_verifier("hmac-sha256:TAMPERED");
    let _sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &setup_v,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": "hmac-sha256:TAMPERED"
            })
            .to_string())
        },
    )
    .unwrap();
    let staged_mem = space_dir.join("store/memory.sqlite3");
    std::fs::write(&staged_mem, b"staged-move-memory").unwrap();
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('import_in_progress', ?1) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [serde_json::json!({
            "touched_memory": true,
            "memory_existed": false,
            "memory_initialized": false,
            "pre_erasure_seq": 0,
            "created_keys": false
        })
        .to_string()],
    )
    .unwrap();
    drop(conn);

    // Direct `SqliteMemoryStore::open` (no verifier) MUST refuse and preserve staged file.
    assert!(
        matches!(
            umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", opts()),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "direct SqliteMemoryStore::open MUST refuse unauthenticated move target import cleanup"
    );
    assert!(staged_mem.exists());

    // `is_space_empty_readonly` (no verifier) MUST refuse and preserve staged file.
    assert!(
        matches!(
            umbel_store_embedded::is_space_empty_readonly(&space_dir, opts()),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "is_space_empty_readonly MUST refuse unauthenticated move target import cleanup"
    );
    assert!(staged_mem.exists());

    // `provision_space` with no verifier -> `Unavailable`; with verifier -> `Corrupt`; both preserve file.
    let b_no_v = EmbeddedBackend::new(dir.path(), opts());
    assert!(matches!(
        b_no_v.provision_space("main"),
        Err(StoreError::Unavailable { retryable: false })
    ));
    assert!(staged_mem.exists());

    let b_v = EmbeddedBackend::new(dir.path(), opts())
        .with_move_record_verifier(accept_verifier("hmac-sha256:good"));
    assert!(matches!(
        b_v.provision_space("main"),
        Err(StoreError::Corrupt(_))
    ));
    assert!(staged_mem.exists());
}

/// R4 Blocker #6 (Astra): Public `StoreAdmin::check` MUST propagate `StoreError::Busy` when
/// `memory.sqlite3` is write-locked rather than reporting a false `store.memory` corruption
/// finding advising restore from backup.
#[test]
fn store_admin_check_propagates_busy_under_held_memory_write_lock() {
    let dir = tempfile::tempdir().unwrap();
    let tight = StoreOptions {
        lock_timeout_ms: 80,
    };
    let backend = EmbeddedBackend::new(dir.path(), tight);
    let sp = backend.open_space_concrete("main").unwrap();
    write_sample_memory(sp.sqlite_memory.as_ref(), 1, "m1", "body");

    let mem_db = dir.path().join("main/store/memory.sqlite3");
    let writer = rusqlite::Connection::open(&mem_db).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let res = umbel_store::StoreAdmin::check(sp.admin.as_ref());
    writer.execute_batch("ROLLBACK;").unwrap();
    drop(writer);

    assert!(
        matches!(res, Err(StoreError::Busy)),
        "StoreAdmin::check MUST propagate Busy under active memory write lock (got {res:?})"
    );
}

/// R4 Blocker #7 (Astra): once `store.sqlite3` is unlinked and a legacy `moved.json` appears, a
/// retained `SpaceSnapshot`'s `export`, `archive_digest` and `content_digest` all fail with
/// `Corrupt` (NOT `Retired`). The legacy marker alone answers `Corrupt` (`read_move_file`
/// refuses it whatever its `moveRecord` holds), so this proves the marker's refusal, not MAC
/// authentication: `retained_snapshot_authenticates_the_retired_move_record_mac` in
/// `snapshot_move_guards.rs` proves that (#4505).
///
/// Unix only: the state under test is a snapshot still holding `store.sqlite3` open after it is
/// unlinked. Windows refuses to delete a file with an open handle, and retirement there closes
/// the space's handles before the delete, so the state cannot arise (#4479).
#[cfg(unix)]
#[test]
fn retained_snapshot_refuses_a_legacy_moved_json_after_store_db_unlinked() {
    let dir = tempfile::tempdir().unwrap();
    let mac = "hmac-sha256:good-b7-snap";
    let verifier = accept_verifier(mac);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier);
    let sp = backend.open_space_concrete("main").unwrap();
    let mut doc = samples::document("notes/s1", &["space"], "body", "d1");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    umbel_store::DocumentStore::put_document(sp.sqlite.as_ref(), doc, Expect::Any).unwrap();
    let snap = umbel_store::StoreAdmin::snapshot(sp.admin.as_ref()).unwrap();

    // Simulate completed retirement that unlinked `store.sqlite3` and wrote `moved.json` with a
    // tampered preserved `moveRecord`.
    let space_dir = backend.space_dir("main");
    std::fs::remove_file(space_dir.join("store/store.sqlite3")).unwrap();
    let bad_record = serde_json::json!({
        "version": 1,
        "id": "mv-snap-tamper",
        "space": "main",
        "state": "retired",
        "from": { "backend": "embedded", "storeId": "sid-old" },
        "to": { "backend": "pg1", "storeId": "mv:mv-snap-tamper:abc" },
        "mac": "hmac-sha256:TAMPERED"
    })
    .to_string();
    let moved = serde_json::json!({
        "moveId": "mv-snap-tamper",
        "targetBackend": "pg1",
        "retiredAt": "2026-12-01T18:00:00.000Z",
        "completed": true,
        "moveRecord": bad_record
    });
    std::fs::write(space_dir.join("moved.json"), moved.to_string()).unwrap();

    assert!(
        matches!(snap.archive_digest(), Err(StoreError::Corrupt(_))),
        "retained snapshot archive_digest MUST refuse a legacy moved.json after store.sqlite3 is unlinked"
    );
    assert!(
        matches!(snap.content_digest(), Err(StoreError::Corrupt(_))),
        "retained snapshot content_digest MUST refuse a legacy moved.json after store.sqlite3 is unlinked"
    );
    assert!(
        matches!(snap.export(&mut |_| Ok(())), Err(StoreError::Corrupt(_))),
        "retained snapshot export MUST refuse a legacy moved.json after store.sqlite3 is unlinked"
    );
}

/// R4 Blocker #8 (Astra): `StoreAdmin::snapshot` and retained snapshot `archive_digest` /
/// `content_digest` MUST acquire the backend's `ConnectionLimit` (D204).
#[test]
fn snapshot_open_and_digest_respect_backend_connection_limit() {
    let dir = tempfile::tempdir().unwrap();
    let tight = StoreOptions {
        lock_timeout_ms: 80,
    };
    let limit = ConnectionLimit::new(1);
    let backend = EmbeddedBackend::new(dir.path(), tight).with_connection_limit(limit.clone());
    let sp = backend.open_space_concrete("main").unwrap();
    let mut doc = samples::document("notes/lim", &["space"], "body", "d1");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    umbel_store::DocumentStore::put_document(sp.sqlite.as_ref(), doc, Expect::Any).unwrap();

    let hold = limit.hold();
    assert!(
        matches!(
            umbel_store::StoreAdmin::snapshot(sp.admin.as_ref()),
            Err(StoreError::Busy)
        ),
        "StoreAdmin::snapshot MUST respect backend ConnectionLimit"
    );
    drop(hold);

    let snap = umbel_store::StoreAdmin::snapshot(sp.admin.as_ref()).unwrap();
    let hold2 = limit.hold();
    assert!(
        matches!(snap.archive_digest(), Err(StoreError::Busy)),
        "retained snapshot archive_digest MUST respect backend ConnectionLimit"
    );
    assert!(
        matches!(snap.content_digest(), Err(StoreError::Busy)),
        "retained snapshot content_digest MUST respect backend ConnectionLimit"
    );
    drop(hold2);

    assert!(snap.archive_digest().is_ok());
    assert!(snap.content_digest().is_ok());
}

fn r6_signed_record_json(
    space: &str,
    move_id: &str,
    state: &str,
    store_id: &str,
    mac: &str,
) -> String {
    serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "state": state,
        "from": { "backend": "pg-src", "storeId": "pg-src-sid" },
        "to": { "backend": "embedded", "storeId": store_id },
        "mac": mac
    })
    .to_string()
}

/// R6 Group 1 (#82): direct `SqliteStore::open`, `SqliteMemoryStore::open`, and
/// `TantivyIndex::open` MUST cross `move_gate` and reject an unauthenticated `copying` target
/// without creating `index/v2/` or deleting retired index directories.
#[test]
fn r6_direct_store_memory_and_index_opens_reject_unauthenticated_copying_target() {
    let dir = tempfile::tempdir().expect("temp");
    let space = "r6-direct-copying";
    let space_dir = dir.path().join(space);
    let opts = StoreOptions::default();

    let setup_v = accept_verifier("good-sig");
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        space,
        "mv-r6-direct",
        opts,
        &setup_v,
        |sid| {
            Ok(r6_signed_record_json(
                space,
                "mv-r6-direct",
                "copying",
                sid,
                "good-sig",
            ))
        },
    )
    .expect("prepare copying target");
    assert!(sid.starts_with("mv:mv-r6-direct:"));

    // Plant an older retired index schema dir (`index/v1`) and verify `TantivyIndex::open` does
    // not remove it or create `index/v2` when the target is an unauthenticated copying target.
    let v1_dir = space_dir.join("index").join("v1");
    std::fs::create_dir_all(&v1_dir).expect("create v1 dir");
    std::fs::write(v1_dir.join("sentinel"), b"keep").expect("write sentinel");

    let doc_err = umbel_store_embedded::SqliteStore::open(&space_dir, space, opts)
        .err()
        .expect("direct SqliteStore::open must reject unauthenticated copying target");
    assert!(
        matches!(
            doc_err,
            StoreError::Unavailable { retryable: false } | StoreError::Busy
        ),
        "expected Unavailable/Busy from SqliteStore::open, got {doc_err:?}"
    );

    let mem_err = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, space, opts)
        .err()
        .expect("direct SqliteMemoryStore::open must reject unauthenticated copying target");
    assert!(
        matches!(
            mem_err,
            StoreError::Unavailable { retryable: false } | StoreError::Busy
        ),
        "expected Unavailable/Busy from SqliteMemoryStore::open, got {mem_err:?}"
    );

    let idx_err = umbel_store_embedded::TantivyIndex::open(&space_dir, space, opts)
        .err()
        .expect("direct TantivyIndex::open must reject unauthenticated copying target");
    assert!(
        matches!(
            idx_err,
            StoreError::Unavailable { retryable: false } | StoreError::Busy
        ),
        "expected Unavailable/Busy from TantivyIndex::open, got {idx_err:?}"
    );
    assert!(
        v1_dir.join("sentinel").is_file(),
        "failed TantivyIndex::open must not delete retired schema dirs"
    );
    assert!(
        !space_dir.join("index").join("v2").exists(),
        "failed TantivyIndex::open must not create index/v2"
    );
}

/// R6 Group 2 (#72/#86): `EmbeddedBackend::open_space`, `SqliteStore::open_with_limit`, and
/// `StoreAdmin::freeze`/`thaw` MUST respect `ConnectionLimit` before opening SQLite.
#[test]
fn r6_backend_open_and_freeze_thaw_respect_connection_limit() {
    let dir = tempfile::tempdir().expect("temp");
    let space = "r6-limit";
    let opts = StoreOptions {
        lock_timeout_ms: 80,
    };
    let limit = ConnectionLimit::new(1);
    let backend = EmbeddedBackend::new(dir.path(), opts).with_connection_limit(limit.clone());
    let sp = backend.open_space_concrete(space).expect("initial open");
    drop(sp);

    // Hold the sole connection turn from a background thread while opening/freezing/thawing.
    let (tx_ready, rx_ready) = std::sync::mpsc::channel();
    let (tx_release, rx_release) = std::sync::mpsc::channel();
    let limit_bg = limit.clone();
    let holder = std::thread::spawn(move || {
        let _hold = limit_bg.hold();
        tx_ready.send(()).expect("signal ready");
        rx_release.recv().expect("wait release");
    });
    rx_ready.recv().expect("wait ready");

    let open_err = backend
        .open_space_concrete(space)
        .err()
        .expect("open_space must fail Busy when ConnectionLimit is exhausted");
    assert!(
        matches!(open_err, StoreError::Busy),
        "expected Busy from open_space under held limit, got {open_err:?}"
    );

    let direct_err = umbel_store_embedded::SqliteStore::open_with_limit(
        &dir.path().join(space),
        space,
        opts,
        limit.clone(),
    )
    .err()
    .expect("SqliteStore::open_with_limit must fail Busy when ConnectionLimit is exhausted");
    assert!(
        matches!(direct_err, StoreError::Busy),
        "expected Busy from SqliteStore::open_with_limit under held limit, got {direct_err:?}"
    );

    tx_release.send(()).expect("release holder");
    holder.join().expect("join holder");

    // Now open a space, then hold the turn from a background thread and verify freeze & thaw fail
    // Busy without opening SQLite.
    let sp = backend.open_space_concrete(space).expect("reopen");
    let (tx_ready, rx_ready) = std::sync::mpsc::channel();
    let (tx_release, rx_release) = std::sync::mpsc::channel();
    let limit_bg = limit.clone();
    let holder = std::thread::spawn(move || {
        let _hold = limit_bg.hold();
        tx_ready.send(()).expect("signal ready");
        rx_release.recv().expect("wait release");
    });
    rx_ready.recv().expect("wait ready");

    let freeze_err = umbel_store::StoreAdmin::freeze(
        sp.admin.as_ref(),
        umbel_store::FreezeMark {
            move_id: "mv-r6-frz".to_owned(),
            target_backend: "pg-r6".to_owned(),
            frozen_at: "2026-12-01T21:00:00.000Z".to_owned(),
        },
    )
    .expect_err("freeze must return Busy under held ConnectionLimit");
    assert!(
        matches!(freeze_err, StoreError::Busy),
        "expected Busy from freeze under held limit, got {freeze_err:?}"
    );

    let thaw_err = umbel_store::StoreAdmin::thaw(sp.admin.as_ref())
        .expect_err("thaw must return Busy under held ConnectionLimit");
    assert!(
        matches!(thaw_err, StoreError::Busy),
        "expected Busy from thaw under held limit, got {thaw_err:?}"
    );

    tx_release.send(()).expect("release holder");
    holder.join().expect("join holder");
}

/// R6 Group 2 (#87): concurrent side-effect-free open probes and `freeze`/`thaw` under
/// `ConnectionLimit::new(1)` MUST follow the canonical `move.lock -> ConnectionLimit -> SQLite`
/// order and never deadlock.
#[test]
fn r6_side_effect_free_probe_and_thaw_do_not_deadlock_under_max_connections_one() {
    let dir = tempfile::tempdir().expect("temp");
    let space = "r6-lock-order";
    // The opener polls `move.lock` while this thread freezes and thaws back to back, so it can
    // wait out most of the loop: on Windows it answered Busy at 2 s in a full suite run, and at
    // 300 ms with the test alone, with no deadlock (#4479). A deadlock still fails, at 30 s.
    let opts = StoreOptions {
        lock_timeout_ms: 30_000,
    };
    let limit = ConnectionLimit::new(1);
    let backend = Arc::new(EmbeddedBackend::new(dir.path(), opts).with_connection_limit(limit));
    let sp = backend.open_space_concrete(space).expect("open");
    let admin = Arc::clone(&sp.admin);

    let barrier = Arc::new(Barrier::new(2));
    let b1 = Arc::clone(&barrier);
    let backend_t = Arc::clone(&backend);
    let t_open = std::thread::spawn(move || {
        b1.wait();
        for _ in 0..12 {
            let opened = backend_t
                .open_space_concrete(space)
                .expect("open_space must not deadlock or time out against freeze/thaw");
            drop(opened);
        }
    });

    barrier.wait();
    for i in 0..8 {
        umbel_store::StoreAdmin::freeze(
            admin.as_ref(),
            umbel_store::FreezeMark {
                move_id: format!("mv-r6-lo-{i}"),
                target_backend: "pg-r6".to_owned(),
                frozen_at: "2026-12-01T21:00:00.000Z".to_owned(),
            },
        )
        .expect("freeze must not deadlock");
        umbel_store::StoreAdmin::thaw(admin.as_ref()).expect("thaw must not deadlock");
    }
    t_open.join().expect("open thread must succeed");
}
