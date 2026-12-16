//! KeyService (`pkcs11` via SoftHSM and `test` under `testkit`), `PostgresKeyring`,
//! `FilesKeyring`, `pg_control_system()` separation, 30-second generation reload + eviction,
//! root-key rotation and period-key destruction tests (phase 6 specification, section 4.7;
//! D138, D149).

use std::sync::Arc;
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store_postgres::{
    ATTEST_KEY, EpochState, FilesKeyring, KEYRING_SCHEMA, KEYRING_SCHEMA_VERSION, KeyService,
    KeyServiceError, KeyServiceKind, KeyState, Keyring, KeyringBackend, KeyringKind,
    MigrationStatus, NAMING_KEY, PostgresKeyring, STATE_LOOKUP_KEY, TestKeyService,
    check_keyring_separation, host_key_name, migrate_keyring,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, run_with_isolated_softhsm, test_schema};

#[test]
fn pkcs11_softhsm_lifecycle_wrap_unwrap_non_extractable_and_destroy() {
    run_with_isolated_softhsm(
        "keyring::pkcs11_softhsm_lifecycle_wrap_unwrap_non_extractable_and_destroy",
        |svc| {
            let desc = svc.descriptor();
            assert_eq!(desc.kind, KeyServiceKind::Pkcs11);
            assert!(
                desc.is_software_token,
                "SoftHSM must be flagged as a software token for doctor keyring.key_service: {desc:?}"
            );
            assert_eq!(desc.deletion_delay_days, 0);

            // Create non-extractable AES-256 key, wrap and unwrap 32-byte secret with AAD.
            let handle = svc.create("umbel-test-period-1").expect("create key");
            assert_eq!(svc.state(&handle).expect("state"), KeyState::Active);

            // Duplicate label is refused.
            assert!(matches!(
                svc.create("umbel-test-period-1"),
                Err(KeyServiceError::Invalid(_))
            ));

            let secret = [0xA5u8; 32];
            let aad = b"umbel-keyring-epoch/1:main:us_abc:1:1";
            let wrapped = svc.wrap(&handle, &secret, aad).expect("wrap");
            assert_eq!(wrapped.len(), 1 + 12 + 32 + 16);
            assert!(!wrapped.windows(8).any(|w| w == &secret[..8]));

            let unwrapped = svc.unwrap(&handle, &wrapped, aad).expect("unwrap");
            assert_eq!(&*unwrapped, &secret);

            let fmt_unwrap = |r: &Result<zeroize::Zeroizing<[u8; 32]>, KeyServiceError>| match r {
                Ok(v) => format!("Ok(<redacted>, matches_secret={})", **v == secret),
                Err(e) => format!("Err({e:?})"),
            };

            // Wrong AAD fails closed.
            let wrong_aad_res = svc.unwrap(&handle, &wrapped, b"wrong-aad");
            assert!(
                matches!(wrong_aad_res, Err(KeyServiceError::CryptoFailed(_))),
                "expected CryptoFailed for wrong AAD, got: {}",
                fmt_unwrap(&wrong_aad_res)
            );

            // Flipped ciphertext bit fails closed.
            let mut tampered = wrapped.clone();
            let last = tampered.len() - 1;
            tampered[last] ^= 0x01;
            let tampered_res = svc.unwrap(&handle, &tampered, aad);
            assert!(
                matches!(tampered_res, Err(KeyServiceError::CryptoFailed(_))),
                "expected CryptoFailed for tampered ciphertext, got: {}",
                fmt_unwrap(&tampered_res)
            );

            // Extractable key is refused on state, wrap and unwrap (section 4.7).
            let extractable = svc
                .create_extractable_key_for_test("umbel-test-extractable")
                .expect("create extractable key fixture");
            assert!(matches!(
                svc.state(&extractable),
                Err(KeyServiceError::ExtractableKey(_))
            ));
            assert!(matches!(
                svc.wrap(&extractable, &secret, aad),
                Err(KeyServiceError::ExtractableKey(_))
            ));
            assert!(matches!(
                svc.unwrap(&extractable, &wrapped, aad),
                Err(KeyServiceError::ExtractableKey(_))
            ));

            // Destroy via C_DestroyObject: unwrap and state report destroyed; destroy is idempotent.
            let destroyed = svc.destroy(&handle).expect("destroy key");
            assert_eq!(destroyed.state, KeyState::Destroyed);
            assert_eq!(
                svc.state(&handle).expect("state after destroy"),
                KeyState::Destroyed
            );
            assert!(matches!(
                svc.unwrap(&handle, &wrapped, aad),
                Err(KeyServiceError::KeyDestroyed(_))
            ));
            assert_eq!(
                svc.destroy(&handle).expect("idempotent destroy").state,
                KeyState::Destroyed
            );
        },
    );
}

