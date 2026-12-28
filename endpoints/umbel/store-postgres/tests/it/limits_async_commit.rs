//! D244: rate-limit writes commit without waiting for their WAL flush, transaction-locally, and
//! the verified window caches are cleared after the database restarts or recovers from a crash
//! (which can reuse lost transaction ids and `limit_delete_gen` values the caches key on).

use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use umbel_store::state::{Admission, LimitStore};
use umbel_store_postgres::{PgLimitStore, PgPool, PgStateContext};
use umbel_testkit_pg::PgCluster;

use crate::state_hardening::setup_hardening_env_durable;
use crate::support::runtime_tcp_config;

const NOW: i64 = 1_750_000_000_000;
const WINDOW_MS: i64 = 600_000;

fn pooled_synchronous_commit(ctx: &PgStateContext) -> String {
    let pool = ctx.pool();
    pool.runtime()
        .block_on({
            let inner = pool.inner().clone();
            async move {
                let client = inner.get().await.expect("pooled client");
                let row = client
                    .query_one("SHOW synchronous_commit", &[])
                    .await
                    .expect("SHOW synchronous_commit");
                Ok::<_, umbel_store::StoreError>(row.get::<_, String>(0))
            }
        })
        .expect("read pooled synchronous_commit")
}

#[test]
fn limit_writes_commit_without_flush_wait_for_their_own_transaction_only() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, shared_ctx, _stores) =
        setup_hardening_env_durable();
    // One connection, so the `SHOW` below runs on the very connection the limit writes used.
    let pool = PgPool::connect_runtime(runtime_tcp_config(&content).with_pool_size(1))
        .expect("one-connection pool");
    let ctx = PgStateContext::new(
        pool,
        Arc::clone(shared_ctx.keyring()),
        "pg".to_owned(),
        shared_ctx.schema().clone(),
        24,
    );

    let hits = PgLimitStore::new(ctx.clone());
    assert_eq!(hits.last_synchronous_commit(), None);
    assert_eq!(
        hits.hit("k-async", 10, WINDOW_MS, NOW).expect("hit"),
        Admission::Allowed
    );
    assert_eq!(
        hits.last_synchronous_commit().as_deref(),
        Some("off"),
        "a limit_hits admission must commit with synchronous_commit = off"
    );

    let bytes = PgLimitStore::new(ctx.clone());
    bytes
        .bytes_add("b-async", 64, WINDOW_MS, NOW)
        .expect("bytes_add");
    assert_eq!(
        bytes.last_synchronous_commit().as_deref(),
        Some("off"),
        "a limit_bytes sample must commit with synchronous_commit = off"
    );

    // `set_config(..., true)` is transaction-local: the connection that ran both limit writes
    // keeps the server default for the journal and every other state write.
    assert_eq!(pooled_synchronous_commit(&ctx), "on");
}

/// Crash one backend of `cluster` with SIGKILL, so the postmaster resets shared memory and runs
/// crash recovery (its start time does not change), then wait until it accepts queries again.
fn crash_backend_and_wait_for_recovery(cluster: &PgCluster) {
    let pid = thread::scope(|scope| {
        let handle = scope.spawn(|| {
            // Dies with the crash; its error is expected.
            let _ = cluster.run_sql_tcp(cluster.superuser(), "SELECT pg_catalog.pg_sleep(60);");
        });
        let deadline = Instant::now() + Duration::from_secs(20);
        let pid = loop {
            let out = cluster
                .run_sql_tcp(
                    cluster.superuser(),
                    "SELECT pid FROM pg_catalog.pg_stat_activity \
                     WHERE query LIKE 'SELECT pg_catalog.pg_sleep(60)%' \
                       AND pid <> pg_catalog.pg_backend_pid();",
                )
                .expect("find sleeping backend");
            if let Some(pid) = out.lines().map(str::trim).find(|l| !l.is_empty()) {
                break pid.to_owned();
            }
            assert!(Instant::now() < deadline, "sleeping backend never appeared");
            thread::sleep(Duration::from_millis(50));
        };
        let status = Command::new("kill")
            .args(["-9", &pid])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -9 {pid} failed");
        handle.join().expect("sleeper thread");
        pid
    });
    let deadline = Instant::now() + Duration::from_secs(60);
    while cluster
        .run_sql_tcp(cluster.superuser(), "SELECT 1;")
        .is_err()
    {
        assert!(
            Instant::now() < deadline,
            "cluster did not recover after killing backend {pid}"
        );
        thread::sleep(Duration::from_millis(200));
    }
}

/// The two parts of D244's server start marker: `pg_postmaster_start_time()` and
/// `pg_stat_archiver.stats_reset`.
fn server_start_marker(cluster: &PgCluster) -> (String, String) {
    let read = |sql: &str| {
        cluster
            .run_sql_tcp(cluster.superuser(), sql)
            .expect("read server start marker")
            .trim()
            .to_owned()
    };
    (
        read("SELECT pg_catalog.pg_postmaster_start_time();"),
        read("SELECT stats_reset FROM pg_catalog.pg_stat_archiver;"),
    )
}

