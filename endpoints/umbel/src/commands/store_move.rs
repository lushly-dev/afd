//! `store-move` and `store-move-abort`: move either host state (`--state --to <backend>`, phase 6
//! section 6.4) or a declared space (`<space> --to <backend>`, phase 6 sections 6.3 and 7.1; D144,
//! D240) between backends.
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise).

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
use crate::store::Hub;
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::{SpaceId, Workspace};

fn cli_operator_only(cmd: &str) -> CommandError {
    let example = if cmd == "store-move" {
        "umbel call store-move space=<space> to=<backend>` or `umbel call store-move state=true to=<backend>"
    } else {
        "umbel call store-move-abort space=<space>` or `umbel call store-move-abort state=true"
    };
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        format!("{cmd} is CLI-only and operator-only"),
    )
    .with_suggestion(format!("Run `{example}` at the host's command line."))
    .with_retryable(false)
}

#[cfg(not(feature = "store-postgres"))]
fn postgres_feature_disabled(action: &str) -> CommandError {
    CommandError::new(
        codes::STORE_UNAVAILABLE,
        "This umbel binary was built without the store-postgres feature",
    )
    .with_suggestion(format!(
        "Rebuild umbel with `--features store-postgres` to {action}."
    ))
    .with_retryable(false)
}

struct MoveHandler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    stores: Hub,
}

#[async_trait]
impl CommandHandler for MoveHandler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only("store-move"));
        }
        let state_flag = input.get("state").and_then(Value::as_bool).unwrap_or(false);
        if state_flag && input.get("space").is_some() {
            return failure(validation_error(
                "state=true (--state) and space=<space> are mutually exclusive".to_owned(),
                "Pass either `umbel call store-move state=true to=<backend>` or `umbel call store-move space=<space> to=<backend>`, not both.",
            ));
        }
        let raw_space = input
            .get("space")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if state_flag {
            let to = match input.get("to").and_then(Value::as_str) {
                Some(id) if !id.is_empty() => id.to_owned(),
                _ => {
                    return failure(validation_error(
                        "to is required and must name a declared PostgreSQL backend".to_owned(),
                        "Pass `umbel call store-move state=true to=<backend>` naming a declared [backends.<id>].",
                    ));
                }
            };
            #[cfg(not(feature = "store-postgres"))]
            {
                let _ = to;
                return failure(postgres_feature_disabled("move host state to PostgreSQL"));
            }
            #[cfg(feature = "store-postgres")]
            {
                let workspace = Arc::clone(&self.workspace);
                return match blocking(move || {
                    move_state_to_backend(&workspace, &to).map_err(|e| command_error(&e))
                })
                .await
                {
                    Ok(data) => success(data),
                    Err(error) => failure(error),
                };
            }
        }

        let Some(raw_space) = raw_space else {
            return failure(validation_error(
                "either space=<space> or state=true (--state) is required".to_owned(),
                "Pass `umbel call store-move space=<space> to=<backend>` or `umbel call store-move state=true to=<backend>`.",
            ));
        };
        let space = match SpaceId::parse(raw_space) {
            Ok(id) => id,
            Err(err) => {
                return failure(validation_error(
                    err,
                    "Pass a declared space id matching ^[a-z][a-z0-9-]{0,62}$.",
                ));
            }
        };
        if !self.workspace.has_space(space.as_str()) {
            return failure(validation_error(
                format!("space `{space}` is not declared in this workspace"),
                "Declare the space in umbel.toml or pass an existing space id.",
            ));
        }
        let to_backend = match input.get("to").and_then(Value::as_str) {
            Some(b) if !b.is_empty() => b.to_owned(),
            _ => {
                return failure(validation_error(
                    "to is required".to_owned(),
                    "Pass `umbel call store-move space=<space> to=<backend>` (either `embedded` or a declared [backends.<id>]).",
                ));
            }
        };

        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            match blocking(move || {
                crate::moves::run_store_move(
                    &workspace,
                    &stores,
                    crate::moves::MoveTarget::Space(space),
                    &to_backend,
                    context.clock(),
                )
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = (space, to_backend);
            failure(postgres_feature_disabled("move spaces across backends"))
        }
    }
}

struct AbortHandler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    stores: Hub,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    expected_move_id: Option<String>,
}