#[test]
fn postgres_keyring_separation_enforced_under_runtime_role() {
    let content_cluster = PgCluster::start().expect("start content cluster");
    let keyring_cluster = PgCluster::start().expect("start keyring cluster");
    let (content_pool, _content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    // Same cluster passed for both content and keyring must fail closed.
    let same_err = check_keyring_separation(&content_pool, &content_pool)
        .expect_err("same cluster must be refused");
    assert!(
        matches!(same_err, StoreError::Invalid(ref msg) if msg.contains("system_identifier")),
        "unexpected same-cluster error: {same_err}"
    );

    // Distinct clusters pass under the runtime role.
    let report = check_keyring_separation(&content_pool, &keyring_pool)
        .expect("separate clusters must pass");
    assert_ne!(report.content_system_id, report.keyring_system_id);

    // Revoking pg_control_system() from the runtime role must fail closed and name the grant.
    let runtime_user = keyring_cluster.runtime().user().to_owned();
    keyring_cluster
        .run_sql_tcp(
            keyring_cluster.superuser(),
            &format!(
                "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC, \"{runtime_user}\""
            ),
        )
        .expect("revoke pg_control_system");
    let revoked_err = check_keyring_separation(&content_pool, &keyring_pool)
        .expect_err("revoked pg_control_system must fail closed");
    assert!(
        matches!(
            revoked_err,
            StoreError::Invalid(ref msg) if msg.contains("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system()")
        ),
        "expected grant hint in error, got: {revoked_err}"
    );

    // Restoring EXECUTE makes the check pass again.
    keyring_cluster
        .run_sql_tcp(
            keyring_cluster.superuser(),
            &format!(
                "GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{runtime_user}\""
            ),
        )
        .expect("restore pg_control_system");
    let _ = keyring_admin;
    check_keyring_separation(&content_pool, &keyring_pool)
        .expect("separation passes after restoring execute grant");
}

#[test]
fn postgres_keyring_with_softhsm_root_rotation_generation_eviction_and_period_destruction() {
    run_with_isolated_softhsm(
        "keyring::postgres_keyring_with_softhsm_root_rotation_generation_eviction_and_period_destruction",
        |pkcs11_svc| {
            let ks: Arc<dyn KeyService> = Arc::new(pkcs11_svc);
            let content_cluster = PgCluster::start().expect("content cluster");
            let keyring_cluster = PgCluster::start().expect("keyring cluster");
            let (content_pool, _content_admin) = open_runtime_and_admin(&content_cluster);
            let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

            // Admin-only idempotent keyring migration.
            let m1 = migrate_keyring(&keyring_admin, keyring_cluster.runtime().user())
                .expect("migrate keyring");
            assert_eq!(m1.schema, KEYRING_SCHEMA);
            assert_eq!(m1.version, KEYRING_SCHEMA_VERSION);
            assert_eq!(m1.status, MigrationStatus::Created);
            let m2 = migrate_keyring(&keyring_admin, keyring_cluster.runtime().user())
                .expect("idempotent migrate keyring");
            assert_eq!(m2.status, MigrationStatus::UpToDate);

            // Undeclared RLS mode sees 0 rows in umbel_keyring.schema_version.
            let runtime_pool_clone = keyring_pool.inner().clone();
            let undeclared_count: i64 = keyring_pool
                .runtime()
                .block_on(async move {
                    let client = runtime_pool_clone.get().await.unwrap();
                    let row = client
                        .query_one(
                            "SELECT pg_catalog.count(*) FROM umbel_keyring.schema_version",
                            &[],
                        )
                        .await
                        .unwrap();
                    Ok(row.get(0))
                })
                .expect("undeclared query");
            assert_eq!(
                undeclared_count, 0,
                "forced RLS must hide rows when mode is unset"
            );

            let pg_kr = Arc::new(
                PostgresKeyring::open_verified(
                    &content_pool,
                    keyring_pool.clone(),
                    Arc::clone(&ks),
                )
                .expect("open verified PostgresKeyring"),
            );

            // Simulate two Umbel server instances sharing one keyring cluster. Both intervals are
            // long enough that the idle reaper never empties a cache during the test (#4137): B
            // checks eviction on a generation change, which it forces, and A's own eviction on
            // destroy would pass vacuously if the reaper had emptied it first.
            let inst_a = Keyring::with_reload_interval(
                Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>,
                Duration::from_secs(600),
            );
            let inst_b = Keyring::with_reload_interval(
                Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>,
                Duration::from_secs(600),
            );

            let schema = test_schema("alpha");
            let ek1 = inst_a
                .ensure_epoch_key("main", schema.as_str(), 1, 1)
                .expect("create epoch 1 under period 1");
            pg_kr
                .mark_epoch_current("main", schema.as_str(), 1)
                .expect("mark epoch 1 current");
            let ek2 = inst_a
                .ensure_epoch_key("main", schema.as_str(), 2, 2)
                .expect("create epoch 2 under period 2");
            pg_kr
                .mark_epoch_current("main", schema.as_str(), 2)
                .expect("mark epoch 2 current");
            pg_kr
                .mark_epoch_retired("main", schema.as_str(), 1)
                .expect("mark epoch 1 retired");

            let meta = pg_kr
                .list_epochs("main", schema.as_str())
                .expect("list epochs");
            assert_eq!(meta.len(), 2);
            assert_eq!(meta[0].state, EpochState::Retired);
            assert_eq!(meta[1].state, EpochState::Current);

            // Both instances cache epoch 1 and epoch 2.
            assert_eq!(
                inst_b
                    .epoch_key("main", schema.as_str(), 1)
                    .expect("inst_b load epoch 1")
                    .as_bytes(),
                ek1.as_bytes()
            );
            assert_eq!(
                inst_b
                    .epoch_key("main", schema.as_str(), 2)
                    .expect("inst_b load epoch 2")
                    .as_bytes(),
                ek2.as_bytes()
            );
            assert!(inst_b.has_cached_epoch("main", schema.as_str(), 1));
            assert!(inst_b.has_cached_epoch("main", schema.as_str(), 2));

            // Capture an "old keyring backup copy" of epoch 1's wrapped bytes and period 1 handle
            // before destruction (proving section 4.7: destroying the period key renders every old
            // keyring copy unopenable).
            let (p1_handle, p1_state_before) = pg_kr
                .period_key_handle("main", 1)
                .expect("period 1 lookup")
                .expect("period 1 exists");
            assert_eq!(p1_state_before, "active");
            let pool_for_dump = keyring_pool.inner().clone();
            let schema_str = schema.as_str().to_owned();
            let dumped_wrapped_ek1: Vec<u8> = keyring_pool
                .runtime()
                .block_on(async move {
                    let mut client = pool_for_dump.get().await.unwrap();
                    let tx = umbel_store_postgres::begin_read_tx(
                        &mut client,
                        &umbel_store_postgres::TxAccess::Admin,
                        false,
                    )
                    .await?;
                    let row = tx
                        .query_one(
                            "SELECT wrapped_key FROM umbel_keyring.epoch_keys \
                             WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 1",
                            &[&schema_str],
                        )
                        .await
                        .unwrap();
                    tx.commit().await.unwrap();
                    Ok(row.get(0))
                })
                .expect("dump wrapped epoch 1");

            // Destroy epoch 1 via instance A -> period 1 has 0 remaining epochs, so SoftHSM
            // destroys period 1's key via C_DestroyObject.
            let gen_before = inst_a.cached_generation();
            let gen_after = inst_a
                .destroy_epoch_key("main", schema.as_str(), 1)
                .expect("destroy epoch 1");
            assert!(gen_after > gen_before);
            assert!(!inst_a.has_cached_epoch("main", schema.as_str(), 1));

            let (_, p1_state_after) = pg_kr
                .period_key_handle("main", 1)
                .expect("period 1 after destroy")
                .expect("period 1 row kept with destroyed state");
            assert_eq!(p1_state_after, "destroyed");
            assert_eq!(
                ks.state(&p1_handle).expect("SoftHSM state of period 1"),
                KeyState::Destroyed
            );

            // The old keyring backup copy cannot unwrap against SoftHSM once period 1 is destroyed.
            let backup_aad = umbel_store::canonical_json(&serde_json::json!([
                "umbel-keyring-epoch/1",
                "main",
                schema.as_str(),
                1u64,
                1u64,
            ]))
            .into_bytes();
            assert!(matches!(
                ks.unwrap(&p1_handle, &dumped_wrapped_ek1, &backup_aad),
                Err(KeyServiceError::KeyDestroyed(_))
            ));

            // Instance B's next generation check sees the bump, evicts & zeroizes epoch 1, and
            // keeps epoch 2; its next lookup of epoch 1 returns EpochMissing.
            assert!(inst_b.has_cached_epoch("main", schema.as_str(), 1));
            inst_b
                .force_refresh()
                .expect("refresh after epoch 1 destroy");
            assert!(!inst_b.has_cached_epoch("main", schema.as_str(), 1));
            assert!(inst_b.has_cached_epoch("main", schema.as_str(), 2));
            assert!(matches!(
                inst_b.epoch_key("main", schema.as_str(), 1),
                Err(StoreError::EpochMissing { epoch: 1 })
            ));
            assert!(!inst_b.has_cached_epoch("main", schema.as_str(), 1));
            assert_eq!(
                inst_b
                    .epoch_key("main", schema.as_str(), 2)
                    .expect("epoch 2 still readable")
                    .as_bytes(),
                ek2.as_bytes()
            );

            // Root-key rotation under keyring admin role preserves all long-lived keys and
            // destroys the old root key in SoftHSM.
            let naming_before = inst_a.long_lived_key(NAMING_KEY).expect("naming key");
            let attest_before = inst_a.long_lived_key(ATTEST_KEY).expect("attest key");
            let state_before = inst_a
                .long_lived_key(STATE_LOOKUP_KEY)
                .expect("state lookup key");
            let host_before = inst_a
                .long_lived_key(&host_key_name("cursor"))
                .expect("host cursor key");

            let (new_root, old_root) = pg_kr
                .rotate_root_key(&keyring_admin)
                .expect("rotate root key");
            assert_ne!(new_root, old_root);
            assert_eq!(
                ks.state(&old_root).expect("old root state"),
                KeyState::Destroyed
            );
            assert_eq!(
                ks.state(&new_root).expect("new root state"),
                KeyState::Active
            );

            // Force refresh on instance B and verify every long-lived key unwraps identically.
            inst_b.force_refresh().expect("refresh after root rotate");
            assert_eq!(*inst_b.long_lived_key(NAMING_KEY).unwrap(), *naming_before);
            assert_eq!(*inst_b.long_lived_key(ATTEST_KEY).unwrap(), *attest_before);
            assert_eq!(
                *inst_b.long_lived_key(STATE_LOOKUP_KEY).unwrap(),
                *state_before
            );
            assert_eq!(
                *inst_b.long_lived_key(&host_key_name("cursor")).unwrap(),
                *host_before
            );

            // Record backup verification timestamp.
            pg_kr
                .record_backup_verified(1_795_946_400_000)
                .expect("record backup verified");
            let root_info = pg_kr.root_key_info().expect("root key info");
            assert_eq!(root_info.handle.as_ref(), Some(&new_root));
            assert_eq!(root_info.last_verified_at_ms, Some(1_795_946_400_000));

            // Database-enforced admin-only root rotation: runtime credentials disguised as an
            // admin connection MUST be refused by PostgreSQL (42501 permission denied).
            let runtime_as_admin = umbel_store_postgres::PgAdminConnection::connect_with(
                umbel_store_postgres::PgConnectConfig::admin(
                    umbel_store_postgres::PgEndpoint::Tcp {
                        host: keyring_cluster.host().to_owned(),
                        port: keyring_cluster.port(),
                    },
                    keyring_cluster.database(),
                    umbel_store_postgres::PgRoleCredentials::with_password(
                        keyring_cluster.runtime().user(),
                        keyring_cluster.runtime().password(),
                    ),
                )
                .with_ca_file(keyring_cluster.tls().ca_file()),
                Arc::clone(keyring_pool.runtime()),
            )
            .expect("connect runtime creds");
            let denied = pg_kr
                .rotate_root_key(&runtime_as_admin)
                .expect_err("runtime role must be refused root rotation by PostgreSQL");
            assert!(
                matches!(denied, StoreError::Invalid(_) | StoreError::Io(_)),
                "unexpected runtime root-rotation error: {denied:?}"
            );

            // Durable old-root destruction resume: insert a pending root destruction (simulating
            // a crash between commit and `ks.destroy(old_root)`) and prove
            // `resume_pending_destructions` destroys it in SoftHSM and records `destroyed_at`.
            let stray_root = ks
                .create("umbel-root-crash-sim")
                .expect("create stray root");
            assert_eq!(ks.state(&stray_root).unwrap(), KeyState::Active);
            let stray_str = stray_root.as_str().to_owned();
            keyring_cluster
                .run_sql_tcp(
                    keyring_cluster.admin(),
                    &format!(
                        "SET umbel.mode = 'admin'; \
                         INSERT INTO umbel_keyring.pending_key_destructions \
                         (key_handle, kind, created_at) VALUES ('{stray_str}', 'root', 1000)"
                    ),
                )
                .expect("seed pending root destruction");
            let resumed = pg_kr
                .resume_pending_destructions()
                .expect("resume pending root destruction");
            assert_eq!(resumed, 1);
            assert_eq!(ks.state(&stray_root).unwrap(), KeyState::Destroyed);

            // The reference check and the destruction hold the keyring root lock (#3938): while
            // another session holds it, as a root rotation or a long-lived key write does until it
            // commits, a pending root destruction waits instead of destroying the key.
            let held_root = ks
                .create("umbel-root-crash-sim2")
                .expect("create second stray root");
            let held_str = held_root.as_str().to_owned();
            keyring_cluster
                .run_sql_tcp(
                    keyring_cluster.admin(),
                    &format!(
                        "SET umbel.mode = 'admin'; \
                         INSERT INTO umbel_keyring.pending_key_destructions \
                         (key_handle, kind, created_at) VALUES ('{held_str}', 'root', 1000)"
                    ),
                )
                .expect("seed second pending root destruction");
            let (rk1, rk2) = umbel_store_postgres::advisory_lock_key(
                umbel_store_postgres::AdvisoryNamespace::Migration,
                "umbel_keyring:root",
            );
            let holder = keyring_pool
                .connect_dedicated()
                .expect("dedicated root lock holder");
            holder
                .with_client(move |cm| async move {
                    let c = cm.lock().await;
                    c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&rk1, &rk2])
                        .await
                        .expect("lock keyring root");
                    Ok(())
                })
                .expect("hold keyring root lock");
            let resuming = {
                let pg_kr = Arc::clone(&pg_kr);
                std::thread::spawn(move || pg_kr.resume_pending_destructions())
            };
            // Wait until the resume is observed waiting on the root lock, then hold a while.
            let waiters = || -> i64 {
                let inner = keyring_pool.inner().clone();
                keyring_pool
                    .runtime()
                    .block_on(async move {
                        let client = inner.get().await.unwrap();
                        let row = client
                            .query_one(
                                "SELECT pg_catalog.count(*) FROM pg_catalog.pg_locks \
                                 WHERE locktype = 'advisory' AND NOT granted",
                                &[],
                            )
                            .await
                            .unwrap();
                        Ok(row.get(0))
                    })
                    .expect("count lock waiters")
            };
            let started = std::time::Instant::now();
            while waiters() == 0 {
                assert!(
                    started.elapsed() < Duration::from_secs(20),
                    "the resume never waited on the root lock"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            std::thread::sleep(Duration::from_millis(200));
            assert_eq!(
                ks.state(&held_root).unwrap(),
                KeyState::Active,
                "a root destruction must wait for the keyring root lock"
            );
            drop(holder);
            let resumed = resuming
                .join()
                .expect("resume thread")
                .expect("resume after the lock is released");
            assert_eq!(resumed, 1);
            assert_eq!(ks.state(&held_root).unwrap(), KeyState::Destroyed);

            let horizon = inst_a.erasure_horizon(24, 30);
            assert_eq!(horizon.keyring_kind, KeyringKind::Postgres);
            assert!(!horizon.unbounded_file_copies);
            assert_eq!(horizon.key_service_delay_days, Some(0));
            assert!(horizon.to_string().contains("key-service deletion delay"));
        },
    );
}

#[test]
fn files_keyring_lifecycle_permissions_and_symlink_refusal() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("keyring");
    let files = Arc::new(FilesKeyring::open(&root).expect("open files keyring"));
    let kr = Keyring::with_reload_interval(
        Arc::clone(&files) as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    );

    let ek1 = kr
        .ensure_epoch_key("main", "us_test", 1, 1)
        .expect("epoch 1");
    files
        .mark_epoch_current("main", "us_test", 1)
        .expect("current");
    let ek2 = kr
        .ensure_epoch_key("main", "us_test", 2, 2)
        .expect("epoch 2");
    files
        .mark_epoch_current("main", "us_test", 2)
        .expect("current 2");
    files
        .mark_epoch_retired("main", "us_test", 1)
        .expect("retire 1");

    let naming = kr.long_lived_key(NAMING_KEY).expect("naming");
    assert_eq!(
        *files.load_long_lived(NAMING_KEY).expect("load").unwrap(),
        *naming
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = std::fs::metadata(&root).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "keyring dir must be 0700");
        let key_file = root.join("epochs/main/us_test/epoch-1.key");
        let file_mode = std::fs::metadata(&key_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600, "epoch key file must be 0600");
    }

    kr.destroy_epoch_key("main", "us_test", 1)
        .expect("destroy epoch 1");
    assert!(matches!(
        kr.epoch_key("main", "us_test", 1),
        Err(StoreError::EpochMissing { epoch: 1 })
    ));
    assert_eq!(
        kr.epoch_key("main", "us_test", 2).unwrap().as_bytes(),
        ek2.as_bytes()
    );
    let _ = ek1;

    let horizon = kr.erasure_horizon(24, 30);
    assert_eq!(horizon.keyring_kind, KeyringKind::Files);
    assert!(horizon.unbounded_file_copies);
    assert!(horizon.to_string().contains("unbounded"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let link = dir.path().join("link-keyring");
        std::os::unix::fs::symlink(&root, &link).expect("create symlink");
        assert!(matches!(
            FilesKeyring::open(&link),
            Err(StoreError::Invalid(_))
        ));

        // Intermediate symlink inside `epochs/` must be refused.
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let intermediate = root.join("epochs").join("evil-backend");
        std::os::unix::fs::symlink(&outside, &intermediate).expect("intermediate symlink");
        assert!(matches!(
            files.ensure_epoch_key("evil-backend", "us_test", 1, 1),
            Err(StoreError::Invalid(_))
        ));

        // Overly permissive key file (0644) must be refused on read.
        let key2 = root.join("epochs/main/us_test/epoch-2.key");
        std::fs::set_permissions(&key2, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            files.load_epoch_key("main", "us_test", 2),
            Err(StoreError::Invalid(_))
        ));
        std::fs::set_permissions(&key2, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    // Recorded epoch whose key file was removed must fail closed with EpochMissing (never regenerate).
    let key2_path = root.join("epochs/main/us_test/epoch-2.key");
    std::fs::remove_file(&key2_path).expect("remove epoch-2 key file");
    assert!(matches!(
        files.ensure_epoch_key("main", "us_test", 2, 2),
        Err(StoreError::EpochMissing { epoch: 2 })
    ));

    // Orphan key file without a state.json entry must fail closed with Corrupt (never overwrite).
    let orphan_path = root.join("epochs/main/us_test/epoch-9.key");
    std::fs::write(&orphan_path, [0x77u8; 32]).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&orphan_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert!(matches!(
        files.ensure_epoch_key("main", "us_test", 9, 9),
        Err(StoreError::Corrupt(_))
    ));

    // Bijective filename encoding: names that differ only in `:` vs `_` must never alias.
    let k_alias_1 = files
        .get_or_create_long_lived("host:a:_b")
        .expect("alias 1");
    let k_alias_2 = files
        .get_or_create_long_lived("host:a_:b")
        .expect("alias 2");
    assert_ne!(
        *k_alias_1, *k_alias_2,
        "distinct long-lived key names must never map to the same file"
    );

    // Two independent `FilesKeyring` handles racing on the same long-lived key must agree on the
    // exact same 32 bytes (cross-process lock + create-once hard_link).
    let root_a = root.clone();
    let root_b = root.clone();
    let h1 = std::thread::spawn(move || {
        let f = FilesKeyring::open(&root_a).expect("open A");
        f.get_or_create_long_lived(&host_key_name("raced"))
            .expect("A")
    });
    let h2 = std::thread::spawn(move || {
        let f = FilesKeyring::open(&root_b).expect("open B");
        f.get_or_create_long_lived(&host_key_name("raced"))
            .expect("B")
    });
    assert_eq!(*h1.join().unwrap(), *h2.join().unwrap());

    // Crash recovery for `FilesKeyring` durable intent markers (`pending_create` & `destroying`):
    // 1. Simulate a crash after `create_once_0600` published `epoch-11.key` while `state.json`
    //    still records `pending_create` -> `ensure_epoch_key` must resume cleanly with the exact
    //    same bytes on disk.
    let key11_bytes = [0x42u8; 32];
    let key11_path = root.join("epochs/main/us_test/epoch-11.key");
    std::fs::write(&key11_path, key11_bytes).expect("write pending_create key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&key11_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let state_path = root.join("state.json");
    let mut state_val: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    state_val["epochs"]["main/us_test/11"] = serde_json::json!({
        "backendId": "main",
        "schemaName": "us_test",
        "epoch": 11,
        "periodId": 11,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    std::fs::write(&state_path, serde_json::to_vec_pretty(&state_val).unwrap()).unwrap();
    let resumed_11 = files
        .ensure_epoch_key("main", "us_test", 11, 11)
        .expect("pending_create must resume cleanly");
    assert_eq!(resumed_11.as_bytes(), &key11_bytes);

    // 2. Simulate a crash after `state.json` recorded `destroying` and before `unlink`:
    //    `load_epoch_key` must fail closed with `EpochMissing`, and `resume_pending_destructions`
    //    must wipe + unlink the file and remove the marker.
    let mut state_val2: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    state_val2["epochs"]["main/us_test/11"]["state"] = serde_json::json!("destroying");
    std::fs::write(&state_path, serde_json::to_vec_pretty(&state_val2).unwrap()).unwrap();
    assert!(matches!(
        files.load_epoch_key("main", "us_test", 11),
        Err(StoreError::EpochMissing { epoch: 11 })
    ));
    assert!(key11_path.exists(), "file still on disk before recovery");
    assert_eq!(
        files
            .resume_pending_destructions()
            .expect("resume pending file destructions"),
        1
    );
    assert!(
        !key11_path.exists(),
        "resume_pending_destructions must unlink the key file"
    );

    // 3. Ancestor symlink refusal & retained root-dir fd anchoring on Unix.
    #[cfg(unix)]
    {
        let real_parent = dir.path().join("real-parent");
        std::fs::create_dir_all(&real_parent).unwrap();
        let sym_parent = dir.path().join("sym-parent");
        std::os::unix::fs::symlink(&real_parent, &sym_parent).expect("ancestor symlink");
        assert!(
            matches!(
                FilesKeyring::open(sym_parent.join("kr-under-sym")),
                Err(StoreError::Invalid(_))
            ),
            "symlink ancestor component must be refused"
        );

        let moved_parent = dir.path().join("movable-parent");
        let anchored_root = moved_parent.join("anchored-kr");
        let anchored = FilesKeyring::open(&anchored_root).expect("open anchored");
        let ek = anchored
            .ensure_epoch_key("main", "us_anc", 1, 1)
            .expect("create before move");
        let relocated = dir.path().join("relocated-parent");
        std::fs::rename(&moved_parent, &relocated).expect("rename ancestor");
        let decoy = dir.path().join("decoy-parent");
        std::fs::create_dir_all(decoy.join("anchored-kr")).unwrap();
        std::os::unix::fs::symlink(&decoy, &moved_parent).expect("replace ancestor with symlink");
        // The already-opened `FilesKeyring` stays anchored to its verified root fd.
        assert_eq!(
            anchored
                .load_epoch_key("main", "us_anc", 1)
                .expect("still reads original root fd")
                .as_bytes(),
            ek.as_bytes()
        );
    }
}

#[test]
fn keyring_cache_eviction_idle_expiry_and_concurrent_destroy_reconciliation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let backend = Arc::new(FilesKeyring::open(dir.path().join("kr")).expect("open"));
    let interval = Duration::from_millis(300);
    let inst_a =
        Keyring::with_reload_interval(Arc::clone(&backend) as Arc<dyn KeyringBackend>, interval);
    let inst_b =
        Keyring::with_reload_interval(Arc::clone(&backend) as Arc<dyn KeyringBackend>, interval);

    // Synchronize deterministically on the reaper entering its empty-cache wait BEFORE inserting
    // the first key, proving `notify_reaper()` wakes the parked reaper without losing a wakeup
    // and evicts well before `2 * interval`.
    let park_deadline = std::time::Instant::now() + Duration::from_secs(2);
    while inst_a.reaper_idle_park_count() < 1 {
        assert!(
            std::time::Instant::now() < park_deadline,
            "reaper did not enter initial empty-cache park"
        );
        std::thread::yield_now();
    }
    let _ = inst_a.ensure_epoch_key("main", "us_s1", 1, 1).unwrap();
    assert!(inst_a.has_cached_epoch("main", "us_s1", 1));
    let start = std::time::Instant::now();
    let max_wait = Duration::from_millis(550);
    while inst_a.has_cached_epoch("main", "us_s1", 1) {
        assert!(
            start.elapsed() < max_wait,
            "empty-to-first-key transition did not expire within <2x interval ({:?})",
            start.elapsed()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        start.elapsed() < max_wait,
        "empty-to-first-key eviction elapsed {:?} exceeded bound {:?}",
        start.elapsed(),
        max_wait
    );
    assert!(
        inst_a.reaper_idle_park_count() >= 2 || {
            let d = std::time::Instant::now() + Duration::from_millis(500);
            while inst_a.reaper_idle_park_count() < 2 && std::time::Instant::now() < d {
                std::thread::yield_now();
            }
            inst_a.reaper_idle_park_count() >= 2
        },
        "reaper must return to empty-cache park after evicting epoch 1"
    );

    let _ = inst_a.ensure_epoch_key("main", "us_s1", 2, 2).unwrap();
    let _ = inst_a.epoch_key("main", "us_s1", 1).unwrap();
    let _ = inst_a.epoch_key("main", "us_s1", 2).unwrap();
    assert!(inst_a.has_cached_epoch("main", "us_s1", 1));
    assert!(inst_a.has_cached_epoch("main", "us_s1", 2));

    // Instance B destroys epoch 1; instance A then destroys epoch 2 locally. Local eviction in A
    // MUST reconcile live epochs rather than masking B's destruction by jumping generation.
    inst_b.destroy_epoch_key("main", "us_s1", 1).unwrap();
    inst_a.destroy_epoch_key("main", "us_s1", 2).unwrap();
    assert!(
        !inst_a.has_cached_epoch("main", "us_s1", 1),
        "local eviction must not mask remote destruction of epoch 1"
    );
    assert!(!inst_a.has_cached_epoch("main", "us_s1", 2));

    // Idle memory-erasure bound: create and cache epoch 3, then do nothing past 1× reload_interval
    // and verify the exact-deadline reaper drops & zeroizes it before 2× reload_interval.
    let _ = inst_a.ensure_epoch_key("main", "us_s1", 3, 3).unwrap();
    let _ = inst_a.epoch_key("main", "us_s1", 3).unwrap();
    assert!(inst_a.has_cached_epoch("main", "us_s1", 3));
    let start3 = std::time::Instant::now();
    while inst_a.has_cached_epoch("main", "us_s1", 3) {
        assert!(
            start3.elapsed() < max_wait,
            "exact-deadline idle reaper did not evict epoch 3 before 2x interval ({:?})",
            start3.elapsed()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        start3.elapsed() < max_wait,
        "epoch 3 idle eviction elapsed {:?} exceeded bound {:?}",
        start3.elapsed(),
        max_wait
    );
}

#[test]
fn test_key_service_delayed_destruction_unavailability_and_extractable_refusal() {
    let svc = TestKeyService::with_deletion_delay_days(30);
    assert_eq!(svc.descriptor().kind, KeyServiceKind::Test);
    assert_eq!(svc.descriptor().deletion_delay_days, 30);

    let key = svc.create("period-delayed").expect("create");
    let secret = [0x33u8; 32];
    let wrapped = svc.wrap(&key, &secret, b"aad").expect("wrap");
    assert_eq!(*svc.unwrap(&key, &wrapped, b"aad").expect("unwrap"), secret);

    let d = svc.destroy(&key).expect("schedule destroy");
    assert_eq!(d.state, KeyState::Destroying);
    assert_eq!(svc.state(&key).expect("state"), KeyState::Destroying);
    // Retrying destroy must preserve `Destroying` until `finish_scheduled_destructions` runs.
    let d_retry = svc.destroy(&key).expect("retry destroy");
    assert_eq!(d_retry.state, KeyState::Destroying);
    assert_eq!(
        svc.state(&key).expect("state after retry"),
        KeyState::Destroying
    );
    assert!(matches!(
        svc.unwrap(&key, &wrapped, b"aad"),
        Err(KeyServiceError::KeyDestroyed(_))
    ));

    svc.finish_scheduled_destructions();
    assert_eq!(svc.state(&key).expect("state"), KeyState::Destroyed);

    let ext = svc.insert_extractable_key("bad-ext").expect("insert ext");
    assert!(matches!(
        svc.wrap(&ext, &secret, b"aad"),
        Err(KeyServiceError::ExtractableKey(_))
    ));

    svc.set_unavailable(true);
    let err = svc.create("while-down").expect_err("unavailable");
    assert!(matches!(
        err.to_store_error(),
        StoreError::Unavailable { retryable: true }
    ));
}

#[test]
fn root_and_host_key_rotation_clears_last_verified_at_and_preserves_rollback_cleanup() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use umbel_store_postgres::keyservice::{
        Destroyed, KeyHandle, KeyServiceDescriptor, KeyServiceError,
    };

    struct FailNthDestroyKeyService {
        inner: Arc<TestKeyService>,
        destroy_calls: AtomicUsize,
        fail_on_destroy: usize,
    }

    impl KeyService for FailNthDestroyKeyService {
        fn descriptor(&self) -> KeyServiceDescriptor {
            self.inner.descriptor()
        }
        fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
            self.inner.create(label)
        }
        fn wrap(
            &self,
            key: &KeyHandle,
            secret: &[u8; 32],
            aad: &[u8],
        ) -> Result<Vec<u8>, KeyServiceError> {
            self.inner.wrap(key, secret, aad)
        }
        fn unwrap(
            &self,
            key: &KeyHandle,
            wrapped: &[u8],
            aad: &[u8],
        ) -> Result<zeroize::Zeroizing<[u8; 32]>, KeyServiceError> {
            self.inner.unwrap(key, wrapped, aad)
        }
        fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError> {
            let n = self.destroy_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n == self.fail_on_destroy {
                return Err(KeyServiceError::Unavailable(
                    "simulated HSM destroy failure".to_owned(),
                ));
            }
            self.inner.destroy(key)
        }
        fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
            self.inner.state(key)
        }
    }

    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_cluster);
    migrate_keyring(&kr_admin, keyring_cluster.runtime().user()).expect("migrate keyring");

    let ks = Arc::new(TestKeyService::new());
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let pg_kr = PostgresKeyring::new(kr_pool, ks_dyn);

    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let attest = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let state_lk = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let host_name = host_key_name("http.token");
    let host_before = pg_kr
        .get_or_create_long_lived(&host_name)
        .expect("create host key");
    let old_root = pg_kr
        .root_key_info()
        .expect("root info before")
        .handle
        .expect("root handle");

    // Seed last_verified_at, then verify host-key rotation rotates `host:*`, bumps generation,
    // and clears `last_verified_at = NULL`.
    pg_kr
        .record_backup_verified(1_700_000_000_000)
        .expect("record verified");
    let gen_before = pg_kr.generation().expect("gen before host rotate");
    let rotated_hosts = pg_kr
        .rotate_host_keys(&kr_admin)
        .expect("clean host rotation succeeds");
    assert_eq!(rotated_hosts, vec![host_name.clone()]);
    assert_eq!(pg_kr.generation().expect("gen bumped"), gen_before + 1);
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after host rotate")
            .last_verified_at_ms,
        None,
        "host-key rotation must clear last_verified_at"
    );
    let host_after = pg_kr
        .get_or_create_long_lived(&host_name)
        .expect("host key after rotate");
    assert_ne!(*host_after, *host_before);
    assert_eq!(
        *pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming"),
        *naming
    );

    // Seed last_verified_at again, then prove root rotation rewraps all long-lived keys, clears
    // `last_verified_at = NULL`, destroys the old root, and preserves key material.
    pg_kr
        .record_backup_verified(1_700_000_010_000)
        .expect("record verified before root rotate");
    let report = pg_kr
        .rotate_root_key_detailed(&kr_admin)
        .expect("root rotation succeeds");
    assert_eq!(report.rewrapped_count, 4);
    assert_eq!(report.previous_handle, old_root);
    assert_eq!(
        ks.state(&old_root).expect("old root destroyed"),
        KeyState::Destroyed
    );
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after root rotate")
            .last_verified_at_ms,
        None,
        "root rotation must clear last_verified_at"
    );
    assert_eq!(
        *pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest"),
        *attest
    );
    assert_eq!(
        *pg_kr
            .get_or_create_long_lived(STATE_LOOKUP_KEY)
            .expect("state_lookup"),
        *state_lk
    );

    // Prove mixed-root `long_lived_keys` fails closed before mutating any row, and when
    // rollback HSM cleanup fails, `rotate_root_key_with_partial` preserves `attempted_new_handle`,
    // `cleanup_error`, `committed: None`, `commit_unknown: false`, and primary `StoreError::Corrupt`.
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            "UPDATE umbel_keyring.long_lived_keys \
             SET root_key_handle = 'umbel-root-foreign' WHERE name = 'attest';",
        )
        .expect("seed mixed root row");
    let fail_ks_root: Arc<dyn KeyService> = Arc::new(FailNthDestroyKeyService {
        inner: Arc::clone(&ks),
        destroy_calls: AtomicUsize::new(0),
        fail_on_destroy: 1,
    });
    let (kr_pool2, _) = open_runtime_and_admin(&keyring_cluster);
    let pg_kr_fail_root = PostgresKeyring::new(kr_pool2, fail_ks_root);
    let root_cleanup_err = pg_kr_fail_root
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("mixed root + HSM cleanup failure must error");
    assert!(root_cleanup_err.committed.is_none());
    assert!(!root_cleanup_err.commit_unknown);
    assert!(
        root_cleanup_err.attempted_new_handle.is_some(),
        "root rollback cleanup failure must preserve attempted_new_handle: {root_cleanup_err:?}"
    );
    assert!(
        root_cleanup_err
            .cleanup_error
            .as_deref()
            .is_some_and(|m| m.contains("failed to destroy rolled-back root handle")),
        "root rollback cleanup failure must populate cleanup_error: {root_cleanup_err:?}"
    );
    assert!(
        matches!(root_cleanup_err.error, StoreError::Corrupt(_)),
        "root rollback cleanup failure must preserve primary StoreError::Corrupt intact: {:?}",
        root_cleanup_err.error
    );
    assert_eq!(
        ks.state(&report.new_handle).expect("active root intact"),
        KeyState::Active
    );
}

