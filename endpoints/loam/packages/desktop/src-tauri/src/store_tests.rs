//! P6-D8's Rust units (phase 6 specification, 10.5, "Conformance and tests"): the store file, its lease, its
//! commands, the pushed-down query, the lock and the backups.
use super::*;
use crate::store_backup::{self, BACKUPS, copy_name, is_copy_name};
use std::time::{Duration, UNIX_EPOCH};

fn store_in(dir: &Path) -> Store {
    Store::new(
        open_file(dir).expect("the store opens"),
        StartFacts::default(),
    )
}

fn call(store: &mut Store, command: &str, body: Value) -> Result<Value, StoreError> {
    store.handle(
        Command::parse(command).expect("a store command"),
        &serde_json::to_vec(&body).unwrap(),
    )
}

/// `store_open`, then a zero-count `commit`, as a new profile's first page load makes the file `ready`.
fn ready(store: &mut Store) -> String {
    let opened = call(store, "store_open", json!({})).unwrap();
    let lease = opened["lease"].as_str().unwrap().to_string();
    call(
        store,
        "store_move",
        json!({ "lease": lease, "step": { "commit": { "counts": { "records": {}, "journal": 0 } } } }),
    )
    .unwrap();
    lease
}

fn put(store: &mut Store, lease: &str, table: &str, id: &str, value: &str) {
    call(
        store,
        "store_write",
        json!({ "lease": lease, "puts": [{ "table": table, "id": id, "value": value }] }),
    )
    .unwrap();
}

fn code(result: Result<Value, StoreError>) -> &'static str {
    result.expect_err("a refusal").code
}

#[test]
fn p6_d8_the_schema_is_made_once_and_a_foreign_file_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    drop(open_file(dir.path()).unwrap());
    let connection = open_file(dir.path()).unwrap();
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 1);
    let tables: Vec<String> = connection
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(tables, ["desktop_meta", "journal", "records"]);
    assert_eq!(read_state(&connection), Ok(State::Empty));
    // No expression index, no trigger and no view: `sqlite3` and `SqliteAdapter` read every row.
    let others: i64 = connection
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type <> 'table' AND name NOT LIKE 'sqlite_autoindex_%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(others, 0);
    drop(connection);

    // `SqliteAdapter`'s own file: version 1 without the desktop's tables.
    let adapter = tempfile::tempdir().unwrap();
    Connection::open(adapter.path().join(FILE))
        .unwrap()
        .execute_batch(
            "CREATE TABLE records (tbl TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (tbl, id)) WITHOUT ROWID; PRAGMA user_version = 1;",
        )
        .unwrap();
    assert_eq!(open_file(adapter.path()).err(), Some(UNAVAILABLE));
    // Another program's file, and a newer version: refused, and left as they were (not switched to WAL).
    for setup in [
        "CREATE TABLE other (x); PRAGMA user_version = 0;",
        "PRAGMA user_version = 2;",
    ] {
        let foreign = tempfile::tempdir().unwrap();
        Connection::open(foreign.path().join(FILE))
            .unwrap()
            .execute_batch(setup)
            .unwrap();
        assert_eq!(
            open_file(foreign.path()).err(),
            Some(UNAVAILABLE),
            "{setup}"
        );
        let mode: String = Connection::open(foreign.path().join(FILE))
            .unwrap()
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "delete", "{setup}");
    }
}

#[test]
fn p6_d8_journal_mode_and_synchronous_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let connection = open_file(dir.path()).unwrap();
    let mode: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    let synchronous: i64 = connection
        .query_row("PRAGMA synchronous", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    assert_eq!(synchronous, 2, "FULL");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // The `-wal` exists once something is written; SQLite gives it the file's mode.
        let mut store = Store::new(connection, StartFacts::default());
        let lease = ready(&mut store);
        put(&mut store, &lease, "t", "x", "{}");
        for name in [FILE, "loam.sqlite-wal"] {
            let mode = std::fs::metadata(dir.path().join(name))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }
}

#[test]
fn p6_d8_a_fault_inside_store_write_leaves_nothing_after_a_reopen_too() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = ready(&mut store);
    put(&mut store, &lease, "notes", "kept", r#"{"id":"kept"}"#);
    // A fault inside the transaction, after its first statements ran.
    store
        .connection
        .execute_batch(
            "CREATE TEMP TRIGGER fault BEFORE INSERT ON records WHEN NEW.id = 'boom' BEGIN SELECT RAISE(ABORT, 'fault'); END;",
        )
        .unwrap();
    let refused = call(
        &mut store,
        "store_write",
        json!({
            "lease": lease,
            "puts": [
                { "table": "notes", "id": "first", "value": "{\"id\":\"first\"}" },
                { "table": "notes", "id": "boom", "value": "{\"id\":\"boom\"}" }
            ],
            "removes": [{ "table": "notes", "id": "kept" }],
            "journal": { "seq": 1, "entry": "{\"seq\":1}" }
        }),
    );
    assert_eq!(
        refused.unwrap_err().to_value(),
        json!({ "code": STORAGE_ERROR, "message": "The store file could not complete the request.", "status": 500 })
    );
    drop(store);
    let mut reopened = store_in(dir.path());
    let lease = call(&mut reopened, "store_open", json!({})).unwrap()["lease"]
        .as_str()
        .unwrap()
        .to_string();
    let snapshot = call(
        &mut reopened,
        "store_read",
        json!({ "lease": lease, "op": { "snapshot": {} } }),
    )
    .unwrap();
    assert_eq!(
        snapshot,
        json!([{ "table": "notes", "id": "kept", "value": "{\"id\":\"kept\"}" }])
    );
    let journal = call(
        &mut reopened,
        "store_read",
        json!({ "lease": lease, "op": { "journal": {} } }),
    )
    .unwrap();
    assert_eq!(journal, json!([]));
}