#[async_trait]
impl CommandHandler for AbortHandler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only("store-move-abort"));
        }
        let state_flag = input.get("state").and_then(Value::as_bool).unwrap_or(false);
        if state_flag && input.get("space").is_some() {
            return failure(validation_error(
                "state=true (--state) and space=<space> are mutually exclusive".to_owned(),
                "Pass either `umbel call store-move-abort state=true` or `umbel call store-move-abort space=<space>`, not both.",
            ));
        }
        let raw_space = input
            .get("space")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if state_flag {
            #[cfg(not(feature = "store-postgres"))]
            {
                return failure(postgres_feature_disabled(
                    "abort a PostgreSQL state migration",
                ));
            }
            #[cfg(feature = "store-postgres")]
            {
                let workspace = Arc::clone(&self.workspace);
                let expected = self.expected_move_id.clone();
                return match blocking(move || {
                    abort_state_move_expected(&workspace, expected.as_deref())
                        .map_err(|e| command_error(&e))
                })
                .await
                {
                    Ok(data) => success(data),
                    Err(error) => failure(error),
                };
            }
        }

        let Some(raw_space) = raw_space else {
            return failure(validation_error(
                "either space=<space> or state=true (--state) is required".to_owned(),
                "Pass `umbel call store-move-abort space=<space>` or `umbel call store-move-abort state=true`.",
            ));
        };
        let space = match SpaceId::parse(raw_space) {
            Ok(id) => id,
            Err(err) => {
                return failure(validation_error(
                    err,
                    "Pass a declared space id matching ^[a-z][a-z0-9-]{0,62}$.",
                ));
            }
        };
        if !self.workspace.has_space(space.as_str()) {
            return failure(validation_error(
                format!("space `{space}` is not declared in this workspace"),
                "Declare the space in umbel.toml or pass an existing space id.",
            ));
        }

        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            let now_ms = context.clock().now();
            match blocking(move || {
                crate::moves::run_store_move_abort(&workspace, &stores, space, now_ms)
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = space;
            failure(postgres_feature_disabled("move spaces across backends"))
        }
    }
}

/// `store-move`: CLI-only, operator-only command moving either a declared space (`space=<space>`)
/// or single-machine host state (`state=true`) to another backend.
pub(crate) fn store_move(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-move",
        "Move a declared space or single-machine host state (--state) to another backend, verifying before switch or cutover (CLI-only, operator-only)",
        vec![],
        MoveHandler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "verified move record summary, copied item count/digests, and next configuration step",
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
            "required": ["to"],
            "properties": {
                "space": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Declared space id to move"
                },
                "state": {
                    "type": "boolean",
                    "description": "Migrate host state from local files/SQLite into the target PostgreSQL @state schema and keyring"
                },
                "to": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Target backend id (`embedded` or a declared [backends.<id>])"
                }
            },
            "additionalProperties": false,
        }),
    }
}

/// `store-move-abort`: CLI-only, operator-only command aborting an unswitched space move
/// (`space=<space>`) or an unverified host-state migration (`state=true`).
pub(crate) fn store_move_abort(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    store_move_abort_with_expected(workspace, stores, None)
}

/// Like [`store_move_abort`], binding a direct-CLI `--state` abort to the `move_id` verified by
/// preflight so intent journaling and handler execution cannot observe different moves.
#[cfg(feature = "cli")]
pub(crate) fn store_move_abort_expected(
    workspace: Arc<Workspace>,
    stores: Hub,
    expected_move_id: Option<String>,
) -> Builtin {
    store_move_abort_with_expected(workspace, stores, expected_move_id)
}

fn store_move_abort_with_expected(
    workspace: Arc<Workspace>,
    stores: Hub,
    expected_move_id: Option<String>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "store-move-abort",
        "Abort an unswitched space move (space=<space>) or an unverified host-state migration (--state) (CLI-only, operator-only)",
        vec![],
        AbortHandler {
            workspace,
            stores,
            expected_move_id,
        },
    )
    .with_category("store")
    .with_returns(returns_object(
        "aborted move summary confirming target retirement/cleanup and source thaw",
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
                "space": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Declared space id whose unswitched move should be aborted"
                },
                "state": {
                    "type": "boolean",
                    "description": "Abort an unverified host-state migration (--state)"
                }
            },
            "additionalProperties": false,
        }),
    }
}
