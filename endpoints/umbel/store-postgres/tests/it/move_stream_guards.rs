//! Pass 10 PostgreSQL move-stream timeout and retained `PgIndex` incarnation-binding tests:
//! - `#178` / `#188`: `import_pg_move_stream` overrides a 1,000 ms pool
//!   `idle_in_transaction_session_timeout` locally so a slow producer (> 1s) completes cleanly.
//! - `#185`: `stream_pg_frozen_export` overrides a 1,000 ms pool
//!   `idle_in_transaction_session_timeout` locally so destination backpressure (> 1s) completes
//!   cleanly.
//! - `#184`: A directly retained `PgIndex` handle pins its opened `store_id` and fails closed with
//!   `StoreError::Busy` after the schema is retired (resetting `generation = 0`) and re-prepared
//!   under a new `store_id`, instead of serving its stale cached snapshot.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use umbel_store::archive::{ArchiveItem, base64url_encode};
use umbel_store::conformance::samples;
use umbel_store::{
    FreezeMark, ReaderFilter, RetiredMark, SearchIndex as _, StoreAdmin as _, StoreError,
};
use umbel_store_postgres::{
    ATTEST_KEY, DEFAULT_ROTATE_HOURS, FilesKeyring, Keyring, KeyringBackend, NAMING_KEY,
    PgAdminConnection, PgIndex, PgPool, PgSpaceAdmin, PgSpaceContext, SchemaName, StoredMoveRecord,
    attest_mac, import_pg_move_stream, prepare_pg_move_target, space_lookup_bytes,
    stream_pg_frozen_export,
};

fn signed_move_row(
    move_id: &str,
    space: &str,
    backend_id: &str,
    sl: &[u8],
    sid: &str,
    state: &str,
    attest_key: &[u8; 32],
) -> StoredMoveRecord {
    let mut unsigned = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": space,
        "from": { "backend": "embedded", "storeId": "src-1" },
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
    StoredMoveRecord {
        move_id: move_id.to_owned(),
        space_lookup: sl.to_vec(),
        state: state.to_owned(),
        record_json: serde_json::to_vec(&unsigned).expect("json"),
        mac: mac_bytes,
        updated_at: 1_700_000_000_000,
    }
}