#[test]
fn p6_d8_a_journal_seq_gap_is_refused_and_nothing_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = ready(&mut store);
    let append = |store: &mut Store, seq: i64, id: &str| {
        call(
            store,
            "store_write",
            json!({
                "lease": lease,
                "puts": [{ "table": "t", "id": id, "value": "{}" }],
                "journal": { "seq": seq, "entry": format!("{{\"seq\":{seq}}}") }
            }),
        )
    };
    assert!(append(&mut store, 1, "a").is_ok());
    assert_eq!(code(append(&mut store, 3, "b")), JOURNAL_CONFLICT);
    assert_eq!(code(append(&mut store, 1, "b")), JOURNAL_CONFLICT);
    assert!(append(&mut store, 2, "c").is_ok());
    let journal = call(
        &mut store,
        "store_read",
        json!({ "lease": lease, "op": { "journal": {} } }),
    )
    .unwrap();
    assert_eq!(journal, json!(["{\"seq\":1}", "{\"seq\":2}"]));
    let count = call(
        &mut store,
        "store_read",
        json!({ "lease": lease, "op": { "count": {} } }),
    )
    .unwrap();
    assert_eq!(count, json!({ "records": { "t": 2 }, "journal": 2 }));
    // The range's `last`, still in `seq` order, and `from` and `to` inclusive.
    let read = |store: &mut Store, op: Value| {
        call(
            store,
            "store_read",
            json!({ "lease": lease, "op": { "journal": op } }),
        )
        .unwrap()
    };
    assert_eq!(
        read(&mut store, json!({ "last": 1 })),
        json!(["{\"seq\":2}"])
    );
    assert_eq!(read(&mut store, json!({ "last": 0 })), json!([]));
    assert_eq!(
        read(&mut store, json!({ "from": 2, "to": 2 })),
        json!(["{\"seq\":2}"])
    );
    assert_eq!(read(&mut store, json!({ "from": 2, "to": 1 })), json!([]));
    assert_eq!(
        read(&mut store, json!({ "from": 1, "to": 2, "last": 5 })),
        json!(["{\"seq\":1}", "{\"seq\":2}"])
    );
    assert_eq!(
        code(call(
            &mut store,
            "store_read",
            json!({ "lease": lease, "op": { "journal": { "last": -1 } } })
        )),
        STORAGE_ERROR
    );
}

#[test]
fn p6_d8_the_lease_is_one_per_page_load_and_a_page_load_ends_it() {
    let dir = tempfile::tempdir().unwrap();
    let handle = StoreHandle::start(store_in(dir.path()));
    let open = || handle.call_blocking(Command::Open, b"{}".to_vec());
    let health = |lease: &str| {
        handle.call_blocking(
            Command::Read,
            serde_json::to_vec(&json!({ "lease": lease, "op": { "health": {} } })).unwrap(),
        )
    };
    let first = open().unwrap();
    let lease = first["lease"].as_str().unwrap().to_string();
    assert_eq!(lease.len(), 43, "32 bytes, base64url");
    assert!(
        lease
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    );
    assert_eq!(first["state"], "empty");
    assert_eq!(first["movedFrom"], Value::Null);
    assert_eq!(first["journalLast"], 0);
    assert_eq!(first["sharedWebviewStore"], false);
    assert_eq!(first["lastBackup"], Value::Null);
    // A second `store_open` in one page load is refused, and the held lease still serves.
    assert_eq!(code(open()), STALE);
    assert_eq!(health(&lease).unwrap()["status"], "ok");
    assert_eq!(code(health("forged")), STALE);
    // A page load ends it: the old lease is refused, and the next `store_open` issues a new one.
    handle.page_started();
    assert_eq!(code(health(&lease)), STALE);
    let second = open().unwrap()["lease"].as_str().unwrap().to_string();
    assert_ne!(second, lease);
    assert_eq!(health(&second).unwrap()["tables"], 0);
    handle.close();
    assert_eq!(
        code(open()),
        STORAGE_ERROR,
        "a closed store answers nothing"
    );
}

