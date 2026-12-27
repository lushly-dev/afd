//! The SQLite backend's own promises (specification section 3.2): WAL, durability pragmas,
//! schema versioning, the checkpoint policy and what a damaged file does.

// Integration-test helpers fail by panicking; clippy exempts only `#[test]` bodies themselves.
use crate::support;
use rusqlite::Connection;
use support::open_with;
use umbel_store::conformance::samples;
use umbel_store::{DocumentStore, Expect, StoreError};
use umbel_store_embedded::{SqliteStore, StoreOptions};

fn database(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join("store").join("store.sqlite3")
}

#[test]
fn the_store_is_wal_full_sync_with_the_default_autocheckpoint() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(
        dir.path(),
        "main",
        StoreOptions {
            lock_timeout_ms: 1234,
        },
    )
    .expect("opening");
    let info = store.info().expect("info");
    assert_eq!(info.schema_version, umbel_store_embedded::SCHEMA_VERSION);
    assert_eq!(info.journal_mode, "wal");
    assert!(
        info.synchronous_full,
        "decision traces must survive power loss"
    );
    assert!(info.foreign_keys);
    assert_eq!(info.busy_timeout_ms, 1234);
    assert_eq!(info.wal_autocheckpoint, 1000, "SQLite's default is kept");
    assert_eq!(
        info.full_fsync,
        cfg!(target_os = "macos"),
        "fullfsync is on where synchronous=FULL does not flush the drive"
    );
    // The journal mode is persistent: a plain connection finds the file already in WAL.
    let raw = Connection::open(database(dir.path())).expect("a raw connection");
    let mode: String = raw
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .expect("journal_mode");
    assert_eq!(mode, "wal");
}

#[test]
fn a_newer_schema_is_refused_naming_what_this_build_serves() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    drop(open_with(dir.path(), "main", StoreOptions::default()).expect("creating"));
    let raw = Connection::open(database(dir.path())).expect("a raw connection");
    raw.pragma_update(
        None,
        "user_version",
        umbel_store_embedded::SCHEMA_VERSION + 1,
    )
    .expect("bumping the version");
    drop(raw);
    let error = SqliteStore::open(dir.path(), "main", StoreOptions::default())
        .err()
        .expect("a refusal");
    assert_eq!(
        error,
        StoreError::VersionUnsupported {
            found: umbel_store_embedded::SCHEMA_VERSION + 1,
            supported: umbel_store_embedded::SCHEMA_VERSION,
        }
    );
    assert!(
        error.to_string().contains(&format!(
            "version {}",
            umbel_store_embedded::SCHEMA_VERSION + 1
        )) && error.to_string().contains(&format!(
            "up to version {}",
            umbel_store_embedded::SCHEMA_VERSION
        ))
    );
}

#[test]
fn a_store_belongs_to_its_space() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    drop(open_with(dir.path(), "main", StoreOptions::default()).expect("creating"));
    let error = SqliteStore::open(dir.path(), "other", StoreOptions::default())
        .err()
        .expect("a refusal");
    assert!(
        matches!(error, StoreError::Invalid(ref m) if m.contains("main")),
        "{error:?}"
    );
    assert!(SqliteStore::open(dir.path(), "Not A Space", StoreOptions::default()).is_err());
}

#[test]
fn a_file_that_is_not_a_database_is_corrupt() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    std::fs::create_dir_all(dir.path().join("store")).expect("mkdir");
    std::fs::write(database(dir.path()), vec![b'x'; 4096]).expect("writing garbage");
    let error = SqliteStore::open(dir.path(), "main", StoreOptions::default())
        .err()
        .expect("a refusal");
    assert!(matches!(error, StoreError::Corrupt(_)), "{error:?}");
}

#[test]
fn checkpoint_truncates_the_wal_and_is_best_effort_beside_a_reader() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");
    // SQLite checkpoints and deletes the log when the last connection closes. On Windows the
    // pool keeps no idle connection (#3810), so without one held here the log is gone after
    // every call and the first assertion cannot hold (#3952). A connection opens the file only
    // when it is first used, so it reads once to hold its shared lock, without a transaction.
    let holder = Connection::open(database(dir.path())).expect("a connection that keeps the log");
    let _: i64 = holder
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .expect("the holder opens the database");
    for n in 0..20 {
        let id = format!("a/doc-{n}");
        store
            .put_document(samples::document(&id, &["space"], &id, "t"), Expect::Any)
            .expect("put");
    }
    assert!(
        store.info().expect("info").wal_bytes > 0,
        "writes are in the log until a checkpoint"
    );
    store.checkpoint().expect("a checkpoint");
    assert_eq!(
        store.info().expect("info").wal_bytes,
        0,
        "TRUNCATE empties the log"
    );
    // A reader holding a snapshot pins the log; the checkpoint must not fail or wait for it.
    let reader = Connection::open(database(dir.path())).expect("a raw connection");
    reader
        .execute_batch("BEGIN; SELECT count(*) FROM documents;")
        .expect("a read snapshot");
    store
        .put_document(
            samples::document("a/late", &["space"], "x", "t"),
            Expect::Any,
        )
        .expect("a write beside the reader");
    store
        .checkpoint()
        .expect("a busy checkpoint is not an error");
    reader
        .execute_batch("COMMIT")
        .expect("releasing the snapshot");
    store
        .checkpoint()
        .expect("and finishes once the reader is gone");
    assert_eq!(store.info().expect("info").wal_bytes, 0);
}