/// `#178` / `#185` / `#188`: Configure a 1,000 ms `idle_in_transaction_session_timeout` directly
/// on the test `PgPool`, verify `SHOW idle_in_transaction_session_timeout` reports `1s`, and
/// confirm BOTH `import_pg_move_stream` (slow producer > 1s) AND `stream_pg_frozen_export`
/// (slow destination backpressure > 1s) succeed cleanly.
#[test]
fn move_stream_import_and_export_override_pool_idle_in_transaction_timeout() {
    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let cfg =
        crate::support::runtime_tcp_config(&pg).with_idle_in_transaction_session_timeout_ms(1_000);
    let pool = PgPool::connect_runtime(cfg).expect("connect 1s-timeout runtime pool");
    let admin = PgAdminConnection::connect_with(
        crate::support::admin_tcp_config(&pg),
        Arc::clone(pool.runtime()),
    )
    .expect("admin connection");
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    // Verify the pool's effective session setting is really `1s` (not 30s default!).
    let inner_pool = pool.inner().clone();
    let effective_timeout: String = pool
        .runtime()
        .block_on(async move {
            let client = inner_pool.get().await.expect("get runtime conn");
            let val: String = client
                .query_one("SHOW idle_in_transaction_session_timeout", &[])
                .await
                .expect("show timeout")
                .get(0);
            Ok::<String, StoreError>(val)
        })
        .expect("read effective timeout");
    assert_eq!(
        effective_timeout, "1s",
        "test pool MUST run with effective 1s idle_in_transaction_session_timeout"
    );

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = backend
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "dst-init-timeout")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend));
    let ctx = PgSpaceContext::new(pool, kr, "pg1", "main", schema, DEFAULT_ROTATE_HOURS);
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    let sl = space_lookup_bytes(&naming, "main");
    let move_id = "mv-idle-timeout-188";
    let target_sid =
        prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), move_id, |sid| {
            Ok(signed_move_row(
                move_id, "main", "pg1", &sl, sid, "copying", &attest,
            ))
        })
        .expect("prepare target");

    let mut doc = samples::document("notes/slow", &["space"], "Slow producer doc", "doc-slow");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    let doc_item = ArchiveItem::Document {
        id: doc.id.clone(),
        rev: 1,
        bytes: base64url_encode(&doc.bytes),
        metadata: serde_json::from_str(&doc.metadata_json().expect("meta json")).expect("meta"),
        envelope: serde_json::to_value(&doc.envelope).expect("env"),
        access: doc.access.tokens().to_vec(),
        sensitivity: serde_json::to_value(doc.sensitivity)
            .expect("sensitivity")
            .as_str()
            .expect("sensitivity str")
            .to_owned(),
        flags: Vec::new(),
        own: None,
        held: None,
    };
    let change_item = ArchiveItem::Change {
        rev: 1,
        change: "put".to_owned(),
        target: doc.id.clone(),
        content_hash: Some(doc.content_hash.as_str().to_owned()),
        trace_id: doc.envelope.trace_id.clone(),
        at: doc.envelope.observed_at.clone(),
        access: Some(doc.access.tokens().to_vec()),
        principal: doc.envelope.principal.clone(),
    };

    // 1. Importer (`#178`/`#188`): producer sleeps 1,250ms (> 1s effective pool timeout!).
    let mut first = true;
    let items = vec![doc_item, change_item].into_iter().map(move |item| {
        if first {
            first = false;
            std::thread::sleep(Duration::from_millis(1_250));
        }
        Ok(item)
    });
    let report = import_pg_move_stream(
        &ctx,
        move_id,
        &target_sid,
        items,
        Arc::new(HashMap::new()),
        HashMap::new(),
        None,
    )
    .expect("import_pg_move_stream MUST survive producer delay > 1s pool timeout");
    assert_eq!(report.heads.documents, 1);

    // 2. `#198`: `PgSpaceAdmin::freeze` MUST refuse an unswitched `'copying'` move target with
    // `StoreError::Busy`, and allow freezing only after the move completes (`'retired'`).
    let pg_admin = PgSpaceAdmin::new(ctx.clone());
    let export_move_id = "mv-export-backpressure-185";
    let unswitched_err = pg_admin
        .freeze(FreezeMark {
            move_id: export_move_id.to_owned(),
            target_backend: "embedded".to_owned(),
            frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
        })
        .expect_err("freeze MUST refuse unswitched copying move target (#198)");
    assert!(
        matches!(unswitched_err, StoreError::Busy),
        "expected Busy when freezing unswitched move target, got: {unswitched_err:?}"
    );
    // Advance `umbel_meta.moves` to `'retired'` (under `TxMode::Admin` via `upsert_move_record`)
    // so this space is now a live target ready for a subsequent move, then verify `freeze` +
    // slow-consumer `stream_pg_frozen_export` (`#185`).
    let retired_row = signed_move_row(move_id, "main", "pg1", &sl, &target_sid, "retired", &attest);
    umbel_store_postgres::upsert_move_record(ctx.pool(), &retired_row).expect("mark move retired");
    pg_admin
        .freeze(FreezeMark {
            move_id: export_move_id.to_owned(),
            target_backend: "embedded".to_owned(),
            frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
        })
        .expect("freeze live retired-move space for export");

    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_c = Arc::clone(&seen);
    let mut stalled = false;
    let digest = stream_pg_frozen_export(&ctx, export_move_id, &target_sid, move |_item| {
        seen_c.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if !stalled {
            stalled = true;
            std::thread::sleep(Duration::from_millis(1_250));
        }
        Ok(())
    })
    .expect("stream_pg_frozen_export MUST survive consumer backpressure > 1s pool timeout");
    let seen_count = seen.load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        seen_count >= 2,
        "expected streamed document + change, got {seen_count}"
    );
    assert!(!digest.as_str().is_empty());
}

/// `#184`: A directly retained `PgIndex` (opened without calling `ctx.bind_store_id`) MUST NOT
/// serve its old cached snapshot once the schema is retired (resetting `generation = 0`) and
/// re-prepared under a new `store_id`.
#[test]
fn retained_pg_index_blocked_across_retire_and_reprepare() {
    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = backend
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "orig-store-184")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend));
    let ctx = PgSpaceContext::new(pool, kr, "pg1", "main", schema, DEFAULT_ROTATE_HOURS);
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    // Open `PgIndex` directly WITHOUT calling `ctx.bind_store_id`, write chunks (generation = 1).
    let cache_dir = td.path().join("index-cache");
    let retained_idx =
        PgIndex::open(ctx.clone(), &cache_dir, Duration::from_secs(5)).expect("open retained idx");
    let mut writer = retained_idx.writer().expect("idx writer");
    writer
        .replace(
            &"notes/stale".to_owned(),
            vec![samples::chunk(
                "notes/stale",
                0,
                "Stale",
                "Old incarnation chunk that must never be served after re-prepare",
                &["space"],
            )],
        )
        .expect("replace chunk");
    writer.commit(1).expect("commit rev 1");
    let derivation = ReaderFilter::derivation();
    assert_eq!(retained_idx.applied().expect("applied before retire"), 1);
    assert_eq!(
        retained_idx
            .chunks("notes/stale", &derivation)
            .expect("chunks before retire")
            .len(),
        1
    );

    // Retire the schema (resets `index_meta.generation = 0` and clears index files), then
    // re-prepare it for a fresh move (`retired_move_id = NULL`, `generation = 0`, new `store_id`).
    let pg_admin = PgSpaceAdmin::new(ctx.clone());
    pg_admin
        .retire(RetiredMark {
            move_id: "mv-retire-184".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T00:10:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire space");

    let sl = space_lookup_bytes(&naming, "main");
    let move_id_2 = "mv-reprepare-184";
    let _new_sid =
        prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), move_id_2, |sid| {
            Ok(signed_move_row(
                move_id_2, "main", "pg1", &sl, sid, "copying", &attest,
            ))
        })
        .expect("re-prepare retired schema");

    // Directly retained `PgIndex` MUST fail closed with `StoreError::Busy` instead of seeing
    // `generation == 0 <= guard.generation (1)` and serving its stale cached snapshot!
    assert!(
        matches!(retained_idx.applied(), Err(StoreError::Busy)),
        "retained PgIndex::applied MUST fail with Busy after retire + re-prepare"
    );
    assert!(
        matches!(
            retained_idx.indexed_docs(&derivation),
            Err(StoreError::Busy)
        ),
        "retained PgIndex::indexed_docs MUST fail with Busy after retire + re-prepare"
    );
    assert!(
        matches!(
            retained_idx.chunks("notes/stale", &derivation),
            Err(StoreError::Busy)
        ),
        "retained PgIndex::chunks MUST fail with Busy after retire + re-prepare"
    );
}

