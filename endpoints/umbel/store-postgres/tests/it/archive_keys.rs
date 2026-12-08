//! Unit-level integration checks for cross-backend archive key unwrapping (`archive_keys`).

use std::sync::Arc;

use umbel_store::archive::{ArchiveMemoryKey, base64url_encode};
use umbel_store_postgres::archive_keys::unwrap_archive_memory_keys;
use umbel_store_postgres::keyring::{
    ATTEST_KEY, FilesKeyring, Keyring, KeyringBackend, NAMING_KEY,
};
use umbel_store_postgres::schema::SchemaName;
use umbel_store_postgres::seal::{
    DataKey, LookupDomain, attest_mac, derive_space_lookup_key, lookup_value, wrap_data_key,
};

#[allow(clippy::too_many_arguments)]
fn signed_move_row_for_test(
    move_id: &str,
    space: &str,
    backend_id: &str,
    sl: &[u8],
    sid: &str,
    state: &str,
    attest_key: &[u8; 32],
    updated_at: i64,
) -> umbel_store_postgres::StoredMoveRecord {
    let mut unsigned = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "from": { "backend": "pg1", "storeId": "src-test" },
        "to": { "backend": backend_id, "storeId": sid },
        "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "heads": { "documents": 1, "memory": 0 },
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
    umbel_store_postgres::StoredMoveRecord {
        move_id: move_id.to_owned(),
        space_lookup: sl.to_vec(),
        state: state.to_owned(),
        record_json: serde_json::to_vec(&unsigned).expect("json"),
        mac: mac_bytes,
        updated_at,
    }
}

#[test]
fn unwrap_archive_memory_keys_resolves_duplicate_epoch_across_backends() {
    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let ek_a = backend
        .ensure_epoch_key("pg-a", schema.as_str(), 1, 0)
        .unwrap();
    let ek_b = backend
        .ensure_epoch_key("pg-b", schema.as_str(), 1, 0)
        .unwrap();
    let kr = Keyring::new(backend);
    let lk_a = derive_space_lookup_key(&ek_a, "main", 1);
    let lk_b = derive_space_lookup_key(&ek_b, "main", 1);

    let rk_a = DataKey::from_bytes([0x11; 32]);
    let rk_b = DataKey::from_bytes([0x22; 32]);
    let lu_a = lookup_value(&lk_a, LookupDomain::MemoryRecord, b"mem_a");
    let lu_b = lookup_value(&lk_b, LookupDomain::MemoryRecord, b"mem_b");
    let wk_a = wrap_data_key(&ek_a, "main", 1, "memory_keys", &lu_a, &rk_a).unwrap();
    let wk_b = wrap_data_key(&ek_b, "main", 1, "memory_keys", &lu_b, &rk_b).unwrap();

    let entries = vec![
        (
            "mem_a".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_a),
            },
        ),
        (
            "mem_b".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_b),
            },
        ),
    ];

    let out = unwrap_archive_memory_keys(&kr, "main", Some("pg-a"), false, &entries)
        .expect("both backend entries sharing epoch 1 must unwrap cleanly");
    assert!(out.missing_epochs.is_empty(), "{:?}", out.missing_epochs);
    assert_eq!(out.keys.get("mem_a").unwrap().as_bytes(), rk_a.as_bytes());
    assert_eq!(out.keys.get("mem_b").unwrap().as_bytes(), rk_b.as_bytes());
}

#[test]
fn unwrap_archive_memory_keys_multi_resolves_duplicate_epoch_across_two_keyrings() {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let backend_a: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir_a.path()).unwrap());
    let backend_b: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir_b.path()).unwrap());
    let naming_a = backend_a.get_or_create_long_lived(NAMING_KEY).unwrap();
    let naming_b = backend_b.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema_a = SchemaName::for_space(&naming_a, "main");
    let schema_b = SchemaName::for_space(&naming_b, "main");
    let ek_a = backend_a
        .ensure_epoch_key("pg-primary", schema_a.as_str(), 1, 0)
        .unwrap();
    let ek_b = backend_b
        .ensure_epoch_key("pg-external", schema_b.as_str(), 1, 0)
        .unwrap();
    let kr_a = Keyring::new(backend_a);
    let kr_b = Keyring::new(backend_b);
    let lk_a = derive_space_lookup_key(&ek_a, "main", 1);
    let lk_b = derive_space_lookup_key(&ek_b, "main", 1);

    let rk_a = DataKey::from_bytes([0x33; 32]);
    let rk_b = DataKey::from_bytes([0x44; 32]);
    let lu_a = lookup_value(&lk_a, LookupDomain::MemoryRecord, b"mem_primary");
    let lu_b = lookup_value(&lk_b, LookupDomain::MemoryRecord, b"mem_external");
    let wk_a = wrap_data_key(&ek_a, "main", 1, "memory_keys", &lu_a, &rk_a).unwrap();
    let wk_b = wrap_data_key(&ek_b, "main", 1, "memory_keys", &lu_b, &rk_b).unwrap();

    let entries = vec![
        (
            "mem_primary".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_a),
            },
        ),
        (
            "mem_external".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_b),
            },
        ),
    ];

    let out = umbel_store_postgres::unwrap_archive_memory_keys_multi(
        &[(&kr_a, Some("pg-primary")), (&kr_b, None)],
        "main",
        true,
        &entries,
    )
    .expect("primary + external keyrings sharing epoch 1 must both unwrap cleanly");
    assert!(out.missing_epochs.is_empty(), "{:?}", out.missing_epochs);
    assert_eq!(
        out.keys.get("mem_primary").unwrap().as_bytes(),
        rk_a.as_bytes()
    );
    assert_eq!(
        out.keys.get("mem_external").unwrap().as_bytes(),
        rk_b.as_bytes()
    );
    assert!(out.preferred_keys.contains("mem_primary"));
    assert!(!out.preferred_keys.contains("mem_external"));
}

