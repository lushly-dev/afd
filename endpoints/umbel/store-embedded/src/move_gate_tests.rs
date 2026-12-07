//! Exhaustive table-driven unit tests for `move_gate::evaluate_policy` (4 clean states, D240)
//! plus structural guard ensuring no `src/` module bypasses `move_gate` or reintroduces legacy
//! multi-copy / `immutable=1` helpers.

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Expected {
    Ok,
    Busy,
    Frozen,
    Retired,
}

fn classify(res: Result<(), StoreError>) -> Expected {
    match res {
        Ok(()) => Expected::Ok,
        Err(StoreError::Busy) => Expected::Busy,
        Err(StoreError::Frozen) => Expected::Frozen,
        Err(StoreError::Retired { .. }) => Expected::Retired,
        Err(other) => panic!("unexpected error variant in matrix: {other:?}"),
    }
}

/// Exhaustive table-driven matrix covering EVERY one of the 4 [`MoveState`] variants (and their
/// sub-states: empty, active unfrozen/frozen, switched live unfrozen/frozen, import-in-progress
/// plain/copying/switched, target pre-switch copying/verified/aborted, retired pending/completed)
/// against EVERY [`GatePurpose`] (11 columns).
#[test]
fn move_state_x_purpose_matrix_is_exhaustive() {
    const MV_ID: &str = "mv-1";
    const MV_SID: &str = "mv:mv-1:aaaa";
    const OTHER_MV_ID: &str = "mv-other";
    const OTHER_SID: &str = "mv:mv-other:bbbb";
    const NORMAL_SID: &str = "1111222233334444";
    const MEM_SID: &str = "5555666677778888";

    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(dir.path().join(STORE_DIR)).expect("create store dir");
    std::fs::write(dir.path().join(STORE_DIR).join(DATABASE_FILE), b"").expect("placeholder db");
    std::fs::write(dir.path().join(STORE_DIR).join(MEMORY_FILE), b"").expect("placeholder mem");
    let ctx = GateContext::new(dir.path(), "alpha", Duration::from_secs(1), None, None)
        .side_effect_free(true);

    let pending_mark = RetiredMark {
        move_id: MV_ID.to_owned(),
        target_backend: "pg1".to_owned(),
        retired_at: "2026-12-03T00:00:00.000Z".to_owned(),
        completed: false,
    };
    let completed_mark = RetiredMark {
        completed: true,
        ..pending_mark.clone()
    };

    let matching_normal_binding = SpaceBinding::Bound {
        move_id: None,
        store_db_id: Some(NORMAL_SID.to_owned()),
        memory_db_id: None,
    };
    let matching_mv_binding = SpaceBinding::Bound {
        move_id: Some(MV_ID.to_owned()),
        store_db_id: Some(MV_SID.to_owned()),
        memory_db_id: None,
    };
    let empty_binding = SpaceBinding::Bound {
        move_id: None,
        store_db_id: None,
        memory_db_id: None,
    };
    let stale_move_binding = SpaceBinding::Bound {
        move_id: Some(OTHER_MV_ID.to_owned()),
        store_db_id: Some(OTHER_SID.to_owned()),
        memory_db_id: None,
    };

    let copying_only = [MoveRecordState::Copying];
    let copying_or_verified = [MoveRecordState::Copying, MoveRecordState::Verified];

    // Columns:
    // [0]  Open
    // [1]  AdminOpen
    // [2]  Reader (matching binding)
    // [3]  AdminRead
    // [4]  ImportVerify
    // [5]  Writer (allow_iip=false, matching binding)
    // [6]  IndexWriter (matching binding)
    // [7]  MoveImport (allow_iip=true, matching)
    // [8]  MoveImport (allow_iip=false, matching)
    // [9]  MoveTarget (copying|verified, read)
    // [10] MoveTarget (copying, write)
    let states: Vec<(&str, MoveState, [Expected; 11])> = vec![
        (
            "Active(empty,unfrozen)",
            MoveState::Active {
                frozen: false,
                move_id: None,
                store_db_id: None,
                memory_db_id: None,
                switched_record: None,
            },
            [
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "Active(plain,unfrozen)",
            MoveState::Active {
                frozen: false,
                move_id: None,
                store_db_id: Some(NORMAL_SID.to_owned()),
                memory_db_id: None,
                switched_record: None,
            },
            [
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "Active(plain,frozen)",
            MoveState::Active {
                frozen: true,
                move_id: None,
                store_db_id: Some(NORMAL_SID.to_owned()),
                memory_db_id: None,
                switched_record: None,
            },
            [
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Frozen,
                Expected::Frozen,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Frozen,
            ],
        ),
        (
            "Active(switched,unfrozen)",
            MoveState::Active {
                frozen: false,
                move_id: Some(MV_ID.to_owned()),
                store_db_id: Some(MV_SID.to_owned()),
                memory_db_id: Some(MEM_SID.to_owned()),
                switched_record: Some(VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Switched,
                }),
            },
            [
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "Active(switched,frozen)",
            MoveState::Active {
                frozen: true,
                move_id: Some(MV_ID.to_owned()),
                store_db_id: Some(MV_SID.to_owned()),
                memory_db_id: Some(MEM_SID.to_owned()),
                switched_record: Some(VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Retired,
                }),
            },
            [
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Frozen,
                Expected::Frozen,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Frozen,
            ],
        ),
        (
            "ImportInProgress(plain,unfrozen)",
            MoveState::ImportInProgress {
                frozen: false,
                move_id: None,
                store_db_id: Some(NORMAL_SID.to_owned()),
                memory_db_id: None,
                move_record: None,
            },
            [
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "ImportInProgress(copying,unfrozen)",
            MoveState::ImportInProgress {
                frozen: false,
                move_id: Some(MV_ID.to_owned()),
                store_db_id: Some(MV_SID.to_owned()),
                memory_db_id: None,
                move_record: Some(VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Copying,
                }),
            },
            [
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "TargetPreSwitch(copying)",
            MoveState::TargetPreSwitch {
                store_id: MV_SID.to_owned(),
                memory_store_id: None,
                record: VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Copying,
                },
            },
            [
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
                Expected::Ok,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
                Expected::Ok,
            ],
        ),
        (
            "TargetPreSwitch(verified)",
            MoveState::TargetPreSwitch {
                store_id: MV_SID.to_owned(),
                memory_store_id: Some(MEM_SID.to_owned()),
                record: VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Verified,
                },
            },
            [
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
                Expected::Ok,
                Expected::Ok,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Ok,
                Expected::Busy,
            ],
        ),
        (
            "TargetPreSwitch(aborted)",
            MoveState::TargetPreSwitch {
                store_id: MV_SID.to_owned(),
                memory_store_id: None,
                record: VerifiedMoveRecord {
                    id: MV_ID.to_owned(),
                    state: MoveRecordState::Aborted,
                },
            },
            [
                Expected::Busy,
                Expected::Retired,
                Expected::Busy,
                Expected::Retired,
                Expected::Retired,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
                Expected::Busy,
            ],
        ),
        (
            "Retired(retiring)",
            MoveState::Retired {
                mark: pending_mark,
                aborted: false,
                store_id: Some(NORMAL_SID.to_owned()),
                memory_store_id: None,
                preserved_move_record: None,
            },
            [Expected::Retired; 11],
        ),
        (
            "Retired(completed)",
            MoveState::Retired {
                mark: completed_mark,
                aborted: true,
                store_id: Some(MV_SID.to_owned()),
                memory_store_id: Some(MEM_SID.to_owned()),
                preserved_move_record: None,
            },
            [Expected::Retired; 11],
        ),
    ];

    for (label, state, expected) in &states {
        let binding = match state {
            MoveState::Active {
                move_id: None,
                store_db_id: None,
                ..
            } => &empty_binding,
            MoveState::Active {
                move_id: Some(_), ..
            }
            | MoveState::ImportInProgress {
                move_id: Some(_), ..
            } => &matching_mv_binding,
            _ => &matching_normal_binding,
        };
        let actual = [
            classify(evaluate_policy(&ctx, state, GatePurpose::Open)),
            classify(evaluate_policy(&ctx, state, GatePurpose::AdminOpen)),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::Reader {
                    binding: Some(binding),
                    doc_only: true,
                },
            )),
            classify(evaluate_policy(&ctx, state, GatePurpose::AdminRead)),
            classify(evaluate_policy(&ctx, state, GatePurpose::ImportVerify)),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::Writer {
                    binding: Some(binding),
                    allow_import_in_progress: false,
                    doc_only: true,
                },
            )),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::IndexWriter { binding },
            )),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::MoveImport {
                    expected_move_id: MV_ID,
                    expected_store_id: MV_SID,
                    bound_store_id: Some(MV_SID),
                    allow_import_in_progress: true,
                },
            )),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::MoveImport {
                    expected_move_id: MV_ID,
                    expected_store_id: MV_SID,
                    bound_store_id: Some(MV_SID),
                    allow_import_in_progress: false,
                },
            )),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::MoveTarget {
                    expected_move_id: MV_ID,
                    expected_store_id: MV_SID,
                    allowed_states: &copying_or_verified,
                    for_write: false,
                },
            )),
            classify(evaluate_policy(
                &ctx,
                state,
                GatePurpose::MoveTarget {
                    expected_move_id: MV_ID,
                    expected_store_id: MV_SID,
                    allowed_states: &copying_only,
                    for_write: true,
                },
            )),
        ];
        assert_eq!(actual, *expected, "matrix mismatch for state `{label}`");
    }

    // D240 SpaceBinding rules:
    // 1. `move_id = None` is NEVER a wildcard when `move.json` is present (`None -> Some` => Retired).
    let switched = MoveState::Active {
        frozen: false,
        move_id: Some(MV_ID.to_owned()),
        store_db_id: Some(MV_SID.to_owned()),
        memory_db_id: Some(MEM_SID.to_owned()),
        switched_record: Some(VerifiedMoveRecord {
            id: MV_ID.to_owned(),
            state: MoveRecordState::Switched,
        }),
    };
    assert_eq!(
        classify(evaluate_policy(
            &ctx,
            &switched,
            GatePurpose::Reader {
                binding: Some(&empty_binding),
                doc_only: false,
            },
        )),
        Expected::Retired,
        "handle opened before move (move_id=None) MUST answer Retired once space moved"
    );
    assert_eq!(
        classify(evaluate_policy(
            &ctx,
            &switched,
            GatePurpose::Writer {
                binding: Some(&stale_move_binding),
                allow_import_in_progress: false,
                doc_only: true,
            },
        )),
        Expected::Retired,
        "handle bound to an earlier moveId MUST answer Retired after re-provision"
    );
    assert_eq!(
        classify(evaluate_policy(
            &ctx,
            &switched,
            GatePurpose::IndexWriter {
                binding: &empty_binding,
            },
        )),
        Expected::Retired
    );

    // 2. First-provision DB ID adoption (`None -> Some`) while `move_id` is unchanged MUST succeed
    //    (Astra R2 #1 / Opus R2 Imp #1: live doc handle stays valid when memory first provisions).
    let plain_with_memory = MoveState::Active {
        frozen: false,
        move_id: None,
        store_db_id: Some(NORMAL_SID.to_owned()),
        memory_db_id: Some(MEM_SID.to_owned()),
        switched_record: None,
    };
    assert_eq!(
        classify(evaluate_policy(
            &ctx,
            &plain_with_memory,
            GatePurpose::Reader {
                binding: Some(&matching_normal_binding),
                doc_only: false,
            },
        )),
        Expected::Ok,
        "None -> Some memory_db_id with unchanged move_id must be valid first-provision adoption"
    );

    // 3. Stale `bound_store_id` on `MoveImport` MUST fail closed before interrupted-import cleanup.
    let copying_iip = MoveState::ImportInProgress {
        frozen: false,
        move_id: Some(MV_ID.to_owned()),
        store_db_id: Some(MV_SID.to_owned()),
        memory_db_id: None,
        move_record: Some(VerifiedMoveRecord {
            id: MV_ID.to_owned(),
            state: MoveRecordState::Copying,
        }),
    };
    assert_eq!(
        classify(evaluate_policy(
            &ctx,
            &copying_iip,
            GatePurpose::MoveImport {
                expected_move_id: MV_ID,
                expected_store_id: MV_SID,
                bound_store_id: Some(OTHER_SID),
                allow_import_in_progress: true,
            },
        )),
        Expected::Busy
    );
}

