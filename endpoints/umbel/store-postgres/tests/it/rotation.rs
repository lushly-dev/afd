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
    // still holds epoch 2. Reopen does not know the recovery window, so it defers the replay
    // (#3939); maintenance replays it once the keyring's own `retired_at` is past the window.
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
            .expect("reopen must accept a deferred destroyed intent"),
        3
    );
    assert!(
        keyring.backend().load_epoch_key("main", s, 2).is_ok(),
        "reopen must not replay a destroy inside the recovery window"
    );
    let inside = key_admin
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("maintenance inside the window");
    assert!(
        !inside.destroyed_epochs.contains(&2),
        "maintenance must not replay a destroy inside the recovery window: {inside:?}"
    );
    assert!(keyring.backend().load_epoch_key("main", s, 2).is_ok());
    keyring_cluster
        .run_sql_tcp(
            keyring_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_keyring.epoch_keys SET retired_at = 1000 \
                 WHERE schema_name = '{s_owned}' AND epoch = 2"
            ),
        )
        .expect("age epoch 2's keyring retirement past the recovery window");
    let past = key_admin
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("maintenance past the window replays the destroyed intent");
    assert!(
        past.destroyed_epochs.contains(&2),
        "maintenance must replay the destroy past the recovery window: {past:?}"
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

#[test]
fn erasure_horizon_forced_rekey_skips_interrupted_scheduled_epoch() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let schema = test_schema("forced_after_interrupted");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-forced-interrupted",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let ks_dyn: Arc<dyn umbel_store_postgres::KeyService> = ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks_dyn).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        24,
    );

    assert_eq!(key_admin.initialize_epoch().expect("init epoch 1"), 1);

    // Simulate a scheduled rotation interrupted AFTER creating epoch 2 under scheduled period 42
    // in the keyring, BEFORE switching `<schema>.head.current_epoch` away from 1.
    let scheduled_period = 42u64;
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 2, scheduled_period)
        .expect("pre-create interrupted scheduled epoch 2");
    assert_eq!(
        key_admin
            .status()
            .expect("status before forced rekey")
            .current,
        1
    );

    // Emergency forced rekey (`now = true`) MUST NOT reuse the pre-existing epoch 2 or scheduled
    // period 42: it advances past interrupted epoch 2 and allocates a fresh epoch 3 + forced period.
    let outcome = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("forced rekey after interrupted scheduled rotation");
    assert_eq!(
        outcome.current_epoch, 3,
        "forced rekey must allocate fresh epoch 3 rather than stopping on interrupted epoch 2"
    );
    assert_eq!(outcome.live_epochs, vec![3]);
    assert!(outcome.completed);

    let epochs = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list epochs");
    let ep2 = epochs
        .iter()
        .find(|e| e.epoch == 2)
        .expect("interrupted epoch 2 recorded");
    let ep3 = epochs
        .iter()
        .find(|e| e.epoch == 3)
        .expect("fresh forced epoch 3 recorded");
    assert_eq!(ep2.period_id, scheduled_period);
    assert_eq!(
        ep2.state,
        umbel_store_postgres::EpochState::Retired,
        "interrupted epoch 2 must be retired after forced rekey drains onto epoch 3"
    );
    assert_eq!(ep3.state, umbel_store_postgres::EpochState::Current);
    // Blocker #5: skipped pre-existing epoch 2 must NEVER have been activated as head.current_epoch.
    let ep2_switched_at = content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "SELECT COALESCE(switched_at::text, 'NULL') FROM umbel_meta.epochs \
                 WHERE schema_name = '{}' AND epoch = 2;",
                schema.as_str()
            ),
        )
        .expect("query epoch 2 switched_at");
    assert!(
        ep2_switched_at.lines().any(|l| l.trim() == "NULL"),
        "forced rekey must never switch head onto pre-existing epoch 2, got: {ep2_switched_at}"
    );
    assert!(
        ep3.period_id >= (1u64 << 60),
        "forced epoch 3 must use a fresh forced period (>= FORCED_PERIOD_BASE), got {}",
        ep3.period_id
    );
    assert_ne!(ep3.period_id, ep2.period_id);
}

