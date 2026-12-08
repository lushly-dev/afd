//! Regression tests for Part 2 PostgreSQL core move guards, authenticated CAS transitions,
//! retired-target orphan epoch cleanup, ordinary handle/KeyAdmin store_id pinning, copying-target
//! index writer orphan reconciliation, erasure-outbox emptiness, and unretired-aborted target
//! protection (phase 6 specification, section 6.3).

use std::sync::Arc;
use std::time::Duration;

use umbel_store::conformance::samples;
use umbel_store::{
    DocGraph, DocumentStore, Expect, GraphBatch, GraphStore, KeyAdmin, MemoryStore, Node,
    ReaderFilter, RetiredMark, SearchIndex, StoreAdmin, StoreError,
};
use umbel_store_postgres::schema::SchemaName;
use umbel_store_postgres::{
    ATTEST_KEY, DEFAULT_ROTATE_HOURS, FilesKeyring, Keyring, KeyringBackend, MoveCasAction,
    MoveCasClock, MoveRowAuth, NAMING_KEY, PgDocumentStore, PgGraphStore, PgIndex, PgMemoryStore,
    PgSpaceAdmin, PgSpaceContext, PostgresKeyring, StoredMoveRecord, TestKeyService, attest_mac,
    migrate_keyring, migrate_meta, migrate_space, prepare_pg_move_target, register_space,
    retire_pg_space_checked, space_lookup_bytes, transition_move_record_cas_checked,
    upsert_move_record, verify_pg_copying_target,
};

#[allow(clippy::too_many_arguments)]
fn signed_move_row(
    move_id: &str,
    space: &str,
    backend_id: &str,
    sl: &[u8],
    sid: &str,
    state: &str,
    attest_key: &[u8; 32],
    updated_at: i64,
) -> StoredMoveRecord {
    let mut unsigned = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "from": { "backend": "pg1", "storeId": "src-test" },
        "to": { "backend": backend_id, "storeId": sid },
        "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "heads": { "documents": 0, "memory": 0 },
        "state": state,
        "frozenAt": "2026-12-01T00:00:00.000Z"
    });
    let canonical = umbel_store::canonical_json(&unsigned);
    let mac_bytes = attest_mac(attest_key, canonical.as_bytes());
    let mut mac_hex = String::with_capacity(64);
    for b in &mac_bytes {
        use std::fmt::Write as _;
        let _ = write!(mac_hex, "{b:02x}");
    }
    let obj = unsigned.as_object_mut().expect("object");
    obj.remove("space");
    obj.insert(
        "mac".to_owned(),
        serde_json::Value::String(format!("hmac-sha256:{mac_hex}")),
    );
    StoredMoveRecord {
        move_id: move_id.to_owned(),
        space_lookup: sl.to_vec(),
        state: state.to_owned(),
        record_json: serde_json::to_vec(&unsigned).expect("json"),
        mac: mac_bytes,
        updated_at,
    }
}

