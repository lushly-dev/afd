//! `store-move`: migrate host state (`--state --to <backend>`, phase 6 section 6.4) from a
//! single-machine deployment into a PostgreSQL `@state` backend and PostgreSQL keyring.
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise). Holds the
//! workspace lock throughout, verifies counts and canonical SHA-256 digests against PostgreSQL
//! before deleting local copies (keys last) and any `moved.json`, and never prints credentials or
//! key material.

use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use afd::success;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure,
};
use async_trait::async_trait;
use serde_json::{Value, json};

#[cfg(feature = "store-postgres")]
use super::blocking;
use super::{Builtin, returns_object, validation_error};
#[cfg(feature = "store-postgres")]
use crate::moves::state::move_state_to_backend;
#[cfg(feature = "store-postgres")]
use crate::moves::state_abort::abort_state_move_expected;
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::Workspace;

struct Handler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
}

fn cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-move is CLI-only and operator-only",
    )
    .with_suggestion(
        "Run `umbel store move --state --to <backend>` (or `umbel call store-move state=true to=<backend>`) at the host's command line.",
    )
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        let state_flag = input.get("state").and_then(Value::as_bool).unwrap_or(false);
        if !state_flag {
            return failure(validation_error(
                "store-move currently requires state=true (--state)".to_owned(),
                "Pass `--state --to <backend>` (or `state=true to=<backend>`) to move host state; per-space moves arrive in phase 6 step 8.",
            ));
        }
        let to = match input.get("to").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => id.to_owned(),
            _ => {
                return failure(validation_error(
                    "to is required and must name a declared PostgreSQL backend".to_owned(),
                    "Pass `--to <backend>` (or `to=<backend>`) naming a declared [backends.<id>] PostgreSQL instance.",
                ));
            }
        };
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = to;
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to move host state to PostgreSQL.",
                )
                .with_retryable(false),
            )
        }
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            match blocking(move || {
                move_state_to_backend(&workspace, &to).map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
    }
}

/// `store-move`: CLI-only, operator-only host state migration command (`--state --to <backend>`).
pub(crate) fn store_move(workspace: Arc<Workspace>) -> Builtin {
    let definition = CommandDefinition::new(
        "store-move",
        "Move single-machine host state (keys, journal, events, cursors, shared stores, usage) into a certified PostgreSQL @state backend and keyring (CLI-only, operator-only)",
        vec![],
        Handler { workspace },
    )
    .with_category("store")
    .with_returns(returns_object(
        "backend, schema, verified, deletedLocalState, counts and digests",
    ))
    .as_mutation()
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "state": {
                    "type": "boolean",
                    "description": "Migrate host state from local files/SQLite into the target PostgreSQL @state schema and keyring"
                },
                "to": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Target declared [backends.<id>] PostgreSQL instance"
                }
            },
            "required": ["state", "to"],
            "additionalProperties": false,
        }),
    }
}

struct AbortHandler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    expected_move_id: Option<String>,
}

fn abort_cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-move-abort is CLI-only and operator-only",
    )
    .with_suggestion(
        "Run `umbel store move-abort --state` (or `umbel call store-move-abort state=true`) at the host's command line.",
    )
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for AbortHandler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(abort_cli_operator_only());
        }
        let state_flag = input.get("state").and_then(Value::as_bool).unwrap_or(false);
        if !state_flag {
            return failure(validation_error(
                "store-move-abort requires state=true (--state)".to_owned(),
                "Pass `--state` (or `state=true`) to abort an unverified host-state migration.",
            ));
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to abort a PostgreSQL state migration.",
                )
                .with_retryable(false),
            )
        }
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let expected = self.expected_move_id.clone();
            match blocking(move || {
                abort_state_move_expected(&workspace, expected.as_deref())
                    .map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
    }
}

/// `store-move-abort`: CLI-only, operator-only command that aborts an unverified
/// `store-move --state`, cleaning partial target rows/reservations so `single`-mode can resume.
pub(crate) fn store_move_abort(workspace: Arc<Workspace>) -> Builtin {
    store_move_abort_expected(workspace, None)
}

/// Variant of [`store_move_abort`] pinned to a preflighted `expected_move_id` so an embedder
/// `JournalPolicy::Required` intent and the subsequent abort mutation always operate on the exact
/// same move reservation.
#[cfg_attr(not(feature = "cli"), allow(dead_code))]
pub(crate) fn store_move_abort_expected(
    workspace: Arc<Workspace>,
    expected_move_id: Option<String>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "store-move-abort",
        "Abort an unverified `store-move --state` reservation, clearing partial target state so single-mode operation can resume (CLI-only, operator-only)",
        vec![],
        AbortHandler {
            workspace,
            expected_move_id,
        },
    )
    .with_category("store")
    .with_returns(returns_object(
        "aborted, moveId, backend, schema, clearedTarget, clearedKeyring and removedHostKeys",
    ))
    .as_mutation()
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "state": {
                    "type": "boolean",
                    "description": "Abort an unverified host-state migration (`state/state-move.json` in copy phase)"
                }
            },
            "required": ["state"],
            "additionalProperties": false,
        }),
    }
}
