//! Round 8 failing-first regression tests for the 7 PR-introduced blockers on `f060f92bd`.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::{
    Backend as _, IndexFilters, IndexQuery, MemoryStore as _, ReaderFilter, RetiredMark, StoreError,
};
use umbel_store_embedded::{EmbeddedBackend, MoveRecordVerifier, SqliteMemoryStore, StoreOptions};

const CHILD_ENV: &str = "UMBEL_D240_R8_CRASH_CHILD";
const CHILD_DIR_ENV: &str = "UMBEL_D240_R8_CRASH_DIR";
const CHILD_OP_ENV: &str = "UMBEL_D240_R8_CRASH_OP";
const GOOD_MAC: &str = "hmac-sha256:good-d240-r8";

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 500,
    }
}

fn verifier(expected_mac: &'static str) -> MoveRecordVerifier {
    Arc::new(move |_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(expected_mac) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad test move record MAC".to_owned()))
        }
    })
}

fn signed_target_record(
    move_id: &str,
    space: &str,
    state: &str,
    to_store_id: &str,
    from_backend: &str,
    mac: &str,
) -> String {
    serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "from": { "backend": from_backend, "storeId": "pg-src-r8" },
        "to": { "backend": "embedded", "storeId": to_store_id },
        "state": state,
        "frozenAt": "2026-12-03T00:00:00.000Z",
        "mac": mac
    })
    .to_string()
}

fn signed_source_record(
    move_id: &str,
    space: &str,
    state: &str,
    from_store_id: &str,
    to_backend: &str,
    mac: &str,
) -> String {
    serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "from": { "backend": "embedded", "storeId": from_store_id },
        "to": { "backend": to_backend, "storeId": "pg-dst-r8" },
        "state": state,
        "frozenAt": "2026-12-03T00:00:00.000Z",
        "mac": mac
    })
    .to_string()
}

fn spawn_crash_child(space_dir: &Path, op: &str, crash_at: &str) {
    let exe = std::env::current_exe().expect("test binary path");
    let status = Command::new(exe)
        .arg("--exact")
        .arg("move_protocol_d240_r8::r8_crash_child_entry")
        .arg("--nocapture")
        .env(CHILD_ENV, "1")
        .env(CHILD_DIR_ENV, space_dir)
        .env(CHILD_OP_ENV, op)
        .env("UMBEL_TEST_CRASH_AT", crash_at)
        .status()
        .expect("spawn crash child");
    assert!(
        !status.success(),
        "child op `{op}` at crash point `{crash_at}` must abort non-zero, got {status}"
    );
}

#[test]
fn r8_crash_child_entry() {
    if std::env::var(CHILD_ENV).ok().as_deref() != Some("1") {
        return;
    }
    let space_dir = std::path::PathBuf::from(std::env::var(CHILD_DIR_ENV).unwrap());
    let op = std::env::var(CHILD_OP_ENV).unwrap();
    let v = verifier(GOOD_MAC);
    match op.as_str() {
        "prepare_b3" => {
            let _ = umbel_store_embedded::prepare_embedded_move_target_with(
                &space_dir,
                "main",
                "mv-r8-b3",
                opts(),
                None,
                Some(&v),
                |sid| {
                    Ok(signed_target_record(
                        "mv-r8-b3", "main", "copying", sid, "pg1", GOOD_MAC,
                    ))
                },
            );
        }
        "import_b4" => {
            let mf: serde_json::Value =
                serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap())
                    .unwrap();
            let sid = mf["storeId"].as_str().unwrap().to_owned();
            let root = space_dir.parent().unwrap();
            let backend = EmbeddedBackend::new(root, opts()).with_move_record_verifier(v.clone());
            let target_space = backend
                .open_space_for_move_admin(&space_dir, "main")
                .unwrap();
            let items: Vec<ArchiveItem> = vec![ArchiveItem::MemoryErasure {
                owner: "human:ada".to_owned(),
                key_prefix: "cap:r8-placeholder".to_owned(),
                erased_at: "2026-12-03T00:00:00.000Z".to_owned(),
                trace_id: Some("tr-r8-b4".to_owned()),
            }];
            let mut iter = items.into_iter().map(Ok);
            let _ = target_space.admin.import_archive_for_move(
                &mut iter, None, None, None, None, false, true, "mv-r8-b4", &sid,
            );
        }
        "hold_snapshot_b5" => {
            let root = space_dir.parent().unwrap();
            let backend = EmbeddedBackend::new(root, opts());
            let sp = backend.open_space("main").unwrap();
            let _snap = sp.admin.snapshot().unwrap();
            let ready = space_dir.join("snap-ready.flag");
            let release = space_dir.join("snap-release.flag");
            std::fs::write(&ready, b"ready").unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !release.exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }
        other => panic!("unknown r8 child op `{other}`"),
    }
}

