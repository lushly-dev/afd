//! Round 7 failing-first regression tests for D240 `move.json` implementation blockers (#1-#9).

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use umbel_store::archive::{ArchiveItem, MoveAuxState};
use umbel_store::conformance::samples;
use umbel_store::outbox::ErasureNotice;
use umbel_store::{
    Backend as _, Expect, IndexFilters, IndexQuery, ReaderFilter, RetiredMark, StoreAdmin as _,
    StoreError,
};
use umbel_store_embedded::{
    EmbeddedBackend, MoveRecordVerifier, SqliteMemoryStore, SqliteStore, StoreOptions, TantivyIndex,
};

const CHILD_ENV: &str = "UMBEL_D240_R7_CRASH_CHILD";
const CHILD_DIR_ENV: &str = "UMBEL_D240_R7_CRASH_DIR";
const CHILD_OP_ENV: &str = "UMBEL_D240_R7_CRASH_OP";
const GOOD_MAC: &str = "hmac-sha256:good-d240-r7";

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
        "from": { "backend": from_backend, "storeId": "pg-src-r7" },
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
        "to": { "backend": to_backend, "storeId": "pg-dst-r7" },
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
        .arg("move_protocol_d240_r7::r7_crash_child_entry")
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
fn r7_crash_child_entry() {
    if std::env::var(CHILD_ENV).ok().as_deref() != Some("1") {
        return;
    }
    let space_dir = std::path::PathBuf::from(std::env::var(CHILD_DIR_ENV).unwrap());
    let op = std::env::var(CHILD_OP_ENV).unwrap();
    let v = verifier(GOOD_MAC);
    match op.as_str() {
        "prepare_b1" => {
            let _ = umbel_store_embedded::prepare_embedded_move_target_with(
                &space_dir,
                "main",
                "mv-r7-b1",
                opts(),
                None,
                Some(&v),
                |sid| {
                    Ok(signed_target_record(
                        "mv-r7-b1", "main", "copying", sid, "pg1", GOOD_MAC,
                    ))
                },
            );
        }
        "aux_b8" => {
            let mf: serde_json::Value =
                serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap())
                    .unwrap();
            let sid = mf["storeId"].as_str().unwrap().to_owned();
            let aux = MoveAuxState {
                erasure_notices: vec![ErasureNotice {
                    seq: 1,
                    ids: vec!["mem-erased-crash".to_owned()],
                    at: 1_700_000_000_000,
                }],
                ..Default::default()
            };
            let _ = umbel_store_embedded::import_embedded_move_aux_for_move(
                &space_dir,
                "main",
                opts(),
                "mv-r7-b8-crash",
                &sid,
                &aux,
                None,
                Some(&v),
            );
        }
        "import_b9" => {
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
                key_prefix: "cap:pg-crash-prefix".to_owned(),
                erased_at: "2026-12-03T00:00:00.000Z".to_owned(),
                trace_id: Some("tr-r7-b9-crash".to_owned()),
            }];
            let mut iter = items.into_iter().map(Ok);
            let _ = target_space.admin.import_archive_for_move(
                &mut iter,
                None,
                None,
                None,
                None,
                false,
                true,
                "mv-r7-b9-crash",
                &sid,
            );
        }
        other => panic!("unknown r7 child op `{other}`"),
    }
}

