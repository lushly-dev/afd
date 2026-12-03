//! The embedded task store (`state::SqliteTasks`): owner-checked lookups, the space checked
//! before anything is decoded, limits with eviction, leases lost once, what asking a person in a
//! task keeps (read by a second handle, applied atomically, gone with its task), and the
//! migrations from versions 1, 2 and 3.

use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::tempdir;
use umbel_store::state::{
    DEFAULT_TASK_RETENTION_MS, TaskAnswer, TaskCreateOutcome, TaskInput, TaskLease, TaskLimits,
    TaskQuestion, TaskRecord, TaskRenewal, TaskStatus, TaskStore, TaskUpdate, task_lost_result,
};
use umbel_store_embedded::state::SqliteTasks;

const LIMITS: TaskLimits = TaskLimits {
    max_per_owner: 2,
    max_total: 3,
};
const RENEWAL: TaskRenewal = TaskRenewal {
    lease_ms: 10_000,
    below_ms: 9_000,
};
const TTL: u64 = 60_000;

fn task(id: &str, owner: &str, created_ms: i64, mutation: bool) -> TaskRecord {
    TaskRecord {
        id: id.into(),
        owner_digest: owner.into(),
        owner: json!({ "effectivePrincipal": owner }),
        command: "demo-run".into(),
        space: "main".into(),
        readers: vec!["reader:space".into(), "reader:group".into()],
        mutation,
        status: TaskStatus::Working,
        status_message: None,
        created_ms,
        updated_ms: created_ms,
        ttl_ms: TTL,
        expires_ms: created_ms + TTL as i64,
        poll_interval_ms: 1_000,
        cancel_requested: false,
        lease: Some(TaskLease {
            process: "p-one".into(),
            until_ms: created_ms + 10_000,
        }),
        result: None,
        error: None,
        input: TaskInput::default(),
    }
}

fn at(now: i64) -> impl Fn() -> i64 + Sync {
    move || now
}

fn done(store: &SqliteTasks, id: &str, owner: &str, now: i64) {
    let change = TaskUpdate::Completed {
        result: json!({ "isError": false, "which": "plain" }),
        mutation_result: json!({ "isError": false, "which": "mutation" }),
        unstarted_result: json!({ "isError": false, "which": "unstarted" }),
        approval_refusal: false,
        updated_ms: now,
        ttl_ms: None,
    };
    assert!(store.update(id, owner, &change, &at(now)).unwrap());
}

#[test]
fn a_task_is_found_by_its_id_and_its_owner_only() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("shared/tasks.sqlite3"), 1_000);
    let created = store.create(&task("t1", "ada", 1_000, false), LIMITS, &at(1_000));
    assert_eq!(created.unwrap(), TaskCreateOutcome::Created);
    let got = store.get("t1", "ada", &at(2_000), None).unwrap().unwrap();
    assert_eq!(got.owner, json!({ "effectivePrincipal": "ada" }));
    assert_eq!(got.status, TaskStatus::Working);
    assert!(store.get("t1", "bob", &at(2_000), None).unwrap().is_none());
    assert!(store.get("t2", "ada", &at(2_000), None).unwrap().is_none());
    assert_eq!(
        store.space_of("t1", "ada").unwrap().as_deref(),
        Some("main")
    );
    assert!(store.space_of("t1", "bob").unwrap().is_none());
    assert!(
        store
            .create(&task("t1", "bob", 1_500, false), LIMITS, &at(1_500))
            .is_err(),
        "an id in use is refused"
    );
}

#[test]
fn a_full_owner_or_store_evicts_the_oldest_finished_task_and_only_working_ones_refuse() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    for (id, now) in [("a1", 1_000), ("a2", 1_100)] {
        let created = store.create(&task(id, "ada", now, false), LIMITS, &at(now));
        assert_eq!(created.unwrap(), TaskCreateOutcome::Created);
    }
    let refused = store.create(&task("a3", "ada", 1_200, false), LIMITS, &at(1_200));
    assert_eq!(refused.unwrap(), TaskCreateOutcome::OwnerLimitReached);
    done(&store, "a1", "ada", 1_300);
    let created = store.create(&task("a3", "ada", 1_400, false), LIMITS, &at(1_400));
    assert_eq!(created.unwrap(), TaskCreateOutcome::Created);
    assert!(
        store.read_any_owner("a1").unwrap().is_none(),
        "a1 made room"
    );
    // Three in all: a fourth from another owner is refused while all three work.
    let created = store.create(&task("c1", "cat", 1_450, false), LIMITS, &at(1_450));
    assert_eq!(created.unwrap(), TaskCreateOutcome::Created);
    let refused = store.create(&task("b1", "bob", 1_500, false), LIMITS, &at(1_500));
    assert_eq!(refused.unwrap(), TaskCreateOutcome::TotalLimitReached);
    // A lease that ran out frees its slot: the create finishes it as lost, then evicts it.
    let created = store.create(&task("b1", "bob", 20_000, false), LIMITS, &at(20_000));
    assert_eq!(created.unwrap(), TaskCreateOutcome::Created);
}

#[test]
fn a_lost_lease_finishes_the_task_once_with_afds_result_and_a_narrower_retention() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    store
        .create(&task("t1", "ada", 1_000, true), LIMITS, &at(1_000))
        .unwrap();
    // Before its lease ends, a renewal is due only in its last 9 seconds, and only for its runner.
    assert!(
        !store
            .heartbeat("t1", "ada", "p-one", 1_500, RENEWAL)
            .unwrap()
    );
    assert!(
        !store
            .heartbeat("t1", "ada", "p-two", 2_500, RENEWAL)
            .unwrap()
    );
    assert!(
        store
            .heartbeat("t1", "ada", "p-one", 2_500, RENEWAL)
            .unwrap()
    );
    // The renewed lease runs to 12 500; read at 13 000, the task is lost.
    let lost = store.get("t1", "ada", &at(13_000), None).unwrap().unwrap();
    assert_eq!(lost.status, TaskStatus::Completed);
    assert_eq!(lost.result, Some(task_lost_result(true)));
    assert_eq!(lost.lease, None);
    assert_eq!(
        lost.ttl_ms,
        TTL.min((12_000 + DEFAULT_TASK_RETENTION_MS) as u64)
    );
    assert!(
        !store
            .heartbeat("t1", "ada", "p-one", 13_000, RENEWAL)
            .unwrap()
    );
    // A finished task is never changed again.
    let change = TaskUpdate::CancelRequested;
    assert!(!store.update("t1", "ada", &change, &at(13_100)).unwrap());
}

