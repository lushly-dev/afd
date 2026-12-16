//! PostgreSQL-backed integration tests for PR 2 (`verify_pg_keyring_pool`, `live_verify_context`,
//! and `record_backup_verified_if_current`).

use std::process::Command;
use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store_postgres::{
    ATTEST_KEY, AdvisoryNamespace, KeyService, KeyringBackend, NAMING_KEY, PostgresKeyring,
    STATE_LOOKUP_KEY, TestClock, TestKeyService, TxMode, advisory_lock_key, begin_write_tx,
    migrate_keyring, verify_pg_keyring_pool,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

fn run_superuser_sql(cluster: &PgCluster, sql: &str) {
    let su = cluster.superuser();
    let output = Command::new(cluster.binaries().psql())
        .args([
            "-X",
            "-q",
            "-t",
            "-A",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            cluster.host(),
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
            "-c",
            sql,
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "verify-full")
        .env("PGSSLROOTCERT", cluster.tls().ca_file())
        .env("PGCHANNELBINDING", "require")
        .env("PGCONNECT_TIMEOUT", "5")
        .output()
        .expect("spawn psql");
    assert!(
        output.status.success(),
        "psql failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}

fn pg_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

#[test]
fn pr2_review_pg_verify_context_and_conditional_record_guards_root_alloc_creating_and_runtime_stamped_root()
 {
    let live_cluster = PgCluster::start().expect("live keyring cluster");
    let (live_pool, live_admin) = open_runtime_and_admin(&live_cluster);
    migrate_keyring(&live_admin, live_cluster.runtime().user()).expect("migrate live");

    let copy_cluster = PgCluster::start().expect("copy keyring cluster");
    let (copy_pool, copy_admin) = open_runtime_and_admin(&copy_cluster);
    migrate_keyring(&copy_admin, copy_cluster.runtime().user()).expect("migrate copy");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let live_kr = PostgresKeyring::new(live_pool.clone(), ks.clone()).with_clock(clock.clone());
    let naming = live_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = live_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = live_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let schema = test_schema("pr2-verify-pg");
    let _ = live_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("ep1");

    // Replicate live rows into the restored copy cluster.
    let copy_tables_from_live = || {
        let live_inner = live_pool.inner().clone();
        let (state_row, periods, epochs, lls, pds) = live_pool
            .runtime()
            .block_on(async move {
                let mut c = live_inner.get().await.unwrap();
                let tx = begin_write_tx(&mut c, TxMode::Admin).await?;
                let st = tx
                    .query_one(
                        "SELECT id, generation, root_key_handle, root_created_at, last_verified_at, updated_at FROM umbel_keyring.state",
                        &[],
                    )
                    .await
                    .unwrap();
                let st_t: (i16, i64, String, i64, Option<i64>, i64) = (
                    st.get(0),
                    st.get(1),
                    st.get(2),
                    st.get(3),
                    st.get(4),
                    st.get(5),
                );
                let p_rows = tx
                    .query(
                        "SELECT backend_id, period_id, key_handle, state, created_at, destroyed_at FROM umbel_keyring.period_keys",
                        &[],
                    )
                    .await
                    .unwrap();
                let ps: Vec<(String, i64, String, String, i64, Option<i64>)> = p_rows
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), r.get(5)))
                    .collect();
                let e_rows = tx
                    .query(
                        "SELECT backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at, switched_at, retired_at FROM umbel_keyring.epoch_keys",
                        &[],
                    )
                    .await
                    .unwrap();
                type EpochRow = (
                    String,
                    String,
                    i64,
                    i64,
                    String,
                    Vec<u8>,
                    i64,
                    Option<i64>,
                    Option<i64>,
                );
                let es: Vec<EpochRow> = e_rows
                    .into_iter()
                    .map(|r| {
                        (
                            r.get(0),
                            r.get(1),
                            r.get(2),
                            r.get(3),
                            r.get(4),
                            r.get(5),
                            r.get(6),
                            r.get(7),
                            r.get(8),
                        )
                    })
                    .collect();
                let l_rows = tx
                    .query(
                        "SELECT name, version, root_key_handle, wrapped_key, created_at, updated_at FROM umbel_keyring.long_lived_keys",
                        &[],
                    )
                    .await
                    .unwrap();
                let ls: Vec<(String, i64, String, Vec<u8>, i64, i64)> = l_rows
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4), r.get(5)))
                    .collect();
                let pd_rows = tx
                    .query(
                        "SELECT key_handle, kind, created_at, destroyed_at FROM umbel_keyring.pending_key_destructions",
                        &[],
                    )
                    .await
                    .unwrap();
                let pds: Vec<(String, String, i64, Option<i64>)> = pd_rows
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
                    .collect();
                tx.commit().await.unwrap();
                Ok((st_t, ps, es, ls, pds))
            })
            .expect("read live");

        let opt_i64 = |v: Option<i64>| v.map_or_else(|| "NULL".to_owned(), |n| n.to_string());
        let mut sql = String::from(
            "BEGIN;\n\
             DELETE FROM umbel_keyring.epoch_keys;\n\
             DELETE FROM umbel_keyring.period_keys;\n\
             DELETE FROM umbel_keyring.long_lived_keys;\n\
             DELETE FROM umbel_keyring.pending_key_destructions;\n\
             DELETE FROM umbel_keyring.state;\n",
        );
        use std::fmt::Write as _;
        let _ = writeln!(
            sql,
            "INSERT INTO umbel_keyring.state (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) VALUES ({}, {}, '{}', {}, {}, {});",
            state_row.0,
            state_row.1,
            state_row.2,
            state_row.3,
            opt_i64(state_row.4),
            state_row.5,
        );
        for (b, p, h, s, ca, da) in periods {
            let _ = writeln!(
                sql,
                "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at, destroyed_at) VALUES ('{b}', {p}, '{h}', '{s}', {ca}, {});",
                opt_i64(da),
            );
        }
        for (b, sn, e, p, s, wk, ca, sw, ra) in epochs {
            let _ = writeln!(
                sql,
                "INSERT INTO umbel_keyring.epoch_keys (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at, switched_at, retired_at) VALUES ('{b}', '{sn}', {e}, {p}, '{s}', '\\x{}'::bytea, {ca}, {}, {});",
                pg_hex(&wk),
                opt_i64(sw),
                opt_i64(ra),
            );
        }
        for (n, v, rh, wk, ca, ua) in lls {
            let _ = writeln!(
                sql,
                "INSERT INTO umbel_keyring.long_lived_keys (name, version, root_key_handle, wrapped_key, created_at, updated_at) VALUES ('{n}', {v}, '{rh}', '\\x{}'::bytea, {ca}, {ua});",
                pg_hex(&wk),
            );
        }
        for (h, k, ca, da) in pds {
            let _ = writeln!(
                sql,
                "INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) VALUES ('{h}', '{k}', {ca}, {});",
                opt_i64(da),
            );
        }
        sql.push_str("COMMIT;\n");
        run_superuser_sql(&copy_cluster, &sql);
    };

    // 0. Before `umbel_keyring.state` is bootstrapped on `copy_cluster`, `move_reserve` must
    //    fail closed instead of silently falling back to revision 1.
    let pre_bootstrap_pool = copy_pool.inner().clone();
    let pre_bootstrap_err = copy_pool
        .runtime()
        .block_on(async move {
            let mut client = pre_bootstrap_pool.get().await.expect("copy client");
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let res = tx
                .query_one(
                    "SELECT umbel_keyring.move_reserve('mv-preboot', 'tok-preboot', NULL, 100)",
                    &[],
                )
                .await;
            Ok::<_, StoreError>(res.err().map(|e| {
                e.as_db_error()
                    .map(|d| d.message().to_owned())
                    .unwrap_or_else(|| e.to_string())
            }))
        })
        .expect("pre-bootstrap reserve check");
    assert!(
        pre_bootstrap_err
            .as_deref()
            .is_some_and(|m| m.contains("umbel_keyring.state row is missing")),
        "move_reserve must refuse to mutate before keyring bootstrap, got: {pre_bootstrap_err:?}"
    );

    copy_tables_from_live();
    let expected = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];
    let ctx = live_kr.live_verify_context().expect("live ctx");
    let report = verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx)
        .expect("happy-path restored pool verifies");
    let snapshot = report.snapshot();

    // 1. Happy path stamps `last_verified_at`.
    live_kr
        .record_backup_verified_if_current(1_760_000_000_500, &snapshot)
        .expect("happy path stamps last_verified_at");
    assert_eq!(
        live_kr.root_key_info().expect("info").last_verified_at_ms,
        Some(1_760_000_000_500)
    );

    // 2. Uncovered `'creating'` period reservation inserted on live after snapshot -> Conflict!
    let creating_h = ks.create("umbel-p-inflight-99").expect("creating h");
    run_superuser_sql(
        &live_cluster,
        &format!(
            "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) VALUES ('main', 99, '{}', 'creating', 100);",
            creating_h.as_str()
        ),
    );
    let err_creating = live_kr
        .record_backup_verified_if_current(1_760_000_000_600, &snapshot)
        .expect_err("stale backup missing live 'creating' period must fail with Conflict");
    assert!(matches!(err_creating, StoreError::Conflict { .. }));

    // A snapshot that only recorded `(main, 99)` in `verified_pending_periods` (as if it were
    // `destroying`/`destroyed`) must NOT satisfy a live `creating` reservation.
    let mut wrong_lifecycle_snap = snapshot.clone();
    wrong_lifecycle_snap.verified_pending_periods.insert((
        "main".to_owned(),
        99,
        creating_h.as_str().to_owned(),
    ));
    let err_wrong_lifecycle = live_kr
        .record_backup_verified_if_current(1_760_000_000_650, &wrong_lifecycle_snap)
        .expect_err("destroying/destroyed period coverage must NOT satisfy live 'creating' row");
    assert!(matches!(err_wrong_lifecycle, StoreError::Conflict { .. }));

    // Clean up creating row and insert an uncovered `'root_alloc'` intent (`destroyed_at = -1`) -> Conflict!
    let alloc_h = ks.create("umbel-root-inflight-99").expect("alloc h");
    run_superuser_sql(
        &live_cluster,
        &format!(
            "DELETE FROM umbel_keyring.period_keys WHERE period_id = 99;\n\
             INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) VALUES ('{}', 'root_alloc', 100, -1);",
            alloc_h.as_str()
        ),
    );
    let err_alloc = live_kr
        .record_backup_verified_if_current(1_760_000_000_700, &snapshot)
        .expect_err("stale backup missing live 'root_alloc' intent must fail with Conflict");
    assert!(matches!(err_alloc, StoreError::Conflict { .. }));

    // 3. Even if runtime role prematurely stamps `destroyed_at = 200` on an active retired root
    //    (still `KeyState::Active` in HSM), `record_backup_verified_if_current` MUST still reject
    //    a stale backup that does not cover it!
    run_superuser_sql(
        &live_cluster,
        &format!(
            "UPDATE umbel_keyring.pending_key_destructions SET destroyed_at = 200 WHERE key_handle = '{}';",
            alloc_h.as_str()
        ),
    );
    let err_premature = live_kr
        .record_backup_verified_if_current(1_760_000_000_800, &snapshot)
        .expect_err(
            "prematurely stamped but HSM-active root_alloc must still require backup coverage",
        );
    assert!(matches!(err_premature, StoreError::Conflict { .. }));

    // 4. Once HSM actually destroys `alloc_h`, recovery + fresh copy verifies cleanly!
    ks.destroy(&alloc_h).expect("destroy alloc_h");
    copy_tables_from_live();
    let ctx2 = live_kr.live_verify_context().expect("live ctx2");
    let report2 = verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx2)
        .expect("completed root_alloc row with HSM Destroyed must verify cleanly");
    live_kr
        .record_backup_verified_if_current(1_760_000_000_900, &report2.snapshot())
        .expect("fresh copy with completed root_alloc stamps cleanly");

    // 5. Same-tx self-verification check: pointing `verify_pg_keyring_pool` at the LIVE pool OR
    //    omitting `live_system_identifier` MUST fail closed with `Invalid`.
    let self_err = verify_pg_keyring_pool(&live_pool, ks.as_ref(), &naming, &expected, &ctx2)
        .expect_err("verifying live pool against itself must fail closed");
    assert!(
        matches!(self_err, StoreError::Invalid(_)),
        "got {self_err:?}"
    );
    let missing_id_err = verify_pg_keyring_pool(
        &copy_pool,
        ks.as_ref(),
        &naming,
        &expected,
        &umbel_store_postgres::LivePgVerifyContext::default(),
    )
    .expect_err("verify_pg_keyring_pool must refuse missing live_system_identifier");
    assert!(
        matches!(missing_id_err, StoreError::Invalid(_)),
        "got {missing_id_err:?}"
    );

    // 6. Unresolved allocations (`creating` period or `root_alloc` intent with `destroyed_at = -1`)
    //    MUST be refused by `verify_pg_keyring_pool` even when copied into the backup matching live!
    let creating_live = ks.create("umbel-p-inflight-101").expect("creating 101");
    run_superuser_sql(
        &live_cluster,
        &format!(
            "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
             VALUES ('main', 101, '{}', 'creating', 100);",
            creating_live.as_str()
        ),
    );
    copy_tables_from_live();
    let ctx_creating = live_kr.live_verify_context().expect("ctx creating");
    let err_copy_creating =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_creating)
            .expect_err("copy containing unresolved `creating` period must fail with Conflict");
    assert!(matches!(err_copy_creating, StoreError::Conflict { .. }));

    let alloc_live = ks.create("umbel-root-inflight-101").expect("alloc 101");
    run_superuser_sql(
        &live_cluster,
        &format!(
            "DELETE FROM umbel_keyring.period_keys WHERE period_id = 101;\n\
             INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) \
             VALUES ('{}', 'root_alloc', 100, -1);",
            alloc_live.as_str()
        ),
    );
    copy_tables_from_live();
    let ctx_alloc = live_kr.live_verify_context().expect("ctx alloc");
    let err_copy_alloc =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_alloc)
            .expect_err("copy containing unresolved `root_alloc` intent must fail with Conflict");
    assert!(matches!(err_copy_alloc, StoreError::Conflict { .. }));
    // Clean up unresolved intent before state_binding checks.
    run_superuser_sql(
        &live_cluster,
        &format!(
            "DELETE FROM umbel_keyring.pending_key_destructions WHERE key_handle = '{}';",
            alloc_live.as_str()
        ),
    );

    // 7. `umbel_keyring.state_binding` verification:
    //    (a) Extra binding row in copy when live is unbound -> Corrupt.
    copy_tables_from_live();
    run_superuser_sql(
        &copy_cluster,
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 2, 'nonce-ok', 1760000000900);",
    );
    let ctx_unbound = live_kr.live_verify_context().expect("ctx unbound");
    assert!(matches!(
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_unbound),
        Err(StoreError::Corrupt(_))
    ));

    //    (b) Live bound, copy missing binding row -> Corrupt.
    run_superuser_sql(
        &live_cluster,
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 2, 'nonce-ok', 1760000000900);",
    );
    run_superuser_sql(&copy_cluster, "DELETE FROM umbel_keyring.state_binding;");
    let ctx_bound = live_kr.live_verify_context().expect("ctx bound");
    assert!(matches!(
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_bound),
        Err(StoreError::Corrupt(_))
    ));

    //    (c) Live bound (fence_seq=2), copy has stale fence_seq=1 -> Corrupt.
    run_superuser_sql(
        &copy_cluster,
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-old', 1760000000800);",
    );
    assert!(matches!(
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_bound),
        Err(StoreError::Corrupt(_))
    ));

    //    (d) Matching state_binding verifies AND stamps; advancing live fence_seq after snapshot
    //        blocks `record_backup_verified_if_current` with Conflict!
    run_superuser_sql(
        &copy_cluster,
        "UPDATE umbel_keyring.state_binding SET fence_seq = 2, fence_nonce = 'nonce-ok', bound_at = 1760000000900 WHERE id = 1;",
    );
    let report_bound =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_bound)
            .expect("matching state_binding verifies cleanly");
    live_kr
        .record_backup_verified_if_current(1_760_000_001_000, &report_bound.snapshot())
        .expect("matching state_binding stamps cleanly");
    run_superuser_sql(
        &live_cluster,
        "UPDATE umbel_keyring.state_binding SET fence_seq = 3, fence_nonce = 'nonce-newer' WHERE id = 1;",
    );
    let err_rebound = live_kr
        .record_backup_verified_if_current(1_760_000_001_100, &report_bound.snapshot())
        .expect_err("stale state_binding snapshot must be rejected after fence_seq advances");
    assert!(matches!(err_rebound, StoreError::Conflict { .. }));

    //    (e) D238 two-connection race regression (#4010):
    //        - Direct runtime-role `INSERT`/`UPDATE` on `umbel_keyring.state_binding` is refused
    //          at the privilege layer (`42501`).
    //        - Runtime `SECURITY DEFINER` `state_binding_claim` / `state_binding_advance_fence`
    //          writers serialize against `record_backup_verified_if_current` on
    //          `"umbel_keyring:root"` for BOTH (1) first claim and (2) fence advance.
    //        - An admin connection skipping ALL advisory locks still serializes at the database
    //          boundary against `record_backup_verified_if_current` via `ShareLock` on
    //          `umbel_keyring.state_binding` (`lock_state_binding_shared()`).
    for direct_stmt in [
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-denied', 1760000001119)",
        "UPDATE umbel_keyring.state_binding SET fence_seq = 99 WHERE id = 1",
    ] {
        let rt_inner = live_pool.inner().clone();
        let sql = direct_stmt.to_owned();
        let code: Option<String> = live_pool
            .runtime()
            .block_on(async move {
                let mut client = rt_inner.get().await.expect("runtime client");
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("begin runtime tx");
                let err = tx
                    .execute(&sql, &[])
                    .await
                    .expect_err("direct write must be denied");
                Ok::<_, StoreError>(err.as_db_error().map(|d| d.code().code().to_owned()))
            })
            .expect("direct state_binding denial check");
        assert_eq!(
            code.as_deref(),
            Some("42501"),
            "runtime SQL `{direct_stmt}` must fail with 42501 insufficient_privilege"
        );
    }
    let (sb_root_k1, sb_root_k2) =
        advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
    let sb_root_k1_oid = u32::from_be_bytes(sb_root_k1.to_be_bytes());
    let sb_root_k2_oid = u32::from_be_bytes(sb_root_k2.to_be_bytes());
    let run_runtime_state_binding_race = |writer_sql: &'static str,
                                          snap: umbel_store_postgres::VerifiedBackupSnapshot,
                                          stamp_ms: i64| {
        let verifier_pool = live_pool.clone();
        let verifier_ks = ks.clone();
        let verifier_clock = clock.clone();
        let writer_pool = live_pool.inner().clone();
        let poll_pool = live_pool.inner().clone();
        let (verifier_res, waiter_observed) = live_pool
            .runtime()
            .block_on(async move {
                let mut writer_client = writer_pool.get().await.expect("runtime writer client");
                let writer_tx = begin_write_tx(&mut writer_client, TxMode::Admin)
                    .await
                    .expect("begin runtime state_binding writer tx");
                writer_tx
                    .query_one(writer_sql, &[])
                    .await
                    .expect("execute runtime SECURITY DEFINER state_binding mutation");

                let handle = std::thread::spawn(move || {
                    let kr =
                        PostgresKeyring::new(verifier_pool, verifier_ks).with_clock(verifier_clock);
                    kr.record_backup_verified_if_current(stamp_ms, &snap)
                });

                // Wait until PostgreSQL reports the verifier blocked on `"umbel_keyring:root"`
                // held by the uncommitted `state_binding_*` function.
                let mut saw_waiter = false;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                while std::time::Instant::now() < deadline {
                    let poll_client = poll_pool.get().await.expect("poll client");
                    let waiting: bool = poll_client
                        .query_one(
                            "SELECT EXISTS ( \
                                     SELECT 1 FROM pg_catalog.pg_locks \
                                     WHERE locktype OPERATOR(pg_catalog.=) 'advisory' \
                                       AND classid OPERATOR(pg_catalog.=) $1::oid \
                                       AND objid OPERATOR(pg_catalog.=) $2::oid \
                                       AND NOT granted \
                                 )",
                            &[&sb_root_k1_oid, &sb_root_k2_oid],
                        )
                        .await
                        .expect("query pg_locks for umbel_keyring:root waiter")
                        .get(0);
                    if waiting {
                        saw_waiter = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }

                writer_tx
                    .commit()
                    .await
                    .expect("commit runtime state_binding write");
                let res = handle.join().expect("join verifier thread");
                Ok::<_, StoreError>((res, saw_waiter))
            })
            .expect("state_binding race harness");
        assert!(
            waiter_observed,
            "verifier thread must block on umbel_keyring:root before runtime writer commits"
        );
        match verifier_res {
            Err(StoreError::Conflict { current }) => {
                let msg = current.unwrap_or_default();
                assert!(
                    msg.contains("state_binding"),
                    "waiting verifier must reject via fresh-snapshot state_binding check, got: {msg}"
                );
            }
            other => panic!(
                "waiting verifier must fail with Conflict after concurrent state_binding write, got: {other:?}"
            ),
        }
    };

    // Race 1: runtime `state_binding_claim` while live was verified unbound.
    run_superuser_sql(&live_cluster, "DELETE FROM umbel_keyring.state_binding;");
    run_superuser_sql(&copy_cluster, "DELETE FROM umbel_keyring.state_binding;");
    run_superuser_sql(
        &live_cluster,
        "UPDATE umbel_keyring.state SET last_verified_at = NULL WHERE id = 1;",
    );
    let ctx_unbound_race = live_kr.live_verify_context().expect("ctx unbound race");
    let snap_unbound_race = verify_pg_keyring_pool(
        &copy_pool,
        ks.as_ref(),
        &naming,
        &expected,
        &ctx_unbound_race,
    )
    .expect("unbound copy verifies before insert race")
    .snapshot();
    run_runtime_state_binding_race(
        "SELECT umbel_keyring.state_binding_claim(\
             '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 'nonce-first', 1760000001120\
         )",
        snap_unbound_race,
        1_760_000_001_125,
    );
    assert_eq!(
        live_kr
            .root_key_info()
            .expect("root info after first-insert race")
            .last_verified_at_ms,
        None,
        "first-insert race must not stamp last_verified_at"
    );

    // Race 2: runtime `state_binding_advance_fence` while live was verified at fence_seq=1.
    run_superuser_sql(
        &copy_cluster,
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-first', 1760000001120);",
    );
    let ctx_bound_race = live_kr.live_verify_context().expect("ctx bound race");
    let snap_bound_race =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_bound_race)
            .expect("bound copy verifies before update race")
            .snapshot();
    run_runtime_state_binding_race(
        "SELECT umbel_keyring.state_binding_advance_fence(\
             '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-first', 'nonce-second', 1760000001130\
         )",
        snap_bound_race,
        1_760_000_001_135,
    );
    assert_eq!(
        live_kr
            .root_key_info()
            .expect("root info after fence-update race")
            .last_verified_at_ms,
        None,
        "fence-update race must not stamp last_verified_at"
    );

    // Race 3: direct admin `UPDATE umbel_keyring.state_binding` skipping advisory locks still
    // blocks `record_backup_verified_if_current` on `ShareLock` via `lock_state_binding_shared()`.
    run_superuser_sql(
        &copy_cluster,
        "UPDATE umbel_keyring.state_binding \
         SET fence_seq = 2, fence_nonce = 'nonce-second', bound_at = 1760000001130 WHERE id = 1;",
    );
    let ctx_admin_race = live_kr.live_verify_context().expect("ctx admin race");
    let snap_admin_race =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_admin_race)
            .expect("copy at fence_seq=2 verifies before admin ShareLock race")
            .snapshot();
    {
        use std::io::{BufRead, BufReader, Write};
        use std::process::Stdio;
        let adm = live_cluster.admin();
        let mut child = Command::new(live_cluster.binaries().psql())
            .args([
                "-X",
                "-q",
                "-t",
                "-A",
                "-v",
                "ON_ERROR_STOP=1",
                "-h",
                live_cluster.host(),
                "-p",
                &live_cluster.port().to_string(),
                "-U",
                adm.user(),
                "-d",
                live_cluster.database(),
            ])
            .env("PGPASSWORD", adm.password())
            .env("PGSSLMODE", "verify-full")
            .env("PGSSLROOTCERT", live_cluster.tls().ca_file())
            .env("PGCHANNELBINDING", "require")
            .env("PGCONNECT_TIMEOUT", "5")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn admin psql for ShareLock race");
        let mut child_in = child.stdin.take().expect("psql stdin");
        let child_out = child.stdout.take().expect("psql stdout");
        let mut reader = BufReader::new(child_out);
        writeln!(
            child_in,
            "BEGIN; \
             SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
             UPDATE umbel_keyring.state_binding \
             SET fence_seq = 3, fence_nonce = 'nonce-third', bound_at = 1760000001140 \
             WHERE id = 1; \
             SELECT 'READY';"
        )
        .expect("write admin UPDATE");
        child_in.flush().expect("flush admin UPDATE");
        let mut line = String::new();
        loop {
            line.clear();
            let n = reader.read_line(&mut line).expect("read READY");
            assert!(n > 0, "admin psql exited before READY");
            if line.trim() == "READY" {
                break;
            }
        }

        let verifier_pool = live_pool.clone();
        let verifier_ks = ks.clone();
        let verifier_clock = clock.clone();
        let handle = std::thread::spawn(move || {
            let kr = PostgresKeyring::new(verifier_pool, verifier_ks).with_clock(verifier_clock);
            kr.record_backup_verified_if_current(1_760_000_001_145, &snap_admin_race)
        });

        let poll_pool = live_pool.inner().clone();
        let waiter_observed: bool = live_pool
            .runtime()
            .block_on(async move {
                let mut saw_waiter = false;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                while std::time::Instant::now() < deadline {
                    let poll_client = poll_pool.get().await.expect("poll client");
                    let waiting: bool = poll_client
                        .query_one(
                            "SELECT EXISTS ( \
                                 SELECT 1 FROM pg_catalog.pg_locks l \
                                 JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) l.relation \
                                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                                 WHERE n.nspname OPERATOR(pg_catalog.=) 'umbel_keyring' \
                                   AND c.relname OPERATOR(pg_catalog.=) 'state_binding' \
                                   AND l.mode OPERATOR(pg_catalog.=) 'ShareLock' \
                                   AND NOT l.granted \
                             )",
                            &[],
                        )
                        .await
                        .expect("query pg_locks for ShareLock waiter")
                        .get(0);
                    if waiting {
                        saw_waiter = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Ok::<_, StoreError>(saw_waiter)
            })
            .expect("poll ShareLock waiter");

        writeln!(child_in, "COMMIT;").expect("write COMMIT");
        child_in.flush().expect("flush COMMIT");
        drop(child_in);
        let status = child.wait().expect("wait admin psql");
        assert!(status.success(), "admin psql failed: {status}");
        let verifier_res = handle.join().expect("join verifier thread");
        assert!(
            waiter_observed,
            "verifier thread must block on ShareLock on umbel_keyring.state_binding"
        );
        assert!(
            matches!(verifier_res, Err(StoreError::Conflict { .. })),
            "waiting verifier must fail with Conflict after admin ShareLock write, got: {verifier_res:?}"
        );
    }

    // Clear test `state_binding` rows on both live and copy before section 8 (`move_reservations`).
    run_superuser_sql(&live_cluster, "DELETE FROM umbel_keyring.state_binding;");
    run_superuser_sql(&copy_cluster, "DELETE FROM umbel_keyring.state_binding;");

    // 8. Schema v3 `move_reservations` state + revision verification:
    //    (a) Open-to-open attempt-token rotation clears `last_verified_at`, advances `revision`,
    //        and rejects both the pre-rotation snapshot and the pre-rotation restored copy pool.
    //    (b) A concurrent `record_backup_verified_if_current` ALREADY waiting on `"umbel_keyring:root"`
    //        while `move_seal` holds the exclusive lock MUST observe the committed seal in a fresh
    //        `READ COMMITTED` snapshot and return `Conflict` without re-stamping `last_verified_at`.
    run_superuser_sql(
        &live_cluster,
        "SET LOCAL umbel.mode = 'admin'; \
         SELECT umbel_keyring.move_reserve('mv-verify', 'tok-v1', NULL, 1760000001000);",
    );
    copy_tables_from_live();
    let rev1 = live_kr.root_key_info().expect("root info rev1").generation;
    run_superuser_sql(
        &copy_cluster,
        &format!(
            "SET LOCAL umbel.mode = 'admin'; \
             DELETE FROM umbel_keyring.move_reservations; \
             INSERT INTO umbel_keyring.move_reservations (id, move_id, created_at, revision) \
             VALUES (1, 'open:mv-verify:tok-v1', 1760000001000, {rev1});"
        ),
    );
    let expected_open_v1 = format!("open:mv-verify:{rev1}");
    let ctx_open_v1 = live_kr.live_verify_context().expect("live ctx open v1");
    assert_eq!(
        ctx_open_v1.live_move_reservation.as_deref(),
        Some(expected_open_v1.as_str())
    );
    let rep_open_v1 =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_open_v1)
            .expect("matching open v1 reservation verifies");
    assert_eq!(
        rep_open_v1.verified_move_reservation.as_deref(),
        Some(expected_open_v1.as_str())
    );
    live_kr
        .record_backup_verified_if_current(1_760_000_001_100, &rep_open_v1.snapshot())
        .expect("stamp while open v1");

    // 8a. Rotate open attempt token (`tok-v1` -> `tok-v2`): same `open:mv-verify` state, new revision.
    run_superuser_sql(
        &live_cluster,
        "SET LOCAL umbel.mode = 'admin'; \
         SELECT umbel_keyring.move_reserve('mv-verify', 'tok-v2', 'tok-v1', 1760000001150);",
    );
    assert_eq!(
        live_kr
            .root_key_info()
            .expect("root info after rotate")
            .last_verified_at_ms,
        None,
        "open attempt-token rotation must clear last_verified_at"
    );
    let err_rotated_commit = live_kr
        .record_backup_verified_if_current(1_760_000_001_160, &rep_open_v1.snapshot())
        .expect_err("pre-rotation open snapshot must conflict after attempt-token rotation");
    assert!(matches!(err_rotated_commit, StoreError::Conflict { .. }));
    let ctx_open_v2 = live_kr.live_verify_context().expect("live ctx open v2");
    assert_ne!(
        ctx_open_v2.live_move_reservation, ctx_open_v1.live_move_reservation,
        "attempt-token rotation must advance redacted move verification status"
    );
    let err_rotated_pool =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_open_v2)
            .expect_err("pre-rotation open copy pool must fail verification after token rotation");
    assert!(matches!(err_rotated_pool, StoreError::Corrupt(_)));

    // 8b. Refresh copy to `tok-v2` and verify concurrent `move_seal` vs waiting verifier.
    copy_tables_from_live();
    let rev2 = live_kr.root_key_info().expect("root info rev2").generation;
    run_superuser_sql(
        &copy_cluster,
        &format!(
            "SET LOCAL umbel.mode = 'admin'; \
             DELETE FROM umbel_keyring.move_reservations; \
             INSERT INTO umbel_keyring.move_reservations (id, move_id, created_at, revision) \
             VALUES (1, 'open:mv-verify:tok-v2', 1760000001000, {rev2});"
        ),
    );
    let rep_open_v2 =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_open_v2)
            .expect("refreshed open v2 reservation verifies");
    let snap_open_v2 = rep_open_v2.snapshot();
    live_kr
        .record_backup_verified_if_current(1_760_000_001_180, &snap_open_v2)
        .expect("stamp while open v2");

    // Hold an uncommitted `move_seal` transaction (holding exclusive `"umbel_keyring:root"` lock),
    // spawn a verifier thread, wait deterministically via `pg_locks` until the verifier is blocked
    // on that advisory lock, then commit `move_seal`.
    let (root_k1, root_k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
    let root_k1_oid = u32::from_be_bytes(root_k1.to_be_bytes());
    let root_k2_oid = u32::from_be_bytes(root_k2.to_be_bytes());
    let verifier_pool = live_pool.clone();
    let verifier_ks = ks.clone();
    let verifier_clock = clock.clone();
    let verifier_snap = snap_open_v2.clone();
    let seal_pool = live_pool.inner().clone();
    let poll_pool = live_pool.inner().clone();
    let (verifier_err, waiter_observed) = live_pool
        .runtime()
        .block_on(async move {
            let mut seal_client = seal_pool.get().await.expect("seal client");
            let seal_tx = begin_write_tx(&mut seal_client, TxMode::Admin)
                .await
                .expect("begin seal tx");
            seal_tx
                .query_one("SELECT umbel_keyring.move_seal('mv-verify', 'tok-v2')", &[])
                .await
                .expect("execute uncommitted move_seal");

            let handle = std::thread::spawn(move || {
                let kr =
                    PostgresKeyring::new(verifier_pool, verifier_ks).with_clock(verifier_clock);
                kr.record_backup_verified_if_current(1_760_000_001_200, &verifier_snap)
            });

            // Wait until PostgreSQL reports the verifier waiting (NOT granted) on `(root_k1, root_k2)`.
            let mut saw_waiter = false;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while std::time::Instant::now() < deadline {
                let poll_client = poll_pool.get().await.expect("poll client");
                let waiting: bool = poll_client
                    .query_one(
                        "SELECT EXISTS ( \
                             SELECT 1 FROM pg_catalog.pg_locks \
                             WHERE locktype OPERATOR(pg_catalog.=) 'advisory' \
                               AND classid OPERATOR(pg_catalog.=) $1 \
                               AND objid OPERATOR(pg_catalog.=) $2 \
                               AND NOT granted \
                         )",
                        &[&root_k1_oid, &root_k2_oid],
                    )
                    .await
                    .expect("query pg_locks")
                    .get(0);
                if waiting {
                    saw_waiter = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }

            seal_tx.commit().await.expect("commit move_seal");
            let res = handle.join().expect("join verifier thread");
            Ok::<_, StoreError>((res, saw_waiter))
        })
        .expect("concurrent seal race harness");
    assert!(
        waiter_observed,
        "verifier thread must be observed waiting on umbel_keyring:root before move_seal commits"
    );
    match verifier_err {
        Err(StoreError::Conflict { current }) => {
            let msg = current.unwrap_or_default();
            assert!(
                msg.contains("move reservation"),
                "waiting verifier must reject via fresh-snapshot move reservation check, got: {msg}"
            );
        }
        other => panic!(
            "waiting verifier must fail with Conflict after concurrent move_seal, got: {other:?}"
        ),
    }
    assert_eq!(
        live_kr
            .root_key_info()
            .expect("root info after concurrent seal")
            .last_verified_at_ms,
        None,
        "concurrent move_seal must clear last_verified_at and waiting verifier must not re-stamp it"
    );
    let ctx_sealed = live_kr.live_verify_context().expect("live ctx sealed");
    assert!(
        ctx_sealed
            .live_move_reservation
            .as_deref()
            .is_some_and(|s| s.starts_with("sealed:mv-verify:")),
        "expected sealed:mv-verify:<rev>, got {:?}",
        ctx_sealed.live_move_reservation
    );
    let err_stale_pool =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_sealed)
            .expect_err("open copy pool must fail verification against sealed live keyring");
    assert!(matches!(err_stale_pool, StoreError::Corrupt(_)));

    // 9. Release live move reservation and downgrade copy to legacy v2 schema (no move_reservations
    //    table/functions): v2 restored pool MUST still verify cleanly against live v3 when idle.
    run_superuser_sql(
        &live_cluster,
        "SET LOCAL umbel.mode = 'admin'; \
         SELECT umbel_keyring.move_release_sealed('mv-verify', 'tok-v2');",
    );
    run_superuser_sql(
        &copy_cluster,
        "DROP FUNCTION umbel_keyring.move_verification_status(); \
         DROP FUNCTION umbel_keyring.move_status(); \
         DROP TABLE umbel_keyring.move_reservations; \
         UPDATE umbel_keyring.schema_version SET version = 2 WHERE id = 1;",
    );
    let ctx_idle = live_kr.live_verify_context().expect("live ctx idle");
    assert_eq!(ctx_idle.live_move_reservation, None);
    let rep_v2_pool =
        verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx_idle)
            .expect("restored legacy v2 pool must verify cleanly against idle v3 live keyring");
    assert_eq!(rep_v2_pool.schema_version, 2);
    assert_eq!(rep_v2_pool.verified_move_reservation, None);
}