/// Structural guard (Group 1 + D240): `move_gate` MUST be the only retirement / move-state gate
/// across `store-embedded/src/`. Legacy multi-copy and `immutable=1` helpers must not exist
/// anywhere in `src/`, and low-level `read_move_file` / `write_move_file` helpers may only be
/// called by `move_gate`, `move_state`, `move_retire`, `move_target`, `admin`, and `archive/import`.
#[test]
fn no_src_file_bypasses_move_gate() {
    fn collect_rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        let entries = std::fs::read_dir(dir).expect("read src dir");
        for entry in entries {
            let path = entry.expect("dir entry").path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    let src_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&src_root, &mut files);
    files.sort();
    assert!(!files.is_empty());

    let allowed_read_low_level = [
        "move_gate.rs",
        "move_gate_tests.rs",
        "move_retire.rs",
        "move_state.rs",
        "admin.rs",
        "move_target.rs",
    ];
    let allowed_write_low_level = ["move_gate.rs", "move_state.rs"];
    let mut violations = Vec::new();
    for path in files {
        let rel = path
            .strip_prefix(&src_root)
            .expect("strip prefix")
            .to_string_lossy()
            .replace('\\', "/");
        if rel == "move_gate_tests.rs" {
            continue;
        }
        let body = std::fs::read_to_string(&path).expect("read source file");
        for forbidden in [
            "check_not_retired",
            "check_writable_dir",
            "is_frozen_dir",
            "is_moved_file_superseded",
            "immutable=1",
            "write_meta_retired",
            "write_meta_move_record",
            "read_moved_file",
            "write_moved_file",
            "write_move_file(",
        ] {
            if body.contains(forbidden) {
                violations.push(format!("{rel}: contains forbidden `{forbidden}`"));
            }
        }
        if !allowed_read_low_level.contains(&rel.as_str()) && body.contains("read_move_file(") {
            violations.push(format!(
                "{rel}: calls low-level `read_move_file(` outside move_gate"
            ));
        }
        if !allowed_write_low_level.contains(&rel.as_str())
            && body.contains("write_move_file_unchecked_from_gate(")
        {
            violations.push(format!(
                "{rel}: calls `write_move_file_unchecked_from_gate(` outside move_gate"
            ));
        }
    }
    assert!(
        violations.is_empty(),
        "move_gate bypass / D240 regression(s) detected:\n{}",
        violations.join("\n")
    );
}