/// R7 Blocker #1: between Step A (`move.json` `copying`) and Step B (`store.sqlite3` init with
/// `mv:` store_id), an administrative open MUST NOT independently provision `store.sqlite3` with
/// an ordinary random `store_id` (which would strand both prepare retry and abort as `Corrupt`).
#[test]
fn r7_b1_admin_open_between_step_a_and_b_must_not_strand_target() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    std::fs::create_dir_all(&space_dir).unwrap();
    let v = verifier(GOOD_MAC);

    // Crash right after Step A published `move.json` (`copying`) and before Step B created DB.
    spawn_crash_child(&space_dir, "prepare_b1", "prepare-after-move-file");
    assert!(space_dir.join("move.json").is_file());
    assert!(!space_dir.join("store/store.sqlite3").exists());

    // Admin open before Step B finishes MUST return Busy and MUST NOT create an ordinary DB!
    let open_err = backend
        .with_move_record_verifier(v.clone())
        .open_space_for_move_admin(&space_dir, "main")
        .err();
    assert!(
        matches!(open_err, Some(StoreError::Busy)),
        "open_space_for_move_admin between Step A and Step B must return Busy, got {open_err:?}"
    );
    assert!(
        !space_dir.join("store/store.sqlite3").exists(),
        "refused admin open must not create store.sqlite3"
    );

    // Prepare retry still finishes Step B cleanly with the `mv:` store_id!
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b1",
        opts(),
        None,
        Some(&v),
        |_| unreachable!("retry must reuse Step A storeId"),
    )
    .expect("prepare retry must succeed after refused admin open");
    assert!(sid.starts_with("mv:mv-r7-b1:"));

    // Real child-process crash INSIDE Step B schema transaction (`init-move-target-before-commit`):
    // verify BOTH prepare retry AND abort retirement recover cleanly (no intermediate random
    // `store_id` commit exists!).
    for recovery in ["retry", "abort"] {
        let dir2 = tempfile::tempdir().unwrap();
        let sdir2 = dir2.path().join("main");
        std::fs::create_dir_all(&sdir2).unwrap();
        spawn_crash_child(&sdir2, "prepare_b1", "init-move-target-before-commit");
        assert!(sdir2.join("move.json").is_file());
        let mf: serde_json::Value =
            serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
        let expected_sid = mf["storeId"].as_str().unwrap().to_owned();
        if recovery == "retry" {
            let retried = umbel_store_embedded::prepare_embedded_move_target_with(
                &sdir2,
                "main",
                "mv-r7-b1",
                opts(),
                None,
                Some(&v),
                |_| unreachable!("retry must reuse Step A storeId"),
            )
            .expect("prepare retry must recover cleanly from crash inside Step B");
            assert_eq!(retried, expected_sid);
            assert_eq!(
                umbel_store_embedded::read_embedded_store_id_fast(&sdir2, opts()).unwrap(),
                Some(expected_sid)
            );
        } else {
            let aborted_rec = signed_target_record(
                "mv-r7-b1",
                "main",
                "aborted",
                &expected_sid,
                "pg1",
                GOOD_MAC,
            );
            umbel_store_embedded::retire_embedded_space_dir_with_record(
                &sdir2,
                "main",
                RetiredMark {
                    move_id: "mv-r7-b1".to_owned(),
                    target_backend: "pg1".to_owned(),
                    retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
                    completed: false,
                },
                Some(&expected_sid),
                true,
                Some(&aborted_rec),
                opts(),
                None,
                Some(&v),
            )
            .expect("abort must recover cleanly from crash inside Step B");
            let done_mf: serde_json::Value =
                serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
            assert_eq!(done_mf["state"], "retired");
            assert_eq!(done_mf["aborted"], true);
        }
    }
}

/// R7 Blocker #3: CAS MUST enforce the D240 transition table and refuse direct `copying ->
/// switched` without passing through `verified`.
#[test]
fn r7_b3_cas_rejects_direct_copying_to_switched() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let v = verifier(GOOD_MAC);

    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b3",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b3", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();

    let switched = signed_target_record("mv-r7-b3", "main", "switched", &sid, "pg1", GOOD_MAC);
    let err = umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-r7-b3",
        &sid,
        &["copying"],
        &switched,
        None,
        Some(&v),
        |_| Ok(("mv-r7-b3".to_owned(), "copying".to_owned())),
    );
    assert!(
        err.is_err(),
        "direct copying -> switched CAS MUST be rejected, got {err:?}"
    );
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(mf["state"], "copying", "move.json must remain copying");
}

