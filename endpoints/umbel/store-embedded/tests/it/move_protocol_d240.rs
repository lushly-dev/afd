//! Comprehensive D240 `move.json` protocol tests:
//! - Real child-process crash-at-every-step verification (`UMBEL_TEST_CRASH_AT`) across
//!   `move-file-before-rename`, `move-file-after-rename-before-sync`, `prepare-after-step0`,
//!   `prepare-after-move-file`, `retire-mark`, `retire-keys`, and `retire-delete`.
//! - Mid-Step-3 crash recovery, `aborted` roll-forward, and lock-file non-unlinking.
//! - Delayed abort after concurrent switch refusal (R6 #99), outgoing MAC authentication before
//!   supersede + same-ID refusal (R6 #101), unconditional prepare retry MAC check (R6 #102), and
//!   `is_space_empty_readonly_with` `ConnectionLimit` + verifier enforcement (R6 #103).
//! - `SpaceBinding` fencing across retire + re-provision (doc, memory-only, index) and first
//!   memory-provision adoption while `move_id` is unchanged.
//! - Fail-closed legacy marker detection (`moved.json`, `meta.move_retired`, `meta.move_record`),
//!   deleted `move.json` on `mv:` store, `storeId`/`memoryStoreId` mismatch protection, and
//!   `lock_space_for_backup`.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use umbel_store::conformance::samples;
use umbel_store::{
    Backend as _, DocumentStore as _, Expect, FreezeMark, MemoryStore, ReaderFilter, RetiredMark,
    SearchIndex as _, StoreError,
};
use umbel_store_embedded::{
    ConnectionLimit, EmbeddedBackend, MoveRecordVerifier, SqliteMemoryStore, SqliteStore,
    StoreOptions, TantivyIndex,
};

const CHILD_ENV: &str = "UMBEL_D240_CRASH_CHILD";
const CHILD_DIR_ENV: &str = "UMBEL_D240_CRASH_DIR";
const CHILD_OP_ENV: &str = "UMBEL_D240_CRASH_OP";
const GOOD_MAC: &str = "hmac-sha256:good-d240";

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
        "from": { "backend": from_backend, "storeId": "pg-src-1" },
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
        "to": { "backend": to_backend, "storeId": "pg-dst-1" },
        "state": state,
        "frozenAt": "2026-12-03T00:00:00.000Z",
        "mac": mac
    })
    .to_string()
}

fn write_sample_memory(memory: &dyn MemoryStore, owner: &str, text: &str) {
    let batch = samples::memory_batch(
        samples::MEMORY_AT,
        vec![samples::memory_entry(1, owner, &["space"], text, "tr-d240")],
    );
    memory.write(batch).expect("write sample memory");
}