/// Structural Class Fix A (R7 #3, #4, #5): exhaustive table test of EVERY `(from_state, to_state)`
/// pair in the 7 × 6 D240 `move.json` state transition matrix, tested BOTH signed (valid MAC) AND
/// unsigned / tampered / missing verifier, plus `Switched -> Switched` sub-transitions and
/// `StandaloneAdminRetire` boundaries.
#[test]
fn move_file_transition_table_exhaustive_signed_and_unsigned() {
    use crate::move_state::{MOVE_FILE_VERSION, MoveFile, MoveFileState};

    const GOOD_MAC: &str = "hmac-sha256:table-good";
    let verifier: crate::MoveRecordVerifier = std::sync::Arc::new(|_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(GOOD_MAC) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad test mac".to_owned()))
        }
    });

    fn mk_target_rec(move_id: &str, state: &str, sid: &str, mac: Option<&str>) -> String {
        let mut obj = serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "from": { "backend": "pg1", "storeId": "pg-src" },
            "to": { "backend": "embedded", "storeId": sid },
            "state": state,
            "frozenAt": "2026-12-03T00:00:00.000Z"
        });
        if let Some(m) = mac {
            obj["mac"] = serde_json::Value::String(m.to_owned());
        }
        obj.to_string()
    }

    fn mk_source_rec(move_id: &str, state: &str, sid: &str, mac: Option<&str>) -> String {
        let mut obj = serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "from": { "backend": "embedded", "storeId": sid },
            "to": { "backend": "pg2", "storeId": "pg-dst" },
            "state": state,
            "frozenAt": "2026-12-03T00:00:00.000Z"
        });
        if let Some(m) = mac {
            obj["mac"] = serde_json::Value::String(m.to_owned());
        }
        obj.to_string()
    }

    fn seed_from(dir: &std::path::Path, from: Option<MoveFileState>, sid: &str) {
        let Some(st) = from else { return };
        let mf = match st {
            MoveFileState::Copying => MoveFile {
                version: MOVE_FILE_VERSION,
                state: st,
                move_id: "mv-1".into(),
                store_id: Some(sid.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "copying", sid, Some(GOOD_MAC))),
            },
            MoveFileState::Verified => MoveFile {
                version: MOVE_FILE_VERSION,
                state: st,
                move_id: "mv-1".into(),
                store_id: Some(sid.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "verified", sid, Some(GOOD_MAC))),
            },
            MoveFileState::Switched => MoveFile {
                version: MOVE_FILE_VERSION,
                state: st,
                move_id: "mv-1".into(),
                store_id: Some(sid.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "switched", sid, Some(GOOD_MAC))),
            },
            MoveFileState::Aborted => MoveFile {
                version: MOVE_FILE_VERSION,
                state: st,
                move_id: "mv-1".into(),
                store_id: Some(sid.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "aborted", sid, Some(GOOD_MAC))),
            },
            MoveFileState::Retiring | MoveFileState::Retired => MoveFile {
                version: MOVE_FILE_VERSION,
                state: st,
                move_id: "mv-1".into(),
                store_id: Some(sid.into()),
                memory_store_id: None,
                target_backend: Some("pg1".into()),
                retired_at: Some("2026-12-03T01:00:00.000Z".into()),
                aborted: true,
                move_record: Some(mk_target_rec("mv-1", "aborted", sid, Some(GOOD_MAC))),
            },
        };
        crate::move_state::write_move_file_unchecked_from_gate(
            dir,
            &mf,
            Duration::from_millis(500),
        )
        .unwrap();
    }

    fn build_next(
        from: Option<MoveFileState>,
        to: MoveFileState,
        sid1: &str,
        sid2: &str,
        mac: Option<&str>,
    ) -> MoveFile {
        match (from, to) {
            // Supersede retired tombstone uses a DISTINCT move_id `mv-2`.
            (Some(MoveFileState::Retired), MoveFileState::Copying) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Copying,
                move_id: "mv-2".into(),
                store_id: Some(sid2.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-2", "copying", sid2, mac)),
            },
            // Copying -> Copying updates memoryStoreId while keeping record intact.
            (Some(MoveFileState::Copying), MoveFileState::Copying) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Copying,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: Some("mem-123".into()),
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "copying", sid1, mac)),
            },
            // Switched -> Switched records source retirement completion (`switched -> retired`).
            (Some(MoveFileState::Switched), MoveFileState::Switched) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Switched,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "retired", sid1, mac)),
            },
            // Target states
            (_, MoveFileState::Copying) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Copying,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "copying", sid1, mac)),
            },
            (_, MoveFileState::Verified) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Verified,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "verified", sid1, mac)),
            },
            (_, MoveFileState::Switched) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Switched,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "switched", sid1, mac)),
            },
            (_, MoveFileState::Aborted) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Aborted,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: None,
                retired_at: None,
                aborted: false,
                move_record: Some(mk_target_rec("mv-1", "aborted", sid1, mac)),
            },
            // Retiring from None or Switched uses a distinct source move `mv-2`, `aborted = false`.
            (None | Some(MoveFileState::Switched), MoveFileState::Retiring) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Retiring,
                move_id: "mv-2".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: Some("pg2".into()),
                retired_at: Some("2026-12-03T01:00:00.000Z".into()),
                aborted: false,
                move_record: Some(mk_source_rec("mv-2", "switched", sid1, mac)),
            },
            // Retiring from pre-switch/aborted target uses same `mv-1`, `aborted = true`.
            (_, MoveFileState::Retiring) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Retiring,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: Some("pg1".into()),
                retired_at: Some("2026-12-03T01:00:00.000Z".into()),
                aborted: true,
                move_record: Some(mk_target_rec("mv-1", "aborted", sid1, mac)),
            },
            // Retired (Step 4 completion) matches the seeded Retiring fields verbatim.
            (_, MoveFileState::Retired) => MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Retired,
                move_id: "mv-1".into(),
                store_id: Some(sid1.into()),
                memory_store_id: None,
                target_backend: Some("pg1".into()),
                retired_at: Some("2026-12-03T01:00:00.000Z".into()),
                aborted: true,
                move_record: Some(mk_target_rec("mv-1", "aborted", sid1, mac)),
            },
        }
    }

    let from_states = [
        None,
        Some(MoveFileState::Copying),
        Some(MoveFileState::Verified),
        Some(MoveFileState::Switched),
        Some(MoveFileState::Aborted),
        Some(MoveFileState::Retiring),
        Some(MoveFileState::Retired),
    ];
    let to_states = [
        MoveFileState::Copying,
        MoveFileState::Verified,
        MoveFileState::Switched,
        MoveFileState::Aborted,
        MoveFileState::Retiring,
        MoveFileState::Retired,
    ];
    let sid1 = "mv:mv-1:11111111111111111111111111111111";
    let sid2 = "mv:mv-2:22222222222222222222222222222222";
    let timeout = Duration::from_millis(500);

    let mut checked_pairs = 0_usize;
    for from in from_states {
        for to in to_states {
            checked_pairs += 1;
            let expected_allowed = matches!(
                (from, to),
                (None, MoveFileState::Copying | MoveFileState::Retiring)
                    | (
                        Some(MoveFileState::Copying),
                        MoveFileState::Copying
                            | MoveFileState::Verified
                            | MoveFileState::Aborted
                            | MoveFileState::Retiring
                    )
                    | (
                        Some(MoveFileState::Verified),
                        MoveFileState::Switched | MoveFileState::Aborted | MoveFileState::Retiring
                    )
                    | (
                        Some(MoveFileState::Switched),
                        MoveFileState::Switched | MoveFileState::Retiring
                    )
                    | (Some(MoveFileState::Aborted), MoveFileState::Retiring)
                    | (Some(MoveFileState::Retiring), MoveFileState::Retired)
                    | (Some(MoveFileState::Retired), MoveFileState::Copying)
            );

            // 1. Signed + valid verifier: must match exact D240 table!
            {
                let dir = tempfile::tempdir().unwrap();
                seed_from(dir.path(), from, sid1);
                let next = build_next(from, to, sid1, sid2, Some(GOOD_MAC));
                let res = commit_move_file_transition(
                    dir.path(),
                    "main",
                    &next,
                    MoveWriteMode::MoveProtocol,
                    Some(&verifier),
                    timeout,
                );
                assert_eq!(
                    res.is_ok(),
                    expected_allowed,
                    "signed transition ({from:?} -> {to:?}): expected ok={expected_allowed}, got {res:?}"
                );
            }

            // 2. Unsigned (no mac) + valid verifier: MUST ALWAYS FAIL!
            {
                let dir = tempfile::tempdir().unwrap();
                seed_from(dir.path(), from, sid1);
                let next = build_next(from, to, sid1, sid2, None);
                let res = commit_move_file_transition(
                    dir.path(),
                    "main",
                    &next,
                    MoveWriteMode::MoveProtocol,
                    Some(&verifier),
                    timeout,
                );
                assert!(
                    res.is_err(),
                    "unsigned transition ({from:?} -> {to:?}) MUST ALWAYS fail, got {res:?}"
                );
            }

            // 3. Missing verifier (None): MUST ALWAYS FAIL in MoveProtocol mode!
            {
                let dir = tempfile::tempdir().unwrap();
                seed_from(dir.path(), from, sid1);
                let next = build_next(from, to, sid1, sid2, Some(GOOD_MAC));
                let res = commit_move_file_transition(
                    dir.path(),
                    "main",
                    &next,
                    MoveWriteMode::MoveProtocol,
                    None,
                    timeout,
                );
                assert!(
                    res.is_err(),
                    "MoveProtocol transition ({from:?} -> {to:?}) without verifier MUST ALWAYS fail, got {res:?}"
                );
            }
        }
    }
    assert_eq!(
        checked_pairs, 42,
        "all 7 x 6 = 42 state pairs must be covered"
    );
}