#[test]
fn b1_transition_cas_checked_rejects_unauthenticated_predecessor_and_mismatched_successor() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let move_id = "mv-b1-auth-cas";
    let store_id = format!("mv:{move_id}:0123456789abcdef0123456789abcdef");
    migrate_space(&admin, &schema, cluster.runtime().user(), &store_id).expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let sl = space_lookup_bytes(&naming, "main");
    let now = 1_700_000_000_000;

    // 1. Seed a corrupt/unauthenticated `verified` row (dummy MAC + unsigned JSON).
    let corrupt_pred = StoredMoveRecord {
        move_id: move_id.to_owned(),
        space_lookup: sl.clone(),
        state: "verified".to_owned(),
        record_json: br#"{"state":"verified"}"#.to_vec(),
        mac: vec![0xaa; 32],
        updated_at: now,
    };
    upsert_move_record(&pool, &corrupt_pred).expect("seed corrupt predecessor");

    let valid_switched = signed_move_row(
        move_id,
        "main",
        "pg2",
        &sl,
        &store_id,
        "switched",
        &attest,
        now + 1,
    );
    let auth = MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg2"),
    };
    let switched_clone = valid_switched.clone();
    let err = transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        Some(&store_id),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(switched_clone, ())),
    )
    .expect_err("unauthenticated predecessor must not be overwritten");
    assert!(
        matches!(err, StoreError::Corrupt(_)),
        "expected Corrupt on unauthenticated predecessor, got {err:?}"
    );
    let still = umbel_store_postgres::load_move_record(&pool, move_id)
        .expect("reload")
        .expect("present");
    assert_eq!(
        still.state, "verified",
        "corrupt predecessor must remain intact"
    );

    // 2. Replace with a valid signed `verified` row; try committing a valid signed successor
    //    bound to a DIFFERENT target storeId -> must fail with Corrupt.
    let valid_verified = signed_move_row(
        move_id, "main", "pg2", &sl, &store_id, "verified", &attest, now,
    );
    upsert_move_record(&pool, &valid_verified).expect("seed valid verified row");

    let wrong_target_succ = signed_move_row(
        move_id,
        "main",
        "pg2",
        &sl,
        &format!("mv:{move_id}:ffffffffffffffffffffffffffffffff"),
        "switched",
        &attest,
        now + 2,
    );
    let err_succ = transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        Some(&store_id),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(wrong_target_succ, ())),
    )
    .expect_err("successor with mismatched to.storeId must fail");
    assert!(
        matches!(err_succ, StoreError::Corrupt(_)),
        "expected Corrupt on mismatched successor target, got {err_succ:?}"
    );

    // 3. Matching signed predecessor + signed successor commits cleanly.
    let switched_ok = valid_switched;
    transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        Some(&store_id),
        auth,
        MoveCasClock::None,
        move |cur, _| {
            if cur.state != "verified" {
                return Err(StoreError::Busy);
            }
            Ok(MoveCasAction::Commit(switched_ok, ()))
        },
    )
    .expect("valid signed verified -> switched CAS must succeed");
}