/// `#198` / `#208` / `#220` / `#221`: A stale `PgSpaceAdmin` bound to an older `store_id` MUST NOT
/// freeze, thaw, snapshot, or retire a replacement incarnation after the schema was retired and
/// re-prepared, AND a `PgSpaceSnapshot` captured BEFORE retirement MUST NOT become readable again
/// once re-preparation clears `retired_move_id`.
#[test]
fn pg_admin_freeze_rejects_stale_bound_handle_after_retire_and_reprepare() {
    use umbel_store::{DocumentStore as _, Expect};
    use umbel_store_postgres::PgDocumentStore;

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = backend
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "orig-store-198")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend));
    let ctx_old = PgSpaceContext::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx_old
        .key_admin()
        .initialize_epoch()
        .expect("init epoch 1");
    ctx_old.bind_store_id("orig-store-198");
    let mut orig_doc = samples::document("notes/old-221", &["space"], "Old secret", "doc-old-221");
    orig_doc.space = "main".to_owned();
    orig_doc.envelope.space = "main".to_owned();
    PgDocumentStore::new(ctx_old.clone())
        .put_document(orig_doc, Expect::Any)
        .expect("put old doc");
    let stale_admin = PgSpaceAdmin::new(ctx_old);
    let retained_snap = stale_admin.snapshot().expect("capture pre-retire snapshot");

    // Retire original incarnation and prepare a new replacement incarnation (then mark it retired
    // so it is a live target), and write a replacement document into it.
    let ctx_ops = PgSpaceContext::new(pool, kr, "pg1", "main", schema, DEFAULT_ROTATE_HOURS);
    PgSpaceAdmin::new(ctx_ops.clone())
        .retire(RetiredMark {
            move_id: "mv-retire-198".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T00:10:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire orig");
    let sl = space_lookup_bytes(&naming, "main");
    let move_id_2 = "mv-replace-198";
    let new_sid = prepare_pg_move_target(
        &ctx_ops,
        zeroize::Zeroizing::new(*naming),
        move_id_2,
        |sid| {
            Ok(signed_move_row(
                move_id_2, "main", "pg1", &sl, sid, "retired", &attest,
            ))
        },
    )
    .expect("prepare replacement");
    let mut new_doc = samples::document(
        "notes/live-220",
        &["space"],
        "Replacement data",
        "doc-live-220",
    );
    new_doc.space = "main".to_owned();
    new_doc.envelope.space = "main".to_owned();
    PgDocumentStore::new(ctx_ops.clone())
        .put_document(new_doc, Expect::Any)
        .expect("put replacement doc");

    // `#221`: Retained pre-retirement snapshot MUST NOT become readable again after re-prepare
    // cleared `retired_move_id`.
    assert!(
        matches!(retained_snap.export(&mut |_| Ok(())), Err(StoreError::Busy)),
        "retained pre-retire snapshot export MUST fail with Busy after re-prepare (#221)"
    );
    assert!(
        matches!(retained_snap.archive_digest(), Err(StoreError::Busy)),
        "retained pre-retire snapshot archive_digest MUST fail with Busy after re-prepare (#221)"
    );
    assert!(
        matches!(retained_snap.content_digest(), Err(StoreError::Busy)),
        "retained pre-retire snapshot content_digest MUST fail with Busy after re-prepare (#221)"
    );
    assert!(
        matches!(stale_admin.snapshot(), Err(StoreError::Busy)),
        "stale bound admin snapshot() MUST fail with Busy after re-prepare (#221)"
    );

    // `#198`: Stale admin handle bound to `orig-store-198` MUST fail with Busy on freeze!
    let err = stale_admin
        .freeze(FreezeMark {
            move_id: "mv-stale-freeze-198".to_owned(),
            target_backend: "embedded".to_owned(),
            frozen_at: "2026-12-01T00:12:00.000Z".to_owned(),
        })
        .expect_err("stale bound admin MUST NOT freeze replacement store");
    assert!(
        matches!(err, StoreError::Busy),
        "expected StoreError::Busy from stale admin freeze, got: {err:?}"
    );
    let live_head = ctx_ops.read_head_hint().expect("read live head");
    assert_eq!(live_head.store_id, new_sid);
    assert_eq!(
        live_head.frozen_move_id, None,
        "replacement store must remain unfrozen after stale handle freeze attempt"
    );

    // `#220`: Stale bound admin MUST NOT retire the replacement store (its rows & keys survive)!
    let retire_err = stale_admin
        .retire(RetiredMark {
            move_id: "mv-stale-retire-220".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-01T00:12:30.000Z".to_owned(),
            completed: false,
        })
        .expect_err("stale bound admin MUST NOT retire replacement store (#220)");
    assert!(
        matches!(retire_err, StoreError::Busy),
        "expected StoreError::Busy from stale admin retire, got: {retire_err:?}"
    );
    let after_retire_head = ctx_ops
        .read_head_hint()
        .expect("read head after stale retire");
    assert_eq!(after_retire_head.retired_move_id, None);
    let survived = PgDocumentStore::new(ctx_ops.clone())
        .get_document("notes/live-220", &ReaderFilter::tokens(["space"]).unwrap())
        .expect("replacement doc must remain readable after stale retire");
    assert!(
        survived.is_some(),
        "replacement doc must survive stale retire (#220)"
    );

    // `#208`: Freeze replacement via `ctx_ops`, then confirm `stale_admin.thaw()` ALSO refuses
    // with `StoreError::Busy` and leaves the replacement frozen!
    PgSpaceAdmin::new(ctx_ops.clone())
        .freeze(FreezeMark {
            move_id: "mv-live-freeze-208".to_owned(),
            target_backend: "embedded".to_owned(),
            frozen_at: "2026-12-01T00:13:00.000Z".to_owned(),
        })
        .expect("freeze replacement with live handle");
    let thaw_err = stale_admin
        .thaw()
        .expect_err("stale bound admin MUST NOT thaw replacement store (#208)");
    assert!(
        matches!(thaw_err, StoreError::Busy),
        "expected StoreError::Busy from stale admin thaw, got: {thaw_err:?}"
    );
    let frozen_head = ctx_ops.read_head_hint().expect("read frozen head");
    assert_eq!(
        frozen_head.frozen_move_id.as_deref(),
        Some("mv-live-freeze-208"),
        "replacement store must remain frozen after stale handle thaw attempt"
    );

    // `#229`: Trait-level `PgSpaceAdmin::retire` MUST refuse a different `move_id` when a pending
    // retirement (`retired_complete = false`) is already recorded on `<schema>.head`.
    let s = ctx_ops.schema().as_str().to_owned();
    let rt_pool = ctx_ops.pool().clone();
    let rt_inner = rt_pool.inner().clone();
    rt_pool
        .runtime()
        .block_on(async move {
            let mut client = rt_inner.get().await.unwrap();
            let tx = client.transaction().await.unwrap();
            tx.execute(
                "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                &[],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET retired_move_id = 'mv-pending-229', \
                     retired_target = 'embedded', retired_at = 1700000000000, \
                     retired_complete = false WHERE id = 1"
                ),
                &[],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok::<(), StoreError>(())
        })
        .expect("seed pending retired mark");
    assert!(
        matches!(
            PgSpaceAdmin::new(ctx_ops).retire(RetiredMark {
                move_id: "mv-other-229".to_owned(),
                target_backend: "pg2".to_owned(),
                retired_at: "2026-12-01T00:13:00.000Z".to_owned(),
                completed: false,
            }),
            Err(StoreError::Retired { .. })
        ),
        "PgSpaceAdmin::retire MUST refuse a different pending move_id (#229)"
    );
}

/// `#216` / `#225`: If the iterator passed to `import_pg_move_stream` yields a complete valid set
/// of rows and THEN panics (even with `expected_content_digest == None`), the transaction MUST
/// roll back, return an error, and leave the target space empty (`doc_rev == 0`).
#[test]
fn import_pg_move_stream_rolls_back_on_producer_panic() {
    use umbel_store::DocumentStore as _;

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = backend
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "dst-panic-216")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend));
    let ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    let sl = space_lookup_bytes(&naming, "main");
    let move_id = "mv-panic-216";
    let target_sid =
        prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), move_id, |sid| {
            Ok(signed_move_row(
                move_id, "main", "pg1", &sl, sid, "copying", &attest,
            ))
        })
        .expect("prepare target");

    let mut doc = samples::document("notes/panic", &["space"], "Must roll back", "doc-panic");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    let doc_item = ArchiveItem::Document {
        id: doc.id.clone(),
        rev: 1,
        bytes: base64url_encode(&doc.bytes),
        metadata: serde_json::from_str(&doc.metadata_json().expect("meta json")).expect("meta"),
        envelope: serde_json::to_value(&doc.envelope).expect("env"),
        access: doc.access.tokens().to_vec(),
        sensitivity: serde_json::to_value(doc.sensitivity)
            .expect("sensitivity")
            .as_str()
            .expect("sensitivity str")
            .to_owned(),
        flags: Vec::new(),
        own: None,
        held: None,
    };
    let change_item = ArchiveItem::Change {
        rev: 1,
        change: "put".to_owned(),
        target: doc.id.clone(),
        content_hash: Some(doc.content_hash.as_str().to_owned()),
        trace_id: doc.envelope.trace_id.clone(),
        at: doc.envelope.observed_at.clone(),
        access: Some(doc.access.tokens().to_vec()),
        principal: doc.envelope.principal.clone(),
    };

    struct YieldThenPanicIter {
        items: std::vec::IntoIter<ArchiveItem>,
    }
    impl Iterator for YieldThenPanicIter {
        type Item = Result<ArchiveItem, StoreError>;
        fn next(&mut self) -> Option<Self::Item> {
            match self.items.next() {
                Some(it) => Some(Ok(it)),
                None => panic!("simulated producer panic after yielding valid rows"),
            }
        }
    }

    let err = import_pg_move_stream(
        &ctx,
        move_id,
        &target_sid,
        YieldThenPanicIter {
            items: vec![doc_item.clone(), change_item.clone()].into_iter(),
        },
        Arc::new(HashMap::new()),
        HashMap::new(),
        None,
    )
    .expect_err("panicking producer MUST fail import_pg_move_stream (#216/#225)");
    assert!(
        matches!(err, StoreError::Io(ref msg) if msg.contains("panicked")),
        "expected Io error reporting producer panic, got: {err:?}"
    );
    let (head_after, _) = umbel_store_postgres::inspect_pg_head_fast(&pool, &schema)
        .expect("inspect head after panic rollback")
        .expect("head present");
    assert_eq!(
        head_after.doc_rev, 0,
        "target doc_rev MUST stay 0 after producer panic rollback (#225)"
    );
    // `#253` / `#264`: Ordinary public read transactions (including `DocumentStore::head()` via
    // `read_head_hint()`) MUST refuse an unswitched `copying` target with `StoreError::Busy`.
    let docs_pub = umbel_store_postgres::PgDocumentStore::new(ctx.clone());
    assert!(
        matches!(docs_pub.head(), Err(StoreError::Busy)),
        "public DocumentStore::head() MUST fail Busy on copying target (#264)"
    );
    let err_copying_read = docs_pub
        .get_document("notes/panic", &ReaderFilter::tokens(["space"]).unwrap())
        .expect_err("public read on copying target MUST fail Busy (#253)");
    assert!(
        matches!(err_copying_read, StoreError::Busy),
        "expected Busy on copying target read (#253), got {err_copying_read:?}"
    );
    let doc_count_after_panic: i64 = pg
        .run_sql_socket(
            pg.superuser(),
            pg.database(),
            &format!("SELECT COUNT(*) FROM {}.documents;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        doc_count_after_panic, 0,
        "yielded document MUST NOT be committed after producer panic (#225)"
    );

    // Direct `import_pg_move_stream_channel` truncation guard: sending valid items and dropping
    // the sender without the explicit `Ok(None)` EOF marker MUST roll back even when
    // `expected_content_digest == None`.
    let (ch_tx, ch_rx) = tokio::sync::mpsc::channel(8);
    ch_tx
        .blocking_send(Ok(Some(doc_item.clone())))
        .expect("send doc");
    ch_tx
        .blocking_send(Ok(Some(change_item.clone())))
        .expect("send change");
    drop(ch_tx);
    let ch_err = umbel_store_postgres::import_pg_move_stream_channel(
        &ctx,
        move_id,
        &target_sid,
        ch_rx,
        Arc::new(HashMap::new()),
        HashMap::new(),
        None,
    )
    .expect_err("truncated channel without EOF marker MUST fail and roll back");
    assert!(
        matches!(ch_err, StoreError::Io(ref msg) if msg.contains("end-of-stream")),
        "expected Io error reporting missing end-of-stream marker, got: {ch_err:?}"
    );
    let (head_after_trunc, _) = umbel_store_postgres::inspect_pg_head_fast(&pool, &schema)
        .expect("inspect head after channel truncation")
        .expect("head present");
    assert_eq!(
        head_after_trunc.doc_rev, 0,
        "target doc_rev MUST stay 0 after truncated channel rollback"
    );
    let doc_count_after_trunc: i64 = pg
        .run_sql_socket(
            pg.superuser(),
            pg.database(),
            &format!("SELECT COUNT(*) FROM {}.documents;", schema.as_str()),
        )
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        doc_count_after_trunc, 0,
        "yielded document MUST NOT be committed when channel drops before EOF"
    );

    // `#230`: Positive control — the exact same two items MUST commit cleanly when the producer
    // does not panic, remain unreadable via ordinary public reads while `copying` (`#253`/`#264`),
    // and become readable once switched with a genuinely signed `switched` move record!
    import_pg_move_stream(
        &ctx,
        move_id,
        &target_sid,
        vec![Ok(doc_item), Ok(change_item)].into_iter(),
        Arc::new(HashMap::new()),
        HashMap::new(),
        None,
    )
    .expect("positive control with identical items must commit (#230)");
    let (head_ok, _) = umbel_store_postgres::inspect_pg_head_fast(&pool, &schema)
        .expect("inspect head after control")
        .expect("head present");
    assert_eq!(head_ok.doc_rev, 1, "control doc_rev must be 1 (#230)");
    assert!(
        matches!(docs_pub.head(), Err(StoreError::Busy)),
        "public DocumentStore::head() MUST STILL fail Busy while target is copying (#264)"
    );
    assert!(
        matches!(
            docs_pub.get_document("notes/panic", &ReaderFilter::tokens(["space"]).unwrap()),
            Err(StoreError::Busy)
        ),
        "ordinary public read MUST STILL fail Busy while target is copying (#253)"
    );
    let switched_ok_verified = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "verified",
        &attest,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool,
        &schema,
        &["copying"],
        Some(&target_sid),
        &switched_ok_verified,
    )
    .expect("copying -> verified");
    let switched_ok = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &attest,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool,
        &schema,
        &["verified"],
        Some(&target_sid),
        &switched_ok,
    )
    .expect("copying -> switched");
    let doc_ok = umbel_store_postgres::PgDocumentStore::new(ctx)
        .get_document("notes/panic", &ReaderFilter::tokens(["space"]).unwrap())
        .expect("get after control switch");
    assert!(doc_ok.is_some(), "control document must be present (#230)");
}

