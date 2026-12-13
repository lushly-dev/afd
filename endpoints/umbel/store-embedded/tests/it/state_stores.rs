//! Integration tests for the embedded `umbel_store::state` implementations the host uses.

use serde_json::{Map, json};
use tempfile::tempdir;
use umbel_store::ActorKind;
use umbel_store::state::{
    Admission, DecidedPage, DecisionStatus, LimitStore, LoginStart, NewDecision, NewListLogin,
    NewLogin, NonceStore, PageAction, PageChoice, PersonActorRef, PersonChainEntry,
    PersonDecisionFor, PersonStore, Readable, RenderPage, RenderedPage, StateError, UsageQuery,
    UsageStore, VerifiedLogin,
};
use umbel_store_embedded::state::{
    SqliteLimits, SqliteNonces, SqlitePerson, SqliteTasks, SqliteUsage,
};

#[test]
fn nonces_single_use_and_expiry() {
    let dir = tempdir().unwrap();
    let nonces = SqliteNonces::new(&dir.path().join("nonces.sqlite3"), 1_000);

    assert!(nonces.consume("afd:n-1", 10_000, 1_000).unwrap());
    assert!(!nonces.consume("afd:n-1", 10_000, 2_000).unwrap());
    assert!(!nonces.consume("", 10_000, 2_000).unwrap());
    assert!(nonces.consume("afd:n-2", 10_000, 11_000).unwrap());
}

#[test]
fn limits_sliding_window_batch_and_bytes() {
    let dir = tempdir().unwrap();
    let limits = SqliteLimits::open(&dir.path().join("limits.sqlite3"), 1_000).unwrap();

    assert_eq!(limits.hit("k1", 2, 1_000, 100).unwrap(), Admission::Allowed);
    assert_eq!(limits.hit("k1", 2, 1_000, 200).unwrap(), Admission::Allowed);
    assert!(matches!(
        limits.hit("k1", 2, 1_000, 300).unwrap(),
        Admission::Refused {
            retry_after_ms: 800
        }
    ));

    let batch = limits.hit_all(&[("k2", 100), ("k2", 150), ("k2", 200)], 2, 1_000);
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[0].as_ref().unwrap(), &Admission::Allowed);
    assert_eq!(batch[1].as_ref().unwrap(), &Admission::Allowed);
    assert!(matches!(batch[2], Ok(Admission::Refused { .. })));

    assert_eq!(
        limits.bytes_admit("b1", 100, 1_000, 500).unwrap(),
        Admission::Allowed
    );
    limits.bytes_add("b1", 100, 1_000, 500).unwrap();
    assert!(matches!(
        limits.bytes_admit("b1", 100, 1_000, 600).unwrap(),
        Admission::Refused { .. }
    ));
}

#[test]
fn person_store_hosted_and_local_lifecycle() {
    let dir = tempdir().unwrap();
    let store = SqlitePerson::new(&dir.path().join("person.sqlite3"), 1_000);

    let hosted = NewDecision {
        id: "dec-1".into(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".into()),
                on_behalf_of: Some("corp/ada".into()),
            },
            client_id: Some("cli-1".into()),
            issuer: Some("okta".into()),
            namespace: "corp".into(),
            subject: "ada".into(),
        },
        command: "doc-delete".into(),
        input_digest: "sha256:abc".into(),
        properties: Map::new(),
        spaces: vec!["main".into()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".into(),
        }],
        trace_id: Some("tr-1".into()),
        created_ms: 1_000,
        expires_ms: 601_000,
        binding: Some("mac-1".into()),
    };
    store.create(&hosted, 1_000).unwrap();
    assert!(matches!(
        store.create(&hosted, 1_000),
        Err(StateError::Conflict(_))
    ));

    let fetched = store.decision("dec-1").unwrap().unwrap();
    assert_eq!(fetched.for_.actor.on_behalf_of.as_deref(), Some("corp/ada"));
    assert_eq!(store.pending_for("corp", "ada", 2_000).unwrap().len(), 1);
    assert_eq!(store.for_call("doc-delete", "sha256:abc").unwrap().len(), 1);

    let login = NewLogin {
        id: "log-1".into(),
        decision: "dec-1".into(),
        verifier: "pkce-v".into(),
        nonce: "nonce-1".into(),
        browser_hash: "deadbeef".into(),
        created_ms: 2_000,
        expires_ms: 602_000,
    };
    assert_eq!(
        store.start_login(&login, 2_000).unwrap(),
        LoginStart::Started
    );
    assert!(
        store
            .take_login("log-1", "wronghash", 2_500)
            .unwrap()
            .is_none()
    );
    let taken = store
        .take_login("log-1", "deadbeef", 2_500)
        .unwrap()
        .unwrap();
    assert_eq!(taken.verifier, "pkce-v");
    assert!(
        store
            .take_login("log-1", "deadbeef", 2_600)
            .unwrap()
            .is_none()
    );

    assert!(
        store
            .finish_login(
                "log-1",
                Some(&VerifiedLogin {
                    auth_time_ms: 2_400,
                    acr: "mfa".into(),
                    level: "verified".into(),
                    evidence: None,
                    preview_hash: "sha256:p1".into(),
                    preview_ok: true,
                })
            )
            .unwrap()
    );
    assert!(
        store
            .verified_login("dec-1", "log-1", "deadbeef", 3_000)
            .unwrap()
    );

    let rendered = store
        .render(
            &RenderPage {
                decision: "dec-1".into(),
                login: "log-1".into(),
                page: 1,
                pages: 1,
                hash: "sha256:p1".into(),
                items: vec!["i-1".into(), "i-2".into()],
                ttl_ms: 600_000,
            },
            3_000,
        )
        .unwrap();
    assert!(matches!(rendered, RenderedPage::Recorded(_)));

    // Local decide refuses hosted decision.
    let choice = PageChoice {
        page: 1,
        action: PageAction::Approve,
        checked: vec![0],
        hash: "sha256:p1".into(),
        max_age_ms: 600_000,
    };
    assert!(matches!(
        store.decide_local("dec-1", &choice, 3_500).unwrap(),
        DecidedPage::Refused
    ));

    // Hosted decide approves and excludes unchecked item "i-2".
    let decided = store
        .decide("dec-1", "log-1", "deadbeef", &choice, 3_500)
        .unwrap();
    match decided {
        DecidedPage::Recorded(d) => {
            assert_eq!(d.status, DecisionStatus::Approved);
            assert_eq!(d.excluded, vec!["i-2"]);
        }
        other => panic!("expected Recorded, got {other:?}"),
    }

    // List login starts cleanly.
    assert_eq!(
        store
            .start_list_login(
                &NewListLogin {
                    id: "list-1".into(),
                    namespace: "corp".into(),
                    verifier: "v".into(),
                    nonce: "n".into(),
                    browser_hash: "abcd".into(),
                    created_ms: 4_000,
                    expires_ms: 604_000,
                },
                4_000
            )
            .unwrap(),
        LoginStart::Started
    );
}