#[test]
fn reads_leave_no_transaction_open() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");
    store
        .put_document(
            samples::document("a/doc", &["space"], "x", "t"),
            Expect::Any,
        )
        .expect("put");
    let reader = umbel_store::ReaderFilter::tokens(["space"]).expect("reader");
    for _ in 0..5 {
        store.get_document("a/doc", &reader).expect("get");
        store
            .list_documents(&umbel_store::ListQuery::all(10), &reader)
            .expect("list");
    }
    // If any read had pinned the log, a TRUNCATE checkpoint would report busy and leave bytes.
    let raw = Connection::open(database(dir.path())).expect("a raw connection");
    let (busy, _, _): (i64, i64, i64) = raw
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .expect("a checkpoint");
    assert_eq!(busy, 0, "no read transaction is held open");
}

#[test]
fn list_documents_rejects_readable_corrupt_record_without_leaking_sql_or_hidden_rows() {
    use umbel_store::{ByAt, ListQuery, ReaderFilter, Status, Tier, Verification};

    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");

    let mut public_doc = samples::document("handbook/public", &["space"], "body", "t1");
    public_doc.stale_after = Some("2028-01-01T00:00:00Z".to_owned());
    public_doc.verification = Verification {
        tier: Tier::Human,
        last: Some(ByAt {
            by: "human:ada".to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
        }),
        count: 1,
    };
    let public_meta = store.put_document(public_doc, Expect::Any).expect("put");

    let mut secret_doc = samples::document("handbook/secret", &["group:platform"], "secret", "t1");
    secret_doc.status = Status::Deprecated;
    secret_doc.superseded_by = Some("handbook/public".to_owned());
    store.put_document(secret_doc, Expect::Any).expect("put");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");

    // Corrupting the restricted row's record JSON must not affect an outsider who cannot read it,
    // and must return a clean StoreError::Corrupt naming the doc id (never raw SQL) to a member.
    let raw = Connection::open(database(dir.path())).expect("raw connection");
    raw.execute(
        "UPDATE documents SET record = '{not-json' WHERE doc = 'handbook/secret'",
        [],
    )
    .expect("corrupt secret record");
    assert_eq!(
        store
            .list_documents(&ListQuery::all(50), &outsider)
            .expect("outsider unaffected by hidden corrupt row")
            .items,
        vec![public_meta]
    );
    let err = store
        .list_documents(&ListQuery::all(50), &member)
        .expect_err("readable corrupt JSON must fail");
    match err {
        StoreError::Corrupt(msg) => {
            assert!(msg.contains("handbook/secret"), "{msg}");
            assert!(
                !msg.contains("CASE WHEN") && !msg.contains("json_valid"),
                "corrupt error must not leak raw SQL: {msg}"
            );
        }
        other => panic!("expected StoreError::Corrupt, got {other:?}"),
    }

    // Valid JSON missing verification.tier on a readable row must also return StoreError::Corrupt.
    raw.execute(
        "UPDATE documents SET record = '{\"staleAfter\":null}' WHERE doc = 'handbook/secret'",
        [],
    )
    .expect("corrupt secret verification");
    let err = store
        .list_documents(&ListQuery::all(50), &member)
        .expect_err("missing verification.tier must fail");
    assert!(matches!(err, StoreError::Corrupt(_)), "{err:?}");
}