/// R7 Blocker #4: fresh `prepare_embedded_move_target_with` MUST require a verifier before Step 0
/// cleanup and MUST authenticate the newly built `moveRecord` before publishing `move.json`.
#[test]
fn r7_b4_fresh_prepare_requires_verifier_before_step0_and_rejects_unsigned() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    // Create an empty ordinary space so Step 0 would unlink `store.sqlite3` if it ran first.
    drop(backend.open_space("main").unwrap());
    let store_db = space_dir.join("store/store.sqlite3");
    assert!(store_db.is_file());

    // 1. Missing verifier -> Unavailable BEFORE Step 0 cleanup!
    let err = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b4",
        opts(),
        None,
        None,
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b4", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    );
    assert!(
        matches!(err, Err(StoreError::Unavailable { retryable: false })),
        "fresh prepare without verifier must fail closed Unavailable, got {err:?}"
    );
    assert!(
        store_db.is_file(),
        "Step 0 must not unlink store.sqlite3 when verifier is missing"
    );
    assert!(!space_dir.join("move.json").exists());

    // 2. Real verifier + unsigned record -> Corrupt, move.json not written!
    let v = verifier(GOOD_MAC);
    let unsigned_err = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b4",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-r7-b4",
                "space": "main",
                "from": { "backend": "pg1", "storeId": "pg-src" },
                "to": { "backend": "embedded", "storeId": sid },
                "state": "copying"
            })
            .to_string())
        },
    );
    assert!(
        matches!(unsigned_err, Err(StoreError::Corrupt(_))),
        "unsigned record in fresh prepare must fail Corrupt, got {unsigned_err:?}"
    );
    assert!(!space_dir.join("move.json").exists());
}