#[test]
fn pr1_review_regressions_cluster_match_period_refs_host_auth_and_files_recovery() {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    // 1. Cross-cluster `keyring_admin` refusal on root & host rotation (Astra Blocker #2).
    let kr_cluster_a = PgCluster::start().expect("keyring cluster A");
    let kr_cluster_b = PgCluster::start().expect("keyring cluster B");
    let (kr_pool_a, kr_admin_a) = open_runtime_and_admin(&kr_cluster_a);
    let (_kr_pool_b, kr_admin_b) = open_runtime_and_admin(&kr_cluster_b);
    migrate_keyring(&kr_admin_a, kr_cluster_a.runtime().user()).expect("migrate A");
    migrate_keyring(&kr_admin_b, kr_cluster_b.runtime().user()).expect("migrate B");

    let ks = Arc::new(TestKeyService::new());
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let pg_kr = PostgresKeyring::new(kr_pool_a, ks_dyn);
    let _ = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let host_k = host_key_name("http.token");
    let _ = pg_kr.get_or_create_long_lived(&host_k).expect("host key");
    let root_before = pg_kr
        .root_key_info()
        .expect("root info")
        .handle
        .expect("root handle");

    let root_mismatch = pg_kr
        .rotate_root_key_with_partial(&kr_admin_b)
        .expect_err("root rotation with mismatched admin cluster must fail");
    assert!(
        matches!(root_mismatch.error, StoreError::Invalid(_)),
        "expected Invalid on mismatched cluster, got {:?}",
        root_mismatch.error
    );
    assert!(root_mismatch.attempted_new_handle.is_none());
    assert_eq!(
        pg_kr.root_key_info().expect("root info").handle.as_ref(),
        Some(&root_before)
    );
    let host_mismatch = pg_kr
        .rotate_host_keys_with_partial(&kr_admin_b)
        .expect_err("host rotation with mismatched admin cluster must fail");
    assert!(
        matches!(host_mismatch.error, StoreError::Invalid(_)),
        "expected Invalid on mismatched cluster for host rotate, got {:?}",
        host_mismatch.error
    );

    // 2. `resume_pending_destructions` must NOT destroy a `destroying` period still referenced by
    //    `epoch_keys`: under schema v4 (#4010), direct runtime `UPDATE` on `period_keys` is denied
    //    at the privilege layer, and defense-in-depth still refuses a corrupted/admin-seeded
    //    `destroying` row while `epoch_keys` references it.
    let _ = pg_kr
        .ensure_epoch_key("main", "s_ref_guard", 1, 7)
        .expect("provision epoch 1 in period 7");
    let rt_update_err = kr_cluster_a
        .run_sql_socket(
            kr_cluster_a.runtime(),
            kr_cluster_a.database(),
            "BEGIN; \
             SELECT pg_catalog.set_config('umbel.mode', 'rotation', true); \
             UPDATE umbel_keyring.period_keys SET state = 'destroying' \
             WHERE backend_id = 'main' AND period_id = 7 \
             RETURNING key_handle; \
             COMMIT;",
        )
        .expect_err("v4 runtime role must be denied direct UPDATE on period_keys");
    assert!(
        rt_update_err.to_string().contains("permission denied"),
        "expected permission denied for runtime UPDATE on period_keys, got: {rt_update_err}"
    );
    let period_handle_raw = kr_cluster_a
        .run_sql_socket(
            kr_cluster_a.admin(),
            kr_cluster_a.database(),
            "BEGIN; \
             SELECT pg_catalog.set_config('umbel.mode', 'rotation', true); \
             UPDATE umbel_keyring.period_keys SET state = 'destroying' \
             WHERE backend_id = 'main' AND period_id = 7 \
             RETURNING key_handle; \
             COMMIT;",
        )
        .expect("admin seeds corrupted destroying period 7");
    let period_handle_str = period_handle_raw
        .lines()
        .find(|l| l.trim().starts_with("umbel-p-"))
        .expect("period handle line")
        .trim()
        .to_owned();
    let period_handle =
        umbel_store_postgres::keyservice::KeyHandle::parse(period_handle_str).expect("parse");
    let resume_err = pg_kr.resume_pending_destructions().expect_err(
        "resume_pending_destructions must refuse period still referenced by epoch_keys",
    );
    assert!(
        matches!(resume_err, StoreError::Corrupt(_)),
        "expected Corrupt when destroying period still has epoch_keys, got {resume_err:?}"
    );
    assert_eq!(
        ks.state(&period_handle).expect("period state"),
        KeyState::Active,
        "HSM period key must remain Active while still referenced by epoch_keys"
    );

    // 3. `rotate_host_keys` must authenticate existing `host:*` wrap before replacing it:
    //    under schema v4 (#4010), direct runtime `INSERT` on `long_lived_keys` is denied at the
    //    privilege layer, and defense-in-depth still refuses an unauthenticated row seeded by admin.
    let rt_insert_err = kr_cluster_a
        .run_sql_socket(
            kr_cluster_a.runtime(),
            kr_cluster_a.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 INSERT INTO umbel_keyring.long_lived_keys \
                   (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
                 VALUES ('host:tampered', 1, '{}', '\\xdeadbeef'::bytea, 1000, 1000); \
                 COMMIT;",
                root_before.as_str()
            ),
        )
        .expect_err("v4 runtime role must be denied direct INSERT on long_lived_keys");
    assert!(
        rt_insert_err.to_string().contains("permission denied"),
        "expected permission denied for runtime INSERT on long_lived_keys, got: {rt_insert_err}"
    );
    kr_cluster_a
        .run_sql_socket(
            kr_cluster_a.admin(),
            kr_cluster_a.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 INSERT INTO umbel_keyring.long_lived_keys \
                   (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
                 VALUES ('host:tampered', 1, '{}', '\\xdeadbeef'::bytea, 1000, 1000); \
                 COMMIT;",
                root_before.as_str()
            ),
        )
        .expect("admin inserts bogus host:* row for defense-in-depth check");
    let auth_err = pg_kr
        .rotate_host_keys_with_partial(&kr_admin_a)
        .expect_err("host rotation must fail closed on unauthenticated host:* row");
    assert!(!auth_err.committed);
    assert!(
        matches!(auth_err.error, StoreError::Corrupt(_)),
        "expected Corrupt on tampered host:* wrap, got {:?}",
        auth_err.error
    );

    // 4. `FilesKeyring::rotate_host_keys_detailed` must (a) fail closed in pre-validation before
    //    mutating state or rotating any key when a `host:*` entry is non-regular, and (b) KEEP
    //    `pending_host_rotation = true` when a post-publish cleanup step fails (Astra Blocker #7 /
    //    Opus #3).
    let kr_dir = tempfile::tempdir().expect("files keyring dir");
    let fkr = FilesKeyring::open(kr_dir.path()).expect("open files keyring");
    let orig_alpha = fkr
        .get_or_create_long_lived(&host_key_name("alpha"))
        .expect("host:alpha");
    let _ = fkr
        .get_or_create_long_lived(&host_key_name("beta"))
        .expect("host:beta");
    let beta_hex: String = host_key_name("beta")
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let long_lived_dir = kr_dir.path().join("long_lived");
    let beta_path = long_lived_dir.join(format!("{beta_hex}.key"));
    // 4a. Replace `host:beta`'s key file with a non-empty directory: pre-validation rejects it
    //     before Phase 1 so `state.json` and `host:alpha` remain untouched.
    std::fs::remove_file(&beta_path).expect("remove beta key");
    std::fs::create_dir(&beta_path).expect("dir at beta key");
    std::fs::write(beta_path.join("blocker"), b"x").expect("make dir non-empty");

    let pre_err = fkr
        .rotate_host_keys_detailed()
        .expect_err("non-regular beta entry must fail pre-validation");
    assert!(pre_err.rotated.is_empty());
    assert!(!pre_err.state_mutated);
    assert!(
        !fkr.root_key_info()
            .expect("root info")
            .pending_host_rotation,
        "pre-validation failure must not set pending_host_rotation"
    );
    assert_eq!(
        *fkr.get_or_create_long_lived(&host_key_name("alpha"))
            .expect("alpha unchanged"),
        *orig_alpha
    );

    // 4b. Restore `host:beta` and place a blocking directory at a stale host temp name so
    //     pre-validation, Phase 1, and Phase 2 succeed, then Phase 2b `unlinkat` fails
    //     deterministically and leaves `pending_host_rotation = true`.
    std::fs::remove_dir_all(&beta_path).expect("rm beta dir");
    let _ = fkr
        .get_or_create_long_lived(&host_key_name("beta"))
        .expect("recreate beta");
    let stale_tmp_blocker = long_lived_dir.join(format!(".{beta_hex}.key.tmp-stale"));
    std::fs::create_dir(&stale_tmp_blocker).expect("dir at stale host temp");
    std::fs::write(stale_tmp_blocker.join("blocker"), b"x").expect("make stale dir non-empty");

    let partial_err = fkr
        .rotate_host_keys_detailed()
        .expect_err("phase-2b stale-temp unlink failure must error");
    assert_eq!(
        partial_err.rotated,
        vec![host_key_name("alpha"), host_key_name("beta")]
    );
    assert!(partial_err.state_mutated);
    assert!(
        fkr.root_key_info()
            .expect("root info")
            .pending_host_rotation,
        "post-publish host rotation failure must leave pending_host_rotation = true"
    );
    assert!(
        matches!(
            fkr.record_backup_verified(1_700_000_000_000),
            Err(StoreError::Conflict { .. })
        ),
        "record_backup_verified must refuse partially rotated files keyring"
    );
    // Clean up blocker dir and confirm clean re-run clears pending_host_rotation.
    std::fs::remove_dir_all(&stale_tmp_blocker).expect("rm stale temp dir");
    let rotated = fkr
        .rotate_host_keys_detailed()
        .expect("recovery host rotation succeeds");
    assert_eq!(rotated, vec![host_key_name("alpha"), host_key_name("beta")]);
    assert!(
        !fkr.root_key_info()
            .expect("root info")
            .pending_host_rotation,
        "completed host rotation must clear pending_host_rotation"
    );

    // 5. `FilesKeyring::get_or_create_long_lived` crash between file creation and `save_state`
    //    must still advance `state.generation` on retry (Astra Blocker #8).
    let kr_dir2 = tempfile::tempdir().expect("files keyring dir 2");
    let fkr2 = FilesKeyring::open(kr_dir2.path()).expect("open fkr2");
    let _ = fkr2
        .get_or_create_long_lived(NAMING_KEY)
        .expect("init long_lived dir");
    let gen_before_crash = fkr2.generation().expect("gen before");
    // Simulate a crash after `create_once_0600` wrote `attest`'s key file before `save_state`
    // updated `state.json` (leaving `attest` absent from `state.json` generation tracking).
    let attest_hex: String = ATTEST_KEY
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let attest_path = kr_dir2
        .path()
        .join("long_lived")
        .join(format!("{attest_hex}.key"));
    std::fs::write(&attest_path, [0xABu8; 32]).expect("simulate published key before crash");
    #[cfg(unix)]
    std::fs::set_permissions(&attest_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 0600");
    let loaded = fkr2
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("retry get_or_create_long_lived");
    assert_eq!(*loaded, [0xABu8; 32]);
    assert!(
        fkr2.generation().expect("gen after retry") > gen_before_crash,
        "retrying get_or_create_long_lived after pre-save_state crash must advance generation"
    );
}

/// #3939: retiring an entry the `files` keyring holds as current stamps a fresh `retired_at`,
/// never the stale one an earlier retirement left behind; an entry already retired keeps its first.
#[test]
fn files_retiring_a_current_entry_stamps_a_fresh_retired_at() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(umbel_store_postgres::TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");
    let schema = test_schema("retire-fresh");
    let s = schema.as_str();
    let _ = fk.ensure_epoch_key("main", s, 1, 1).expect("seed epoch 1");
    let retired_at = || {
        fk.list_epochs("main", s)
            .expect("list epochs")
            .into_iter()
            .find(|e| e.epoch == 1)
            .and_then(|e| e.retired_at)
    };
    fk.mark_epoch_retired_at("main", s, 1, 1_000)
        .expect("retire");
    fk.mark_epoch_current("main", s, 1)
        .expect("back to current");
    assert_eq!(retired_at(), Some(1_000), "precondition: a stale stamp");
    fk.mark_epoch_retired_at("main", s, 1, 5_000)
        .expect("retire again");
    assert_eq!(retired_at(), Some(5_000), "a new retirement is stamped now");
    fk.mark_epoch_retired_at("main", s, 1, 9_000)
        .expect("retire once more");
    assert_eq!(
        retired_at(),
        Some(5_000),
        "an entry already retired keeps its first stamp"
    );
}

/// Revoking `SELECT` on `umbel_keyring.state` forces the 1-RTT `simple_query` `generation()`
/// path through its error + `ROLLBACK` branch; restoring the grant MUST allow the next
/// `generation()` call on the same pool to succeed cleanly without a leaked aborted transaction.
#[test]
fn pg_generation_simple_query_error_rolls_back_cleanly() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    umbel_store_postgres::migrate_meta(&content_admin, content_cluster.runtime().user())
        .expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = PostgresKeyring::open_verified(&content_pool, keyring_pool, ks)
        .expect("open verified pg keyring");
    let gen0 = pg_kr.generation().expect("initial generation");
    assert!(gen0 >= 1);

    let rt_user = keyring_cluster.runtime().user();
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!("REVOKE SELECT ON umbel_keyring.state FROM \"{rt_user}\";"),
        )
        .expect("revoke select");

    let err = pg_kr
        .generation()
        .expect_err("generation() must fail when SELECT is revoked");
    assert!(
        !matches!(err, StoreError::Busy),
        "revoked SELECT must fail with permission/store error, got {err:?}"
    );

    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!("GRANT SELECT ON umbel_keyring.state TO \"{rt_user}\";"),
        )
        .expect("restore select grant");

    // Reusing the exact same pool after the error must succeed cleanly (no aborted tx leaked).
    for _ in 0..8 {
        assert_eq!(
            pg_kr
                .generation()
                .expect("generation() after restoring grant"),
            gen0
        );
    }
}
