//! `store-certify`: run conformance suite v4 (`run_suite`, all 38 groups: 30 space + 8 `state_*`)
//! under the runtime role against ephemeral scratch schemas on a PostgreSQL backend, sign the
//! `certification.v1.json` report (`scope = "full"`, D235) under the keyring's `attest` key, and
//! store it in `umbel_meta.certifications` (phase 6 specification, sections 2.4, 4.11 and 7.1).
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise). Refuses
//! over-privileged runtime roles, pooling proxies, unsupported server versions, and unseparated
//! keyring clusters; drops every scratch schema and destroys every scratch epoch key on exit;
//! never prints credentials or key material.

#[cfg(feature = "store-postgres")]
use std::collections::HashMap;
use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use afd::success;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use super::{Builtin, returns_object, validation_error};
#[cfg(feature = "store-postgres")]
use crate::backends::cert::certify_backend;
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
        "store-certify is CLI-only and operator-only",
    )
    .with_suggestion("Run `umbel call store-certify backend=<id>` at the host's command line.")
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        let backend = match input.get("backend").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => id.to_owned(),
            _ => {
                return failure(validation_error(
                    "backend is required".to_owned(),
                    "Pass `backend=<id>` naming a declared [backends.<id>] PostgreSQL instance.",
                ));
            }
        };
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = backend;
            return failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to certify PostgreSQL backends.",
                )
                .with_retryable(false),
            );
        }
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let now_ms = context.clock().now();
            let backend_for_err = backend.clone();
            // Run conformance on a plain OS thread (NOT inside `umbel_store::blocking::in_blocking`)
            // so `instances::a_call_from_an_async_task_is_refused` can enter a nested Tokio runtime
            // and observe the blocking-guard refusal accurately without inheriting `BLOCKING_DEPTH`.
            let (tx, rx) = tokio::sync::oneshot::channel();
            let handle = match std::thread::Builder::new()
                .name("umbel-store-certify".to_owned())
                .spawn(move || {
                    let res = certify_backend(&workspace, &backend, now_ms)
                        .map_err(|e| command_error(&e));
                    let _ = tx.send(res);
                }) {
                Ok(handle) => handle,
                Err(err) => {
                    return failure(
                        CommandError::new(
                            afd::error_codes::INTERNAL_ERROR,
                            format!("Could not start store-certify worker thread: {err}"),
                        )
                        .with_suggestion(
                            "Retry `umbel call store-certify` once system resources free up.",
                        )
                        .with_retryable(true),
                    );
                }
            };
            let run = match rx.await {
                Ok(res) => res,
                Err(_) => Err(CommandError::new(
                    afd::error_codes::INTERNAL_ERROR,
                    "store-certify worker thread ended without returning a result",
                )
                .with_suggestion("Re-run `umbel call store-certify` and inspect stderr logs.")
                .with_retryable(false)),
            };
            // Join the OS thread before returning so `Arc<Workspace>` drops and any SoftHSM/OpenSSL
            // thread-local teardown completes before `main` can reach `std::process::exit`
            // (#3767, #3846).
            let _ = tokio::task::spawn_blocking(move || handle.join()).await;
            match run {
                Ok(outcome) if outcome.passed => success(outcome.data),
                Ok(outcome) => {
                    let mut details: HashMap<String, Value> = match outcome.data {
                        Value::Object(map) => map.into_iter().collect(),
                        _ => HashMap::new(),
                    };
                    details.insert("backend".to_owned(), Value::String(backend_for_err.clone()));
                    details.insert(
                        "command".to_owned(),
                        Value::String("store-certify".to_owned()),
                    );
                    failure(
                        CommandError::new(
                            codes::STORE_BACKEND_UNCERTIFIED,
                            outcome.failure_summary.unwrap_or_else(|| {
                                format!("Backend `{backend_for_err}` did not pass certification")
                            }),
                        )
                        .with_suggestion(format!(
                            "Inspect the failing or skipped conformance cases in details, fix the backend configuration, and re-run `umbel call store-certify backend={backend_for_err}`."
                        ))
                        .with_details(details)
                        .with_retryable(false),
                    )
                }
                Err(error) => failure(error),
            }
        }
    }
}

/// `store-certify`: CLI-only, operator-only backend certification command.
pub(crate) fn store_certify(workspace: Arc<Workspace>) -> Builtin {
    let definition = CommandDefinition::new(
        "store-certify",
        "Run conformance suite v4 under the runtime role on a PostgreSQL backend and store its MAC-signed certification report (CLI-only, operator-only)",
        vec![],
        Handler { workspace },
    )
    .with_category("store")
    .with_returns(returns_object(
        "backend, scope, outcome, server, suite, failures, skipped, at and mac",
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
                    "description": "The declared [backends.<id>] PostgreSQL instance to certify"
                }
            },
            "required": ["backend"],
            "additionalProperties": false,
        }),
    }
}