#[test]
fn pg_move_record_cas_prevents_abort_overwriting_switched_and_retire_guards_store_id() {
    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    umbel_store_postgres::migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let move_id = "mv-00112233445566778899aabbccddeeff";
    let store_id = "mv:mv-00112233445566778899aabbccddeeff:abcdef0123456789abcdef0123456789";
    umbel_store_postgres::migrate_space(&admin, &schema, cluster.runtime().user(), store_id)
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    // Server clock returns a valid Unix millisecond timestamp.
    let server_ms = umbel_store_postgres::pg_server_time_ms(&pool).expect("pg_server_time_ms");
    assert!(
        server_ms > 1_700_000_000_000,
        "unexpected server clock {server_ms}"
    );

    let sl = umbel_store_postgres::space_lookup_bytes(&naming, "main");
    let row = signed_move_row_for_test(
        move_id, "main", "pg2", &sl, store_id, "verified", &attest, server_ms,
    );
    umbel_store_postgres::upsert_move_record(&pool, &row).expect("seed verified row");

    let auth = umbel_store_postgres::MoveRowAuth {
        attest_key: &attest,
        space_id: "main",
        space_lookup: &sl,
        expected_backend: Some("pg2"),
    };

    // Wrong expected_target_store_id MUST fail with `StoreError::Busy` and leave `verified` intact (`#116`).
    let switched_row = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        store_id,
        "switched",
        &attest,
        server_ms + 1,
    );
    let sw_clone = switched_row.clone();
    let wrong_sid_err = umbel_store_postgres::transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        Some("mv:mv-00112233445566778899aabbccddeeff:ffffffffffffffffffffffffffffffff"),
        auth,
        umbel_store_postgres::MoveCasClock::None,
        move |_, _| Ok(umbel_store_postgres::MoveCasAction::Commit(sw_clone, ())),
    )
    .expect_err("CAS with mismatched head store_id must fail");
    assert!(
        matches!(wrong_sid_err, umbel_store::StoreError::Busy),
        "expected Busy on mismatched head store_id, got {wrong_sid_err:?}"
    );

    // Missing target schema head MUST fail with `StoreError::Corrupt` when `expected_target_store_id` is Some (`#116`).
    let missing_schema = SchemaName::for_space(&naming, "nonexistent-space");
    let sw_clone2 = switched_row.clone();
    let missing_head_err = umbel_store_postgres::transition_move_record_cas_checked(
        &pool,
        &missing_schema,
        move_id,
        Some(store_id),
        auth,
        umbel_store_postgres::MoveCasClock::None,
        move |_, _| Ok(umbel_store_postgres::MoveCasAction::Commit(sw_clone2, ())),
    )
    .expect_err("CAS with missing target head must fail");
    assert!(
        matches!(missing_head_err, umbel_store::StoreError::Corrupt(_)),
        "expected Corrupt on missing target head, got {missing_head_err:?}"
    );

    // Host A transitions `verified -> switched` via authenticated CAS: succeeds when live head matches.
    umbel_store_postgres::transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        Some(store_id),
        auth,
        umbel_store_postgres::MoveCasClock::None,
        move |cur, _| {
            if cur.state != "verified" {
                return Err(umbel_store::StoreError::Busy);
            }
            Ok(umbel_store_postgres::MoveCasAction::Commit(
                switched_row,
                (),
            ))
        },
    )
    .expect("CAS verified -> switched must succeed");

    // Host B races with a stale `verified` read and tries `copying|verified -> aborted`: MUST fail
    // with `StoreError::Busy` and leave `switched` intact!
    let stale_abort = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        store_id,
        "aborted",
        &attest,
        server_ms + 2,
    );
    let err = umbel_store_postgres::transition_move_record_cas_checked(
        &pool,
        &schema,
        move_id,
        None,
        auth,
        umbel_store_postgres::MoveCasClock::None,
        move |cur, _| {
            if !matches!(cur.state.as_str(), "copying" | "verified") {
                return Err(umbel_store::StoreError::Busy);
            }
            Ok(umbel_store_postgres::MoveCasAction::Commit(stale_abort, ()))
        },
    )
    .expect_err("CAS abort over switched must fail");
    assert!(
        matches!(err, umbel_store::StoreError::Busy),
        "expected Busy on CAS mismatch, got {err:?}"
    );
    let loaded = umbel_store_postgres::load_move_record(&pool, &row.move_id)
        .expect("reload move row")
        .expect("row present");
    assert_eq!(
        loaded.state, "switched",
        "switched state must remain untouched"
    );

    // `retire_pg_space_checked` refuses to retire a live store whose `store_id` disagrees with
    // `expected_store_id` (preventing an old aborted record from retiring a re-provisioned store).
    let kr = Arc::new(Keyring::new(backend));
    let ctx = umbel_store_postgres::PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg1",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let retire_err = umbel_store_postgres::retire_pg_space_checked(
        &ctx,
        umbel_store::RetiredMark {
            move_id: "mv-old".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T12:00:00.000Z".to_owned(),
            completed: false,
        },
        Some("different-old-store-id"),
    )
    .expect_err("retire with mismatched expected_store_id must fail");
    assert!(
        matches!(retire_err, umbel_store::StoreError::Busy),
        "expected Busy on mismatched store_id, got {retire_err:?}"
    );
}

