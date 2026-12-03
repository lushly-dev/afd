//! Move-reconciliation errors and operator/non-operator AFD error mapping (phase 6 specification,
//! sections 7.3 and 7.4).

use std::collections::HashMap;

use afd::CommandError;
use serde_json::Value;
use umbel_store::StoreError;

use crate::store::{codes, command_error};

/// Move-reconciliation refusal with exact §7.4 error code and operator-only details.
#[derive(Debug)]
pub(crate) enum MoveError {
    /// `SPACE_MOVED`: retired source (operator gets `details.to` and optional `details.move`).
    Moved { to: String, move_id: Option<String> },
    /// `SPACE_BACKEND_UNSYNCED`: target holds `copying`, `aborted`, or unverified move (operator
    /// gets `details.move`).
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    Unsynced {
        move_id: Option<String>,
        reason: String,
    },
    /// `STORE_UNAVAILABLE`: frozen source whose target cannot be reached, or empty target whose
    /// source candidate is unreachable (retryable; operator gets `details.backend`).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    TargetUnavailable { backend: String, reason: String },
    /// `STORE_CORRUPT`: tampered move MAC, plain-column disagreement, missing bound record, or
    /// corrupt mark.
    Corrupt { reason: String },
    /// `KEYRING_UNAVAILABLE`: keyring or key service unreachable (retryable).
    #[cfg(feature = "store-postgres")]
    KeyringUnavailable { reason: String },
    /// Any other underlying store error.
    Store(StoreError),
}

/// Convert a [`MoveError`] into an AFD [`CommandError`], redacting operator-only details
/// (backend names, credential paths, move ids, internal reasons) for non-operators (sections 7.3
/// and 7.4).
#[must_use]
pub(crate) fn move_error_to_command_error(error: &MoveError, is_operator: bool) -> CommandError {
    match error {
        MoveError::Moved { to, move_id } => {
            if is_operator {
                let mut details = HashMap::new();
                details.insert("to".to_owned(), Value::String(to.clone()));
                if let Some(mid) = move_id {
                    details.insert("move".to_owned(), Value::String(mid.clone()));
                }
                let msg = match move_id {
                    Some(mid) => format!(
                        "This space moved to backend `{to}` (move `{mid}`) and this source store is retired"
                    ),
                    None => format!(
                        "This space moved to backend `{to}` and this source store is retired"
                    ),
                };
                CommandError::new(codes::SPACE_MOVED, msg)
                    .with_suggestion(format!(
                        "Update spaces.<space>.backend = \"{to}\" in umbel.toml."
                    ))
                    .with_details(details)
                    .with_retryable(false)
            } else {
                CommandError::new(
                    codes::SPACE_MOVED,
                    "This space has moved and this store is retired",
                )
                .with_suggestion("Ask the operator to update the workspace configuration.")
                .with_retryable(false)
            }
        }
        MoveError::Unsynced { move_id, reason } => {
            if is_operator {
                let mut details = HashMap::new();
                if let Some(mid) = move_id {
                    details.insert("move".to_owned(), Value::String(mid.clone()));
                }
                CommandError::new(
                    codes::SPACE_BACKEND_UNSYNCED,
                    format!("Configured target backend is not synced: {reason}"),
                )
                .with_suggestion(
                    "Finish the move or revert umbel.toml to the source backend and run `umbel call store-move-abort space=<space>`.",
                )
                .with_details(details)
                .with_retryable(false)
            } else {
                CommandError::new(
                    codes::SPACE_BACKEND_UNSYNCED,
                    "The space's store backend is not synced for service",
                )
                .with_suggestion("Ask the operator to complete or abort the space move.")
                .with_retryable(false)
            }
        }
        MoveError::TargetUnavailable { backend, reason } => {
            if is_operator {
                let mut details = HashMap::new();
                details.insert("backend".to_owned(), Value::String(backend.clone()));
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    format!(
                        "Move backend `{backend}` cannot be reached ({reason}); refusing service to prevent split-brain"
                    ),
                )
                .with_suggestion(format!(
                    "Restore connectivity to backend `{backend}` and retry."
                ))
                .with_details(details)
                .with_retryable(true)
            } else {
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "The store backend is temporarily unavailable",
                )
                .with_suggestion("Retry shortly or ask the operator to check workspace-doctor.")
                .with_retryable(true)
            }
        }
        MoveError::Corrupt { reason } => {
            if is_operator {
                CommandError::new(
                    codes::STORE_CORRUPT,
                    format!("Move integrity verification failed: {reason}"),
                )
                .with_suggestion(
                    "Run `umbel call workspace-doctor` and investigate move record tampering.",
                )
                .with_retryable(false)
            } else {
                CommandError::new(
                    codes::STORE_CORRUPT,
                    "The space's store failed integrity verification",
                )
                .with_suggestion("Ask the operator to run workspace-doctor.")
                .with_retryable(false)
            }
        }
        #[cfg(feature = "store-postgres")]
        MoveError::KeyringUnavailable { reason } => {
            let msg = if is_operator {
                format!("Keyring or key service is unavailable: {reason}")
            } else {
                "The store keyring is temporarily unavailable".to_owned()
            };
            CommandError::new(codes::KEYRING_UNAVAILABLE, msg)
                .with_suggestion(if is_operator {
                    "Check [keyring] connectivity and [keyring.key_service] availability, then retry."
                } else {
                    "Retry shortly or ask the operator to check workspace-doctor."
                })
                .with_retryable(true)
        }
        MoveError::Store(err) => {
            if is_operator {
                return command_error(err);
            }
            // Non-operators never receive backend names, credential locations, or raw StoreError
            // messages from move reconciliation (sections 7.3 and 7.4).
            match err {
                StoreError::Frozen => CommandError::new(
                    codes::SPACE_MOVING,
                    "This space is moving to another store and is temporarily read-only",
                )
                .with_suggestion("Retry shortly once the space move completes.")
                .with_retryable(true),
                StoreError::Retired { .. } => CommandError::new(
                    codes::SPACE_MOVED,
                    "This space has moved and this store is retired",
                )
                .with_suggestion("Ask the operator to update the workspace configuration.")
                .with_retryable(false),
                StoreError::Busy => CommandError::new(
                    codes::STORE_BUSY,
                    "The store is temporarily busy; retry shortly",
                )
                .with_suggestion("Retry shortly.")
                .with_retryable(true),
                StoreError::Corrupt(_) => CommandError::new(
                    codes::STORE_CORRUPT,
                    "The space's store failed integrity verification",
                )
                .with_suggestion("Ask the operator to run workspace-doctor.")
                .with_retryable(false),
                StoreError::Unavailable { retryable } => CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "The store backend is temporarily unavailable",
                )
                .with_suggestion("Retry shortly or ask the operator to check workspace-doctor.")
                .with_retryable(*retryable),
                _ => CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "The store backend is temporarily unavailable",
                )
                .with_suggestion("Retry shortly or ask the operator to check workspace-doctor.")
                .with_retryable(true),
            }
        }
    }
}