/// R7 Blocker #2: prepare retry on `copying` AND completed-retirement retry on `retired` MUST
/// both invoke the D240 observer durability barrier (`ensure_move_file_durable`) before acting or
/// returning success.
#[test]
fn retry_paths_establish_observer_durability_barrier() {
    const GOOD_MAC: &str = "hmac-sha256:barrier-good";
    let verifier: crate::MoveRecordVerifier = std::sync::Arc::new(|_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(GOOD_MAC) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad mac".to_owned()))
        }
    });
    let opts = StoreOptions {
        lock_timeout_ms: 500,
    };

    // 1. Prepare retry on existing `copying` target MUST call `ensure_move_file_durable`.
    let dir = tempfile::tempdir().unwrap();
    let sdir = dir.path().join("main");
    let sid = crate::prepare_embedded_move_target_with(
        &sdir,
        "main",
        "mv-r7-b2",
        opts,
        None,
        Some(&verifier),
        |sid| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-r7-b2",
                "space": "main",
                "from": { "backend": "pg1", "storeId": "pg-src" },
                "to": { "backend": "embedded", "storeId": sid },
                "state": "copying",
                "frozenAt": "2026-12-03T00:00:00.000Z",
                "mac": GOOD_MAC
            })
            .to_string())
        },
    )
    .unwrap();
    let before_prep_retry = crate::move_state::durability_barrier_calls();
    let retry_sid = crate::prepare_embedded_move_target_with(
        &sdir,
        "main",
        "mv-r7-b2",
        opts,
        None,
        Some(&verifier),
        |_| unreachable!("retry reuses existing storeId"),
    )
    .unwrap();
    assert_eq!(retry_sid, sid);
    assert!(
        crate::move_state::durability_barrier_calls() > before_prep_retry,
        "prepare retry on copying target MUST invoke ensure_move_file_durable (R7 #2)"
    );

    // 2. Completed-retirement retry on existing `retired` tombstone MUST call
    //    `ensure_move_file_durable` before returning Ok(()).
    let aborted_rec = serde_json::json!({
        "version": 1,
        "id": "mv-r7-b2",
        "space": "main",
        "from": { "backend": "pg1", "storeId": "pg-src" },
        "to": { "backend": "embedded", "storeId": sid },
        "state": "aborted",
        "frozenAt": "2026-12-03T00:00:00.000Z",
        "mac": GOOD_MAC
    })
    .to_string();
    let mark = umbel_store::RetiredMark {
        move_id: "mv-r7-b2".to_owned(),
        target_backend: "pg1".to_owned(),
        retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
        completed: false,
    };
    crate::retire_embedded_space_dir_with_record(
        &sdir,
        "main",
        mark.clone(),
        Some(&sid),
        true,
        Some(&aborted_rec),
        opts,
        None,
        Some(&verifier),
    )
    .unwrap();
    let before_retire_retry = crate::move_state::durability_barrier_calls();
    crate::retire_embedded_space_dir_with_record(
        &sdir,
        "main",
        mark,
        Some(&sid),
        true,
        Some(&aborted_rec),
        opts,
        None,
        Some(&verifier),
    )
    .unwrap();
    assert!(
        crate::move_state::durability_barrier_calls() > before_retire_retry,
        "completed-retirement retry MUST invoke ensure_move_file_durable (R7 #2)"
    );
}