/// R7 Blocker #5 (Astra #5 + Opus #1):
/// 1. Path abort retirement on a `copying` target MUST require a signed `aborted` `moveRecord`
///    (refusing `None` or a `copying` record without destroying keys).
/// 2. Path source retirement MUST require a signed `switched`/`retired` `moveRecord`.
/// 3. `StoreAdmin::retire` MUST NOT publish an unauthenticated `retiring` tombstone on a `copying`
///    target, a `switched` target under its own `move_id`, or an `aborted` target whose
///    `from.backend` disagrees with `mark.target_backend`.
#[test]
fn r7_b5_retirement_requires_matching_signed_record_and_admin_authenticates() {
    let v = verifier(GOOD_MAC);

    // 1. Path abort with `move_record_json = None` or `copying` record MUST fail without deleting DB.
    {
        let dir = tempfile::tempdir().unwrap();
        let space_dir = dir.path().join("main");
        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-r7-b5-a",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-r7-b5-a",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let mark = RetiredMark {
            move_id: "mv-r7-b5-a".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        };
        let err_none = umbel_store_embedded::retire_embedded_space_dir_with_record(
            &space_dir,
            "main",
            mark.clone(),
            Some(&sid),
            true,
            None,
            opts(),
            None,
            Some(&v),
        );
        assert!(
            err_none.is_err(),
            "abort retirement without signed aborted record MUST fail, got {err_none:?}"
        );
        assert!(
            space_dir.join("store/store.sqlite3").is_file(),
            "refused abort must not delete store.sqlite3"
        );

        let copying_rec =
            signed_target_record("mv-r7-b5-a", "main", "copying", &sid, "pg1", GOOD_MAC);
        let err_copying = umbel_store_embedded::retire_embedded_space_dir_with_record(
            &space_dir,
            "main",
            mark.clone(),
            Some(&sid),
            true,
            Some(&copying_rec),
            opts(),
            None,
            Some(&v),
        );
        assert!(
            err_copying.is_err(),
            "abort retirement with copying record MUST fail, got {err_copying:?}"
        );
        assert!(space_dir.join("store/store.sqlite3").is_file());

        // 2. `StoreAdmin::retire` on a `copying` target with matching `move_id` MUST refuse
        //    BEFORE writing `retiring` / destroying store.sqlite3 (Opus #1).
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space = backend
            .open_space_for_move_admin(&space_dir, "main")
            .unwrap();
        let admin_err = space.admin.retire(mark);
        assert!(
            admin_err.is_err(),
            "StoreAdmin::retire on copying target MUST refuse instead of creating Corrupt tombstone, got {admin_err:?}"
        );
        drop(space);
        assert!(space_dir.join("store/store.sqlite3").is_file());
        let mf: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        assert_eq!(mf["state"], "copying");
    }

    // 3. `StoreAdmin::retire` on a `switched` target under its OWN `move_id` MUST refuse.
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-r7-b5-sw",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-r7-b5-sw",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let verified =
            signed_target_record("mv-r7-b5-sw", "main", "verified", &sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-r7-b5-sw",
            &sid,
            &["copying"],
            &verified,
            None,
            Some(&v),
            |_| Ok(("mv-r7-b5-sw".to_owned(), "copying".to_owned())),
        )
        .unwrap();
        let switched =
            signed_target_record("mv-r7-b5-sw", "main", "switched", &sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-r7-b5-sw",
            &sid,
            &["verified"],
            &switched,
            None,
            Some(&v),
            |_| Ok(("mv-r7-b5-sw".to_owned(), "verified".to_owned())),
        )
        .unwrap();
        let space = backend.open_space("main").unwrap();
        let err = space.admin.retire(RetiredMark {
            move_id: "mv-r7-b5-sw".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        });
        assert!(
            err.is_err(),
            "StoreAdmin::retire on switched target with SAME move_id MUST fail, got {err:?}"
        );
        drop(space);
        assert!(space_dir.join("store/store.sqlite3").is_file());
    }

    // 4. Path source retirement with `move_record_json = None` MUST refuse without deleting DB.
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space_dir = backend.space_dir("main");
        drop(backend.open_space("main").unwrap());
        let sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
            .unwrap()
            .unwrap();
        let err = umbel_store_embedded::retire_embedded_space_dir_with_record(
            &space_dir,
            "main",
            RetiredMark {
                move_id: "mv-r7-b5-src".to_owned(),
                target_backend: "pg1".to_owned(),
                retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
                completed: false,
            },
            Some(&sid),
            false,
            None,
            opts(),
            None,
            Some(&v),
        );
        assert!(
            err.is_err(),
            "path source retirement without signed moveRecord MUST fail, got {err:?}"
        );
        assert!(space_dir.join("store/store.sqlite3").is_file());
    }

    // 5. `StoreAdmin::retire` on an `aborted` target whose `from.backend` disagrees with
    //    `mark.target_backend` MUST refuse BEFORE writing Step 1 or deleting files (Opus #1).
    {
        let dir = tempfile::tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
        let space_dir = backend.space_dir("main");
        let sid = umbel_store_embedded::prepare_embedded_move_target_with(
            &space_dir,
            "main",
            "mv-r7-b5-ab",
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    "mv-r7-b5-ab",
                    "main",
                    "copying",
                    sid,
                    "pg1",
                    GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let space = backend
            .open_space_for_move_admin(&space_dir, "main")
            .unwrap();
        let aborted = signed_target_record("mv-r7-b5-ab", "main", "aborted", &sid, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-r7-b5-ab",
            &sid,
            &["copying"],
            &aborted,
            None,
            Some(&v),
            |_| Ok(("mv-r7-b5-ab".to_owned(), "copying".to_owned())),
        )
        .unwrap();
        let bad_err = space.admin.retire(RetiredMark {
            move_id: "mv-r7-b5-ab".to_owned(),
            target_backend: "wrong-backend".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        });
        assert!(
            matches!(bad_err, Err(StoreError::Corrupt(_))),
            "StoreAdmin::retire with mismatched from.backend MUST fail Corrupt before Step 1, got {bad_err:?}"
        );
        drop(space);
        assert!(space_dir.join("store/store.sqlite3").is_file());
        let mf: serde_json::Value =
            serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
        assert_eq!(mf["state"], "aborted");
    }
}

