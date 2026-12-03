//! Clock abstraction for PostgreSQL keyring timestamps, rotation scheduling, and
//! deterministic erasure-horizon tests (phase 6 specification, sections 4.7 and 8.2).
//!
//! Production callers use [`SystemClock`] (wall-clock UTC milliseconds). Host commands pass
//! [`FixedClock`] from `CommandContext::clock()`. `testkit` builds additionally expose
//! [`TestClock`], an advanceable atomic clock shared across [`crate::PostgresKeyring`],
//! [`crate::FilesKeyring`], [`crate::PgKeyAdmin`], and [`crate::TestKeyService`].

use std::sync::Arc;
#[cfg(feature = "testkit")]
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds per hour (`3_600_000`).
pub const MS_PER_HOUR: i64 = 3_600_000;
/// Milliseconds per day (`86_400_000`).
pub const MS_PER_DAY: i64 = 86_400_000;

/// Wall-clock source returning Unix epoch milliseconds.
pub trait PgClock: Send + Sync {
    /// Current time in Unix epoch milliseconds.
    fn now_ms(&self) -> i64;
}

/// Production wall-clock [`PgClock`] backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl PgClock for SystemClock {
    fn now_ms(&self) -> i64 {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        i64::try_from(millis).unwrap_or(i64::MAX)
    }
}

/// Shared default [`SystemClock`] instance.
#[must_use]
pub fn system_clock() -> Arc<dyn PgClock> {
    Arc::new(SystemClock)
}

/// Fixed-timestamp [`PgClock`] returning one constant Unix millisecond instant.
#[derive(Debug, Clone, Copy)]
pub struct FixedClock(i64);

impl FixedClock {
    /// Create a [`FixedClock`] pinned to `now_ms`.
    #[must_use]
    pub const fn new(now_ms: i64) -> Self {
        Self(now_ms)
    }
}

impl PgClock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

/// Advanceable in-process test clock compiled only with the `testkit` feature.
#[cfg(feature = "testkit")]
#[derive(Debug)]
pub struct TestClock(AtomicI64);

#[cfg(feature = "testkit")]
impl TestClock {
    /// Create a [`TestClock`] initialized to `initial_ms` (Unix epoch milliseconds).
    #[must_use]
    pub const fn new(initial_ms: i64) -> Self {
        Self(AtomicI64::new(initial_ms))
    }

    /// Create a [`TestClock`] initialized to the current wall-clock time.
    #[must_use]
    pub fn from_system_now() -> Self {
        Self::new(SystemClock.now_ms())
    }

    /// Set the clock directly to `ms` (Unix epoch milliseconds).
    pub fn set_ms(&self, ms: i64) {
        self.0.store(ms, Ordering::SeqCst);
    }

    /// Advance the clock by `delta_ms` milliseconds and return the new timestamp.
    pub fn advance_ms(&self, delta_ms: i64) -> i64 {
        let mut next = 0i64;
        let _ = self
            .0
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                next = cur.saturating_add(delta_ms);
                Some(next)
            });
        next
    }

    /// Advance the clock by `hours` hours and return the new timestamp.
    pub fn advance_hours(&self, hours: u64) -> i64 {
        let delta = i64::try_from(hours)
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_HOUR);
        self.advance_ms(delta)
    }

    /// Advance the clock by `days` days and return the new timestamp.
    pub fn advance_days(&self, days: u64) -> i64 {
        let delta = i64::try_from(days)
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_DAY);
        self.advance_ms(delta)
    }
}

#[cfg(feature = "testkit")]
impl PgClock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}
