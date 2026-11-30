//! Embedded implementations of [`umbel_store::state`] host-state traits (phase 6 specification,
//! sections 3.1, 5.2 and 5.3; D133, D145), each over the file the host already keeps:
//!
//! - [`SqliteNonces`] (`NonceStore`) — `state/shared/nonces.sqlite3`
//! - [`SqliteLimits`] (`LimitStore`) — `state/shared/limits.sqlite3`
//! - [`SqlitePerson`] (`PersonStore`) — `state/shared/person.sqlite3`
//! - [`SqliteUsage`] (`UsageStore`) — `state/usage/usage.sqlite3`
//! - [`SqliteTasks`] (`TaskStore`) — `state/shared/tasks.sqlite3`
//! - [`FileKeys`] (`KeyStore`) — `state/keys/<name>.key` and `state/keys/<name>.token`
//! - [`FileCursors`] (`CursorStore`) — `state/spaces/<space>/cursors/<cursor-key>.json`
//! - [`FileEventLog`] (`EventLog`) — `state/journal.jsonl`, `state/journal/`, `state/lock` and
//!   each `state/spaces/<space>/` stream, index, lock and pending marks
//!
//! The SQLite stores need the `sqlite` feature; the three file stores are in every build, because
//! every host build keeps keys, cursors and its journal. The host has no other copy of any of
//! these files' code (#3284).

mod cursors;
pub mod events;
mod keys;
#[cfg(feature = "sqlite")]
mod limits;
#[cfg(feature = "sqlite")]
mod nonces;
#[cfg(feature = "sqlite")]
mod person;
#[cfg(feature = "sqlite")]
mod tasks;
#[cfg(feature = "sqlite")]
mod usage;

pub use cursors::FileCursors;
pub use events::{FileEventLog, JournalOptions, JournalSync};
pub use keys::FileKeys;
#[cfg(feature = "sqlite")]
pub use limits::SqliteLimits;
#[cfg(feature = "sqlite")]
pub use nonces::SqliteNonces;
#[cfg(feature = "sqlite")]
pub use person::SqlitePerson;
#[cfg(feature = "sqlite")]
pub use tasks::SqliteTasks;
#[cfg(feature = "sqlite")]
pub use usage::SqliteUsage;

#[cfg(feature = "sqlite")]
use std::path::Path;
#[cfg(feature = "sqlite")]
use std::time::{Duration, Instant};

#[cfg(feature = "sqlite")]
use rusqlite::{Connection, ErrorCode};
use umbel_store::state::{StateError, StateResult};

/// A space id: `^[a-z][a-z0-9-]{0,62}$`, never a path.
pub(crate) fn valid_space(space: &str) -> StateResult<()> {
    let mut chars = space.chars();
    let well_formed = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && space.len() <= 63
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if well_formed {
        Ok(())
    } else {
        Err(StateError::invalid(format!("`{space}` is not a space id")))
    }
}

/// Verify the current thread is allowed to run synchronous store I/O.
pub(crate) fn check_blocking(store: &'static str) -> StateResult<()> {
    umbel_store::blocking::check().map_err(|error| StateError::Invalid(format!("{store}: {error}")))
}

/// Map a `rusqlite::Error` to [`StateError`] for `store`.
#[cfg(feature = "sqlite")]
pub(crate) fn map_sql_state(store: &'static str, error: &rusqlite::Error) -> StateError {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => StateError::Timeout { store },
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => StateError::Corrupt {
            store,
            message: error.to_string(),
        },
        _ => StateError::Failed {
            store,
            message: error.to_string(),
        },
    }
}

/// Construct a [`StateError::Failed`] for `store`.
pub(crate) fn state_failed(store: &'static str, error: impl std::fmt::Display) -> StateError {
    StateError::Failed {
        store,
        message: error.to_string(),
    }
}

/// Retry opening a SQLite database while another process holds the WAL-switch lock, up to
/// `lock_timeout_ms`.
#[cfg(feature = "sqlite")]
pub(crate) fn open_patiently(
    store: &'static str,
    lock_timeout_ms: u64,
    mut open: impl FnMut() -> StateResult<Connection>,
) -> StateResult<Connection> {
    let deadline = Instant::now() + Duration::from_millis(lock_timeout_ms.max(1));
    loop {
        match open() {
            Ok(conn) => return Ok(conn),
            Err(StateError::Timeout { .. }) => {
                if Instant::now() >= deadline {
                    return Err(StateError::Timeout { store });
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(StateError::Failed { message, .. })
                if message.contains("database is locked")
                    || message.contains("database is busy") =>
            {
                if Instant::now() >= deadline {
                    return Err(StateError::Timeout { store });
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(other) => return Err(other),
        }
    }
}

/// Copy a SQLite shared store beside itself before migrating its schema (D214).
#[cfg(feature = "sqlite")]
pub(crate) fn copy_before_migration_sql(path: &Path, from: i64) -> rusqlite::Result<()> {
    let refused = |error: std::io::Error| rusqlite::Error::ToSqlConversionFailure(Box::new(error));
    let from = u32::try_from(from).map_err(|_| {
        refused(std::io::Error::other(format!(
            "copy before migrating {}: no schema version {from}",
            path.display()
        )))
    })?;
    crate::migration_copy::copy_before_migration(path, from)
        .map(drop)
        .map_err(|e| refused(std::io::Error::other(e.to_string())))
}

/// Constant-time comparison of two equal-length hex digests.
#[cfg(feature = "sqlite")]
pub(crate) fn same_digest(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}
