//! A direct Rust caller can pass any `lock_timeout_ms`, past what SQLite's `i32` milliseconds
//! hold. Every store open answers instead of panicking in rusqlite's `busy_timeout` (#4504).

use tempfile::tempdir;
use umbel_store::conformance::samples;
use umbel_store::state::{
    LimitStore, NonceStore, PersonStore, Readable, TaskStore, UsageQuery, UsageStore,
};
use umbel_store::{Expect, MemoryStore, StoreAdmin};
use umbel_store_embedded::state::{
    SqliteLimits, SqliteNonces, SqlitePerson, SqliteTasks, SqliteUsage,
};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

/// One past `i32::MAX`, as #4504 reports, and the largest value the field takes.
const OVERSIZED: [u64; 2] = [1 << 31, u64::MAX];

#[test]
fn an_oversized_lock_timeout_opens_every_store_without_a_panic() {
    for lock_timeout_ms in OVERSIZED {
        let dir = tempdir().unwrap();
        let options = StoreOptions { lock_timeout_ms };
        let backend = EmbeddedBackend::new(dir.path(), options);
        let space = backend.open_space_concrete("main").unwrap();

        let mut doc = samples::document("notes/a", &["space"], "body", "d1");
        doc.space = "main".to_owned();
        doc.envelope.space = "main".to_owned();
        umbel_store::DocumentStore::put_document(space.sqlite.as_ref(), doc, Expect::Any).unwrap();
        let mut entry = samples::memory_entry(1, "human:ada", &["space"], "m1", "text");
        entry.scope.space = "main".to_owned();
        entry.envelope.space = "main".to_owned();
        space
            .sqlite_memory
            .write(samples::memory_batch(samples::MEMORY_AT + 1, vec![entry]))
            .unwrap();
        space.admin.check().unwrap();
        space.admin.snapshot().unwrap().content_digest().unwrap();
        assert!(
            umbel_store_embedded::read_embedded_store_id_fast(&backend.space_dir("main"), options)
                .unwrap()
                .is_some()
        );

        let state = dir.path().join("state");
        let nonces = SqliteNonces::new(&state.join("nonces.sqlite3"), lock_timeout_ms);
        assert!(nonces.consume("afd:n-1", 10_000, 1_000).unwrap());
        let limits = SqliteLimits::open(&state.join("limits.sqlite3"), lock_timeout_ms).unwrap();
        limits.hit("k", 5, 1_000, 1_000).unwrap();
        // Usage, person and tasks open lazily: each call below opens its database.
        let usage = SqliteUsage::new(&state.join("usage.sqlite3"), lock_timeout_ms);
        let rec = serde_json::json!({
            "id": "u-1",
            "at": "2026-11-29T10:00:00.000Z",
            "principal": "human:ada",
            "actor": "human:ada",
            "method": "tools/call",
            "command": "sources-sync",
            "space": "main"
        });
        usage.append(&[rec], 0, 1_795_946_400_000, 0).unwrap();
        let listed = usage
            .list(&UsageQuery {
                readable: Readable::All,
                principal: None,
                since_ms: None,
                until_ms: None,
                before: None,
                limit: 1,
                keep_from_ms: 0,
            })
            .unwrap();
        assert_eq!(listed.rows.len(), 1);
        let person = SqlitePerson::new(&state.join("person.sqlite3"), lock_timeout_ms);
        assert!(person.decision("dec-none").unwrap().is_none());
        let tasks = SqliteTasks::new(&state.join("tasks.sqlite3"), lock_timeout_ms);
        assert!(tasks.space_of("t-none", "owner").unwrap().is_none());
        for db in ["usage.sqlite3", "person.sqlite3", "tasks.sqlite3"] {
            assert!(state.join(db).is_file(), "{db} was opened");
        }
    }
}