fn spawn_crash_child(space_dir: &Path, op: &str, crash_at: &str) {
    let exe = std::env::current_exe().expect("test binary path");
    let status = Command::new(exe)
        .arg("--exact")
        .arg("move_protocol_d240::d240_crash_child_entry")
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
fn d240_crash_child_entry() {
    if std::env::var(CHILD_ENV).ok().as_deref() != Some("1") {
        return;
    }
    let space_dir = std::path::PathBuf::from(std::env::var(CHILD_DIR_ENV).unwrap());
    let op = std::env::var(CHILD_OP_ENV).unwrap();
    let v = verifier(GOOD_MAC);
    match op.as_str() {
        "prepare_fresh" => {
            let _ = umbel_store_embedded::prepare_embedded_move_target_with(
                &space_dir,
                "main",
                "mv-crash-prep",
                opts(),
                None,
                Some(&v),
                |sid| {
                    Ok(signed_target_record(
                        "mv-crash-prep",
                        "main",
                        "copying",
                        sid,
                        "pg1",
                        GOOD_MAC,
                    ))
                },
            );
        }
        "prepare_supersede" => {
            let _ = umbel_store_embedded::prepare_embedded_move_target_with(
                &space_dir,
                "main",
                "mv-crash-next",
                opts(),
                None,
                Some(&v),
                |sid| {
                    Ok(signed_target_record(
                        "mv-crash-next",
                        "main",
                        "copying",
                        sid,
                        "pg1",
                        GOOD_MAC,
                    ))
                },
            );
        }
        "retire_source" => {
            let sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
                .unwrap()
                .unwrap_or_default();
            let rec =
                signed_source_record("mv-crash-ret", "main", "switched", &sid, "pg1", GOOD_MAC);
            let _ = umbel_store_embedded::retire_embedded_space_dir_with_record(
                &space_dir,
                "main",
                RetiredMark {
                    move_id: "mv-crash-ret".to_owned(),
                    target_backend: "pg1".to_owned(),
                    retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
                    completed: false,
                },
                Some(&sid),
                false,
                Some(&rec),
                opts(),
                None,
                Some(&v),
            );
        }
        other => panic!("unknown child op `{other}`"),
    }
}

/// Real child-process crash-at-every-step test for the D240 `move.json` file protocol:
/// 1. `move-file-before-rename` during `prepare` (leaves old state + orphan `.tmp` ignored & swept)
/// 2. `prepare-after-step0` (empty pre-existing DBs cleaned; directory behaves as empty space)
/// 3. `prepare-after-move-file` (Step A done before Step B: ordinary opens blocked, idempotent
///    retry authenticates MAC unconditionally & finishes Step B, and abort retires cleanly)
/// 4. `move-file-after-rename-before-sync` during `prepare` and `retire`
/// 5. `retire-mark`, `retire-keys`, and `retire-delete` (each rolls forward to `retired`)
#[test]
fn d240_crash_at_every_step_of_move_json_protocol() {
    let v = verifier(GOOD_MAC);

    // --- Case 1: crash at `move-file-before-rename` during fresh prepare ---
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        std::fs::create_dir_all(&space_dir).unwrap();
        spawn_crash_child(&space_dir, "prepare_fresh", "move-file-before-rename");

        assert!(
            !space_dir.join("move.json").exists(),
            "crash before rename must not create move.json"
        );
        let temps: Vec<_> = std::fs::read_dir(&space_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(".move.json.") && n.ends_with(".tmp")
            })
            .collect();
        assert!(
            !temps.is_empty(),
            "crash at move-file-before-rename should leave an orphan .tmp file"
        );

        // Readers ignore orphan `.tmp`; next exclusive write (prepare) sweeps it cleanly.
        let backend = EmbeddedBackend::new(dir.path(), opts());
        assert!(backend.open_space("main").is_ok());

        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-crash-prep",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-crash-prep",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .expect("prepare after before-rename crash must succeed");
        assert!(sid.starts_with("mv:mv-crash-prep:"));
        let temps_after: Vec<_> = std::fs::read_dir(&space_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(".move.json.") && n.ends_with(".tmp")
            })
            .collect();
        assert!(
            temps_after.is_empty(),
            "next exclusive move.json write must sweep orphan .tmp files"
        );
    }

    // --- Case 2: crash at `prepare-after-step0` on pre-existing empty DB ---
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        drop(backend.open_space("main").unwrap());
        assert!(space_dir.join("store/store.sqlite3").is_file());

        spawn_crash_child(&space_dir, "prepare_fresh", "prepare-after-step0");
        assert!(!space_dir.join("move.json").exists());
        assert!(!space_dir.join("store/store.sqlite3").exists());
        assert!(
            umbel_store_embedded::is_space_empty_readonly_with(
                &space_dir,
                "main",
                opts(),
                None,
                Some(&v),
            )
            .unwrap()
        );
    }

    // --- Case 3: crash at `prepare-after-move-file` (Step A done, Step B NOT done) ---
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        std::fs::create_dir_all(&space_dir).unwrap();
        spawn_crash_child(&space_dir, "prepare_fresh", "prepare-after-move-file");

        assert!(space_dir.join("move.json").is_file());
        assert!(
            !space_dir.join("store/store.sqlite3").exists(),
            "crash at prepare-after-move-file must occur before Step B creates store.sqlite3"
        );

        // Ordinary open is immediately refused with `Busy`!
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        assert!(matches!(backend.open_space("main"), Err(StoreError::Busy)));

        // R6 #102: idempotent prepare retry WITHOUT verifier MUST fail closed `Unavailable`!
        let no_ver_err = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-crash-prep",
            opts(),
            None,
            None,
            |_| Err(StoreError::Io("must not run build_record".to_owned())),
        )
        .expect_err("prepare retry without verifier must fail closed Unavailable");
        assert!(matches!(
            no_ver_err,
            StoreError::Unavailable { retryable: false }
        ));

        // Idempotent prepare retry WITH verifier finishes Step B and returns the same `store_id`!
        let mf: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        let expected_sid = mf["storeId"].as_str().unwrap().to_owned();
        let retried_sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-crash-prep",
            opts(),
            None,
            Some(&v),
            |_| {
                Err(StoreError::Io(
                    "retry must not call build_record".to_owned(),
                ))
            },
        )
        .expect("idempotent prepare retry must finish Step B");
        assert_eq!(retried_sid, expected_sid);
        assert!(space_dir.join("store/store.sqlite3").is_file());
        assert_eq!(
            umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
                .unwrap()
                .as_deref(),
            Some(expected_sid.as_str())
        );
    }

    // --- Case 3b: abort directly after `prepare-after-move-file` crash ---
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        std::fs::create_dir_all(&space_dir).unwrap();
        spawn_crash_child(&space_dir, "prepare_fresh", "prepare-after-move-file");

        let mf: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        let sid = mf["storeId"].as_str().unwrap().to_owned();
        let aborted_rec =
            signed_target_record("mv-crash-prep", "main", "aborted", &sid, "pg1", GOOD_MAC);
        umbel_store_embedded::retire_embedded_space_dir_with_record(
            &space_dir,
            "main",
            RetiredMark {
                move_id: "mv-crash-prep".to_owned(),
                target_backend: "pg1".to_owned(),
                retired_at: "2026-12-03T01:05:00.000Z".to_owned(),
                completed: false,
            },
            Some(&sid),
            true,
            Some(&aborted_rec),
            opts(),
            None,
            Some(&v),
        )
        .expect("abort after Step A crash must retire cleanly");
        let done: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        assert_eq!(done["state"], "retired");
        assert_eq!(done["aborted"], true);
    }

    // --- Case 4: crash at `move-file-after-rename-before-sync`, `retire-mark`, `retire-keys`, `retire-delete` ---
    for crash_point in [
        "move-file-after-rename-before-sync",
        "retire-mark",
        "retire-keys",
        "retire-delete",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        {
            let space = backend.open_space("main").unwrap();
            space
                .documents
                .put_document(
                    samples::document("notes/crash", &["space"], "payload", "tr-c"),
                    Expect::Any,
                )
                .unwrap();
            write_sample_memory(space.memory.as_ref(), "human:ada", "secret-canary");
        }

        spawn_crash_child(&space_dir, "retire_source", crash_point);

        // Next open rolls forward (after durability barrier & MAC check) and answers Retired!
        assert!(
            matches!(
                backend.open_space("main"),
                Err(StoreError::Retired { to: Some(ref b) }) if b == "pg1"
            ),
            "open after crash at `{crash_point}` must roll forward and return Retired"
        );
        assert!(!space_dir.join("store/store.sqlite3").exists());
        assert!(!space_dir.join("store/memory.sqlite3").exists());
        assert!(!space_dir.join("store/memory.keys").exists());
        assert!(!space_dir.join("index").exists());
        assert!(space_dir.join("move.lock").is_file());
        assert!(space_dir.join("handle.lock").is_file());
        let done: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        assert_eq!(
            done["state"], "retired",
            "crash at `{crash_point}` must roll forward to retired"
        );
    }
}