/// `#242`: Public `PgSpaceAdmin::snapshot()` / `digest()` / `export()` MUST refuse unswitched
/// (`copying` and `verified`) `mv:` move targets with `StoreError::Busy` (matching embedded
/// parity) and MUST succeed once the move row transitions to `switched`.
#[test]
fn pg_public_snapshot_refuses_unswitched_move_target_and_exports_after_switch() {
    use umbel_store::DocumentStore as _;
    use umbel_store::archive::{ArchiveItem, base64url_encode};

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = backend
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let kr = Arc::new(Keyring::new(backend));
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "dst-snap-242")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");
    let ctx = PgSpaceContext::new(
        pool.clone(),
        kr,
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");
    let sl = space_lookup_bytes(&naming, "main");
    let move_id = "mv-snap-242";
    let target_sid =
        prepare_pg_move_target(&ctx, zeroize::Zeroizing::new(*naming), move_id, |sid| {
            Ok(signed_move_row(
                move_id, "main", "pg1", &sl, sid, "copying", &attest,
            ))
        })
        .expect("prepare copying target");

    let mut doc = samples::document("notes/snap-242", &["space"], "Switched body", "doc-242");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    let doc_item = ArchiveItem::Document {
        id: doc.id.clone(),
        rev: 1,
        bytes: base64url_encode(&doc.bytes),
        metadata: serde_json::from_str(&doc.metadata_json().expect("meta json")).expect("meta"),
        envelope: serde_json::to_value(&doc.envelope).expect("env"),
        access: doc.access.tokens().to_vec(),
        sensitivity: serde_json::to_value(doc.sensitivity)
            .expect("sensitivity")
            .as_str()
            .expect("sensitivity str")
            .to_owned(),
        flags: Vec::new(),
        own: None,
        held: None,
    };
    let change_item = ArchiveItem::Change {
        rev: 1,
        change: "put".to_owned(),
        target: doc.id.clone(),
        content_hash: Some(doc.content_hash.as_str().to_owned()),
        trace_id: doc.envelope.trace_id.clone(),
        at: doc.envelope.observed_at.clone(),
        access: Some(doc.access.tokens().to_vec()),
        principal: doc.envelope.principal.clone(),
    };
    import_pg_move_stream(
        &ctx,
        move_id,
        &target_sid,
        vec![Ok(doc_item), Ok(change_item)].into_iter(),
        Arc::new(HashMap::new()),
        HashMap::new(),
        None,
    )
    .expect("import copying target");

    let pg_admin = PgSpaceAdmin::new(ctx.clone());
    assert!(
        matches!(pg_admin.snapshot(), Err(StoreError::Busy)),
        "public snapshot() MUST refuse copying mv: target (#242)"
    );
    assert!(
        matches!(pg_admin.digest(), Err(StoreError::Busy)),
        "public digest() MUST refuse copying mv: target (#242)"
    );
    assert!(
        matches!(pg_admin.export(&mut |_| Ok(())), Err(StoreError::Busy)),
        "public export() MUST refuse copying mv: target (#242)"
    );

    // Transition `copying -> verified`: public snapshot & reads MUST STILL refuse with Busy.
    let verified_row = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "verified",
        &attest,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool,
        &schema,
        &["copying"],
        Some(&target_sid),
        &verified_row,
    )
    .expect("copying -> verified");
    assert!(
        matches!(pg_admin.snapshot(), Err(StoreError::Busy)),
        "public snapshot() MUST refuse verified mv: target (#242)"
    );

    // `#252` / `#253`: Tampering ONLY the plain `state` column to `'switched'` (leaving
    // `record_json` signed as `'verified'`), OR forging BOTH `state` and `record_json` without a
    // valid `ATTEST_KEY` MAC, MUST fail closed with `StoreError::Corrupt` on `snapshot()`,
    // `digest()`, `export()`, `freeze()`, AND ordinary `PgDocumentStore::get_document()` /
    // `put_document()`!
    let pool_t = pool.inner().clone();
    let mid_t = move_id.to_owned();
    pool.runtime()
        .block_on(async move {
            let mut client = pool_t.get().await.unwrap();
            let tx = client.transaction().await.unwrap();
            tx.execute(
                "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                &[],
            )
            .await
            .unwrap();
            tx.execute(
                "UPDATE umbel_meta.moves SET state = 'switched' WHERE move_id = $1",
                &[&mid_t],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok::<(), StoreError>(())
        })
        .expect("tamper state column");
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let docs = umbel_store_postgres::PgDocumentStore::new(ctx.clone());
    assert!(
        matches!(pg_admin.snapshot(), Err(StoreError::Corrupt(_))),
        "column-only state tamper MUST fail snapshot() with Corrupt (#252)"
    );
    assert!(
        matches!(pg_admin.digest(), Err(StoreError::Corrupt(_))),
        "column-only state tamper MUST fail digest() with Corrupt (#252)"
    );
    assert!(
        matches!(
            pg_admin.export(&mut |_| Ok(())),
            Err(StoreError::Corrupt(_))
        ),
        "column-only state tamper MUST fail export() with Corrupt (#252)"
    );
    assert!(
        matches!(
            docs.get_document("notes/snap-242", &reader),
            Err(StoreError::Corrupt(_))
        ),
        "column-only state tamper MUST fail public get_document with Corrupt (#252/#253)"
    );
    // Forge BOTH `state` and `record_json.state` with a wrong MAC (attacker without ATTEST_KEY).
    let mut forged = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &[0xEEu8; 32],
    );
    forged.updated_at += 1;
    umbel_store_postgres::upsert_move_record(&pool, &forged).expect("write forged mac row");
    assert!(
        matches!(pg_admin.snapshot(), Err(StoreError::Corrupt(_))),
        "forged MAC switched row MUST fail snapshot() with Corrupt (#252)"
    );
    assert!(
        matches!(
            docs.get_document("notes/snap-242", &reader),
            Err(StoreError::Corrupt(_))
        ),
        "forged MAC switched row MUST fail public read with Corrupt (#252/#253)"
    );
    assert!(
        matches!(
            pg_admin.freeze(FreezeMark {
                move_id: "mv-after-forged".to_owned(),
                target_backend: "embedded".to_owned(),
                frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
            }),
            Err(StoreError::Corrupt(_))
        ),
        "forged MAC switched row MUST fail freeze() with Corrupt (#252)"
    );

    // Restore valid signed `verified`, then transition `verified -> switched` with valid MAC:
    // public snapshot, export, and ordinary reads MUST now succeed!
    umbel_store_postgres::upsert_move_record(&pool, &verified_row).expect("restore verified");
    let switched_row = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &attest,
    );
    umbel_store_postgres::transition_move_record_cas(
        &pool,
        &schema,
        &["verified"],
        Some(&target_sid),
        &switched_row,
    )
    .expect("verified -> switched");
    assert!(
        docs.get_document("notes/snap-242", &reader)
            .expect("public get_document MUST succeed after authenticated switch (#253)")
            .is_some()
    );
    let snap = pg_admin
        .snapshot()
        .expect("public snapshot() MUST succeed after authenticated switch (#242/#252)");
    let mut saw_doc = false;
    snap.export(&mut |item| {
        if let ArchiveItem::Document { id, .. } = item
            && id == "notes/snap-242"
        {
            saw_doc = true;
        }
        Ok(())
    })
    .expect("public export() MUST succeed after switch (#242)");
    assert!(
        saw_doc,
        "exported snapshot must contain notes/snap-242 (#242)"
    );

    // `#264` / `#259`: Warm up a retained `PgIndex` (with cached generation 1), `PgDocumentStore`,
    // `PgGraphStore`, `PgMemoryStore`, and `PgSpaceAdmin` on the switched target, then tamper
    // `umbel_meta.moves.mac` on the switched row: EVERY direct public read — `head()`,
    // `lane_state()`, `graph.applied()`, `memory.key_status()`, `admin.show()`, `admin.check()`,
    // AND warm cached `PgIndex::search()` — MUST fail closed with `StoreError::Corrupt`!
    use umbel_store::lane::{Pointer, RecordDecl};
    use umbel_store::memory::MemoryStore as _;
    use umbel_store::{GraphStore as _, IndexFilters, IndexQuery};

    let warm_idx = PgIndex::open(
        ctx.clone(),
        td.path().join("warm-idx-264"),
        Duration::from_secs(5),
    )
    .expect("open warm PgIndex");
    let mut w = warm_idx.writer().expect("idx writer");
    w.replace(
        &"notes/snap-242".to_owned(),
        vec![samples::chunk(
            "notes/snap-242",
            0,
            "Switched",
            "warmindexcanary",
            &["space"],
        )],
    )
    .expect("replace");
    w.commit(1).expect("commit gen 1");
    let hits = warm_idx
        .search(
            &IndexQuery {
                text: "warmindexcanary".to_owned(),
                filters: IndexFilters::default(),
                limit: 10,
            },
            &reader,
        )
        .expect("warm search before tamper");
    assert_eq!(
        hits.len(),
        1,
        "warm index cache must serve hit before tamper"
    );
    let graph = umbel_store_postgres::PgGraphStore::new(ctx.clone());
    let mem = umbel_store_postgres::PgMemoryStore::new(ctx.clone());
    let decl = RecordDecl {
        kind: "note".to_owned(),
        standing: false,
        text: vec![Pointer::parse("/body").unwrap()],
        keys: Vec::new(),
        matched: None,
    };
    assert_eq!(docs.head().expect("head before tamper"), 1);
    assert_eq!(graph.applied().expect("graph.applied before tamper"), 0);

    // Tamper MAC while keeping `state = 'switched'` and matching `store_id` & `generation = 1`.
    let mut tampered_after_warm = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &[0x99u8; 32],
    );
    tampered_after_warm.updated_at += 2;
    umbel_store_postgres::upsert_move_record(&pool, &tampered_after_warm).expect("tamper mac");

    assert!(
        matches!(docs.head(), Err(StoreError::Corrupt(_))),
        "DocumentStore::head() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
    assert!(
        matches!(docs.lane_state("notes", &decl), Err(StoreError::Corrupt(_))),
        "DocumentStore::lane_state() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
    assert!(
        matches!(graph.applied(), Err(StoreError::Corrupt(_))),
        "GraphStore::applied() MUST fail Corrupt on tampered switched move MAC (#259/#264)"
    );
    assert!(
        matches!(mem.key_status(), Err(StoreError::Corrupt(_))),
        "MemoryStore::key_status() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
    assert!(
        matches!(
            warm_idx.search(
                &IndexQuery {
                    text: "warmindexcanary".to_owned(),
                    filters: IndexFilters::default(),
                    limit: 10,
                },
                &reader,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "warm cached PgIndex::search() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
    assert!(
        matches!(pg_admin.show(&reader, false), Err(StoreError::Corrupt(_))),
        "PgSpaceAdmin::show() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
    assert!(
        matches!(pg_admin.check(), Err(StoreError::Corrupt(_))),
        "PgSpaceAdmin::check() MUST fail Corrupt on tampered switched move MAC (#264)"
    );
}

/// `#196`: `PgSpaceAdmin::check_streaming()` MUST run the same live lexical index segment checksum
/// verification as `PgSpaceAdmin::check()`, failing when a cached segment is corrupted.
#[test]
fn pg_check_streaming_detects_corrupt_live_index_segment() {
    use std::io::{Seek as _, SeekFrom, Write as _};

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let td = tempfile::tempdir().expect("tempdir");
    let backend: Arc<dyn KeyringBackend> =
        Arc::new(FilesKeyring::open(td.path().join("kr")).expect("open keyring"));
    let naming = backend
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema = SchemaName::for_space(&naming, "main");
    umbel_store_postgres::migrate_space(&admin, &schema, pg.runtime().user(), "idx-check-196")
        .expect("migrate space");
    umbel_store_postgres::register_space(&pool, zeroize::Zeroizing::new(*naming), "main", &schema)
        .expect("register space");

    let kr = Arc::new(Keyring::new(backend));
    let ctx = PgSpaceContext::new(pool, kr, "pg1", "main", schema, DEFAULT_ROTATE_HOURS);
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    let cache_dir = td.path().join("index-cache");
    let idx = Arc::new(
        PgIndex::open(ctx.clone(), &cache_dir, Duration::from_secs(5)).expect("open pg index"),
    );
    let mut writer = idx.writer().expect("idx writer");
    writer
        .replace(
            &"notes/seg-check".to_owned(),
            vec![samples::chunk(
                "notes/seg-check",
                0,
                "Checksum",
                "Segment checksum content for streaming move verification",
                &["space"],
            )],
        )
        .expect("replace chunk");
    writer.commit(0).expect("commit index");

    let pg_admin = PgSpaceAdmin::new(ctx).with_index(Arc::clone(&idx));
    assert!(
        pg_admin
            .check_streaming()
            .expect("clean streaming check")
            .healthy(),
        "clean index must pass check_streaming"
    );

    // Flip byte 0 of a cached live `.term` segment file (identical to `cache_hardening.rs:457`).
    let cached_term = std::fs::read_dir(idx.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| !n.starts_with('.') && n.ends_with(".term"))
        })
        .expect("cached .term segment file");
    let backup = std::fs::read(&cached_term).expect("read backup");
    {
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&cached_term)
            .expect("open .term");
        f.seek(SeekFrom::Start(0)).expect("seek");
        f.write_all(&[backup[0] ^ 0xFF]).expect("corrupt byte");
        f.sync_all().expect("sync");
    }

    let ordinary = pg_admin.check().expect("ordinary check");
    let streaming = pg_admin.check_streaming().expect("streaming check");
    assert!(
        !ordinary.healthy(),
        "ordinary check must fail on corrupted segment"
    );
    assert!(
        !streaming.healthy(),
        "check_streaming MUST match ordinary check and fail on corrupted segment (#196)"
    );
    assert!(
        streaming
            .findings
            .iter()
            .any(|f| { f.id == "store.index" && f.severity == umbel_store::CheckSeverity::Fail }),
        "expected store.index failure finding in check_streaming: {:?}",
        streaming.findings
    );
}
