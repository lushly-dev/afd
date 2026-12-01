//! PostgreSQL rotation tests for auxiliary (`index_*`, `memory_*`) tables, `RotationLease`
//! contention (`StoreError::Busy`), `EpochInUse` on `memory_records` and `memory_erasure_outbox`,
//! and RLS/replay fail-closed checks (phase 6 specification, section 4.7).
//!
//! The conformance `rotation` group runs in `conformance.rs` against the real `PgDocumentStore`,
//! `PgGraphStore`, and `PgSpaceAdmin` with SoftHSM.

use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store::admin::KeyAdmin;
use umbel_store_postgres::{
    AAD_VERSION_V2, DataKey, IndexAtomicMirror, IndexFileMirror, Keyring, KeyringBackend,
    LookupDomain, MemoryChangeMirror, MemoryEraseRequestMirror, MemoryErasureOutboxMirror,
    MemoryKeyMirror, MemoryMarkerMirror, MemoryPartitionMirror, PgKeyAdmin, PgPool,
    PostgresKeyring, RotationLease, TestKeyService, TxAccess, TxMode, access_lookups,
    begin_read_tx, begin_write_tx, derive_space_lookup_key, lookup_value, migrate_keyring,
    migrate_meta, migrate_space, partition_id_lookup, seal_mirror, wrap_data_key,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, runtime_tcp_config, test_schema};

