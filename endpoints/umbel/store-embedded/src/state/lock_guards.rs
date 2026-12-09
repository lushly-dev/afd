//! OS advisory file-lock guards for embedded host-state stores (#4635).

/// Shared OS lock guard held by every local state writer (`FileKeys`, `FileCursors`,
/// `FileEventLog`, workspace state initialization, and all five SQLite state stores) so
/// `store-move --state`'s exclusive lock on `state/locks/state-move.lock` freezes ALL local writes
/// — including first-time creation of absent key files, SQLite databases, and cursor files — and
/// every writer fails closed once `state/state-move.json` or `state/state-moved.json` is written.
pub struct StateMoveWriteGuard {
    file: std::fs::File,
}

impl StateMoveWriteGuard {
    pub(super) fn new(file: std::fs::File) -> Self {
        Self { file }
    }
}

impl Drop for StateMoveWriteGuard {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs (#4635), and so Windows releases the lock immediately.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// OS lock guard fencing live `single`-mode servers against `store-move --state`:
/// - Each live `single`-mode server (`HttpServer::serve`, `Host::serve_stdio`) holds a shared
///   lock via [`super::acquire_single_serve_guard`] (concurrent listeners do not conflict).
/// - `store-move --state` takes an exclusive non-blocking lock via
///   [`super::try_lock_no_single_serve`], refusing to migrate while any `single`-mode server is
///   running.
pub struct SingleServeGuard {
    file: std::fs::File,
}

impl SingleServeGuard {
    pub(super) fn new(file: std::fs::File) -> Self {
        Self { file }
    }
}

impl Drop for SingleServeGuard {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs (#4635), and so Windows releases the lock immediately.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::super::*;

    #[test]
    fn dropped_single_serve_and_state_write_guards_release_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");

        let serve = acquire_single_serve_guard(&state_dir).unwrap();
        assert!(try_lock_no_single_serve(&state_dir).is_err());
        drop(serve);
        let exclusive = try_lock_no_single_serve(&state_dir).unwrap();
        assert!(acquire_single_serve_guard(&state_dir).is_err());
        drop(exclusive);
        assert!(acquire_single_serve_guard(&state_dir).is_ok());

        let write = acquire_state_write_guard(&state_dir, "test").unwrap();
        let lock_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(state_dir.join(STATE_MOVE_LOCK_REL))
            .unwrap();
        assert!(lock_file.try_lock().is_err());
        drop(write);
        lock_file.try_lock().unwrap();
        let _ = lock_file.unlock();
    }

    /// A child forked from another thread shares open file descriptions until it execs, so
    /// closing a lock guard's file without unlocking first leaves the flock held for that window
    /// (#4635, #4628).
    #[cfg(unix)]
    #[test]
    fn dropped_state_lock_guards_are_free_while_another_thread_spawns() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{Duration, Instant};

        struct Stop(Arc<AtomicBool>);
        impl Drop for Stop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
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

        let mut held_after_drop = 0_u32;
        for _ in 0..5_000 {
            drop(acquire_single_serve_guard(&state_dir).unwrap());
            if try_lock_no_single_serve(&state_dir).is_err() {
                held_after_drop += 1;
                let deadline = Instant::now() + Duration::from_secs(5);
                while try_lock_no_single_serve(&state_dir).is_err() {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::yield_now();
                }
            }

            drop(acquire_state_write_guard(&state_dir, "test").unwrap());
            let probe = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(state_dir.join(STATE_MOVE_LOCK_REL))
                .unwrap();
            match probe.try_lock() {
                Ok(()) => {
                    let _ = probe.unlock();
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    held_after_drop += 1;
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while matches!(probe.try_lock(), Err(std::fs::TryLockError::WouldBlock)) {
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::yield_now();
                    }
                    let _ = probe.unlock();
                }
                Err(std::fs::TryLockError::Error(err)) => panic!("probe state-move lock: {err}"),
            }
        }

        drop(stop);
        assert!(spawner.join().unwrap() > 0, "no child was spawned");
        assert_eq!(held_after_drop, 0, "drops whose lock was still held");
    }
}
