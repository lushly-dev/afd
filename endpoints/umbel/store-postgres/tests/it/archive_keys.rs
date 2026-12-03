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