/// Convert a [`MoveError`] into a [`StoreError`] for internal `Stores::space` / `Stores::memory`
/// callers using generic messages that never expose operator-only backend names, move ids, or
/// credential paths (section 7.4).
#[cfg(any(test, feature = "store-embedded", feature = "store-postgres"))]
pub(crate) fn move_error_to_store_error(error: MoveError) -> StoreError {
    match error {
        MoveError::Moved { .. } => StoreError::Retired { to: None },
        MoveError::Unsynced { .. } => StoreError::Invalid(format!(
            "{}: the space's store backend is not synced for service",
            codes::SPACE_BACKEND_UNSYNCED
        )),
        MoveError::TargetUnavailable { .. } => StoreError::Unavailable { retryable: true },
        MoveError::Corrupt { .. } => {
            StoreError::Corrupt("the space's store failed move integrity verification".to_owned())
        }
        #[cfg(feature = "store-postgres")]
        MoveError::KeyringUnavailable { .. } => StoreError::Invalid(format!(
            "{}: the store keyring is temporarily unavailable",
            codes::KEYRING_UNAVAILABLE
        )),
        MoveError::Store(err) => match err {
            StoreError::Invalid(_) => StoreError::Unavailable { retryable: true },
            StoreError::Io(_) => {
                StoreError::Io("the space's store encountered an I/O error".to_owned())
            }
            other => other,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn move_error_to_store_error_redacts_backend_and_move_ids() {
        let cases = vec![
            MoveError::Moved {
                to: "pg-secret-prod".to_owned(),
                move_id: Some("mv-secret-123".to_owned()),
            },
            MoveError::Unsynced {
                move_id: Some("mv-secret-123".to_owned()),
                reason: "source backend `pg-secret-prod` is no longer frozen".to_owned(),
            },
            MoveError::Corrupt {
                reason: "target backend `pg-secret-prod` move `mv-secret-123` mac bad".to_owned(),
            },
            MoveError::Store(StoreError::Invalid(
                "backends.pg-secret-prod.password: /etc/secret.pw missing".to_owned(),
            )),
        ];
        for err in cases {
            let store_err = move_error_to_store_error(err);
            let msg = store_err.to_string();
            assert!(
                !msg.contains("pg-secret-prod")
                    && !msg.contains("mv-secret-123")
                    && !msg.contains("/etc/secret.pw"),
                "move_error_to_store_error leaked operator detail: {msg}"
            );
        }
    }
}
