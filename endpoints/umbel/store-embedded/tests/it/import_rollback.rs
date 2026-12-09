//! An import whose memory half fails after `store.sqlite3` committed returns both databases to
//! the empty state it found them in (phase 6 section 3.3, `archive`: "writing nothing"). No
//! input reaches that failure past the import's own checks, so a child process runs the import
//! with the `testkit` point `import-memory` failing (`UMBEL_TEST_FAIL_AT`), and the parent reads
//! what it left (#3376's carried item).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, ReadFlags, RecallQuery, ScopeQuery};
use umbel_store::{Backend, Expect, ListQuery, MemoryQuery, MemoryStore, ReaderFilter, StoreError};
use umbel_store_embedded::{
    EmbeddedBackend, EmbeddedSpaceAdmin, SqliteMemoryStore, SqliteStore, StoreOptions, TantivyIndex,
};

const CHILD_DIR: &str = "UMBEL_IMPORT_ROLLBACK_CHILD";

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 5_000,
    }
}

fn export(backend: &EmbeddedBackend) -> Vec<ArchiveItem> {
    let space = backend.open_space("main").expect("the source");
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");
    items
}

fn seed(dir: &Path) {
    let space = EmbeddedBackend::new(dir, opts())
        .open_space("main")
        .expect("the source");
    for n in 0..3 {
        let id = format!("notes/doc-{n}");
        space
            .documents
            .put_document(
                samples::document(&id, &["space"], "kept text", "t"),
                Expect::Absent,
            )
            .expect("put");
    }
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Fact",
                "a memory",
            )],
        ))
        .expect("memory write");
}

/// The source's memory keys, as a restore supplies them.
fn source_keys(src: &Path) -> umbel_store_embedded::KeyfileExport {
    umbel_store_embedded::read_keyfile_entries(
        &EmbeddedBackend::new(src, opts())
            .space_dir("main")
            .join("store/memory.keys"),
        None,
        Duration::from_secs(5),
    )
    .expect("the source's keys")
}

/// Put the source's key file beside the target, before an import of its live memory (D251).
fn place_keys(dir: &Path) {
    crate::support::carry_keys(
        &EmbeddedBackend::new(dir.join("src"), opts()).space_dir("main"),
        &EmbeddedBackend::new(dir.join("dst"), opts()).space_dir("main"),
        "main",
    )
    .expect("carrying the keys");
}

/// The child: import the source's export into the target, the memory half failing.
#[test]
fn import_child() {
    let Ok(dir) = std::env::var(CHILD_DIR) else {
        return;
    };
    let dir = PathBuf::from(dir);
    let items = export(&EmbeddedBackend::new(dir.join("src"), opts()));
    // The keys are supplied with the import, which refuses live memory without them (D251) and
    // removes a key file it created when it fails.
    let keys = source_keys(&dir.join("src"));
    let target = EmbeddedBackend::new(dir.join("dst"), opts())
        .open_space_concrete("main")
        .expect("the target");
    let mut stream = items.into_iter().map(Ok);
    match target
        .admin
        .import_with_memory_keys(&mut stream, Some(&keys))
    {
        Err(StoreError::Io(why)) if why.contains("import-memory") => {
            println!("UMBEL-IMPORT failed")
        }
        other => println!("UMBEL-IMPORT {other:?}"),
    }
}

#[test]
fn an_import_whose_memory_half_fails_late_leaves_the_space_empty() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_FAIL_AT", "import-memory")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        stdout.contains("UMBEL-IMPORT failed"),
        "the import did not fail late: {stdout}"
    );
    // `store.sqlite3` had committed: the rollback emptied it, and memory is as it was.
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.open_space("main").expect("the target reopens");
    let derivation = ReaderFilter::derivation();
    assert_eq!(
        space.documents.head().expect("head"),
        0,
        "no change is left"
    );
    assert!(
        space
            .documents
            .list_documents(&ListQuery::all(10), &derivation)
            .expect("list")
            .items
            .is_empty(),
        "no document is left"
    );
    assert!(
        matches!(space.memory.head(), Err(StoreError::NotProvisioned) | Ok(0)),
        "no memory is left"
    );
    assert!(
        !dst.space_dir("main").join("store/memory.sqlite3").exists(),
        "the memory database the import made is gone"
    );
    // Nothing was left behind: the same export imports whole now.
    let items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));
    place_keys(dir.path());
    let mut stream = items.into_iter().map(Ok);
    space
        .admin
        .import(&mut stream)
        .expect("the import after the rollback");
    assert_eq!(space.documents.head().expect("head"), 3);
}

#[test]
fn crash_between_store_and_memory_commits_empties_space_on_reopen() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_CRASH_AT", "import-after-store")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the crashing child");
    assert!(
        !output.status.success(),
        "child should abort at import-after-store"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("UMBEL-CRASH-AT import-after-store"),
        "expected crash marker on stderr: {stderr}"
    );

    // Reopening heals `meta.import_in_progress`, emptying `store.sqlite3` and removing any
    // uncommitted `memory.sqlite3` so no partial restore survives.
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.open_space("main").expect("reopen after crash");
    let derivation = ReaderFilter::derivation();
    assert_eq!(
        space.documents.head().expect("head"),
        0,
        "no partial document change survives crash recovery"
    );
    assert!(
        space
            .documents
            .list_documents(&ListQuery::all(10), &derivation)
            .expect("list")
            .items
            .is_empty(),
        "no partial document survives crash recovery"
    );
    assert!(
        matches!(space.memory.head(), Err(StoreError::NotProvisioned) | Ok(0)),
        "no partial memory survives crash recovery"
    );
    assert!(
        !dst.space_dir("main").join("store/memory.sqlite3").exists(),
        "uncommitted memory database was removed"
    );

    // The healed space is clean and accepts a full import now.
    let items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));
    place_keys(dir.path());
    let mut stream = items.into_iter().map(Ok);
    space
        .admin
        .import(&mut stream)
        .expect("import succeeds after crash recovery");
    assert_eq!(space.documents.head().expect("head"), 3);
}