#[test]
fn b2_retired_prepare_crash_between_keyring_and_commit_releases_orphan_period_key() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");
    migrate_keyring(&admin, cluster.runtime().user()).expect("migrate keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(PostgresKeyring::new(pool.clone(), ks.clone()));
    let backend: Arc<dyn KeyringBackend> = pg_kr.clone();
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "orig-b2").expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    // Retire the space cleanly (epoch 1 destroyed, retired_complete = true).
    let admin_handle = PgSpaceAdmin::new(ctx.clone());
    admin_handle
        .retire(RetiredMark {
            move_id: "mv-retire-1".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T00:00:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire space");
    assert!(
        backend
            .list_epochs("pg2", schema.as_str())
            .unwrap()
            .is_empty(),
        "retired space must have 0 keyring epochs"
    );

    // 1. In-process error in `build_record` cleans up the newly created epoch immediately.
    let err = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-fail", |_| {
        Err(StoreError::Busy)
    })
    .expect_err("failing build_record must abort prepare");
    assert!(matches!(err, StoreError::Busy));
    assert!(
        backend
            .list_epochs("pg2", schema.as_str())
            .unwrap()
            .is_empty(),
        "failed prepare must not leave orphan keyring epochs"
    );

    // 2. Simulate a hard crash between keyring allocation and PG commit:
    //    `umbel_meta.epochs` holds `(schema, 3, 'created')` and keyring holds epoch 3 under an
    //    active period key, while `head.retired_complete = true`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at) \
                 VALUES ('{}', 3, 'created', 1700000000000);",
                schema.as_str()
            ),
        )
        .expect("seed created epoch intent");
    let (_ek, orphan_period) = ctx
        .keyring()
        .ensure_epoch_key_in_allocation(
            "pg2",
            schema.as_str(),
            3,
            umbel_store_postgres::keyring::PeriodAllocation::FreshNext,
        )
        .expect("allocate orphan epoch 3");
    let active_before: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT count(*) FROM umbel_keyring.period_keys \
                 WHERE backend_id = 'pg2' AND period_id = {orphan_period} AND state = 'active';"
            ),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        active_before, 1,
        "orphan period key should be active before recovery"
    );

    // 3. Recovery via `retire_resume()` destroys the orphan epoch AND its period key!
    let cleaned = admin_handle.retire_resume().expect("retire_resume");
    assert!(
        cleaned,
        "retire_resume must clean up orphan epoch from crashed prepare"
    );
    assert!(
        backend
            .list_epochs("pg2", schema.as_str())
            .unwrap()
            .is_empty(),
        "retire_resume must destroy orphan epoch key in keyring"
    );
    let active_after: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT count(*) FROM umbel_keyring.period_keys \
                 WHERE backend_id = 'pg2' AND period_id = {orphan_period} AND state = 'active';"
            ),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        active_after, 0,
        "orphan period key must be destroyed once orphan epoch is cleaned up"
    );

    // 4. Subsequent prepare succeeds with epoch 4 (> 3) and zero orphan epochs left in keyring.
    let sl = space_lookup_bytes(&naming, "main");
    let new_sid = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-ok", |sid| {
        Ok(signed_move_row(
            "mv-ok",
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare after recovery must succeed");
    assert!(new_sid.starts_with("mv:mv-ok:"));
    let live_epochs = backend.list_epochs("pg2", schema.as_str()).unwrap();
    assert_eq!(
        live_epochs.len(),
        1,
        "only the newly committed epoch should remain in keyring: {live_epochs:?}"
    );
    assert_eq!(live_epochs[0].epoch, 4);
}

#[test]
fn b3_open_and_roll_forward_pins_ordinary_handles_and_key_admin_against_replacement() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "incarnation-1")
        .expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    // Instance 1 opens the space through `open_and_roll_forward()` (exact ordinary open path)
    // and retains handles without issuing any prior read or write.
    let ctx1 = PgSpaceContext::new(
        pool.clone(),
        kr.clone(),
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx1.key_admin().initialize_epoch().expect("init epoch 1");
    PgSpaceAdmin::new(ctx1.clone())
        .open_and_roll_forward()
        .expect("ordinary open_and_roll_forward");
    assert_eq!(ctx1.bound_store_id(), Some("incarnation-1"));
    let retained_graph = PgGraphStore::new(ctx1.clone());
    let retained_docs = PgDocumentStore::new(ctx1.clone());
    let retained_keys = ctx1.key_admin();

    // Instance 2 retires incarnation 1, re-prepares incarnation 2, and switches it live.
    let ctx2 = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    PgSpaceAdmin::new(ctx2.clone())
        .retire(RetiredMark {
            move_id: "mv-out".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T00:00:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire incarnation 1");

    let sl = space_lookup_bytes(&naming, "main");
    let move_in = "mv-in-2";
    let sid2 = prepare_pg_move_target(&ctx2, zeroize::Zeroizing::new(*naming), move_in, |sid| {
        Ok(signed_move_row(
            move_in,
            "main",
            "pg1",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare incarnation 2");
    let auth = MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg1"),
    };
    // Step through `verified`: `copying -> switched` is not a legal step (D248).
    let verified2 = signed_move_row(
        move_in,
        "main",
        "pg1",
        &sl,
        &sid2,
        "verified",
        &attest,
        1_700_000_000_001,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        move_in,
        Some(&sid2),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(verified2, ())),
    )
    .expect("copying -> verified");
    let switched2 = signed_move_row(
        move_in,
        "main",
        "pg1",
        &sl,
        &sid2,
        "switched",
        &attest,
        1_700_000_000_001,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        move_in,
        Some(&sid2),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(switched2, ())),
    )
    .expect("switch incarnation 2");

    // Seed a document + graph node into incarnation 2 via ctx2.
    let docs2 = PgDocumentStore::new(ctx2.clone());
    let doc_id = "notes/inc2-doc".to_owned();
    let meta2 = docs2
        .put_document(
            samples::document(&doc_id, &["space"], "incarnation 2 body", "tr-inc2"),
            Expect::Absent,
        )
        .expect("seed incarnation 2 doc");
    let graph2 = PgGraphStore::new(ctx2.clone());
    graph2
        .apply(
            GraphBatch {
                entries: vec![(
                    doc_id,
                    Some(DocGraph {
                        nodes: vec![Node {
                            id: "node-new".to_owned(),
                            kind: "doc".to_owned(),
                            label: "New".to_owned(),
                        }],
                        edges: Vec::new(),
                    }),
                )],
            },
            meta2.rev,
        )
        .expect("seed incarnation 2 graph");

    // Retained handles from incarnation 1 MUST fail with Busy and NEVER mutate incarnation 2!
    assert!(
        matches!(retained_graph.clear(meta2.rev), Err(StoreError::Busy)),
        "retained graph handle must not clear replacement incarnation"
    );
    assert!(
        matches!(
            retained_docs.put_document(
                samples::document("notes/stale", &["space"], "should fail", "tr-stale"),
                Expect::Absent,
            ),
            Err(StoreError::Busy)
        ),
        "retained document handle must not write replacement incarnation"
    );
    assert!(
        matches!(retained_keys.begin_epoch_now(), Err(StoreError::Busy)),
        "retained PgKeyAdmin must not rotate replacement incarnation"
    );
    assert!(
        matches!(retained_keys.status(), Err(StoreError::Busy)),
        "retained PgKeyAdmin::status must reject replacement incarnation"
    );

    // Incarnation 2's graph node is completely intact.
    let nodes = graph2
        .nodes(&["node-new".to_owned()], &ReaderFilter::derivation())
        .expect("read nodes");
    assert_eq!(nodes.len(), 1, "incarnation 2 node must survive");
    assert_eq!(nodes[0].label, "New");
}

#[test]
fn b4_crashed_copying_index_writer_reacquires_lock_and_reader_guard_allows_digest() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let cache_dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "orig-b4").expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let base_ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let sl = space_lookup_bytes(&naming, "main");
    let move_id = "mv-b4-copy-idx";
    let sid = prepare_pg_move_target(&base_ctx, zeroize::Zeroizing::new(*naming), move_id, |s| {
        Ok(signed_move_row(
            move_id,
            "main",
            "pg2",
            &sl,
            s,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare copying target");

    // Writer 1 opens guarded PgIndex on the `copying` target and commits initial manifest.
    let writer_ctx = base_ctx
        .clone()
        .with_move_writer_guard(move_id.to_owned(), sid.clone());
    let idx1 = PgIndex::open(writer_ctx.clone(), cache_dir.path(), Duration::from_secs(5))
        .expect("open guarded PgIndex");
    {
        let mut w = idx1.writer().expect("acquire writer 1");
        w.replace(
            &"notes/doc-1".to_owned(),
            vec![samples::chunk(
                "notes/doc-1",
                0,
                "First",
                "copying target body",
                &["space"],
            )],
        )
        .expect("replace doc 1");
        w.commit(1).expect("commit doc 1");
    }
    drop(idx1);

    // Simulate a crashed prior writer that uploaded an uncommitted orphan segment row in
    // `index_files` absent from committed `meta.json` / `.managed.json`.
    let ek1 = backend.load_epoch_key("pg2", schema.as_str(), 1).unwrap();
    let lk1 = umbel_store_postgres::derive_space_lookup_key(&ek1, "main", 1);
    let orphan_name = "deadbeefdeadbeefdeadbeefdeadbeef.store";
    let nl = umbel_store_postgres::lookup_value(
        &lk1,
        umbel_store_postgres::LookupDomain::IndexFile,
        orphan_name.as_bytes(),
    );
    let dk = umbel_store_postgres::DataKey::generate().unwrap();
    let wk = umbel_store_postgres::wrap_data_key(&ek1, "main", 1, "index_files", &nl, &dk).unwrap();
    let mirror = umbel_store_postgres::IndexFileMirror {
        name: orphan_name.to_owned(),
        size_bytes: 0,
        chunk_count: 0,
        deleted_at: None,
    };
    let (sm, _) = umbel_store_postgres::seal_mirror(
        &dk,
        "main",
        "index_files",
        umbel_store_postgres::AAD_VERSION_V2,
        &mirror,
    )
    .unwrap();
    let sn = umbel_store_postgres::seal_value(
        &dk,
        &umbel_store_postgres::ValueAad {
            space_id: "main",
            table: "index_files",
            row_id: orphan_name,
            rev: 0,
            column: "sealed_name",
        },
        orphan_name.as_bytes(),
        umbel_store_postgres::PaddingBucket::Identifier,
    )
    .unwrap();
    let nl_hex = umbel_store_postgres::encode_hex(&nl);
    let wk_hex = umbel_store_postgres::encode_hex(&wk);
    let sn_hex = umbel_store_postgres::encode_hex(&sn);
    let sm_hex = umbel_store_postgres::encode_hex(&sm);
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "INSERT INTO {}.index_files \
                 (name_lookup, size_bytes, chunk_count, epoch, deleted_at, wrapped_key, sealed_name, sealed_mirror) \
                 VALUES (decode('{nl_hex}','hex'), 0, 0, 1, NULL, decode('{wk_hex}','hex'), decode('{sn_hex}','hex'), decode('{sm_hex}','hex'));",
                schema.as_str()
            ),
        )
        .expect("seed orphan index_files row");

    // Writer 2 reacquires INDEX_WRITER_LOCK while target is STILL `copying`:
    // `reconcile_uncommitted_segments` MUST succeed via the authenticated copying write path!
    let cache_dir2 = tempfile::tempdir().unwrap();
    let idx2 = PgIndex::open(writer_ctx, cache_dir2.path(), Duration::from_secs(5))
        .expect("reopen guarded PgIndex");
    {
        let mut w = idx2
            .writer()
            .expect("second guarded writer must reconcile orphan segment on copying target");
        w.replace(
            &"notes/doc-2".to_owned(),
            vec![samples::chunk(
                "notes/doc-2",
                0,
                "Second",
                "after crash recovery",
                &["space"],
            )],
        )
        .expect("replace doc 2");
        w.commit(2).expect("commit doc 2");
    }

    let orphan_live: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT count(*) FROM {}.index_files \
                 WHERE name_lookup = decode('{nl_hex}','hex') AND deleted_at IS NULL;",
                schema.as_str()
            ),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        orphan_live, 0,
        "orphan segment must be soft-deleted during writer lock acquire"
    );

    // Reader guard (`with_move_reader_guard`) must allow `PgSpaceAdmin::digest()` on `copying`
    // target (Opus #2).
    let reader_ctx = base_ctx.with_move_reader_guard(move_id.to_owned(), sid);
    let digest = PgSpaceAdmin::new(reader_ctx)
        .digest()
        .expect("reader-guarded digest must succeed on copying target");
    assert!(digest.content.as_str().starts_with("sha256:"));
}

#[test]
fn b5_prepare_rejects_occupied_memory_erasure_outbox_with_zero_revs() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let orig_sid = "orig-erasure-outbox-sid";
    migrate_space(&admin, &schema, cluster.runtime().user(), orig_sid).expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx = PgSpaceContext::new(
        pool,
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    // Runtime-role `erasure_swept` writes a sealed per-instance cursor into `memory_erasure_outbox`
    // while `doc_rev == 0` and `memory_rev == 0`.
    let mem = PgMemoryStore::new(ctx.clone());
    mem.erasure_swept("inst-a", 42)
        .expect("erasure_swept persists cursor");

    let sl = space_lookup_bytes(&naming, "main");
    let err = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-b5", |sid| {
        Ok(StoredMoveRecord {
            move_id: "mv-b5".to_owned(),
            space_lookup: sl.clone(),
            state: "copying".to_owned(),
            record_json: format!(r#"{{"id":"mv-b5","to":"{sid}"}}"#).into_bytes(),
            mac: vec![0xbb; 32],
            updated_at: 1_700_000_000_000,
        })
    })
    .expect_err("prepare must reject occupied memory_erasure_outbox");
    assert!(
        matches!(err, StoreError::Invalid(_)),
        "expected Invalid on occupied memory_erasure_outbox, got {err:?}"
    );
    let after_sid = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT store_id FROM {}.head WHERE id = 1;",
                schema.as_str()
            ),
        )
        .unwrap();
    assert_eq!(after_sid.trim(), orig_sid);
}