#[test]
fn rotation_rewraps_index_and_memory_tables_enforces_lease_and_epoch_in_use() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let schema = test_schema("beta");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-all-tables",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let ks_dyn: Arc<dyn umbel_store_postgres::KeyService> = ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks_dyn).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "beta",
        schema.clone(),
        24,
    );
    key_admin.initialize_epoch().expect("init epoch 1");

    // Verify dedicated-connection RotationLease contention returns Busy.
    let lease = RotationLease::acquire(&content_pool, &schema).expect("acquire lease");
    let content_pool_2 =
        PgPool::connect_runtime(runtime_tcp_config(&content_cluster)).expect("second pool");
    assert!(matches!(
        RotationLease::try_acquire(&content_pool_2, &schema),
        Err(StoreError::Busy)
    ));
    lease.release();
    let lease2 = RotationLease::try_acquire(&content_pool_2, &schema)
        .expect("lease available after release");
    lease2.release();

    // Seed rows in index_atomic, index_files + index_chunks (with FK), memory_partitions,
    // memory_keys, memory_changes, memory_markers, memory_erase_requests, memory_erasure_outbox.
    let ek1 = keyring.epoch_key("main", schema.as_str(), 1).expect("ek1");
    let lk1 = derive_space_lookup_key(&ek1, "beta", 1);
    let s = schema.as_str();
    let acc_plain = vec!["principal:human:ada".to_owned()];
    let acc_l = access_lookups(&lk1, &acc_plain);
    let pid = partition_id_lookup(&lk1, &acc_plain);
    let rec_l = lookup_value(&lk1, LookupDomain::MemoryRecord, b"mem-1");
    let owner_l = lookup_value(&lk1, LookupDomain::Owner, b"human:ada");

    let seed_atomic = {
        let dk = DataKey::generate().unwrap();
        let nl = lookup_value(&lk1, LookupDomain::IndexFile, b"meta.json");
        let wk = wrap_data_key(&ek1, "beta", 1, "index_atomic", &nl, &dk).unwrap();
        let m = IndexAtomicMirror {
            name: "meta.json".to_owned(),
            generation: 1,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "index_atomic", AAD_VERSION_V2, &m).unwrap();
        (nl, wk, sm)
    };
    let seed_idx_file = {
        let dk = DataKey::generate().unwrap();
        let nl = lookup_value(&lk1, LookupDomain::IndexFile, b"seg-01.store");
        let wk = wrap_data_key(&ek1, "beta", 1, "index_files", &nl, &dk).unwrap();
        let m = IndexFileMirror {
            name: "seg-01.store".to_owned(),
            size_bytes: 1024,
            chunk_count: 1,
            deleted_at: None,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "index_files", AAD_VERSION_V2, &m).unwrap();
        (nl, wk, sm)
    };
    let seed_mpart = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_partitions", &pid, &dk).unwrap();
        let m = MemoryPartitionMirror {
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_partitions", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mkey = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_keys", &rec_l, &dk).unwrap();
        let m = MemoryKeyMirror {
            record_id: "mem-1".to_owned(),
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_keys", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mchange = {
        let dk = DataKey::generate().unwrap();
        let pk = 1i64.to_be_bytes();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_changes", &pk, &dk).unwrap();
        let m = MemoryChangeMirror {
            rev: 1,
            kind: "create".to_owned(),
            record_id: "mem-1".to_owned(),
            record_version: 1,
            owner: "human:ada".to_owned(),
            trace_id: None,
            at: 1000,
            bytes: 64,
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_changes", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mmarker = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_markers", &rec_l, &dk).unwrap();
        let m = MemoryMarkerMirror {
            record_id: "mem-1".to_owned(),
            kind: "erasing".to_owned(),
            created_at: 1000,
            trace_id: None,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_markers", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_merase = {
        let dk = DataKey::generate().unwrap();
        let plan_hash = vec![0xAAu8; 32];
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_erase_requests", b"er-1", &dk).unwrap();
        let m = MemoryEraseRequestMirror {
            request_id: "er-1".to_owned(),
            target: "human:ada".to_owned(),
            plan_hash_hex: umbel_store_postgres::encode_hex(&plan_hash),
            created_at: 1000,
            expires_at: 2000,
        };
        let (sm, _) =
            seal_mirror(&dk, "beta", "memory_erase_requests", AAD_VERSION_V2, &m).unwrap();
        (plan_hash, wk, sm)
    };
    let seed_moutbox = {
        let dk = DataKey::generate().unwrap();
        let pk = 1i64.to_be_bytes();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_erasure_outbox", &pk, &dk).unwrap();
        let m = MemoryErasureOutboxMirror {
            seq: 1,
            instance_id: "inst-1".to_owned(),
            created_at: 1000,
            swept_at: None,
        };
        let (sm, _) =
            seal_mirror(&dk, "beta", "memory_erasure_outbox", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };

    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let pid_c = pid.clone();
    let rec_l_c = rec_l.clone();
    let owner_l_c = owner_l.clone();
    let acc_l_c = acc_l.clone();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let dummy = b"blob".as_slice();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_atomic \
                     (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
                     VALUES ($1,1,1,$2,$3,$3,$4)"
                ),
                &[&seed_atomic.0, &seed_atomic.1, &dummy, &seed_atomic.2],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_files \
                     (name_lookup, size_bytes, chunk_count, epoch, wrapped_key, sealed_name, sealed_mirror) \
                     VALUES ($1,1024,1,1,$2,$3,$4)"
                ),
                &[&seed_idx_file.0, &seed_idx_file.1, &dummy, &seed_idx_file.2],
            )
            .await
            .unwrap();
            tx.execute(
                "INSERT INTO umbel_meta.index_files (schema_name, name_lookup, size_bytes, epoch) \
                 VALUES ($1,$2,1024,1)",
                &[&s_owned, &seed_idx_file.0],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_chunks (name_lookup, chunk_index, epoch, sealed_bytes) \
                     VALUES ($1,0,1,$2)"
                ),
                &[&seed_idx_file.0, &dummy],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_partitions \
                     (partition_id, epoch, access, wrapped_key, sealed_access, sealed_mirror) \
                     VALUES ($1,1,$2,$3,$4,$5)"
                ),
                &[&pid_c, &acc_l_c, &seed_mpart.0, &dummy, &seed_mpart.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_keys \
                     (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                     VALUES ($1,$2,1,$3,$4,$5)"
                ),
                &[&rec_l_c, &pid_c, &acc_l_c, &seed_mkey.0, &seed_mkey.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_changes \
                     (rev, kind, epoch, record_lookup, record_version, owner_lookup, at, bytes, \
                      access, wrapped_key, sealed_change, sealed_mirror) \
                     VALUES (1,'create',1,$1,1,$2,1000,64,$3,$4,$5,$6)"
                ),
                &[&rec_l_c, &owner_l_c, &acc_l_c, &seed_mchange.0, &dummy, &seed_mchange.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_markers \
                     (record_lookup, kind, epoch, created_at, wrapped_key, sealed_marker, sealed_mirror) \
                     VALUES ($1,'erasing',1,1000,$2,$3,$4)"
                ),
                &[&rec_l_c, &seed_mmarker.0, &dummy, &seed_mmarker.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_erase_requests \
                     (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                      wrapped_key, sealed_eraser, sealed_mirror) \
                     VALUES ('er-1',$1,$2,1,1000,2000,$3,$4,$5)"
                ),
                &[&owner_l_c, &seed_merase.0, &seed_merase.1, &dummy, &seed_merase.2],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_erasure_outbox \
                     (seq, instance_id, epoch, created_at, wrapped_key, sealed_notice, sealed_mirror) \
                     VALUES (1,'inst-1',1,1000,$1,$2,$3)"
                ),
                &[&seed_moutbox.0, &dummy, &seed_moutbox.1],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed all auxiliary tables");

    // Begin epoch 2 and rotate all 8 seeded table rows + 1 index_chunks row = 9 rows total.
    key_admin.begin_epoch_now().expect("begin epoch 2");
    let step = key_admin.rotate_step(64).expect("rotate all");
    assert_eq!(step.rotated_rows, 9);
    assert_eq!(step.remaining_rows, 0);
    assert!(step.completed);

    // Bounded batch test for a consistent 5-chunk `index_files` segment: replace `seg-01.store`
    // on epoch 2 with a 5-chunk file (chunk_count = 5 in row + mirror, 5 distinct chunk blobs),
    // begin epoch 3, and verify `rotate_step(2)` never moves more than 2 rows per batch while
    // every intermediate state still reconstructs all 5 chunks byte-for-byte across live epochs.
    let ek2 = keyring.epoch_key("main", s, 2).expect("ek2");
    let lk2 = derive_space_lookup_key(&ek2, "beta", 2);
    let idx2_name = lookup_value(&lk2, LookupDomain::IndexFile, b"seg-01.store");
    let idx2_dk = DataKey::generate().unwrap();
    let idx2_wk = wrap_data_key(&ek2, "beta", 2, "index_files", &idx2_name, &idx2_dk).unwrap();
    let (idx2_m, _) = seal_mirror(
        &idx2_dk,
        "beta",
        "index_files",
        AAD_VERSION_V2,
        &IndexFileMirror {
            name: "seg-01.store".to_owned(),
            size_bytes: 5120,
            chunk_count: 5,
            deleted_at: None,
        },
    )
    .unwrap();
    let expected_chunks: Vec<Vec<u8>> = (0..5i32)
        .map(|i| format!("chunk-payload-{i}").into_bytes())
        .collect();
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let idx2_name_c = idx2_name.clone();
    let chunks_c = expected_chunks.clone();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            tx.execute(
                &format!(
                    "UPDATE {s_owned}.index_files \
                     SET size_bytes = 5120, chunk_count = 5, wrapped_key = $1, sealed_mirror = $2 \
                     WHERE name_lookup = $3"
                ),
                &[&idx2_wk, &idx2_m, &idx2_name_c],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "UPDATE {s_owned}.index_chunks SET sealed_bytes = $1 \
                     WHERE name_lookup = $2 AND chunk_index = 0"
                ),
                &[&chunks_c[0], &idx2_name_c],
            )
            .await
            .unwrap();
            for (i, payload) in chunks_c.iter().enumerate().skip(1) {
                let chunk_idx = i32::try_from(i).unwrap();
                tx.execute(
                    &format!(
                        "INSERT INTO {s_owned}.index_chunks \
                         (name_lookup, chunk_index, epoch, sealed_bytes) \
                         VALUES ($1, $2, 2, $3)"
                    ),
                    &[&idx2_name_c, &chunk_idx, payload],
                )
                .await
                .unwrap();
            }
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed consistent 5-chunk index file");

    key_admin.begin_epoch_now().expect("begin epoch 3");
    let ek3 = keyring.epoch_key("main", s, 3).expect("ek3");
    let expected_ep3_idx_name = lookup_value(
        &derive_space_lookup_key(&ek3, "beta", 3),
        LookupDomain::IndexFile,
        b"seg-01.store",
    );
    let mut total_steps = 0u32;
    loop {
        let st = key_admin.rotate_step(2).expect("bounded step");
        assert!(
            st.rotated_rows <= 2,
            "rotate_step(2) must never exceed batch_limit: got {}",
            st.rotated_rows
        );
        // After EVERY bounded step (including while chunks are split across epoch 2 and epoch 3
        // lookups), querying `index_chunks` across both live-epoch lookups reconstructs all 5
        // chunks byte-for-byte with zero duplicates or gaps.
        let inner = content_pool.inner().clone();
        let s_owned = s.to_owned();
        let lookups = vec![idx2_name.clone(), expected_ep3_idx_name.clone()];
        let reconstructed: Vec<(i32, Vec<u8>)> = content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT chunk_index, sealed_bytes FROM {s_owned}.index_chunks \
                             WHERE name_lookup = ANY($1) ORDER BY chunk_index ASC"
                        ),
                        &[&lookups],
                    )
                    .await
                    .unwrap();
                tx.commit().await.unwrap();
                Ok(rows.into_iter().map(|r| (r.get(0), r.get(1))).collect())
            })
            .expect("reconstruct mid-rotation chunks");
        assert_eq!(reconstructed.len(), 5, "all 5 chunks readable mid-rotation");
        for (i, (idx, bytes)) in reconstructed.iter().enumerate() {
            assert_eq!(*idx, i32::try_from(i).unwrap());
            assert_eq!(bytes, &expected_chunks[i]);
        }

        total_steps += 1;
        assert!(total_steps < 30, "bounded rotation must terminate");
        if st.completed {
            break;
        }
    }
    assert!(
        total_steps >= 6,
        "5 chunks + 8 rows at batch_limit=2 needs >= 6 steps"
    );

    // Verify all 5 index_chunks now live on epoch 3 with the epoch 3 name_lookup.
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let moved_chunks: i64 = content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let r = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*) FROM {s_owned}.index_chunks \
                         WHERE name_lookup = $1 AND epoch = 3"
                    ),
                    &[&expected_ep3_idx_name],
                )
                .await
                .unwrap();
            tx.commit().await.unwrap();
            Ok(r.get(0))
        })
        .expect("count moved chunks");
    assert_eq!(moved_chunks, 5);

    // Seed a single row in `memory_records` on epoch 1 and prove `destroy_epoch(1)` refuses with
    // `EpochInUse { epoch: 1, rows: 1 }`.
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let dummy = b"blob".as_slice();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_records \
                     (record_lookup, partition_id, epoch, class, owner_lookup, expires_at, \
                      created_rev, stored_bytes, sensitivity, access, sealed_record, sealed_mirror) \
                     VALUES ($1,$2,1,'episodic',$3,9999,1,64,'normal',$4,$5,$5)"
                ),
                &[&rec_l, &pid, &owner_l, &acc_l, &dummy],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed memory_records on epoch 1");

    assert_eq!(
        key_admin.destroy_epoch(1),
        Err(StoreError::EpochInUse { epoch: 1, rows: 1 })
    );

    // Pre-4b RLS policy regression check: temporarily downgrade `memory_erasure_outbox`'s SELECT
    // policy to omit `'rotation'` and prove `destroy_epoch` fails closed with `Invalid` rather
    // than silently undercounting.
    let s_owned = s.to_owned();
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "DROP POLICY umbel_rls_select ON {s_owned}.memory_erasure_outbox; \
                 CREATE POLICY umbel_rls_select ON {s_owned}.memory_erasure_outbox \
                 AS PERMISSIVE FOR SELECT USING (pg_catalog.current_setting('umbel.mode', true) IN ('derivation', 'admin', 'erase'))"
            ),
        )
        .expect("downgrade policy to pre-4b");
    let outdated_err = key_admin
        .destroy_epoch(1)
        .expect_err("outdated pre-4b RLS policy must fail closed");
    assert!(
        matches!(outdated_err, StoreError::Corrupt(ref msg) if msg.contains("migrate_space")),
        "expected migrate_space hint, got: {outdated_err:?}"
    );
    // Re-applying idempotent `migrate_space` restores step 4b RLS policies cleanly.
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-all-tables",
    )
    .expect("re-apply migrate_space");

    // Once that row is removed, destroy_epoch(1) succeeds!
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            tx.execute(&format!("DELETE FROM {s_owned}.memory_records"), &[])
                .await
                .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("clear memory_records");

    key_admin
        .destroy_epoch(1)
        .expect("destroy epoch 1 succeeds");
    assert_eq!(
        key_admin.destroy_epoch(1),
        Err(StoreError::EpochMissing { epoch: 1 })
    );

    // Creating a brand-new space right after `--now` + immediate epoch/period destruction must
    // atomically advance past the destroyed period via `ensure_epoch_key_for_schedule` instead of
    // failing with `Invalid` on the destroyed scheduled period.
    let schema_gamma = test_schema("gamma");
    migrate_space(
        &content_admin,
        &schema_gamma,
        content_cluster.runtime().user(),
        "st-gamma",
    )
    .expect("migrate gamma");
    let gamma_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "gamma",
        schema_gamma,
        24,
    );
    // Keyring / key-service outage during epoch initialization MUST preserve the keyring source
    // (`KEYRING_UNAVAILABLE`) rather than collapsing into generic `STORE_UNAVAILABLE`.
    ks.set_unavailable(true);
    let outage_err = gamma_admin
        .initialize_epoch()
        .expect_err("keyring outage during initialize_epoch must fail");
    assert!(
        matches!(&outage_err, StoreError::Invalid(msg) if msg.starts_with("KEYRING_UNAVAILABLE:")),
        "initialize_epoch keyring outage must preserve KEYRING_UNAVAILABLE: {outage_err:?}"
    );
    ks.set_unavailable(false);
    assert_eq!(
        gamma_admin
            .initialize_epoch()
            .expect("new space must succeed after scheduled period destruction"),
        1
    );

    // Restrictive SELECT RLS policy on a counted table (`documents`) MUST cause `destroy_epoch`
    // to fail closed with `Corrupt` and preserve the epoch key rather than undercounting hidden
    // rows.
    let s_owned = s.to_owned();
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "CREATE POLICY hide_docs ON {s_owned}.documents AS RESTRICTIVE \
                 FOR SELECT TO PUBLIC USING (false)"
            ),
        )
        .expect("attach restrictive SELECT policy on documents");
    assert!(
        matches!(key_admin.destroy_epoch(2), Err(StoreError::Corrupt(_))),
        "restrictive SELECT policy on documents must block destroy_epoch"
    );
    assert!(
        keyring.backend().load_epoch_key("main", s, 2).is_ok(),
        "epoch 2 key must remain intact when restrictive policy blocks destruction"
    );
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!("DROP POLICY hide_docs ON {s_owned}.documents"),
        )
        .expect("drop restrictive SELECT policy on documents");

    // Replay safety: inconsistent `destroyed` metadata pointing at the still-active current epoch
    // MUST fail closed with `Corrupt` and leave the live key intact in the keyring.
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = 2000 \
                 WHERE schema_name = '{s_owned}' AND epoch = 3"
            ),
        )
        .expect("inject inconsistent destroyed metadata for current epoch");
    assert!(
        matches!(
            key_admin.verify_current_epoch(),
            Err(StoreError::Corrupt(_))
        ),
        "replay must refuse inconsistent destroyed metadata for active current epoch"
    );
    assert!(
        keyring.backend().load_epoch_key("main", s, 3).is_ok(),
        "live epoch 3 key must remain intact after refusing inconsistent replay"
    );
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'current', destroyed_at = NULL \
                 WHERE schema_name = '{s_owned}' AND epoch = 3"
            ),
        )
        .expect("restore current epoch metadata");

    // Replaying a valid committed destruction intent: mark unreferenced retired epoch 2
    // `destroyed` in `umbel_meta.epochs` (and absent from `head.live_epochs`) while the keyring
    // still holds epoch 2, and prove `verify_current_epoch` (reopen) replays the keyring deletion.
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = 2000 \
                 WHERE schema_name = '{s_owned}' AND epoch = 2"
            ),
        )
        .expect("simulate crash between content commit and keyring destroy");
    assert!(
        keyring.epoch_key("main", s, 2).is_ok(),
        "epoch 2 still present before replay"
    );
    assert_eq!(
        key_admin
            .verify_current_epoch()
            .expect("reopen must replay valid destroyed intent"),
        3
    );
    assert_eq!(
        keyring.epoch_key("main", s, 2).err(),
        Some(StoreError::EpochMissing { epoch: 2 })
    );

    // Reopening an existing space whose current epoch key was deleted from the keyring MUST fail
    // closed with `EpochMissing` even when the in-memory cache is still warm (NO `force_refresh`
    // call beforehand).
    assert!(keyring.has_cached_epoch("main", s, 3), "cache is warm");
    keyring_cluster
        .run_sql_tcp(
            keyring_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 DELETE FROM umbel_keyring.epoch_keys WHERE schema_name = '{s_owned}' AND epoch = 3; \
                 UPDATE umbel_keyring.state SET generation = generation + 1 WHERE id = 1"
            ),
        )
        .expect("simulate missing current epoch key");
    assert_eq!(
        key_admin.initialize_epoch(),
        Err(StoreError::EpochMissing { epoch: 3 })
    );
}