#[test]
fn already_open_document_handle_is_refused_while_import_marker_is_active() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    // Open a document handle on `dst` BEFORE the crashing import begins.
    let existing_handle = dst.open_space("main").expect("pre-open target");

    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_CRASH_AT", "import-after-store")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the crashing child");
    assert!(!output.status.success(), "child should abort mid-import");

    // While `meta.import_in_progress` is active, the already-open handle MUST NOT commit a new
    // acknowledged write (which crash recovery would silently wipe).
    let err = existing_handle
        .documents
        .put_document(
            samples::document("notes/concurrent", &["space"], "must not vanish", "t"),
            Expect::Absent,
        )
        .expect_err("write on already-open handle during active import must be refused");
    assert!(
        matches!(err, StoreError::Busy),
        "expected StoreError::Busy while import_in_progress is set, got {err:?}"
    );
    drop(existing_handle);

    // Reopening recovers the interrupted import cleanly.
    let reopened = dst.open_space("main").expect("reopen after crash");
    assert_eq!(reopened.documents.head().expect("head"), 0);
}

#[test]
fn memory_only_open_after_crash_recovers_interrupted_import() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_CRASH_AT", "import-after-store")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the crashing child");
    assert!(!output.status.success(), "child should abort mid-import");

    // First operation after crash is a memory-only open (not a full `open_space`).
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space_dir = dst.space_dir("main");
    let mem = SqliteMemoryStore::open(&space_dir, "main", opts()).expect("memory-only open");
    assert!(
        matches!(mem.head(), Err(StoreError::NotProvisioned) | Ok(0)),
        "memory-only open must see no partial memory"
    );
    assert!(
        !space_dir.join("store/memory.sqlite3").exists(),
        "uncommitted memory.sqlite3 must be cleaned up on memory-only open"
    );

    // Verify `store.sqlite3` itself was emptied by the memory-only open (before any full open).
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).expect("open db");
    let doc_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))
        .expect("count docs");
    let marker: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'import_in_progress'",
            [],
            |r| r.get(0),
        )
        .ok();
    assert_eq!(doc_count, 0, "documents must already be emptied");
    assert!(
        marker.is_none(),
        "import_in_progress marker must be cleared"
    );
}

#[test]
fn import_into_already_initialized_empty_memory_db_rebuilds_recall_fts() {
    let dir = tempfile::tempdir().expect("a directory");
    let src_dir = dir.path().join("src");
    let src = EmbeddedBackend::new(&src_dir, opts());
    let src_space = src.open_space("main").expect("open src");
    src_space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "QuasarTelemetry",
                "quasar-telemetry recall check",
            )],
        ))
        .expect("write src memory");

    let exported_keys = umbel_store_embedded::read_keyfile_entries(
        &src.space_dir("main").join("store/memory.keys"),
        None,
        Duration::from_secs(5),
    )
    .expect("read src keyfile");
    let items = export(&src);

    // Prepare `dst` with an already-initialized, empty `memory.sqlite3` whose `records_fts` table
    // already exists (e.g. a previously cleared space) and no `memory.keys`.
    let dst_dir = dir.path().join("dst");
    let dst = EmbeddedBackend::new(&dst_dir, opts());
    let dst_space = dst.open_space("main").expect("open dst");
    dst_space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Seed",
                "ephemeral",
            )],
        ))
        .expect("initialize dst memory schema");
    let dst_store_dir = dst.space_dir("main").join("store");
    {
        let conn = rusqlite::Connection::open(dst_store_dir.join("memory.sqlite3")).unwrap();
        for tbl in [
            "record_access",
            "records",
            "versions",
            "observations",
            "tombstones",
            "changes",
            "change_access",
            "change_actor",
            "capture_erasures",
            "idempotency",
            "records_fts",
            "record_derived",
        ] {
            let _ = conn.execute(&format!("DELETE FROM {tbl}"), []);
        }
    }
    drop(dst_space);
    std::fs::remove_file(dst_store_dir.join("memory.keys")).unwrap();

    // Import into the initialized empty target with the external keyfile.
    let dst_space_dir = dst.space_dir("main");
    let dst_sqlite =
        std::sync::Arc::new(SqliteStore::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_tantivy =
        std::sync::Arc::new(TantivyIndex::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_mem =
        std::sync::Arc::new(SqliteMemoryStore::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_admin = EmbeddedSpaceAdmin::new(
        dst_space_dir,
        "main".to_owned(),
        opts(),
        dst_sqlite,
        dst_tantivy,
        std::sync::Arc::clone(&dst_mem),
    );
    let mut stream = items.into_iter().map(Ok);
    dst_admin
        .import_with_memory_keys(&mut stream, Some(&exported_keys))
        .expect("import into initialized empty memory.sqlite3");

    // No `.memory-keys-*.tmp` file should exist anywhere in `store/`.
    for entry in std::fs::read_dir(&dst_store_dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.starts_with(".memory-keys-"),
            "unexpected temporary key file left behind: {name}"
        );
    }

    // `memory.recall` MUST find the restored record immediately!
    let now = samples::MEMORY_AT + 60_000;
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let recalled = dst_mem
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("quasar").unwrap(),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                push: None,
                as_of: AsOf::at(now),
                flags: ReadFlags {
                    include_flagged: true,
                    include_expired: false,
                    now,
                },
                limit: 10,
            },
            &reader,
        )
        .expect("recall after import");
    assert_eq!(
        recalled.hits.len(),
        1,
        "recall must find imported record in already-initialized empty memory.sqlite3: {recalled:?}"
    );
    assert_eq!(recalled.hits[0].record.subject, "QuasarTelemetry");

    // `#192`: A write + read on the SAME retained `dst_mem` handle after import must succeed
    // without returning `StoreError::Io("space incarnation identity could not be read...")`.
    dst_mem
        .write(samples::memory_batch(
            samples::MEMORY_AT + 120_000,
            vec![samples::memory_entry(
                10,
                "human:ada",
                &["space"],
                "AfterImportSubject",
                "PostImportToken written on retained memory handle",
            )],
        ))
        .expect("write on same retained memory handle after import");
    let recalled_after = dst_mem
        .recall(
            &RecallQuery {
                query: MemoryQuery::parse("PostImportToken").unwrap(),
                scope: ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                push: None,
                as_of: AsOf::at(samples::MEMORY_AT + 180_000),
                flags: ReadFlags {
                    include_flagged: true,
                    include_expired: false,
                    now: samples::MEMORY_AT + 180_000,
                },
                limit: 10,
            },
            &reader,
        )
        .expect("recall after write on same retained memory handle");
    assert_eq!(recalled_after.hits.len(), 1);
    assert_eq!(recalled_after.hits[0].record.subject, "AfterImportSubject");
}

