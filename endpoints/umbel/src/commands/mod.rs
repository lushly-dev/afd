//! The built-in commands: the ones the host registers itself.
//!
//! Every name follows D22, every input schema is closed, every command declares `returns`, and
//! every `expose` flag is set explicitly.

mod auth_show;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod backup_files;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod backup_live;
#[cfg(feature = "store-embedded")]
pub(crate) mod collapse;
mod event_ack;
mod event_list;
mod event_rebuild;
mod person_page;
#[cfg(feature = "testkit")]
pub(crate) use person_page::PERSON_PAGE_BIND_FAILED;
mod plugin_check;
mod plugin_list;
mod plugin_manifest_upgrade;
mod plugin_new;
mod plugin_show;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod proposal_kind;
mod retired;
mod skill_export;
mod skill_list;
mod space_list;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_backup;
mod store_certify;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) mod store_check;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_common;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_doctor;
mod store_init;
mod store_keyring_verify;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_memory;
mod store_move;
mod store_rebind;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_records;
#[cfg(all(
    feature = "testkit",
    any(feature = "store-embedded", feature = "store-postgres")
))]
pub(crate) use store_records::STORE_COLLECTION_NOT_OWN;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_records_eval;
mod store_rekey;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_restore;
mod store_root_rotate;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
mod store_show;
#[cfg(feature = "auth")]
mod usage_list;
#[cfg(feature = "store-embedded")]
mod workspace_backup;
mod workspace_doctor;
#[cfg(feature = "store-embedded")]
mod workspace_migrate;
mod workspace_show;

use afd::{CommandDefinition, ExposeOptions, JsonSchema, JsonSchemaType};
use serde_json::{Value, json};

pub(crate) use auth_show::auth_show;
pub(crate) use event_ack::event_ack;
pub(crate) use event_list::{event_list, read_events};
pub(crate) use event_rebuild::event_rebuild;
pub(crate) use person_page::person_page_serve;
pub(crate) use plugin_check::plugin_check;
pub(crate) use plugin_list::plugin_list;
pub(crate) use plugin_manifest_upgrade::plugin_manifest_upgrade;
pub(crate) use plugin_new::plugin_new;
pub(crate) use plugin_show::plugin_show;
pub(crate) use skill_export::skill_export;
pub(crate) use skill_list::skill_list;
pub(crate) use space_list::space_list;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_backup::store_backup;
pub(crate) use store_certify::store_certify;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_check::store_check;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_doctor::{
    checks as store_doctor_checks, memory_checks as store_memory_checks,
};
pub(crate) use store_init::store_init;
pub(crate) use store_keyring_verify::store_keyring_verify;
#[cfg(feature = "cli")]
pub(crate) use store_move::store_move_abort_expected;
pub(crate) use store_move::{store_move, store_move_abort};
pub(crate) use store_rebind::store_rebind;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_records::{
    HOLD as STORE_DOCUMENTS_HOLD, HOLD_KEPT as STORE_DOCUMENTS_HOLD_KEPT,
    REINDEX as STORE_RECORDS_REINDEX, REINDEX_KEPT as STORE_RECORDS_REINDEX_KEPT,
    checks as store_record_checks, store_documents_hold, store_records_reindex,
};
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_records_eval::{
    EVAL as STORE_RECORDS_EVAL, EVAL_KEPT as STORE_RECORDS_EVAL_KEPT, store_records_eval,
};
pub(crate) use store_rekey::store_rekey;
#[cfg(feature = "store-embedded")]
pub(crate) use store_restore::refuse_if_embedded_move_json;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_restore::store_restore;
pub(crate) use store_root_rotate::store_root_rotate;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use store_show::store_show;
#[cfg(feature = "auth")]
pub(crate) use usage_list::usage_list;
#[cfg(feature = "store-embedded")]
pub(crate) use workspace_backup::{workspace_backup, workspace_restore};
pub(crate) use workspace_doctor::workspace_doctor;
#[cfg(feature = "store-embedded")]
pub(crate) use workspace_migrate::workspace_migrate;
pub(crate) use workspace_show::workspace_show;