#[test]
fn usage_store_lazy_read_append_list_creation_and_purge() {
    let dir = tempdir().unwrap();
    let state = dir.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let usage = SqliteUsage::new(&state.join("usage/usage.sqlite3"), 1_000);

    let all_q = UsageQuery {
        readable: Readable::All,
        principal: None,
        since_ms: None,
        until_ms: None,
        before: None,
        limit: 10,
        keep_from_ms: 0,
    };
    assert!(usage.list(&all_q).unwrap().rows.is_empty());
    assert!(!state.join("usage").exists());

    let t0 = "2026-11-29T10:00:00.000Z";
    let t0_ms = 1_795_946_400_000;
    let rec = json!({
        "id": "u-1",
        "at": t0,
        "principal": "human:ada",
        "actor": "human:ada",
        "method": "tools/call",
        "task": "task-1",
        "command": "sources-sync",
        "space": "main"
    });
    usage.append(&[rec], 2, t0_ms, 0).unwrap();
    assert_eq!(usage.list(&all_q).unwrap().rows.len(), 1);
    assert_eq!(usage.dropped(0).unwrap(), 2);
    assert_eq!(
        usage.creation("task-1", "human:ada", "human:ada").unwrap(),
        Some((Some("sources-sync".into()), Some("main".into())))
    );
    assert_eq!(usage.purge(t0_ms + 120_000).unwrap(), 2);
}