/// `#193`: When another file descriptor holds `move.lock` exclusively while a `SqliteMemoryStore`
/// opens, both `cleanup_interrupted_import` and `read_space_binding` respect
/// `options.lock_timeout_ms` (instead of a hardcoded 250 ms) and surface retryable
/// `StoreError::Busy` (instead of non-retryable `StoreError::Io`).
#[test]
fn memory_handle_binding_lock_timeout_surfaces_retryable_busy() {
    let opts = StoreOptions {
        lock_timeout_ms: 50,
    };

    // Case A: with `store.sqlite3` present, `cleanup_interrupted_import` inside open respects
    // `lock_timeout_ms` (50 ms) and returns `StoreError::Busy` quickly.
    let dir_a = tempfile::tempdir().unwrap();
    let sqlite = SqliteStore::open(dir_a.path(), "main", opts).unwrap();
    drop(sqlite);
    let lock_a = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(dir_a.path().join("move.lock"))
        .unwrap();
    lock_a.lock().unwrap();
    let started = std::time::Instant::now();
    let open_err = match SqliteMemoryStore::open(dir_a.path(), "main", opts) {
        Err(e) => e,
        Ok(_) => panic!("open under exclusive move.lock must return Busy"),
    };
    assert!(
        matches!(open_err, StoreError::Busy),
        "expected StoreError::Busy from open, got: {open_err:?}"
    );
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "open probe must respect lock_timeout_ms=50 instead of 250ms, elapsed={:?}",
        started.elapsed()
    );
    drop(lock_a);

    // Case B: memory-only directory (`store.sqlite3` absent so `cleanup_interrupted_import` skips
    // locking), opening while `move.lock` is held MUST propagate `StoreError::Busy` from
    // `MemoryPool::new` so a host never caches a stuck-Busy handle (`#206`/`#209`). After
    // releasing `move.lock`, reopening through `EmbeddedBackend` succeeds and reads the record.
    let dir_b = tempfile::tempdir().unwrap();
    let backend_b = EmbeddedBackend::new(dir_b.path(), opts);
    let space_b = backend_b.open_space("main").unwrap();
    let written = space_b
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "BusyBinding",
                "Initial memory record",
            )],
        ))
        .unwrap();
    let rec_id = written.entries[0].id.clone();
    drop(space_b);
    let space_dir_b = backend_b.space_dir("main");
    let _ = std::fs::remove_file(space_dir_b.join("store/store.sqlite3"));

    let lock_b = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir_b.join("move.lock"))
        .unwrap();
    lock_b.lock().unwrap();
    let open_b_err = match SqliteMemoryStore::open(&space_dir_b, "main", opts) {
        Err(e) => e,
        Ok(_) => panic!("open under exclusive move.lock must return Busy (#206)"),
    };
    assert!(
        matches!(open_b_err, StoreError::Busy),
        "expected retryable StoreError::Busy from open under move.lock, got: {open_b_err:?}"
    );
    drop(lock_b);

    // Retry opening AFTER the lock is released: MUST succeed and read the memory record!
    let retried_mem = SqliteMemoryStore::open(&space_dir_b, "main", opts)
        .expect("reopening memory store after move.lock release must succeed");
    let rec = retried_mem
        .get(
            &rec_id,
            AsOf::at(samples::MEMORY_AT + 60_000),
            ReadFlags {
                include_flagged: true,
                include_expired: false,
                now: samples::MEMORY_AT + 60_000,
            },
            &ReaderFilter::tokens(["space"]).unwrap(),
        )
        .expect("read after lock release must succeed")
        .expect("record must exist");
    assert_eq!(rec.subject, "BusyBinding");
}