#[test]
fn a_finished_task_keeps_the_result_for_its_kind_of_command_and_narrows_its_retention() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    for (id, mutation) in [("plain", false), ("change", true)] {
        store
            .create(&task(id, "ada", 1_000, mutation), LIMITS, &at(1_000))
            .unwrap();
        done(&store, id, "ada", 2_000);
    }
    let which = |id: &str| -> Value {
        store
            .get(id, "ada", &at(3_000), None)
            .unwrap()
            .unwrap()
            .result
            .unwrap()["which"]
            .clone()
    };
    assert_eq!(which("plain"), "plain");
    assert_eq!(which("change"), "mutation");
    store
        .create(&task("short", "bob", 1_000, false), LIMITS, &at(1_000))
        .unwrap();
    let cancelled = TaskUpdate::Cancelled {
        updated_ms: 2_000,
        ttl_ms: Some(5_000),
    };
    assert!(
        store
            .update("short", "bob", &cancelled, &at(2_000))
            .unwrap()
    );
    let row = store.read_any_owner("short").unwrap().unwrap();
    assert_eq!((row.ttl_ms, row.expires_ms), (5_000, 6_000));
    // Its retention ends at 6 000: a read then finds nothing, and the row is purged.
    assert!(
        store
            .get("short", "bob", &at(6_000), None)
            .unwrap()
            .is_none()
    );
    assert!(store.read_any_owner("short").unwrap().is_none());
    assert_eq!(store.purge_expired(i64::MAX).unwrap(), 2);
}

#[test]
fn a_space_the_caller_may_not_read_hides_the_task_before_anything_is_decoded_or_settled() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    store
        .create(&task("t1", "ada", 1_000, false), LIMITS, &at(1_000))
        .unwrap();
    // A result the store cannot decode, and a lease long gone.
    Connection::open(&path)
        .unwrap()
        .execute("UPDATE tasks4 SET error = 'not json' WHERE id = 't1'", [])
        .unwrap();
    let hidden = |_: &str, _: &[String]| false;
    assert!(
        store
            .get("t1", "ada", &at(50_000), Some(&hidden))
            .unwrap()
            .is_none()
    );
    let raw: (String, Option<i64>) = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT status, lease_until_ms FROM tasks4 WHERE id = 't1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(raw, ("working".to_owned(), Some(11_000)), "nothing settled");
    let missing_reader = |space: &str, readers: &[String]| {
        space == "main" && readers.iter().all(|r| r == "reader:space")
    };
    assert!(
        store
            .get("t1", "ada", &at(50_000), Some(&missing_reader))
            .unwrap()
            .is_none()
    );
    let shown = |space: &str, readers: &[String]| {
        space == "main"
            && readers
                .iter()
                .all(|r| r == "reader:space" || r == "reader:group")
    };
    assert!(store.get("t1", "ada", &at(50_000), Some(&shown)).is_err());
}

#[test]
fn a_version_1_store_loses_its_rows_and_keeps_its_name_as_an_empty_view() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    {
        let old = Connection::open(&path).unwrap();
        old.execute_batch(
            "CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_key TEXT, space TEXT);
             INSERT INTO tasks VALUES ('old', 'k', 'main');
             PRAGMA user_version = 1;",
        )
        .unwrap();
    }
    let store = SqliteTasks::new(&path, 1_000);
    assert_eq!(store.purge_expired(0).unwrap(), 0);
    let check = Connection::open(&path).unwrap();
    let version: i64 = check
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    let kind: String = check
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'tasks'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let kind2: String = check
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'tasks2'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        (version, kind.as_str(), kind2.as_str()),
        (4, "view", "view")
    );
    let seen: i64 = check
        .query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seen, 0);
}

#[test]
fn a_version_2_store_loses_its_rows_and_keeps_its_name_as_an_empty_view() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE tasks2 (
             id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
             command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
             status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
             updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
             content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
             cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
             lease_until_ms INTEGER, result TEXT, error TEXT
         ) WITHOUT ROWID;
         CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;
         INSERT INTO tasks2 VALUES (
             'old2', 'k', '{}', 'demo-run', 'main', 0, 'working', NULL, 1, 1, 100, 101, 101, 10,
             0, 'p', 20, NULL, NULL
         );
         PRAGMA user_version = 2;",
    )
    .unwrap();
    let store = SqliteTasks::new(&path, 1_000);
    assert_eq!(store.purge_expired(0).unwrap(), 0);
    let version: i64 = old
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    let kind2: String = old
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'tasks2'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!((version, kind2.as_str()), (4, "view"));
    // Version 2's own query, including `content_until_ms`, reads nothing on the held connection.
    let seen: i64 = old
        .query_row(
            "SELECT COUNT(content_until_ms) FROM tasks2 WHERE id = 'old2' AND owner_key = 'k'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(seen, 0);
    let seen_v1: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seen_v1, 0);
}

#[test]
fn an_id_still_held_is_refused_before_anything_is_evicted_for_it() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    let one = TaskLimits {
        max_per_owner: 1,
        max_total: 8,
    };
    store
        .create(&task("t1", "ada", 1_000, false), one, &at(1_000))
        .unwrap();
    done(&store, "t1", "ada", 1_100);
    let again = store.create(&task("t1", "ada", 1_200, false), one, &at(1_200));
    assert!(
        matches!(again, Err(umbel_store::state::StateError::Conflict(_))),
        "{again:?}"
    );
    let kept = store.read_any_owner("t1").unwrap().unwrap();
    assert_eq!(
        kept.status,
        TaskStatus::Completed,
        "the finished task is kept"
    );
}

#[test]
fn a_progress_message_the_host_does_not_keep_changes_nothing_and_still_purges() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    store
        .create(&task("gone", "bob", 1_000, false), LIMITS, &at(1_000))
        .unwrap();
    done(&store, "gone", "bob", 1_100);
    store
        .create(&task("t1", "ada", 50_000, false), LIMITS, &at(50_000))
        .unwrap();
    let discarded = TaskUpdate::Progress {
        message: None,
        names: None,
        updated_ms: 70_000,
    };
    assert!(store.update("t1", "ada", &discarded, &at(70_000)).unwrap());
    let row = store.read_any_owner("t1").unwrap().unwrap();
    assert_eq!((row.status_message, row.updated_ms), (None, 50_000));
    assert!(
        store.read_any_owner("gone").unwrap().is_none(),
        "purged at 70 000"
    );
}