/// R7 Blocker #6: direct `TantivyIndex::open_for_move_admin` (and direct `SqliteStore` /
/// `SqliteMemoryStore` admin opens) MUST roll an `aborted` target forward to `retired` and refuse
/// access instead of opening the index and leaving keys/DBs behind.
#[test]
fn r7_b6_direct_admin_opens_roll_forward_aborted_target() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let v = verifier(GOOD_MAC);

    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b6",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b6", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();
    let aborted = signed_target_record("mv-r7-b6", "main", "aborted", &sid, "pg1", GOOD_MAC);
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        "mv-r7-b6",
        &sid,
        &["copying"],
        &aborted,
        None,
        Some(&v),
        |_| Ok(("mv-r7-b6".to_owned(), "copying".to_owned())),
    )
    .unwrap();

    let err =
        TantivyIndex::open_for_move_admin(&space_dir, "main", opts(), None, Some(v.clone())).err();
    assert!(
        matches!(err, Some(StoreError::Retired { .. })),
        "TantivyIndex::open_for_move_admin on aborted target must roll forward and return Retired, got {err:?}"
    );
    assert!(
        !space_dir.join("store/store.sqlite3").exists(),
        "aborted target store.sqlite3 must have been deleted by roll-forward"
    );
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(mf["state"], "retired");
    assert_eq!(mf["aborted"], true);

    // Also verify direct SqliteStore and SqliteMemoryStore admin opens on a fresh aborted target.
    for case in ["sqlite", "memory"] {
        let dir2 = tempfile::tempdir().unwrap();
        let sdir2 = dir2.path().join("main");
        let mid = format!("mv-r7-b6-{case}");
        let sid2 = umbel_store_embedded::prepare_embedded_move_target_with(
            &sdir2,
            "main",
            &mid,
            opts(),
            None,
            Some(&v),
            |sid| {
                Ok(signed_target_record(
                    &mid, "main", "copying", sid, "pg1", GOOD_MAC,
                ))
            },
        )
        .unwrap();
        let ab2 = signed_target_record(&mid, "main", "aborted", &sid2, "pg1", GOOD_MAC);
        umbel_store_embedded::transition_embedded_move_record_cas(
            &sdir2,
            "main",
            opts(),
            &mid,
            &sid2,
            &["copying"],
            &ab2,
            None,
            Some(&v),
            |_| Ok((mid.clone(), "copying".to_owned())),
        )
        .unwrap();
        let res = if case == "sqlite" {
            SqliteStore::open_for_move_admin(&sdir2, "main", opts(), None, Some(v.clone()))
                .map(|_| ())
        } else {
            SqliteMemoryStore::open_for_move_admin(&sdir2, "main", opts(), None, Some(v.clone()))
                .map(|_| ())
        };
        assert!(
            matches!(res, Err(StoreError::Retired { .. })),
            "direct {case} admin open on aborted target must roll forward and return Retired, got {res:?}"
        );
        assert!(!sdir2.join("store/store.sqlite3").exists());
    }
}