/// `#220`: A stale `EmbeddedSpaceAdmin` opened against an earlier incarnation MUST NOT freeze,
/// thaw, or retire a replacement store created at the same directory path after the earlier
/// incarnation was retired and re-provisioned.
#[test]
fn stale_embedded_admin_cannot_retire_or_freeze_replacement_store() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts())
        .with_move_record_verifier(std::sync::Arc::new(|_, _, _| Ok(())));
    let space_dir = backend.space_dir("main");
    let stale_space = backend.open_space("main").unwrap();
    let mut old_doc = samples::document("notes/old-220", &["space"], "Old", "d-old");
    old_doc.space = "main".to_owned();
    old_doc.envelope.space = "main".to_owned();
    stale_space
        .documents
        .put_document(old_doc, Expect::Any)
        .unwrap();
    let pre_retire_snap = stale_space.admin.snapshot().unwrap();

    let accept_verifier: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(|_, _, _| Ok(()));
    let src_sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .unwrap();
    let src_rec = serde_json::json!({
        "version": 1,
        "id": "mv-retire-emb-220",
        "space": "main",
        "from": { "backend": "embedded", "storeId": src_sid },
        "to": { "backend": "pg1", "storeId": "pg-dst-220" },
        "state": "switched",
        "mac": "hmac-sha256:test-220"
    })
    .to_string();

    // Retire original incarnation and prepare an unswitched `copying` replacement at the same path.
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        umbel_store::RetiredMark {
            move_id: "mv-retire-emb-220".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T00:01:00.000Z".to_owned(),
            completed: false,
        },
        Some(&src_sid),
        false,
        Some(&src_rec),
        opts(),
        None,
        Some(&accept_verifier),
    )
    .unwrap();
    let copying_sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        "mv-replace-emb-220",
        opts(),
        &accept_verifier,
        |sid| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-replace-emb-220",
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": sid }
            })
            .to_string())
        },
    )
    .unwrap();
    // `#232`: Neither stale admin nor fresh admin may publicly snapshot an unswitched `copying`
    // target, while the dedicated move-target digest helper succeeds with the matching `store_id`
    // and fails with `Busy` on a wrong `store_id`.
    assert!(
        matches!(stale_space.admin.snapshot(), Err(StoreError::Busy)),
        "stale admin MUST NOT snapshot copying replacement (#232)"
    );
    let verified_backend = backend
        .clone()
        .with_move_record_verifier(std::sync::Arc::clone(&accept_verifier));
    assert!(
        matches!(verified_backend.open_space("main"), Err(StoreError::Busy)),
        "ordinary open_space MUST refuse unswitched copying target (#232)"
    );
    let fresh_copying = verified_backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap()
        .handle;
    assert!(
        matches!(fresh_copying.admin.snapshot(), Err(StoreError::Busy)),
        "fresh admin MUST NOT publicly snapshot unswitched copying target (#232)"
    );
    assert!(
        umbel_store_embedded::compute_embedded_move_content_digest(
            &space_dir,
            "main",
            "mv-replace-emb-220",
            &copying_sid,
            &["copying"],
            opts(),
            None,
            Some(std::sync::Arc::clone(&accept_verifier)),
        )
        .is_ok(),
        "dedicated move-target digest helper must succeed on matching store_id (#232)"
    );
    assert!(
        matches!(
            umbel_store_embedded::compute_embedded_move_content_digest(
                &space_dir,
                "main",
                "mv-replace-emb-220",
                "mv:mv-replace-emb-220:wrong",
                &["copying"],
                opts(),
                None,
                Some(std::sync::Arc::clone(&accept_verifier)),
            ),
            Err(StoreError::Busy)
        ),
        "move-target digest helper must reject mismatched store_id (#232)"
    );
    // Transition the replacement legally: `copying -> verified -> switched -> retired` so public
    // reads are valid.
    for (from_s, to_s) in [
        ("copying", "verified"),
        ("verified", "switched"),
        ("switched", "retired"),
    ] {
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts(),
            "mv-replace-emb-220",
            &copying_sid,
            &[from_s],
            &serde_json::json!({
                "version": 1,
                "id": "mv-replace-emb-220",
                "space": "main",
                "state": to_s,
                "to": { "backend": "embedded", "storeId": copying_sid }
            })
            .to_string(),
            None,
            Some(&accept_verifier),
            |_| Ok(("mv-replace-emb-220".to_owned(), from_s.to_owned())),
        )
        .unwrap();
    }
    let live_space = backend.open_space("main").unwrap();
    let mut live_doc = samples::document("notes/live-220", &["space"], "Survivor", "d-live");
    live_doc.space = "main".to_owned();
    live_doc.envelope.space = "main".to_owned();
    live_space
        .documents
        .put_document(live_doc, Expect::Any)
        .unwrap();

    // D240: Retained pre-retire snapshot and stale admin opened before the move MUST fail with
    // `Retired` (`SPACE_MOVED`, never invoking any export callback!) on the live replacement!
    let mut cb_called = false;
    assert!(
        matches!(
            pre_retire_snap.export(&mut |_| {
                cb_called = true;
                Ok(())
            }),
            Err(StoreError::Retired { .. })
        ),
        "retained pre-retire snapshot export MUST fail Retired after re-prepare (D240)"
    );
    assert!(!cb_called, "export callback MUST NOT be invoked (#231)");
    assert!(matches!(
        pre_retire_snap.archive_digest(),
        Err(StoreError::Retired { .. })
    ));
    assert!(matches!(
        pre_retire_snap.content_digest(),
        Err(StoreError::Retired { .. })
    ));
    assert!(
        matches!(
            stale_space.admin.snapshot(),
            Err(StoreError::Retired { .. })
        ),
        "stale EmbeddedSpaceAdmin::snapshot MUST fail with Retired on live replacement (D240)"
    );
    assert!(matches!(
        stale_space.admin.digest(),
        Err(StoreError::Retired { .. })
    ));

    // Stale admin MUST fail with Busy/Retired on retire, freeze, and thaw, leaving replacement intact!
    assert!(
        matches!(
            stale_space.admin.retire(umbel_store::RetiredMark {
                move_id: "mv-stale-retire-220".to_owned(),
                target_backend: "pg1".to_owned(),
                retired_at: "2026-12-01T00:02:00.000Z".to_owned(),
                completed: false,
            }),
            Err(StoreError::Busy | StoreError::Retired { .. })
        ),
        "stale EmbeddedSpaceAdmin::retire MUST refuse (#220)"
    );
    assert!(
        matches!(
            stale_space.admin.freeze(umbel_store::FreezeMark {
                move_id: "mv-stale-freeze-220".to_owned(),
                target_backend: "pg1".to_owned(),
                frozen_at: "2026-12-01T00:02:00.000Z".to_owned(),
            }),
            Err(StoreError::Busy | StoreError::Retired { .. })
        ),
        "stale EmbeddedSpaceAdmin::freeze MUST refuse (#220)"
    );
    assert!(
        matches!(
            stale_space.admin.thaw(),
            Err(StoreError::Busy | StoreError::Retired { .. })
        ),
        "stale EmbeddedSpaceAdmin::thaw MUST refuse (#220)"
    );
    let survived = live_space
        .documents
        .get_document("notes/live-220", &ReaderFilter::tokens(["space"]).unwrap())
        .expect("replacement doc must survive stale admin retire/freeze/thaw");
    assert!(survived.is_some());
}