/// R8 Blocker #2 (Astra #2 + Opus Imp #1): an already-open retained handle (e.g. an admin handle
/// opened on `verified` that never re-enters `recover_and_check_open`) MUST establish the D240
/// observer durability barrier (`ensure_move_file_durable`) under `move.lock` before first serving
/// an observed `switched` publication.
#[test]
fn retained_handle_establishes_durability_barrier_before_serving_switched() {
    use umbel_store::Expect;

    const GOOD_MAC: &str = "hmac-sha256:r8-b2-good";
    let verifier: crate::MoveRecordVerifier = std::sync::Arc::new(|_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(GOOD_MAC) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad mac".to_owned()))
        }
    });
    let opts = StoreOptions {
        lock_timeout_ms: 500,
    };
    let dir = tempfile::tempdir().unwrap();
    let backend = crate::EmbeddedBackend::new(dir.path(), opts)
        .with_move_record_verifier(std::sync::Arc::clone(&verifier));
    let sdir = backend.space_dir("main");
    let mk_rec = |state: &str, sid: &str| {
        serde_json::json!({
            "version": 1,
            "id": "mv-r8-b2",
            "space": "main",
            "from": { "backend": "pg1", "storeId": "pg-src" },
            "to": { "backend": "embedded", "storeId": sid },
            "state": state,
            "frozenAt": "2026-12-03T00:00:00.000Z",
            "mac": GOOD_MAC
        })
        .to_string()
    };

    let sid = crate::prepare_embedded_move_target_with(
        &sdir,
        "main",
        "mv-r8-b2",
        opts,
        None,
        Some(&verifier),
        |sid| Ok(mk_rec("copying", sid)),
    )
    .unwrap();
    crate::transition_embedded_move_record_cas(
        &sdir,
        "main",
        opts,
        "mv-r8-b2",
        &sid,
        &["copying"],
        &mk_rec("verified", &sid),
        None,
        Some(&verifier),
        |_| Ok(("mv-r8-b2".to_owned(), "copying".to_owned())),
    )
    .unwrap();

    // Retain an admin handle opened while `verified`.
    let retained = backend.open_space_for_move_admin(&sdir, "main").unwrap();

    // Switch to `switched` while the handle stays open.
    crate::transition_embedded_move_record_cas(
        &sdir,
        "main",
        opts,
        "mv-r8-b2",
        &sid,
        &["verified"],
        &mk_rec("switched", &sid),
        None,
        Some(&verifier),
        |_| Ok(("mv-r8-b2".to_owned(), "verified".to_owned())),
    )
    .unwrap();

    // Simulate the switch having been published by another process that crashed before dir sync:
    // clear this process's cached switched-barrier set and assert the retained handle's first
    // write invokes `ensure_move_file_durable` before committing!
    crate::move_state::clear_durable_switched_cache_for_test();
    let before_write = crate::move_state::durability_barrier_calls();
    let mut doc = umbel_store::conformance::samples::document(
        "notes/r8-b2",
        &["space"],
        "Switched write",
        "d-r8-b2",
    );
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    retained
        .handle
        .documents
        .put_document(doc, Expect::Any)
        .expect("retained handle write on switched target must succeed");
    let after_first = crate::move_state::durability_barrier_calls();
    assert!(
        after_first > before_write,
        "retained handle MUST establish observer durability barrier before first switched write (R8 #2)"
    );
    drop(retained);

    // Follow-up R8 #2: retire under move `mv-r8-b2-b`, then reuse move ID `mv-r8-b2` with a
    // brand-new target `storeId` (WITHOUT clearing the durability cache!). A retained handle on
    // the second `mv-r8-b2` target MUST still invoke `ensure_move_file_durable` because the cache
    // key includes the authenticated target `storeId`.
    let src_rec = serde_json::json!({
        "version": 1,
        "id": "mv-r8-b2-b",
        "space": "main",
        "from": { "backend": "embedded", "storeId": sid },
        "to": { "backend": "pg2", "storeId": "pg-dst" },
        "state": "switched",
        "frozenAt": "2026-12-03T00:00:00.000Z",
        "mac": GOOD_MAC
    })
    .to_string();
    crate::retire_embedded_space_dir_with_record(
        &sdir,
        "main",
        umbel_store::RetiredMark {
            move_id: "mv-r8-b2-b".to_owned(),
            target_backend: "pg2".to_owned(),
            retired_at: "2026-12-03T01:00:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        false,
        Some(&src_rec),
        opts,
        None,
        Some(&verifier),
    )
    .unwrap();

    let sid2 = crate::prepare_embedded_move_target_with(
        &sdir,
        "main",
        "mv-r8-b2",
        opts,
        None,
        Some(&verifier),
        |s| Ok(mk_rec("copying", s)),
    )
    .unwrap();
    assert_ne!(sid, sid2);
    crate::transition_embedded_move_record_cas(
        &sdir,
        "main",
        opts,
        "mv-r8-b2",
        &sid2,
        &["copying"],
        &mk_rec("verified", &sid2),
        None,
        Some(&verifier),
        |_| Ok(("mv-r8-b2".to_owned(), "copying".to_owned())),
    )
    .unwrap();
    let retained2 = backend.open_space_for_move_admin(&sdir, "main").unwrap();
    crate::transition_embedded_move_record_cas(
        &sdir,
        "main",
        opts,
        "mv-r8-b2",
        &sid2,
        &["verified"],
        &mk_rec("switched", &sid2),
        None,
        Some(&verifier),
        |_| Ok(("mv-r8-b2".to_owned(), "verified".to_owned())),
    )
    .unwrap();

    // Do NOT clear the durability cache! The fresh `sid2` MUST miss `(sdir, "mv-r8-b2", sid)`!
    let before_second_incarnation = crate::move_state::durability_barrier_calls();
    let mut doc2 = umbel_store::conformance::samples::document(
        "notes/r8-b2-second",
        &["space"],
        "Second incarnation write",
        "d-r8-b2-2",
    );
    doc2.space = "main".to_owned();
    doc2.envelope.space = "main".to_owned();
    retained2
        .handle
        .documents
        .put_document(doc2, Expect::Any)
        .expect("second incarnation retained write must succeed");
    assert!(
        crate::move_state::durability_barrier_calls() > before_second_incarnation,
        "reused move_id with fresh storeId MUST NOT hit stale durability cache entry (R8 #2)"
    );
}