/// R8 Blocker #1 (Astra #1): memory-only source retirement MUST bind signed `from.storeId` to
/// the observed `memory.sqlite3` `meta.store_id` (passing that observed identity to the verifier)
/// so a valid signed `switched` record for incarnation A cannot destroy incarnation B's keys!
#[test]
fn r8_b1_memory_only_source_retire_rejects_record_for_different_incarnation() {
    let dir_a = tempfile::tempdir().unwrap();
    let sdir_a = dir_a.path().join("main");
    let mem_a = SqliteMemoryStore::open(&sdir_a, "main", opts()).unwrap();
    mem_a
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "A",
                "tr-a",
            )],
        ))
        .unwrap();
    let sid_a = umbel_store_embedded::read_embedded_memory_store_id_fast(&sdir_a, opts())
        .unwrap()
        .unwrap();

    let dir_b = tempfile::tempdir().unwrap();
    let sdir_b = dir_b.path().join("main");
    let mem_b = SqliteMemoryStore::open(&sdir_b, "main", opts()).unwrap();
    mem_b
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:bo",
                &["space"],
                "B",
                "tr-b",
            )],
        ))
        .unwrap();
    let sid_b = umbel_store_embedded::read_embedded_memory_store_id_fast(&sdir_b, opts())
        .unwrap()
        .unwrap();
    assert_ne!(sid_a, sid_b);
    assert!(!sdir_b.join("store/store.sqlite3").exists());
    drop(mem_a);
    drop(mem_b);

    // Valid signed record for incarnation A, applied to memory-only incarnation B with
    // `expected_store_id = None`!
    let rec_for_a = signed_source_record("mv-r8-b1", "main", "switched", &sid_a, "pg1", GOOD_MAC);
    let v = verifier(GOOD_MAC);
    let err = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &sdir_b,
        "main",
        RetiredMark {
            move_id: "mv-r8-b1".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        None,
        false,
        Some(&rec_for_a),
        opts(),
        None,
        Some(&v),
    );
    assert!(
        matches!(err, Err(StoreError::Corrupt(_))),
        "memory-only source retire with incarnation A's record MUST fail Corrupt on incarnation B, got {err:?}"
    );
    assert!(
        sdir_b.join("store/memory.keys").is_file(),
        "incarnation B's memory.keys MUST NOT be destroyed"
    );
    assert!(
        sdir_b.join("store/memory.sqlite3").is_file(),
        "incarnation B's memory.sqlite3 MUST NOT be deleted"
    );
    assert!(!sdir_b.join("move.json").exists());
}

/// R8 Blocker #3 (Astra #3): forward CAS (`copying -> verified`) MUST fail with `Busy` when
/// `store.sqlite3` does not exist yet (crashed between Step A and Step B), while `prepare` retry
/// and `copying -> aborted` continue to work cleanly.
#[test]
fn r8_b3_forward_cas_rejects_step_a_only_target_without_store_db() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    std::fs::create_dir_all(&space_dir).unwrap();
    let v = verifier(GOOD_MAC);

    spawn_crash_child(&space_dir, "prepare_b3", "prepare-after-move-file");
    assert!(space_dir.join("move.json").is_file());
    assert!(!space_dir.join("store/store.sqlite3").exists());
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    let sid = mf["storeId"].as_str().unwrap().to_owned();

    // Forward CAS (`copying -> verified`) MUST fail Busy (must NOT strand target in `verified`)!
    let verified_rec = signed_target_record("mv-r8-b3", "main", "verified", &sid, "pg1", GOOD_MAC);
    let err = umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-r8-b3",
        &sid,
        &["copying"],
        &verified_rec,
        None,
        Some(&v),
        |_| Ok(("mv-r8-b3".to_owned(), "copying".to_owned())),
    );
    assert!(
        matches!(err, Err(StoreError::Busy)),
        "forward CAS before Step B creates store.sqlite3 MUST return Busy, got {err:?}"
    );
    let mf_after: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(mf_after["state"], "copying");

    // Abort CAS (`copying -> aborted`) STILL works on a Step A-only target!
    let aborted_rec = signed_target_record("mv-r8-b3", "main", "aborted", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-r8-b3",
        &sid,
        &["copying"],
        &aborted_rec,
        None,
        Some(&v),
        |_| Ok(("mv-r8-b3".to_owned(), "copying".to_owned())),
    )
    .expect("abort CAS must still succeed on Step A-only target");
}