#[test]
fn already_open_document_handle_reads_and_snapshot_refused_while_import_active() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let existing_handle = dst.open_space("main").expect("pre-open target");

    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_CRASH_AT", "import-after-store")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the crashing child");
    assert!(!output.status.success(), "child should abort mid-import");

    // While `meta.import_in_progress` is active, reads AND snapshots on an already-open handle
    // MUST refuse with `StoreError::Busy` rather than exposing uncommitted split-commit state.
    let derivation = ReaderFilter::derivation();
    let list_err = existing_handle
        .documents
        .list_documents(&ListQuery::all(10), &derivation)
        .expect_err("list_documents on already-open handle during active import must be refused");
    assert!(
        matches!(list_err, StoreError::Busy),
        "expected Busy from list_documents, got {list_err:?}"
    );
    let head_err = existing_handle
        .documents
        .head()
        .expect_err("head() on already-open handle during active import must be refused");
    assert!(
        matches!(head_err, StoreError::Busy),
        "expected Busy from head(), got {head_err:?}"
    );
    let snap_err = existing_handle
        .admin
        .snapshot()
        .err()
        .expect("snapshot() on already-open handle during active import must be refused");
    assert!(
        matches!(snap_err, StoreError::Busy),
        "expected Busy from snapshot(), got {snap_err:?}"
    );
}

#[test]
fn crash_recovery_succeeds_with_unprovisioned_empty_memory_file() {
    let dir = tempfile::tempdir().expect("a directory");
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.provision_space("main").expect("provision dst");
    drop(space);

    let store_dir = dst.space_dir("main").join("store");
    // Simulate a pre-existing unprovisioned 0-byte `memory.sqlite3` (no `meta` table) and an
    // active `import_in_progress` marker where `memory_initialized` is false.
    std::fs::write(store_dir.join("memory.sqlite3"), b"").unwrap();
    {
        let conn = rusqlite::Connection::open(store_dir.join("store.sqlite3")).unwrap();
        let marker = serde_json::json!({
            "memory_existed": true,
            "memory_initialized": false,
            "created_keys": false,
            "pre_erasure_seq": 0
        })
        .to_string();
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', ?1)",
            [marker],
        )
        .unwrap();
    }

    let reopened = dst
        .open_space("main")
        .expect("crash recovery must handle an unprovisioned memory.sqlite3 without meta table");
    assert_eq!(reopened.documents.head().expect("head"), 0);
}

#[test]
fn import_refuses_target_with_only_record_kinds_and_preserves_it() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));

    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let dst_space = dst.provision_space("main").expect("provision dst");
    let store_dir = dst.space_dir("main").join("store");
    {
        let conn = rusqlite::Connection::open(store_dir.join("store.sqlite3")).unwrap();
        conn.execute(
            "INSERT INTO record_kinds (ns, kind, decl_hash, decl, stale, generation) \
             VALUES ('app', 'note', 'sha256:00', '{}', 0, 0)",
            [],
        )
        .unwrap();
    }

    assert!(
        !umbel_store_embedded::is_space_empty_readonly(&dst.space_dir("main"), opts())
            .expect("readonly emptiness check"),
        "target with a record_kinds row must not be reported empty"
    );
    let mut stream = items.into_iter().map(Ok);
    let err = dst_space
        .admin
        .import(&mut stream)
        .expect_err("import must refuse target holding record_kinds");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict, got {err:?}"
    );
    let conn = rusqlite::Connection::open(store_dir.join("store.sqlite3")).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM record_kinds", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1, "existing record_kinds row must survive refusal");
}