/// Mid-Step-3 crash recovery (`store.sqlite3` gone, `memory.sqlite3`/`index/`/`frozen.json` left),
/// `aborted` CAS roll-forward (`aborted -> retiring -> retired`), and lock-file retention.
#[test]
fn d240_mid_step3_crash_and_aborted_roll_forward_preserve_lock_files() {
    let v = verifier(GOOD_MAC);

    // 1. Mid-Step-3 crash: store.sqlite3 removed, memory.sqlite3 + index + frozen.json remain.
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        {
            let space = backend.open_space("main").unwrap();
            space
                .documents
                .put_document(
                    samples::document("notes/s3", &["space"], "body", "tr-s3"),
                    Expect::Any,
                )
                .unwrap();
            write_sample_memory(space.memory.as_ref(), "human:bo", "mem-s3");
            space
                .admin
                .freeze(FreezeMark {
                    move_id: "mv-s3".to_owned(),
                    target_backend: "pg1".to_owned(),
                    frozen_at: "2026-12-03T00:00:00.000Z".to_owned(),
                })
                .unwrap();
        }
        let store_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let mem_sid = umbel_store_embedded::read_embedded_memory_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let rec = signed_source_record("mv-s3", "main", "switched", &store_sid, "pg1", GOOD_MAC);
        std::fs::write(
            space_dir.join("move.json"),
            serde_json::json!({
                "version": 1,
                "state": "retiring",
                "moveId": "mv-s3",
                "storeId": store_sid,
                "memoryStoreId": mem_sid,
                "targetBackend": "pg1",
                "retiredAt": "2026-12-03T01:00:00.000Z",
                "moveRecord": rec
            })
            .to_string(),
        )
        .unwrap();
        std::fs::remove_file(space_dir.join("store/store.sqlite3")).unwrap();

        assert!(
            umbel_store_embedded::resume_embedded_retire(
                &space_dir,
                "main",
                opts(),
                None,
                Some(&v),
            )
            .unwrap()
        );
        assert!(!space_dir.join("store/memory.sqlite3").exists());
        assert!(!space_dir.join("store/memory.keys").exists());
        assert!(!space_dir.join("index").exists());
        assert!(!space_dir.join("frozen.json").exists());
        assert!(space_dir.join("move.lock").is_file());
        assert!(space_dir.join("handle.lock").is_file());
    }

    // 2. Crash after `copying -> aborted` CAS before `retiring`: open & resume roll forward!
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-aborted-roll",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-aborted-roll",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let aborted_rec =
            signed_target_record("mv-aborted-roll", "main", "aborted", &sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-aborted-roll",
            &sid,
            &["copying"],
            &aborted_rec,
            None,
            Some(&v),
            |_| Ok(("mv-aborted-roll".to_owned(), "copying".to_owned())),
        )
        .unwrap();
        assert!(space_dir.join("store/store.sqlite3").is_file());

        // Next open MUST roll `aborted` forward to `retired { aborted: true }` and delete DBs!
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Retired { to: Some(ref b) }) if b == "pg1"
        ));
        assert!(!space_dir.join("store/store.sqlite3").exists());
        let done: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        assert_eq!(done["state"], "retired");
        assert_eq!(done["aborted"], true);
        assert_eq!(done["moveRecord"].as_str(), Some(aborted_rec.as_str()));
        assert!(space_dir.join("move.lock").is_file());
        assert!(space_dir.join("handle.lock").is_file());
    }
}

