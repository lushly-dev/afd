//! Pass 18 PostgreSQL move-guard tests (`#270/#273`, `#271/#280`, `#275`, `#277`):
//! - `#270/#273`: Guarded `PgIndex` segment upload acquires `<schema>.head FOR SHARE` BEFORE
//!   `umbel_meta.moves FOR UPDATE` so concurrent abort (`head FOR UPDATE` -> `moves FOR UPDATE`)
//!   serializes cleanly without `40P01` deadlock.
//! - `#277`: All PG copy-write transactions (`import_pg_move_stream`, `import_pg_move_aux_for_move`,
//!   `apply_pg_graph_applied_for_move`, guarded `PgIndex` upload/commit) authenticate
//!   `umbel_meta.moves` MAC under lock and fail closed with `Corrupt` on tamper.
//! - `#275`: `check_pg_space_streaming_with_index`, `export_pg_move_aux`, and
//!   `PgSpaceAdmin::pending_memory_count()` authenticate the head inside their data read tx.
//! - `#271/#280`: Fresh unbound `PgSpaceContext` targeting an `mv:` store never loads `ATTEST_KEY`
//!   while holding `<schema>.head FOR UPDATE`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use umbel_store::archive::MoveAuxState;
use umbel_store::conformance::samples;
use umbel_store::{GraphStore as _, RetiredMark, SearchIndex as _, StoreAdmin as _, StoreError};
use umbel_store_postgres::keyring::PeriodAllocation;
use umbel_store_postgres::{
    ATTEST_KEY, DEFAULT_ROTATE_HOURS, EpochEntryMeta, EpochKey, FilesKeyring, Keyring,
    KeyringBackend, KeyringKind, NAMING_KEY, PgGraphStore, PgIndex, PgMoveDigestMode, PgPool,
    PgSpaceAdmin, PgSpaceContext, RootKeyInfo, SchemaName, StoredMoveRecord,
    apply_pg_graph_applied_for_move, attest_mac, check_pg_space_streaming_with_index,
    compute_pg_move_content_digest, export_pg_move_aux, import_pg_move_aux_for_move,
    import_pg_move_stream, migrate_meta, migrate_space, prepare_pg_move_target, register_space,
    space_lookup_bytes, upsert_move_record,
};
use zeroize::Zeroizing;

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
        record_json: serde_json::to_vec(&unsigned).unwrap(),
        mac: mac_bytes.to_vec(),
        updated_at: 1_700_000_000_000,
    }
}

struct CountingKeyring {
    inner: FilesKeyring,
    attest_loads: Arc<AtomicUsize>,
    probe_pool: PgPool,
    schema: String,
}

