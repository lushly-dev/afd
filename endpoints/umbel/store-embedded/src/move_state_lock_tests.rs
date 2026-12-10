//! `SpaceMoveLock` and `SpaceHandleLock` release their flock when dropped, even while another
//! thread spawns children (#4826).

use std::fs::{OpenOptions, TryLockError};
use std::path::Path;
use std::time::{Duration, Instant};

use super::*;

/// Whether `name` under `space_dir` is still locked by someone, as another process would see it:
/// waits up to 5 s for it to come free so one held drop does not hide the next.
fn held_after_drop(space_dir: &Path, name: &str) -> bool {
    let probe = OpenOptions::new()
        .read(true)
        .write(true)
        .open(space_dir.join(name))
        .unwrap();
    match probe.try_lock() {
        Ok(()) => {
            let _ = probe.unlock();
            false
        }
        Err(TryLockError::WouldBlock) => {
            let deadline = Instant::now() + Duration::from_secs(5);
            while matches!(probe.try_lock(), Err(TryLockError::WouldBlock)) {
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::yield_now();
            }
            let _ = probe.unlock();
            true
        }
        Err(TryLockError::Error(error)) => panic!("probe {name}: {error}"),
    }
}

#[test]
fn dropped_move_and_handle_locks_release_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let space = dir.path();
    let timeout = Duration::from_secs(5);

    let exclusive = lock_space_exclusive(space, timeout).unwrap();
    assert!(lock_space_shared(space, Duration::ZERO).is_err());
    drop(exclusive);
    let shared = lock_space_shared(space, Duration::ZERO).unwrap();
    assert!(lock_space_exclusive(space, Duration::ZERO).is_err());
    drop(shared);
    let existing = lock_existing_move_lock_shared(space, Duration::ZERO)
        .unwrap()
        .unwrap();
    drop(existing);
    assert!(!held_after_drop(space, MOVE_LOCK_FILE));

    let handle = lock_handle_exclusive(space, timeout).unwrap();
    assert!(try_lock_handle_shared(space).unwrap().is_none());
    drop(handle);
    let shared = try_lock_handle_shared(space).unwrap().unwrap();
    drop(shared);
    drop(lock_handle_shared(space, Duration::ZERO).unwrap());
    assert!(!held_after_drop(space, HANDLE_LOCK_FILE));
}

/// A child forked from another thread shares open file descriptions until it execs, so closing a
/// lock's file without unlocking first leaves the flock held for that window (#4826, as #4635 and
/// #4767 found for the state guards).
#[cfg(unix)]
#[test]
fn dropped_move_and_handle_locks_are_free_while_another_thread_spawns() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Stop(Arc<AtomicBool>);
    impl Drop for Stop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let space = dir.path();
    let timeout = Duration::from_secs(5);
    let stop = Stop(Arc::new(AtomicBool::new(false)));
    let spawner = std::thread::spawn({
        let stop = Arc::clone(&stop.0);
        move || {
            let mut spawned = 0_u32;
            while !stop.load(Ordering::Relaxed) {
                if std::process::Command::new("true").status().is_ok() {
                    spawned += 1;
                }
            }
            spawned
        }
    });

    let mut held = 0_u32;
    for _ in 0..2_500 {
        drop(lock_space_exclusive(space, timeout).unwrap());
        held += u32::from(held_after_drop(space, MOVE_LOCK_FILE));
        drop(lock_space_shared(space, timeout).unwrap());
        held += u32::from(held_after_drop(space, MOVE_LOCK_FILE));
        drop(lock_handle_shared(space, timeout).unwrap());
        held += u32::from(held_after_drop(space, HANDLE_LOCK_FILE));
        drop(try_lock_handle_shared(space).unwrap().unwrap());
        held += u32::from(held_after_drop(space, HANDLE_LOCK_FILE));
    }

    drop(stop);
    assert!(spawner.join().unwrap() > 0, "no child was spawned");
    assert_eq!(held, 0, "drops whose lock was still held");
}