#[test]
fn v0_sqlite_databases_with_unrelated_user_tables_refuse_empty_export() {
    let dir = tempdir().unwrap();

    // 1. A genuinely empty user_version=0 SQLite file (zero user objects) exports as empty.
    let empty_db = dir.path().join("empty.sqlite3");
    {
        let conn = rusqlite::Connection::open(&empty_db).unwrap();
        // Force file creation with user_version = 0 and no user tables.
        conn.execute_batch("PRAGMA user_version = 0;").unwrap();
    }
    assert!(
        SqliteNonces::new(&empty_db, 1_000)
            .export_all()
            .unwrap()
            .is_empty()
    );
    let (hits, bytes) = SqliteLimits::export_all_from_path(&empty_db, 1_000).unwrap();
    assert!(hits.is_empty() && bytes.is_empty());
    let (decs, logins) = SqlitePerson::new(&empty_db, 1_000).export_all().unwrap();
    assert!(decs.is_empty() && logins.is_empty());
    assert!(
        SqliteTasks::new(&empty_db, 1_000)
            .export_all()
            .unwrap()
            .is_empty()
    );
    let (rows, dropped) = SqliteUsage::new(&empty_db, 1_000).export_all().unwrap();
    assert!(rows.is_empty() && dropped.is_empty());

    // 2. A user_version=0 SQLite file containing an unrelated user table — including one named
    //    `sqliteData` that would slip past a wildcard `LIKE 'sqlite_%'` — MUST fail closed with
    //    `StateError::Corrupt` on all 5 exporters instead of silently exporting empty!
    let stray_db = dir.path().join("stray.sqlite3");
    {
        let conn = rusqlite::Connection::open(&stray_db).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 0; CREATE TABLE sqliteData(x INTEGER); INSERT INTO sqliteData VALUES (42);",
        )
        .unwrap();
    }
    assert!(
        matches!(
            SqliteNonces::new(&stray_db, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqliteNonces must refuse v0 DB containing unrelated user table"
    );
    assert!(
        matches!(
            SqliteLimits::export_all_from_path(&stray_db, 1_000),
            Err(StateError::Corrupt { .. })
        ),
        "SqliteLimits must refuse v0 DB containing unrelated user table"
    );
    assert!(
        matches!(
            SqlitePerson::new(&stray_db, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqlitePerson must refuse v0 DB containing unrelated user table"
    );
    assert!(
        matches!(
            SqliteTasks::new(&stray_db, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqliteTasks must refuse v0 DB containing unrelated user table"
    );
    assert!(
        matches!(
            SqliteUsage::new(&stray_db, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqliteUsage must refuse v0 DB containing unrelated user table"
    );

    // 3. Astra #6: `SqliteTasks::export_all` MUST refuse a v1/v2 DB with unrelated user tables,
    //    AND MUST preserve readable `tasks4` rows even if an older host stamped `user_version = 2`!
    let v2_stray = dir.path().join("tasks_v2_stray.sqlite3");
    {
        let conn = rusqlite::Connection::open(&v2_stray).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 2; CREATE TABLE other_data(k TEXT); INSERT INTO other_data VALUES ('keep');",
        )
        .unwrap();
    }
    assert!(
        matches!(
            SqliteTasks::new(&v2_stray, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqliteTasks must refuse v1/v2 DB with unrecognized user tables"
    );

    let mixed_v2 = dir.path().join("tasks_mixed_v2.sqlite3");
    {
        use umbel_store::state::{TaskLease, TaskLimits, TaskRecord, TaskStatus, TaskStore};
        let tasks = SqliteTasks::new(&mixed_v2, 1_000);
        tasks
            .create(
                &TaskRecord {
                    id: "t-mixed-1".into(),
                    owner_digest: "owner-1".into(),
                    owner: json!({"effectivePrincipal": "human:ada"}),
                    command: "sources-sync".into(),
                    space: "main".into(),
                    readers: vec!["reader:space".into()],
                    mutation: false,
                    status: TaskStatus::Working,
                    status_message: None,
                    created_ms: 1_000,
                    updated_ms: 1_000,
                    ttl_ms: 60_000,
                    expires_ms: 61_000,
                    poll_interval_ms: 500,
                    cancel_requested: false,
                    lease: Some(TaskLease {
                        process: "p1".into(),
                        until_ms: 10_000,
                    }),
                    result: None,
                    error: None,
                    input: umbel_store::state::TaskInput::default(),
                },
                TaskLimits {
                    max_per_owner: 10,
                    max_total: 100,
                },
                &|| 1_000,
            )
            .unwrap();
        // Simulate an older host rewinding `user_version` to 2 while `tasks4` stays intact.
        let conn = rusqlite::Connection::open(&mixed_v2).unwrap();
        conn.execute_batch("PRAGMA user_version = 2;").unwrap();
    }
    let exported_mixed = SqliteTasks::new(&mixed_v2, 1_000)
        .export_all()
        .expect("mixed-version v2 DB with intact tasks4 must export rows");
    assert_eq!(exported_mixed.len(), 1);
    assert_eq!(exported_mixed[0].id, "t-mixed-1");

    // 4. Astra #7: `SqlitePerson::export_all` MUST fail closed with `StateError::Corrupt` on
    //    malformed decision JSON (`properties`/`spaces`/`chain`) OR unknown login status!
    let corrupt_person = dir.path().join("person_corrupt.sqlite3");
    {
        let store = SqlitePerson::new(&corrupt_person, 1_000);
        let d = NewDecision {
            id: "dec-corrupt".into(),
            for_: PersonDecisionFor {
                actor: PersonActorRef {
                    kind: ActorKind::Human,
                    id: Some("ada".into()),
                    on_behalf_of: None,
                },
                client_id: None,
                issuer: Some("corp".into()),
                namespace: "corp".into(),
                subject: "ada".into(),
            },
            command: "docs-delete".into(),
            input_digest: "sha256:00".into(),
            properties: Map::new(),
            spaces: vec!["main".into()],
            chain: vec![PersonChainEntry {
                kind: ActorKind::Service,
                id: "corp/gw".into(),
            }],
            trace_id: None,
            created_ms: 1_000,
            expires_ms: 61_000,
            binding: None,
        };
        store.create(&d, 1_000).unwrap();
        let conn = rusqlite::Connection::open(&corrupt_person).unwrap();
        conn.execute(
            "UPDATE decisions SET properties = '{not-valid-json' WHERE id = 'dec-corrupt'",
            [],
        )
        .unwrap();
    }
    assert!(
        matches!(
            SqlitePerson::new(&corrupt_person, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqlitePerson::export_all must fail closed on corrupt decision properties JSON"
    );

    let corrupt_login = dir.path().join("person_corrupt_login.sqlite3");
    {
        let store = SqlitePerson::new(&corrupt_login, 1_000);
        store
            .start_list_login(
                &NewListLogin {
                    id: "login-bad-status".into(),
                    namespace: "corp".into(),
                    verifier: "v".into(),
                    nonce: "n".into(),
                    browser_hash: "abcd".into(),
                    created_ms: 1_000,
                    expires_ms: 61_000,
                },
                1_000,
            )
            .unwrap();
        let conn = rusqlite::Connection::open(&corrupt_login).unwrap();
        conn.execute(
            "UPDATE logins SET status = 'mystery_status' WHERE id = 'login-bad-status'",
            [],
        )
        .unwrap();
    }
    assert!(
        matches!(
            SqlitePerson::new(&corrupt_login, 1_000).export_all(),
            Err(StateError::Corrupt { .. })
        ),
        "SqlitePerson::export_all must fail closed on unknown login status"
    );
}

/// `SqlitePerson::export_all` reads every schema version the store migrates from, and carries a
/// version 4 row's `level` and `evidence` (step U3), held to the rule the live readers apply.
#[test]
fn person_export_carries_level_and_evidence_across_versions() {
    let dir = tempdir().unwrap();
    let new_decision = |id: &str| NewDecision {
        id: id.into(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Human,
                id: Some("ada".into()),
                on_behalf_of: None,
            },
            client_id: None,
            issuer: Some("corp".into()),
            namespace: "corp".into(),
            subject: "ada".into(),
        },
        command: "docs-delete".into(),
        input_digest: "sha256:00".into(),
        properties: Map::new(),
        spaces: vec!["main".into()],
        chain: Vec::new(),
        trace_id: None,
        created_ms: 1_000,
        expires_ms: 61_000,
        binding: None,
    };
    let new_login = |id: &str| NewListLogin {
        id: id.into(),
        namespace: "corp".into(),
        verifier: "v".into(),
        nonce: "n".into(),
        browser_hash: "abcd".into(),
        created_ms: 1_000,
        expires_ms: 61_000,
    };
    let evidence = json!({"rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"]});

    // Version 4: a declared decision and login export their level and evidence.
    let v4 = dir.path().join("person_v4.sqlite3");
    {
        let store = SqlitePerson::new(&v4, 1_000);
        store.create(&new_decision("dec-declared"), 1_000).unwrap();
        store
            .start_list_login(&new_login("login-declared"), 1_000)
            .unwrap();
        let conn = rusqlite::Connection::open(&v4).unwrap();
        for table in ["decisions", "logins"] {
            conn.execute(
                &format!("UPDATE {table} SET level = 'declared', evidence = ?1"),
                [evidence.to_string()],
            )
            .unwrap();
        }
    }
    let (decisions, logins) = SqlitePerson::new(&v4, 1_000).export_all().unwrap();
    assert_eq!(decisions[0].level.as_deref(), Some("declared"));
    assert_eq!(
        decisions[0].evidence.as_ref().map(|e| e.rule.as_str()),
        Some("entra-passkey")
    );
    assert_eq!(logins[0].level.as_deref(), Some("declared"));
    assert_eq!(
        logins[0].evidence.as_ref().map(|e| e.amr.clone()),
        Some(vec!["fido".to_owned(), "mfa".to_owned()])
    );

    // A level that disagrees with its evidence fails closed, on a decision and on a login.
    for (table, column) in [("decisions", "level"), ("logins", "evidence")] {
        let bad = dir.path().join(format!("person_bad_{table}.sqlite3"));
        std::fs::copy(&v4, &bad).unwrap();
        let conn = rusqlite::Connection::open(&bad).unwrap();
        let value = if column == "level" { "verified" } else { "{}" };
        conn.execute(&format!("UPDATE {table} SET {column} = ?1"), [value])
            .unwrap();
        drop(conn);
        assert!(
            matches!(
                SqlitePerson::new(&bad, 1_000).export_all(),
                Err(StateError::Corrupt { .. })
            ),
            "a {table} row whose {column} disagrees must fail closed"
        );
    }

    // Version 3, before step U3: no level or evidence columns, so none is exported.
    let v3 = dir.path().join("person_v3.sqlite3");
    {
        let store = SqlitePerson::new(&v3, 1_000);
        store.create(&new_decision("dec-v3"), 1_000).unwrap();
        store
            .start_list_login(&new_login("login-v3"), 1_000)
            .unwrap();
        let conn = rusqlite::Connection::open(&v3).unwrap();
        conn.execute_batch(
            "ALTER TABLE decisions DROP COLUMN level;
             ALTER TABLE decisions DROP COLUMN evidence;
             ALTER TABLE logins DROP COLUMN level;
             ALTER TABLE logins DROP COLUMN evidence;
             PRAGMA user_version = 3;",
        )
        .unwrap();
    }
    let (decisions, logins) = SqlitePerson::new(&v3, 1_000).export_all().unwrap();
    assert_eq!(decisions.len(), 1);
    assert_eq!(decisions[0].level, None);
    assert_eq!(decisions[0].evidence, None);
    assert_eq!(logins.len(), 1);
    assert_eq!(logins[0].level, None);
    assert_eq!(logins[0].evidence, None);
}

/// Separate-process regression test for Astra #1 & #2: `SqliteWriteFreeze::lock_under_state_dir`
/// MUST acquire `BEGIN IMMEDIATE` on the real `.sqlite3` WAL database AND retain its POSIX lock
/// (never dropping it by opening/closing a duplicate fd on the DB or `-shm` file) so a separate
/// OS process cannot commit until the freeze guard is dropped!
#[test]
fn sqlite_write_freeze_retains_posix_lock_against_separate_process() {
    if let Ok(db_str) = std::env::var("UMBEL_FREEZE_CHILD_DB") {
        let mode = std::env::var("UMBEL_FREEZE_CHILD_MODE").unwrap_or_default();
        let db = std::path::PathBuf::from(db_str);
        let res = SqliteNonces::new(&db, 150).consume(&format!("child-{mode}"), 9_000, 1_000);
        if mode == "blocked" {
            assert!(
                matches!(res, Err(StateError::Timeout { .. })),
                "separate process MUST hit SQLITE_BUSY/Timeout while freeze is held, got {res:?}"
            );
        } else {
            assert!(
                matches!(res, Ok(true)),
                "separate process MUST succeed after freeze is dropped, got {res:?}"
            );
        }
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let shared_dir = state_dir.join("shared");
    std::fs::create_dir_all(&shared_dir).unwrap();
    let db = shared_dir.join("nonces.sqlite3");
    assert!(
        SqliteNonces::new(&db, 1_000)
            .consume("seed", 9_000, 1_000)
            .unwrap()
    );

    let freeze = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        1_000,
    )
    .expect("lock_under_state_dir")
    .expect("nonces.sqlite3 exists and must be frozen");

    let exe = std::env::current_exe().unwrap();
    let blocked_out = std::process::Command::new(&exe)
        .args([
            "--exact",
            "state_stores::sqlite_write_freeze_retains_posix_lock_against_separate_process",
            "--nocapture",
        ])
        .env("UMBEL_FREEZE_CHILD_DB", &db)
        .env("UMBEL_FREEZE_CHILD_MODE", "blocked")
        .output()
        .expect("spawn blocked child");
    assert!(
        blocked_out.status.success(),
        "blocked child failed (freeze lock was NOT retained across processes!):\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&blocked_out.stdout),
        String::from_utf8_lossy(&blocked_out.stderr)
    );

    drop(freeze);

    let after_out = std::process::Command::new(&exe)
        .args([
            "--exact",
            "state_stores::sqlite_write_freeze_retains_posix_lock_against_separate_process",
            "--nocapture",
        ])
        .env("UMBEL_FREEZE_CHILD_DB", &db)
        .env("UMBEL_FREEZE_CHILD_MODE", "released")
        .output()
        .expect("spawn released child");
    assert!(
        after_out.status.success(),
        "released child failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&after_out.stdout),
        String::from_utf8_lossy(&after_out.stderr)
    );
}

#[cfg(unix)]
#[test]
fn sqlite_write_freeze_rejects_post_freeze_file_replacement() {
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let shared_dir = state_dir.join("shared");
    std::fs::create_dir_all(&shared_dir).unwrap();
    let db = shared_dir.join("nonces.sqlite3");
    assert!(
        SqliteNonces::new(&db, 1_000)
            .consume("seed", 9_000, 1_000)
            .unwrap()
    );

    let freeze = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        1_000,
    )
    .expect("lock_under_state_dir")
    .expect("nonces.sqlite3 must be frozen");
    freeze
        .verify_path_identity(&state_dir)
        .expect("unchanged frozen path must verify");

    // Atomically replace the pathname with a distinct file while the frozen connection remains
    // open on the original unlinked inode.
    let replacement = shared_dir.join("nonces.sqlite3.replacement");
    std::fs::write(&replacement, b"replacement-not-verified").unwrap();
    std::fs::rename(&replacement, &db).unwrap();

    let err = freeze
        .verify_path_identity(&state_dir)
        .expect_err("post-freeze file replacement MUST fail verify_path_identity");
    assert!(
        matches!(err, StateError::Invalid(_)),
        "expected StateError::Invalid for replaced SQLite file, got {err:?}"
    );
}

/// On Windows SQLite opens its file without `FILE_SHARE_DELETE`, so nothing can be renamed over a
/// frozen database; what the freeze checks is that the file at the path is the one it froze. Its
/// identity is the 128-bit one, and a different file at the path is refused (#4588).
#[cfg(windows)]
#[test]
fn sqlite_write_freeze_identity_is_the_128_bit_one_and_refuses_another_file() {
    let dir = tempdir().unwrap();
    let seed = |root: &std::path::Path| {
        let state_dir = root.join("state");
        std::fs::create_dir_all(state_dir.join("shared")).unwrap();
        let db = state_dir.join("shared/nonces.sqlite3");
        assert!(
            SqliteNonces::new(&db, 1_000)
                .consume("seed", 9_000, 1_000)
                .unwrap()
        );
        state_dir
    };
    let state_dir = seed(&dir.path().join("a"));
    let other_state_dir = seed(&dir.path().join("b"));

    let freeze = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        1_000,
    )
    .expect("lock_under_state_dir")
    .expect("nonces.sqlite3 must be frozen");
    let file = std::fs::File::open(state_dir.join("shared/nonces.sqlite3")).unwrap();
    assert_eq!(
        freeze.verified_inode(),
        umbel_windows::file_id::file_identity(&file).unwrap()
    );
    freeze
        .verify_path_identity(&state_dir)
        .expect("the frozen file must verify");

    let err = freeze
        .verify_path_identity(&other_state_dir)
        .expect_err("another file at the path MUST fail verify_path_identity");
    assert!(
        matches!(&err, StateError::Invalid(m) if m.contains("replaced after freeze")),
        "expected the replaced-file refusal, got {err:?}"
    );
}

#[test]
fn usage_purge_is_blocked_by_state_move_marker() {
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    let usage = SqliteUsage::new(&state_dir.join("usage/usage.sqlite3"), 1_000);

    let t0 = "2026-11-29T10:00:00.000Z";
    let t0_ms = 1_795_946_400_000i64;
    let rec = json!({
        "id": "u-move-fence-1",
        "at": t0,
        "principal": "human:ada",
        "actor": "human:ada",
        "method": "tools/call",
        "command": "workspace-status",
        "space": "main"
    });
    usage.append(&[rec], 1, t0_ms, 0).unwrap();

    // Persist an in-progress `state/state-move.json` fence; `SqliteUsage::purge` MUST fail closed
    // with `StateError::Timeout` and leave the existing usage record and drop count untouched.
    std::fs::write(
        state_dir.join(umbel_store_embedded::state::STATE_MOVE_MARKER_REL),
        r#"{"phase":"cleanup"}"#,
    )
    .unwrap();
    let err = usage
        .purge(t0_ms + 120_000)
        .expect_err("usage purge MUST fail closed while state-move.json exists");
    assert!(
        matches!(err, StateError::Timeout { store: "usage" }),
        "expected StateError::Timeout for usage purge under move fence, got {err:?}"
    );

    // Verify rows survived untouched.
    let all_q = UsageQuery {
        readable: Readable::All,
        principal: None,
        since_ms: None,
        until_ms: None,
        before: None,
        limit: 10,
        keep_from_ms: 0,
    };
    assert_eq!(usage.list(&all_q).unwrap().rows.len(), 1);
    assert_eq!(usage.dropped(0).unwrap(), 1);
}

#[test]
fn sqlite_write_freeze_prepare_clean_close_leaves_zero_byte_diff_on_drop() {
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let db_path = state_dir.join("shared/nonces.sqlite3");
    let nonces = SqliteNonces::new(&db_path, 200);
    assert!(nonces.consume("clean-close-n1", 60_000, 1_000).unwrap());

    // 1. While another connection (`nonces`) still holds the DB open in WAL mode,
    //    `prepare_clean_close_for_verified_delete` MUST refuse (Timeout/Conflict) rather than
    //    allowing deletion while another handle is open. On Windows the freeze itself takes
    //    `locking_mode = EXCLUSIVE` and `BEGIN EXCLUSIVE`, and there the open connection was seen
    //    to refuse that step, one earlier (#4479).
    let freeze_busy = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        200,
    );
    #[cfg(windows)]
    let busy_err = freeze_busy
        .map(|_| ())
        .expect_err("open competing SQLite connection MUST block the exclusive freeze");
    #[cfg(not(windows))]
    let busy_err = freeze_busy
        .unwrap()
        .expect("nonces.sqlite3 exists")
        .prepare_clean_close_for_verified_delete()
        .expect_err("open competing SQLite connection MUST block clean-close transition");
    assert!(
        matches!(
            busy_err,
            StateError::Timeout { .. } | StateError::Conflict(_)
        ),
        "expected Timeout or Conflict with competing connection, got {busy_err:?}"
    );
    drop(nonces);

    // 2. Once no other connection holds the DB open, `prepare_clean_close_for_verified_delete`
    //    MUST checkpoint, remove `-wal`/`-journal`, and drop with ZERO bytes modified.
    let freeze = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        5_000,
    )
    .unwrap()
    .expect("nonces.sqlite3 exists");
    freeze.prepare_clean_close_for_verified_delete().unwrap();
    let bytes_while_frozen = std::fs::read(&db_path).unwrap();
    assert!(!state_dir.join("shared/nonces.sqlite3-wal").exists());
    assert!(!state_dir.join("shared/nonces.sqlite3-journal").exists());
    drop(freeze);
    let bytes_after_drop = std::fs::read(&db_path).unwrap();
    assert_eq!(
        bytes_while_frozen, bytes_after_drop,
        "dropping SqliteWriteFreeze after prepare_clean_close_for_verified_delete MUST write zero bytes"
    );
}

#[test]
fn export_refuses_current_version_sqlite_db_with_extra_user_table() {
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let db_path = state_dir.join("shared/nonces.sqlite3");
    {
        let nonces = SqliteNonces::new(&db_path, 5_000);
        assert!(nonces.consume("known-n1", 60_000, 1_000).unwrap());
    }
    // Add an extra populated user table to the current-version (v1) `nonces.sqlite3` database.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE extra_backup (k TEXT PRIMARY KEY, v TEXT NOT NULL);
             INSERT INTO extra_backup (k, v) VALUES ('secret', 'do-not-delete');",
        )
        .unwrap();
    }
    let freeze = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir,
        "shared",
        "nonces.sqlite3",
        5_000,
    )
    .unwrap()
    .expect("nonces.sqlite3 exists");
    let err = freeze
        .export_nonces()
        .expect_err("current-version nonces DB with extra user table MUST fail export");
    assert!(
        matches!(err, StateError::Corrupt { ref message, .. } if message.contains("extra_backup")),
        "expected StateError::Corrupt naming extra_backup, got {err:?}"
    );
    drop(freeze);

    // Also prove an extra populated column on a recognized table (`spent`) fails export closed
    // and preserves the database intact (Astra Blocker 2).
    let dir2 = tempdir().unwrap();
    let state_dir2 = dir2.path().join("state");
    let db_path2 = state_dir2.join("shared/nonces.sqlite3");
    {
        let nonces = SqliteNonces::new(&db_path2, 5_000);
        assert!(nonces.consume("known-col-n1", 60_000, 1_000).unwrap());
    }
    {
        let conn = rusqlite::Connection::open(&db_path2).unwrap();
        conn.execute_batch(
            "ALTER TABLE spent ADD COLUMN extra_note TEXT;
             UPDATE spent SET extra_note = 'keep-me' WHERE key = 'known-col-n1';",
        )
        .unwrap();
    }
    let freeze2 = umbel_store_embedded::state::SqliteWriteFreeze::lock_under_state_dir(
        &state_dir2,
        "shared",
        "nonces.sqlite3",
        5_000,
    )
    .unwrap()
    .expect("nonces.sqlite3 exists");
    let col_err = freeze2
        .export_nonces()
        .expect_err("recognized table with extra column MUST fail export");
    assert!(
        matches!(col_err, StateError::Corrupt { ref message, .. } if message.contains("extra_note")),
        "expected StateError::Corrupt naming extra_note, got {col_err:?}"
    );
    drop(freeze2);
    assert!(db_path2.is_file(), "refused source DB MUST survive intact");

    // 3. Generated/hidden columns MUST be caught by `PRAGMA table_xinfo` (Astra B3).
    let dir_gen = tempdir().unwrap();
    let gen_db = dir_gen.path().join("nonces.sqlite3");
    {
        let nonces = SqliteNonces::new(&gen_db, 5_000);
        assert!(nonces.consume("gen-n1", 60_000, 1_000).unwrap());
        let conn = rusqlite::Connection::open(&gen_db).unwrap();
        conn.execute_batch(
            "ALTER TABLE spent ADD COLUMN gen_col TEXT GENERATED ALWAYS AS (key) VIRTUAL;",
        )
        .unwrap();
    }
    let gen_err = SqliteNonces::new(&gen_db, 5_000)
        .export_all()
        .expect_err("generated column on spent MUST fail export via table_xinfo");
    assert!(
        matches!(gen_err, StateError::Corrupt { ref message, .. } if message.contains("gen_col")),
        "expected Corrupt naming gen_col, got {gen_err:?}"
    );

    // 4. Legacy v2 tasks DB with unrelated layout under name `tasks2` MUST fail closed (Astra B3).
    let dir_v2 = tempdir().unwrap();
    let fake_v2 = dir_v2.path().join("tasks.sqlite3");
    {
        let conn = rusqlite::Connection::open(&fake_v2).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 2; CREATE TABLE tasks2 (id TEXT PRIMARY KEY, secret TEXT); INSERT INTO tasks2 VALUES ('1', 'keep');",
        )
        .unwrap();
    }
    let v2_err = SqliteTasks::new(&fake_v2, 5_000)
        .export_all()
        .expect_err("v2 DB with non-legacy columns under tasks2 MUST fail export");
    assert!(
        matches!(v2_err, StateError::Corrupt { ref message, .. } if message.contains("unexpected columns")),
        "expected Corrupt naming unexpected columns, got {v2_err:?}"
    );

    // 4b. Astra B6: Legacy v2 `tasks2` table having ALL 19 expected column names EXCEPT `error`
    //     is a generated column (`hidden != 0`) MUST fail closed instead of exporting empty!
    let dir_v2_gen = tempdir().unwrap();
    let gen_v2 = dir_v2_gen.path().join("tasks.sqlite3");
    {
        let conn = rusqlite::Connection::open(&gen_v2).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 2;
             CREATE TABLE tasks2 (
                 id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
                 command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
                 status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
                 updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
                 content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
                 cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
                 lease_until_ms INTEGER, result TEXT,
                 error TEXT GENERATED ALWAYS AS (id) VIRTUAL
             );",
        )
        .unwrap();
    }
    let v2_gen_err = SqliteTasks::new(&gen_v2, 5_000).export_all().expect_err(
        "legacy v2 tasks2 with generated column bearing expected name MUST fail export",
    );
    assert!(
        matches!(v2_gen_err, StateError::Corrupt { ref message, .. } if message.contains("generated or hidden column `error`")),
        "expected Corrupt naming generated column `error`, got {v2_gen_err:?}"
    );

    // 4c. Genuine v2 `tasks2` table with exact 19 legacy columns (all hidden=0) exports empty.
    let dir_v2_ok = tempdir().unwrap();
    let ok_v2 = dir_v2_ok.path().join("tasks.sqlite3");
    {
        let conn = rusqlite::Connection::open(&ok_v2).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 2;
             CREATE TABLE tasks2 (
                 id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
                 command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
                 status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
                 updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
                 content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
                 cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
                 lease_until_ms INTEGER, result TEXT, error TEXT
             ) WITHOUT ROWID;
             CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;",
        )
        .unwrap();
    }
    assert!(
        SqliteTasks::new(&ok_v2, 5_000)
            .export_all()
            .expect("genuine legacy v2 tasks2 DB must export empty cleanly")
            .is_empty()
    );

    // 5. Usage row whose indexed `principal` column disagrees with its JSON body MUST fail closed (Astra B6).
    let dir_u = tempdir().unwrap();
    let bad_usage = dir_u.path().join("usage.sqlite3");
    {
        let usage = SqliteUsage::new(&bad_usage, 5_000);
        usage
            .append(
                &[json!({
                    "id": "u-mismatch-1",
                    "at": "2026-12-02T00:00:00Z",
                    "method": "tools/call",
                    "principal": "human:bob",
                    "actor": "a1",
                    "command": "items-list",
                })],
                0,
                1_764_633_600_000,
                0,
            )
            .unwrap();
        let conn = rusqlite::Connection::open(&bad_usage).unwrap();
        conn.execute(
            "UPDATE usage SET principal = 'human:alice' WHERE id = 'u-mismatch-1'",
            [],
        )
        .unwrap();
    }
    let usage_err = SqliteUsage::new(&bad_usage, 5_000)
        .export_all()
        .expect_err("usage row with principal column/body disagreement MUST fail export");
    assert!(
        matches!(usage_err, StateError::Corrupt { ref message, .. } if message.contains("principal")),
        "expected Corrupt naming principal disagreement, got {usage_err:?}"
    );
}