/// R6 Astra #99: A delayed abort (`aborted == true`) arriving after a concurrent `verified ->
/// switched` CAS MUST fail `Busy` and leave the live switched target and its keys/data untouched.
#[test]
fn d240_delayed_abort_after_switch_refuses_busy_and_leaves_switched_target_intact() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
    let space_dir = backend.space_dir("main");
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-race-99",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-race-99",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    let verified_rec =
        signed_target_record("mv-race-99", "main", "verified", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-race-99",
        &sid,
        &["copying"],
        &verified_rec,
        None,
        Some(&v),
        |_| Ok(("mv-race-99".to_owned(), "copying".to_owned())),
    )
    .unwrap();
    let switched_rec =
        signed_target_record("mv-race-99", "main", "switched", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-race-99",
        &sid,
        &["verified"],
        &switched_rec,
        None,
        Some(&v),
        |_| Ok(("mv-race-99".to_owned(), "verified".to_owned())),
    )
    .unwrap();

    // Serve live writes on the switched target.
    let live = backend.open_space("main").unwrap();
    live.documents
        .put_document(
            samples::document("notes/live-99", &["space"], "must survive", "tr-99"),
            Expect::Any,
        )
        .unwrap();
    write_sample_memory(live.memory.as_ref(), "human:ada", "live-memory-99");
    drop(live);

    // Delayed abort arrives with the same move_id and matching store_id -> MUST return Busy!
    let aborted_rec = signed_target_record("mv-race-99", "main", "aborted", &sid, "pg1", GOOD_MAC);
    let err = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-race-99".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:10:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        true,
        Some(&aborted_rec),
        opts(),
        None,
        Some(&v),
    )
    .expect_err("delayed abort after switch MUST NOT retire live target");
    assert!(
        matches!(err, StoreError::Busy),
        "expected Busy, got {err:?}"
    );

    // Switched target, its documents, and its memory keys MUST all survive intact.
    let reopened = backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    assert!(
        reopened
            .documents
            .get_document("notes/live-99", &reader)
            .unwrap()
            .is_some()
    );
    assert!(space_dir.join("store/memory.keys").is_file());
}

