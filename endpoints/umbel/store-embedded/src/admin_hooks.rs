//! Test seams in [`crate::EmbeddedSpaceAdmin`]: a hook inside a freeze and a fault injected into
//! a check's reads past its gate (`#4110`). Compiled in only with the `testkit` feature; without
//! it each seam is a direct call.

use umbel_store::StoreError;

/// What a test runs inside a freeze, on the freezing thread, after the roll-forward of
/// interrupted erasures and before the freeze mark is written, while the freeze holds `move.lock`
/// exclusively ([`crate::EmbeddedSpaceAdmin::set_freeze_hook`]).
#[cfg(feature = "testkit")]
pub type FreezeHook = std::sync::Arc<dyn Fn() + Send + Sync>;

/// An error a test makes one of a check's reads answer past its gate, by the read's name, or
/// `None` to let the read run ([`crate::EmbeddedSpaceAdmin::set_check_fault`]). The names:
/// `integrity`, `change-log`, `index`, `access`, `head`, `index-applied`, `graph-applied` and
/// `memory`.
#[cfg(feature = "testkit")]
pub type CheckFault = std::sync::Arc<dyn Fn(&str) -> Option<StoreError> + Send + Sync>;

/// The seams one admin handle holds.
#[derive(Default)]
pub(crate) struct AdminHooks {
    #[cfg(feature = "testkit")]
    freeze: std::sync::Mutex<Option<FreezeHook>>,
    #[cfg(feature = "testkit")]
    check: std::sync::Mutex<Option<CheckFault>>,
}

#[cfg(feature = "testkit")]
fn take_clone<T: Clone>(slot: &std::sync::Mutex<Option<T>>) -> Option<T> {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
}

impl AdminHooks {
    #[cfg(feature = "testkit")]
    pub(crate) fn set_freeze(&self, hook: FreezeHook) {
        *self
            .freeze
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(hook);
    }

    #[cfg(feature = "testkit")]
    pub(crate) fn set_check(&self, fault: CheckFault) {
        *self
            .check
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(fault);
    }

    /// The freeze's seam between its roll-forward and its mark.
    #[inline]
    pub(crate) fn after_roll_forward(&self) {
        #[cfg(feature = "testkit")]
        if let Some(hook) = take_clone(&self.freeze) {
            hook();
        }
    }

    /// One of a check's reads past its gate, named `point`: `run`, unless a test's fault answers
    /// an error for it.
    #[inline]
    pub(crate) fn check_read<T>(
        &self,
        point: &str,
        run: impl FnOnce() -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        #[cfg(feature = "testkit")]
        if let Some(error) = take_clone(&self.check).and_then(|fault| fault(point)) {
            return Err(error);
        }
        let _ = point;
        run()
    }
}