#[test]
fn b6_prepare_refuses_superseding_unretired_aborted_target_and_verify_copying_authenticates() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "orig-b6").expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let sl = space_lookup_bytes(&naming, "main");

    // 1. Move A prepares the target.
    let sid_a = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-a", |sid| {
        Ok(signed_move_row(
            "mv-a",
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare mv-a");

    // `verify_pg_copying_target` succeeds for matching (mv-a, sid_a) and rejects wrong move_id.
    verify_pg_copying_target(&ctx, "mv-a", &sid_a).expect("matching copying target");
    assert!(
        matches!(
            verify_pg_copying_target(&ctx, "mv-other", &sid_a),
            Err(StoreError::Busy)
        ),
        "verify_pg_copying_target must reject mismatched move_id"
    );

    // 2. Move A aborts (`copying -> aborted`) via signed CAS, then crashes BEFORE writing the
    //    target's retirement mark onto `<schema>.head`.
    let auth = MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg2"),
    };
    let aborted_a = signed_move_row(
        "mv-a",
        "main",
        "pg2",
        &sl,
        &sid_a,
        "aborted",
        &attest,
        1_700_000_000_001,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        "mv-a",
        Some(&sid_a),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(aborted_a, ())),
    )
    .expect("abort mv-a");

    // 3. Move B tries to prepare the same space BEFORE Move A's retirement completes -> MUST fail
    //    with `Busy` and leave `head.store_id == sid_a` intact!
    let err_b = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-b", |sid| {
        Ok(signed_move_row(
            "mv-b",
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_002,
        ))
    })
    .expect_err("second prepare must not supersede unretired aborted target");
    assert!(
        matches!(err_b, StoreError::Busy),
        "expected Busy on unretired aborted target, got {err_b:?}"
    );

    // 4. Move A's abort recovery retires the target with its expected `sid_a` -> succeeds!
    retire_pg_space_checked(
        &ctx,
        RetiredMark {
            move_id: "mv-a".to_owned(),
            target_backend: "aborted".to_owned(),
            retired_at: "2026-12-01T00:00:02.000Z".to_owned(),
            completed: false,
        },
        Some(&sid_a),
    )
    .expect("abort recovery retire of mv-a must succeed");

    // 5. Now Move B prepares the cleanly retired target -> succeeds!
    let sid_b = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-b", |sid| {
        Ok(signed_move_row(
            "mv-b",
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_003,
        ))
    })
    .expect("prepare mv-b after mv-a retired must succeed");
    assert!(sid_b.starts_with("mv:mv-b:"));

    // 6. Astra #8: deleting the bound `umbel_meta.moves` row causes BOTH reads and writes to
    //    report `StoreError::Corrupt` consistently.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            "DELETE FROM umbel_meta.moves WHERE move_id = 'mv-b';",
        )
        .expect("delete bound move row");
    let graph = PgGraphStore::new(ctx.clone());
    assert!(
        matches!(graph.clear(0), Err(StoreError::Corrupt(_))),
        "write on missing bound move row must return Corrupt"
    );
    assert!(
        matches!(
            graph.nodes(&["any".to_owned()], &ReaderFilter::derivation()),
            Err(StoreError::Corrupt(_))
        ),
        "read on missing bound move row must return Corrupt"
    );
}