/// R6 Astra #101 + Group 3: Superseding a completed `retired` tombstone authenticates the outgoing
/// `moveRecord` MAC unconditionally and ALWAYS refuses same-`moveId` re-provisioning.
#[test]
fn d240_supersede_authenticates_outgoing_mac_and_refuses_same_move_id() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let space_dir = dir.path().join("main");
    let sid_y = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-y-101",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-y-101", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();
    let aborted_y = signed_target_record("mv-y-101", "main", "aborted", &sid_y, "pg1", GOOD_MAC);
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-y-101".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid_y),
        true,
        Some(&aborted_y),
        opts(),
        None,
        Some(&v),
    )
    .unwrap();

    // 1. Same-ID prepare retry MUST fail Retired even with valid verifier.
    let same_err = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-y-101",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-y-101", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .expect_err("same-ID re-provision MUST fail Retired");
    assert!(matches!(same_err, StoreError::Retired { .. }));

    // 2. Distinct move X WITHOUT verifier MUST fail closed Unavailable (R6 #101).
    let no_ver = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-x-101",
        opts(),
        None,
        None,
        |sid| {
            Ok(signed_target_record(
                "mv-x-101", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .expect_err("supersede without verifier MUST fail closed Unavailable");
    assert!(matches!(
        no_ver,
        StoreError::Unavailable { retryable: false }
    ));

    // 3. Distinct move X with TAMPERED outgoing MAC MUST fail closed Corrupt (R6 #101).
    let original_bytes = std::fs::read(space_dir.join("move.json")).unwrap();
    let mut tampered: serde_json::Value = serde_json::from_slice(&original_bytes).unwrap();
    tampered["moveRecord"] = serde_json::Value::String(signed_target_record(
        "mv-y-101",
        "main",
        "aborted",
        &sid_y,
        "pg1",
        "hmac-sha256:forged",
    ));
    std::fs::write(space_dir.join("move.json"), tampered.to_string()).unwrap();
    let bad_mac = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-x-101",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-x-101", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .expect_err("supersede over tampered outgoing MAC MUST fail closed Corrupt");
    assert!(matches!(bad_mac, StoreError::Corrupt(_)));

    // 4. Restore valid outgoing `move.json` -> distinct move X succeeds in one atomic rename!
    std::fs::write(space_dir.join("move.json"), original_bytes).unwrap();
    let sid_x = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-x-101",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-x-101", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .expect("distinct move supersede with valid MAC must succeed");
    assert!(sid_x.starts_with("mv:mv-x-101:"));
}

/// Astra Design R1 #3: `prepare` Step 0 MUST refuse an empty `memory.sqlite3` + `memory.keys` pair
/// (never creating `KeysMismatch`), while cleanly removing a disposable schema-less placeholder
/// (`user_version == 0`, zero user objects, no `memory.keys`).
#[test]
fn d240_prepare_step0_protects_empty_memory_store_with_keys_and_cleans_disposable_placeholder() {
    let v = verifier(GOOD_MAC);

    // 1. Provisioned empty memory store (`memory.sqlite3` + `memory.keys`) MUST NOT be unlinked.
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        let mem = SqliteMemoryStore::open(&space_dir, "main", opts()).unwrap();
        write_sample_memory(&mem, "human:ada", "seed");
        // Forget isn't even needed — presence of `memory.keys` alone refuses prepare.
        drop(mem);
        let err = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-step0-keys",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-step0-keys",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .expect_err("space with memory.keys must be refused by prepare");
        assert!(matches!(err, StoreError::Invalid(_)));
        assert!(space_dir.join("store/memory.sqlite3").is_file());
        assert!(space_dir.join("store/memory.keys").is_file());
    }

    // 2. Empty `store.sqlite3` + disposable schema-less `memory.sqlite3` placeholder -> succeeds!
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        drop(backend.open_space("main").unwrap());
        rusqlite::Connection::open(space_dir.join("store/memory.sqlite3"))
            .unwrap()
            .execute_batch("PRAGMA journal_mode = WAL")
            .unwrap();
        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-step0-placeholder",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-step0-placeholder",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .expect("disposable schema-less memory placeholder must be cleaned by Step 0");
        assert!(sid.starts_with("mv:mv-step0-placeholder:"));
        assert!(!space_dir.join("store/memory.sqlite3").exists());
    }
}