#[test]
fn prepare_pg_move_target_preserves_preexisting_record_kinds_store_id_and_keys() {
    use umbel_store::DocumentStore;
    use umbel_store::lane::{Pointer, RecordDecl};
    use umbel_store_postgres::{PgDocumentStore, PgSpaceContext, StoredMoveRecord};

    let cluster = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&cluster);
    umbel_store_postgres::migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let orig_store_id = "orig-record-kinds-store-id";
    umbel_store_postgres::migrate_space(&admin, &schema, cluster.runtime().user(), orig_store_id)
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx = PgSpaceContext::new(
        pool,
        kr,
        "pg2",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");
    let docs = PgDocumentStore::new(ctx.clone());

    // Populate `record_kinds` on an otherwise empty space (`doc_rev == 0`, `memory_rev == 0`).
    let decl = RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/title").unwrap()],
        keys: vec![Pointer::parse("/status").unwrap()],
        matched: Some(0),
    };
    docs.reindex_records("ideas", &decl, &|_| Vec::new(), None, false)
        .expect("reindex empty kind");

    let before_kinds: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("SELECT COUNT(*) FROM {}.record_kinds;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(before_kinds, 1, "expected 1 record_kinds row");

    // Preparing this space as a move target MUST be rejected BEFORE modifying `store_id`,
    // `record_kinds`, or destroying epoch keys!
    let sl = umbel_store_postgres::space_lookup_bytes(&naming, "main");
    let prep_err = umbel_store_postgres::prepare_pg_move_target(
        &ctx,
        zeroize::Zeroizing::new(*naming),
        "mv-reject-kinds",
        |sid| {
            Ok(StoredMoveRecord {
                move_id: "mv-reject-kinds".to_owned(),
                space_lookup: sl.clone(),
                state: "copying".to_owned(),
                record_json: format!(r#"{{"id":"mv-reject-kinds","to":"{sid}"}}"#).into_bytes(),
                mac: vec![0xbb; 32],
                updated_at: 1_700_000_000_000,
            })
        },
    )
    .expect_err("prepare must reject space with preexisting record_kinds");
    assert!(
        matches!(prep_err, umbel_store::StoreError::Invalid(_)),
        "expected Invalid on non-empty record_kinds, got {prep_err:?}"
    );

    let after_kinds: i64 = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("SELECT COUNT(*) FROM {}.record_kinds;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(after_kinds, 1, "record_kinds row must be preserved");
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
    assert_eq!(
        after_sid.trim(),
        orig_store_id,
        "head.store_id must remain unchanged after refused prepare"
    );
    assert!(
        backend.load_epoch_key("pg2", schema.as_str(), 1).is_ok(),
        "epoch 1 key must remain intact after refused prepare"
    );
}
#[test]
fn streaming_export_import_handles_70_memory_versions_70_graph_rows_and_legacy_kind_batch_boundary()
{
    use std::collections::HashMap;

    use serde_json::json;
    use umbel_store::archive::ArchiveItem;
    use umbel_store::conformance::samples;
    use umbel_store::memory::{Invalidate, InvalidationReason, MemoryClass, MemoryStore};
    use umbel_store::{
        DocGraph, DocumentStore, Edge, Expect, FreezeMark, GraphBatch, GraphStore, Node,
        ReaderFilter, StoreAdmin,
    };
    use umbel_store_postgres::{
        PgDocumentStore, PgGraphStore, PgMemoryStore, PgMoveDigestMode, PgSpaceAdmin,
        PgSpaceContext, compute_pg_move_content_digest, import_pg_move_stream,
        prepare_pg_move_target, stream_pg_frozen_export,
    };

    let pg1 = umbel_testkit_pg::PgCluster::start().expect("start pg1");
    let pg2 = umbel_testkit_pg::PgCluster::start().expect("start pg2");
    let (pool1, admin1) = crate::support::open_runtime_and_admin(&pg1);
    let (pool2, admin2) = crate::support::open_runtime_and_admin(&pg2);
    umbel_store_postgres::migrate_meta(&admin1, pg1.runtime().user()).expect("migrate meta 1");
    umbel_store_postgres::migrate_meta(&admin2, pg2.runtime().user()).expect("migrate meta 2");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let src_sid = "src-streaming-limits-id";
    umbel_store_postgres::migrate_space(&admin1, &schema, pg1.runtime().user(), src_sid)
        .expect("migrate space 1");
    umbel_store_postgres::register_space(&pool1, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space 1");
    umbel_store_postgres::migrate_space(&admin2, &schema, pg2.runtime().user(), "dst-init-id")
        .expect("migrate space 2");
    umbel_store_postgres::register_space(&pool2, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space 2");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx1 = PgSpaceContext::new(
        pool1,
        kr.clone(),
        "pg1",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let ctx2 = PgSpaceContext::new(
        pool2.clone(),
        kr.clone(),
        "pg2",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx1.key_admin()
        .initialize_epoch()
        .expect("init pg1 epoch 1");
    ctx2.key_admin()
        .initialize_epoch()
        .expect("init pg2 epoch 1");

    let docs1 = PgDocumentStore::new(ctx1.clone());
    let graph1 = PgGraphStore::new(ctx1.clone());
    let mem1 = PgMemoryStore::new(ctx1.clone());
    let admin_handle1 = PgSpaceAdmin::new(ctx1.clone());

    let make_env = |trace: &str| {
        let mut e = samples::envelope(&["space"], trace, "2026-12-01T10:00:00.000Z");
        e.space = "main".to_owned();
        e.principal = Some("human:ada".to_owned());
        e
    };

    // 1. Seed 1 document with 70 graph nodes & 70 graph edges on ONE origin (> 64!).
    let mut big_doc = samples::document("notes/big-graph", &["space"], "big graph doc", "doc-1");
    big_doc.space = "main".to_owned();
    big_doc.envelope = make_env("doc-1");
    let doc_rev = docs1
        .put_document(big_doc, Expect::Absent)
        .expect("put big-graph doc")
        .rev;
    let nodes: Vec<Node> = (0..70u32)
        .map(|i| Node {
            id: format!("n-{i:03}"),
            kind: "entity".to_owned(),
            label: format!("Node {i}"),
        })
        .collect();
    let edges: Vec<Edge> = (0..70u32)
        .map(|i| Edge {
            from: format!("n-{i:03}"),
            to: format!("n-{:03}", (i + 1) % 70),
            kind: "links".to_owned(),
            weight: 1,
        })
        .collect();
    graph1
        .apply(
            GraphBatch {
                entries: vec![(
                    "notes/big-graph".to_owned(),
                    Some(DocGraph { nodes, edges }),
                )],
            },
            doc_rev,
        )
        .expect("apply 70 nodes + 70 edges");

    // 2. Seed 1 memory record with 70 versions (> 64!) via 1 write + 69 invalidations.
    let reader_ada =
        ReaderFilter::tokens(vec!["space".to_owned(), "principal:human:ada".to_owned()])
            .expect("reader");
    let t0 = samples::MEMORY_AT;
    let mut mw = samples::memory_entry(
        70,
        "human:ada",
        &["space"],
        "long-history",
        "versioned memory spanning > 64 versions",
    );
    mw.scope.space = "main".to_owned();
    mw.envelope.space = "main".to_owned();
    mw.class = MemoryClass::Semantic;
    samples::agree(&mut mw);
    let receipt = mem1
        .write(samples::memory_batch(t0, vec![mw]))
        .expect("write initial memory");
    let rec_id = receipt.entries[0].id.clone();
    for v in 1..70i64 {
        mem1.invalidate(
            Invalidate {
                id: rec_id.clone(),
                at: t0 + v * 1_000,
                valid_until: t0 + v * 1_000,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Outdated,
                note: Some(format!("invalidate #{v}")),
                expect_version: Some(v as u32),
                trace_id: Some(format!("inv-{v}")),
            },
            &reader_ada,
        )
        .expect("invalidate memory version");
    }
    assert_eq!(
        mem1.history(&rec_id, &reader_ada)
            .expect("history before move")
            .len(),
        70
    );

    // 3. Seed 70 records of undeclared kind `legacy` (`r-000..r-069`), then stamp a legacy inline
    //    `standing.decl` onto `r-069` ONLY (in batch 2, after row 64!) while `r-000..r-068` (batch 1)
    //    carry NO standing — directly exercising the batch-boundary kind declaration pre-scan!
    for i in 0..70u32 {
        docs1
            .put_record(
                "notes",
                "legacy",
                &format!("r-{i:03}"),
                json!({ "title": format!("Legacy item {i}") }),
                make_env(&format!("rec-{i}")),
                Expect::Absent,
            )
            .expect("put legacy record");
    }
    // Rewrite `r-069`'s `sealed_meta` in SQL with a real authenticated `StoredRecordMeta` carrying
    // legacy inline `standing.decl` so `PgSpaceSnapshot` and `stream_pg_frozen_export` both see it.
    let ek1 = backend
        .load_epoch_key("pg1", schema.as_str(), 1)
        .expect("load epoch 1");
    let lk1 = derive_space_lookup_key(&ek1, "main", 1);
    let r69_lookup = lookup_value(&lk1, LookupDomain::RecordId, b"r-069");
    let r69_lookup_hex = umbel_store_postgres::encode_hex(&r69_lookup);
    let r69_info = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT rev || '|' || encode(wrapped_key, 'hex') || '|' || encode(sealed_meta, 'hex') \
                 FROM {}.records WHERE ns = 'notes' AND kind = 'legacy' AND id_lookup = decode('{r69_lookup_hex}', 'hex');",
                schema.as_str()
            ),
        )
        .expect("read r-069 row");
    let parts: Vec<&str> = r69_info.trim().split('|').collect();
    assert_eq!(parts.len(), 3, "unexpected r-069 row: {r69_info}");
    let r69_rev: u64 = parts[0].parse().unwrap();
    let decode_hex = |h: &str| -> Vec<u8> {
        let (pairs, _) = h.as_bytes().as_chunks::<2>();
        pairs
            .iter()
            .map(|p| u8::from_str_radix(std::str::from_utf8(p).unwrap(), 16).unwrap())
            .collect()
    };
    let wrapped_key = decode_hex(parts[1]);
    let orig_sealed_meta = decode_hex(parts[2]);
    let row_pk = umbel_store_postgres::composite_row_pk(&[b"notes", b"legacy", &r69_lookup]);
    let dk =
        umbel_store_postgres::unwrap_data_key(&ek1, "main", 1, "records", &row_pk, &wrapped_key)
            .expect("unwrap r-069 dk");
    let r69_target = umbel_store::record_target("notes", "legacy", "r-069");
    let aad = umbel_store_postgres::ValueAad {
        space_id: "main",
        table: "records",
        row_id: &r69_target,
        rev: r69_rev,
        column: "sealed_meta",
    };
    let mut meta_val: serde_json::Value = serde_json::from_slice(
        &umbel_store_postgres::open_value(
            &dk,
            &aad,
            &orig_sealed_meta,
            umbel_store_postgres::PaddingBucket::Content,
        )
        .expect("open r-069 meta"),
    )
    .expect("parse meta json");
    let legacy_decl = umbel_store::lane::RecordDecl {
        kind: "legacy".to_owned(),
        standing: true,
        text: vec![umbel_store::lane::Pointer::parse("/title").unwrap()],
        keys: Vec::new(),
        matched: Some(0),
    };
    meta_val["standing"] = json!({
        "decl": legacy_decl.to_json(),
        "kindStale": true,
        "createdRev": r69_rev,
        "createdAt": "2026-12-01T10:00:00.000Z",
        "flags": [],
        "affirmedSeq": serde_json::Value::Null,
        "evidence": serde_json::Value::Null,
        "vectors": [],
        "decisions": []
    });
    let new_sealed_meta = umbel_store_postgres::seal_value(
        &dk,
        &aad,
        &serde_json::to_vec(&meta_val).unwrap(),
        umbel_store_postgres::PaddingBucket::Content,
    )
    .expect("reseal r-069 meta");
    let new_meta_hex = umbel_store_postgres::encode_hex(&new_sealed_meta);
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE {}.records SET sealed_meta = decode('{new_meta_hex}', 'hex') \
             WHERE ns = 'notes' AND kind = 'legacy' AND id_lookup = decode('{r69_lookup_hex}', 'hex'); \
             INSERT INTO {}.record_kinds \
             (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
             VALUES ('notes', 'legacy', '', '', true, 1, 0, 0) \
             ON CONFLICT (ns, kind) DO NOTHING;",
            schema.as_str(),
            schema.as_str()
        ),
    )
    .expect("update r-069 sealed_meta and seed v1 migration sentinel");

    // 4. Freeze `pg1`, compare `compute_pg_move_content_digest` vs `PgSpaceAdmin::digest()`!
    let move_id = "mv-stream-limits-001";
    admin_handle1
        .freeze(FreezeMark {
            move_id: move_id.to_owned(),
            target_backend: "pg2".to_owned(),
            frozen_at: "2026-12-01T10:05:00.000Z".to_owned(),
        })
        .expect("freeze pg1");

    let snapshot_digest = admin_handle1.digest().expect("snapshot digest").content;
    let streamed_digest = compute_pg_move_content_digest(
        &ctx1,
        PgMoveDigestMode::FrozenSource {
            expected_move_id: move_id,
            expected_store_id: src_sid,
        },
    )
    .expect("streamed digest");
    assert_eq!(
        streamed_digest, snapshot_digest,
        "streaming digest MUST match snapshot digest even with legacy inline kind decl in batch 2!"
    );

    // 5. Prepare `pg2`, stream export -> import into `pg2` with unwrapped memory keys, and verify
    //    digest + all 70 versions + all 70 graph nodes & edges on `pg2`!
    let sl = umbel_store_postgres::space_lookup_bytes(&naming, "main");
    let dst_sid = prepare_pg_move_target(&ctx2, zeroize::Zeroizing::new(*naming), move_id, |sid| {
        Ok(signed_move_row_for_test(
            move_id,
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare pg2");

    // Collect wrapped memory keys from a streaming pre-pass and unwrap via keyring.
    let wrapped_keys = Arc::new(std::sync::Mutex::new(Vec::new()));
    let wrapped_keys_c = Arc::clone(&wrapped_keys);
    stream_pg_frozen_export(&ctx1, move_id, src_sid, move |item| {
        if let ArchiveItem::MemoryKey { id, key } = item {
            wrapped_keys_c.lock().unwrap().push((id, key));
        }
        Ok(())
    })
    .expect("collect wrapped memory keys");
    let wrapped_entries = wrapped_keys.lock().unwrap().clone();
    let provided_keys =
        unwrap_archive_memory_keys(&kr, "main", Some("pg1"), false, &wrapped_entries)
            .expect("unwrap source memory keys")
            .keys;

    let (tx_ch, rx_ch) = std::sync::mpsc::sync_channel(64);
    let ctx1_exp = ctx1.clone();
    let export_handle = std::thread::spawn(move || {
        stream_pg_frozen_export(&ctx1_exp, move_id, src_sid, move |item| {
            tx_ch
                .send(Ok(item))
                .map_err(|_| umbel_store::StoreError::Io("channel closed".to_owned()))
        })
    });
    let report = import_pg_move_stream(
        &ctx2,
        move_id,
        &dst_sid,
        rx_ch.into_iter(),
        Arc::new(provided_keys),
        HashMap::new(),
        Some(streamed_digest.clone()),
    )
    .expect("import_pg_move_stream");
    let exp_digest = export_handle.join().unwrap().expect("export thread");
    assert_eq!(exp_digest, streamed_digest);
    assert_eq!(report.content_digest, Some(streamed_digest.clone()));

    let target_streamed_digest = compute_pg_move_content_digest(
        &ctx2,
        PgMoveDigestMode::MoveTarget {
            expected_move_id: move_id,
            expected_store_id: &dst_sid,
            expected_states: &["copying"],
        },
    )
    .expect("target streamed digest");
    assert_eq!(target_streamed_digest, streamed_digest);

    // Verify all 70 memory versions and all 70 graph edges survived on `pg2`, AND that
    // `check_pg_space_streaming` passes across >64 versions of a single record (`#153`)!
    let ctx2_verify = ctx2
        .clone()
        .with_move_reader_guard(move_id.to_owned(), dst_sid.clone());
    // Legacy schema-v1 migrated kind sentinel (`decl_json == ''`) with authenticated inline
    // `standing.decl` MUST resolve identically in `export_pg_move_aux` on source and target!
    let aux_src = umbel_store_postgres::export_pg_move_aux(&ctx1, 1_700_000_000_000)
        .expect("export source aux with legacy sentinel");
    let aux_dst = umbel_store_postgres::export_pg_move_aux(&ctx2_verify, 1_700_000_000_000)
        .expect("export target aux after streaming import");
    assert_eq!(
        aux_src, aux_dst,
        "source and target auxiliary exports MUST agree on legacy schema-v1 migrated record kinds"
    );
    assert_eq!(aux_src.record_kinds.len(), 1);
    assert_eq!(aux_src.record_kinds[0].ns, "notes");
    assert_eq!(aux_src.record_kinds[0].kind, "legacy");
    assert_eq!(
        aux_src.record_kinds[0].decl_hash,
        legacy_decl.hash().as_str()
    );
    assert_eq!(
        aux_src.record_kinds[0].decl_json,
        umbel_store::canonical_json(&legacy_decl.to_json())
    );
    assert!(aux_src.record_kinds[0].stale);

    let chk_70ver = umbel_store_postgres::check_pg_space_streaming(&ctx2_verify)
        .expect("check_pg_space_streaming on 70-version single record");
    assert!(
        chk_70ver.healthy(),
        "70-version single record must pass paged memory_versions/memory_terms check: {chk_70ver:?}"
    );
    // Switch `pg2` with an authenticated `switched` move record so ordinary public reads open.
    let switched_pg2_verified = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        &dst_sid,
        "verified",
        &attest,
        1_700_000_001_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool2,
        &schema,
        &["copying"],
        Some(&dst_sid),
        &switched_pg2_verified,
    )
    .expect("copying -> verified");
    let switched_pg2 = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        &dst_sid,
        "switched",
        &attest,
        1_700_000_001_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool2,
        &schema,
        &["verified"],
        Some(&dst_sid),
        &switched_pg2,
    )
    .expect("switch pg2");
    let mem2 = PgMemoryStore::new(ctx2.clone());
    assert_eq!(
        mem2.history(&rec_id, &reader_ada)
            .expect("pg2 history")
            .len(),
        70,
        "all 70 versions of single memory record must survive streaming PG->PG move"
    );
    let graph2 = PgGraphStore::new(ctx2);
    let mut edge_count = 0usize;
    for i in 0..70u32 {
        let nbrs = graph2
            .neighbors(
                &format!("n-{i:03}"),
                &[],
                umbel_store::Direction::Out,
                1,
                &reader_ada,
            )
            .expect("pg2 neighbors");
        edge_count += nbrs.len();
    }
    assert_eq!(
        edge_count, 70,
        "all 70 graph edges on single origin must survive streaming PG->PG move"
    );
}

#[test]
fn pass4_retained_handle_thaw_registry_paged_lanes_and_streaming_check() {
    use std::collections::HashMap;

    use serde_json::json;
    use umbel_store::conformance::samples;
    use umbel_store::lane::{
        Decision, Evidence, LaneState, LaneWrite, Pointer, RecordDecision, RecordDecl, Standing,
        StandingView,
    };
    use umbel_store::{
        Assurance, DocumentStore, Expect, FreezeMark, ModelId, ReaderFilter, RetiredMark,
        StoreAdmin, StoreError,
    };
    use umbel_store_postgres::{
        PgDocumentStore, PgMoveDigestMode, PgSpaceAdmin, PgSpaceContext, check_pg_space_streaming,
        compute_pg_move_content_digest, export_pg_move_aux, import_pg_move_aux_for_move,
        import_pg_move_stream, prepare_pg_move_target, retire_pg_space_checked,
        stream_pg_frozen_export, thaw_pg_space_checked,
    };

    let pg1 = umbel_testkit_pg::PgCluster::start().expect("start pg1");
    let pg2 = umbel_testkit_pg::PgCluster::start().expect("start pg2");
    let (pool1, admin1) = crate::support::open_runtime_and_admin(&pg1);
    let (pool2, admin2) = crate::support::open_runtime_and_admin(&pg2);
    umbel_store_postgres::migrate_meta(&admin1, pg1.runtime().user()).expect("migrate meta 1");
    umbel_store_postgres::migrate_meta(&admin2, pg2.runtime().user()).expect("migrate meta 2");

    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let attest = backend.get_or_create_long_lived(ATTEST_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let orig_sid = "pass4-orig-store-id";
    umbel_store_postgres::migrate_space(&admin1, &schema, pg1.runtime().user(), orig_sid)
        .expect("migrate space 1");
    umbel_store_postgres::register_space(&pool1, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space 1");
    umbel_store_postgres::migrate_space(&admin2, &schema, pg2.runtime().user(), "pass4-dst-init")
        .expect("migrate space 2");
    umbel_store_postgres::register_space(&pool2, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space 2");

    let kr = Arc::new(Keyring::new(backend.clone()));
    let ctx1 = PgSpaceContext::new(
        pool1.clone(),
        kr.clone(),
        "pg1",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx1.bind_store_id(orig_sid);
    let ctx2 = PgSpaceContext::new(
        pool2.clone(),
        kr.clone(),
        "pg2",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx1.key_admin()
        .initialize_epoch()
        .expect("init pg1 epoch 1");
    ctx2.key_admin()
        .initialize_epoch()
        .expect("init pg2 epoch 1");

    let docs1 = PgDocumentStore::new(ctx1.clone());
    let graph1 = umbel_store_postgres::PgGraphStore::new(ctx1.clone());
    let mem1 = umbel_store_postgres::PgMemoryStore::new(ctx1.clone());
    let admin_h1 = PgSpaceAdmin::new(ctx1.clone());
    let make_env = |trace: &str| {
        let mut e = samples::envelope(&["space"], trace, "2026-12-01T10:00:00.000Z");
        e.space = "main".to_owned();
        e.principal = Some("human:ada".to_owned());
        e
    };

    // 1. `#83`/`#102`: Freeze `pg1`, thaw via `thaw_pg_space_checked`, and assert BOTH
    //    `<schema>.head` AND `umbel_meta.spaces` freeze columns are NULL!
    admin_h1
        .freeze(FreezeMark {
            move_id: "mv-thaw-check".to_owned(),
            target_backend: "pg2".to_owned(),
            frozen_at: "2026-12-01T10:01:00.000Z".to_owned(),
        })
        .expect("freeze pg1");
    let reg_before = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT frozen_move_id FROM umbel_meta.spaces WHERE schema_name = '{}';",
                schema.as_str()
            ),
        )
        .unwrap();
    assert_eq!(reg_before.trim(), "mv-thaw-check");
    let thawed = thaw_pg_space_checked(&ctx1, "mv-thaw-check", Some(orig_sid))
        .expect("thaw_pg_space_checked");
    assert!(thawed);
    let both_null = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT (SELECT frozen_move_id IS NULL FROM {}.head WHERE id = 1) \
                 AND (SELECT frozen_move_id IS NULL AND frozen_target IS NULL AND frozen_at IS NULL \
                      FROM umbel_meta.spaces WHERE schema_name = '{}');",
                schema.as_str(),
                schema.as_str()
            ),
        )
        .unwrap();
    assert_eq!(
        both_null.trim(),
        "t",
        "thaw_pg_space_checked must clear freeze columns in both head and umbel_meta.spaces"
    );

    // 2. Seed:
    //    - 1 live document for lane evidence
    //    - 70 records sharing the EXACT SAME `id = "shared-id"` across 70 distinct `(ns, kind)`
    //      pairs (`#84`/`#105`)
    //    - 70 declared-lane records (`ideas`/`idea`) with evidence, vectors, and decisions (`#106`)
    //    - 1 standalone empty declared kind (`notes`/`empty_kind`, 0 records, `#103`).
    let mut doc = samples::document("notes/src", &["space"], "source doc", "doc-src");
    doc.space = "main".to_owned();
    doc.envelope = make_env("doc-src");
    let doc_meta = docs1
        .put_document(doc, Expect::Absent)
        .expect("put source doc");

    for i in 0..70u32 {
        docs1
            .put_record(
                &format!("ns{i:02}"),
                &format!("k{i:02}"),
                "shared-id",
                json!({ "idx": i }),
                make_env(&format!("shared-{i}")),
                Expect::Absent,
            )
            .expect("put shared-id record");
    }

    let idea_decl = RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/summary").unwrap()],
        keys: vec![Pointer::parse("/tag").unwrap()],
        matched: Some(0),
    };
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let view = StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    };
    let model = ModelId::parse("test-embed@0123456789abcdef").expect("model");
    for i in 0..70u32 {
        let rid = format!("idea-{i:03}");
        let summary = format!("Idea summary number {i}");
        docs1
            .put_declared_record(
                "ideas",
                &idea_decl,
                &rid,
                json!({ "summary": summary, "tag": format!("t{}", i % 5) }),
                make_env(&format!("idea-{i}")),
                Expect::Absent,
                LaneWrite {
                    evidence: Some(Evidence {
                        doc: "notes/src".to_owned(),
                        doc_hash: doc_meta.content_hash.clone(),
                        units: vec![1],
                        rule: "rule/1".to_owned(),
                        speaker: Some("human:ada".to_owned()),
                        verbatim: true,
                    }),
                    ..LaneWrite::default()
                },
                &reader,
            )
            .expect("put declared idea");
        let md = umbel_store::lane::match_digest(&summary).expect("md");
        docs1
            .put_record_vector("ideas", &idea_decl, &rid, &md, &model, vec![0.6, 0.8])
            .expect("put vector");
        if i % 3 == 0 {
            docs1
                .decide_record(
                    "ideas",
                    &idea_decl,
                    &rid,
                    RecordDecision {
                        decision: Decision::Affirm,
                        by: "human:ada".to_owned(),
                        at: "2026-12-01T10:02:00.000Z".to_owned(),
                        assurance: Assurance::terminal(),
                        trace_id: Some(format!("dec-{i}")),
                    },
                    &view,
                    &reader,
                )
                .expect("decide idea");
        }
    }

    // Standalone empty kind declaration (0 records).
    let empty_decl = RecordDecl {
        kind: "empty-kind".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/body").unwrap()],
        keys: Vec::new(),
        matched: None,
    };
    docs1
        .reindex_records("notes", &empty_decl, &|_| Vec::new(), None, false)
        .expect("reindex empty_kind");

    // 70 live memory records (>64 `memory_terms` rows) to exercise paged `memory/check.rs` (`#122`).
    use umbel_store::memory::MemoryStore as _;
    for i in 0..70u32 {
        let mut mw = samples::memory_entry(
            u64::from(i + 1),
            "human:ada",
            &["space"],
            &format!("paged-mem-{i:03}"),
            &format!("paged memory note {i} with searchable keywords alpha beta"),
        );
        mw.scope.space = "main".to_owned();
        mw.envelope.space = "main".to_owned();
        mw.class = umbel_store::memory::MemoryClass::Semantic;
        samples::agree(&mut mw);
        mem1.write(samples::memory_batch(
            samples::MEMORY_AT + i64::from(i) * 10,
            vec![mw],
        ))
        .expect("write paged memory");
    }

    // 3. Freeze `pg1`, run `check_pg_space_streaming`, compare streaming digest vs snapshot digest,
    //    stream into `pg2`, transfer aux `record_kinds`, and verify `lane_state` on `pg2`!
    let move_id = "mv-pass4-pg-stream";
    admin_h1
        .freeze(FreezeMark {
            move_id: move_id.to_owned(),
            target_backend: "pg2".to_owned(),
            frozen_at: "2026-12-01T10:05:00.000Z".to_owned(),
        })
        .expect("freeze pg1");

    let chk1 = check_pg_space_streaming(&ctx1).expect("check_pg_space_streaming pg1");
    assert!(chk1.healthy(), "pg1 streaming check failed: {chk1:?}");
    let snap_digest = admin_h1.digest().expect("snap digest").content;
    let stream_digest = compute_pg_move_content_digest(
        &ctx1,
        PgMoveDigestMode::FrozenSource {
            expected_move_id: move_id,
            expected_store_id: orig_sid,
        },
    )
    .expect("stream digest");
    assert_eq!(stream_digest, snap_digest);

    let sl = umbel_store_postgres::space_lookup_bytes(&naming, "main");
    let dst_sid = prepare_pg_move_target(&ctx2, zeroize::Zeroizing::new(*naming), move_id, |sid| {
        Ok(signed_move_row_for_test(
            move_id,
            "main",
            "pg2",
            &sl,
            sid,
            "copying",
            &attest,
            1_700_000_000_000,
        ))
    })
    .expect("prepare pg2");

    let wrapped_keys = Arc::new(std::sync::Mutex::new(Vec::new()));
    let wrapped_keys_c = Arc::clone(&wrapped_keys);
    stream_pg_frozen_export(&ctx1, move_id, orig_sid, move |item| {
        if let umbel_store::archive::ArchiveItem::MemoryKey { id, key } = item {
            wrapped_keys_c.lock().unwrap().push((id, key));
        }
        Ok(())
    })
    .expect("collect wrapped memory keys");
    let wrapped_entries = wrapped_keys.lock().unwrap().clone();
    let provided_keys =
        unwrap_archive_memory_keys(&kr, "main", Some("pg1"), false, &wrapped_entries)
            .expect("unwrap source memory keys")
            .keys;

    let (tx_ch, rx_ch) = std::sync::mpsc::sync_channel(64);
    let ctx1_exp = ctx1.clone();
    let exp_handle = std::thread::spawn(move || {
        stream_pg_frozen_export(&ctx1_exp, move_id, orig_sid, move |item| {
            tx_ch
                .send(Ok(item))
                .map_err(|_| StoreError::Io("closed".to_owned()))
        })
    });
    let report = import_pg_move_stream(
        &ctx2,
        move_id,
        &dst_sid,
        rx_ch.into_iter(),
        Arc::new(provided_keys),
        HashMap::new(),
        Some(stream_digest.clone()),
    )
    .expect("import_pg_move_stream");
    assert_eq!(exp_handle.join().unwrap().expect("exp"), stream_digest);
    assert_eq!(report.content_digest, Some(stream_digest));

    let aux = export_pg_move_aux(&ctx1, 1_700_000_000_000).expect("export aux");
    import_pg_move_aux_for_move(&ctx2, move_id, &dst_sid, &aux).expect("import aux");

    let ctx2_verify = ctx2
        .clone()
        .with_move_reader_guard(move_id.to_owned(), dst_sid.clone());
    let chk2 = check_pg_space_streaming(&ctx2_verify).expect("check_pg_space_streaming pg2");
    assert!(chk2.healthy(), "pg2 streaming check failed: {chk2:?}");

    let switched_pg2_verified = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        &dst_sid,
        "verified",
        &attest,
        1_700_000_005_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool2,
        &schema,
        &["copying"],
        Some(&dst_sid),
        &switched_pg2_verified,
    )
    .expect("copying -> verified");
    let switched_pg2 = signed_move_row_for_test(
        move_id,
        "main",
        "pg2",
        &sl,
        &dst_sid,
        "switched",
        &attest,
        1_700_000_005_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool2,
        &schema,
        &["verified"],
        Some(&dst_sid),
        &switched_pg2,
    )
    .expect("switch pg2");
    let docs2 = PgDocumentStore::new(ctx2.clone());
    assert_eq!(
        docs2.lane_state("notes", &empty_decl).expect("lane_state"),
        LaneState::Ready,
        "empty declared kind must survive PG->PG move as Ready"
    );
    let modified_decl = RecordDecl {
        kind: "empty-kind".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/different").unwrap()],
        keys: Vec::new(),
        matched: None,
    };
    assert_eq!(
        docs2
            .lane_state("notes", &modified_decl)
            .expect("modified lane_state"),
        LaneState::Stale,
        "different declaration for moved empty kind must report Stale, not Ready"
    );

    // 4. `#97`: Retire `pg1`, prepare `pg1` as a reverse move target (`copying`, fresh `store_id`),
    //    and verify the RETAINED `docs1` handle CANNOT write into the reverse target!
    retire_pg_space_checked(
        &ctx1,
        RetiredMark {
            move_id: move_id.to_owned(),
            target_backend: "pg2".to_owned(),
            retired_at: "2026-12-01T10:06:00.000Z".to_owned(),
            completed: false,
        },
        Some(orig_sid),
    )
    .expect("retire pg1");
    let ctx1_fresh = PgSpaceContext::new(
        pool1.clone(),
        kr,
        "pg1",
        "main",
        schema.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let rev_sid = prepare_pg_move_target(
        &ctx1_fresh,
        zeroize::Zeroizing::new(*naming),
        "mv-pass4-reverse",
        |sid| {
            Ok(signed_move_row_for_test(
                "mv-pass4-reverse",
                "main",
                "pg1",
                &sl,
                sid,
                "copying",
                &attest,
                1_700_000_010_000,
            ))
        },
    )
    .expect("prepare pg1 as reverse target");

    // Attempt to write via BOTH the retained bound `docs1` AND an unbound `PgDocumentStore`!
    let mut rogue_doc = samples::document("notes/rogue", &["space"], "must fail", "rogue-1");
    rogue_doc.space = "main".to_owned();
    rogue_doc.envelope = make_env("rogue-1");
    let err_bound = docs1
        .put_document(rogue_doc.clone(), Expect::Absent)
        .expect_err("retained bound handle must fail during reverse copying");
    assert!(
        matches!(err_bound, StoreError::Busy),
        "expected Busy for retained handle, got {err_bound:?}"
    );
    let unbound_docs = PgDocumentStore::new(ctx1_fresh.clone());
    let err_unbound = unbound_docs
        .put_document(rogue_doc, Expect::Absent)
        .expect_err("even unbound ordinary handle must fail during copying");
    assert!(
        matches!(err_unbound, StoreError::Busy),
        "expected Busy for unbound ordinary handle on copying target, got {err_unbound:?}"
    );
    let doc_count: i64 = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT COUNT(*) FROM {}.documents;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(doc_count, 0, "reverse copying target must remain empty");

    // `#110`/`#117`: Once the reverse move switches to `switched`, a NEW `PgGraphStore` can write
    // graph nodes to the switched incarnation, while the RETAINED `graph1` handle (bound to
    // `orig_sid`) MUST fail `clear(0)` with `StoreError::Busy` and leave the new graph intact!
    let switched_rev_verified = signed_move_row_for_test(
        "mv-pass4-reverse",
        "main",
        "pg1",
        &sl,
        &rev_sid,
        "verified",
        &attest,
        1_700_000_020_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool1,
        &schema,
        &["copying"],
        Some(&rev_sid),
        &switched_rev_verified,
    )
    .expect("copying -> verified");
    let switched_rev = signed_move_row_for_test(
        "mv-pass4-reverse",
        "main",
        "pg1",
        &sl,
        &rev_sid,
        "switched",
        &attest,
        1_700_000_020_000,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool1,
        &schema,
        &["verified"],
        Some(&rev_sid),
        &switched_rev,
    )
    .expect("switch reverse move target");
    ctx1_fresh.bind_store_id(&rev_sid);
    let docs1_fresh = PgDocumentStore::new(ctx1_fresh.clone());
    let mut rev_doc = samples::document("notes/rev-node", &["space"], "rev node doc", "rev-doc-1");
    rev_doc.space = "main".to_owned();
    rev_doc.envelope = make_env("rev-doc-1");
    let rev_meta = docs1_fresh
        .put_document(rev_doc, Expect::Absent)
        .expect("put rev-node doc on switched incarnation");
    let graph1_fresh = umbel_store_postgres::PgGraphStore::new(ctx1_fresh);
    use umbel_store::GraphStore as _;
    graph1_fresh
        .apply(
            umbel_store::GraphBatch {
                entries: vec![(
                    "notes/rev-node".to_owned(),
                    Some(umbel_store::DocGraph {
                        nodes: vec![umbel_store::Node {
                            id: "rev-n1".to_owned(),
                            kind: "topic".to_owned(),
                            label: "Survives retained clear".to_owned(),
                        }],
                        edges: Vec::new(),
                    }),
                )],
            },
            rev_meta.rev,
        )
        .expect("fresh graph apply on switched incarnation");
    let err_clear = graph1
        .clear(rev_meta.rev)
        .expect_err("retained bound PgGraphStore::clear must fail after switch");
    assert!(
        matches!(err_clear, StoreError::Busy),
        "expected Busy on retained PgGraphStore::clear, got {err_clear:?}"
    );
    let node_count: i64 = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT COUNT(*) FROM {}.graph_nodes;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        node_count, 1,
        "retained graph handle must NOT clear replacement store's graph"
    );

    // `#137`: Streaming `check_pg_space_streaming` over >64 memory records verifies per-batch
    // `memory_terms` WITHOUT retaining global token maps, AND detects both a missing term in
    // batch 2 and a stray `memory_terms` row!
    let chk_pg2_ok = check_pg_space_streaming(&ctx2).expect("check pg2 clean");
    assert!(
        chk_pg2_ok.healthy(),
        "pg2 with 70 memory records (>64 batch) must pass streaming check: {chk_pg2_ok:?}"
    );
    pg2.run_sql_socket(
        pg2.superuser(),
        pg2.database(),
        &format!(
            "INSERT INTO {}.memory_terms (record_lookup, record_version, column_idx, partition_id, epoch, access, terms, prefixes) \
             VALUES (decode('deadbeefdeadbeefdeadbeefdeadbeef', 'hex'), 1, 0, decode('00', 'hex'), 1, ARRAY[]::bytea[], ARRAY[]::bytea[], ARRAY[]::bytea[]);",
            schema.as_str()
        ),
    )
    .expect("insert stray memory_terms row");
    let chk_pg2_stray = check_pg_space_streaming(&ctx2).expect("check pg2 stray");
    assert!(
        !chk_pg2_stray.healthy(),
        "streaming memory check must catch stray memory_terms row: {chk_pg2_stray:?}"
    );
    pg2.run_sql_socket(
        pg2.superuser(),
        pg2.database(),
        &format!(
            "DELETE FROM {}.memory_terms WHERE record_lookup = decode('deadbeefdeadbeefdeadbeefdeadbeef', 'hex');",
            schema.as_str()
        ),
    )
    .expect("remove stray row");
    pg2.run_sql_socket(
        pg2.superuser(),
        pg2.database(),
        &format!(
            "DELETE FROM {}.memory_terms WHERE ctid = (SELECT ctid FROM {}.memory_terms ORDER BY record_lookup DESC LIMIT 1);",
            schema.as_str(),
            schema.as_str()
        ),
    )
    .expect("delete one valid memory_terms row");
    let chk_pg2_missing = check_pg_space_streaming(&ctx2).expect("check pg2 missing term");
    assert!(
        !chk_pg2_missing.healthy(),
        "streaming memory check must catch missing memory_terms row in later batch: {chk_pg2_missing:?}"
    );
}