/// A `meta` read waits out a held database lock for the caller's lock timeout, not a fixed 250 ms
/// that a writer's commit or checkpoint on a slow disk outlasts (#4479), and still answers `Busy`
/// once that timeout passes.
#[test]
fn a_meta_read_waits_for_the_callers_lock_timeout() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = dir.path().join(STORE_DIR);
    std::fs::create_dir_all(&store).expect("store dir");
    let holder = Connection::open(store.join(MEMORY_FILE)).expect("open");
    holder
        .execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('store_id', 's1');
             BEGIN EXCLUSIVE;",
        )
        .expect("hold the database lock");

    let short = read_db_meta_unlocked(
        dir.path(),
        MEMORY_FILE,
        Duration::from_millis(50),
        read_store_id,
    );
    assert!(matches!(short, Err(StoreError::Busy)), "{short:?}");

    let release = std::thread::spawn(move || {
        // Well past the former fixed 250 ms wait.
        std::thread::sleep(Duration::from_millis(2500));
        holder.execute_batch("COMMIT").expect("release");
    });
    let long = read_db_meta_unlocked(
        dir.path(),
        MEMORY_FILE,
        Duration::from_secs(30),
        read_store_id,
    );
    release.join().expect("holder thread");
    assert_eq!(
        long.expect("waits out the lock"),
        Some(Some("s1".to_owned()))
    );
}