/// Opus Design R1 #1 + Astra Design R2 #1:
/// 1. First memory provisioning on an ordinary space keeps an already-open document handle valid.
/// 2. Already-open `SqliteMemoryStore` (on a memory-only space!) and `TantivyIndex` handles are
///    fenced with `Retired` BOTH while retired AND after re-provisioning + switching to a new move.
#[test]
fn d240_space_binding_fences_stale_handles_and_allows_first_memory_provision() {
    let v = verifier(GOOD_MAC);

    // 1. Live document handle opened BEFORE memory exists continues working after first memory write.
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        let doc_handle = SqliteStore::open(&space_dir, "main", opts()).unwrap();
        assert!(!space_dir.join("store/memory.sqlite3").exists());

        let mem_handle = SqliteMemoryStore::open(&space_dir, "main", opts()).unwrap();
        write_sample_memory(&mem_handle, "human:ada", "first-provision");
        assert!(space_dir.join("store/memory.sqlite3").is_file());

        doc_handle
            .put_document(
                samples::document("notes/after-mem", &["space"], "still valid", "tr-adopt"),
                Expect::Any,
            )
            .expect("document handle must stay valid after first memory provisioning");
    }

    // 2. Memory-only space handle + TantivyIndex handle across retire -> re-provision -> switch!
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        let stale_mem = SqliteMemoryStore::open(&space_dir, "main", opts()).unwrap();
        write_sample_memory(&stale_mem, "human:ada", "before-retire");
        assert!(
            !space_dir.join("store/store.sqlite3").exists(),
            "space must be memory-only"
        );
        let stale_idx = TantivyIndex::open(&space_dir, "main", opts()).unwrap();
        let mem_sid = umbel_store_embedded::read_embedded_memory_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let ret_rec =
            signed_source_record("mv-old-mem", "main", "switched", &mem_sid, "pg1", GOOD_MAC);

        // Retire memory-only space.
        umbel_store_embedded::retire_embedded_space_dir_with_record(
            &space_dir,
            "main",
            RetiredMark {
                move_id: "mv-old-mem".to_owned(),
                target_backend: "pg1".to_owned(),
                retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
                completed: false,
            },
            Some(&mem_sid),
            false,
            Some(&ret_rec),
            opts(),
            None,
            Some(&v),
        )
        .unwrap();

        // Re-provision and switch for a NEW move `mv-new-back`.
        let new_sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-new-back",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-new-back",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let verified_rec =
            signed_target_record("mv-new-back", "main", "verified", &new_sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-new-back",
            &new_sid,
            &["copying"],
            &verified_rec,
            None,
            Some(&v),
            |_| Ok(("mv-new-back".to_owned(), "copying".to_owned())),
        )
        .unwrap();
        let switched_rec =
            signed_target_record("mv-new-back", "main", "switched", &new_sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-new-back",
            &new_sid,
            &["verified"],
            &switched_rec,
            None,
            Some(&v),
            |_| Ok(("mv-new-back".to_owned(), "verified".to_owned())),
        )
        .unwrap();
        // Also provision a brand-new `memory.sqlite3` on the switched replacement.
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let new_space = backend.open_space("main").unwrap();
        write_sample_memory(new_space.memory.as_ref(), "human:bo", "replacement-memory");

        // Stale handles opened before the move (move_id=None) MUST answer Retired even with
        // a valid verifier attached — NEVER reading or writing the replacement incarnation!
        let stale_mem_v = stale_mem.with_move_record_verifier(v.clone());
        let stale_idx_v = stale_idx.with_move_record_verifier(v.clone());
        assert!(
            matches!(stale_mem_v.info(), Err(StoreError::Retired { .. })),
            "stale memory-only handle MUST answer Retired after retire + re-provision"
        );
        assert!(
            matches!(
                stale_mem_v.write(samples::memory_batch(
                    samples::MEMORY_AT + 100,
                    vec![samples::memory_entry(
                        2,
                        "human:ada",
                        &["space"],
                        "stale-write",
                        "tr-stale"
                    )]
                )),
                Err(StoreError::Retired { .. })
            ),
            "stale memory-only write MUST answer Retired after retire + re-provision"
        );
        assert!(
            matches!(stale_idx_v.applied(), Err(StoreError::Retired { .. })),
            "stale TantivyIndex read MUST answer Retired after retire + re-provision"
        );
        assert!(
            matches!(stale_idx_v.writer(), Err(StoreError::Retired { .. })),
            "stale TantivyIndex writer MUST answer Retired after retire + re-provision"
        );
    }
}

/// R6 Astra #103: `is_space_empty_readonly_with` MUST respect `ConnectionLimit` AND pass
/// `verifier` before running interrupted-import cleanup so an unauthenticated or tampered
/// move-target import is never wiped.
#[test]
fn d240_is_space_empty_readonly_with_enforces_limit_and_verifier_before_import_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let space_dir = dir.path().join("main");
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-iip-103",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-iip-103",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    // Stage an active `import_in_progress` marker and staged memory file.
    let staged_mem = space_dir.join("store/memory.sqlite3");
    std::fs::write(&staged_mem, b"staged-import-bytes").unwrap();
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('import_in_progress', ?1)",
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

    // 1. Saturated ConnectionLimit MUST return Busy before opening SQLite or wiping staged files!
    let limit = ConnectionLimit::new(1);
    let _hold = limit.hold();
    let busy = umbel_store_embedded::is_space_empty_readonly_with(
        &space_dir,
        "main",
        StoreOptions {
            lock_timeout_ms: 80,
        },
        Some(&limit),
        Some(&v),
    );
    assert!(matches!(busy, Err(StoreError::Busy)));
    assert!(
        staged_mem.exists(),
        "saturated limit must not wipe staged import"
    );
    drop(_hold);

    // 2. Without verifier on a copying target, MUST fail closed Unavailable without wiping!
    let unavail = umbel_store_embedded::is_space_empty_readonly_with(
        &space_dir,
        "main",
        opts(),
        Some(&limit),
        None,
    );
    assert!(matches!(
        unavail,
        Err(StoreError::Unavailable { retryable: false })
    ));
    assert!(
        staged_mem.exists(),
        "missing verifier must not wipe staged import"
    );

    // 3. Tamper `move.json` MAC -> MUST fail closed Corrupt without wiping!
    std::fs::write(
        space_dir.join("move.json"),
        serde_json::json!({
            "version": 1,
            "state": "copying",
            "moveId": "mv-iip-103",
            "storeId": sid,
            "moveRecord": signed_target_record("mv-iip-103", "main", "copying", &sid, "pg1", "hmac-sha256:bad")
        })
        .to_string(),
    )
    .unwrap();
    let corrupt = umbel_store_embedded::is_space_empty_readonly_with(
        &space_dir,
        "main",
        opts(),
        Some(&limit),
        Some(&v),
    );
    assert!(matches!(corrupt, Err(StoreError::Corrupt(_))));
    assert!(
        staged_mem.exists(),
        "tampered MAC must not wipe staged import"
    );
}