#[test]
fn p6_d8_commit_answers_the_last_moved_seq_and_the_next_append_follows_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = call(&mut store, "store_open", json!({})).unwrap()["lease"]
        .as_str()
        .unwrap()
        .to_string();
    let step = |store: &mut Store, step: Value| {
        call(store, "store_move", json!({ "lease": lease, "step": step }))
    };
    assert_eq!(
        step(&mut store, json!({ "begin": {} })).unwrap(),
        json!({ "chunkBytes": CHUNK_BYTES })
    );
    step(
        &mut store,
        json!({ "rows": { "puts": [
            { "table": "notes", "id": "a", "value": "{\"id\":\"a\"}" },
            { "table": "notes", "id": "b", "value": "{\"id\":\"b\"}" },
            { "table": "settings", "id": "theme", "value": "{\"id\":\"theme\"}" }
        ] } }),
    )
    .unwrap();
    step(
        &mut store,
        json!({ "journal": { "entries": [
            { "seq": 1, "entry": "{\"seq\":1}" },
            { "seq": 2, "entry": "{\"seq\":2}" },
            { "seq": 7, "entry": "{\"seq\":7}" }
        ] } }),
    )
    .unwrap();
    let counts = json!({ "records": { "notes": 2, "settings": 1 }, "journal": 3 });
    let digests = json!({ "loam-store": "a".repeat(64), "loam-journal": "b".repeat(64) });
    // A recount that differs is refused, and nothing changes.
    assert_eq!(
        code(step(
            &mut store,
            json!({ "commit": { "counts": { "records": { "notes": 3, "settings": 1 }, "journal": 3 }, "digests": digests } })
        )),
        MOVE_FAILED
    );
    assert_eq!(
        step(
            &mut store,
            json!({ "commit": { "counts": counts, "digests": digests } })
        )
        .unwrap(),
        json!({ "journalLast": 7 })
    );
    // Once `ready`: no more moves, and the journal continues at the moved `seq` plus one.
    assert_eq!(code(step(&mut store, json!({ "begin": {} }))), MOVE_FAILED);
    assert_eq!(code(step(&mut store, json!({ "abort": {} }))), MOVE_FAILED);
    let append = |store: &mut Store, seq: i64| {
        call(
            store,
            "store_write",
            json!({ "lease": lease, "journal": { "seq": seq, "entry": format!("{{\"seq\":{seq}}}") } }),
        )
    };
    assert_eq!(code(append(&mut store, 9)), JOURNAL_CONFLICT);
    assert!(append(&mut store, 8).is_ok());
    // `moved_from` keeps both maps as given, and the next page load reads it.
    store.page_started();
    let opened = call(&mut store, "store_open", json!({})).unwrap();
    assert_eq!(opened["state"], "ready");
    assert_eq!(opened["journalLast"], 8);
    assert_eq!(opened["movedFrom"]["from"], "indexeddb");
    assert_eq!(opened["movedFrom"]["counts"], counts);
    assert_eq!(opened["movedFrom"]["digests"], digests);
    let at = opened["movedFrom"]["at"].as_str().unwrap();
    assert_eq!(at.len(), "2026-11-29T00:00:00.000Z".len());
    assert!(at.ends_with('Z'));
}

#[test]
fn p6_d8_digests_are_refused_with_zero_counts_and_required_with_others() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = call(&mut store, "store_open", json!({})).unwrap()["lease"]
        .as_str()
        .unwrap()
        .to_string();
    let commit = |store: &mut Store, commit: Value| {
        call(
            store,
            "store_move",
            json!({ "lease": lease, "step": { "commit": commit } }),
        )
    };
    let zero = json!({ "records": {}, "journal": 0 });
    let digests = json!({ "loam-store": "0".repeat(64), "loam-journal": "1".repeat(64) });
    assert_eq!(
        code(commit(
            &mut store,
            json!({ "counts": zero, "digests": digests })
        )),
        MOVE_FAILED
    );
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "begin": {} } }),
    )
    .unwrap();
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "rows": { "puts": [{ "table": "t", "id": "x", "value": "{}" }] } } }),
    )
    .unwrap();
    let one = json!({ "records": { "t": 1 }, "journal": 0 });
    for digests in [
        Value::Null,
        json!({ "loam-store": "0".repeat(64) }),
        json!({ "loam-store": "0".repeat(64), "loam-journal": "A".repeat(64) }),
        json!({ "loam-store": "0".repeat(63), "loam-journal": "1".repeat(64) }),
        json!({ "loam-store": "0".repeat(64), "loam-journal": "1".repeat(64), "other": "2" }),
    ] {
        let body = if digests.is_null() {
            json!({ "counts": one })
        } else {
            json!({ "counts": one, "digests": digests })
        };
        assert_eq!(code(commit(&mut store, body)), MOVE_FAILED, "{digests}");
    }
    assert!(commit(&mut store, json!({ "counts": one, "digests": digests })).is_ok());
}