impl KeyringBackend for CountingKeyring {
    fn kind(&self) -> KeyringKind {
        self.inner.kind()
    }
    fn key_service_delay_days(&self) -> Option<u64> {
        self.inner.key_service_delay_days()
    }
    fn generation(&self) -> Result<u64, StoreError> {
        self.inner.generation()
    }
    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
        self.inner.root_key_info()
    }
    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError> {
        self.inner
            .ensure_epoch_key(backend_id, schema_name, epoch, period_id)
    }
    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        self.inner.load_epoch_key(backend_id, schema_name, epoch)
    }
    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        self.inner
            .mark_epoch_current(backend_id, schema_name, epoch)
    }
    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        self.inner
            .mark_epoch_retired(backend_id, schema_name, epoch)
    }
    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        self.inner.destroy_epoch_key(backend_id, schema_name, epoch)
    }
    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.inner.resume_pending_destructions()
    }
    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        self.inner.list_epochs(backend_id, schema_name)
    }
    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
        self.inner.list_all_live_epoch_keys()
    }
    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
        self.inner.max_period_id(backend_id)
    }
    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.inner
            .ensure_epoch_key_in_allocation(backend_id, schema_name, epoch, allocation)
    }
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<umbel_store_postgres::EpochAllocOutcome, umbel_store_postgres::EpochAllocError>
    {
        self.inner.ensure_epoch_key_in_allocation_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
        )
    }
    fn get_or_create_long_lived(&self, name: &str) -> Result<Zeroizing<[u8; 32]>, StoreError> {
        self.inner.get_or_create_long_lived(name)
    }
    fn import_long_lived(&self, name: &str, key: &[u8; 32]) -> Result<(), StoreError> {
        self.inner.import_long_lived(name, key)
    }
    fn import_extended_long_lived(
        &self,
        base: &str,
        bytes: &[u8],
        required_move: Option<(
            &str,
            &str,
            Option<&umbel_store_postgres::StateAuthorityProof>,
        )>,
    ) -> Result<(), StoreError> {
        self.inner
            .import_extended_long_lived(base, bytes, required_move)
    }
    fn get_or_create_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        self.inner.get_or_create_extended_long_lived(base)
    }
    fn load_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        self.inner.load_extended_long_lived(base)
    }
    fn load_long_lived(&self, name: &str) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
        if name == ATTEST_KEY {
            self.attest_loads.fetch_add(1, Ordering::SeqCst);
            let inner_pool = self.probe_pool.inner().clone();
            let s = self.schema.clone();
            // Probe via `SELECT 1 FROM {s}.head WHERE id = 1 FOR UPDATE NOWAIT` inside a
            // short-lived transaction (`#283`): if any session currently holds `lock_head`
            // (`SELECT ... FOR UPDATE`), PostgreSQL immediately returns SQLSTATE `55P03`
            // (`LOCK_NOT_AVAILABLE`), proving `ATTEST_KEY` is NEVER loaded under `head FOR UPDATE`.
            let head_locked: bool = self
                .probe_pool
                .runtime()
                .block_on(async move {
                    let mut c = inner_pool.get().await.unwrap();
                    let tx = c.transaction().await.unwrap();
                    tx.execute(
                        "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                        &[],
                    )
                    .await
                    .unwrap();
                    let res = tx
                        .query_one(
                            &format!("SELECT 1 FROM {s}.head WHERE id = 1 FOR UPDATE NOWAIT"),
                            &[],
                        )
                        .await;
                    let locked = match res {
                        Ok(_) => false,
                        Err(e)
                            if e.as_db_error()
                                .is_some_and(|db| db.code().code() == "55P03") =>
                        {
                            true
                        }
                        Err(e) => panic!("unexpected NOWAIT probe error: {e}"),
                    };
                    let _ = tx.rollback().await;
                    Ok::<bool, StoreError>(locked)
                })
                .expect("probe head FOR UPDATE NOWAIT");
            assert!(
                !head_locked,
                "ATTEST_KEY MUST NOT be loaded while holding <schema>.head FOR UPDATE (#260/#271/#280/#283)"
            );
        }
        self.inner.load_long_lived(name)
    }
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        self.inner.record_backup_verified(verified_at_ms)
    }
    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        self.inner
            .copy_epoch_keys(backend_id, src_schema, dst_schema, epochs)
    }
}