#[cfg(target_os = "macos")]
#[test]
fn embedded_import_applies_machine_backup_exclusion_to_memory_db() {
    let dir = tempfile::tempdir().expect("a directory");
    let src_dir = dir.path().join("src");
    seed(&src_dir);
    let src = EmbeddedBackend::new(&src_dir, opts());
    let exported_keys = umbel_store_embedded::read_keyfile_entries(
        &src.space_dir("main").join("store/memory.keys"),
        None,
        Duration::from_secs(5),
    )
    .expect("read src keyfile");
    let items = export(&src);

    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let dst_space_dir = dst.space_dir("main");
    let dst_sqlite =
        std::sync::Arc::new(SqliteStore::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_tantivy =
        std::sync::Arc::new(TantivyIndex::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_mem =
        std::sync::Arc::new(SqliteMemoryStore::open(&dst_space_dir, "main", opts()).unwrap());
    let dst_admin = EmbeddedSpaceAdmin::new(
        dst_space_dir.clone(),
        "main".to_owned(),
        opts(),
        dst_sqlite,
        dst_tantivy,
        dst_mem,
    );
    let mut stream = items.into_iter().map(Ok);
    dst_admin
        .import_with_memory_keys(&mut stream, Some(&exported_keys))
        .expect("import with memory");

    let mem_path = dst_space_dir.join("store/memory.sqlite3");
    assert!(
        umbel_store_embedded::is_excluded_from_machine_backup(&mem_path).expect("check xattr"),
        "imported memory.sqlite3 must carry macOS backup exclusion xattr"
    );
}

#[test]
fn crash_recovery_removes_erasure_log_rows_added_by_failed_import() {
    let dir = tempfile::tempdir().expect("a directory");
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.open_space("main").expect("open dst");
    // Provision `memory.sqlite3` schema and seed one pre-existing erasure_log row (seq 1)
    // plus one row simulating an interrupted import (seq 2).
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(1, "human:ada", &["space"], "s", "t")],
        ))
        .expect("provision memory");
    let store_dir = dst.space_dir("main").join("store");
    drop(space);
    {
        let mconn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
        mconn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS erasure_log (\
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, \
                    ids TEXT NOT NULL, \
                    at  INTEGER NOT NULL\
                 ) STRICT; \
                 DELETE FROM erasure_log; \
                 INSERT INTO erasure_log (seq, ids, at) VALUES (1, '[\"pre\"]', 1000); \
                 INSERT INTO erasure_log (seq, ids, at) VALUES (2, '[\"post\"]', 2000);",
            )
            .unwrap();
        let sconn = rusqlite::Connection::open(store_dir.join("store.sqlite3")).unwrap();
        let marker = serde_json::json!({
            "memory_existed": true,
            "memory_initialized": true,
            "created_keys": false,
            "pre_erasure_seq": 1
        })
        .to_string();
        sconn
            .execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', ?1)",
                [marker],
            )
            .unwrap();
    }

    let _reopened = dst.open_space("main").expect("reopen recovers erasure_log");
    let mconn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
    let remaining: Vec<i64> = mconn
        .prepare("SELECT seq FROM erasure_log ORDER BY seq ASC")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(
        remaining,
        vec![1],
        "recovery must remove erasure_log rows added after pre_erasure_seq while keeping prior rows"
    );
}

#[test]
fn already_open_memory_reader_is_refused_while_store_import_marker_is_active() {
    let dir = tempfile::tempdir().expect("a directory");
    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.open_space("main").expect("open dst");
    // Provision `memory.sqlite3` and hold an already-open `MemoryStore` handle.
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(1, "human:ada", &["space"], "s", "t")],
        ))
        .expect("seed memory");

    let store_dir = dst.space_dir("main").join("store");
    {
        let sconn = rusqlite::Connection::open(store_dir.join("store.sqlite3")).unwrap();
        let marker = serde_json::json!({
            "touched_memory": true,
            "memory_existed": true,
            "memory_initialized": true,
            "created_keys": false,
            "pre_erasure_seq": 0
        })
        .to_string();
        sconn
            .execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', ?1)",
                [marker],
            )
            .unwrap();
    }

    // While `store.sqlite3` carries `meta.import_in_progress`, an already-open memory reader
    // MUST return `StoreError::Busy` before reading or rebuilding derived FTS.
    let err = space
        .memory
        .head()
        .expect_err("memory.head() on already-open handle during active import must be refused");
    assert!(
        matches!(err, StoreError::Busy),
        "expected Busy from memory.head(), got {err:?}"
    );
}