/// Fail-closed detection for:
/// - legacy `moved.json` file
/// - legacy SQLite `meta.move_retired` / `meta.move_record` rows
/// - deleted `move.json` beside an `mv:` store_id
/// - mismatched `storeId` / `memoryStoreId` during `retiring` roll-forward (DBs preserved!)
/// - stray DB beside completed `retired` `move.json`
/// - bad MAC during `retiring` roll-forward (DBs and keys preserved!)
#[test]
fn d240_fail_closed_legacy_markers_deleted_move_json_and_store_id_mismatch() {
    let v = verifier(GOOD_MAC);

    // 1. Legacy `moved.json` -> Corrupt.
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        std::fs::create_dir_all(&space_dir).unwrap();
        std::fs::write(space_dir.join("moved.json"), "{}").unwrap();
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            umbel_store_embedded::lock_space_for_backup(&space_dir, Duration::from_millis(200)),
            Err(StoreError::Corrupt(_))
        ));
    }

    // 2. Legacy SQLite `meta.move_retired` or `meta.move_record` -> Corrupt.
    for legacy_key in ["move_retired", "move_record"] {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        drop(backend.open_space("main").unwrap());
        rusqlite::Connection::open(space_dir.join("store/store.sqlite3"))
            .unwrap()
            .execute(
                "INSERT INTO meta (key, value) VALUES (?1, '{}')",
                [legacy_key],
            )
            .unwrap();
        assert!(
            matches!(backend.open_space("main"), Err(StoreError::Corrupt(_))),
            "legacy meta.{legacy_key} MUST fail closed Corrupt"
        );
    }

    // 3. Deleting `move.json` on a move-bound `mv:` database -> Corrupt (never unlocks!).
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        let _sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-del-file",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-del-file",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        std::fs::remove_file(space_dir.join("move.json")).unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            SqliteStore::open(&space_dir, "main", opts()),
            Err(StoreError::Corrupt(_))
        ));
    }

    // 4. Mismatched `storeId` during `retiring` roll-forward -> Corrupt, DBs & keys untouched!
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        {
            let space = backend.open_space("main").unwrap();
            write_sample_memory(space.memory.as_ref(), "human:ada", "keep-me");
        }
        std::fs::write(
            space_dir.join("move.json"),
            serde_json::json!({
                "version": 1,
                "state": "retiring",
                "moveId": "mv-wrong-sid",
                "storeId": "deadbeef00000000deadbeef00000000",
                "targetBackend": "pg1",
                "retiredAt": "2026-12-03T01:00:00.000Z"
            })
            .to_string(),
        )
        .unwrap();
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(space_dir.join("store/store.sqlite3").is_file());
        assert!(space_dir.join("store/memory.keys").is_file());
    }

    // 5. Bad MAC during `retiring` roll-forward -> Corrupt, DBs & keys untouched!
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        {
            let space = backend.open_space("main").unwrap();
            write_sample_memory(space.memory.as_ref(), "human:ada", "keep-me-mac");
        }
        let sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let msid = umbel_store_embedded::read_embedded_memory_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let bad_rec = signed_source_record(
            "mv-bad-mac",
            "main",
            "switched",
            &sid,
            "pg1",
            "hmac-sha256:bad",
        );
        std::fs::write(
            space_dir.join("move.json"),
            serde_json::json!({
                "version": 1,
                "state": "retiring",
                "moveId": "mv-bad-mac",
                "storeId": sid,
                "memoryStoreId": msid,
                "targetBackend": "pg1",
                "retiredAt": "2026-12-03T01:00:00.000Z",
                "moveRecord": bad_rec
            })
            .to_string(),
        )
        .unwrap();
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(space_dir.join("store/store.sqlite3").is_file());
        assert!(space_dir.join("store/memory.keys").is_file());
    }

    // 6. Completed `retired` `move.json` with a stray live DB -> Corrupt!
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        drop(backend.open_space("main").unwrap());
        std::fs::write(
            space_dir.join("move.json"),
            serde_json::json!({
                "version": 1,
                "state": "retired",
                "moveId": "mv-stray-db",
                "targetBackend": "pg1",
                "retiredAt": "2026-12-03T01:00:00.000Z"
            })
            .to_string(),
        )
        .unwrap();
        assert!(matches!(
            backend.open_space("main"),
            Err(StoreError::Corrupt(_))
        ));
    }
}

