//! The held `.cache-sweep.lock` of [`super::cache`].

use std::fs::File;

/// `.cache-sweep.lock`, held: unlocked explicitly when dropped. A lock belongs to the open file
/// description, so a child that another thread forks while it is held keeps a descriptor of it
/// until it execs, and closing this one alone would leave the lock held that long. An opener's
/// sweep then skipped (#4071); `flock(LOCK_UN)` releases it whoever else holds the description.
pub(super) struct HeldSweepLock(pub(super) File);

impl Drop for HeldSweepLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}
