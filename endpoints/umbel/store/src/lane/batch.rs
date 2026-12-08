//! A batch of declared puts (#4534): what [`crate::DocumentStore::put_declared_records`] takes,
//! and which failures are one put's own.

use serde_json::Value;

use super::{LaneWrite, RecordDecl};
use crate::{Envelope, Expect, StoreError};

/// One put of a batch ([`crate::DocumentStore::put_declared_records`]): the arguments of one
/// [`crate::DocumentStore::put_declared_record`] but the namespace and the writer, which the
/// batch shares (#4534).
#[derive(Debug, Clone, PartialEq)]
pub struct DeclaredPutItem {
    /// The record's declared kind.
    pub decl: RecordDecl,
    /// The record's id.
    pub id: String,
    /// The record's body.
    pub body: Value,
    /// The record's envelope.
    pub envelope: Envelope,
    /// What the put expects of the stored record.
    pub expect: Expect,
    /// What the host adds to the put.
    pub lane: LaneWrite,
}

/// Whether a put's failure is the put's own refusal, which a batch reports for that put and
/// goes on, rather than a failure of the store, which ends the batch with nothing written
/// (#4534).
#[must_use]
pub fn refuses_one_put(error: &StoreError) -> bool {
    !matches!(
        error,
        StoreError::Busy | StoreError::Io(_) | StoreError::Corrupt(_)
    )
}