#[test]
fn p6_d8_writes_are_refused_before_ready_and_moves_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = call(&mut store, "store_open", json!({})).unwrap()["lease"]
        .as_str()
        .unwrap()
        .to_string();
    let write = json!({ "lease": lease, "puts": [{ "table": "t", "id": "x", "value": "{}" }] });
    assert_eq!(
        code(call(&mut store, "store_write", write.clone())),
        STORAGE_ERROR
    );
    // `rows` and `journal` outside `moving` are refused.
    for step in [
        json!({ "rows": { "puts": [] } }),
        json!({ "journal": { "entries": [] } }),
    ] {
        assert_eq!(
            code(call(
                &mut store,
                "store_move",
                json!({ "lease": lease, "step": step })
            )),
            MOVE_FAILED
        );
    }
    // From `moving`, `abort` deletes what a chunk wrote and leaves the file `empty`.
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "begin": {} } }),
    )
    .unwrap();
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "rows": { "puts": [{ "table": "t", "id": "x", "value": "{}" }] } } }),
    )
    .unwrap();
    assert_eq!(read_state(&store.connection), Ok(State::Moving));
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "abort": {} } }),
    )
    .unwrap();
    assert_eq!(read_state(&store.connection), Ok(State::Empty));
    let rows: i64 = store
        .connection
        .query_row("SELECT count(*) FROM records", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 0);
    // Ready: writes pass, and every step of the move is refused.
    call(
        &mut store,
        "store_move",
        json!({ "lease": lease, "step": { "commit": { "counts": { "records": {}, "journal": 0 } } } }),
    )
    .unwrap();
    assert!(call(&mut store, "store_write", write).is_ok());
    for step in [
        json!({ "begin": {} }),
        json!({ "rows": { "puts": [] } }),
        json!({ "journal": { "entries": [] } }),
        json!({ "commit": { "counts": { "records": {}, "journal": 0 } } }),
        json!({ "abort": {} }),
    ] {
        assert_eq!(
            code(call(
                &mut store,
                "store_move",
                json!({ "lease": lease, "step": step })
            )),
            MOVE_FAILED
        );
    }
    // A value that is not JSON, and a field the command does not name, are refused with nothing written.
    for body in [
        json!({ "lease": lease, "puts": [{ "table": "t", "id": "y", "value": "{not json" }] }),
        json!({ "lease": lease, "puts": [], "path": "/etc/passwd" }),
    ] {
        assert_eq!(code(call(&mut store, "store_write", body)), STORAGE_ERROR);
    }
    // A lone surrogate's escape, as `JSON.stringify` writes it, is stored byte for byte.
    let text = r#"{"id":"s","t":"\ud800","order":{"z":1,"a":2}}"#;
    put(&mut store, &lease, "t", "s", text);
    let read = call(
        &mut store,
        "store_read",
        json!({ "lease": lease, "op": { "get": { "table": "t", "id": "s" } } }),
    )
    .unwrap();
    assert_eq!(read, json!(text));
}

#[test]
fn p6_d8_a_request_over_64_mib_is_refused_before_it_is_read() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let body = vec![b' '; MAX_REQUEST + 1];
    for command in [Command::Open, Command::Read, Command::Write, Command::Move] {
        assert_eq!(
            store.handle(command, &body).unwrap_err().code,
            REQUEST_TOO_LARGE
        );
    }
    // A malformed request answers the command's own refusal.
    assert_eq!(
        store.handle(Command::Read, b"[").unwrap_err().code,
        STORAGE_ERROR
    );
    assert_eq!(
        store.handle(Command::Move, b"[").unwrap_err().code,
        MOVE_FAILED
    );
    assert_eq!(
        store
            .handle(Command::Open, br#"{"path":"x"}"#)
            .unwrap_err()
            .code,
        STORAGE_ERROR
    );
}

/// `query` over one filter on `field` for each stored value: which rows match, which are candidates.
fn query_rows(rows: &[(&str, &str)], filters: Value, paging: Value) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = ready(&mut store);
    for (id, value) in rows {
        put(&mut store, &lease, "t", id, value);
    }
    let mut query = json!({ "table": "t", "filters": filters });
    if let Value::Object(paging) = paging {
        query.as_object_mut().unwrap().extend(paging);
    }
    call(
        &mut store,
        "store_read",
        json!({ "lease": lease, "op": { "query": query } }),
    )
    .unwrap()
}

