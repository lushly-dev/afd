use super::*;

#[test]
fn each_file_under_state_has_its_kind_or_is_left_out() {
    for (path, kind) in [
        ("journal.jsonl", Some("journal")),
        ("projection.pending", Some("pending")),
        ("spaces/main/events.jsonl", Some("events")),
        ("spaces/main/cursors/abc.json", Some("cursors")),
        ("shared/person.sqlite3", Some("shared")),
        ("usage/usage.sqlite3", Some("usage")),
        ("spaces/main/records/eval.json", Some("state")),
        ("spaces/main/move.json", Some("state")),
        ("spaces/main/frozen.json", Some("state")),
        ("spaces/main/move.lock", None),
        ("spaces/main/handle.lock", None),
        ("lock", None),
        ("keys/http.token", None),
        ("spaces/main/events.idx", None),
        ("spaces/main/events.vis.sqlite3", None),
        ("spaces/main/store/store.sqlite3", None),
        ("spaces/main/store/memory.keys", None),
        ("spaces/main/index/v2/meta.json", None),
        ("shared/person.sqlite3-wal", None),
        ("shared/person.sqlite3.v1.pre-migration", None),
        (".restore-staging/0", None),
    ] {
        assert_eq!(kind_of(Path::new(path)), kind, "{path}");
    }
}

#[test]
fn workspace_backup_refuses_transitioning_move_json_with_retryable_space_moving() {
    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
    )
    .expect("write umbel.toml");
    let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
    let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
    let space_dir = ws
        .layout()
        .space_state_dir(&SpaceId::parse("main").unwrap());
    fs::create_dir_all(&space_dir).expect("mkdir space");
    fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "state": "copying",
            "moveId": "mv-bk-1",
            "storeId": "mv:mv-bk-1:aaaa",
            "moveRecord": "{}"
        }))
        .unwrap(),
    )
    .expect("write copying move.json");

    let err = backup(
        &ws,
        &stores,
        "backups/b1",
        "2026-12-01T00:00:00.000Z",
        false,
    )
    .expect_err("workspace-backup must refuse transitioning move.json");
    assert_eq!(err.code, codes::SPACE_MOVING);
    assert_eq!(err.retryable, Some(true));
    assert!(!dir.path().join("backups/b1").exists());
}

#[test]
fn workspace_backup_copies_retired_move_json_without_opening_store() {
    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
    )
    .expect("write umbel.toml");
    let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
    let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
    let space_dir = ws
        .layout()
        .space_state_dir(&SpaceId::parse("main").unwrap());
    fs::create_dir_all(&space_dir).expect("mkdir space");
    fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "state": "retired",
            "moveId": "mv-bk-2",
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T00:01:00.000Z",
            "aborted": false
        }))
        .unwrap(),
    )
    .expect("write retired move.json");

    let res = backup(
        &ws,
        &stores,
        "backups/b2",
        "2026-12-01T00:02:00.000Z",
        false,
    )
    .expect("workspace-backup must copy retired move.json cleanly");
    assert!(
        dir.path()
            .join("backups/b2/state/spaces/main/move.json")
            .is_file()
    );
    assert_eq!(res["spaces"], json!([]));
}

#[test]
fn workspace_backup_and_restore_refuse_shared_deployment_with_no_spaces_before_touching_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
    )
    .expect("write umbel.toml");
    let mut ws = Workspace::open(dir.path()).expect("open ws");
    ws.config_mut().backends.instances = crate::workspace::Instances::Shared;
    ws.config_mut().spaces.clear();
    ws.config_mut().backends.space_backends.clear();
    let ws = Arc::new(ws);
    let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
    let state_dir = ws.layout().state_dir();
    if state_dir.exists() {
        fs::remove_dir_all(&state_dir).expect("remove initial state dir");
    }
    assert!(!state_dir.exists());

    let bak_err = backup(
        &ws,
        &stores,
        "backups/sh1",
        "2026-12-14T00:00:00.000Z",
        false,
    )
    .expect_err("shared workspace-backup must be refused");
    assert_eq!(bak_err.code, afd::error_codes::VALIDATION_ERROR);
    assert!(
        bak_err.message.contains("shared")
            && bak_err
                .suggestion
                .as_deref()
                .unwrap_or("")
                .contains("store backup"),
        "{bak_err:?}"
    );
    assert!(
        !state_dir.exists(),
        "refused shared workspace-backup must not touch state/"
    );

    let res_err = restore(&ws, &stores, "backups/sh1", 0, None)
        .expect_err("shared workspace-restore must be refused");
    assert_eq!(res_err.code, afd::error_codes::VALIDATION_ERROR);
    assert!(
        res_err.message.contains("shared")
            && res_err
                .suggestion
                .as_deref()
                .unwrap_or("")
                .contains("store restore"),
        "{res_err:?}"
    );
    assert!(
        !state_dir.exists(),
        "refused shared workspace-restore must not touch state/"
    );
}

#[test]
fn restore_checks_three_spaces_with_one_journal_read() {
    use crate::commands::store_check::JOURNAL_READS;
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("umbel.toml"),
        "config_version = 10\ndefault_space = \"one\"\n[spaces.one]\n[spaces.two]\n[spaces.three]\n").unwrap();
    let ws = Arc::new(Workspace::open(dir.path()).unwrap());
    let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
    for name in ["one", "two", "three"] {
        let opened = stores.space(name).unwrap();
        for (index, trace) in ["zulu", "present", "alpha", "zulu"].iter().enumerate() {
            let mut env = umbel_store::conformance::samples::envelope(
                &["space"],
                trace,
                "2026-11-02T10:15:00.000Z",
            );
            env.space = name.to_owned();
            opened
                .documents
                .put_record(
                    "notes",
                    "note",
                    &format!("note-{index}"),
                    json!({"index": index}),
                    env,
                    umbel_store::Expect::Absent,
                )
                .unwrap();
        }
    }
    let entry = json!({
        "seq": 1, "traceId": "present", "timestamp": "2026-11-02T10:15:00.000Z",
        "command": "note-add", "input": {}, "contextDigest": {"hash": "sha256:00", "interface": "agent"},
        "result": {"success": true, "data": {}}, "durationMs": 1
    });
    fs::write(ws.layout().journal_file(), format!("{entry}\n")).unwrap();
    backup(&ws, &stores, "backup", "2026-12-01T00:00:00.000Z", false).unwrap();
    drop(stores);
    fs::rename(dir.path().join("state"), dir.path().join("original")).unwrap();
    let ws = Arc::new(Workspace::open(dir.path()).unwrap());
    let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
    JOURNAL_READS.set(0);
    let restored = restore(&ws, &stores, "backup", 1_800_000_000_000, None).unwrap();
    let spaces = restored["spaces"].as_array().unwrap();
    assert_eq!(spaces.len(), 3);
    assert!(spaces.iter().all(|s| s["healthy"] == true));
    for space in spaces {
        let journal = space["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "store.journal")
            .unwrap();
        assert_eq!(journal["status"], "warn");
        assert!(
            journal["message"]
                .as_str()
                .unwrap()
                .contains("zulu, alpha)"),
            "{journal}"
        );
    }
    assert_eq!(JOURNAL_READS.get(), 1);
}