/// R8 Blocker #4 (Opus B1 + Astra #4): when a pre-existing schema-less `memory.sqlite3`
/// placeholder exists before a digest-verified key-free import, crashing after stamping `M1` and
/// before `clear_import_mark` MUST clear the stale `memoryStoreId` during recovery so the next
/// digest-verified retry (generating `M2`) succeeds!
#[test]
fn r8_b4_preexisting_memory_placeholder_clears_stale_stamp_on_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
    let space_dir = backend.space_dir("main");
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r8-b4",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r8-b4", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();

    // Simulate crash #1 (after `PendingMemTx::open` created a schema-less `memory.sqlite3` file
    // before `store.sqlite3` committed): leaves an empty schema-less `memory.sqlite3` (`existed =
    // true, initialized = false`).
    drop(rusqlite::Connection::open(space_dir.join("store/memory.sqlite3")).unwrap());
    assert!(space_dir.join("store/memory.sqlite3").is_file());

    // Simulate crash #2 (real child process): digest-verified import sees `memory_existed = true,
    // memory_initialized = false`, stamps `M1`, and crashes at
    // `import-after-stamp-before-clear-mark`!
    spawn_crash_child(
        &space_dir,
        "import_b4",
        "import-after-stamp-before-clear-mark",
    );
    let mf_crashed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    let m1 = mf_crashed
        .get("memoryStoreId")
        .and_then(serde_json::Value::as_str)
        .expect("crash point must occur after M1 was stamped")
        .to_owned();

    // Recovery runs on reopen and MUST clear stale `M1` from `move.json` even though
    // `memory_existed == true`!
    let target = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();
    let mf_cleaned: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert!(
        mf_cleaned.get("memoryStoreId").is_none(),
        "cleanup of pre-existing placeholder MUST clear stale memoryStoreId: {mf_cleaned}"
    );

    // Retry digest-verified import MUST succeed with a fresh `M2`!
    let items: Vec<ArchiveItem> = vec![ArchiveItem::MemoryErasure {
        owner: "human:ada".to_owned(),
        key_prefix: "cap:r8-placeholder".to_owned(),
        erased_at: "2026-12-03T00:00:00.000Z".to_owned(),
        trace_id: Some("tr-r8-b4".to_owned()),
    }];
    let mut iter = items.into_iter().map(Ok);
    target
        .admin
        .import_archive_for_move(
            &mut iter, None, None, None, None, false, true, "mv-r8-b4", &sid,
        )
        .expect("digest-verified retry after placeholder recovery MUST succeed");
    let m2 = umbel_store_embedded::read_embedded_memory_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    assert_ne!(m1, m2);
    let mf_final: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        mf_final
            .get("memoryStoreId")
            .and_then(serde_json::Value::as_str),
        Some(m2.as_str())
    );
}

