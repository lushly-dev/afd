use super::{build_heartbeat_future, run_post_admission_locked};
use std::sync::{Arc, Mutex};
use std::time::Duration;

type MaintSlot = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

#[test]
fn exit_watch_notifies_when_spawned_future_drops_before_first_poll() {
    let (tx, rx) = tokio::sync::watch::channel::<Option<String>>(None);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    // Exercise the production `build_heartbeat_future` constructor directly: spawn on a
    // current-thread runtime without ever entering `block_on`, then drop the runtime so the
    // production heartbeat future is dropped before its first poll.
    let revoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let revoked_bg = Arc::clone(&revoked);
    let clean_shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fut = build_heartbeat_future(
        Arc::new(|_| Ok(true)),
        Arc::new(move || {
            revoked_bg.store(true, std::sync::atomic::Ordering::Release);
        }),
        clean_shutdown,
        1,
        tokio::time::Instant::now(),
        tx,
    );
    let _handle = rt.spawn(fut);
    drop(rt);
    assert!(
        revoked.load(std::sync::atomic::Ordering::Acquire),
        "pre-poll drop must invoke on_revoke to close the @state pool"
    );
    let reason = rx
        .borrow()
        .clone()
        .expect("pre-poll drop of production heartbeat future must publish revocation reason");
    assert!(reason.contains("exited unexpectedly"), "got {reason}");
}

#[test]
fn clean_shutdown_abort_does_not_invoke_on_revoke() {
    let (tx, rx) = tokio::sync::watch::channel::<Option<String>>(None);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let revoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let revoked_bg = Arc::clone(&revoked);
    let clean_shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fut = build_heartbeat_future(
        Arc::new(|_| Ok(true)),
        Arc::new(move || {
            revoked_bg.store(true, std::sync::atomic::Ordering::Release);
        }),
        Arc::clone(&clean_shutdown),
        1,
        tokio::time::Instant::now(),
        tx,
    );
    let handle = rt.spawn(fut);
    clean_shutdown.store(true, std::sync::atomic::Ordering::Release);
    handle.abort();
    drop(rt);
    assert!(
        !revoked.load(std::sync::atomic::Ordering::Acquire),
        "clean lease shutdown abort must NEVER close the @state pool"
    );
    assert!(
        rx.borrow().is_none(),
        "clean lease shutdown abort must NEVER publish a revocation reason"
    );
}

#[test]
fn cancelled_startup_waiter_keeps_second_listener_blocked_during_recovery() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let one_shot: MaintSlot = Arc::new(Mutex::new(Some(Box::new(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }))));

        let lock1 = Arc::clone(&lock);
        let slot1 = Arc::clone(&one_shot);
        let task1 = tokio::spawn(async move {
            run_post_admission_locked(&lock1, move || {
                // Match production `take_post_admission_maintenance`: release the slot mutex
                // BEFORE invoking the callback so only the startup lock serializes listeners.
                let callback = slot1.lock().unwrap().take();
                if let Some(f) = callback {
                    f();
                }
                Ok(())
            })
            .await
        });
        // Wait until the blocking worker has taken the one-shot callback and entered recovery.
        tokio::task::spawn_blocking(move || entered_rx.recv().unwrap())
            .await
            .unwrap();
        // Cancel the first listener's awaiting future while recovery is still in flight.
        task1.abort();
        let _ = task1.await;

        // Directly assert the startup mutex itself stays locked by the blocking worker after the
        // awaiting future is cancelled (Astra B4).
        assert!(
            lock.try_lock().is_err(),
            "startup maintenance mutex must remain locked by the worker while recovery is running"
        );

        // A second listener arriving now sees an empty callback slot, yet MUST stay blocked
        // until the first worker's recovery finishes and drops its owned mutex guard.
        let lock2 = Arc::clone(&lock);
        let slot2 = Arc::clone(&one_shot);
        let mut task2 = tokio::spawn(async move {
            run_post_admission_locked(&lock2, move || {
                let callback = slot2.lock().unwrap().take();
                if let Some(f) = callback {
                    f();
                }
                Ok(())
            })
            .await
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(80), &mut task2)
                .await
                .is_err(),
            "second listener must stay blocked while cancelled waiter's recovery is still running"
        );
        release_tx.send(()).unwrap();
        task2
            .await
            .expect("second listener join")
            .expect("second listener completes cleanly once recovery finishes");
    });
}

