//! Mapping PostgreSQL and pool errors onto [`umbel_store::StoreError`] (phase 6 specification,
//! sections 4.2, 4.10 and 7.4).

use deadpool::managed::{HookError, PoolError, TimeoutType};
use tokio_postgres::error::SqlState;
use umbel_store::StoreError;

/// Map a [`tokio_postgres::Error`] onto [`StoreError`].
///
/// - Lost, closed, TLS, authentication and I/O errors map to [`StoreError::Unavailable`].
/// - Lock timeouts (`55P03`) map to [`StoreError::Busy`].
/// - Statement timeouts / cancellations (`57014`) map to [`StoreError::Unavailable`] (section 8.2).
/// - Unique violations (`23505`) map to [`StoreError::Conflict`].
/// - Read-only transaction (`25006`) and privilege violations (`42501`) map to
///   [`StoreError::Invalid`].
pub(crate) fn map_pg_error(error: &tokio_postgres::Error) -> StoreError {
    if error.is_closed() {
        return StoreError::Unavailable { retryable: true };
    }
    if let Some(db) = error.as_db_error() {
        let code = db.code();
        if *code == SqlState::LOCK_NOT_AVAILABLE || *code == SqlState::T_R_DEADLOCK_DETECTED {
            return StoreError::Busy;
        }
        if *code == SqlState::QUERY_CANCELED
            || *code == SqlState::ADMIN_SHUTDOWN
            || *code == SqlState::CRASH_SHUTDOWN
            || *code == SqlState::CANNOT_CONNECT_NOW
            || *code == SqlState::TOO_MANY_CONNECTIONS
            || *code == SqlState::IDLE_IN_TRANSACTION_SESSION_TIMEOUT
        {
            return StoreError::Unavailable { retryable: true };
        }
        if *code == SqlState::UNIQUE_VIOLATION {
            return StoreError::Conflict { current: None };
        }
        if *code == SqlState::READ_ONLY_SQL_TRANSACTION
            || *code == SqlState::INSUFFICIENT_PRIVILEGE
            || *code == SqlState::INVALID_PARAMETER_VALUE
            || *code == SqlState::CHECK_VIOLATION
        {
            return StoreError::Invalid(format!(
                "postgresql error {}: {}",
                code.code(),
                db.message()
            ));
        }
        if *code == SqlState::INVALID_AUTHORIZATION_SPECIFICATION
            || *code == SqlState::INVALID_PASSWORD
        {
            return StoreError::Unavailable { retryable: true };
        }
        return StoreError::Io(format!(
            "postgresql error {}: {}",
            code.code(),
            db.message()
        ));
    }
    let rendered = error.to_string();
    if rendered.starts_with("error serializing") || rendered.starts_with("error retrieving column")
    {
        return StoreError::Io(format!("postgresql codec error: {rendered}"));
    }
    // Non-database errors from tokio-postgres are connection, I/O, TLS, SCRAM/channel-binding,
    // socket auth guard, or protocol transport failures. Fail closed as retryable `Unavailable`.
    StoreError::Unavailable { retryable: true }
}

/// Map a managed pool error onto [`StoreError`].
///
/// - Waiting for a busy pool slot (`TimeoutType::Wait`) maps to [`StoreError::Busy`] (section 4.2).
/// - Connection creation / recycling timeouts (`TimeoutType::Create` / `TimeoutType::Recycle`)
///   map to [`StoreError::Unavailable`].
/// - Backend errors (including per-physical-connection authority fence rejections) preserve their
///   exact [`StoreError`] variant.
pub(crate) fn map_pool_error(error: &PoolError<StoreError>) -> StoreError {
    match error {
        PoolError::Timeout(TimeoutType::Wait) => StoreError::Busy,
        PoolError::Timeout(TimeoutType::Create | TimeoutType::Recycle)
        | PoolError::Closed
        | PoolError::NoRuntimeSpecified => StoreError::Unavailable { retryable: true },
        PoolError::Backend(err) => err.clone(),
        PoolError::PostCreateHook(hook) => match hook {
            HookError::Message(_) => StoreError::Unavailable { retryable: true },
            HookError::Backend(err) => err.clone(),
        },
    }
}