#[test]
fn malformed_readers_hides_task_as_unknown_without_settling_and_preserves_db_errors() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    let roomy = TaskLimits {
        max_per_owner: 8,
        max_total: 16,
    };
    for (id, bad) in [
        ("bad-json", "not json"),
        ("bad-elem", "[123]"),
        ("bad-obj", "{}"),
    ] {
        assert_eq!(
            store
                .create(&task(id, "ada", 1_000, false), roomy, &at(1_000))
                .unwrap(),
            TaskCreateOutcome::Created
        );
        Connection::open(&path)
            .unwrap()
            .execute("UPDATE tasks4 SET readers = ?1 WHERE id = ?2", [bad, id])
            .unwrap();
        let allow_all = |_: &str, _: &[String]| true;
        // Caller-facing lookup returns Ok(None), never a store error, and leaves the dead lease
        // untouched.
        assert!(
            store
                .get(id, "ada", &at(50_000), Some(&allow_all))
                .unwrap()
                .is_none(),
            "{id} ({bad}) must answer as unknown on caller-facing get"
        );
        let raw: (String, Option<i64>) = Connection::open(&path)
            .unwrap()
            .query_row(
                "SELECT status, lease_until_ms FROM tasks4 WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(raw, ("working".to_owned(), Some(11_000)), "{id} unsettled");
        // Internal lookup without access_allowed still surfaces the corrupt column error.
        assert!(store.get(id, "ada", &at(50_000), None).is_err());
    }
}

#[test]
fn wal_truncation_retries_after_a_held_snapshot_releases() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE tasks2 (
             id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
             command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
             status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
             updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
             content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
             cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
             lease_until_ms INTEGER, result TEXT, error TEXT
         ) WITHOUT ROWID;
         CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;
         INSERT INTO tasks2 VALUES (
             'old2', 'k', '{}', 'demo-run', 'main', 0, 'completed', NULL, 1, 1, 100, 101, 101,
             10, 0, NULL, NULL, '{\"canary\":\"wal-retry-secret\"}', NULL
         );
         PRAGMA user_version = 2;",
    )
    .unwrap();
    // Hold an open read snapshot on the v2 database so migration's checkpoint hits BUSY.
    old.execute_batch("BEGIN DEFERRED;").unwrap();
    let before: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks2", [], |row| row.get(0))
        .unwrap();
    assert_eq!(before, 1);

    let store = SqliteTasks::new(&path, 1_000);
    assert_eq!(store.purge_expired(0).unwrap(), 0);
    assert!(
        store.truncation_owed(),
        "held snapshot must leave WAL truncation owed"
    );

    // Release the snapshot; the next write retries truncation even when it purges zero rows.
    old.execute_batch("COMMIT;").unwrap();
    drop(old);
    assert_eq!(store.purge_expired(0).unwrap(), 0);
    assert!(
        !store.truncation_owed(),
        "WAL truncation must clear once the snapshot releases"
    );
    let wal = std::fs::read(path.with_extension("sqlite3-wal")).unwrap_or_default();
    assert!(
        !String::from_utf8_lossy(&wal).contains("wal-retry-secret"),
        "WAL must not retain dropped v2 bytes after retry"
    );
}

// ── Asking a person in a task (AFD `tasks` 1.1, D231) ──────────────────────────────────────────

/// A task that asks: its handler not started, `snapshot` its validated input when it is gated.
fn asking(id: &str, owner: &str, created_ms: i64, snapshot: Option<Value>) -> TaskRecord {
    let mut record = task(id, owner, created_ms, true);
    record.input.handler_started = Some(false);
    record.input.snapshot = snapshot;
    record
}

fn question(key: &str, expires_ms: i64) -> TaskUpdate {
    TaskUpdate::InputRequested {
        question: TaskQuestion {
            key: key.into(),
            expires_ms,
            answered: false,
            body: json!({
                "request": { "method": "elicitation/create", "params": { "mode": "form" } },
                "privateState": { "gate": "confirm", "nonce": "private-canary" },
            }),
        },
        status_message: Some("Waiting for confirmation of 'demo-run'".into()),
        names: Some("demo-run".into()),
        updated_ms: created_ms_of(key),
    }
}

/// Any time after the tasks below were created.
fn created_ms_of(_key: &str) -> i64 {
    1_500
}

fn answer(key: &str, at_ms: i64, confirm: bool) -> TaskUpdate {
    TaskUpdate::InputAnswered {
        answer: TaskAnswer {
            key: key.into(),
            at_ms,
            response: json!({ "action": "accept", "content": { "confirm": confirm } }),
        },
    }
}

fn roomy() -> TaskLimits {
    TaskLimits {
        max_per_owner: 64,
        max_total: 256,
    }
}