#[cfg(windows)]
#[test]
fn windows_keys_token_and_stores_get_owner_only_acls_under_widened_parent() {
    use umbel_store::Backend;
    use umbel_store::state::KeyStore;
    use umbel_store_embedded::state::FileKeys;
    use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

    let dir = tempdir().unwrap();
    let grant = std::process::Command::new("icacls")
        .arg(dir.path())
        .args(["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"])
        .output()
        .unwrap();
    assert!(grant.status.success(), "{grant:?}");

    let me = umbel_windows::security::current_user().unwrap();
    let assert_private = |path: &std::path::Path| {
        let sec = umbel_windows::security::security_of_path(path).unwrap_or_else(|e| {
            panic!("security_of_path({}): {e}", path.display());
        });
        assert!(
            umbel_windows::security::is_owner_only_secret(&sec, &me),
            "expected owner-only ACL for {}, got {sec:?}",
            path.display()
        );
    };

    // 1. Key files and bearer token via FileKeys.
    let keys_dir = dir.path().join("state/keys");
    std::fs::create_dir_all(&keys_dir).unwrap();
    let keys = FileKeys::new(&keys_dir);
    keys.ensure_key("approval").unwrap();
    keys.ensure_token("http").unwrap();
    assert_private(&keys_dir.join("approval.key"));
    assert_private(&keys_dir.join("http.token"));

    // 2. Host-state SQLite store and its directory.
    let nonces_db = dir.path().join("state/shared/nonces.sqlite3");
    let nonces = SqliteNonces::new(&nonces_db, 1_000);
    assert!(nonces.consume("acl-n1", 60_000, 1_000).unwrap());
    assert_private(&dir.path().join("state/shared"));
    assert_private(&nonces_db);

    // 3. Space document store (`store.sqlite3`) and index directory.
    let space_dir = dir.path().join("state/spaces/main");
    let backend = EmbeddedBackend::new(dir.path().join("state/spaces"), StoreOptions::default());
    let _space = backend.open_space("main").unwrap();
    assert_private(&space_dir.join("store"));
    assert_private(&space_dir.join("store/store.sqlite3"));
    assert_private(&space_dir.join("index/v2"));
}