/// R7 Blocker #7: a refused `prepare_embedded_move_target_with` on a non-empty space MUST NOT
/// close/abort another caller's live Tantivy writer session and discard its staged batch.
#[test]
fn r7_b7_refused_prepare_preserves_live_tantivy_writer_staged_batch() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    let mut doc = samples::document("notes/existing-b7", &["space"], "Existing doc", "d-b7");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    space.documents.put_document(doc, Expect::Any).unwrap();

    // Open a live Tantivy writer and stage a document batch without committing yet.
    let mut writer = space.index.writer().unwrap();
    let chunk = samples::chunk(
        "notes/staged-b7",
        0,
        "Staged",
        "Staged unique token xyzzy77",
        &["space"],
    );
    let staged_doc_id = chunk.doc.clone();
    writer.replace(&staged_doc_id, vec![chunk]).unwrap();

    // Refused prepare on the non-empty space MUST NOT abort the live writer!
    let v = verifier(GOOD_MAC);
    let prep_err = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b7",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b7", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    );
    assert!(
        matches!(prep_err, Err(StoreError::Invalid(_))),
        "prepare on non-empty space must return Invalid, got {prep_err:?}"
    );

    // Committing the staged batch MUST succeed and make the staged document searchable!
    writer
        .commit(1)
        .expect("live Tantivy writer must NOT have been aborted by refused prepare");
    let hits = space
        .index
        .search(
            &IndexQuery {
                text: "xyzzy77".to_owned(),
                filters: IndexFilters::default(),
                limit: 10,
            },
            &ReaderFilter::tokens(["space"]).unwrap(),
        )
        .unwrap();
    assert_eq!(hits.len(), 1, "staged batch must survive refused prepare");

    // Also verify an EMPTY space with a pinned live Tantivy writer returns `Busy` without aborting
    // the writer's staged batch!
    let dir2 = tempfile::tempdir().unwrap();
    let backend2 = EmbeddedBackend::new(dir2.path(), opts());
    let sdir2 = backend2.space_dir("main");
    let space2 = backend2.open_space("main").unwrap();
    let mut writer2 = space2.index.writer().unwrap();
    let chunk2 = samples::chunk(
        "notes/empty-staged-b7",
        0,
        "EmptyStaged",
        "Unique token plugh88",
        &["space"],
    );
    let doc_id2 = chunk2.doc.clone();
    writer2.replace(&doc_id2, vec![chunk2]).unwrap();
    let busy_err = umbel_store_embedded::prepare_embedded_move_target_with(
        &sdir2,
        "main",
        "mv-r7-b7-empty",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b7-empty",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    );
    assert!(
        matches!(busy_err, Err(StoreError::Busy)),
        "prepare on empty space with pinned writer must return Busy, got {busy_err:?}"
    );
    writer2
        .commit(1)
        .expect("pinned writer on empty space must survive Busy prepare");
    let hits2 = space2
        .index
        .search(
            &IndexQuery {
                text: "plugh88".to_owned(),
                filters: IndexFilters::default(),
                limit: 10,
            },
            &ReaderFilter::tokens(["space"]).unwrap(),
        )
        .unwrap();
    assert_eq!(hits2.len(), 1);
}