#[test]
fn what_asking_keeps_is_read_by_a_second_handle_on_the_same_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("shared/tasks.sqlite3");
    // Two handles on one file, as two processes behind one URL hold it.
    let one = SqliteTasks::new(&path, 1_000);
    let two = SqliteTasks::new(&path, 1_000);
    let input = json!({ "space": "main", "target": "snapshot-canary" });
    one.create(
        &asking("t1", "ada", 1_000, Some(input.clone())),
        LIMITS,
        &at(1_000),
    )
    .unwrap();
    let seen = two.get("t1", "ada", &at(1_100), None).unwrap().unwrap();
    assert_eq!(seen.input.handler_started, Some(false));
    assert_eq!(seen.input.snapshot, Some(input.clone()));
    assert!(seen.input.question.is_none() && seen.input.answer.is_none());

    // Asked on one handle: the question, its private state included, is read on the other.
    assert!(
        one.update("t1", "ada", &question("confirm-k1", 9_000), &at(1_500))
            .unwrap()
    );
    let asked = two.get("t1", "ada", &at(1_600), None).unwrap().unwrap();
    assert_eq!(asked.status, TaskStatus::InputRequired);
    assert_eq!(
        asked.status_message.as_deref(),
        Some("Waiting for confirmation of 'demo-run'")
    );
    let held = asked.input.question.clone().unwrap();
    assert_eq!(
        (held.key.as_str(), held.expires_ms, held.answered),
        ("confirm-k1", 9_000, false)
    );
    assert_eq!(held.body["privateState"]["nonce"], "private-canary");
    assert!(asked.lease.is_some(), "a task that asks keeps its lease");
    // Its runner renews the lease while it waits, in the lease's last stretch.
    assert!(one.heartbeat("t1", "ada", "p-one", 2_050, RENEWAL).unwrap());

    // Answered on the second handle: the runner, on the first, finds the answer.
    assert!(
        two.update("t1", "ada", &answer("confirm-k1", 2_100, true), &at(2_100))
            .unwrap()
    );
    let answered = one.get("t1", "ada", &at(2_200), None).unwrap().unwrap();
    assert_eq!(answered.status, TaskStatus::InputRequired);
    assert!(answered.input.question.as_ref().unwrap().answered);
    let got = answered.input.answer.clone().unwrap();
    assert_eq!((got.key.as_str(), got.at_ms), ("confirm-k1", 2_100));
    assert_eq!(got.response["content"]["confirm"], true);

    // Back to working, then past the handler barrier, each read on the other handle.
    assert!(
        one.update(
            "t1",
            "ada",
            &TaskUpdate::Working { updated_ms: 2_300 },
            &at(2_300)
        )
        .unwrap()
    );
    let resumed = two.get("t1", "ada", &at(2_400), None).unwrap().unwrap();
    assert_eq!(resumed.status, TaskStatus::Working);
    assert_eq!(resumed.status_message, None);
    assert!(resumed.input.question.is_none() && resumed.input.answer.is_none());
    let started = TaskUpdate::HandlerStarted { updated_ms: 2_500 };
    assert!(one.update("t1", "ada", &started, &at(2_500)).unwrap());
    assert_eq!(
        two.get("t1", "ada", &at(2_600), None)
            .unwrap()
            .unwrap()
            .input
            .handler_started,
        Some(true)
    );
    assert!(
        !two.update("t1", "ada", &started, &at(2_700)).unwrap(),
        "passed once"
    );

    // A stored approval refusal keeps its flag and the snapshot its readers are checked on.
    let refusal = TaskUpdate::Completed {
        result: json!({ "isError": true, "which": "plain" }),
        mutation_result: json!({ "isError": true, "which": "mutation" }),
        unstarted_result: json!({ "isError": true, "which": "unstarted" }),
        approval_refusal: true,
        updated_ms: 3_000,
        ttl_ms: None,
    };
    assert!(one.update("t1", "ada", &refusal, &at(3_000)).unwrap());
    let refused = two.get("t1", "ada", &at(3_100), None).unwrap().unwrap();
    assert_eq!(refused.status, TaskStatus::Completed);
    assert!(refused.input.approval_refusal);
    assert_eq!(refused.input.snapshot, Some(input));
    assert_eq!(refused.lease, None);
    // Another owner finds none of it.
    assert!(two.get("t1", "bob", &at(3_100), None).unwrap().is_none());
}

#[test]
fn only_the_first_answer_to_a_question_counts_and_only_before_it_expires() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    store
        .create(
            &asking("t1", "ada", 1_000, Some(json!({}))),
            LIMITS,
            &at(1_000),
        )
        .unwrap();
    // No question is outstanding yet.
    assert!(
        !store
            .update("t1", "ada", &answer("confirm-k1", 1_100, true), &at(1_100))
            .unwrap()
    );
    assert!(
        store
            .update("t1", "ada", &question("confirm-k1", 5_000), &at(1_500))
            .unwrap()
    );
    // Another key, an answer at or after the expiry, and another owner change nothing.
    assert!(
        !store
            .update("t1", "ada", &answer("confirm-k2", 1_600, true), &at(1_600))
            .unwrap()
    );
    assert!(
        !store
            .update("t1", "ada", &answer("confirm-k1", 5_000, true), &at(5_000))
            .unwrap()
    );
    assert!(
        !store
            .update("t1", "bob", &answer("confirm-k1", 1_600, true), &at(1_600))
            .unwrap()
    );
    assert!(
        store
            .update("t1", "ada", &answer("confirm-k1", 1_700, false), &at(1_700))
            .unwrap()
    );
    assert!(
        !store
            .update("t1", "ada", &answer("confirm-k1", 1_800, true), &at(1_800))
            .unwrap()
    );
    let row = store.read_any_owner("t1").unwrap().unwrap();
    assert_eq!(
        row.input.answer.unwrap().response["content"]["confirm"],
        false
    );
    // A cancel withdraws the question; an answer, a new question and a return to working after
    // it change nothing.
    store
        .create(
            &asking("t2", "ada", 1_000, Some(json!({}))),
            LIMITS,
            &at(1_000),
        )
        .unwrap();
    assert!(
        store
            .update("t2", "ada", &question("approval-k3", 5_000), &at(1_500))
            .unwrap()
    );
    assert!(
        store
            .update("t2", "ada", &TaskUpdate::CancelRequested, &at(1_600))
            .unwrap()
    );
    let cancelled = store.read_any_owner("t2").unwrap().unwrap();
    assert_eq!(cancelled.status, TaskStatus::Working);
    assert!(cancelled.cancel_requested && cancelled.input.question.is_none());
    for refused in [
        answer("approval-k3", 1_700, true),
        question("approval-k4", 5_000),
        TaskUpdate::Working { updated_ms: 1_700 },
        TaskUpdate::HandlerStarted { updated_ms: 1_700 },
    ] {
        assert!(
            !store.update("t2", "ada", &refused, &at(1_700)).unwrap(),
            "{refused:?}"
        );
    }
    // Its runner's completion ends it as cancelled: the handler never started.
    let completed = TaskUpdate::Completed {
        result: json!({ "isError": false, "which": "plain" }),
        mutation_result: json!({ "isError": false, "which": "mutation" }),
        unstarted_result: json!({ "isError": false, "which": "unstarted" }),
        approval_refusal: false,
        updated_ms: 1_800,
        ttl_ms: None,
    };
    assert!(store.update("t2", "ada", &completed, &at(1_800)).unwrap());
    let ended = store.read_any_owner("t2").unwrap().unwrap();
    assert_eq!((ended.status, ended.result), (TaskStatus::Cancelled, None));
}