#[test]
fn embedded_import_migrates_v1_memory_db_and_refuses_newer_schema() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let src = EmbeddedBackend::new(dir.path().join("src"), opts());
    let exported_keys = umbel_store_embedded::read_keyfile_entries(
        &src.space_dir("main").join("store/memory.keys"),
        None,
        Duration::from_secs(5),
    )
    .expect("read src keyfile");
    let items = export(&src);

    // Case 1: empty v1 `memory.sqlite3` (missing `change_actor`, `user_version = 1`) must migrate
    // cleanly to v2 during import so attributed changes insert without error.
    {
        let dst_v1 = EmbeddedBackend::new(dir.path().join("dst-v1"), opts());
        let space = dst_v1.open_space("main").expect("open dst-v1");
        space
            .memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(
                    1,
                    "human:ada",
                    &["space"],
                    "tmp",
                    "tmp",
                )],
            ))
            .expect("seed");
        let store_dir = dst_v1.space_dir("main").join("store");
        drop(space);
        {
            let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
            for tbl in [
                "record_access",
                "records",
                "versions",
                "observations",
                "tombstones",
                "changes",
                "change_access",
                "change_actor",
                "capture_erasures",
                "idempotency",
                "pending_wrapped_versions",
                "pending_wrapped_records",
                "records_fts",
                "record_derived",
            ] {
                let _ = conn.execute(&format!("DELETE FROM {tbl}"), []);
            }
            conn.execute_batch(
                "DROP TABLE change_actor;
                 DROP TABLE pending_wrapped_versions;
                 DROP TABLE pending_wrapped_records;
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }
        std::fs::remove_file(store_dir.join("memory.keys")).unwrap();

        let sp = dst_v1.space_dir("main");
        let sqlite = std::sync::Arc::new(SqliteStore::open(&sp, "main", opts()).unwrap());
        let tantivy = std::sync::Arc::new(TantivyIndex::open(&sp, "main", opts()).unwrap());
        let mem = std::sync::Arc::new(SqliteMemoryStore::open(&sp, "main", opts()).unwrap());
        let admin = EmbeddedSpaceAdmin::new(sp, "main".to_owned(), opts(), sqlite, tantivy, mem);
        let mut stream = items.clone().into_iter().map(Ok);
        admin
            .import_with_memory_keys(&mut stream, Some(&exported_keys))
            .expect("import into empty v1 memory.sqlite3 must migrate cleanly");

        let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
        let ver: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        let has_change_actor: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'change_actor')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let has_pending_wrapped: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_wrapped_records')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ver, umbel_store_embedded::MEMORY_SCHEMA_VERSION);
        assert!(
            has_change_actor,
            "v1 -> v3 migration must create change_actor"
        );
        assert!(
            has_pending_wrapped,
            "v1 -> v3 migration must create pending_wrapped_records"
        );

        // D214 pre-migration recovery copy must be created at v1 before upgrading in place (#81).
        let pre_copy =
            umbel_store::migration_copy::pre_migration_path(&store_dir.join("memory.sqlite3"), 1);
        assert!(
            pre_copy.is_file(),
            "expected D214 pre-migration copy at {}",
            pre_copy.display()
        );
        let pre_conn = rusqlite::Connection::open(&pre_copy).unwrap();
        let pre_ver: u32 = pre_conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(pre_ver, 1, "D214 pre-migration copy must open at v1");
    }

    // Case 2: empty newer-schema `memory.sqlite3` (`user_version = 99`) must be refused with
    // `VersionUnsupported` and never downgraded to v2.
    {
        let dst_new = EmbeddedBackend::new(dir.path().join("dst-new"), opts());
        let space = dst_new.provision_space("main").expect("provision dst-new");
        let store_dir = dst_new.space_dir("main").join("store");
        drop(space);
        {
            let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; \
                 PRAGMA user_version = 99;",
            )
            .unwrap();
        }
        let sp = dst_new.space_dir("main");
        let sqlite = std::sync::Arc::new(SqliteStore::open(&sp, "main", opts()).unwrap());
        let tantivy = std::sync::Arc::new(TantivyIndex::open(&sp, "main", opts()).unwrap());
        let mem = std::sync::Arc::new(SqliteMemoryStore::open(&sp, "main", opts()).unwrap());
        let admin = EmbeddedSpaceAdmin::new(sp, "main".to_owned(), opts(), sqlite, tantivy, mem);
        let mut stream = items.into_iter().map(Ok);
        let err = admin
            .import_with_memory_keys(&mut stream, Some(&exported_keys))
            .expect_err("newer memory schema must be refused");
        assert!(
            matches!(err, StoreError::VersionUnsupported { found: 99, .. }),
            "expected VersionUnsupported, got {err:?}"
        );
        let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
        let ver: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 99, "newer user_version must not be downgraded");
    }
}

#[test]
fn embedded_import_refuses_document_state_contradicting_change_history() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let mut items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));
    let mut mutated = false;
    for item in &mut items {
        if let ArchiveItem::Document { rev, .. } = item {
            *rev += 10;
            mutated = true;
            break;
        }
    }
    assert!(mutated, "expected a document item to mutate");

    let dst = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let space = dst.provision_space("main").expect("provision dst");
    let mut stream = items.into_iter().map(Ok);
    let err = space
        .admin
        .import(&mut stream)
        .expect_err("document rev contradicting change history must be refused");
    assert!(
        matches!(err, StoreError::Invalid(_)),
        "expected StoreError::Invalid, got {err:?}"
    );
    assert_eq!(
        space.documents.head().expect("head"),
        0,
        "rejected import must leave target space empty"
    );
}

#[test]
fn import_refuses_memory_db_with_unrelated_table_and_preserves_it() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let src_dir = dir.path().join("src");
    let items = export(&EmbeddedBackend::new(&src_dir, opts()));
    let exported_keys = umbel_store_embedded::read_keyfile_entries(
        &src_dir.join("main/store/memory.keys"),
        None,
        Duration::from_secs(5),
    )
    .expect("read source keys");

    for table in ["custom_notes", "sqliteNotes"] {
        let dst = EmbeddedBackend::new(dir.path().join(format!("dst-{table}")), opts());
        let space = dst.provision_space("main").expect("provision dst");
        let store_dir = dst.space_dir("main").join("store");
        drop(space);
        {
            let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE {table} (id INTEGER PRIMARY KEY, body TEXT NOT NULL); \
                 INSERT INTO {table} VALUES (1, 'preserve-me');"
            ))
            .unwrap();
        }

        let sp = dst.space_dir("main");
        let sqlite = std::sync::Arc::new(SqliteStore::open(&sp, "main", opts()).unwrap());
        let tantivy = std::sync::Arc::new(TantivyIndex::open(&sp, "main", opts()).unwrap());
        let mem = std::sync::Arc::new(SqliteMemoryStore::open(&sp, "main", opts()).unwrap());
        let admin = EmbeddedSpaceAdmin::new(sp, "main".to_owned(), opts(), sqlite, tantivy, mem);
        let mut stream = items.clone().into_iter().map(Ok);
        let err = admin
            .import_with_memory_keys(&mut stream, Some(&exported_keys))
            .expect_err("memory.sqlite3 with unrelated user table must be refused");
        assert!(
            matches!(err, StoreError::Conflict { .. }),
            "{table}: expected Conflict, got {err:?}"
        );

        let conn = rusqlite::Connection::open(store_dir.join("memory.sqlite3")).unwrap();
        let preserved: String = conn
            .query_row(&format!("SELECT body FROM {table} WHERE id = 1"), [], |r| {
                r.get(0)
            })
            .expect("pre-existing unrelated table must survive refused import");
        assert_eq!(preserved, "preserve-me", "{table}");
    }
}