#[cfg(unix)]
#[test]
fn erasure_horizon_forced_rekey_files_pending_create_and_allocated_epoch_partial() {
    use std::os::unix::fs::PermissionsExt;

    let content_cluster = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    let schema = test_schema("files_pending_and_alloc");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-files-pending",
    )
    .expect("migrate_space");

    let kr_dir = tempfile::tempdir().expect("files keyring dir");
    let files_kr = Arc::new(
        umbel_store_postgres::FilesKeyring::open(kr_dir.path()).expect("open files keyring"),
    );
    let keyring = Arc::new(Keyring::new(files_kr.clone() as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        24,
    );
    assert_eq!(key_admin.initialize_epoch().expect("init epoch 1"), 1);

    // 1. Simulate a FilesKeyring crash after publishing `epoch-2.key` with `state = "pending_create"`
    //    AND `periodId` ALREADY in the forced range (`>= 1 << 60`). `list_epochs` omits PendingCreate,
    //    yet `store-rekey now=true` MUST NOT stop on those pre-existing bytes: it must finish
    //    switching past epoch 2 and allocate a brand-new epoch 3 + period `(1 << 60) + 1`.
    let forced_base = 1u64 << 60;
    let pre_bytes = [0x5Au8; 32];
    let ep2_path = kr_dir
        .path()
        .join(format!("epochs/main/{}/epoch-2.key", schema.as_str()));
    std::fs::write(&ep2_path, pre_bytes).expect("write pre-existing epoch-2.key");
    std::fs::set_permissions(&ep2_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod epoch-2.key");
    let state_path = kr_dir.path().join("state.json");
    let mut state_val: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read state"))
            .expect("parse state");
    let ep2_key = format!("main/{}/2", schema.as_str());
    state_val["epochs"][&ep2_key] = serde_json::json!({
        "backendId": "main",
        "schemaName": schema.as_str(),
        "epoch": 2,
        "periodId": forced_base,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    std::fs::write(
        &state_path,
        serde_json::to_vec_pretty(&state_val).expect("serialize state"),
    )
    .expect("write state");
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod state");

    let outcome = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("forced rekey advances past PendingCreate forced epoch 2");
    assert_eq!(outcome.current_epoch, 3);
    assert_eq!(outcome.live_epochs, vec![3]);
    let epochs = files_kr
        .list_epochs("main", schema.as_str())
        .expect("list epochs");
    let ep3 = epochs.iter().find(|e| e.epoch == 3).expect("epoch 3");
    assert!(
        ep3.period_id > forced_base,
        "epoch 3 must allocate a brand-new forced period strictly above {forced_base}, got {}",
        ep3.period_id
    );
    let ep3_key = files_kr
        .load_epoch_key("main", schema.as_str(), 3)
        .expect("load epoch 3");
    assert_ne!(
        ep3_key.as_bytes(),
        &pre_bytes,
        "epoch 3 must carry freshly generated key bytes"
    );

    // 2. Now force content `<schema>.head` UPDATE to fail AFTER keyring allocates epoch 4
    //    (by revoking UPDATE on `<schema>.head` from the runtime role): `RekeySpaceError.partial`
    //    must preserve `allocated_epoch = Some(4)` even though `started_epoch = None` and
    //    `commit_unknown = false`.
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "REVOKE UPDATE ON {s}.head FROM {u};",
                s = schema.as_str(),
                u = content_cluster.runtime().user()
            ),
        )
        .expect("revoke UPDATE on head");
    let err = key_admin
        .rekey_on_demand(true, 30, None)
        .expect_err("head switch failure must error");
    assert_eq!(
        err.partial.allocated_epoch,
        Some(4),
        "committed keyring allocation for epoch 4 must be reported in partial.allocated_epoch"
    );
    assert_eq!(err.partial.started_epoch, None);
    assert!(!err.partial.commit_unknown);

    // 3. Restore UPDATE privilege and prove a due scheduled rekey recovers pre-allocated epoch 4
    //    with `allocated_epoch == None`, then drain onto epoch 5 and test non-singleton guard,
    //    crash-recovery `retired_at` preservation, allocation suspension, and stranded rows.
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "GRANT UPDATE ON {s}.head TO {u};",
                s = schema.as_str(),
                u = content_cluster.runtime().user()
            ),
        )
        .expect("restore UPDATE on head");
    let future_clock = Arc::new(umbel_store_postgres::TestClock::new(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("now")
            .as_millis() as i64
            + 48 * 3_600_000,
    ));
    let due_admin = key_admin.with_clock(future_clock);
    let recovered = due_admin
        .rekey_on_demand(false, 30, None)
        .expect("due scheduled rekey recovers pre-allocated epoch 4");
    assert_eq!(recovered.started_epoch, Some(4));
    assert_eq!(
        recovered.allocated_epoch, None,
        "recovering pre-allocated epoch 4 must keep allocated_epoch = None"
    );

    assert_eq!(due_admin.begin_epoch_now().expect("begin epoch 5"), 5);
    let drained = due_admin.rotate_step(64).expect("drain epoch 4 -> 5");
    assert!(drained.completed);

    use umbel_store::{DocumentStore, Expect};
    let space_ctx = umbel_store_postgres::PgSpaceContext::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        24,
    );
    let docs = umbel_store_postgres::PgDocumentStore::new(space_ctx);
    let mut doc = umbel_store::conformance::samples::document(
        "notes/rewrap-guard",
        &["space"],
        "document on epoch 5",
        "trace-rewrap-guard",
    );
    doc.space = "alpha".to_owned();
    doc.envelope.space = "alpha".to_owned();
    docs.put_document(doc, Expect::Any)
        .expect("put doc on epoch 5");

    assert_eq!(due_admin.begin_epoch_now().expect("begin epoch 6"), 6);

    // (c) Non-singleton `live_epochs = [5, 6, 7]` with `current_epoch = 6`:
    //     normal commit must return `completed == false` once epoch 5 drains and retires,
    //     and a subsequent call with `[6, 7]` (`old_epochs.is_empty()`) must fail closed with Corrupt.
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "UPDATE {s}.head SET live_epochs = ARRAY[5, 6, 7]::bigint[] WHERE id = 1;",
                s = schema.as_str()
            ),
        )
        .expect("inject extra higher epoch in live_epochs");
    let step_non_singleton = due_admin
        .rotate_step(64)
        .expect("rewrap doc and retire epoch 5 leaving [6, 7]");
    assert_eq!(step_non_singleton.remaining_rows, 0);
    assert!(
        !step_non_singleton.completed,
        "normal commit must not report completed=true when live_epochs [6, 7] is not singleton [6]"
    );
    let early_err = due_admin
        .rotate_step(64)
        .expect_err("early return with non-singleton live_epochs [6, 7] must fail closed");
    assert!(
        matches!(early_err, StoreError::Corrupt(ref m) if m.contains("not singleton")),
        "expected Corrupt citing non-singleton live_epochs, got {early_err:?}"
    );

    // (e) Restore singleton `[6]`, then prove crash recovery between content retirement
    //     (`umbel_meta.epochs.retired_at = T0`) and `mark_epoch_retired` on the keyring preserves
    //     `T0` instead of restarting the recovery window at `now`, so maintenance at `T0 + 30d`
    //     destroys epoch 4 immediately!
    let t0_retired: i64 = 1_700_000_000_000;
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "UPDATE {s}.head SET live_epochs = ARRAY[6]::bigint[] WHERE id = 1; \
                 UPDATE umbel_meta.epochs SET state = 'retired', retired_at = {t0_retired} \
                 WHERE schema_name = '{s}' AND epoch = 4;",
                s = schema.as_str()
            ),
        )
        .expect("restore singleton head and seed umbel_meta.epochs retired_at=T0 for epoch 4");
    // Simulate keyring crash before `mark_epoch_retired`: reset epoch 4 in `state.json` to
    // `current` with `retiredAt: null`.
    let mut st_rec: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read state"))
            .expect("parse state");
    let ep4_key = format!("main/{}/4", schema.as_str());
    st_rec["epochs"][&ep4_key]["state"] = serde_json::json!("current");
    st_rec["epochs"][&ep4_key]["retiredAt"] = serde_json::Value::Null;
    std::fs::write(
        &state_path,
        serde_json::to_vec_pretty(&st_rec).expect("serialize state"),
    )
    .expect("write state");
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod state");

    let after_window_clock = Arc::new(umbel_store_postgres::TestClock::new(
        t0_retired + 31 * 86_400_000,
    ));
    let rec_admin = due_admin.with_clock(after_window_clock.clone());
    // Crash replay stamps the keyring with the replay time (never copying an unverified content
    // timestamp), so epoch 4 MUST be retained during the replay cycle and destroyed only after the
    // full recovery window elapses from replay.
    let maint = rec_admin
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("reconcile stamps keyring at replay time and retains epoch 4");
    assert!(
        !maint.destroyed_epochs.contains(&4),
        "reconciling crashed retirement must NOT destroy epoch 4 immediately on replay: {maint:?}"
    );
    after_window_clock.advance_ms(31 * 86_400_000);
    let maint_after = rec_admin
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("destroy epoch 4 once recovery window elapses from replay");
    assert!(
        maint_after.destroyed_epochs.contains(&4),
        "epoch 4 must be destroyed once the recovery window elapses after replay: {maint_after:?}"
    );

    // (f) Prove `allow_fresh_allocation = false` genuinely suspends an OVERDUE allocation (using a
    //     clock strictly past `created_at + rotate_hours`, then proving `allow_fresh_allocation =
    //     true` at the exact same instant starts the next epoch), and prove `rekey_on_demand`
    //     never loops forever or returns `Ok` on stranded retired-epoch rows while still reporting
    //     `EpochInUse` on explicit destruction.
    let ep_before_suspend = rec_admin.status().expect("status after maint").current;
    let overdue_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
        + 96 * 3_600_000;
    // Keep epoch 5 inside the 30d window at `overdue_ms` in both meta and state.json.
    let sql_ep5 = format!(
        "UPDATE umbel_meta.epochs SET retired_at = {overdue_ms} WHERE schema_name = '{}' AND epoch = 5;",
        schema.as_str()
    );
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &sql_ep5,
        )
        .expect("align ep5 meta");
    let mut st_rec2: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read")).expect("parse");
    st_rec2["epochs"][format!("main/{}/5", schema.as_str())]["retiredAt"] =
        serde_json::json!(overdue_ms);
    std::fs::write(
        &state_path,
        serde_json::to_vec_pretty(&st_rec2).expect("ser"),
    )
    .expect("write");
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    let overdue_admin =
        rec_admin.with_clock(Arc::new(umbel_store_postgres::TestClock::new(overdue_ms)));
    let suspended_maint = overdue_admin
        .try_run_maintenance_cycle_with_allocation(30, 16, std::time::Duration::ZERO, None, false)
        .expect("maintenance with suspended allocation must succeed without allocating");
    assert_eq!(suspended_maint.started_epoch, None);
    assert_eq!(
        overdue_admin.status().expect("status").current,
        ep_before_suspend
    );
    let enabled_maint = overdue_admin
        .try_run_maintenance_cycle_with_allocation(30, 16, std::time::Duration::ZERO, None, true)
        .expect("enabling allocation at the exact same overdue instant must start next epoch");
    assert_eq!(enabled_maint.started_epoch, Some(ep_before_suspend + 1));
    let ep_after_maint = overdue_admin
        .status()
        .expect("status after enabled")
        .current;
    assert_eq!(ep_after_maint, ep_before_suspend + 1);

    // Seed an exact 256-row batch on `ep_after_maint` ahead of a stranded epoch-5 outbox row.
    let next_ep = overdue_admin.begin_epoch_now().expect("start next_ep");
    let now_ts = overdue_ms;
    let ek_prev = keyring
        .epoch_key("main", schema.as_str(), ep_after_maint)
        .expect("ek_prev");
    let lk_prev = derive_space_lookup_key(&ek_prev, "alpha", ep_after_maint);
    let pad_atomic: Vec<_> = (0..256u32)
        .map(|i| {
            let name = format!("pad-{i:03}.json");
            let dk = DataKey::generate().unwrap();
            let nl = lookup_value(&lk_prev, LookupDomain::IndexFile, name.as_bytes());
            let wk =
                wrap_data_key(&ek_prev, "alpha", ep_after_maint, "index_atomic", &nl, &dk).unwrap();
            let m = IndexAtomicMirror {
                name,
                generation: 1,
            };
            let (sm, _) = seal_mirror(&dk, "alpha", "index_atomic", AAD_VERSION_V2, &m).unwrap();
            (nl, wk, sm)
        })
        .collect();
    let inner_strand = content_pool.inner().clone();
    let s_strand = schema.as_str().to_owned();
    let ep_prev_i64 = i64::try_from(ep_after_maint).unwrap();
    content_pool.runtime().block_on(async move {
        let mut client = inner_strand.get().await.unwrap();
        let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
        tx.execute(&format!("DELETE FROM {s_strand}.doc_standing WHERE epoch = $1"), &[&ep_prev_i64]).await.unwrap();
        let pre_cnt: i64 = tx
            .query_one(
                &format!("SELECT (SELECT count(*) FROM {s_strand}.documents WHERE epoch = $1) + (SELECT count(*) FROM {s_strand}.changes WHERE epoch = $1)"),
                &[&ep_prev_i64],
            )
            .await
            .unwrap()
            .get(0);
        let need = usize::try_from((256 - pre_cnt).max(0)).unwrap();
        let dummy = b"blob".as_slice();
        for (nl, wk, sm) in pad_atomic.into_iter().take(need) {
            tx.execute(
                &format!("INSERT INTO {s_strand}.index_atomic (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) VALUES ($1, $2, 1, $3, $4, $4, $5)"),
                &[&nl, &ep_prev_i64, &wk, &dummy, &sm],
            )
            .await
            .unwrap();
        }
        tx.execute(
            &format!("INSERT INTO {s_strand}.memory_erasure_outbox (seq, instance_id, epoch, created_at, wrapped_key, sealed_notice, sealed_mirror) VALUES (1, 'inst-strand', 5, 1000, $1, $1, $1)"),
            &[&dummy],
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        Ok::<(), StoreError>(())
    })
    .expect("insert 256-row final batch + stranded epoch-5 outbox row");
    // 1. Non-singleton `[ep_after_maint, next_ep]` drains `ep_after_maint` to singleton `[next_ep]`
    //    and MUST terminate with `Corrupt` (NEVER loop forever!).
    let loop_err = overdue_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("stranded row on non-live epoch must fail closed instead of looping forever");
    assert!(
        matches!(loop_err.error, StoreError::Corrupt(ref m) if m.contains("stranded row")),
        "expected Corrupt citing stranded row, got {:?}",
        loop_err.error
    );
    assert_eq!(loop_err.partial.live_epochs, vec![next_ep]);
    assert!(!loop_err.partial.completed);
    assert!(loop_err.partial.remaining_rows.is_some_and(|r| r >= 1));

    // 2. Repeating on the now-singleton `[next_ep]` head with no destruction due MUST still fail
    //    closed with `Corrupt` (NEVER return `Ok` with `completed = false`!).
    let singleton_err = overdue_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("singleton head with stranded row and no due destruction must fail closed");
    assert!(
        matches!(singleton_err.error, StoreError::Corrupt(ref m) if m.contains("stranded row")),
        "expected Corrupt on singleton stranded row, got {:?}",
        singleton_err.error
    );
    assert!(!singleton_err.partial.completed);
    assert!(singleton_err.partial.remaining_rows.is_some_and(|r| r >= 1));

    // 3. Explicit destruction targeting epoch 5 still preserves `EpochInUse { epoch: 5, rows: 1 }`.
    let explicit_in_use = overdue_admin
        .rekey_on_demand(false, 30, Some(now_ts + 1_000))
        .expect("explicit destruction on stranded epoch 5 returns outcome carrying epochs_in_use");
    assert_eq!(explicit_in_use.epochs_in_use, vec![(5, 1)]);
    assert!(!explicit_in_use.completed);
    assert!(!explicit_in_use.destruction_completed);
    assert!(explicit_in_use.remaining_rows.is_some_and(|r| r >= 1));
}

