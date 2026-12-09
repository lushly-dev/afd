//! Regression test for F8b review finding #12: detaching a task at lead time
//! (`detach_sync_task`) removes its waiter without marking the pass
//! `direct = true`, so cancelling the remaining task still stops the pass.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::{Connector, Provider, ProviderError};
use loam_mail::store::AccountRow;
use loam_mail::sync::Options;
use loam_mail::work::{Accounts, WithdrawOutcome, Worker};
use tokio::sync::Notify;

struct BlockOnSecondConnect {
    calls: AtomicUsize,
    entered: Notify,
    release: Notify,
    released: AtomicBool,
}

impl BlockOnSecondConnect {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            entered: Notify::new(),
            release: Notify::new(),
            released: AtomicBool::new(false),
        })
    }

    async fn wait_entered(&self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.calls.load(Ordering::SeqCst) < 2 {
            assert!(Instant::now() < deadline, "timed out waiting for 2nd sync");
            tokio::select! {
                () = self.entered.notified() => {}
                () = tokio::time::sleep(Duration::from_millis(10)) => {}
            }
        }
    }

    fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
        self.release.notify_waiters();
    }
}

#[async_trait]
impl Connector for BlockOnSecondConnect {
    async fn connect(&self, _account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        if n == 2 {
            self.entered.notify_waiters();
            while !self.released.load(Ordering::SeqCst) {
                self.release.notified().await;
            }
        }
        Err(ProviderError::SignIn)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn detach_sync_task_allows_remaining_task_to_stop_pass() {
    let dir = tempfile::tempdir().unwrap();
    let home = Home::at(dir.path().join("data"));
    let connector = BlockOnSecondConnect::new();
    let engine = Arc::new(
        Engine::new(Some(home))
            .with_connector(connector.clone())
            .with_sync_options(Options {
                backoff: Duration::ZERO,
                every: Duration::from_secs(3600),
                ..Options::default()
            }),
    );
    let account_id = engine
        .with_store(|store| store.add_account("icloud", "u@example.com", 0))
        .unwrap();
    let worker = Worker::start(&engine);

    // Wait for initial scheduled pass to finish.
    let deadline = Instant::now() + Duration::from_secs(5);
    while engine.work().status()["sync"]["last"].is_null()
        || !engine.work().status()["sync"]["running"].is_null()
    {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for initial pass"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Merge two tasks onto the same queued pass, then let the worker start it.
    let paused = engine.work().pause().expect("worker idle");
    let first = engine.work().ask_sync_task(Accounts::One(account_id.0));
    let second = engine.work().ask_sync_task(Accounts::One(account_id.0));
    assert_eq!(first.pass_id, second.pass_id);
    drop(paused);
    connector.wait_entered().await;

    // Detaching `first` must not mark the pass `direct = true`, so cancelling
    // `second` still stops the pass.
    engine
        .work()
        .detach_sync_task(first.pass_id, first.waiter_id);
    assert_eq!(
        engine
            .work()
            .withdraw_sync_task(second.pass_id, second.waiter_id),
        WithdrawOutcome::Stopped
    );

    connector.release();
    worker.stop().await;
}