/// The commands a host with no plugin exposes to MCP over a local workspace (`auth.mode =
/// "none"`), in this build: its built-ins and AFD's bootstrap commands. `init
/// --first-class-tools` admits these beside the commands of the plugins it enables (#4023), before
/// any host exists to ask; a test seals such a host and compares.
#[cfg(feature = "cli")]
pub(crate) fn local_mcp_builtins() -> Vec<String> {
    let mut names: Vec<String> = [
        "workspace-show",
        "workspace-doctor",
        "auth-show",
        "plugin-list",
        "plugin-show",
        "skill-list",
        "event-list",
        "event-ack",
        "space-list",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    if cfg!(feature = "auth") {
        names.push("usage-list".to_owned());
    }
    if cfg!(any(feature = "store-embedded", feature = "store-postgres")) {
        names.push("store-show".to_owned());
    }
    let registry = std::sync::Arc::new(afd::CommandRegistry::new());
    names.extend(
        afd::get_bootstrap_commands(&registry)
            .into_iter()
            .filter(|command| command.expose.is_exposed_to(afd::CommandInterface::Mcp))
            .map(|command| command.name),
    );
    names
}

/// A built-in command and the whole input schema to register it with.
pub(crate) struct Builtin {
    pub definition: CommandDefinition,
    pub schema: Value,
}

/// `{}`, closed.
pub(crate) fn empty_input() -> Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

/// `returns`: an object described in words (the exact shape is in the specification).
pub(crate) fn returns_object(description: &str) -> JsonSchema {
    JsonSchema {
        schema_type: Some(JsonSchemaType::Object),
        description: Some(description.to_owned()),
        ..JsonSchema::default()
    }
}

/// Every flag explicit: palette off, MCP, agent and CLI on.
pub(crate) fn expose_everywhere_but_the_palette() -> ExposeOptions {
    ExposeOptions::new()
        .with_palette(false)
        .with_mcp(true)
        .with_agent(true)
        .with_cli(true)
}

/// The CLI alone: for a command that reads or writes files by path, which no remote caller reaches.
pub(crate) fn cli_only() -> ExposeOptions {
    ExposeOptions::new()
        .with_palette(false)
        .with_mcp(false)
        .with_agent(false)
        .with_cli(true)
}

/// `VALIDATION_ERROR` for an argument the input schema cannot express.
pub(crate) fn validation_error(message: String, suggestion: &str) -> afd::CommandError {
    afd::CommandError::new(afd::error_codes::VALIDATION_ERROR, message)
        .with_suggestion(suggestion)
        .with_retryable(false)
}

/// The `consumer` argument: `default` when absent, else a valid consumer name.
pub(crate) fn consumer_arg(input: &Value) -> Result<String, afd::CommandError> {
    match input.get("consumer") {
        None | Some(Value::Null) => Ok("default".to_owned()),
        Some(Value::String(consumer)) if crate::events::valid_consumer(consumer) => {
            Ok(consumer.clone())
        }
        Some(_) => Err(validation_error(
            "consumer must match ^[a-z0-9][a-z0-9._-]{0,63}$".to_owned(),
            "Pass a consumer of 1 to 64 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit, or omit it for \"default\".",
        )),
    }
}

/// `COMMAND_NOT_EXPOSED` for `name` to any caller but the operator in a hosted mode (phase 5
/// sections 4.7 and 9.3): a built-in registered for the CLI alone that counts what every
/// principal wrote, reached from the library, where no interface is checked. `None` in mode
/// `none` and for the operator.
pub(crate) fn operator_only(
    workspace: &crate::workspace::Workspace,
    context: &afd::CommandContext,
    name: &str,
) -> Option<afd::CommandError> {
    (workspace.config().auth.mode.is_hosted() && !crate::access::is_operator(context)).then(|| {
        afd::CommandError::new(
            afd::error_codes::COMMAND_NOT_EXPOSED,
            format!("{name} is the operator's in a hosted mode"),
        )
        .with_suggestion(format!("Run umbel call {name} at the host's command line."))
        .with_retryable(false)
    })
}

/// The caller named by the principal the host set: its actor and non-empty id. `None` for a
/// bare `registry.execute`, or an actor without an id.
pub(crate) fn caller(context: &afd::CommandContext) -> Option<(afd::Actor, String)> {
    let principal = crate::principal::Principal::from_context(context)?;
    let id = principal.actor.id.clone().filter(|id| !id.is_empty())?;
    Some((principal.actor, id))
}

/// The JSON schema property for `consumer`.
pub(crate) fn consumer_property() -> Value {
    json!({
        "type": "string",
        "maxLength": 64,
        "description": "One reader among the sessions of one principal, matching ^[a-z0-9][a-z0-9._-]{0,63}$ (AFD's schema checker has no pattern keyword, so the handler enforces it); default \"default\""
    })
}

/// Run blocking work off the async threads, mapping a failed task to an error result.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, afd::CommandError> + Send + 'static,
) -> Result<T, afd::CommandError> {
    crate::store::store_blocking(work)
        .await
        .unwrap_or_else(|error| {
            Err(afd::CommandError::new(
                afd::error_codes::INTERNAL_ERROR,
                format!("The command's blocking work did not finish: {error}"),
            )
            .with_suggestion("Retry the command; if it fails again, run umbel workspace doctor.")
            .with_retryable(true))
        })
}
