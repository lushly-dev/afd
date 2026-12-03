//! The embedded task store (`state::SqliteTasks`): owner-checked lookups, the space checked
//! before anything is decoded, limits with eviction, leases lost once, and version 1's migration.

use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::tempdir;
use umbel_store::state::{
    DEFAULT_TASK_RETENTION_MS, TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord, TaskRenewal,
    TaskStatus, TaskStore, TaskUpdate, task_lost_result,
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
    }
}

fn at(now: i64) -> impl Fn() -> i64 + Sync {
    move || now
}

fn done(store: &SqliteTasks, id: &str, owner: &str, now: i64) {
    let change = TaskUpdate::Completed {
        result: json!({ "isError": false, "which": "plain" }),
        mutation_result: json!({ "isError": false, "which": "mutation" }),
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
        .execute("UPDATE tasks3 SET error = 'not json' WHERE id = 't1'", [])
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
            "SELECT status, lease_until_ms FROM tasks3 WHERE id = 't1'",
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
        (3, "view", "view")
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
    assert_eq!((version, kind2.as_str()), (3, "view"));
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
            .execute("UPDATE tasks3 SET readers = ?1 WHERE id = ?2", [bad, id])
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
                "SELECT status, lease_until_ms FROM tasks3 WHERE id = ?1",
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