/// R8 Blocker #5 (Astra #5): a rejected path retirement (stale `expected_store_id` or bad MAC)
/// MUST NOT close/abort a live Tantivy writer session and discard its staged batch.
#[test]
fn r8_b5_rejected_path_retire_preserves_live_tantivy_writer_staged_batch() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    let sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    let v = verifier(GOOD_MAC);

    // Stage an index batch in a live Tantivy writer.
    let mut writer = space.index.writer().unwrap();
    let chunk = samples::chunk(
        "notes/r8-b5",
        0,
        "Staged",
        "Unique token quux99",
        &["space"],
    );
    let doc_id = chunk.doc.clone();
    writer.replace(&doc_id, vec![chunk]).unwrap();

    // 1. Stale `expected_store_id` -> Busy, MUST NOT abort writer!
    let good_rec = signed_source_record("mv-r8-b5", "main", "switched", &sid, "pg1", GOOD_MAC);
    let err_stale = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-r8-b5".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some("wrong-store-id"),
        false,
        Some(&good_rec),
        opts(),
        None,
        Some(&v),
    );
    assert!(matches!(err_stale, Err(StoreError::Busy)));

    // 2. Bad MAC -> Corrupt, MUST NOT abort writer!
    let bad_rec = signed_source_record(
        "mv-r8-b5",
        "main",
        "switched",
        &sid,
        "pg1",
        "hmac-sha256:bad",
    );
    let err_mac = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-r8-b5".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        false,
        Some(&bad_rec),
        opts(),
        None,
        Some(&v),
    );
    assert!(matches!(err_mac, Err(StoreError::Corrupt(_))));

    // 3. Valid signed path retirement while a SECOND process holds a snapshot (pinning
    //    `handle.lock` shared) MUST return `Busy` WITHOUT aborting the local live Tantivy writer!
    let exe = std::env::current_exe().expect("test binary path");
    let mut snap_child = Command::new(exe)
        .arg("--exact")
        .arg("move_protocol_d240_r8::r8_crash_child_entry")
        .arg("--nocapture")
        .env(CHILD_ENV, "1")
        .env(CHILD_DIR_ENV, &space_dir)
        .env(CHILD_OP_ENV, "hold_snapshot_b5")
        .spawn()
        .expect("spawn snapshot holder child");
    let ready = space_dir.join("snap-ready.flag");
    let release = space_dir.join("snap-release.flag");
    let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !ready.exists() && std::time::Instant::now() < wait_deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(ready.exists(), "snapshot child must acquire snapshot");

    let err_busy = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-r8-b5".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        false,
        Some(&good_rec),
        StoreOptions {
            lock_timeout_ms: 120,
        },
        None,
        Some(&v),
    );
    let _ = std::fs::write(&release, b"go");
    let child_status = snap_child.wait().expect("wait snapshot child");
    assert!(child_status.success(), "snapshot child must exit cleanly");
    assert!(
        matches!(err_busy, Err(StoreError::Busy)),
        "valid retirement contending with pinned snapshot/writer MUST return Busy, got {err_busy:?}"
    );
    assert!(!space_dir.join("move.json").exists());

    // Original staged writer batch MUST commit and be searchable!
    writer
        .commit(1)
        .expect("live Tantivy writer MUST survive rejected path retirement");
    drop(writer);
    let hits = space
        .index
        .search(
            &IndexQuery {
                text: "quux99".to_owned(),
                filters: IndexFilters::default(),
                limit: 10,
            },
            &ReaderFilter::tokens(["space"]).unwrap(),
        )
        .unwrap();
    assert_eq!(hits.len(), 1);

    // 4. An aborted writer wrapper kept in scope MUST NOT block subsequent valid retirement!
    let mut aborted_writer = space.index.writer().unwrap();
    aborted_writer.abort();
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-r8-b5".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        false,
        Some(&good_rec),
        opts(),
        None,
        Some(&v),
    )
    .expect("aborted writer wrapper still in scope MUST NOT block valid retirement");
    drop(aborted_writer);
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(mf["state"], "retired");
}

/// R8 Blocker #6 (Astra #6): a rejected `prepare` (where the verifier rejects the incoming
/// unsigned/tampered `copying` record) MUST NOT delete the empty ordinary store in Step 0 first.
#[test]
fn r8_b6_rejected_prepare_preserves_original_ordinary_store_identity() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    drop(backend.open_space("main").unwrap());
    let orig_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();

    let v = verifier(GOOD_MAC);
    let err = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r8-b6",
        opts(),
        None,
        Some(&v),
        |sid| {
            // Unsigned / bad MAC record
            Ok(signed_target_record(
                "mv-r8-b6",
                "main",
                "copying",
                sid,
                "pg1",
                "hmac-sha256:bad",
            ))
        },
    );
    assert!(matches!(err, Err(StoreError::Corrupt(_))));
    assert!(!space_dir.join("move.json").exists());
    assert!(
        space_dir.join("store/store.sqlite3").is_file(),
        "rejected prepare MUST NOT delete store.sqlite3 in Step 0"
    );
    let after_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    assert_eq!(
        after_sid, orig_sid,
        "original ordinary store_id MUST remain intact after rejected prepare"
    );
}