#[test]
fn documents_exist_batches_readable_ids_without_reading_record_or_bytes() {
    use std::collections::BTreeSet;
    use umbel_store::{MAX_DOC_EXISTS_LOOKUP, ReaderFilter};

    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");

    store
        .put_document(
            samples::document("handbook/public", &["space"], "public body", "t1"),
            Expect::Any,
        )
        .expect("put public");
    store
        .put_document(
            samples::document("handbook/secret", &["group:platform"], "secret body", "t1"),
            Expect::Any,
        )
        .expect("put secret");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");
    let empty_reader = ReaderFilter::tokens(std::iter::empty::<&str>()).expect("empty reader");
    let query = vec![
        "handbook/public".to_owned(),
        "handbook/secret".to_owned(),
        "handbook/absent".to_owned(),
        "handbook/public".to_owned(),
    ];

    assert_eq!(
        store.documents_exist(&query, &outsider).expect("outsider"),
        BTreeSet::from(["handbook/public".to_owned()])
    );
    assert_eq!(
        store.documents_exist(&query, &member).expect("member"),
        BTreeSet::from(["handbook/public".to_owned(), "handbook/secret".to_owned()])
    );
    assert_eq!(
        store
            .documents_exist(&query, &ReaderFilter::derivation())
            .expect("derivation"),
        BTreeSet::from(["handbook/public".to_owned(), "handbook/secret".to_owned()])
    );
    assert!(
        store
            .documents_exist(&query, &empty_reader)
            .expect("empty reader")
            .is_empty()
    );
    assert!(
        store
            .documents_exist(&[], &member)
            .expect("empty ids")
            .is_empty()
    );

    let too_many: Vec<String> = (0..=MAX_DOC_EXISTS_LOOKUP)
        .map(|i| format!("handbook/d-{i}"))
        .collect();
    assert!(matches!(
        store.documents_exist(&too_many, &member),
        Err(StoreError::Invalid(_))
    ));

    // Corrupting `record` JSON proves `documents_exist` reads only `documents.doc` and never
    // parses `record` or loads `bytes`, whereas `get_document` fails with `Corrupt`.
    let raw = Connection::open(database(dir.path())).expect("raw connection");
    raw.execute(
        "UPDATE documents SET record = '{corrupt' WHERE doc = 'handbook/public'",
        [],
    )
    .expect("corrupt record");
    assert_eq!(
        store
            .documents_exist(&query, &outsider)
            .expect("documents_exist must not read record or bytes"),
        BTreeSet::from(["handbook/public".to_owned()])
    );
    assert!(matches!(
        store.get_document("handbook/public", &outsider),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn documents_meta_batches_readable_metadata_without_reading_bytes() {
    use std::collections::BTreeMap;
    use umbel_store::{ByAt, MAX_DOC_META_LOOKUP, ReaderFilter, Status, Tier, Verification};

    let dir = tempfile::tempdir().expect("a temporary directory");
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");

    let mut public_doc = samples::document("handbook/public", &["space"], "public body", "t1");
    public_doc.status = Status::Draft;
    public_doc.stale_after = Some("2027-01-01T00:00:00Z".to_owned());
    public_doc.superseded_by = Some("handbook/next".to_owned());
    public_doc.verification = Verification {
        tier: Tier::Human,
        last: Some(ByAt {
            by: "human:ada".to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
        }),
        count: 1,
    };
    let public_meta = store
        .put_document(public_doc, Expect::Any)
        .expect("put public");
    let secret_meta = store
        .put_document(
            samples::document("handbook/secret", &["group:platform"], "secret body", "t1"),
            Expect::Any,
        )
        .expect("put secret");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");
    let empty_reader = ReaderFilter::tokens(std::iter::empty::<&str>()).expect("empty reader");
    let query = vec![
        "handbook/public".to_owned(),
        "handbook/secret".to_owned(),
        "handbook/absent".to_owned(),
        "handbook/public".to_owned(),
    ];

    assert_eq!(
        store.documents_meta(&query, &outsider).expect("outsider"),
        BTreeMap::from([("handbook/public".to_owned(), public_meta.clone())])
    );
    assert_eq!(
        store.documents_meta(&query, &member).expect("member"),
        BTreeMap::from([
            ("handbook/public".to_owned(), public_meta.clone()),
            ("handbook/secret".to_owned(), secret_meta.clone()),
        ])
    );
    assert_eq!(
        store
            .documents_meta(&query, &ReaderFilter::derivation())
            .expect("derivation"),
        BTreeMap::from([
            ("handbook/public".to_owned(), public_meta.clone()),
            ("handbook/secret".to_owned(), secret_meta),
        ])
    );
    assert!(
        store
            .documents_meta(&query, &empty_reader)
            .expect("empty reader")
            .is_empty()
    );
    assert!(
        store
            .documents_meta(&[], &member)
            .expect("empty ids")
            .is_empty()
    );

    let too_many: Vec<String> = (0..=MAX_DOC_META_LOOKUP)
        .map(|i| format!("handbook/d-{i}"))
        .collect();
    assert!(matches!(
        store.documents_meta(&too_many, &member),
        Err(StoreError::Invalid(_))
    ));

    // Dropping `documents.bytes` proves `SqliteStore::documents_meta` never reads document bodies
    // (and would fail if the override fell back to `get_document`), while `get_document` fails.
    let raw = Connection::open(database(dir.path())).expect("raw connection");
    raw.execute("ALTER TABLE documents DROP COLUMN bytes", [])
        .expect("drop bytes column");
    assert_eq!(
        store
            .documents_meta(&query, &outsider)
            .expect("documents_meta must not read documents.bytes"),
        BTreeMap::from([("handbook/public".to_owned(), public_meta)])
    );
    assert!(
        store.get_document("handbook/public", &outsider).is_err(),
        "get_document must fail when documents.bytes is absent"
    );

    // Corrupting `record` JSON still fails closed in `documents_meta`.
    raw.execute(
        "UPDATE documents SET record = '{corrupt' WHERE doc = 'handbook/public'",
        [],
    )
    .expect("corrupt record");
    assert!(matches!(
        store.documents_meta(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
}
