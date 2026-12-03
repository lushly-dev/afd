//! PostgreSQL-backed integration tests for PR 2 (`verify_pg_keyring_pool`, `live_verify_context`,
//! and `record_backup_verified_if_current`).

use std::process::Command;
use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store_postgres::{
    ATTEST_KEY, KeyService, KeyringBackend, NAMING_KEY, PostgresKeyring, STATE_LOOKUP_KEY,
    TestClock, TestKeyService, TxMode, begin_write_tx, migrate_keyring, verify_pg_keyring_pool,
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

    // 5. Populated v2 `state_binding` row verifies cleanly on restored pool.
    run_superuser_sql(
        &copy_cluster,
        "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 2, 'nonce-ok', 1760000000900);",
    );
    verify_pg_keyring_pool(&copy_pool, ks.as_ref(), &naming, &expected, &ctx2)
        .expect("restored pool with valid state_binding row verifies cleanly");
}
