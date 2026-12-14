//! Host-state traits (phase 6 specification, sections 3.1, 5.2 and 5.3; D133, D145).
//!
//! Eight synchronous, object-safe, `Send + Sync` traits for the state a deployment shares across
//! processes (single-machine SQLite and files in `umbel-store-embedded`; sealed PostgreSQL tables
//! and keyring in `umbel-store-postgres`):
//!
//! - [`NonceStore`]: single-use nonces, relay evidence, gateway `jti`s and spent decisions;
//! - [`LimitStore`]: sliding-window request and read-byte rate limits;
//! - [`PersonStore`]: person decisions, browser logins and rendered preview pages;
//! - [`EventLog`]: the journal and each space's event stream, projected by the host's
//!   [`Projection`];
//! - [`CursorStore`]: per-space, per-principal, per-consumer event cursors;
//! - [`TaskStore`]: durable MCP task records, leases, owner bindings and expiry;
//! - [`UsageStore`]: content-free HTTP usage records and drop counters;
//! - [`KeyStore`]: race-safe host keys and HTTP bearer token.

pub mod cursors;
pub mod events;
pub mod keys;
pub mod limits;
pub mod nonces;
pub mod person;
pub mod tasks;
pub mod usage;

use std::fmt;

use crate::error::StoreError;

pub use cursors::{
    CURSOR_KEY_CHARS, CursorActor, CursorRecord, CursorStore, StoredCursor, check_cursor_key,
    check_cursor_keys,
};
pub use events::{
    CaughtUp, EventLog, EventTail, EventView, JournalAppend, JournalEntryView, JournalScan,
    LineError, Projection, ReadableCount, ReadableRange, ReadableScan, event_readable,
};
pub use keys::{KEY_BYTES, KeyStore, TOKEN_CHARS};
pub use limits::{Admission, LimitStore};
pub use nonces::{MAX_KEEP_MS, MAX_KEY_BYTES, NonceStore};
pub use person::{
    DECLARED_LEVEL, DecidedPage, Decision, DecisionStatus, DecisionTransition,
    KEEP_AFTER_EXPIRY_MS, LOCAL_LEVEL, LOCAL_NAMESPACE, LOGIN_START_TTL_MS, Login, LoginProof,
    LoginSnapshot, LoginStart, LoginStatus, MAX_DECISION_LIFE_MS, MAX_EXCLUDED,
    MAX_LIVE_LIST_LOGINS, MAX_LOGINS_PER_DECISION, NewDecision, NewListLogin, NewLogin, PageAction,
    PageChoice, PersonActorRef, PersonChainEntry, PersonDecisionFor, PersonStore, RenderPage,
    RenderTransition, RenderedPage, SeenPage, VERIFIED_LEVEL, VerifiedLogin, level_agrees,
    same_digest,
};
pub use tasks::{
    DEFAULT_TASK_RETENTION_MS, TASK_LOST_CODE, TaskAccessCheck, TaskAnswer, TaskClock,
    TaskCreateOutcome, TaskInput, TaskLease, TaskLimits, TaskQuestion, TaskRecord, TaskRenewal,
    TaskStatus, TaskStore, TaskUpdate, task_lost_result,
};
pub use usage::{DAY_MS, PURGE_BATCH, Readable, UsageCreation, UsagePage, UsageQuery, UsageStore};

/// Why a host-state store call failed. Every failure fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum StateError {
    /// Another process held the store past `store.lock_timeout_ms`. Retryable.
    Timeout {
        /// The store's name (e.g. `"nonces"`, `"limits"`, `"person"`, `"tasks"`, `"usage"`).
        store: &'static str,
    },
    /// The backing store is unreachable or lost its connection.
    Unavailable {
        /// The store's name.
        store: &'static str,
        /// Whether the caller may retry.
        retryable: bool,
        /// Diagnostic detail for the host log.
        message: String,
    },
    /// The caller passed an invalid key, name or shape.
    Invalid(String),
    /// Compare-and-set or expected head check failed due to a concurrent write.
    Conflict(String),
    /// Stored state is malformed or failed integrity verification.
    Corrupt {
        /// The store's name.
        store: &'static str,
        /// Diagnostic detail for the host log.
        message: String,
    },
    /// Any other storage failure (I/O, full disk, unwritable path).
    Failed {
        /// The store's name.
        store: &'static str,
        /// Diagnostic detail for the host log.
        message: String,
    },
    /// Stored state is of a version this build no longer reads; the operator migrates it
    /// (`umbel workspace migrate`). Not damage: a caller does not replace it.
    MigrationRequired {
        /// The store's name.
        store: &'static str,
        /// Diagnostic detail for the host log, naming what to do.
        message: String,
    },
    /// Stored state is of a version a newer build wrote; the operator upgrades. Not damage: a
    /// caller does not replace it.
    UpgradeRequired {
        /// The store's name.
        store: &'static str,
        /// Diagnostic detail for the host log, naming what to do.
        message: String,
    },
}

impl StateError {
    /// A [`StateError::Invalid`] from anything printable.
    pub fn invalid(reason: impl fmt::Display) -> Self {
        Self::Invalid(reason.to_string())
    }
}

impl fmt::Display for StateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout { store } => {
                write!(f, "state store `{store}` timed out waiting for a lock")
            }
            Self::Unavailable { store, message, .. } => {
                write!(f, "state store `{store}` is unavailable: {message}")
            }
            Self::Invalid(reason) => write!(f, "invalid state request: {reason}"),
            Self::Conflict(reason) => write!(f, "state store conflict: {reason}"),
            Self::Corrupt { store, message } => {
                write!(f, "state store `{store}` is corrupt: {message}")
            }
            Self::Failed { store, message } => {
                write!(f, "state store `{store}` failed: {message}")
            }
            Self::MigrationRequired { store, message } => {
                write!(f, "state store `{store}` needs a migration: {message}")
            }
            Self::UpgradeRequired { store, message } => {
                write!(f, "state store `{store}` needs a newer umbel: {message}")
            }
        }
    }
}

impl std::error::Error for StateError {}

impl From<StoreError> for StateError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Busy => Self::Timeout { store: "state" },
            StoreError::Unavailable { retryable } => Self::Unavailable {
                store: "state",
                retryable,
                message: "backend unavailable".to_owned(),
            },
            StoreError::Invalid(reason) => Self::Invalid(reason),
            StoreError::Conflict { current } => Self::Conflict(
                current.unwrap_or_else(|| "concurrent state modification".to_owned()),
            ),
            StoreError::Corrupt(message) => Self::Corrupt {
                store: "state",
                message,
            },
            other => Self::Failed {
                store: "state",
                message: other.to_string(),
            },
        }
    }
}

/// Result of a host-state store operation.
pub type StateResult<T> = std::result::Result<T, StateError>;