#[test]
fn two_answers_at_once_from_two_handles_record_one() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let setup = SqliteTasks::new(&path, 5_000);
    for round in 0..16 {
        let id = format!("race-{round}");
        setup
            .create(
                &asking(&id, "ada", 1_000, Some(json!({}))),
                roomy(),
                &at(1_000),
            )
            .unwrap();
        assert!(
            setup
                .update(&id, "ada", &question("confirm-k", 9_000), &at(1_500))
                .unwrap()
        );
        let barrier = std::sync::Barrier::new(2);
        let (first, second) = std::thread::scope(|scope| {
            let race = |confirm: bool| {
                let (path, id, barrier) = (&path, &id, &barrier);
                scope.spawn(move || {
                    let handle = SqliteTasks::new(path, 5_000);
                    handle.purge_expired(0).unwrap();
                    barrier.wait();
                    handle
                        .update(id, "ada", &answer("confirm-k", 2_000, confirm), &at(2_000))
                        .unwrap()
                })
            };
            let first = race(true);
            let second = race(false);
            (first.join().unwrap(), second.join().unwrap())
        });
        assert!(first ^ second, "round {round}: exactly one answer counts");
        let kept = setup
            .read_any_owner(&id)
            .unwrap()
            .unwrap()
            .input
            .answer
            .unwrap();
        assert_eq!(
            kept.response["content"]["confirm"],
            json!(first),
            "round {round}"
        );
    }
}

#[test]
fn the_handler_barrier_and_a_cancel_from_two_handles_are_ordered() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let setup = SqliteTasks::new(&path, 5_000);
    for round in 0..24 {
        let id = format!("race-{round}");
        setup
            .create(
                &asking(&id, "ada", 1_000, Some(json!({}))),
                roomy(),
                &at(1_000),
            )
            .unwrap();
        let barrier = std::sync::Barrier::new(2);
        let (started, cancelled) = std::thread::scope(|scope| {
            let race = |change: TaskUpdate| {
                let (path, id, barrier) = (&path, &id, &barrier);
                scope.spawn(move || {
                    let handle = SqliteTasks::new(path, 5_000);
                    handle.purge_expired(0).unwrap();
                    barrier.wait();
                    handle.update(id, "ada", &change, &at(2_000)).unwrap()
                })
            };
            let started = race(TaskUpdate::HandlerStarted { updated_ms: 2_000 });
            let cancelled = race(TaskUpdate::CancelRequested);
            (started.join().unwrap(), cancelled.join().unwrap())
        });
        assert!(
            cancelled,
            "a cancel of an unfinished task is always recorded"
        );
        let row = setup.read_any_owner(&id).unwrap().unwrap();
        assert!(row.cancel_requested);
        // The barrier passed exactly when the cancel came after it.
        // Either order may win; never a handler started after a recorded cancel.
        assert_eq!(row.input.handler_started, Some(started), "round {round}");
    }
}

#[test]
fn a_gated_task_s_input_goes_with_its_task_and_other_tasks_keep_none() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    let canary = |name: &str| json!({ "target": format!("{name}-input-canary") });
    // A task that asks but is not gated, and a task of a host that does not ask, keep no input.
    store
        .create(&asking("plain", "ada", 1_000, None), roomy(), &at(1_000))
        .unwrap();
    store
        .create(&task("old", "ada", 1_000, true), roomy(), &at(1_000))
        .unwrap();
    let raw = |id: &str| -> (Option<i64>, Option<String>) {
        Connection::open(&path)
            .unwrap()
            .query_row(
                "SELECT handler_started, input_snapshot FROM tasks4 WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    };
    assert_eq!(raw("plain"), (Some(0), None));
    assert_eq!(raw("old"), (None, None));
    // A gated task keeps its input however it ends, its lease run out included, until its
    // retention ends, as AFD's record keeps it (D231).
    for (id, end) in [
        ("done", Some(false)),
        ("failed", None),
        ("lost", None),
        ("refused", Some(true)),
    ] {
        store
            .create(
                &asking(id, "ada", 1_000, Some(canary(id))),
                roomy(),
                &at(1_000),
            )
            .unwrap();
        let change = match (id, end) {
            ("failed", _) => TaskUpdate::Failed {
                error: json!({ "code": -32603, "message": "Internal error" }),
                updated_ms: 2_000,
                ttl_ms: Some(30_000),
            },
            ("lost", _) => continue,
            (_, refusal) => TaskUpdate::Completed {
                result: json!({ "isError": true }),
                mutation_result: json!({ "isError": true }),
                unstarted_result: json!({ "isError": true }),
                approval_refusal: refusal == Some(true),
                updated_ms: 2_000,
                ttl_ms: Some(30_000),
            },
        };
        assert!(store.update(id, "ada", &change, &at(2_000)).unwrap());
    }
    for id in ["done", "failed", "refused"] {
        assert!(
            raw(id).1.unwrap().contains(&format!("{id}-input-canary")),
            "{id}"
        );
    }
    let lost = store
        .get("lost", "ada", &at(20_000), None)
        .unwrap()
        .unwrap();
    assert_eq!(lost.result, Some(task_lost_result(true)));
    assert_eq!(lost.input.snapshot, Some(canary("lost")));
    assert!(raw("lost").1.unwrap().contains("lost-input-canary"));
    // The finished tasks' retention ends at 31 000, the lost one's at 61 000: each purge takes
    // their input from the database and, once the log is truncated, from its log.
    assert_eq!(store.purge_expired(31_000).unwrap(), 3);
    for id in ["done", "failed", "refused"] {
        assert!(store.read_any_owner(id).unwrap().is_none(), "{id}");
    }
    assert!(store.read_any_owner("lost").unwrap().is_some());
    // With it go the two tasks that kept none, made at 1 000 for the full TTL.
    assert_eq!(store.purge_expired(61_000).unwrap(), 3);
    assert!(store.read_any_owner("lost").unwrap().is_none());
    assert!(!store.truncation_owed());
    for file in [path.clone(), path.with_extension("sqlite3-wal")] {
        let bytes = std::fs::read(&file).unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
        for id in ["done", "failed", "lost", "refused"] {
            assert!(
                !text.contains(&format!("{id}-input-canary")),
                "{id}'s input in {}",
                file.display()
            );
        }
    }
}

#[test]
fn a_new_task_has_asked_nothing() {
    let dir = tempdir().unwrap();
    let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 1_000);
    let mut asked = asking("t1", "ada", 1_000, None);
    asked.input.question = Some(TaskQuestion {
        key: "confirm-k".into(),
        expires_ms: 9_000,
        answered: false,
        body: json!({}),
    });
    assert!(store.create(&asked, LIMITS, &at(1_000)).is_err());
    let mut refused = asking("t2", "ada", 1_000, None);
    refused.input.approval_refusal = true;
    assert!(store.create(&refused, LIMITS, &at(1_000)).is_err());
}