/// A lock timeout past SQLite's `i32` milliseconds is bounded, not passed on to panic in rusqlite
/// (a direct caller's `StoreOptions` is not capped by the workspace config's parser).
#[test]
fn a_meta_read_bounds_an_oversized_lock_timeout() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = dir.path().join(STORE_DIR);
    std::fs::create_dir_all(&store).expect("store dir");
    Connection::open(store.join(MEMORY_FILE))
        .expect("open")
        .execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('store_id', 's1');",
        )
        .expect("meta");
    let read = read_db_meta_unlocked(dir.path(), MEMORY_FILE, Duration::MAX, read_store_id);
    assert_eq!(read.expect("reads"), Some(Some("s1".to_owned())));
}

/// A retained handle on a switched target whose `store.sqlite3` lost its `meta` table is retired,
/// even though `move.json` still names its store: the identity check reads the database, never
/// `move.json`, whichever connection it reads through (#4520).
#[test]
fn a_switched_target_without_its_meta_retires_a_retained_handle() {
    use umbel_store::Expect;

    const GOOD_MAC: &str = "hmac-sha256:meta-gone";
    let verifier: crate::MoveRecordVerifier = std::sync::Arc::new(|_space, _sid, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(GOOD_MAC) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad mac".to_owned()))
        }
    });
    let opts = StoreOptions {
        lock_timeout_ms: 500,
    };
    let dir = tempfile::tempdir().unwrap();
    let backend = crate::EmbeddedBackend::new(dir.path(), opts)
        .with_move_record_verifier(std::sync::Arc::clone(&verifier));
    let sdir = backend.space_dir("main");
    let mk_rec = |state: &str, sid: &str| {
        serde_json::json!({
            "version": 1,
            "id": "mv-meta-gone",
            "space": "main",
            "from": { "backend": "pg1", "storeId": "pg-src" },
            "to": { "backend": "embedded", "storeId": sid },
            "state": state,
            "frozenAt": "2026-12-07T00:00:00.000Z",
            "mac": GOOD_MAC
        })
        .to_string()
    };
    let sid = crate::prepare_embedded_move_target_with(
        &sdir,
        "main",
        "mv-meta-gone",
        opts,
        None,
        Some(&verifier),
        |sid| Ok(mk_rec("copying", sid)),
    )
    .unwrap();
    for (from, to) in [("copying", "verified"), ("verified", "switched")] {
        crate::transition_embedded_move_record_cas(
            &sdir,
            "main",
            opts,
            "mv-meta-gone",
            &sid,
            &[from],
            &mk_rec(to, &sid),
            None,
            Some(&verifier),
            |_| Ok(("mv-meta-gone".to_owned(), from.to_owned())),
        )
        .unwrap();
    }
    let retained = backend.open_space_for_move_admin(&sdir, "main").unwrap();
    let write = |id: &str| {
        let mut doc =
            umbel_store::conformance::samples::document(id, &["space"], "A note", "d-meta-gone");
        doc.space = "main".to_owned();
        doc.envelope.space = "main".to_owned();
        retained.handle.documents.put_document(doc, Expect::Any)
    };
    write("notes/before").expect("the retained handle writes while its meta stands");

    let other = Connection::open(sdir.join(STORE_DIR).join(DATABASE_FILE)).unwrap();
    other.execute_batch("DROP TABLE meta").unwrap();
    drop(other);
    let refused = write("notes/after");
    assert!(
        matches!(refused, Err(StoreError::Retired { .. })),
        "a store without its meta must retire the retained handle: {refused:?}"
    );
}

/// A read of `meta` by path borrows only a connection that waits as long as its caller would, so
/// a short lock timeout holds beside a pool with a long one (#4520).
#[test]
fn a_borrowed_meta_read_keeps_the_callers_lock_timeout() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = dir.path().join(STORE_DIR);
    std::fs::create_dir_all(&store).expect("store dir");
    let path = store.join(MEMORY_FILE);
    let holder = Connection::open(&path).expect("open");
    holder
        .execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('store_id', 's1');",
        )
        .expect("meta");
    let idle = crate::idle::Idle::for_file(dir.path(), MEMORY_FILE, 2, Duration::from_secs(30));
    let lender = idle
        .connect(&path, || Connection::open(&path))
        .expect("open");
    crate::busy::set_busy_timeout(&lender, Duration::from_secs(30)).expect("timeout");
    // A lender for the file at the path in every way but its timeout.
    assert_eq!(
        crate::idle::is_file_at(&path, idle.file()),
        crate::idle::OPEN_FILES_STAY
    );
    idle.put(lender);
    holder
        .execute_batch("BEGIN EXCLUSIVE;")
        .expect("hold the database lock");
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        holder.execute_batch("COMMIT").expect("release");
    });

    let started = std::time::Instant::now();
    let short = read_db_meta_unlocked(
        dir.path(),
        MEMORY_FILE,
        Duration::from_millis(50),
        read_store_id,
    );
    let waited = started.elapsed();
    release.join().expect("holder thread");
    assert!(matches!(short, Err(StoreError::Busy)), "{short:?}");
    assert!(waited < Duration::from_secs(2), "waited {waited:?}");
    drop(idle);
}