#[test]
fn b2_fresh_target_retry_and_lost_commit_ack_preserve_committed_key() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "orig-fresh").expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let sl = space_lookup_bytes(&naming, "main");

    // 1. Fresh space prepare fails inside `build_record`: cleans up epoch 1 AND deletes the
    //    uncommitted `'created'` row so retry is NOT permanently wedged with `EpochMissing`.
    let err = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-fresh-1", |_| {
        Err(StoreError::Busy)
    })
    .expect_err("failing build_record must abort fresh prepare");
    assert!(matches!(err, StoreError::Busy));
    assert!(
        backend
            .list_epochs("pg2", schema.as_str())
            .unwrap()
            .is_empty(),
        "failed fresh prepare must destroy uncommitted epoch 1"
    );

    // 2. Simulate a crash after committing `(schema, 1, 'created')` and BEFORE allocating epoch 1
    //    in the keyring. Verify that `initialize_epoch()` promotes that `'created'` row to
    //    `'current'` so a subsequent failed `prepare_pg_move_target` does NOT destroy the
    //    initialized epoch-1 key!
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at) \
                 VALUES ('{}', 1, 'created', 1700000000000);",
                schema.as_str()
            ),
        )
        .expect("seed interrupted created epoch 1 intent");
    ctx.key_admin()
        .initialize_epoch()
        .expect("initialize_epoch must promote existing 'created' row to 'current'");
    let ep1_state = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT state FROM umbel_meta.epochs WHERE schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .unwrap();
    assert_eq!(
        ep1_state.trim(),
        "current",
        "initialize_epoch must promote 'created' row to 'current'"
    );
    let err_after_init = prepare_pg_move_target(
        &ctx,
        zeroize::Zeroizing::new(*naming),
        "mv-fresh-1b",
        |_| Err(StoreError::Busy),
    )
    .expect_err("failing build_record must abort prepare");
    assert!(matches!(err_after_init, StoreError::Busy));
    assert!(
        backend.load_epoch_key("pg2", schema.as_str(), 1).is_ok(),
        "failed prepare after initialize_epoch must NOT destroy the initialized epoch-1 key"
    );

    // 2b. Reset to a fresh un-initialized space with an interrupted `(schema, 1, 'created')` row
    //     and NO keyring key -> retrying `prepare_pg_move_target` MUST resume and succeed!
    backend
        .destroy_epoch_key("pg2", schema.as_str(), 1)
        .expect("reset epoch 1 key");
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET state = 'created', switched_at = NULL \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .expect("reset epoch 1 intent to created");

    let sid = prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), "mv-fresh-2", |s| {
        Ok(signed_move_row(
            "mv-fresh-2",
            "main",
            "pg2",
            &sl,
            s,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("retry after interrupted created epoch 1 intent must succeed");

    // 3. Lost commit ACK: PG already committed `head.store_id == sid` and `state = 'current'`.
    //    Invoking rollback MUST preserve epoch 1 in the keyring!
    umbel_store_postgres::test_rollback_created_epoch_if_abandoned(&ctx, 1, &sid, true)
        .expect("rollback check on committed fresh target");
    assert!(
        backend.load_epoch_key("pg2", schema.as_str(), 1).is_ok(),
        "lost commit ACK rollback must NOT destroy committed epoch 1 key"
    );

    // Same for retired-target rollback path: must NOT destroy a committed target's current key!
    umbel_store_postgres::test_rollback_created_epoch_if_abandoned(&ctx, 1, &sid, false)
        .expect("rollback check on committed retired-style target");
    assert!(
        backend.load_epoch_key("pg2", schema.as_str(), 1).is_ok(),
        "lost commit ACK rollback (retired branch) must NOT destroy committed key"
    );
}

#[test]
fn b3_move_guarded_key_admin_pins_target_and_blocks_copying_rotation() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    migrate_space(&admin, &schema, cluster.runtime().user(), "orig-guarded-ka")
        .expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let base_ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg2",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let sl = space_lookup_bytes(&naming, "main");

    // 1. Prepare target incarnation 1 (`copying`) and derive a `PgKeyAdmin` from a reader-guarded
    //    context.
    let sid1 = prepare_pg_move_target(&base_ctx, zeroize::Zeroizing::new(*naming), "mv-g1", |s| {
        Ok(signed_move_row(
            "mv-g1",
            "main",
            "pg2",
            &sl,
            s,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare mv-g1");
    let reader_ctx = base_ctx
        .clone()
        .with_move_reader_guard("mv-g1".to_owned(), sid1.clone());
    let guarded_ka = reader_ctx.key_admin();

    // Calling `begin_epoch_now()` while target is still `copying` MUST return `Busy` WITHOUT
    // allocating epoch 2 in the keyring or inserting a `'created'` row in `umbel_meta.epochs`!
    assert!(
        matches!(guarded_ka.begin_epoch_now(), Err(StoreError::Busy)),
        "begin_epoch_now on copying target must fail with Busy"
    );
    assert_eq!(
        backend.list_epochs("pg2", schema.as_str()).unwrap().len(),
        1,
        "rejected begin_epoch_now on copying target must not allocate epoch 2 in keyring"
    );
    let created_rows: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT count(*) FROM umbel_meta.epochs \
                 WHERE schema_name = '{}' AND state = 'created';",
                schema.as_str()
            ),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        created_rows, 0,
        "rejected begin_epoch_now on copying target must not write a 'created' meta row"
    );

    // 2. Abort & retire incarnation 1, then prepare and switch replacement incarnation 2.
    let auth = MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg2"),
    };
    let aborted1 = signed_move_row(
        "mv-g1",
        "main",
        "pg2",
        &sl,
        &sid1,
        "aborted",
        &attest,
        1_700_000_000_001,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        "mv-g1",
        Some(&sid1),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(aborted1, ())),
    )
    .expect("abort mv-g1");
    retire_pg_space_checked(
        &base_ctx,
        RetiredMark {
            move_id: "mv-g1".to_owned(),
            target_backend: "aborted".to_owned(),
            retired_at: "2026-12-01T00:00:01.000Z".to_owned(),
            completed: false,
        },
        Some(&sid1),
    )
    .expect("retire mv-g1");

    let sid2 = prepare_pg_move_target(&base_ctx, zeroize::Zeroizing::new(*naming), "mv-g2", |s| {
        Ok(signed_move_row(
            "mv-g2",
            "main",
            "pg2",
            &sl,
            s,
            "copying",
            &attest,
            1_700_000_000_002,
        ))
    })
    .expect("prepare mv-g2");
    // Step through `verified`: `copying -> switched` is not a legal step (D248).
    let verified2 = signed_move_row(
        "mv-g2",
        "main",
        "pg2",
        &sl,
        &sid2,
        "verified",
        &attest,
        1_700_000_000_003,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        "mv-g2",
        Some(&sid2),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(verified2, ())),
    )
    .expect("copying -> verified");
    let switched2 = signed_move_row(
        "mv-g2",
        "main",
        "pg2",
        &sl,
        &sid2,
        "switched",
        &attest,
        1_700_000_000_003,
    );
    transition_move_record_cas_checked(
        &pool,
        &schema,
        "mv-g2",
        Some(&sid2),
        auth,
        MoveCasClock::None,
        move |_, _| Ok(MoveCasAction::Commit(switched2, ())),
    )
    .expect("switch mv-g2");

    // Retained `guarded_ka` from incarnation 1 MUST fail with `Busy` on replacement incarnation 2!
    assert!(
        matches!(guarded_ka.begin_epoch_now(), Err(StoreError::Busy)),
        "retained move-guarded PgKeyAdmin must not rotate replacement incarnation"
    );
    assert!(
        matches!(guarded_ka.status(), Err(StoreError::Busy)),
        "retained move-guarded PgKeyAdmin::status must reject replacement incarnation"
    );
}

