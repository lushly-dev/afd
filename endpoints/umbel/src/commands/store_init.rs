//! `store-init`: idempotently initialize the keyring and PostgreSQL backend schemas, forced RLS
//! policies, least-privilege runtime grants, space registrations, and initial epochs (phase 6
//! specification, sections 4.10 and 7.1).
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise). Uses admin
//! credentials for DDL and runtime credentials for space registration, keyring separation
//! verification, and epoch initialization; never prints credentials or key material.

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
use crate::backends::postgres::init_workspace_backends;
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
        "store-init is CLI-only and operator-only",
    )
    .with_suggestion("Run `umbel call store-init` at the host's command line.")
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        let backend = match input.get("backend") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
            Some(_) => {
                return failure(validation_error(
                    "backend must be a non-empty backend id".to_owned(),
                    "Pass the id of a declared [backends.<id>] instance, or omit backend to initialize all configured backends.",
                ));
            }
        };
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            match blocking(move || {
                init_workspace_backends(&workspace, backend.as_deref())
                    .map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = backend;
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to initialize PostgreSQL backends.",
                )
                .with_retryable(false),
            )
        }
    }
}

/// `store-init`: CLI-only, operator-only schema and keyring initializer for PostgreSQL backends.
pub(crate) fn store_init(workspace: Arc<Workspace>) -> Builtin {
    let definition = CommandDefinition::new(
        "store-init",
        "Initialize or migrate the keyring and PostgreSQL backend schemas, forced RLS policies, and space epochs (CLI-only, operator-only)",
        vec![],
        Handler { workspace },
    )
    .with_category("store")
    .with_returns(returns_object(
        "keyring summary and per-backend schema/space initialization status",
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
                "backend": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Optional [backends.<id>] instance to initialize; omit to initialize all declared PostgreSQL backends"
                }
            },
            "additionalProperties": false,
        }),
    }
}
