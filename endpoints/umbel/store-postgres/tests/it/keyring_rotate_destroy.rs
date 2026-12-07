//! `store-root-rotate`'s post-commit destruction of the retired root (`#4110`): it waits on a held
//! keyring root lock as the resume path does (`#3938`), and when the reference check refuses, the
//! rotation still reports the committed rotation so the operator does not rotate again.

use std::sync::Arc;
use std::sync::mpsc;
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store_postgres::{
    AdvisoryNamespace, KeyService, KeyState, KeyringBackend, PostgresKeyring, TestClock,
    TestKeyService, advisory_lock_key, host_key_name, migrate_keyring,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

/// Arm `keyring`'s next rotation to stop after its commit, signal on the returned receiver, and
/// go on to destroy the retired root once the returned sender is sent to.
fn stop_after_commit(keyring: &PostgresKeyring) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
    let (reached, at_seam) = mpsc::channel();
    let (go, gone) = mpsc::channel::<()>();
    keyring.set_next_before_rotated_root_destroy(move || {
        let _ = reached.send(());
        let _ = gone.recv();
    });
    (at_seam, go)
}

#[test]
fn rotated_root_destruction_waits_on_the_root_lock_and_reports_a_refusal_as_committed() {
    let cluster = PgCluster::start().expect("keyring cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    migrate_keyring(&admin, cluster.runtime().user()).expect("migrate keyring");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let keyring = Arc::new(PostgresKeyring::new(pool.clone(), ks.clone()).with_clock(clock));
    let _ = keyring
        .get_or_create_long_lived(&host_key_name("http.token"))
        .expect("bootstrap the root and a host key");
    let admin = Arc::new(admin);

    // 1. Another session holds the keyring root lock between the commit and the destruction, as
    //    a root rotation or a long-lived key write does until it commits: the destruction waits.
    let first = keyring
        .root_key_info()
        .expect("root")
        .handle
        .expect("a root handle");
    let (at_seam, go) = stop_after_commit(&keyring);
    let rotating = {
        let keyring = Arc::clone(&keyring);
        let admin = Arc::clone(&admin);
        std::thread::spawn(move || keyring.rotate_root_key_with_partial(&admin))
    };
    at_seam
        .recv_timeout(Duration::from_secs(30))
        .expect("the rotation committed");
    let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
    let holder = pool
        .connect_dedicated()
        .expect("dedicated root lock holder");
    holder
        .with_client(move |cm| async move {
            let c = cm.lock().await;
            c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&k1, &k2])
                .await
                .expect("lock keyring root");
            Ok(())
        })
        .expect("hold the keyring root lock");
    go.send(()).unwrap();
    let waiters = || -> i64 {
        let inner = pool.inner().clone();
        pool.runtime()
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
            !rotating.is_finished(),
            "the rotation destroyed the retired root without waiting on the root lock: {:?}",
            rotating
                .join()
                .map(|r| r.map(|report| report.previous_state))
        );
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the destruction never waited on the root lock"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        ks.state(&first).unwrap(),
        KeyState::Active,
        "the retired root must outlive the held root lock"
    );
    drop(holder);
    let report = rotating
        .join()
        .expect("rotation thread")
        .expect("the rotation finishes once the lock is released");
    assert_eq!(report.previous_handle, first);
    assert_eq!(report.previous_state, Some(KeyState::Destroyed));
    assert_eq!(ks.state(&first).unwrap(), KeyState::Destroyed);

    // 2. The reference check refuses, here because the retired root is no longer scheduled for
    //    destruction: the rotation has committed, so its error still carries the committed report.
    let second = report.new_handle;
    let (at_seam, go) = stop_after_commit(&keyring);
    let rotating = {
        let keyring = Arc::clone(&keyring);
        let admin = Arc::clone(&admin);
        std::thread::spawn(move || keyring.rotate_root_key_with_partial(&admin))
    };
    at_seam
        .recv_timeout(Duration::from_secs(30))
        .expect("the second rotation committed");
    cluster
        .run_sql_tcp(
            cluster.admin(),
            "SET umbel.mode = 'admin'; \
             DELETE FROM umbel_keyring.pending_key_destructions WHERE kind = 'root'",
        )
        .expect("unschedule the retired root");
    go.send(()).unwrap();
    let refused = rotating
        .join()
        .expect("rotation thread")
        .expect_err("the reference check refuses");
    assert!(
        matches!(refused.error, StoreError::Corrupt(ref m) if m.contains("not scheduled")),
        "{:?}",
        refused.error
    );
    assert!(!refused.commit_unknown);
    let committed = refused
        .committed
        .expect("a refusal after the commit reports the committed rotation");
    assert_eq!(committed.previous_handle, second);
    assert_eq!(committed.previous_state, Some(KeyState::Active));
    assert_eq!(
        keyring.root_key_info().expect("root").handle,
        Some(committed.new_handle),
        "the new root is live"
    );
    assert_eq!(
        ks.state(&second).unwrap(),
        KeyState::Active,
        "a refused destruction destroys nothing"
    );
}
