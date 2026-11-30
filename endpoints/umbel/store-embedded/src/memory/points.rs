//! Named crash and failure points (phase 3 section 7.4), compiled in only with the `testkit`
//! feature. `UMBEL_TEST_CRASH_AT=<point>` aborts the process there, as a crash would, leaving the
//! operating system's cache intact; `UMBEL_TEST_FAIL_AT=<point>` makes that step answer an I/O
//! error. Without the feature both are no-ops.
//!
//! The points: `provision-keys` (the key file renamed, the store id not committed), `write-keys`
//! (keys committed, memory not), `forget-1` to `forget-5` (after each step of section 5.4's
//! order), `purge-2` to `purge-4`, `backup-copy` (partway through the copy), `rebuild` (partway
//! through the rebuild on open), `forget-keys` (the conformance suite's name for `forget-2`), `erasure-before-keys` (its name
//! for `forget-1` and `erase-1`) and
//! `import-memory` (an import's memory half, before it commits).

use crate::error::Fail;

/// The variable naming the point at which to abort.
#[cfg(feature = "testkit")]
pub(crate) const CRASH_AT: &str = "UMBEL_TEST_CRASH_AT";
/// The variable naming the step that answers an I/O error.
#[cfg(feature = "testkit")]
pub(crate) const FAIL_AT: &str = "UMBEL_TEST_FAIL_AT";

/// Abort here when `UMBEL_TEST_CRASH_AT` names `point`. Core dumps are turned off first, so the
/// abort leaves no `core` file in the working directory where `ulimit -c` allows one, as in a
/// container (#2898); a failure to turn them off does not stop the abort.
#[inline]
pub(crate) fn crash(point: &str) {
    #[cfg(feature = "testkit")]
    if std::env::var(CRASH_AT).as_deref() == Ok(point) {
        // The conformance suite's evidence that the process stopped here and not elsewhere
        // (`umbel_store::conformance::CRASH_LINE`), on standard error so no protocol stream
        // carries it.
        eprintln!("UMBEL-CRASH-AT {point}");
        let _ = umbel_process::disable_core_dumps();
        std::process::abort();
    }
    let _ = point;
}

/// An I/O error here when `UMBEL_TEST_FAIL_AT` names `point`.
#[inline]
pub(crate) fn fail(point: &str) -> Result<(), Fail> {
    #[cfg(feature = "testkit")]
    if std::env::var(FAIL_AT).as_deref() == Ok(point) {
        return Err(umbel_store::StoreError::Io(format!("{FAIL_AT}={point}")).into());
    }
    let _ = point;
    Ok(())
}