/// Version 3's own open, as its host ran it.
const V3_OPEN: &str = "BEGIN IMMEDIATE;
     CREATE TABLE IF NOT EXISTS tasks3 (
         id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
         command TEXT NOT NULL, space TEXT NOT NULL, readers TEXT NOT NULL,
         mutation INTEGER NOT NULL, status TEXT NOT NULL, status_message TEXT,
         created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
         expires_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
         cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
         lease_until_ms INTEGER, result TEXT, error TEXT
     ) WITHOUT ROWID;
     CREATE INDEX IF NOT EXISTS tasks3_owner ON tasks3 (owner_key);
     CREATE INDEX IF NOT EXISTS tasks3_expires ON tasks3 (expires_ms);
     COMMIT;";

#[test]
fn an_export_reads_tasks4_with_what_asking_keeps_and_a_version_3_file_not_yet_moved() {
    // `store-move --state` exports every row: a version 4 file's `tasks4`, a gated task's input
    // included, under the views `open` leaves.
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    let input = json!({ "space": "main", "target": "export-canary" });
    store
        .create(
            &asking("t1", "ada", 1_000, Some(input.clone())),
            roomy(),
            &at(1_000),
        )
        .unwrap();
    let key = "confirm-AAAAAAAAAAAAAAAAAAAAAA";
    assert!(
        store
            .update("t1", "ada", &question(key, 600_000), &at(1_500))
            .unwrap()
    );
    let kept = store.read_any_owner("t1").unwrap().unwrap();
    let exported = SqliteTasks::new(&path, 1_000).export_all().unwrap();
    assert_eq!(exported, vec![kept]);
    assert_eq!(exported[0].input.snapshot, Some(input));
    assert!(exported[0].input.question.is_some());

    // A version 3 file no version 4 host has opened yet exports its `tasks3` rows as tasks that
    // keep no input, as `open` would move them.
    let v3 = dir.path().join("v3.sqlite3");
    let old = Connection::open(&v3).unwrap();
    old.execute_batch(V3_OPEN).unwrap();
    old.execute_batch(
        "CREATE VIEW tasks2 AS SELECT id, owner_key, owner_json, command, space, mutation,
             status, status_message, created_ms, updated_ms, ttl_ms, expires_ms,
             expires_ms AS content_until_ms, poll_ms, cancel_requested, lease_process,
             lease_until_ms, result, error FROM tasks3 WHERE 0;
         CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;
         INSERT INTO tasks3 VALUES (
             'old3', 'ada', '{\"effectivePrincipal\":\"ada\"}', 'demo-run', 'main',
             '[\"reader:space\"]', 1, 'completed', 'indexing', 1000, 2000, 60000, 61000, 1000,
             0, NULL, NULL, '{\"isError\":false,\"which\":\"v3\"}', NULL
         );
         PRAGMA user_version = 3;",
    )
    .unwrap();
    drop(old);
    let exported = SqliteTasks::new(&v3, 1_000).export_all().unwrap();
    assert_eq!(exported.len(), 1);
    assert_eq!(exported[0].id, "old3");
    assert_eq!(exported[0].status_message.as_deref(), Some("indexing"));
    assert_eq!(exported[0].input, TaskInput::default());
    // Exporting opened nothing for writing: the file is still version 3's.
    let version: i64 = Connection::open(&v3)
        .unwrap()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
}

#[test]
fn a_version_3_store_s_tasks_move_to_version_4_and_its_name_stays_an_empty_view() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let old = Connection::open(&path).unwrap();
    old.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
    old.execute_batch(V3_OPEN).unwrap();
    old.execute_batch(
        "CREATE VIEW tasks2 AS SELECT id, owner_key, owner_json, command, space, mutation,
             status, status_message, created_ms, updated_ms, ttl_ms, expires_ms,
             expires_ms AS content_until_ms, poll_ms, cancel_requested, lease_process,
             lease_until_ms, result, error FROM tasks3 WHERE 0;
         CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;
         INSERT INTO tasks3 VALUES (
             'old3', 'ada', '{\"effectivePrincipal\":\"ada\"}', 'demo-run', 'main',
             '[\"reader:space\"]', 1, 'completed', 'indexing', 1000, 2000, 60000, 61000, 1000,
             0, NULL, NULL, '{\"isError\":false,\"which\":\"v3\"}', NULL
         );
         INSERT INTO tasks3 VALUES (
             'run3', 'ada', '{\"effectivePrincipal\":\"ada\"}', 'demo-run', 'main',
             '[]', 0, 'working', NULL, 1000, 1000, 60000, 61000, 1000, 0, 'p-old', 11000,
             NULL, NULL
         );
         PRAGMA user_version = 3;",
    )
    .unwrap();
    let store = SqliteTasks::new(&path, 1_000);
    let moved = store.get("old3", "ada", &at(3_000), None).unwrap().unwrap();
    assert_eq!(moved.status, TaskStatus::Completed);
    assert_eq!(moved.status_message.as_deref(), Some("indexing"));
    assert_eq!(
        moved.result,
        Some(json!({ "isError": false, "which": "v3" }))
    );
    assert_eq!(moved.readers, vec!["reader:space".to_owned()]);
    assert!(moved.mutation);
    assert_eq!(
        moved.input,
        TaskInput::default(),
        "a version 3 task asked nothing"
    );
    let running = store.read_any_owner("run3").unwrap().unwrap();
    assert_eq!(running.lease.unwrap().process, "p-old");
    // Version 4, and every older name a view.
    let check = Connection::open(&path).unwrap();
    let version: i64 = check
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    let kinds: Vec<String> = ["tasks", "tasks2", "tasks3"]
        .iter()
        .map(|name| {
            check
                .query_row(
                    "SELECT type FROM sqlite_master WHERE name = ?1",
                    [name],
                    |row| row.get(0),
                )
                .unwrap()
        })
        .collect();
    assert_eq!((version, kinds), (4, vec!["view".to_owned(); 3]));
    // The version 3 connection, held across the move, reads no task and records none.
    let seen: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks3", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seen, 0);
    assert!(
        old.execute(
            "UPDATE tasks3 SET lease_until_ms = 99999 WHERE id = 'run3'",
            []
        )
        .is_err()
    );
    assert!(
        old.execute(
            "INSERT INTO tasks3 (id, owner_key, owner_json, command, space, readers, mutation,
                 status, created_ms, updated_ms, ttl_ms, expires_ms, poll_ms)
             VALUES ('late', 'k', '{}', 'demo-run', 'main', '[]', 0, 'working', 1, 1, 1, 2, 1)",
            []
        )
        .is_err()
    );
    drop(old);
    // A version 3 host opening the store afresh cannot make its table again.
    let fresh = Connection::open(&path).unwrap();
    assert!(fresh.execute_batch(V3_OPEN).is_err());
    let _ = fresh.execute_batch("ROLLBACK");
    drop(fresh);
    // A version 3 host that read version 3 before the move and marks it again: the next open
    // restores version 4 and keeps the tasks.
    check.execute_batch("PRAGMA user_version = 3").unwrap();
    drop(check);
    let reopened = SqliteTasks::new(&path, 1_000);
    assert!(
        reopened
            .get("old3", "ada", &at(3_000), None)
            .unwrap()
            .is_some()
    );
    let version: i64 = Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 4);
}