/// R8 Blocker #7 (Astra #7): move-specific `TantivyIndex` methods (`begin_write_for_move`,
/// `applied_for_move`, `indexed_docs_for_move`, `chunks_for_move`) MUST validate the handle's
/// captured `self.binding` so a stale handle retained from incarnation A cannot read or write
/// incarnation B even when passed B's current move/store IDs.
#[test]
fn r8_b7_stale_tantivy_handle_cannot_read_or_write_replacement_via_for_move_methods() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
    let space_dir = backend.space_dir("main");

    // Open incarnation A and retain its TantivyIndex handle.
    let space_a = backend.open_space_concrete("main").unwrap();
    let stale_tantivy_a = Arc::clone(&space_a.tantivy);
    let sid_a = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    drop(space_a);

    // Retire incarnation A and prepare replacement target B at the same path.
    let src_rec = signed_source_record("mv-r8-b7-out", "main", "switched", &sid_a, "pg1", GOOD_MAC);
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-r8-b7-out".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid_a),
        false,
        Some(&src_rec),
        opts(),
        None,
        Some(&v),
    )
    .unwrap();
    let sid_b = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r8-b7-in",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r8-b7-in",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();

    // Open incarnation B properly first so B's index directory exists.
    let space_b = backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();
    assert_eq!(
        space_b
            .tantivy
            .applied_for_move("mv-r8-b7-in", &sid_b, &["copying"])
            .unwrap(),
        0
    );

    // Calling ANY `*_for_move` method on stale handle A with B's valid IDs MUST fail `Retired`!
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    assert!(
        matches!(
            stale_tantivy_a.begin_write_for_move("mv-r8-b7-in", &sid_b),
            Err(StoreError::Retired { .. })
        ),
        "stale TantivyIndex handle from A MUST NOT begin_write_for_move on B"
    );
    assert!(
        matches!(
            stale_tantivy_a.applied_for_move("mv-r8-b7-in", &sid_b, &["copying"]),
            Err(StoreError::Retired { .. })
        ),
        "stale TantivyIndex handle from A MUST NOT applied_for_move on B"
    );
    assert!(
        matches!(
            stale_tantivy_a.indexed_docs_for_move(&reader, "mv-r8-b7-in", &sid_b, &["copying"]),
            Err(StoreError::Retired { .. })
        ),
        "stale TantivyIndex handle from A MUST NOT indexed_docs_for_move on B"
    );
    assert!(
        matches!(
            stale_tantivy_a.chunks_for_move(
                "notes/x",
                &reader,
                "mv-r8-b7-in",
                &sid_b,
                &["copying"]
            ),
            Err(StoreError::Retired { .. })
        ),
        "stale TantivyIndex handle from A MUST NOT chunks_for_move on B"
    );
}

/// #4539 row 25 (D248): a move record's replacement must be a state that may follow the stored
/// one, by the rule both backends share (`MoveRecordState::check_step`). Skipping `verified` is
/// refused with that rule's error, and the stored `copying` record still takes a legal step.
#[test]
fn row_25_a_move_record_step_is_checked_by_the_shared_rule() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
    let space_dir = backend.space_dir("main");
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-row-25",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-row-25",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    let step = |from: &str, to: &str| {
        let next = signed_target_record("mv-row-25", "main", to, &sid, "pg1", GOOD_MAC);
        let current = from.to_owned();
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-row-25",
            &sid,
            &[from],
            &next,
            None,
            Some(&v),
            move |_| Ok(("mv-row-25".to_owned(), current)),
        )
    };
    let want = umbel_store::MoveRecordState::Copying
        .check_step(umbel_store::MoveRecordState::Switched)
        .unwrap_err();
    assert_eq!(
        step("copying", "switched").unwrap_err().to_string(),
        want.to_string()
    );
    step("copying", "verified").expect("copying -> verified");
    step("verified", "switched").expect("verified -> switched");
}