/// #4539 row 25 (D248): a move record's replacement must be a state that may follow the stored
/// one, by the rule both backends share (`MoveRecordState::check_step`). PostgreSQL compared only
/// with the states its caller passed and committed any successor; skipping `verified` is now
/// refused with the shared rule's error and leaves the stored row as it was.
#[test]
fn row_25_a_move_record_step_is_checked_by_the_shared_rule() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let move_id = "mv-row-25";
    let store_id = format!("mv:{move_id}:0123456789abcdef0123456789abcdef");
    migrate_space(&admin, &schema, cluster.runtime().user(), &store_id).expect("migrate space");
    register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");
    let sl = space_lookup_bytes(&naming, "main");
    let now = 1_700_000_000_000;
    let row = |state: &str, at: i64| {
        signed_move_row(move_id, "main", "pg2", &sl, &store_id, state, &attest, at)
    };
    upsert_move_record(&pool, &row("copying", now)).expect("seed copying row");
    let auth = MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg2"),
    };
    let step = |next: StoredMoveRecord| {
        transition_move_record_cas_checked(
            &pool,
            &schema,
            move_id,
            Some(&store_id),
            auth,
            MoveCasClock::None,
            move |_, _| Ok(MoveCasAction::Commit(next, ())),
        )
    };

    let want = umbel_store::MoveRecordState::Copying
        .check_step(umbel_store::MoveRecordState::Switched)
        .unwrap_err();
    let err = step(row("switched", now + 1)).expect_err("copying -> switched skips verified");
    assert_eq!(err.to_string(), want.to_string());
    let still = umbel_store_postgres::load_move_record(&pool, move_id)
        .expect("reload")
        .expect("present");
    assert_eq!(still.state, "copying", "a refused step leaves the row");

    step(row("verified", now + 2)).expect("copying -> verified");
    step(row("switched", now + 3)).expect("verified -> switched");
}