/// The bytes of the store's database and its write-ahead log, as text.
fn files_text(path: &std::path::Path) -> String {
    [path.to_path_buf(), path.with_extension("sqlite3-wal")]
        .iter()
        .map(|file| String::from_utf8_lossy(&std::fs::read(file).unwrap_or_default()).into_owned())
        .collect()
}

/// [`question`] with its private state `canary`.
fn question_holding(key: &str, expires_ms: i64, canary: &str) -> TaskUpdate {
    let TaskUpdate::InputRequested {
        mut question,
        status_message,
        names,
        updated_ms,
    } = question(key, expires_ms)
    else {
        unreachable!()
    };
    question.body["privateState"]["nonce"] = json!(canary);
    TaskUpdate::InputRequested {
        question,
        status_message,
        names,
        updated_ms,
    }
}

#[test]
fn a_task_evicted_to_make_room_leaves_its_input_in_neither_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    let limits = TaskLimits {
        max_per_owner: 2,
        max_total: 64,
    };
    // A gated task asks, is answered and finishes: its snapshot stays on the row, and its
    // question's private state is in the log's earlier frames.
    store
        .create(
            &asking(
                "gated",
                "ada",
                1_000,
                Some(json!({ "target": "evicted-input-canary" })),
            ),
            limits,
            &at(1_000),
        )
        .unwrap();
    let key = "confirm-AAAAAAAAAAAAAAAAAAAAAA";
    assert!(
        store
            .update(
                "gated",
                "ada",
                &question_holding(key, 600_000, "evicted-private-canary"),
                &at(1_500)
            )
            .unwrap()
    );
    assert!(
        store
            .update("gated", "ada", &answer(key, 1_600, true), &at(1_600))
            .unwrap()
    );
    done(&store, "gated", "ada", 1_700);
    assert!(files_text(&path).contains("evicted-private-canary"));
    // Two more of the owner's tasks: the third evicts the finished one, nothing being purged.
    store
        .create(&task("live", "ada", 2_000, true), limits, &at(2_000))
        .unwrap();
    assert_eq!(
        store
            .create(&task("third", "ada", 2_100, true), limits, &at(2_100))
            .unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(store.read_any_owner("gated").unwrap().is_none());
    assert!(!store.truncation_owed());
    let text = files_text(&path);
    for canary in ["evicted-input-canary", "evicted-private-canary"] {
        assert!(!text.contains(canary), "{canary} is left in the files");
    }
}

#[test]
fn an_answer_held_up_by_the_write_lock_past_its_deadline_is_refused() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = Arc::new(SqliteTasks::new(&path, 30_000));
    store
        .create(
            &asking("t1", "ada", 1_000, Some(json!({}))),
            roomy(),
            &at(1_000),
        )
        .unwrap();
    let key = "confirm-AAAAAAAAAAAAAAAAAAAAAA";
    assert!(
        store
            .update("t1", "ada", &question(key, 5_000), &at(1_500))
            .unwrap()
    );
    // Another connection, as another process would, holds the write lock while the answer,
    // stamped at 4 000 by AFD's clock before the wait, waits for it.
    let holder = Connection::open(&path).unwrap();
    holder.execute_batch("BEGIN IMMEDIATE").unwrap();
    let now = Arc::new(AtomicI64::new(4_000));
    let answering = {
        let (store, now) = (Arc::clone(&store), Arc::clone(&now));
        std::thread::spawn(move || {
            store.update("t1", "ada", &answer(key, 4_000, true), &|| {
                now.load(Ordering::SeqCst)
            })
        })
    };
    // The deadline passes while the lock is held; then it is let go. The store reads its clock
    // only once it holds the lock, so whenever the answer reached it, it reads 5 000.
    now.store(5_000, Ordering::SeqCst);
    holder.execute_batch("COMMIT").unwrap();
    assert!(!answering.join().unwrap().unwrap(), "a late answer counts");
    let row = store.read_any_owner("t1").unwrap().unwrap();
    assert_eq!(row.status, TaskStatus::InputRequired);
    assert_eq!(row.input.answer, None);
    assert!(!row.input.question.unwrap().answered);
    // The same answer, reaching the store while its clock is still short of the deadline, counts:
    // the store's clock refused it above, not its stamp.
    assert!(
        store
            .update("t1", "ada", &answer(key, 4_000, true), &at(4_999))
            .unwrap()
    );
}

#[test]
fn a_task_that_asks_and_loses_its_lease_is_lost_to_a_second_handle_and_keeps_its_snapshot() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let (one, two) = (
        SqliteTasks::new(&path, 1_000),
        SqliteTasks::new(&path, 1_000),
    );
    let input = json!({ "space": "main", "target": "lost-input-canary" });
    one.create(
        &asking("t1", "ada", 1_000, Some(input.clone())),
        roomy(),
        &at(1_000),
    )
    .unwrap();
    let key = "confirm-AAAAAAAAAAAAAAAAAAAAAA";
    assert!(
        one.update("t1", "ada", &question(key, 600_000), &at(1_500))
            .unwrap()
    );
    assert!(
        one.update("t1", "ada", &answer(key, 2_000, true), &at(2_000))
            .unwrap()
    );
    let asked = one.read_any_owner("t1").unwrap().unwrap();
    assert!(asked.status_message.is_some() && asked.input.answer.is_some());
    // Its runner's lease ran out at 11 000: the other handle's read finishes it as lost.
    let lost = two.get("t1", "ada", &at(12_000), None).unwrap().unwrap();
    assert_eq!(lost.status, TaskStatus::Completed);
    assert_eq!(lost.result, Some(task_lost_result(true)));
    assert_eq!(lost.status_message, None);
    assert_eq!(lost.input.question, None);
    assert_eq!(lost.input.answer, None);
    assert!(!lost.input.approval_refusal);
    assert_eq!(lost.input.snapshot, Some(input.clone()));
    // Its retention is its TTL (less than the hour after it was lost): the snapshot stays until
    // then, and goes with the purge.
    assert_eq!(lost.expires_ms, 1_000 + TTL as i64);
    let kept = one.get("t1", "ada", &at(60_999), None).unwrap().unwrap();
    assert_eq!(kept.input.snapshot, Some(input));
    assert_eq!(two.purge_expired(61_000).unwrap(), 1);
    assert!(one.read_any_owner("t1").unwrap().is_none());
    assert!(!files_text(&path).contains("lost-input-canary"));
}