#[test]
fn crash_recovery_clears_the_limit_window_caches_before_their_next_use() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, ctx, _stores) = setup_hardening_env_durable();
    // Separate stores, so each path's own marker check is what clears its cache.
    let hits = PgLimitStore::new(ctx.clone());
    let bytes = PgLimitStore::new(ctx.clone());

    for i in 0..3 {
        assert_eq!(
            hits.hit("k-crash", 1_000, WINDOW_MS, NOW + i)
                .expect("seed hit"),
            Admission::Allowed
        );
        bytes
            .bytes_add("b-crash", 10, WINDOW_MS, NOW + i)
            .expect("seed bytes");
    }
    assert_eq!(
        bytes
            .bytes_admit("b-crash", 1_000_000, WINDOW_MS, NOW + 5)
            .expect("load bytes window"),
        Admission::Allowed
    );
    // Warm: the next admission on each path takes the cached fast path, with no reconciliation.
    let (_, hits_fast_before, hits_rec_before) = hits.window_cache_stats();
    hits.hit("k-crash", 1_000, WINDOW_MS, NOW + 10)
        .expect("warm hit");
    let hits_warm = hits.window_cache_stats();
    assert_eq!(
        (hits_warm.1, hits_warm.2),
        (hits_fast_before + 1, hits_rec_before),
        "a warm hit must take the fast path"
    );
    let (_, bytes_fast_before, bytes_rec_before) = bytes.window_cache_stats();
    bytes
        .bytes_admit("b-crash", 1_000_000, WINDOW_MS, NOW + 10)
        .expect("warm bytes_admit");
    let bytes_warm = bytes.window_cache_stats();
    assert_eq!(
        (bytes_warm.1, bytes_warm.2),
        (bytes_fast_before + 1, bytes_rec_before),
        "a warm bytes_admit must take the fast path"
    );

    let (started_before, reset_before) = server_start_marker(&content);
    crash_backend_and_wait_for_recovery(&content);
    let (started_after, reset_after) = server_start_marker(&content);
    // A backend crash restarts the backends, not the postmaster, so only `stats_reset` can show
    // it. Crash recovery resetting it is undocumented PostgreSQL behaviour that D244 relies on:
    // this is its canary on every major CI runs.
    assert_eq!(
        started_after, started_before,
        "a backend crash must leave pg_postmaster_start_time() unchanged"
    );
    assert!(
        !reset_before.is_empty(),
        "pg_stat_archiver.stats_reset must be set before the crash"
    );
    assert_ne!(
        reset_after, reset_before,
        "crash recovery must reset pg_stat_archiver.stats_reset"
    );

    // Other writers move the transaction ids past every snapshot the caches hold, as a busy
    // server does while this host waits: the caches' own snapshot checks then pass, so only the
    // server start marker shows the crash.
    content
        .run_sql_tcp(
            content.superuser(),
            "DO $$ BEGIN FOR i IN 1..200 LOOP \
                 PERFORM pg_catalog.pg_current_xact_id(); COMMIT; \
             END LOOP; END $$;",
        )
        .expect("advance transaction ids");

    // Pooled connections died with the crash: retry until each path's call goes through.
    let admitted = retry_after_recovery(|| hits.hit("k-crash", 1_000, WINDOW_MS, NOW + 20));
    assert_eq!(admitted, Admission::Allowed);
    let hits_after = hits.window_cache_stats();
    assert_eq!(
        hits_after.1, hits_warm.1,
        "the first hit after crash recovery must not trust the cached window"
    );
    assert!(
        hits_after.2 > hits_warm.2,
        "the first hit after crash recovery must reconcile every row"
    );

    let admitted =
        retry_after_recovery(|| bytes.bytes_admit("b-crash", 1_000_000, WINDOW_MS, NOW + 20));
    assert_eq!(admitted, Admission::Allowed);
    let bytes_after = bytes.window_cache_stats();
    assert_eq!(
        bytes_after.1, bytes_warm.1,
        "the first bytes_admit after crash recovery must not trust the cached window"
    );
    assert!(
        bytes_after.2 > bytes_warm.2,
        "the first bytes_admit after crash recovery must reconcile every row"
    );
}

fn retry_after_recovery<T, E: std::fmt::Debug>(mut call: impl FnMut() -> Result<T, E>) -> T {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match call() {
            Ok(value) => return value,
            Err(err) => {
                assert!(
                    Instant::now() < deadline,
                    "no call succeeded after recovery: {err:?}"
                );
                thread::sleep(Duration::from_millis(100));
            }
        }
    }
}