/// R7 Blocker #8: aux-only import that provisions `memory.sqlite3` MUST hold exclusive `move.lock`
/// and durably stamp `move.json.memoryStoreId` before returning success.
#[test]
fn r7_b8_aux_only_import_stamps_memory_store_id_under_exclusive_lock() {
    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let v = verifier(GOOD_MAC);

    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &space_dir,
        "main",
        "mv-r7-b8",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b8", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();
    assert!(!space_dir.join("store/memory.sqlite3").exists());

    let aux = MoveAuxState {
        erasure_notices: vec![ErasureNotice {
            seq: 1,
            ids: vec!["mem-erased-1".to_owned()],
            at: 1_700_000_000_000,
        }],
        ..Default::default()
    };

    umbel_store_embedded::import_embedded_move_aux_for_move(
        &space_dir,
        "main",
        opts(),
        "mv-r7-b8",
        &sid,
        &aux,
        None,
        Some(&v),
    )
    .expect("aux-only import must succeed");

    let live_mem_sid = umbel_store_embedded::read_embedded_memory_store_id_fast(&space_dir, opts())
        .unwrap()
        .expect("memory.sqlite3 must be provisioned");
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        mf.get("memoryStoreId").and_then(serde_json::Value::as_str),
        Some(live_mem_sid.as_str()),
        "aux-only import MUST stamp move.json.memoryStoreId: {mf}"
    );

    // Real child-process crash right after provisioning memory in aux import and BEFORE stamping
    // `move.json.memoryStoreId` (`move-aux-after-provision-before-stamp`): retry MUST stamp it!
    let dir2 = tempfile::tempdir().unwrap();
    let sdir2 = dir2.path().join("main");
    let sid2 = umbel_store_embedded::prepare_embedded_move_target_with(
        &sdir2,
        "main",
        "mv-r7-b8-crash",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b8-crash",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    spawn_crash_child(&sdir2, "aux_b8", "move-aux-after-provision-before-stamp");
    let mf_before: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    assert!(
        mf_before.get("memoryStoreId").is_none(),
        "crash before stamp must leave memoryStoreId unstamped"
    );
    umbel_store_embedded::import_embedded_move_aux_for_move(
        &sdir2,
        "main",
        opts(),
        "mv-r7-b8-crash",
        &sid2,
        &aux,
        None,
        Some(&v),
    )
    .expect("aux-only retry after crash before stamp must succeed");
    let live_mem_sid2 = umbel_store_embedded::read_embedded_memory_store_id_fast(&sdir2, opts())
        .unwrap()
        .unwrap();
    let mf_after: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        mf_after
            .get("memoryStoreId")
            .and_then(serde_json::Value::as_str),
        Some(live_mem_sid2.as_str()),
        "aux-only retry MUST durably stamp move.json.memoryStoreId"
    );
}