#[test]
fn an_asking_task_whose_lease_ran_out_is_finished_to_make_room_at_the_owner_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = SqliteTasks::new(&path, 1_000);
    store
        .create(
            &asking(
                "asking",
                "ada",
                1_000,
                Some(json!({ "target": "room-input-canary" })),
            ),
            LIMITS,
            &at(1_000),
        )
        .unwrap();
    let key = "confirm-AAAAAAAAAAAAAAAAAAAAAA";
    assert!(
        store
            .update("asking", "ada", &question(key, 600_000), &at(1_500))
            .unwrap()
    );
    store
        .create(&task("live", "ada", 5_000, true), LIMITS, &at(5_000))
        .unwrap();
    // At 12 000 the asking task's lease (to 11 000) is gone and the live one's (to 15 000) is
    // not: at the owner's limit, the asking task is finished as lost and evicted for the new one.
    assert_eq!(
        store
            .create(&task("new", "ada", 12_000, true), LIMITS, &at(12_000))
            .unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(store.read_any_owner("asking").unwrap().is_none());
    assert_eq!(
        store.read_any_owner("live").unwrap().unwrap().status,
        TaskStatus::Working
    );
    assert!(!files_text(&path).contains("room-input-canary"));
    // With both live tasks unfinished, the next is refused.
    assert_eq!(
        store
            .create(&task("more", "ada", 12_100, true), LIMITS, &at(12_100))
            .unwrap(),
        TaskCreateOutcome::OwnerLimitReached
    );
}

#[test]
fn update_samples_clock_after_acquiring_write_lock() {
    // Astra B5: `TaskStore::update` samples `clock()` AFTER acquiring SQLite's `BEGIN IMMEDIATE`
    // write lock, so a task expiring while another writer holds the lock is purged on commit.
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};

    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite3");
    let store = Arc::new(SqliteTasks::new(&path, 5_000));
    let t_live = task("t-live", "ada", 1_000, false);
    let mut t_expiring = task("t-exp", "ada", 1_000, false);
    t_expiring.ttl_ms = 5_000;
    t_expiring.expires_ms = 6_000;
    assert_eq!(
        store.create(&t_live, LIMITS, &at(1_000)).unwrap(),
        TaskCreateOutcome::Created
    );
    assert_eq!(
        store.create(&t_expiring, LIMITS, &at(1_000)).unwrap(),
        TaskCreateOutcome::Created
    );
    done(&store, "t-exp", "ada", 1_500);

    // Hold SQLite's write lock on a separate connection while `store.update` starts.
    let holder = Connection::open(&path).unwrap();
    holder.execute_batch("BEGIN IMMEDIATE;").unwrap();

    // Before the lock is released, the clock reads 2_000 (before `t-exp` expires at 6_000).
    let clock_ms = Arc::new(AtomicI64::new(2_000));
    let store_bg = Arc::clone(&store);
    let clock_bg = Arc::clone(&clock_ms);
    let handle = std::thread::spawn(move || {
        let change = TaskUpdate::Progress {
            message: Some("halfway".to_owned()),
            names: None,
            updated_ms: 2_500,
        };
        store_bg
            .update("t-live", "ada", &change, &|| {
                clock_bg.load(Ordering::SeqCst)
            })
            .unwrap()
    });

    // Give the background thread time to enter `BEGIN IMMEDIATE` and wait on the write lock,
    // then advance the clock past `t-exp`'s expiry (6_000) BEFORE releasing the write lock.
    std::thread::sleep(std::time::Duration::from_millis(80));
    clock_ms.store(10_000, Ordering::SeqCst);
    holder.execute_batch("COMMIT;").unwrap();
    drop(holder);

    assert!(handle.join().unwrap(), "working task update must succeed");
    assert!(
        store.read_any_owner("t-exp").unwrap().is_none(),
        "t-exp expired while waiting for write lock and must be purged using post-lock clock"
    );
}

#[test]
fn acquire_state_cutover_guard_allows_move_marker_and_blocks_cutover_and_exclusive_lock() {
    // Claude B3: unit test for `acquire_state_cutover_guard` in `umbel-store-embedded`.
    let dir = tempdir().unwrap();
    let state_dir = dir.path().join("state");

    // 1. Fresh absent `state/` initializes `state/locks/state-move.lock` and succeeds.
    {
        let _guard = umbel_store_embedded::state::acquire_state_cutover_guard(&state_dir, "test")
            .expect("fresh absent state/ must acquire cutover guard");
    }

    // 2. In-progress `state/state-move.json` is permitted by `acquire_state_cutover_guard`
    //    (unlike `acquire_state_write_guard`).
    std::fs::write(state_dir.join("state-move.json"), r#"{"phase":"copy"}"#).unwrap();
    {
        let _guard = umbel_store_embedded::state::acquire_state_cutover_guard(&state_dir, "test")
            .expect("state-move.json must be permitted by acquire_state_cutover_guard");
    }
    assert!(
        umbel_store_embedded::state::acquire_state_write_guard(&state_dir, "test").is_err(),
        "acquire_state_write_guard must still block when state-move.json exists"
    );

    // 3. Exclusive OS lock on `state/locks/state-move.lock` blocks `acquire_state_cutover_guard`.
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(state_dir.join("locks/state-move.lock"))
        .unwrap();
    lock_file.try_lock().expect("exclusive move lock");
    assert!(
        umbel_store_embedded::state::acquire_state_cutover_guard(&state_dir, "test").is_err(),
        "exclusive lock must block acquire_state_cutover_guard"
    );
    drop(lock_file);

    // 4. Completed cutover (`state/state-moved.json`) blocks `acquire_state_cutover_guard`.
    std::fs::write(state_dir.join("state-moved.json"), r#"{"completed":true}"#).unwrap();
    assert!(
        umbel_store_embedded::state::acquire_state_cutover_guard(&state_dir, "test").is_err(),
        "state-moved.json must block acquire_state_cutover_guard"
    );
}