#[test]
fn crash_recovery_resets_user_version_on_preexisting_placeholder_and_allows_retry() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let dst_root = dir.path().join("dst");
    let dst = EmbeddedBackend::new(&dst_root, opts());
    let space = dst.provision_space("main").expect("provision dst");
    let mem_path = dst.space_dir("main").join("store/memory.sqlite3");
    drop(space);
    // Pre-existing empty unprovisioned SQLite placeholder (`user_version = 0`, zero tables).
    {
        let conn = rusqlite::Connection::open(&mem_path).expect("create placeholder");
        conn.pragma_update(None, "user_version", 0_u32).unwrap();
    }

    // Crash after `PendingMemTx::commit` wrote schema v2 + `user_version = 2` into the placeholder.
    let cwd = tempfile::tempdir().expect("a working directory");
    let output = Command::new(std::env::current_exe().expect("the test binary"))
        .args(["--exact", "import_rollback::import_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir.path())
        .env("UMBEL_TEST_CRASH_AT", "import-after-memory")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("running the crashing child");
    assert!(
        !output.status.success(),
        "child should abort at import-after-memory"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("UMBEL-CRASH-AT import-after-memory"),
        "expected UMBEL-CRASH-AT import-after-memory on stderr, got: {stderr}"
    );

    // Reopen triggers crash recovery, which must drop the imported tables AND reset
    // `user_version` back to 0 so the placeholder is not rejected as corrupt on retry.
    let healed = dst.open_space("main").expect("reopen after crash");
    assert_eq!(healed.documents.head().expect("head"), 0);
    {
        let conn = rusqlite::Connection::open(&mem_path).expect("inspect recovered placeholder");
        let ver: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(
            ver, 0,
            "crash recovery must reset placeholder user_version to 0"
        );
    }

    // Retry import cleanly into the healed space.
    let items = export(&EmbeddedBackend::new(dir.path().join("src"), opts()));
    place_keys(dir.path());
    let mut stream = items.into_iter().map(Ok);
    healed
        .admin
        .import(&mut stream)
        .expect("retry import must succeed after placeholder recovery");
    assert_eq!(healed.documents.head().expect("head"), 3);
}

#[test]
fn snapshot_returns_busy_while_move_lock_held_exclusively() {
    let dir = tempfile::tempdir().expect("a directory");
    seed(&dir.path().join("src"));
    let backend = EmbeddedBackend::new(
        dir.path().join("src"),
        StoreOptions {
            lock_timeout_ms: 80,
        },
    );
    let space = backend.open_space("main").expect("open seeded space");
    let lock_path = backend.space_dir("main").join("move.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .expect("open move.lock");
    // `open_space` has dropped its shared `move.lock` by now, but a test in this binary that
    // spawns a process at the same moment can still hold a copy of that descriptor between fork
    // and exec, which on a loaded host lasts long enough for one `try_lock` to see `WouldBlock`
    // (#4598). Wait a bounded time: a lock `open_space` kept for good still fails here.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match lock_file.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(e) => panic!("acquire exclusive move.lock for test within 10 s: {e:?}"),
        }
    }
    let err = match space.admin.snapshot() {
        Ok(_) => panic!("snapshot must wait on move.lock and return Busy"),
        Err(e) => e,
    };
    assert!(
        matches!(err, StoreError::Busy),
        "expected StoreError::Busy while move.lock held exclusively, got {err:?}"
    );
    drop(lock_file);
    let snap = space
        .admin
        .snapshot()
        .expect("snapshot succeeds once move.lock is released");
    assert_eq!(snap.heads().documents, 3);
}

#[test]
fn unprovisioned_memory_read_creates_no_files() {
    let dir = tempfile::tempdir().expect("a directory");
    let mem = SqliteMemoryStore::open(dir.path(), "main", opts()).expect("open handle");
    let entries = |p: &Path| -> Vec<String> {
        let mut out = Vec::new();
        let mut stack = vec![p.to_path_buf()];
        while let Some(next) = stack.pop() {
            if let Ok(rd) = std::fs::read_dir(&next) {
                for e in rd.flatten() {
                    let path = e.path();
                    out.push(path.strip_prefix(p).unwrap().display().to_string());
                    if path.is_dir() {
                        stack.push(path);
                    }
                }
            }
        }
        out.sort();
        out
    };
    let before = entries(dir.path());
    let err = mem.head().expect_err("unprovisioned head must fail");
    assert!(
        matches!(err, StoreError::NotProvisioned),
        "expected NotProvisioned, got {err:?}"
    );
    assert_eq!(
        entries(dir.path()),
        before,
        "reading an unprovisioned memory store must create no files (including move.lock)"
    );
}
