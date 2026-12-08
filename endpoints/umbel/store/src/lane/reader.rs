//! Who may read the record lane: a derivation read never does.

use crate::{Result, StoreError};

/// The record lane's refusal of a derivation read: the lane is never read without a reader, as
/// memory is not (D245: one answer both backends give, #4539 row 15).
#[must_use]
pub fn derivation_refused() -> StoreError {
    StoreError::invalid("the record lane refuses a derivation read")
}

/// Refuse `reader` when it is the derivation read ([`derivation_refused`]).
///
/// # Errors
/// [`StoreError::Invalid`] for a derivation reader.
pub fn refuse_derivation(reader: &crate::ReaderFilter) -> Result<()> {
    if reader.is_derivation() {
        Err(derivation_refused())
    } else {
        Ok(())
    }
}