#[cfg(unix)]
#[test]
fn pr1_review_regressions_staggered_period_deadline_retire_pending_create_and_state_size_cleanup() {
    use std::os::unix::fs::PermissionsExt;
    use umbel_store::StoreAdmin;

    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    // 1. Staggered spaces sharing a 24h period bucket must both rotate when the shared bucket
    //    ends (Astra Blocker #1), so the later space cannot keep the period key alive 23h past
    //    the earlier space's recovery window.
    let bucket_start: i64 = 20_000 * 86_400_000; // exact UTC midnight boundary
    let clock = Arc::new(umbel_store_postgres::TestClock::new(bucket_start + 60_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        clock.clone() as Arc<dyn umbel_store_postgres::PgClock>,
        0,
    ));
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks.clone())
            .expect("open keyring")
            .with_clock(clock.clone()),
    );
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema_a = test_schema("stagger_a");
    let schema_b = test_schema("stagger_b");
    migrate_space(
        &content_admin,
        &schema_a,
        content_cluster.runtime().user(),
        "st-stagger-a",
    )
    .expect("migrate A");
    migrate_space(
        &content_admin,
        &schema_b,
        content_cluster.runtime().user(),
        "st-stagger-b",
    )
    .expect("migrate B");

    let admin_a = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema_a.clone(),
        24,
    )
    .with_clock(clock.clone());
    let admin_b = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "beta",
        schema_b.clone(),
        24,
    )
    .with_clock(clock.clone());

    admin_a.initialize_epoch().expect("init A at 00:01");
    clock.advance_hours(23); // now 23:01 in the SAME 24h bucket
    admin_b.initialize_epoch().expect("init B at 23:01");

    let ep_a = pg_kr
        .list_epochs("main", schema_a.as_str())
        .expect("list A");
    let ep_b = pg_kr
        .list_epochs("main", schema_b.as_str())
        .expect("list B");
    assert_eq!(
        ep_a[0].period_id, ep_b[0].period_id,
        "spaces initialized in same 24h bucket share a period key"
    );

    // Advance 1 hour to 00:01 next day (24h after A, only 1h after B, past the shared bucket end).
    clock.advance_hours(1);
    let maint_a = admin_a
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("maint A at bucket end");
    let maint_b = admin_b
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect("maint B at bucket end");
    assert_eq!(maint_a.started_epoch, Some(2));
    assert_eq!(
        maint_b.started_epoch,
        Some(2),
        "space B sharing the ended period bucket must also rotate at the common deadline"
    );

    // 2. Space retirement on `FilesKeyring` must wipe `PendingCreate` epoch key files too
    //    (Astra Blocker #6).
    let kr_dir = tempfile::tempdir().expect("files keyring dir");
    let files_kr = Arc::new(
        umbel_store_postgres::FilesKeyring::open_with_clock(kr_dir.path(), clock.clone())
            .expect("open files keyring"),
    );
    let f_keyring = Arc::new(Keyring::new(files_kr.clone() as Arc<dyn KeyringBackend>));
    let schema_ret = test_schema("retire_pending_create");
    migrate_space(
        &content_admin,
        &schema_ret,
        content_cluster.runtime().user(),
        "st-ret-pending",
    )
    .expect("migrate retire space");
    let ret_key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&f_keyring),
        "main",
        "gamma",
        schema_ret.clone(),
        24,
    )
    .with_clock(clock.clone());
    ret_key_admin.initialize_epoch().expect("init retire space");

    // Seed a crashed `PendingCreate` epoch-2 file on disk + in `state.json`.
    let ep2_path = kr_dir
        .path()
        .join(format!("epochs/main/{}/epoch-2.key", schema_ret.as_str()));
    std::fs::write(&ep2_path, [0x77u8; 32]).expect("write pending epoch-2.key");
    std::fs::set_permissions(&ep2_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    let state_path = kr_dir.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read")).expect("parse");
    let ep2_key = format!("main/{}/2", schema_ret.as_str());
    st["epochs"][&ep2_key] = serde_json::json!({
        "backendId": "main",
        "schemaName": schema_ret.as_str(),
        "epoch": 2,
        "periodId": 999,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    std::fs::write(&state_path, serde_json::to_vec_pretty(&st).expect("ser")).expect("write");
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let space_ctx = umbel_store_postgres::PgSpaceContext::new(
        content_pool.clone(),
        Arc::clone(&f_keyring),
        "main",
        "gamma",
        schema_ret.clone(),
        24,
    );
    let space_admin = umbel_store_postgres::PgSpaceAdmin::new(space_ctx);
    space_admin
        .retire(umbel_store::admin::RetiredMark {
            move_id: "mv-pending-create".to_owned(),
            target_backend: "embedded".to_owned(),
            retired_at: "2026-12-02T00:00:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire space");
    assert!(
        !ep2_path.exists(),
        "retire must wipe and unlink PendingCreate epoch key files from disk"
    );
    let st_after: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read")).expect("parse");
    assert!(
        st_after["epochs"].get(&ep2_key).is_none(),
        "retire must remove PendingCreate record from state.json"
    );

    // 3. Maintenance must destroy expired retired epochs BEFORE attempting a due allocation that
    //    would otherwise fail with `TooLarge` at `MAX_STATE_JSON_BYTES` (Astra Blocker #9).
    let kr_dir_big = tempfile::tempdir().expect("files keyring dir big");
    let big_clock = Arc::new(umbel_store_postgres::TestClock::new(
        bucket_start + 60 * 86_400_000,
    ));
    let files_kr_big = Arc::new(
        umbel_store_postgres::FilesKeyring::open_with_clock(kr_dir_big.path(), big_clock.clone())
            .expect("open big files keyring"),
    );
    let big_keyring = Arc::new(Keyring::new(files_kr_big.clone() as Arc<dyn KeyringBackend>));
    let schema_big = test_schema("state_limit_cleanup");
    migrate_space(
        &content_admin,
        &schema_big,
        content_cluster.runtime().user(),
        "st-big",
    )
    .expect("migrate big space");
    let big_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&big_keyring),
        "main",
        "delta",
        schema_big.clone(),
        24,
    )
    .with_clock(big_clock.clone());
    big_admin.initialize_epoch().expect("init big");
    big_admin.begin_epoch_now().expect("begin epoch 2");
    big_admin.rotate_step(64).expect("retire epoch 1");

    // Seed retired expired epochs 100.. so `state.json` sits right under 16 MiB (so adding one
    // more epoch record exceeds `MAX_STATE_JSON_BYTES`, while destroying expired epoch 1 frees
    // room for the new allocation!).
    let big_state_path = kr_dir_big.path().join("state.json");
    let mut big_st: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&big_state_path).expect("read big state"))
            .expect("parse big state");
    let old_retired_at = bucket_start; // 60 days old (> 30d recovery window)
    content_cluster
        .run_sql_socket(
            content_cluster.superuser(),
            content_cluster.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET retired_at = {old_retired_at} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema_big.as_str()
            ),
        )
        .expect("align umbel_meta.epochs.retired_at");
    big_st["epochs"][format!("main/{}/1", schema_big.as_str())]["retiredAt"] =
        serde_json::json!(old_retired_at);
    big_st["epochs"][format!("main/{}/2", schema_big.as_str())]["createdAt"] =
        serde_json::json!(old_retired_at);
    big_st["epochs"][format!("main/{}/2", schema_big.as_str())]["switchedAt"] =
        serde_json::json!(old_retired_at);
    let pad_entry = |s: &str, idx: u64| {
        serde_json::json!({
            "backendId": "pad", "schemaName": s, "epoch": idx, "periodId": 1,
            "state": "retired", "createdAt": old_retired_at,
            "switchedAt": old_retired_at, "retiredAt": old_retired_at
        })
    };
    let pad_schema = "us_pad_schema_for_size_boundary_test_padding";
    let mut pad_idx = 10_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    let target_max = max_bytes - 80;
    loop {
        let cur_len = serde_json::to_vec_pretty(&big_st).expect("ser").len();
        if cur_len + 360 >= target_max {
            break;
        }
        let batch = ((target_max - cur_len) / 400).clamp(1, 500) as u64;
        let epochs_obj = big_st["epochs"].as_object_mut().expect("epochs obj");
        for _ in 0..batch {
            epochs_obj.insert(
                format!("pad/{pad_schema}/{pad_idx}"),
                pad_entry(pad_schema, pad_idx),
            );
            pad_idx += 1;
        }
    }
    let cur_len = serde_json::to_vec_pretty(&big_st)
        .expect("ser pre-tune")
        .len();
    if cur_len + 260 < target_max {
        let extra = (target_max - cur_len).saturating_sub(260) / 2;
        let tune_schema = format!("us_tune_{}", "x".repeat(extra));
        big_st["epochs"]
            .as_object_mut()
            .expect("epochs obj")
            .insert(
                format!("pad/{tune_schema}/{pad_idx}"),
                pad_entry(&tune_schema, pad_idx),
            );
    }
    let big_bytes = serde_json::to_vec_pretty(&big_st).expect("ser final");
    assert!(
        big_bytes.len() <= max_bytes - 40 && big_bytes.len() >= max_bytes - 220,
        "test setup must sit just below MAX_STATE_JSON_BYTES, got {} (limit {max_bytes})",
        big_bytes.len()
    );
    std::fs::write(&big_state_path, &big_bytes).expect("write big state");
    std::fs::set_permissions(&big_state_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod big state");

    // Advance past rotate_hours so epoch 3 is due AND epoch 1 is expired.
    big_clock.advance_days(2);
    let big_maint = big_admin
        .try_run_maintenance_cycle(30, 16, std::time::Duration::ZERO, None)
        .expect(
            "maintenance must destroy expired epoch 1 first to free state.json space for epoch 3",
        );
    assert!(
        big_maint.destroyed_epochs.contains(&1),
        "expired epoch 1 must be destroyed: {big_maint:?}"
    );
    assert_eq!(
        big_maint.started_epoch,
        Some(3),
        "after destroying expired epoch 1, due allocation for epoch 3 must succeed"
    );
}