/// R7 Blocker #9 (Opus #2): crashing between `stamp_target_memory_store_id` and
/// `clear_import_mark` MUST NOT leave a stale `memoryStoreId` in `move.json` that blocks retrying
/// a digest-verified move import with a new random memory store ID.
#[test]
fn r7_b9_crash_after_stamp_before_clear_import_mark_recovers_for_digest_retry() {
    let dir = tempfile::tempdir().unwrap();
    let v = verifier(GOOD_MAC);

    // Build a key-free memory archive (e.g. a PG-style MemoryErasure item where `provided_keys =
    // None` and `expected_memory_store_id = None`, so each import generates a fresh random memory
    // store ID at `import.rs:946`).
    let items: Vec<ArchiveItem> = vec![ArchiveItem::MemoryErasure {
        owner: "human:ada".to_owned(),
        key_prefix: "cap:pg-prefix".to_owned(),
        erased_at: "2026-12-03T00:00:00.000Z".to_owned(),
        trace_id: Some("tr-r7-b9".to_owned()),
    }];

    // Prepare embedded target `main`.
    let dst_backend = EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(v.clone());
    let dst_dir = dst_backend.space_dir("main");
    let sid = umbel_store_embedded::prepare_embedded_move_target_with(
        &dst_dir,
        "main",
        "mv-r7-b9",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b9", "main", "copying", sid, "pg1", GOOD_MAC,
            ))
        },
    )
    .unwrap();

    // First import succeeds (with `compute_content_digest = true` so it takes the digest-verified
    // branch!) and stamps `M1`; simulate a crash right before `clear_import_mark` by re-inserting
    // `meta.import_in_progress` (touched_memory=true, memory_existed=false, created_keys=false) —
    // the exact on-disk state after `stamp_target_memory_store_id` and before `clear_import_mark`.
    let content_digest = {
        let target_space = dst_backend
            .open_space_for_move_admin(&dst_dir, "main")
            .unwrap();
        let mut iter = items.clone().into_iter().map(Ok);
        let report = target_space
            .admin
            .import_archive_for_move(
                &mut iter, None, None, None, None, false, true, "mv-r7-b9", &sid,
            )
            .unwrap();
        report.content_digest.unwrap()
    };
    let m1 = umbel_store_embedded::read_embedded_memory_store_id_fast(&dst_dir, opts())
        .unwrap()
        .unwrap();
    {
        let conn = rusqlite::Connection::open(dst_dir.join("store/store.sqlite3")).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', ?1)",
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
    }

    // Now retry: reopening for move admin runs `cleanup_interrupted_import_locked`, which MUST
    // clear the stale `M1` from `move.json` so the digest-verified retry with a new random `M2`
    // succeeds cleanly!
    let target_space2 = dst_backend
        .open_space_for_move_admin(&dst_dir, "main")
        .unwrap();
    let mut iter2 = items.into_iter().map(Ok);
    target_space2
        .admin
        .import_archive_for_move(
            &mut iter2,
            None,
            None,
            None,
            Some(&content_digest),
            false,
            true,
            "mv-r7-b9",
            &sid,
        )
        .expect(
            "digest-verified retry MUST succeed after crash between stamp and clear_import_mark",
        );
    let m2 = umbel_store_embedded::read_embedded_memory_store_id_fast(&dst_dir, opts())
        .unwrap()
        .unwrap();
    assert_ne!(m1, m2, "retry generates a fresh random memory store ID");
    let mf: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dst_dir.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        mf.get("memoryStoreId").and_then(serde_json::Value::as_str),
        Some(m2.as_str()),
        "move.json.memoryStoreId must be updated to M2 after retry"
    );

    // Also run the REAL child-process crash at `import-after-stamp-before-clear-mark` and verify
    // reopening clears stale `memoryStoreId` and allows the digest-verified retry to succeed!
    let dir2 = tempfile::tempdir().unwrap();
    let backend2 = EmbeddedBackend::new(dir2.path(), opts()).with_move_record_verifier(v.clone());
    let sdir2 = backend2.space_dir("main");
    let sid2 = umbel_store_embedded::prepare_embedded_move_target_with(
        &sdir2,
        "main",
        "mv-r7-b9-crash",
        opts(),
        None,
        Some(&v),
        |sid| {
            Ok(signed_target_record(
                "mv-r7-b9-crash",
                "main",
                "copying",
                sid,
                "pg1",
                GOOD_MAC,
            ))
        },
    )
    .unwrap();
    spawn_crash_child(&sdir2, "import_b9", "import-after-stamp-before-clear-mark");
    let mf_crashed: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    let crashed_m1 = mf_crashed
        .get("memoryStoreId")
        .and_then(serde_json::Value::as_str)
        .expect("crash point must occur AFTER memoryStoreId is stamped")
        .to_owned();

    // Reopen runs cleanup, clears stale `crashed_m1`, and retry succeeds with fresh `m2`.
    let target2 = backend2.open_space_for_move_admin(&sdir2, "main").unwrap();
    let mf_cleaned: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    assert!(
        mf_cleaned.get("memoryStoreId").is_none(),
        "cleanup after import crash must clear stale memoryStoreId in move.json"
    );
    let retry_items: Vec<ArchiveItem> = vec![ArchiveItem::MemoryErasure {
        owner: "human:ada".to_owned(),
        key_prefix: "cap:pg-crash-prefix".to_owned(),
        erased_at: "2026-12-03T00:00:00.000Z".to_owned(),
        trace_id: Some("tr-r7-b9-crash".to_owned()),
    }];
    let mut retry_iter = retry_items.into_iter().map(Ok);
    target2
        .admin
        .import_archive_for_move(
            &mut retry_iter,
            None,
            None,
            None,
            None,
            false,
            true,
            "mv-r7-b9-crash",
            &sid2,
        )
        .expect("real child-process crash retry must succeed");
    let new_m2 = umbel_store_embedded::read_embedded_memory_store_id_fast(&sdir2, opts())
        .unwrap()
        .unwrap();
    assert_ne!(crashed_m1, new_m2);
    let mf_final: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        mf_final
            .get("memoryStoreId")
            .and_then(serde_json::Value::as_str),
        Some(new_m2.as_str())
    );
}