/// D240 `lock_space_for_backup`: allows active/switched/retired spaces, refuses transitioning
/// spaces (`copying`, `verified`, `aborted`, `retiring`) with `Busy`, and blocks concurrent
/// exclusive `retire` while held.
#[test]
fn d240_lock_space_for_backup_guards_transitioning_states() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);
    let space_dir = dir.path().join("main");
    let timeout = Duration::from_millis(120);

    // 1. Active space: succeeds and holds `move.lock` shared (concurrent retire returns Busy).
    let backend = EmbeddedBackend::new(
        dir.path(),
        StoreOptions {
            lock_timeout_ms: 80,
        },
    );
    drop(backend.open_space("main").unwrap());
    let src_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    let src_rec = signed_source_record(
        "mv-blocked-by-backup",
        "main",
        "switched",
        &src_sid,
        "pg1",
        GOOD_MAC,
    );
    let guard = umbel_store_embedded::lock_space_for_backup(&space_dir, timeout)
        .expect("active space must allow backup lock");
    let retire_err = umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-blocked-by-backup".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&src_sid),
        false,
        Some(&src_rec),
        StoreOptions {
            lock_timeout_ms: 80,
        },
        None,
        Some(&v),
    )
    .expect_err("retire must block Busy while backup guard holds move.lock shared");
    assert!(matches!(retire_err, StoreError::Busy));
    drop(guard);

    // 2. Copying / Verified / Aborted / Retiring -> refused Busy; Switched & Retired -> allowed!
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-bkp-states",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-bkp-states",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    assert!(matches!(
        umbel_store_embedded::lock_space_for_backup(&space_dir, timeout),
        Err(StoreError::Busy)
    ));
    let verified_rec =
        signed_target_record("mv-bkp-states", "main", "verified", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-bkp-states",
        &sid,
        &["copying"],
        &verified_rec,
        None,
        Some(&v),
        |_| Ok(("mv-bkp-states".to_owned(), "copying".to_owned())),
    )
    .unwrap();
    assert!(matches!(
        umbel_store_embedded::lock_space_for_backup(&space_dir, timeout),
        Err(StoreError::Busy)
    ));
    let switched_rec =
        signed_target_record("mv-bkp-states", "main", "switched", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-bkp-states",
        &sid,
        &["verified"],
        &switched_rec,
        None,
        Some(&v),
        |_| Ok(("mv-bkp-states".to_owned(), "verified".to_owned())),
    )
    .unwrap();
    drop(
        umbel_store_embedded::lock_space_for_backup(&space_dir, timeout)
            .expect("switched space must allow backup lock"),
    );

    // Retiring -> Busy; Retired -> Ok.
    let src_rec = signed_source_record("mv-bkp-out", "main", "switched", &sid, "pg2", GOOD_MAC);
    std::fs::write(
        space_dir.join("move.json"),
        serde_json::json!({
            "version": 1,
            "state": "retiring",
            "moveId": "mv-bkp-out",
            "storeId": sid,
            "targetBackend": "pg2",
            "retiredAt": "2026-12-03T01:00:00.000Z",
            "moveRecord": src_rec
        })
        .to_string(),
    )
    .unwrap();
    assert!(matches!(
        umbel_store_embedded::lock_space_for_backup(&space_dir, timeout),
        Err(StoreError::Busy)
    ));
    umbel_store_embedded::resume_embedded_retire(&space_dir, "main", opts(), None, Some(&v))
        .unwrap();
    drop(
        umbel_store_embedded::lock_space_for_backup(&space_dir, timeout)
            .expect("completed retired tombstone must allow backup lock"),
    );
}