#[test]
fn heartbeat_immediately_revokes_lease_on_conflict_and_invalid_authority_loss() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use umbel_store::StoreError;

    for (label, make_err) in [
        (
            "Conflict",
            Box::new(|| StoreError::Conflict {
                current: Some("authoritative @state writer fence mismatch".to_owned()),
            }) as Box<dyn Fn() -> StoreError + Send + Sync>,
        ),
        (
            "Invalid",
            Box::new(|| StoreError::Invalid("shared deployment authority lost".to_owned()))
                as Box<dyn Fn() -> StoreError + Send + Sync>,
        ),
    ] {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .start_paused(true)
            .build()
            .unwrap();
        let make_err = Arc::new(make_err);
        rt.block_on(async move {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_bg = Arc::clone(&calls);
            let err_bg = Arc::clone(&make_err);
            let pool_closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let pool_closed_bg = Arc::clone(&pool_closed);
            let (tx, mut rx) = tokio::sync::watch::channel::<Option<String>>(None);
            let fut = build_heartbeat_future(
                Arc::new(move |_| {
                    calls_bg.fetch_add(1, Ordering::AcqRel);
                    Err(err_bg())
                }),
                Arc::new(move || {
                    pool_closed_bg.store(true, Ordering::Release);
                }),
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
                1,
                tokio::time::Instant::now(),
                tx,
            );
            let handle = tokio::spawn(fut);
            // Advance virtual time just past a single 30s heartbeat interval (well below the 90s
            // lease safety budget) so auto-advance wakes the first heartbeat and immediately
            // terminates the loop on Conflict / Invalid without retrying.
            tokio::time::advance(Duration::from_secs(31)).await;
            rx.changed()
                .await
                .expect("revocation signal on first heartbeat failure");
            handle.await.expect("heartbeat task exited cleanly");
            assert!(
                pool_closed.load(Ordering::Acquire),
                "{label}: heartbeat must invoke on_revoke (pool.close()) immediately on authority loss"
            );
            assert_eq!(
                calls.load(Ordering::Acquire),
                1,
                "{label}: heartbeat must revoke immediately on first error without retrying"
            );
            let reason = rx.borrow().clone().expect("non-empty revocation reason");
            assert!(
                reason.contains("revoked by authority"),
                "{label}: unexpected revocation reason `{reason}`"
            );
        });
    }
}

#[test]
fn heartbeat_preserves_lease_across_transient_errors_within_budget() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use umbel_store::StoreError;

    for (label, make_err) in [
        (
            "Unavailable",
            Box::new(|| StoreError::Unavailable { retryable: true })
                as Box<dyn Fn() -> StoreError + Send + Sync>,
        ),
        (
            "Busy",
            Box::new(|| StoreError::Busy) as Box<dyn Fn() -> StoreError + Send + Sync>,
        ),
    ] {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .start_paused(true)
            .build()
            .unwrap();
        let make_err = Arc::new(make_err);
        rt.block_on(async move {
            let calls = Arc::new(AtomicUsize::new(0));
            let calls_bg = Arc::clone(&calls);
            let err_bg = Arc::clone(&make_err);
            let (tick_tx, tick_rx) = std::sync::mpsc::channel::<usize>();
            let (tx, rx) = tokio::sync::watch::channel::<Option<String>>(None);
            let pool_closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let pool_closed_bg = Arc::clone(&pool_closed);
            let fut = build_heartbeat_future(
                Arc::new(move |_| {
                    let n = calls_bg.fetch_add(1, Ordering::AcqRel);
                    let _ = tick_tx.send(n);
                    if n == 0 {
                        Err(err_bg())
                    } else if n == 1 {
                        Ok(true)
                    } else {
                        Ok(false)
                    }
                }),
                Arc::new(move || {
                    pool_closed_bg.store(true, Ordering::Release);
                }),
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
                1,
                tokio::time::Instant::now(),
                tx,
            );
            let handle = tokio::spawn(fut);
            // Yield once so `build_heartbeat_future` arms its initial `sleep_until(30s)`.
            tokio::task::yield_now().await;
            // First tick (30s): transient error -> must NOT revoke.
            // Second tick (60s): succeeds -> refreshes `last_confirmed`.
            // Third tick (90s): clean release (`Ok(false)`) -> exits without revocation.
            for expected in 0..3 {
                tokio::time::advance(Duration::from_secs(31)).await;
                // Poll `build_heartbeat_future` so it wakes from `sleep_until` and spawns `hb`.
                tokio::task::yield_now().await;
                // Wait synchronously on `std::sync::mpsc` so Tokio's paused clock cannot
                // auto-advance past the 90s deadline while `spawn_blocking` executes.
                let observed = tick_rx
                    .recv_timeout(Duration::from_secs(5))
                    .expect("heartbeat tick fired");
                assert_eq!(observed, expected);
                // Let the `spawn_blocking` JoinHandle resolve before yielding back to the loop.
                std::thread::sleep(Duration::from_millis(5));
                for _ in 0..4 {
                    tokio::task::yield_now().await;
                }
            }
            handle.await.expect("heartbeat task exited cleanly");
            assert_eq!(
                calls.load(Ordering::Acquire),
                3,
                "{label}: heartbeat must retry after transient error and succeed on next tick"
            );
            assert!(
                rx.borrow().is_none(),
                "{label}: transient error within 90s renewal budget must NEVER revoke lease, got {:?}",
                rx.borrow().as_ref()
            );
            assert!(
                !pool_closed.load(Ordering::Acquire),
                "{label}: transient error within budget must NEVER close the @state pool"
            );
        });
    }
}