#[test]
fn pg_pass18_lock_order_copy_auth_read_auth_and_no_lock_preload() {
    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    let (probe_pool, _) = crate::support::open_runtime_and_admin(&pg);
    migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

    let kr_dir = tempfile::tempdir().unwrap();
    let files_kr = FilesKeyring::open(kr_dir.path().join("kr")).unwrap();
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let attest = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let schema = SchemaName::for_space(&naming, "main");
    let sl = space_lookup_bytes(&naming, "main");
    let attest_loads = Arc::new(AtomicUsize::new(0));
    let kr = Arc::new(Keyring::new(Arc::new(CountingKeyring {
        inner: files_kr,
        attest_loads: Arc::clone(&attest_loads),
        probe_pool,
        schema: schema.as_str().to_owned(),
    })));
    migrate_space(&admin, &schema, pg.runtime().user(), "dst-pass18").expect("migrate space");
    register_space(&pool, Zeroizing::new(*naming), "main", &schema).expect("register space");

    let base_ctx = PgSpaceContext::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    base_ctx
        .key_admin()
        .initialize_epoch()
        .expect("init epoch 1");

    // --- Part 1 (`#270/#273`): Overlapping abort (`head FOR UPDATE`) & guarded segment upload
    //     (`head FOR SHARE` -> `moves FOR UPDATE`) serialize cleanly without `40P01` deadlock! ---
    let move_lock_id = "mv-pg-pass18-lock";
    let lock_sid =
        prepare_pg_move_target(&base_ctx, Zeroizing::new(*naming), move_lock_id, |sid| {
            Ok(signed_move_row(
                move_lock_id,
                "main",
                "pg1",
                &sl,
                sid,
                "copying",
                &attest,
            ))
        })
        .expect("prepare lock-order target");
    let guard_ctx = base_ctx
        .clone()
        .with_move_writer_guard(move_lock_id.to_owned(), lock_sid.clone());
    let idx_cache = tempfile::tempdir().unwrap();
    let guarded_idx = PgIndex::open(guard_ctx, idx_cache.path(), Duration::from_secs(5))
        .expect("open guarded pg index");

    let (head_locked_tx, head_locked_rx) = std::sync::mpsc::channel();
    let (abort_done_tx, abort_done_rx) = std::sync::mpsc::channel();
    let abort_pool = pool.clone();
    let (wait_probe_pool, _) = crate::support::open_runtime_and_admin(&pg);
    let abort_schema = schema.as_str().to_owned();
    let abort_sid = lock_sid.clone();
    let abort_sl = sl.clone();
    let abort_attest = Zeroizing::new(*attest);
    let aborter = std::thread::spawn(move || {
        let row = signed_move_row(
            move_lock_id,
            "main",
            "pg1",
            &abort_sl,
            &abort_sid,
            "aborted",
            &abort_attest,
        );
        let inner_abort = abort_pool.inner().clone();
        let inner_probe = wait_probe_pool.inner().clone();
        let s = abort_schema.clone();
        let mid = move_lock_id.to_owned();
        let observed_head_waiter: bool = abort_pool
            .runtime()
            .block_on(async move {
                let mut c = inner_abort.get().await.unwrap();
                let tx = c.transaction().await.unwrap();
                tx.execute(
                    "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                    &[],
                )
                .await
                .unwrap();
                // Lock ONLY `<schema>.head FOR UPDATE` — do NOT touch `umbel_meta.moves` yet!
                tx.query_one(&format!("SELECT 1 FROM {s}.head WHERE id = 1 FOR UPDATE"), &[])
                    .await
                    .unwrap();
                let my_pid: i32 = tx
                    .query_one("SELECT pg_catalog.pg_backend_pid()", &[])
                    .await
                    .unwrap()
                    .get(0);
                head_locked_tx.send(()).unwrap();

                // Poll `pg_stat_activity` until the guarded uploader is blocked waiting on `my_pid`
                // (`<schema>.head FOR SHARE`). Under the old `moves -> head` order, the uploader
                // would already hold `umbel_meta.moves FOR UPDATE` here and `NOWAIT` below would
                // fail with `55P03` (or deadlock `40P01`).
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                let mut waiter_seen = false;
                while std::time::Instant::now() < deadline {
                    let pc = inner_probe.get().await.unwrap();
                    let blocked: bool = pc
                        .query_one(
                            "SELECT EXISTS ( \
                               SELECT 1 FROM pg_catalog.pg_stat_activity a \
                               WHERE a.pid <> $1 \
                                 AND a.wait_event_type = 'Lock' \
                                 AND $1 = ANY(pg_catalog.pg_blocking_pids(a.pid)) \
                             )",
                            &[&my_pid],
                        )
                        .await
                        .unwrap()
                        .get(0);
                    if blocked {
                        waiter_seen = true;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                assert!(
                    waiter_seen,
                    "guarded uploader MUST block on <schema>.head FOR SHARE before touching umbel_meta.moves (#292)"
                );
                let cur_state: String = tx
                    .query_one(
                        "SELECT state FROM umbel_meta.moves WHERE move_id = $1 FOR UPDATE NOWAIT",
                        &[&mid],
                    )
                    .await
                    .expect("moves FOR UPDATE NOWAIT MUST succeed when head is locked first (#270/#273/#292)")
                    .get(0);
                assert_eq!(cur_state, "copying");
                tx.execute(
                    "UPDATE umbel_meta.moves \
                     SET state = $2, record_json = $3, mac = $4, updated_at = $5 \
                     WHERE move_id = $1",
                    &[&mid, &row.state, &row.record_json, &row.mac, &row.updated_at],
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
                Ok::<bool, StoreError>(waiter_seen)
            })
            .expect("abort tx");
        abort_done_tx.send(observed_head_waiter).unwrap();
    });
    head_locked_rx
        .recv_timeout(Duration::from_secs(10))
        .unwrap();
    let upload_res = (|| -> Result<(), StoreError> {
        let mut w = guarded_idx.writer()?;
        w.replace(
            &"notes/lock-18".to_owned(),
            vec![samples::chunk(
                "notes/lock-18",
                0,
                "Lock",
                "Lock ordering test payload",
                &["space"],
            )],
        )?;
        w.commit(0)?;
        Ok(())
    })();
    let observed_waiter = abort_done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    aborter.join().expect("aborter thread");
    assert!(observed_waiter);
    assert!(
        matches!(upload_res, Err(StoreError::Busy)),
        "guarded upload serialized behind abort MUST fail cleanly with Busy (never Io/40P01): {upload_res:?}"
    );

    PgSpaceAdmin::new(base_ctx.clone())
        .retire(RetiredMark {
            move_id: move_lock_id.to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T00:01:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire lock-order target");

    // --- Part 2 (`#275` & `#277`): Unswitched reads fail `Busy`; tampered `copying` MAC fails
    //     ALL copy-write paths with `Corrupt`! ---
    let move_id = "mv-pg-pass18-auth";
    let target_sid = prepare_pg_move_target(&base_ctx, Zeroizing::new(*naming), move_id, |sid| {
        Ok(signed_move_row(
            move_id, "main", "pg1", &sl, sid, "copying", &attest,
        ))
    })
    .expect("prepare auth target");
    let pub_ctx = PgSpaceContext::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let pub_admin = PgSpaceAdmin::new(pub_ctx.clone());
    assert!(matches!(
        check_pg_space_streaming_with_index(&pub_ctx, None),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        export_pg_move_aux(&pub_ctx, 1_700_000_000_000),
        Err(StoreError::Busy)
    ));
    assert!(matches!(
        pub_admin.pending_memory_count(),
        Err(StoreError::Busy)
    ));

    // Open a guarded `PgIndex` BEFORE tampering `umbel_meta.moves.mac` so we prove BOTH that a
    // fresh `PgIndex::open` fails `Corrupt` AND an already-open guarded writer's upload/commit
    // fails `Corrupt` under lock (`#277`).
    let bad_guard_ctx = pub_ctx
        .clone()
        .with_move_writer_guard(move_id.to_owned(), target_sid.clone());
    let idx_cache2 = tempfile::tempdir().unwrap();
    let bad_idx = PgIndex::open(
        bad_guard_ctx.clone(),
        idx_cache2.path(),
        Duration::from_secs(5),
    )
    .expect("open guarded idx while copying MAC valid");

    let mut bad_copy = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "copying",
        &[0xAAu8; 32],
    );
    bad_copy.updated_at += 1;
    upsert_move_record(&pool, &bad_copy).expect("write tampered copying row");

    assert!(
        matches!(
            PgIndex::open(bad_guard_ctx, idx_cache2.path(), Duration::from_secs(5)),
            Err(StoreError::Corrupt(_))
        ),
        "fresh guarded PgIndex::open MUST fail Corrupt on tampered copying MAC (#277)"
    );
    assert!(
        matches!(
            compute_pg_move_content_digest(
                &pub_ctx,
                PgMoveDigestMode::MoveTarget {
                    expected_move_id: move_id,
                    expected_store_id: &target_sid,
                    expected_states: &["copying"],
                },
            ),
            Err(StoreError::Corrupt(_))
        ),
        "compute_pg_move_content_digest MUST fail Corrupt on tampered copying MAC (#288)"
    );
    assert!(
        matches!(
            import_pg_move_stream(
                &pub_ctx,
                move_id,
                &target_sid,
                std::iter::empty(),
                Arc::new(HashMap::new()),
                HashMap::new(),
                None,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "import_pg_move_stream MUST fail Corrupt on tampered copying MAC (#277)"
    );
    assert!(
        matches!(
            import_pg_move_aux_for_move(&pub_ctx, move_id, &target_sid, &MoveAuxState::default()),
            Err(StoreError::Corrupt(_))
        ),
        "import_pg_move_aux_for_move MUST fail Corrupt on tampered copying MAC (#277)"
    );
    assert!(
        matches!(
            apply_pg_graph_applied_for_move(&pub_ctx, move_id, &target_sid, 0),
            Err(StoreError::Corrupt(_))
        ),
        "apply_pg_graph_applied_for_move MUST fail Corrupt on tampered copying MAC (#277)"
    );
    let bad_idx_res = (|| -> Result<(), StoreError> {
        let mut w = bad_idx.writer()?;
        w.replace(
            &"notes/bad-18".to_owned(),
            vec![samples::chunk(
                "notes/bad-18",
                0,
                "Bad",
                "must fail corrupt",
                &["space"],
            )],
        )?;
        w.commit(0)?;
        Ok(())
    })();
    assert!(
        matches!(bad_idx_res, Err(StoreError::Corrupt(_))),
        "retained guarded PgIndex upload/commit MUST fail Corrupt on tampered copying MAC (#277), got: {bad_idx_res:?}"
    );

    // --- Part 3 (`#275` tampered `switched` & `#271/#280` unbound first write preload): ---
    let mut good_sw = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &attest,
    );
    good_sw.updated_at += 2;
    upsert_move_record(&pool, &good_sw).expect("write valid switched row");
    let cold_loads = Arc::new(AtomicUsize::new(0));
    let (probe_pool_cold, _) = crate::support::open_runtime_and_admin(&pg);
    let cold_kr = Arc::new(Keyring::new(Arc::new(CountingKeyring {
        inner: FilesKeyring::open(kr_dir.path().join("kr")).unwrap(),
        attest_loads: Arc::clone(&cold_loads),
        probe_pool: probe_pool_cold,
        schema: schema.as_str().to_owned(),
    })));
    let fresh_unbound = PgSpaceContext::new(
        pool.clone(),
        cold_kr,
        "pg1",
        "main",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    PgGraphStore::new(fresh_unbound.clone())
        .clear(0)
        .expect("fresh unbound graph clear on valid switched mv: target must succeed (#280)");
    assert_eq!(
        cold_loads.load(Ordering::SeqCst),
        1,
        "cold CountingKeyring must load ATTEST_KEY exactly once outside head lock (#271/#280)"
    );
    PgGraphStore::new(fresh_unbound.clone())
        .clear(0)
        .expect("second graph clear on same context must reuse cached ATTEST_KEY");
    assert_eq!(
        cold_loads.load(Ordering::SeqCst),
        1,
        "second write must reuse cached ATTEST_KEY without extra backend load (#260/#271)"
    );

    let mut bad_sw = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &[0xBBu8; 32],
    );
    bad_sw.updated_at += 3;
    upsert_move_record(&pool, &bad_sw).expect("write tampered switched row");
    assert!(
        matches!(
            check_pg_space_streaming_with_index(&fresh_unbound, None),
            Err(StoreError::Corrupt(_))
        ),
        "streaming check MUST fail Corrupt on tampered switched MAC (#275)"
    );
    assert!(
        matches!(
            export_pg_move_aux(&fresh_unbound, 1_700_000_000_000),
            Err(StoreError::Corrupt(_))
        ),
        "export_pg_move_aux MUST fail Corrupt on tampered switched MAC (#275)"
    );
    assert!(
        matches!(
            PgSpaceAdmin::new(fresh_unbound).pending_memory_count(),
            Err(StoreError::Corrupt(_))
        ),
        "pending_memory_count MUST fail Corrupt on tampered switched MAC (#275)"
    );
}

/// Resealing embedded AD v1 memory records into native PostgreSQL AD v2 MUST charge the exact
/// AD v2 bucketed ciphertext length (`padded_len(body_plain.len(), Content) + 41`) across bucket
/// boundaries (`L ∈ {252, 253, 260, 297, 298}`), round-trip through `import_pg_move_stream` with
/// readable bodies, and keep `content_digest` bit-for-bit identical via `_archivedStoredBytes`.
#[test]
fn reseal_archived_memory_v1_to_v2_charges_exact_ciphertext_len_and_round_trips() {
    use std::collections::BTreeMap;

    use serde_json::json;
    use umbel_store::ReaderFilter;
    use umbel_store::archive::{
        ArchiveItem, ArchiveMemoryKey, ContentDigestHasher, MemoryArchiveState, base64url_decode,
        base64url_encode,
    };
    use umbel_store::memory::{AsOf, MemoryStore as _, ReadFlags};
    use umbel_store_postgres::{
        AAD_VERSION_V1, DataKey, MemoryAad, MemorySealPart, PgMemoryStore,
        reseal_archived_memory_v1_to_v2, seal_memory_part, transition_move_record_cas,
    };

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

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
    migrate_space(&admin, &schema, pg.runtime().user(), "dst-reseal").expect("migrate space");
    register_space(&pool, Zeroizing::new(*naming), "main", &schema).expect("register space");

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
    let move_id = "mv-reseal-v1-v2";
    let target_sid = prepare_pg_move_target(&ctx, Zeroizing::new(*naming), move_id, |sid| {
        Ok(signed_move_row(
            move_id, "main", "pg1", &sl, sid, "copying", &attest,
        ))
    })
    .expect("prepare target");

    let lengths_and_expected: &[(usize, i64)] = &[
        (252, 297), // 252 + 4 = 256 -> 256 + 41 = 297
        (253, 553), // 253 + 4 = 257 -> 512 + 41 = 553
        (260, 553),
        (297, 553),
        (298, 553),
    ];

    let mut v1_hasher = ContentDigestHasher::new();
    let mut stream_items: Vec<Result<ArchiveItem, StoreError>> = Vec::new();
    let mut provided_keys: HashMap<String, DataKey> = HashMap::new();
    let mut expected_texts: HashMap<String, String> = HashMap::new();
    let mut key_items = Vec::new();
    let mut change_items = Vec::new();

    for (idx, &(target_len, expected_v2_bytes)) in lengths_and_expected.iter().enumerate() {
        let rev = (idx + 1) as u64;
        let rec_id = format!("mem-bound-{idx:02}");
        let owner = "human:corp/ada";
        let rk = DataKey::generate().expect("generate rk");

        let dummy_hash = umbel_store::ContentHash::of(b"placeholder")
            .as_str()
            .to_owned();
        let base_json = serde_json::to_vec(&json!({
            "subject": "boundary",
            "tags": ["move"],
            "text": "",
            "contentHash": dummy_hash,
        }))
        .expect("base body json");
        assert!(base_json.len() < target_len);
        let pad_len = target_len - base_json.len();
        let text = "x".repeat(pad_len);
        let text_hash = umbel_store::ContentHash::of(text.as_bytes())
            .as_str()
            .to_owned();
        let body_val = json!({
            "subject": "boundary",
            "tags": ["move"],
            "text": text,
            "contentHash": text_hash,
        });
        let body_plain = serde_json::to_vec(&body_val).expect("body json");
        assert_eq!(body_plain.len(), target_len);
        let body_plain_hash = umbel_store::ContentHash::of(
            umbel_store::canonical_json(&json!({
                "body": body_val,
                "version": serde_json::Value::Null,
            }))
            .as_bytes(),
        );

        let sealed_body_v1 = seal_memory_part(
            &rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V1,
                space_id: "main",
                record_id: &rec_id,
                owner,
                part: MemorySealPart::Body,
                mirror_sha256: None,
            },
            &body_plain,
        )
        .expect("seal v1 body");
        let orig_stored_bytes = 123_i64 + idx as i64;
        let mut sealed_v1 = BTreeMap::new();
        sealed_v1.insert("body".to_owned(), base64url_encode(&sealed_body_v1));
        let mut env = samples::envelope(
            &["space"],
            &format!("t-mem-{idx}"),
            "2026-12-01T00:00:00.000Z",
        );
        env.space = "main".to_owned();
        let canonical_meta = json!({
            "class": "episodic",
            "owner": owner,
            "project": serde_json::Value::Null,
            "agentId": serde_json::Value::Null,
            "agent": serde_json::Value::Null,
            "session": serde_json::Value::Null,
            "captureKey": serde_json::Value::Null,
            "flags": [],
            "flagged": false,
            "expires": 1_900_000_000_000_i64,
            "createdRev": rev,
            "storedBytes": orig_stored_bytes,
            "sensitivity": "internal",
            "access": ["space"],
            "supersedes": [],
            "validFrom": 1_700_000_000_000_i64,
            "validUntil": serde_json::Value::Null,
            "recordedAt": 1_700_000_000_000_i64,
            "recordedUntil": serde_json::Value::Null,
            "authority": "direct",
            "invAt": serde_json::Value::Null,
            "invBy": serde_json::Value::Null,
            "invReason": serde_json::Value::Null,
            "supersededBy": serde_json::Value::Null,
            "envelope": env,
            "observations": [],
        });
        // Omit `flagged` and `observations` on the first record's input to also verify defaults.
        let mut input_meta = canonical_meta.clone();
        if idx == 0 {
            let obj = input_meta.as_object_mut().unwrap();
            obj.remove("flagged");
            obj.remove("observations");
        }
        let v1_digest_item = ArchiveItem::Memory {
            id: rec_id.clone(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: canonical_meta,
            sealed: sealed_v1.clone(),
            aad: 1,
            capture_erased: None,
        };
        v1_hasher
            .push(&v1_digest_item, Some(body_plain_hash))
            .expect("hash v1 memory");
        let v1_item = ArchiveItem::Memory {
            id: rec_id.clone(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: input_meta,
            sealed: sealed_v1,
            aad: 1,
            capture_erased: None,
        };

        let resealed =
            reseal_archived_memory_v1_to_v2("main", v1_item, &rk).expect("reseal v1 -> v2");
        if let ArchiveItem::Memory {
            aad, ref sealed, ..
        } = resealed
        {
            assert_eq!(aad, 2);
            let ct_len = base64url_decode(sealed.get("body").expect("v2 body"))
                .expect("decode v2 body")
                .len() as i64;
            assert_eq!(
                ct_len, expected_v2_bytes,
                "AD v2 ciphertext length mismatch for plaintext length {target_len}"
            );
        } else {
            panic!("expected ArchiveItem::Memory");
        }
        stream_items.push(Ok(resealed));

        key_items.push(ArchiveItem::MemoryKey {
            id: rec_id.clone(),
            key: ArchiveMemoryKey::Keyfile {
                store_id: "src-emb-1".to_owned(),
            },
        });
        change_items.push(ArchiveItem::MemoryChange {
            rev,
            change: "created".to_owned(),
            id: rec_id.clone(),
            record_version: 1,
            trace_id: Some(format!("t-mem-{idx}")),
            at: "2026-12-01T00:00:00.000Z".to_owned(),
            access: Some(vec!["space".to_owned()]),
            owner: Some(owner.to_owned()),
            agent: None,
            bytes: Some(orig_stored_bytes as u64),
            principal: Some(owner.to_owned()),
        });
        provided_keys.insert(rec_id.clone(), rk);
        expected_texts.insert(rec_id, text);
    }

    for k in key_items {
        v1_hasher.push(&k, None).expect("hash key");
        stream_items.push(Ok(k));
    }
    for c in change_items {
        v1_hasher.push(&c, None).expect("hash mem change");
        stream_items.push(Ok(c));
    }
    let expected_v1_digest = v1_hasher.finish();

    let report = import_pg_move_stream(
        &ctx,
        move_id,
        &target_sid,
        stream_items.into_iter(),
        Arc::new(provided_keys),
        HashMap::new(),
        Some(expected_v1_digest.clone()),
    )
    .expect("import resealed AD v2 records");
    assert_eq!(report.content_digest, Some(expected_v1_digest.clone()));

    let rows_sql = pg
        .run_sql_socket(
            pg.superuser(),
            pg.database(),
            &format!(
                "SELECT stored_bytes || '|' || octet_length(sealed_record) \
                 FROM {}.memory_records ORDER BY created_rev ASC;",
                schema.as_str()
            ),
        )
        .expect("query memory_records stored_bytes");
    let actual_pairs: Vec<(i64, i64)> = rows_sql
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|line| {
            let mut sp = line.trim().split('|');
            (
                sp.next().unwrap().parse().unwrap(),
                sp.next().unwrap().parse().unwrap(),
            )
        })
        .collect();
    assert_eq!(actual_pairs.len(), lengths_and_expected.len());
    for ((stored, ct_len), &(plain_len, expected_v2_bytes)) in
        actual_pairs.iter().zip(lengths_and_expected.iter())
    {
        assert_eq!(
            *stored, expected_v2_bytes,
            "stored_bytes quota charge wrong for plaintext len {plain_len}"
        );
        assert_eq!(
            *stored, *ct_len,
            "stored_bytes ({stored}) MUST equal octet_length(sealed_body) ({ct_len}) for len {plain_len}"
        );
    }

    let target_digest = compute_pg_move_content_digest(
        &ctx,
        PgMoveDigestMode::MoveTarget {
            expected_move_id: move_id,
            expected_store_id: &target_sid,
            expected_states: &["copying"],
        },
    )
    .expect("target digest");
    assert_eq!(target_digest, expected_v1_digest);

    let switched_verified = signed_move_row(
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
        &switched_verified,
    )
    .expect("copying -> verified");
    let switched = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &attest,
    );
    transition_move_record_cas(&pool, &schema, &["verified"], Some(&target_sid), &switched)
        .expect("switch target");
    let mem = PgMemoryStore::new(ctx);
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    for (rec_id, expected_text) in &expected_texts {
        let got = mem
            .get(
                rec_id,
                AsOf::at(1_700_000_000_001),
                ReadFlags::at(1_700_000_000_001),
                &reader,
            )
            .expect("read resealed memory")
            .expect("memory present");
        assert_eq!(got.text, *expected_text);
        assert!(got.flags.is_empty());
    }
}

/// Retrying `import_pg_move_aux_for_move` after a lost acknowledgement MUST NOT duplicate
/// single-use erasure dry runs on the target.
#[test]
fn import_pg_move_aux_for_move_is_idempotent_for_single_use_dry_runs() {
    use umbel_store::memory::{EraseDryRun, EraseTarget, MemoryStore as _, erase_plan};
    use umbel_store_postgres::{PgMemoryStore, transition_move_record_cas};

    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let (pool, admin) = crate::support::open_runtime_and_admin(&pg);
    migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");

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
    migrate_space(&admin, &schema, pg.runtime().user(), "dst-dryrun-idem").expect("migrate space");
    register_space(&pool, Zeroizing::new(*naming), "main", &schema).expect("register space");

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
    let move_id = "mv-dryrun-idem";
    let target_sid = prepare_pg_move_target(&ctx, Zeroizing::new(*naming), move_id, |sid| {
        Ok(signed_move_row(
            move_id, "main", "pg1", &sl, sid, "copying", &attest,
        ))
    })
    .expect("prepare target");

    let plan = erase_plan(&[EraseTarget {
        id: samples::memory_id(1),
        record_version: 1,
    }]);
    let now_ms = 1_700_000_000_000_i64;
    let aux = MoveAuxState {
        erase_dry_runs: vec![EraseDryRun {
            eraser: "human:corp/cy".to_owned(),
            target: "human:corp/bo".to_owned(),
            plan: plan.clone(),
            at: now_ms,
            expires_at: now_ms + 600_000,
        }],
        ..MoveAuxState::default()
    };

    import_pg_move_aux_for_move(&ctx, move_id, &target_sid, &aux).expect("first aux import");
    import_pg_move_aux_for_move(&ctx, move_id, &target_sid, &aux).expect("retried aux import");

    let ctx_verify = ctx
        .clone()
        .with_move_reader_guard(move_id.to_owned(), target_sid.clone());
    let exported = export_pg_move_aux(&ctx_verify, now_ms + 1).expect("export target aux");
    assert_eq!(
        exported.erase_dry_runs.len(),
        1,
        "retrying import_pg_move_aux_for_move MUST NOT duplicate dry runs"
    );

    let switched_verified = signed_move_row(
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
        &switched_verified,
    )
    .expect("copying -> verified");
    let switched = signed_move_row(
        move_id,
        "main",
        "pg1",
        &sl,
        &target_sid,
        "switched",
        &attest,
    );
    transition_move_record_cas(&pool, &schema, &["verified"], Some(&target_sid), &switched)
        .expect("switch target");
    // Provision `memory_rev` via a real write so `PgMemoryStore::erase_dry_run` is active.
    pg.run_sql_socket(
        pg.superuser(),
        pg.database(),
        &format!(
            "UPDATE {}.head SET memory_rev = 1 WHERE id = 1;",
            schema.as_str()
        ),
    )
    .expect("provision memory_rev");
    let mem = PgMemoryStore::new(ctx);
    assert!(
        mem.erase_dry_run("human:corp/cy", "human:corp/bo", &plan, now_ms + 2, true)
            .expect("first consume"),
        "single imported dry run must be consumable once"
    );
    assert!(
        !mem.erase_dry_run("human:corp/cy", "human:corp/bo", &plan, now_ms + 3, true)
            .expect("second consume"),
        "dry run MUST NOT remain consumable a second time after retried aux import"
    );
}