#[test]
fn p6_d8_each_json_type_matches_or_is_a_candidate_in_query() {
    // Decided by SQLite: text, an integer within the safe range, true, false, null and a missing key.
    let decided = [
        (r#"{"id":"a","f":"5"}"#, "5", true),
        (r#"{"id":"a","f":"5"}"#, "6", false),
        (r#"{"id":"a","f":5}"#, "5", true),
        (r#"{"id":"a","f":-5}"#, "-5", true),
        (r#"{"id":"a","f":5}"#, "5.0", false),
        (
            r#"{"id":"a","f":9007199254740991}"#,
            "9007199254740991",
            true,
        ),
        (r#"{"id":"a","f":true}"#, "true", true),
        (r#"{"id":"a","f":false}"#, "false", true),
        (r#"{"id":"a","f":false}"#, "true", false),
        (r#"{"id":"a","f":null}"#, "null", true),
        (r#"{"id":"a"}"#, "undefined", true),
        (r#"{"id":"a"}"#, "null", false),
        // A lone surrogate's escape matches no well-formed value, as in JavaScript.
        (r#"{"id":"a","f":"\ud800"}"#, "\u{fffd}", false),
    ];
    for (value, wanted, matches) in decided {
        let answer = query_rows(&[("a", value)], json!([["f", wanted]]), json!({}));
        assert_eq!(answer["complete"], true, "{value} {wanted}");
        assert_eq!(
            answer["rows"].as_array().unwrap().len(),
            usize::from(matches),
            "{value} {wanted}"
        );
        assert_eq!(answer["total"], usize::from(matches));
    }
    // Candidates, whose string form only JavaScript decides: a real, an object, an array, an integer beyond the
    // safe range, a value that is not an object, and a row holding `\u0000` anywhere.
    let candidates = [
        r#"{"id":"a","f":1.5}"#,
        r#"{"id":"a","f":1e2}"#,
        r#"{"id":"a","f":{"x":1}}"#,
        r#"{"id":"a","f":[1]}"#,
        r#"{"id":"a","f":9007199254740992}"#,
        r#"{"id":"a","f":-9007199254740992}"#,
        r#"{"id":"a","f":123456789012345678901234567890}"#,
        r#"[1,2]"#,
        r#""text""#,
        r#"{"id":"a","f":"x","g":"\u0000"}"#,
        r#"{"id":"a","f\u0000b":"x"}"#,
    ];
    for value in candidates {
        let answer = query_rows(&[("a", value)], json!([["f", "nothing"]]), json!({}));
        assert_eq!(answer["complete"], false, "{value}");
        assert_eq!(answer["rows"], json!([value]), "{value}");
    }
    // A quote, a backslash and a control character in a key cannot change the path.
    for key in [r#"a"b"#, r"a\b", "a\nb", "a.b", "$", "a[0]"] {
        let value = json!({ "id": "a", key: "v" }).to_string();
        let answer = query_rows(&[("a", &value)], json!([[key, "v"]]), json!({}));
        assert_eq!(answer["rows"], json!([value]), "{key:?}");
        let other = query_rows(
            &[("a", r#"{"id":"a","a":{"b":"v"}}"#)],
            json!([[key, "v"]]),
            json!({}),
        );
        assert_eq!(other["rows"], json!([]), "{key:?}");
    }
}

#[test]
fn p6_d8_query_pages_in_sqlite_only_without_a_candidate() {
    let rows = [
        ("1", r#"{"id":"1","type":"a"}"#),
        ("2", r#"{"id":"2","type":"b"}"#),
        ("3", r#"{"id":"3","type":"a"}"#),
        ("4", r#"{"id":"4","type":"a"}"#),
    ];
    let paged = query_rows(
        &rows,
        json!([["type", "a"]]),
        json!({ "limit": 1, "offset": 1 }),
    );
    assert_eq!(
        paged,
        json!({ "rows": [rows[2].1], "total": 3, "complete": true })
    );
    let offset_alone = query_rows(&rows, json!([["type", "a"]]), json!({ "offset": 2 }));
    assert_eq!(offset_alone["rows"], json!([rows[3].1]));
    // With a candidate nothing is paged: every match and candidate, in ID order.
    let mut with_candidate = rows.to_vec();
    with_candidate.push(("5", r#"{"id":"5","type":1.5}"#));
    let unpaged = query_rows(
        &with_candidate,
        json!([["type", "a"]]),
        json!({ "limit": 1 }),
    );
    assert_eq!(unpaged["complete"], false);
    assert_eq!(
        unpaged["rows"],
        json!([rows[0].1, rows[2].1, rows[3].1, r#"{"id":"5","type":1.5}"#])
    );
    // No filter: every row of the table, and no other table's.
    let all = query_rows(&rows, json!([]), json!({}));
    assert_eq!(all["total"], 4);
}

/// The helper process `p6_d8_the_lock_held_by_another_process_refuses_the_store` runs: holds `store.lock` in
/// `LOAM_STORE_LOCK_HELPER` until its stdin closes.
#[test]
fn p6_d8_lock_helper() {
    let Some(dir) = std::env::var_os("LOAM_STORE_LOCK_HELPER") else {
        return;
    };
    let _lock = StoreLock::acquire(Path::new(&dir)).expect("the helper takes the lock");
    println!("held");
    use std::io::Read;
    let _ = std::io::stdin().read(&mut [0u8; 1]);
}

#[test]
fn p6_d8_the_lock_held_by_another_process_refuses_the_store() {
    use std::io::BufRead;
    let dir = tempfile::tempdir().unwrap();
    let mut helper = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "store::tests::p6_d8_lock_helper",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("LOAM_STORE_LOCK_HELPER", dir.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = std::io::BufReader::new(helper.stdout.take().unwrap()).lines();
    assert!(
        // libtest prints the test's name first, on the same line.
        lines.any(|line| line.is_ok_and(|line| line.trim_end().ends_with("held"))),
        "the helper holds the lock"
    );
    assert_eq!(StoreLock::acquire(dir.path()).err(), Some(LOCKED));
    // The process that lost the lock opens no store: every command answers the code, with no lease.
    let refused = StoreHandle::failed(LOCKED);
    assert_eq!(refused.failure(), Some(LOCKED));
    assert_eq!(
        code(refused.call_blocking(Command::Open, b"{}".to_vec())),
        LOCKED
    );
    drop(helper.stdin.take());
    helper.wait().unwrap();
    // The lock ends with the process that held it.
    assert!(StoreLock::acquire(dir.path()).is_ok());
}

#[test]
fn p6_d8_store_path_prints_the_file_in_the_store_dir() {
    // `tests/store.rs` checks that `platform_dir` is Tauri's own `app_local_data_dir()`.
    let dir = tempfile::tempdir().unwrap();
    let (status, out) = store_backup::run_in(dir.path(), &["path".into()]);
    assert_eq!(status, 0);
    assert_eq!(
        out.trim(),
        std::path::absolute(dir.path().join(FILE))
            .unwrap()
            .display()
            .to_string()
    );
    assert_eq!(store_backup::run_in(dir.path(), &["other".into()]).0, 2);
}

/// A `ready` store holding `records` records and as many journal entries, closed.
fn ready_file(dir: &Path, records: usize) {
    let mut store = store_in(dir);
    let lease = ready(&mut store);
    for index in 0..records {
        call(
            &mut store,
            "store_write",
            json!({
                "lease": lease,
                "puts": [{ "table": "notes", "id": format!("n{index}"), "value": format!("{{\"id\":\"n{index}\"}}") }],
                "journal": { "seq": index + 1, "entry": format!("{{\"seq\":{}}}", index + 1) }
            }),
        )
        .unwrap();
    }
    assert!(store.close(), "a cleanly closed file is whole");
}

#[test]
fn p6_d8_store_backup_copies_while_a_writer_writes_and_refuses_an_existing_out() {
    let dir = tempfile::tempdir().unwrap();
    ready_file(dir.path(), 50);
    // A writer on its own connection, writing while the copy runs.
    let writing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let writer = {
        let dir = dir.path().to_path_buf();
        let writing = writing.clone();
        std::thread::spawn(move || {
            let mut store = store_in(&dir);
            let lease = call(&mut store, "store_open", json!({})).unwrap()["lease"]
                .as_str()
                .unwrap()
                .to_string();
            let mut seq = 51;
            while writing.load(std::sync::atomic::Ordering::SeqCst) {
                call(
                    &mut store,
                    "store_write",
                    json!({
                        "lease": lease,
                        "puts": [{ "table": "notes", "id": format!("w{seq}"), "value": "{}" }],
                        "journal": { "seq": seq, "entry": "{}" }
                    }),
                )
                .unwrap();
                seq += 1;
            }
        })
    };
    std::thread::sleep(Duration::from_millis(50));
    let out = dir.path().join("copy.sqlite");
    let report = store_backup::backup(dir.path(), &out).expect("a copy");
    writing.store(false, std::sync::atomic::Ordering::SeqCst);
    writer.join().unwrap();
    // One consistent snapshot: as many records as journal entries, at least what was there before.
    assert!(report["records"].as_i64().unwrap() >= 50);
    assert_eq!(report["records"], report["journal"]);
    assert_eq!(
        report["bytes"].as_u64().unwrap(),
        std::fs::metadata(&out).unwrap().len()
    );
    let copy = Connection::open(&out).unwrap();
    let check: String = copy
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    let mode: String = copy
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "delete", "the copy is one file");
    drop(copy);
    // An existing `--out` is refused and never removed.
    std::fs::write(dir.path().join("taken"), b"mine").unwrap();
    assert!(store_backup::backup(dir.path(), &dir.path().join("taken")).is_err());
    assert_eq!(std::fs::read(dir.path().join("taken")).unwrap(), b"mine");
    let (status, _) = store_backup::run_in(
        dir.path(),
        &["backup".into(), "--out".into(), out.display().to_string()],
    );
    assert_eq!(status, 1);
}

/// Overwrites the store's pages after the first, so a copy of it fails `integrity_check`.
fn corrupt(dir: &Path) {
    let path = dir.join(FILE);
    let mut bytes = std::fs::read(&path).unwrap();
    assert!(bytes.len() > 4096 * 2, "pages to corrupt");
    for byte in &mut bytes[4096 + 100..] {
        *byte = 0x5a;
    }
    std::fs::write(&path, bytes).unwrap();
}

#[test]
fn p6_d8_a_failed_store_backup_removes_its_partial_copy() {
    let dir = tempfile::tempdir().unwrap();
    ready_file(dir.path(), 200);
    corrupt(dir.path());
    let out = dir.path().join("copy.sqlite");
    assert!(store_backup::backup(dir.path(), &out).is_err());
    assert!(!out.exists(), "no partial copy is left");
    // A missing file and another program's are refused before any copy.
    let empty = tempfile::tempdir().unwrap();
    assert!(store_backup::backup(empty.path(), &empty.path().join("copy")).is_err());
    assert!(!empty.path().join("copy").exists());
}

fn at(millis: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(millis)
}

fn copies(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.join(BACKUPS))
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn p6_d8_the_names_sort_as_the_times_do() {
    assert_eq!(copy_name(at(0)), "loam-19700101T000000000Z.sqlite");
    assert_eq!(
        copy_name(at(1_795_000_000_123)),
        "loam-20261118T110640123Z.sqlite"
    );
    assert_eq!(
        store_backup::iso_time(at(1_795_000_000_123)),
        "2026-11-18T11:06:40.123Z"
    );
    assert_eq!(
        store_backup::iso_time(at(951_782_400_000)),
        "2000-02-29T00:00:00.000Z"
    );
    assert!(is_copy_name("loam-20261118T104640123Z.sqlite", false));
    assert!(is_copy_name(
        "loam-20261118T104640123Z.sqlite.partial",
        true
    ));
    for other in [
        "loam-20261118T104640123Z.sqlite.partial",
        "loam-2026111T104640123Z.sqlite",
        "loam-20261118X104640123Z.sqlite",
        "loam-20261118T104640123Z.sqlite-wal",
        "mine.sqlite",
    ] {
        assert!(!is_copy_name(other, false), "{other}");
    }
}

#[test]
fn p6_d8_the_automatic_backup_keeps_five_and_never_prunes_the_copy_just_made() {
    let dir = tempfile::tempdir().unwrap();
    ready_file(dir.path(), 3);
    let connection = open_file(dir.path()).unwrap();
    std::fs::create_dir_all(dir.path().join(BACKUPS)).unwrap();
    std::fs::write(dir.path().join(BACKUPS).join("mine.txt"), b"keep").unwrap();
    std::fs::write(
        dir.path().join(BACKUPS).join("loam-1.sqlite"),
        b"not a copy's name",
    )
    .unwrap();
    for start in 1..=6u64 {
        let made = auto_backup(&connection, dir.path(), at(start * 1000)).expect("a copy");
        assert!(made.ok);
        assert_eq!(made.at, store_backup::iso_time(at(start * 1000)));
    }
    let names = copies(dir.path());
    let made: Vec<_> = names
        .iter()
        .filter(|name| is_copy_name(name, false))
        .collect();
    assert_eq!(made.len(), 5, "{names:?}");
    assert_eq!(made[0], &copy_name(at(2000)));
    assert!(names.contains(&"mine.txt".to_string()));
    assert!(names.contains(&"loam-1.sqlite".to_string()));
    // Each copy reads back equal to the store.
    let copy = Connection::open(dir.path().join(BACKUPS).join(copy_name(at(6000)))).unwrap();
    let check: String = copy
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    let rows: Vec<String> = copy
        .prepare("SELECT value FROM records ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        ["{\"id\":\"n0\"}", "{\"id\":\"n1\"}", "{\"id\":\"n2\"}"]
    );
    drop(copy);
    // A clock set back: the new copy is the oldest by its name, and is kept beside the five.
    assert!(auto_backup(&connection, dir.path(), at(500)).unwrap().ok);
    let made = copies(dir.path())
        .into_iter()
        .filter(|name| is_copy_name(name, false))
        .collect::<Vec<_>>();
    assert_eq!(made.len(), 6);
    assert_eq!(made[0], copy_name(at(500)));
    // A name already taken, `.partial` or not, is skipped and never overwritten.
    assert_eq!(auto_backup(&connection, dir.path(), at(6000)), None);
    std::fs::write(
        dir.path()
            .join(BACKUPS)
            .join(format!("{}.partial", copy_name(at(7000)))),
        b"x",
    )
    .unwrap();
    assert_eq!(auto_backup(&connection, dir.path(), at(7000)), None);
    // A leftover `.partial` is deleted at the next start, and nothing else.
    store_backup::sweep_partials(dir.path());
    let names = copies(dir.path());
    assert!(!names.iter().any(|name| name.ends_with(".partial")));
    assert!(names.contains(&"mine.txt".to_string()));
}

#[cfg(unix)]
#[test]
fn p6_d8_the_backups_folder_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    ready_file(dir.path(), 1);
    let connection = open_file(dir.path()).unwrap();
    assert!(auto_backup(&connection, dir.path(), at(1000)).unwrap().ok);
    let folder = std::fs::metadata(dir.path().join(BACKUPS))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(folder & 0o777, 0o700);
    let copy = std::fs::metadata(dir.path().join(BACKUPS).join(copy_name(at(1000))))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(copy & 0o777, 0o600);
}

#[test]
fn p6_d8_a_failed_automatic_backup_keeps_the_older_copies_and_answers_ok_false() {
    let dir = tempfile::tempdir().unwrap();
    ready_file(dir.path(), 200);
    {
        let connection = open_file(dir.path()).unwrap();
        assert!(auto_backup(&connection, dir.path(), at(1000)).unwrap().ok);
        connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .unwrap();
    }
    corrupt(dir.path());
    let connection = Connection::open(dir.path().join(FILE)).unwrap();
    let failed = auto_backup(&connection, dir.path(), at(2000)).expect("an answer");
    assert_eq!(
        failed,
        LastBackup {
            at: store_backup::iso_time(at(2000)),
            ok: false
        }
    );
    assert_eq!(failed.to_value(), json!({ "at": failed.at, "ok": false }));
    assert_eq!(copies(dir.path()), [copy_name(at(1000))]);
}

#[test]
fn p6_d8_no_copy_for_a_missing_refused_or_unready_file_or_another_mode() {
    // Missing: the start makes the file, and copies nothing.
    let missing = tempfile::tempdir().unwrap();
    let handle = start(missing.path(), true, false);
    let opened = handle.call_blocking(Command::Open, b"{}".to_vec()).unwrap();
    assert_eq!(opened["lastBackup"], Value::Null);
    handle.close();
    assert!(!missing.path().join(BACKUPS).exists());
    // Not ready: the file exists, `empty`.
    let handle = start(missing.path(), true, false);
    assert_eq!(
        handle.call_blocking(Command::Open, b"{}".to_vec()).unwrap()["lastBackup"],
        Value::Null
    );
    handle.close();
    assert!(copies(missing.path()).is_empty());
    // Refused: no store, and no copy.
    let refused = tempfile::tempdir().unwrap();
    Connection::open(refused.path().join(FILE))
        .unwrap()
        .execute_batch("PRAGMA user_version = 2;")
        .unwrap();
    let handle = start(refused.path(), true, false);
    assert_eq!(handle.failure(), Some(UNAVAILABLE));
    assert!(!refused.path().join(BACKUPS).exists());
    // Ready, in a mode other than the default (the harness): no copy. In the default mode: one, at this start.
    let ready_dir = tempfile::tempdir().unwrap();
    ready_file(ready_dir.path(), 2);
    start(ready_dir.path(), false, false).close();
    assert!(copies(ready_dir.path()).is_empty());
    let handle = start(ready_dir.path(), true, true);
    let opened = handle.call_blocking(Command::Open, b"{}".to_vec()).unwrap();
    assert_eq!(opened["lastBackup"]["ok"], true);
    assert_eq!(opened["sharedWebviewStore"], true);
    handle.close();
    assert_eq!(copies(ready_dir.path()).len(), 1);
    // A cleanly closed file is whole without its `-wal`.
    let wal = ready_dir.path().join("loam.sqlite-wal");
    assert!(!wal.exists() || std::fs::metadata(&wal).unwrap().len() == 0);
}

#[test]
fn p6_d8_the_data_store_identifier_and_the_macos_version() {
    let dir = tempfile::tempdir().unwrap();
    let identifier = store_backup::data_store_identifier(dir.path());
    assert_eq!(identifier, store_backup::data_store_identifier(dir.path()));
    let other = tempfile::tempdir().unwrap();
    assert_ne!(
        identifier,
        store_backup::data_store_identifier(other.path())
    );
    let plist = "<dict>\n\t<key>ProductName</key>\n\t<string>macOS</string>\n\t<key>ProductVersion</key>\n\t<string>14.6.1</string>\n</dict>";
    assert_eq!(store_backup::macos_major(plist), Some(14));
    assert_eq!(
        store_backup::macos_major(&plist.replace("14.6.1", "13.7")),
        Some(13)
    );
    assert_eq!(store_backup::macos_major("<dict></dict>"), None);
    // Elsewhere, and on macOS without `LOAM_DESKTOP_DATA_DIR`, the webview's store is its own.
    assert!(!store_backup::shared_webview_store(false));
    if !cfg!(target_os = "macos") {
        assert!(!store_backup::shared_webview_store(true));
    }
}

#[test]
fn p6_d8_an_exit_checkpoint_a_reader_blocks_is_reported_not_whole() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = ready(&mut store);
    put(&mut store, &lease, "t", "a", "{}");
    // A tool reading the live file, holding its snapshot across the app's next write.
    let reader =
        Connection::open_with_flags(dir.path().join(FILE), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    reader.execute_batch("BEGIN").unwrap();
    let seen: i64 = reader
        .query_row("SELECT count(*) FROM records", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seen, 1);
    put(&mut store, &lease, "t", "b", "{}");
    assert!(
        !store.close(),
        "the reader's snapshot keeps the last frames in the -wal"
    );
    reader.execute_batch("COMMIT").unwrap();
    drop(reader);
    // Nothing was lost: the -wal still holds what the checkpoint could not fold in.
    let mut reopened = store_in(dir.path());
    let lease = call(&mut reopened, "store_open", json!({})).unwrap()["lease"]
        .as_str()
        .unwrap()
        .to_string();
    let count = call(
        &mut reopened,
        "store_read",
        json!({ "lease": lease, "op": { "count": {} } }),
    )
    .unwrap();
    assert_eq!(count["records"], json!({ "t": 2 }));
}

#[test]
fn p6_d8_a_record_deeper_than_json1_reads_is_stored_and_a_candidate() {
    let deep = format!(
        r#"{{"id":"d","status":"a","x":{}{}}}"#,
        "[".repeat(1_001),
        "]".repeat(1_001)
    );
    let answer = query_rows(
        &[("d", &deep), ("e", r#"{"id":"e","status":"a"}"#)],
        json!([["status", "a"]]),
        json!({ "limit": 1 }),
    );
    assert_eq!(
        answer["complete"], false,
        "SQLite cannot read it, so nothing is paged"
    );
    assert_eq!(answer["rows"], json!([deep, r#"{"id":"e","status":"a"}"#]));
}

#[test]
fn p6_d8_a_query_names_at_most_64_keys_and_a_body_over_the_bound_is_never_written_out() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = store_in(dir.path());
    let lease = ready(&mut store);
    let keys = |n: usize| {
        (0..n)
            .map(|index| json!([format!("k{index}"), "v"]))
            .collect::<Vec<_>>()
    };
    assert!(
        call(
            &mut store,
            "store_read",
            json!({ "lease": lease, "op": { "query": { "table": "t", "filters": keys(64) } } }),
        )
        .is_ok()
    );
    assert_eq!(
        code(call(
            &mut store,
            "store_read",
            json!({ "lease": lease, "op": { "query": { "table": "t", "filters": keys(65) } } }),
        )),
        STORAGE_ERROR
    );
    let big = json!({ "lease": lease, "puts": [{ "table": "t", "id": "x", "value": "x".repeat(MAX_REQUEST) }] });
    assert_eq!(bounded_json(&big).unwrap_err().code, REQUEST_TOO_LARGE);
    assert!(bounded_json(&json!({ "lease": lease })).is_ok());
    let handle = StoreHandle::start(store);
    assert_eq!(
        code(handle.call_blocking(Command::Write, vec![b' '; MAX_REQUEST + 1])),
        REQUEST_TOO_LARGE
    );
    handle.close();
}