#[cfg(windows)]
fn dir_link(to: &std::path::Path, at: &std::path::Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(to, at)
}
#[cfg(unix)]
fn dir_link(to: &std::path::Path, at: &std::path::Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(to, at)
}
#[cfg(windows)]
fn dir_unlink(at: &std::path::Path) -> std::io::Result<()> {
    std::fs::remove_dir(at)
}
#[cfg(unix)]
fn dir_unlink(at: &std::path::Path) -> std::io::Result<()> {
    std::fs::remove_file(at)
}

/// How a space's path comes to name another store while a handle holds the first open (#4520).
#[derive(Clone, Copy, Debug)]
enum Swap {
    /// `store/` is a link, pointed at another store.
    StoreLink,
    /// `store/` is a link, replaced by a plain directory holding another store.
    StoreLinkForDirectory,
    /// The space directory is a link, pointed at another space.
    SpaceLink,
}

/// Whether a handle to a space opened through a link refuses its next document read (rule 2)
/// and its next memory read (rule 3) once `swap` has made the path name another store's files;
/// `None` where this account cannot make a link.
fn refused_after(swap: Swap) -> Option<(bool, bool)> {
    use umbel_store::Expect;
    use umbel_store::conformance::samples;
    use umbel_store::memory::{AsOf, ReadFlags};

    let remember = |space: &crate::backend::EmbeddedSpace, text: &str| {
        let entry = samples::memory_entry(1, "human:ada", &["space"], text, "tr-link");
        let batch = samples::memory_batch(samples::MEMORY_AT, vec![entry]);
        space
            .handle
            .memory
            .write(batch)
            .expect("the handle writes its memory");
    };

    let opts = StoreOptions {
        lock_timeout_ms: 500,
    };
    let root = tempfile::tempdir().unwrap();
    // Another store and memory, with their own ids, opened once and closed.
    let other = crate::EmbeddedBackend::new(root.path().join("other"), opts);
    let other_dir = other.space_dir("main");
    let opened = other.open_space_concrete("main").unwrap();
    remember(&opened, "Another memory");
    drop(opened);
    crate::idle::close_space(&other_dir);

    let first = root.path().join("first");
    std::fs::create_dir_all(&first).unwrap();
    let backend = crate::EmbeddedBackend::new(root.path().join("spaces"), opts);
    let sdir = backend.space_dir("main");
    let store = sdir.join(STORE_DIR);
    let link = if matches!(swap, Swap::SpaceLink) {
        std::fs::create_dir_all(sdir.parent().unwrap()).unwrap();
        sdir.clone()
    } else {
        std::fs::create_dir_all(&sdir).unwrap();
        store.clone()
    };
    if dir_link(&first, &link).is_err() {
        eprintln!("skipped: this account cannot make a directory link");
        return None;
    }
    let space = backend.open_space_concrete("main").unwrap();
    let mut doc =
        umbel_store::conformance::samples::document("notes/before", &["space"], "A note", "d-link");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    space
        .handle
        .documents
        .put_document(doc, Expect::Any)
        .expect("the handle writes through its own store");
    remember(&space, "A memory");

    dir_unlink(&link).unwrap();
    match swap {
        Swap::StoreLink => dir_link(&other_dir.join(STORE_DIR), &store).unwrap(),
        Swap::StoreLinkForDirectory => {
            std::fs::rename(other_dir.join(STORE_DIR), &store).unwrap();
        }
        Swap::SpaceLink => dir_link(&other_dir, &sdir).unwrap(),
    }
    let read = space
        .handle
        .documents
        .get_document("notes/before", &umbel_store::ReaderFilter::derivation());
    let reader = umbel_store::ReaderFilter::tokens(["space"]).unwrap();
    let at = samples::MEMORY_AT;
    let id = samples::memory_id(1);
    let memory = space
        .handle
        .memory
        .get(&id, AsOf::at(at), ReadFlags::at(at), &reader);
    // Retired, or an error reading the other store by path: never served from the first.
    eprintln!("{swap:?}: {read:?}; {memory:?}");
    Some((read.is_err(), memory.is_err()))
}

/// A `store/` link pointed at another store while the first stays open: the handle is refused,
/// not served from the first store (#4520).
#[test]
fn a_store_link_pointed_elsewhere_refuses_a_retained_handle() {
    assert_eq!(
        refused_after(Swap::StoreLink).unwrap_or((true, true)),
        (true, true)
    );
}

/// A `store/` link replaced by a plain directory holding another store: the path names another
/// file, though no link is left on it to see (#4520).
#[test]
fn a_store_link_swapped_for_a_directory_refuses_a_retained_handle() {
    assert_eq!(
        refused_after(Swap::StoreLinkForDirectory).unwrap_or((true, true)),
        (true, true)
    );
}

/// A link above `store/`, at the space directory, pointed at another space (#4520).
#[test]
fn a_space_link_pointed_elsewhere_refuses_a_retained_handle() {
    assert_eq!(
        refused_after(Swap::SpaceLink).unwrap_or((true, true)),
        (true, true)
    );
}
