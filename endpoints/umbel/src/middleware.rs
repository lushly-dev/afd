//! The host's middleware: the event stamp and the space check.
//!
//! AFD middleware receives the validated input and the context and calls `next(context)`: it can
//! refuse before the handler or rewrite the result after it. The host owns two result keys, `dev.umbel/space` and
//! `dev.umbel/mutation`, and these layers **always overwrite** them: a handler (or a plugin) can
//! neither forge a mutation, nor hide one, nor redirect an event to another space.
//!
//! Outermost first: (installed by `seal`) the metrics layer (`metrics`, D217), which only
//! observes, then the event stamp, then the hidden-instance check (`auth::scope_gate`), the
//! space check, the access check, the scope gate (`auth::scope_gate`), the read limit
//! (`shared::read_limit`, hosted modes), the plugin gate, the shared store's spend reporting
//! (`shared::nonces`, hosted modes) and (installed by `seal`) the approval middleware, as phase 5
//! section 6.3's layer 7 orders them. The event stamp is the outermost layer that changes a
//! result, so that it runs last on the way out and can put the default space on a mutation of a
//! command that has no `space` input.

use crate::access::{Caller, listed_for, reader_filter};
use crate::events::CHANGES_KEY;
use crate::plugins::{GateEntry, Ledger, PluginError, PluginKind};
use crate::provenance::{AUTHORITY_KEY, PROVENANCE_KEY, supplied_fields};
use crate::versions::EVENT_VERSION;
use crate::workspace::Workspace;
use afd::{
    BoxFuture, CommandContext, CommandError, CommandInterface, CommandMiddleware, CommandResult,
    MiddlewareNext, ResultMetadata, error_codes, failure,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

/// `result.metadata` key: the space a result belongs to. Written only by the host.
pub(crate) const SPACE_KEY: &str = "dev.umbel/space";
/// `result.metadata` key: `true` on the successful result of a mutation that is projected into an
/// event. Written only by the host.
pub(crate) const MUTATION_KEY: &str = "dev.umbel/mutation";

/// `result.metadata` key: the event version the host that journaled the call writes
/// ([`EVENT_VERSION`]), on the successful result of a mutation that is projected into an event.
/// Written only by the host: an entry without it was journaled before event version 1 and
/// projects as version 0.
pub(crate) const EVENT_VERSION_KEY: &str = "dev.umbel/event-version";

/// `result.metadata` key: the plugin that answered, `{ "id", "kind" }`. Written only by the plugin
/// gate.
pub(crate) const PLUGIN_KEY: &str = "dev.umbel/plugin";
/// `result.metadata` key: `"recorded"` on a mounted result, which the journal keeps and replay
/// skips. Written only by the plugin gate.
pub(crate) const REPLAY_KEY: &str = "dev.umbel/replay";
/// `result.metadata` key: `"external"` on a mounted result, and `"content"` on the result of a
/// compiled or component command that returns stored content. Written only by the plugin gate,
/// which keeps a plugin's own value only when it is `"content"`.
pub(crate) const TRUST_KEY: &str = "dev.umbel/trust";
/// `result.metadata` key: `{ <space>: { applied, head, schema } }`, how far a space's index
/// reflects the store. A compiled or component plugin may supply it for the spaces of its call.
pub(crate) const INDEX_KEY: &str = "dev.umbel/index";
/// `CommandContext.extra` key: the command a person confirmed at the terminal. Set only by the
/// CLI, after it showed the prompt of a `confirm = "require-human"` command and was answered.
pub(crate) const HUMAN_CONFIRMED_KEY: &str = "dev.umbel/human-confirmed";
/// `result.metadata` key: a command's record, which the event projector reads (phase 0).
pub(crate) const RECORD_KEY: &str = "dev.umbel/record";
/// `result.metadata` key: `true` on a successful call of a plugin holding `memory_write` that
/// wrote no memory revision (phase 3 section 6.4), and on a compiled or component plugin's
/// successful call that said so itself and wrote no store revision (D224). Kept only by the
/// plugin gate; the event stamp, which is outer, then leaves the result unstamped, so a no-op
/// makes no event.
pub(crate) const NO_CHANGE_KEY: &str = "dev.umbel/no-change";
/// The envelope fields the host nulls in a memory writer's event (phase 3 sections 6.2 and 7.3):
/// they stay sealed on the stored record. A lane writer's event loses the same fields (the
/// records host specification, section 14): a declared record's text reaches no event.
const MEMORY_SEALED_FIELDS: &[&str] = &[
    "sources",
    "contentHash",
    "derivedFrom",
    "constraints",
    "generated",
];
/// The prefix of every key the host owns.
const HOST_PREFIX: &str = "dev.umbel/";

/// Commands whose successful result is never projected into an event: the cursor the caller
/// stores, the rebuild of the streams themselves, the export of skills to a directory and the
/// scaffold of a plugin directory, the copy of a space's stores (a workspace write that changes
/// no knowledge) and of the workspace, and the restores of either, which put back state the
/// streams already held or are restored with, the rebuild of a record lane, which changes no record, and the
/// holding of an own collection's documents to their files, which changes no document.
pub(crate) const UNPROJECTED_MUTATIONS: &[&str] = &[
    "event-ack",
    "event-rebuild",
    "skill-export",
    "plugin-new",
    "store-backup",
    "store-restore",
    "workspace-backup",
    "workspace-restore",
    "store-records-reindex",
    "store-records-eval",
    "store-documents-hold",
    "store-init",
    "store-certify",
    "store-move",
    "store-move-abort",
    "store-rebind",
    "store-rekey",
    "store-root-rotate",
];

/// Resolves a call's space (`Workspace::resolve_space`).
pub(crate) type ResolveSpace =
    Arc<dyn Fn(&Value, &CommandContext) -> Result<String, CommandError> + Send + Sync>;

/// Resolves a call's spaces (`Workspace::resolve_spaces`): the `spaces` input, else the one space.
pub(crate) type ResolveSpaces =
    Arc<dyn Fn(&Value, &CommandContext) -> Result<Vec<String>, CommandError> + Send + Sync>;

fn metadata_mut(result: &mut CommandResult<Value>) -> &mut ResultMetadata {
    result.metadata.get_or_insert_with(ResultMetadata::new)
}

fn set(result: &mut CommandResult<Value>, key: &str, value: Value) {
    metadata_mut(result).extra.insert(key.to_owned(), value);
}

fn remove(result: &mut CommandResult<Value>, key: &str) {
    if let Some(metadata) = result.metadata.as_mut() {
        metadata.extra.remove(key);
    }
}

/// The event stamp: `dev.umbel/mutation = true` and `dev.umbel/event-version` on a successful
/// result of a command declared `mutation: true` (other than [`UNPROJECTED_MUTATIONS`]) that the
/// plugin gate did not mark [`NO_CHANGE_KEY`], both removed from every other result. A stamped result of a command with no `space` input also
/// gets the default space.
pub(crate) fn event_stamp(
    mutations: HashSet<String>,
    with_space: Arc<HashSet<String>>,
    default_space: String,
) -> CommandMiddleware {
    let mutations = Arc::new(mutations);
    Arc::new(
        move |name: String,
              _input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let stamped = mutations.contains(&name);
            let has_space = with_space.contains(&name);
            let default_space = default_space.clone();
            // The writing principal's chain (envelope version 3), from the principal the host
            // set; empty without one.
            let chain = crate::principal::Principal::from_context(&context)
                .map(|principal| principal.delegation_chain)
                .unwrap_or_default();
            Box::pin(async move {
                let mut result = next(context).await;
                let unchanged = result.metadata.as_ref().is_some_and(|metadata| {
                    metadata.extra.get(NO_CHANGE_KEY) == Some(&Value::Bool(true))
                });
                if stamped && result.success && !unchanged {
                    set(&mut result, MUTATION_KEY, Value::Bool(true));
                    set(&mut result, EVENT_VERSION_KEY, Value::from(EVENT_VERSION));
                    set(
                        &mut result,
                        crate::provenance::DELEGATION_KEY,
                        serde_json::to_value(&chain).unwrap_or_else(|_| Value::Array(Vec::new())),
                    );
                    if !has_space {
                        set(&mut result, SPACE_KEY, Value::String(default_space));
                    }
                } else {
                    remove(&mut result, MUTATION_KEY);
                    remove(&mut result, EVENT_VERSION_KEY);
                    remove(&mut result, crate::provenance::DELEGATION_KEY);
                }
                result
            })
        },
    )
}

fn is_cli_operator_only_store_command(name: &str) -> bool {
    matches!(
        name,
        "store-show"
            | "store-check"
            | "workspace-doctor"
            | "store-init"
            | "store-certify"
            | "store-move"
            | "store-move-abort"
            | "store-rebind"
            | "store-rekey"
            | "store-root-rotate"
            | "store-keyring-verify"
    )
}

/// The space check (D26): for a command whose input has a `space` or a `spaces` property,
/// resolves them and refuses an undeclared one with `SPACE_NOT_FOUND` (and `space` together with
/// `spaces`, an empty list or a repeat with `VALIDATION_ERROR`) before the handler runs; after
/// the handler, overwrites `dev.umbel/space` with the resolved `space`, except on the plugin
/// gate's `LANE_SPACES_REFUSED`, which ran in no space. For any other command, and for a command
/// that has only `spaces`, removes the key.
///
/// In a hosted mode every caller but the operator gets section 5.4's one answer for an undeclared
/// space instead of `SPACE_NOT_FOUND` (phase 5 section 5.4), the answer the access check gives a
/// space it may not read.
///
/// **One reading of a call's spaces.** A `space` or `spaces` member the command does not declare
/// is refused with `VALIDATION_ERROR` before anything reads it, in every mode: `spaces` on a
/// command that takes only `space`, `space` on one that takes only `spaces`, and either on a
/// compiled or component plugin command that takes neither (`stray` names the commands and the
/// members refused; a pipeline is exempt, since its steps each meet every check on their own
/// input). Otherwise a member the scope rules never looked at could name the spaces a
/// plugin's host services reach (phase 5 step 3's review). A mounted tool's own arguments are the
/// server's and are left alone.
pub(crate) fn space_check(
    workspace: Arc<Workspace>,
    with_space: Arc<HashSet<String>>,
    with_spaces: Arc<HashSet<String>>,
    stray: Arc<BTreeMap<String, Vec<&'static str>>>,
    resolve: ResolveSpace,
    resolve_many: ResolveSpaces,
) -> CommandMiddleware {
    Arc::new(
        move |name: String,
              input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let always_cli_operator_only = matches!(
                name.as_str(),
                "store-rekey" | "store-root-rotate" | "store-keyring-verify"
            );
            let cli_operator_only = always_cli_operator_only
                || (crate::backends::has_backend_config(workspace.config())
                    && is_cli_operator_only_store_command(&name));
            if cli_operator_only && !crate::access::is_operator(&context) {
                let cmd_name = name.clone();
                let message = if always_cli_operator_only {
                    format!("{cmd_name} is CLI-only and operator-only")
                } else {
                    format!(
                        "{cmd_name} is CLI-only and operator-only when PostgreSQL backends are configured"
                    )
                };
                return Box::pin(async move {
                    let mut result = failure(
                        CommandError::new(error_codes::COMMAND_NOT_EXPOSED, message)
                            .with_suggestion("Run this command at the host's command line.")
                            .with_retryable(false),
                    );
                    remove(&mut result, SPACE_KEY);
                    result
                });
            }
            if let Some(member) = stray.get(&name).and_then(|members| {
                members
                    .iter()
                    .find(|member| input.get(**member).is_some_and(|value| !value.is_null()))
            }) {
                let error = CommandError::new(
                    error_codes::VALIDATION_ERROR,
                    format!("This command takes no `{member}` input"),
                )
                .with_suggestion(
                    "Leave the member out; pass only the space input the command's schema declares.",
                )
                .with_retryable(false);
                return Box::pin(async move {
                    let mut result = failure(error);
                    remove(&mut result, SPACE_KEY);
                    result
                });
            }
            let has_space = with_space.contains(&name);
            let has_spaces = with_spaces.contains(&name);
            let one_answer = (has_space || has_spaces)
                && Caller::of(workspace.config(), &context).gets_one_answer();
            let hide = move |error: CommandError| {
                if one_answer && error.code == crate::host::SPACE_NOT_FOUND {
                    crate::access::space_unavailable()
                } else {
                    error
                }
            };
            let many = has_spaces.then(|| resolve_many(&input, &context).map_err(hide));
            let resolved = if has_space {
                Some(resolve(&input, &context).map_err(hide))
            } else {
                None
            };
            Box::pin(async move {
                if let Some(Err(error)) = many {
                    let mut result = failure(error);
                    remove(&mut result, SPACE_KEY);
                    return result;
                }
                match resolved {
                    Some(Err(error)) => {
                        let mut result = failure(error);
                        remove(&mut result, SPACE_KEY);
                        result
                    }
                    Some(Ok(space)) => {
                        let mut result = next(context).await;
                        let refused = result
                            .error
                            .as_ref()
                            .is_some_and(|error| error.code == crate::access::SPACE_NOT_READABLE);
                        // A lane writer's mutation refused for its spaces (#3296) ran in none, and
                        // the resolved space may be a default the caller did not name.
                        let lane_refused = result
                            .error
                            .as_ref()
                            .is_some_and(|error| error.code == LANE_SPACES_REFUSED);
                        if (one_answer && refused) || lane_refused {
                            // Section 5.4's one answer carries nothing of the space: an
                            // undeclared one never resolved, so a declared one must not say so.
                            remove(&mut result, SPACE_KEY);
                        } else {
                            set(&mut result, SPACE_KEY, Value::String(space));
                        }
                        result
                    }
                    None => {
                        let mut result = next(context).await;
                        remove(&mut result, SPACE_KEY);
                        result
                    }
                }
            })
        },
    )
}

/// The access check (phase 5 sections 5.3 and 5.4), after the space check: for a command that
/// runs in spaces (its `space` or `spaces` input, or the default space for a plugin command or an
/// embedder's command without one), refuses a space the caller may not read by its `readers`, or
/// that its token grants no verb in, with `SPACE_NOT_READABLE` before anything else looks at the
/// call: section 5.4's one answer for every hosted caller but the operator, which the space check
/// also gives an undeclared space. So readability comes before scope, and before the plugin
/// gate's `PLUGIN_NOT_ENABLED`. It applies to every hosted caller but the operator, and to any
/// caller a token narrows; mode `none` and the operator are unchanged.
///
/// `spaced` maps each such command to whether its spaces come from its input (`true`) or are the
/// default space (`false`: a mounted tool's own `space` argument is the server's, not Umbel's).
pub(crate) fn access_check(
    workspace: Arc<Workspace>,
    spaced: Arc<BTreeMap<String, bool>>,
    resolve_many: ResolveSpaces,
) -> CommandMiddleware {
    Arc::new(
        move |name: String,
              input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let spaces = match spaced.get(&name) {
                None => return next(context),
                Some(true) => resolve_many(&input, &context),
                Some(false) => Ok(vec![workspace.default_space().as_str().to_owned()]),
            };
            let config = workspace.config();
            let caller = Caller::of(config, &context);
            // Mode `none` and the operator keep phases 2 to 4's checks (each handler's own, and the
            // plugin gate's), as section 14's point 10 asks.
            if !caller.gets_one_answer() && caller.narrowing() == &crate::access::Narrowing::None {
                return next(context);
            }
            let refused = match spaces {
                Ok(spaces) => spaces
                    .iter()
                    .find_map(|space| reader_filter(config, space, &caller).err()),
                // The space check refused these already; a refusal here names nothing new.
                Err(error) => Some(
                    if caller.gets_one_answer() && error.code == crate::host::SPACE_NOT_FOUND {
                        crate::access::space_unavailable()
                    } else {
                        error
                    },
                ),
            };
            match refused {
                Some(error) => Box::pin(async move { failure(error) }),
                None => next(context),
            }
        },
    )
}

/// Backend certification gate (phase 6 section 4.11; D134, D235), installed after `space_check`,
/// `access_check` and `scope_gate`: any unreadable or undeclared space has already received phase
/// 5 section 5.4's uniform refusal before this runs. For spaces mapped to a PostgreSQL backend,
/// refuses commands with `STORE_BACKEND_UNCERTIFIED` (or `STORE_CORRUPT` on MAC tampering) when
/// the backend lacks a verified `Space`-scope (or better) certification.
pub(crate) fn backend_certification_check(
    workspace: Arc<Workspace>,
    stores: crate::store::Hub,
    spaced: Arc<BTreeMap<String, bool>>,
    resolve_many: ResolveSpaces,
) -> CommandMiddleware {
    Arc::new(
        move |name: String,
              input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let is_operator = crate::access::is_operator(&context);
            // Enforce CLI-only/operator-only exposure BEFORE any backend inspection so a
            // non-operator library caller (whose context has no interface set) never observes
            // certification errors on `store-show` or `store-check` before `COMMAND_NOT_EXPOSED`.
            if crate::backends::has_backend_config(workspace.config())
                && !is_operator
                && is_cli_operator_only_store_command(&name)
            {
                let cmd_name = name.clone();
                return Box::pin(async move {
                    failure(
                        CommandError::new(
                            error_codes::COMMAND_NOT_EXPOSED,
                            format!(
                                "{cmd_name} is CLI-only and operator-only when PostgreSQL backends are configured"
                            ),
                        )
                        .with_suggestion("Run this command at the host's command line.")
                        .with_retryable(false),
                    )
                });
            }

            let has_state_backend = workspace.config().backends.state.is_some();
            let has_pg_keyring = !workspace.config().backends.backends.is_empty()
                && matches!(
                    workspace.config().backends.keyring,
                    Some(crate::workspace::KeyringConfig::Postgres { .. })
                );
            let is_repair_or_inspect = matches!(
                name.as_str(),
                "workspace-doctor"
                    | "workspace-show"
                    | "store-init"
                    | "store-certify"
                    | "store-move"
                    | "store-move-abort"
                    | "store-rebind"
                    | "store-rekey"
                    | "store-root-rotate"
                    | "store-keyring-verify"
                    | "event-rebuild"
            );
            let check_state = has_state_backend && !is_repair_or_inspect;
            let check_declared_separation = has_pg_keyring && !is_repair_or_inspect;

            let skip_space_store_checks = matches!(
                name.as_str(),
                "event-list"
                    | "event-ack"
                    | "event-rebuild"
                    | "space-list"
                    | "workspace-doctor"
                    | "workspace-show"
                    | "store-init"
                    | "store-certify"
                    | "store-move"
                    | "store-move-abort"
                    | "store-rebind"
                    | "store-rekey"
                    | "store-root-rotate"
                    | "store-keyring-verify"
            );

            let touched_spaces: Vec<String> = if skip_space_store_checks {
                Vec::new()
            } else {
                let spaces = match spaced.get(&name) {
                    None => Ok(Vec::new()),
                    Some(true) => resolve_many(&input, &context),
                    Some(false) => Ok(vec![workspace.default_space().as_str().to_owned()]),
                };
                spaces.unwrap_or_default()
            };

            let pg_spaces: Vec<String> = if workspace.config().backends.space_backends.is_empty() {
                Vec::new()
            } else {
                touched_spaces
                    .iter()
                    .filter(|space| {
                        crate::workspace::SpaceId::parse(space).is_ok_and(|id| {
                            workspace.config().backends.backend_of(&id)
                                != crate::workspace::EMBEDDED_BACKEND
                        })
                    })
                    .cloned()
                    .collect()
            };

            let is_store_restore = name == "store-restore";
            let is_embedded_space = |space: &str| -> bool {
                crate::workspace::SpaceId::parse(space).is_ok_and(|id| {
                    workspace.config().backends.backend_of(&id)
                        == crate::workspace::EMBEDDED_BACKEND
                })
            };
            let has_backends = crate::backends::has_backend_config(workspace.config());
            // D240: `store-restore` into an embedded space uses a restore-specific admission path
            // under `move.lock` and must NEVER run middleware move reconciliation (which could
            // race with `move.json` creation and advance a `verified` target or return
            // `SPACE_MOVED` before restore refuses with `STORE_RESTORE_NOT_EMPTY`).
            let move_spaces: Vec<String> = if has_backends {
                touched_spaces
                    .iter()
                    .filter(|s| !(is_store_restore && is_embedded_space(s)))
                    .cloned()
                    .collect()
            } else {
                Vec::new()
            };
            let probe_embedded_spaces: Vec<String> = if has_backends {
                Vec::new()
            } else {
                touched_spaces
                    .iter()
                    .filter(|s| !(is_store_restore && is_embedded_space(s)))
                    .cloned()
                    .collect()
            };

            if pg_spaces.is_empty()
                && move_spaces.is_empty()
                && probe_embedded_spaces.is_empty()
                && !check_state
                && !check_declared_separation
            {
                return Box::pin(
                    async move { lift_move_store_error(next(context).await, is_operator) },
                );
            }
            let non_operator_caller =
                (!is_operator).then(|| Caller::of(workspace.config(), &context));
            if let Some(ref caller) = non_operator_caller
                && (!pg_spaces.is_empty() || !move_spaces.is_empty())
            {
                let config = workspace.config();
                if let Some(err) = touched_spaces
                    .iter()
                    .find_map(|space| reader_filter(config, space, caller).err())
                {
                    return Box::pin(async move { failure(err) });
                }
            }
            let workspace_c = Arc::clone(&workspace);
            let stores = Arc::clone(&stores);
            Box::pin(async move {
                enum PreflightErr {
                    Cert(crate::backends::CertError),
                    Move(crate::moves::MoveError),
                    Auth(CommandError),
                }
                let checked = crate::store::store_blocking(move || -> Result<(), PreflightErr> {
                    if check_declared_separation {
                        stores
                            .check_declared_backends_separated()
                            .map_err(PreflightErr::Cert)?;
                    }
                    if check_state {
                        stores
                            .check_state_backend_certified()
                            .map_err(PreflightErr::Cert)?;
                    }
                    for space in &pg_spaces {
                        stores
                            .check_space_backend_certified(space)
                            .map_err(PreflightErr::Cert)?;
                    }
                    for space in &move_spaces {
                        stores
                            .reconcile_space_on_open(space)
                            .map_err(PreflightErr::Move)?;
                    }
                    // Probe embedded SQLite move evidence on the blocking pool (never on a Tokio
                    // worker thread) so clean embedded spaces bypass reconciliation instead of
                    // tripping the async-runtime guard.
                    for space in &probe_embedded_spaces {
                        if crate::workspace::SpaceId::parse(space).is_ok_and(|id| {
                            crate::store::has_embedded_move_evidence(&workspace_c, &id)
                        }) {
                            if let Some(ref caller) = non_operator_caller {
                                reader_filter(workspace_c.config(), space, caller)
                                    .map_err(PreflightErr::Auth)?;
                            }
                            stores
                                .reconcile_space_on_open(space)
                                .map_err(PreflightErr::Move)?;
                        }
                    }
                    Ok(())
                })
                .await;
                match checked {
                    Ok(Ok(())) => lift_move_store_error(next(context).await, is_operator),
                    Ok(Err(PreflightErr::Cert(cert_err))) => failure(
                        crate::backends::cert_error_to_command_error(&cert_err, is_operator),
                    ),
                    Ok(Err(PreflightErr::Move(move_err))) => failure(
                        crate::moves::move_error_to_command_error(&move_err, is_operator),
                    ),
                    Ok(Err(PreflightErr::Auth(err))) => failure(err),
                    Err(join_err) => failure(
                        CommandError::new(
                            error_codes::INTERNAL_ERROR,
                            format!("Backend certification check did not finish: {join_err}"),
                        )
                        .with_suggestion("Retry the command or run `umbel call workspace-doctor`.")
                        .with_retryable(true),
                    ),
                }
            })
        },
    )
}

/// Match a store error code prefix anchored at either the start of the message or immediately
/// after a `": "` wrapper separator (never mid-sentence inside caller text).
fn has_store_error_prefix(msg: &str, prefix: &str) -> bool {
    msg.starts_with(prefix) || msg.contains(&format!(": {prefix}"))
}

/// Lift phase 6 move/backend store codes (`SPACE_MOVING`, `SPACE_MOVED`, `STORE_UNAVAILABLE`,
/// `SPACE_BACKEND_UNSYNCED`, `KEYRING_UNAVAILABLE`) out of plugin-wrapped `STORE_BUSY`/`STORE_IO`
/// errors without altering plugin crates (sections 6.3 and 7.4).
fn lift_move_store_error(
    mut result: CommandResult<Value>,
    is_operator: bool,
) -> CommandResult<Value> {
    if result.success {
        return result;
    }
    let Some(error) = result.error.as_mut() else {
        return result;
    };
    let is_store_wrapped = matches!(
        error.code.as_str(),
        crate::store::codes::STORE_BUSY
            | crate::store::codes::STORE_IO
            | crate::store::codes::STORE_UNAVAILABLE
            | "SERVICE_UNAVAILABLE"
            | "BUSY"
            | "IO"
            | "MEMORY_UNAVAILABLE"
            | "INTERNAL_ERROR"
    );
    if !is_store_wrapped {
        return result;
    }
    let msg = error.message.as_str();
    if has_store_error_prefix(msg, "SPACE_MOVING:") {
        error.code = crate::store::codes::SPACE_MOVING.to_owned();
        error.retryable = Some(true);
        error.suggestion = Some(
            "A move is in progress for this space; retry once it completes or is aborted."
                .to_owned(),
        );
        error.details = None;
    } else if has_store_error_prefix(msg, "SPACE_MOVED:") {
        error.code = crate::store::codes::SPACE_MOVED.to_owned();
        error.retryable = Some(false);
        if !is_operator {
            error.message = "this space's store has moved and is no longer served here".to_owned();
            error.details = None;
        }
    } else if has_store_error_prefix(msg, "SPACE_BACKEND_UNSYNCED:") {
        error.code = crate::store::codes::SPACE_BACKEND_UNSYNCED.to_owned();
        error.retryable = Some(false);
        if !is_operator {
            error.message = "this space's store backend is not ready to serve".to_owned();
            error.details = None;
        }
    } else if has_store_error_prefix(msg, "STORE_UNAVAILABLE:") {
        error.code = crate::store::codes::STORE_UNAVAILABLE.to_owned();
        error.retryable = Some(true);
        if !is_operator {
            error.message = "the space store is temporarily unavailable".to_owned();
            error.details = None;
        }
    } else if has_store_error_prefix(msg, "KEYRING_UNAVAILABLE:") {
        error.code = crate::store::codes::KEYRING_UNAVAILABLE.to_owned();
        error.retryable = Some(true);
        if !is_operator {
            error.message = "the store keyring is temporarily unavailable".to_owned();
            error.details = None;
        }
    }
    result
}

/// What the plugin gate needs beyond the entries: the workspace (the spaces' readers) and the
/// ledger of what calls did to the stores.
pub(crate) struct GateContext {
    pub(crate) workspace: Arc<Workspace>,
    pub(crate) ledger: Arc<Ledger>,
    pub(crate) resolve_many: ResolveSpaces,
    pub(crate) default_space: String,
    /// The stores, to seal `dev.umbel/index` for a caller whose positions are sealed.
    pub(crate) stores: crate::store::Hub,
    /// Where a sealed result's host metadata waits for the journal.
    pub(crate) stash: Arc<crate::positions::Stash>,
    /// The erasure log's drain (phase 5 section 8.5): before a command that reads drafts, and
    /// after a call that erased memory, in the call's spaces.
    pub(crate) erasure: Arc<crate::plugins::ErasureDrain>,
    /// The shared stores a person-decided call is checked and spent against (phase 5 section
    /// 7.2, step 5); `None` in mode `none` without the local page, and without the `auth`
    /// feature, where nothing is decided on the person page.
    pub(crate) decisions: Option<Arc<dyn crate::person::DecisionLedger>>,
    /// The local arm (the Ideas host-review specification, section 6.2), where the local page is
    /// served; `None` elsewhere.
    pub(crate) local: Option<LocalArm>,
}

/// What the plugin gate's local arm needs: the gate, set once the person service is built, and
/// the marks it hands to the handler of a call it admitted.
pub(crate) struct LocalArm {
    pub(crate) gate: crate::person::LocalGateSlot,
    pub(crate) marks: Arc<crate::person::LocalMarks>,
}

/// The plugin gate (specification section 8.1), between the space check and approvals. For a
/// plugin command it resolves the space or spaces (the default space for a command with no
/// space input) and, before the handler runs, refuses a lane writer's mutation whose spaces are
/// not its event's one space with `LANE_SPACES_REFUSED` (#3296), one the instance is not enabled
/// for with
/// `PLUGIN_NOT_ENABLED` (naming to a hosted caller only the instance's spaces it reads), one the
/// caller may not read with `SPACE_NOT_READABLE`, and a
/// `confirm = "require-human"` command that no person confirmed at the terminal with
/// `CONFIRMATION_REQUIRED`. After the handler it removes every `dev.umbel/` key a plugin may not
/// set, keeps `dev.umbel/record`, reduces `dev.umbel/provenance` to the fields a command may
/// supply, keeps `dev.umbel/index` (for the call's spaces) and `dev.umbel/trust` only with the
/// value `"content"`, sets `dev.umbel/changes` from what the call wrote and
/// `dev.umbel/replay = "recorded"` when it used a store, and stamps `dev.umbel/plugin`. The event
/// stamp and the space check are outer, so `dev.umbel/space` and `dev.umbel/mutation` remain the
/// host's.
pub(crate) fn plugin_gate(
    entries: Arc<BTreeMap<String, GateEntry>>,
    gate: GateContext,
) -> CommandMiddleware {
    let gate = Arc::new(gate);
    Arc::new(
        move |name: String,
              input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let Some(entry) = entries.get(&name).cloned() else {
                return next(context);
            };
            let gate = Arc::clone(&gate);
            let spaces = if entry.space_command || entry.spaces_command {
                (gate.resolve_many)(&input, &context)
            } else {
                Ok(vec![gate.default_space.clone()])
            };
            Box::pin(async move {
                let spaces = match spaces {
                    Ok(spaces) => spaces,
                    Err(error) => return failure(error),
                };
                // The space the event is projected into: the `space` the input named, else the
                // default space (a call with only `spaces` included).
                let event_space = match (input.get("space"), spaces.as_slice()) {
                    (Some(named), [space]) if !named.is_null() => space.clone(),
                    _ => gate.default_space.clone(),
                };
                // A lane writer's mutation runs in its event's space alone (#3296): its records
                // can then be written only there, so the readers its event is bounded by are that
                // space's, and no record of a space its event's readers may not read is behind it.
                if entry.lane_writer
                    && entry.mutation
                    && spaces.iter().any(|space| *space != event_space)
                {
                    return failure(lane_space_refused(&name, entry.space_command));
                }
                let config = gate.workspace.config();
                let caller = Caller::of(config, &context);
                // For every hosted caller but the operator, and any caller a token narrows, the
                // access check has already refused a space it may not read, so the spaces named
                // here are readable (phase 5 section 5.4); mode `none` keeps phases 2 to 4's order.
                for space in &spaces {
                    if !entry.spaces.contains(space) {
                        // A hosted caller who is not the operator is told only of the instance's
                        // spaces it may read (section 9.4).
                        let shown: Vec<String> = match listed_for(config, &caller) {
                            Some(listed) => entry
                                .spaces
                                .iter()
                                .filter(|space| listed.contains(space))
                                .cloned()
                                .collect(),
                            None => entry.spaces.clone(),
                        };
                        return failure(
                            PluginError::not_enabled(&entry.instance, space, &shown)
                                .to_command_error(),
                        );
                    }
                }
                for space in &spaces {
                    if let Err(error) = reader_filter(config, space, &caller) {
                        return failure(error);
                    }
                }
                // Whose call it is, for the event of a lane writer that touched no record.
                let writer = crate::access::effective_principal_of(&context);
                // The mark of a call the local arm admitted, held for its handler while it runs.
                let mut held_mark = None;
                // Before a command that reads drafts, what another call or process erased is swept
                // (phase 5 section 8.5), after the space checks and before a person's decision is
                // spent; a sweep that fails refuses the call, retryably, as a busy store.
                if gate.erasure.sweeps_before(&entry.instance, &name) {
                    let drained = drain(&gate.erasure, Some(entry.instance.clone()), &spaces).await;
                    if drained.failed > 0 {
                        return failure(sweep_pending());
                    }
                }
                if entry.require_human {
                    match person_gate(
                        &entry,
                        &name,
                        &input,
                        &context,
                        config,
                        gate.decisions.as_ref().map(Arc::clone),
                        gate.local.as_ref(),
                    )
                    .await
                    {
                        Err(error) => return failure(error),
                        Ok(held) => held_mark = held,
                    }
                }
                // What this dispatch's services note for its event (#3296, #3416), under its
                // dispatch id, which AFD draws afresh for every dispatch and no caller chooses,
                // never its trace id, which a caller can repeat: held while the handler runs and
                // released however the call ends.
                let slot = context
                    .dispatch_id()
                    .map(|call| gate.ledger.hold_invocation(call.to_owned()));
                let mut result = next(context).await;
                // Whatever the handler did not take goes with the call.
                drop(held_mark);
                let (record, invocation) = slot
                    .map(crate::plugins::InvocationSlot::take)
                    .unwrap_or_default();
                // After a forget or an erase, every instance that sweeps does so now; one that
                // fails is swept again before its next call.
                if record.erased {
                    drain(&gate.erasure, None, &spaces).await;
                }
                let lane = LaneCall {
                    invocation: &invocation,
                    event_space: &event_space,
                    writer: writer.as_deref(),
                };
                sanitize(&mut result, &entry, &spaces, record, &lane);
                if caller.seals_positions() {
                    present_sealed(&mut result, &gate, &caller).await;
                }
                result
            })
        },
    )
}

/// The refusal while the erasure sweep before a call has not finished (phase 5 section 8.5):
/// `STORE_BUSY`, retryable, in the busy store's own words, so a caller who may read the space but
/// not an erased record learns of no erasure.
fn sweep_pending() -> CommandError {
    CommandError::new(crate::store::codes::STORE_BUSY, "busy: the store is busy")
        .with_suggestion(
            "Another process holds the store or the index writer; run the command again shortly.",
        )
        .with_retryable(true)
}

/// The erasure drain on a blocking thread, since it reads the log and runs plugin code.
async fn drain(
    erasure: &Arc<crate::plugins::ErasureDrain>,
    instance: Option<String>,
    spaces: &[String],
) -> crate::plugins::Drained {
    let erasure = Arc::clone(erasure);
    let spaces = spaces.to_vec();
    crate::store::store_blocking(move || erasure.drain(instance.as_deref(), Some(&spaces)))
        .await
        .unwrap_or(crate::plugins::Drained {
            swept: 0,
            failed: 1,
        })
}

/// The `require-human` gate (phase 2 section 3.4; phase 5 sections 7.1 and 7.2, step 5): on each
/// surface, the assurance the command's `person` names for it. At the CLI, `terminal` takes the
/// CLI's mark after its prompt, and `verified` a decision on the person page for this call; over
/// MCP only `verified`, and only a decision for this call; anywhere else (a batch, an in-process
/// agent, the library) nothing. The terminal mark never stands in for `verified`.
///
/// Where the local page is served (`local`, the Ideas host-review specification, section 6.2),
/// a `verified` MCP call goes to its local arm instead: a decision on the local page for this
/// call, spent once, whose mark (level `local`) the gate holds for the handler to carry, in a
/// slot reserved before anything is spent. Every other arm answers none: the relay or the CLI
/// set theirs before the call.
async fn person_gate(
    entry: &GateEntry,
    name: &str,
    input: &Value,
    context: &CommandContext,
    config: &crate::workspace::Config,
    ledger: Option<Arc<dyn crate::person::DecisionLedger>>,
    local: Option<&LocalArm>,
) -> Result<Option<crate::person::HeldMark>, CommandError> {
    use crate::plugins::Assurance;
    let person = entry.person.unwrap_or_default();
    // Step 10's library settlement applies to compiled memory confirmation alone. It is the
    // embedder's word for the operator, never a terminal mark or a person-page decision; the
    // memory service still checks ownership and records `embedder` assurance.
    if name == "memory-confirm"
        && entry.kind == PluginKind::Compiled
        && entry.memory_writer
        && !entry.pipeline
        && person.cli == Assurance::Terminal
        && crate::authority::embedder_human(context)
    {
        return if crate::authority::embedder_person(context, config) {
            Ok(None)
        } else {
            Err(CommandError::new(
                "MEMORY_CONFIRM_NOT_ALLOWED",
                "the library may confirm memory only for the operator's person",
            )
            .with_suggestion("Confirm as the operator through the library, or use the person page for your own record.")
            .with_retryable(false))
        };
    }
    // The CLI interface counts only on the host's own command line (sealed, phase 5 step 10); a
    // library context that sets it without the seal remains the library's. Only the explicit
    // operator-memory-confirmation exception above admits one.
    let interface = context.interface.filter(|interface| {
        *interface != CommandInterface::Cli || crate::authority::is_cli(context)
    });
    if context.interface == Some(CommandInterface::Mcp)
        && person.mcp == Some(Assurance::Verified)
        && let Some(local) = local
    {
        let Some(gate) = local.gate.get() else {
            return Err(crate::person::not_decided(name));
        };
        // The call's slot first, under its dispatch id, never its trace id, which a caller in
        // process chooses (#3590): a call that cannot be handed its mark (no dispatch id) is
        // refused before a decision is spent for it.
        let Some(held) = local
            .marks
            .reserve(context.dispatch_id().unwrap_or_default())
        else {
            return Err(crate::person::not_decided(name));
        };
        let mark = gate.decide(name, input, context).await?;
        held.fill(mark);
        return Ok(Some(held));
    }
    match interface {
        Some(CommandInterface::Cli) if person.cli == Assurance::Verified => {
            crate::person::admit(
                config,
                name,
                input,
                context,
                crate::person::Surface::Cli,
                ledger,
            )
            .await
        }
        Some(CommandInterface::Cli) => {
            if confirmed_by_a_person(name, context) {
                Ok(())
            } else {
                Err(require_human_refusal(name))
            }
        }
        Some(CommandInterface::Mcp) if person.mcp == Some(Assurance::Verified) => {
            crate::person::admit(
                config,
                name,
                input,
                context,
                crate::person::Surface::Mcp,
                ledger,
            )
            .await
        }
        _ if person.needs_preview() => Err(crate::person::not_decided(name)),
        _ => Err(require_human_refusal(name)),
    }
    .map(|()| None)
}

/// Whether a person at a terminal confirmed `command`: the call came through the CLI and the CLI
/// marked it after the prompt was answered. A batch, MCP, an in-process agent and the library
/// never carry the mark.
pub(crate) fn confirmed_by_a_person(command: &str, context: &CommandContext) -> bool {
    crate::authority::is_cli(context)
        && context
            .extra
            .get(HUMAN_CONFIRMED_KEY)
            .and_then(Value::as_str)
            == Some(command)
}

/// `CONFIRMATION_REQUIRED` for a `require-human` command run any way but at a terminal.
pub(crate) fn require_human_refusal(command: &str) -> CommandError {
    CommandError::new(
        error_codes::CONFIRMATION_REQUIRED,
        format!("'{command}' must be confirmed by a person at a terminal"),
    )
    .with_suggestion(
        "Run it with the umbel command at a terminal, without --yes or --approve, and answer its prompt.",
    )
    .with_retryable(false)
}

/// Reduce a plugin result's metadata to what a plugin may supply, record what the call did to
/// the stores, and stamp the plugin.
fn sanitize(
    result: &mut CommandResult<Value>,
    entry: &GateEntry,
    spaces: &[String],
    record: crate::plugins::CallRecord,
    lane: &LaneCall<'_>,
) {
    let mounted = entry.kind == PluginKind::Mounted;
    let success = result.success;
    let metadata = metadata_mut(result);
    // A mounted server supplies no provenance: it is outside the host.
    let provenance = metadata
        .extra
        .get(PROVENANCE_KEY)
        .and_then(supplied_fields)
        .filter(|_| !mounted);
    // The named allow-list (phase 2 specification, section 3.3, rule 7), for compiled and
    // component plugins only: the index state of the call's spaces, and the content trust label
    // with its one value.
    let index = metadata
        .extra
        .get(INDEX_KEY)
        .and_then(|value| index_state(value, spaces))
        .filter(|_| !mounted);
    let content = (metadata.extra.get(TRUST_KEY).and_then(Value::as_str) == Some("content")
        && !mounted)
        .then(|| Value::String("content".to_owned()));
    // A compiled or component plugin may say that a successful call changed nothing (D224): a
    // repeat that found its effect already there. It hides no store change: only an instance
    // that holds no store write grant may say it, a call the host saw write a revision, confirm
    // or erase is projected whatever the plugin says, and a mounted server, outside the host,
    // cannot say it at all.
    let said_unchanged = !mounted
        && !entry.store_writer
        && success
        && metadata.extra.get(NO_CHANGE_KEY) == Some(&Value::Bool(true))
        && record.count == 0
        && record.memory.count == 0
        && record.confirmation.is_none()
        && record.erasure.is_none();
    // A compiled or component result may carry a record for the event projector; nothing a
    // mounted server says about the host is kept.
    metadata
        .extra
        .retain(|key, _| !key.starts_with(HOST_PREFIX) || (key == RECORD_KEY && !mounted));
    if let Some(provenance) = provenance {
        metadata.extra.insert(PROVENANCE_KEY.to_owned(), provenance);
    }
    if let Some(index) = index {
        metadata.extra.insert(INDEX_KEY.to_owned(), index);
    }
    if let Some(content) = content {
        metadata.extra.insert(TRUST_KEY.to_owned(), content);
    }
    metadata.extra.insert(
        PLUGIN_KEY.to_owned(),
        json!({ "id": entry.instance, "kind": entry.kind.as_str() }),
    );
    // The revisions the call wrote, set by the host after the plugin's own keys were removed. A
    // forged `dev.umbel/changes` is gone with every other key the plugin may not set.
    if success && record.count > 0 {
        metadata.extra.insert(
            CHANGES_KEY.to_owned(),
            json!({ "fromRev": record.from_rev, "toRev": record.to_rev, "count": record.count }),
        );
    }
    // Authority and confirmation are host-owned (phase 3 step 4, amendment 12): from what the host
    // did in this call, never from the plugin, which `supplied_fields` and the retain above remove.
    let authority = match &record.authority {
        crate::plugins::Assigned::One(authority) if success => Value::String(authority.clone()),
        _ => Value::Null,
    };
    let confirmation = record
        .confirmation
        .clone()
        .filter(|_| success)
        .unwrap_or(Value::Null);
    // The erased principal's notice of a `memory-erase` (phase 5 section 8.4), from the erase the
    // host performed, and only then. The record kind `memory-erase-notice` is that notice's alone: a
    // result naming it for a call in which the host erased nothing loses the record, so no plugin
    // can put a look-alike notice in anyone's stream (step 10's review).
    let erasure = record.erasure.clone().filter(|_| success);
    let notice_kind = metadata
        .extra
        .get(RECORD_KEY)
        .and_then(|record| record.get("kind"))
        .and_then(Value::as_str)
        == Some("memory-erase-notice");
    if notice_kind && erasure.is_none() {
        metadata.extra.remove(RECORD_KEY);
    }
    if !authority.is_null() || !confirmation.is_null() || erasure.is_some() {
        let mut host = json!({ "authority": authority, "confirmation": confirmation });
        if let Some(erasure) = erasure {
            host["erasure"] = erasure;
        }
        metadata.extra.insert(AUTHORITY_KEY.to_owned(), host);
    }
    if success && record.memory.count > 0 {
        metadata.extra.insert(
            CHANGES_KEY.to_owned(),
            json!({
                "store": "memory",
                "fromRev": record.memory.from_rev,
                "toRev": record.memory.to_rev,
                "count": record.memory.count,
            }),
        );
    }
    if said_unchanged || (success && entry.memory_writer && record.memory.count == 0) {
        // A replay, a refused capture, a forget that found nothing, an empty sweep: no event.
        metadata
            .extra
            .insert(NO_CHANGE_KEY.to_owned(), Value::Bool(true));
    }
    if success && !mounted && entry.lane_writer {
        lane_event_access(metadata, entry, lane);
    }
    if (entry.memory_writer || entry.lane_writer)
        && let Some(Value::Object(provenance)) = metadata.extra.get_mut(PROVENANCE_KEY)
    {
        for field in MEMORY_SEALED_FIELDS {
            provenance.remove(*field);
        }
    }
    if mounted || record.used {
        // Recorded, not replayable (architecture section 8): the journal keeps the stamp, and
        // replay never calls the handler again. A mounted answer is external content; a
        // store-backed answer depends on a store the journal does not hold.
        metadata
            .extra
            .insert(REPLAY_KEY.to_owned(), Value::String("recorded".to_owned()));
    }
    if mounted {
        metadata
            .extra
            .insert(TRUST_KEY.to_owned(), Value::String("external".to_owned()));
    }
}

/// The code of a lane writer's mutation refused for its spaces (#3296).
pub(crate) const LANE_SPACES_REFUSED: &str = "LANE_SPACES_REFUSED";

/// The refusal of a lane writer's mutation whose spaces are not its event's one space (#3296).
/// It names no space: the one the event would be in may be a default the caller did not name.
fn lane_space_refused(command: &str, has_space: bool) -> CommandError {
    let suggestion = if has_space {
        "Name one space with `space`, and call it once for each space."
    } else {
        "This command runs in the default space only: leave `spaces` out."
    };
    CommandError::new(
        LANE_SPACES_REFUSED,
        format!("`{command}` writes declared records, so it runs in one space only"),
    )
    .with_suggestion(suggestion)
    .with_retryable(false)
}

/// What decides the access of a lane writer's event (#3296).
struct LaneCall<'a> {
    /// What the call's services noted under its dispatch id.
    invocation: &'a crate::plugins::Invocation,
    /// The space the event is projected into.
    event_space: &'a str,
    /// The call's effective principal.
    writer: Option<&'a str>,
}

/// The access set of a lane writer's event (#3296), which the host owns as it owns the records'
/// (D169). For a call that put or decided a declared record: who, reading the event's space, may
/// read every such record ([`Invocation::access`](crate::plugins::Invocation::access): the
/// [`meet`](crate::plugins::meet) of their stored sets), met with the plugin's own `access` when it
/// supplied one, so a plugin can narrow its
/// event's readers and never widen them; with no token left, the writer's principal, who reads
/// every record it wrote. A mutation that wrote nothing is its writer's too. One that wrote only
/// what is not a declared record keeps the plugin's access, as before; so does a read, which makes
/// no event. A call that wrote a record of another space than its event's makes no event at all:
/// the gate refuses such a call before its handler, so this is a second line that admits no one.
fn lane_event_access(metadata: &mut ResultMetadata, entry: &GateEntry, lane: &LaneCall<'_>) {
    if lane.invocation.elsewhere(lane.event_space) {
        metadata
            .extra
            .insert(NO_CHANGE_KEY.to_owned(), Value::Bool(true));
        return;
    }
    let supplied: Option<Vec<String>> = metadata
        .extra
        .get(PROVENANCE_KEY)
        .and_then(|provenance| provenance.get("access"))
        .and_then(Value::as_array)
        .map(|tokens| {
            tokens
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|tokens| !tokens.is_empty());
    let mut access = match lane.invocation.access(lane.event_space) {
        Some(records) => match &supplied {
            Some(supplied) => crate::plugins::meet(&records, supplied),
            None => records,
        },
        None if entry.mutation && !lane.invocation.wrote => Vec::new(),
        None => return,
    };
    if access.is_empty() {
        // A declared record needs a principal to be put or decided, so only a mutation that
        // wrote nothing can lack one here; it keeps the plugin's access, as every call did.
        let Some(writer) = lane.writer else {
            debug_assert!(
                lane.invocation.records.is_empty(),
                "a record put with no principal"
            );
            return;
        };
        access = vec![format!("principal:{writer}")];
    }
    let access = Value::from(access);
    match metadata.extra.get_mut(PROVENANCE_KEY) {
        Some(Value::Object(provenance)) => {
            provenance.insert("access".to_owned(), access);
        }
        _ => {
            metadata
                .extra
                .insert(PROVENANCE_KEY.to_owned(), json!({ "access": access }));
        }
    }
}

/// The host key a sealed result carries in place of what it left out: an opaque random reference
/// to the stash, which the journal takes back (phase 5 section 9.3).
pub(crate) const JOURNAL_REF_KEY: &str = "dev.umbel/journal-ref";

/// A result as a caller whose positions are sealed sees it (phase 5 section 9.3): no
/// `dev.umbel/changes`, no record `version`, and `dev.umbel/index`'s `applied` and `head` each
/// the sealed last document revision the caller can read at or below it (the key is left out
/// when that cannot be read). The changes and the version are kept in the stash under a fresh
/// random reference the result carries, which the journal's last look takes back, so the
/// journal and every event stream record them whole; nothing about them reaches the caller.
async fn present_sealed(result: &mut CommandResult<Value>, gate: &GateContext, caller: &Caller) {
    let journaled = result.success || gate.workspace.config().journal.record_failures;
    let Some(metadata) = result.metadata.as_mut() else {
        return;
    };
    let mut raw = Map::new();
    if let Some(changes) = metadata.extra.remove(CHANGES_KEY) {
        raw.insert(CHANGES_KEY.to_owned(), changes);
    }
    if let Some(Value::Object(record)) = metadata.extra.get_mut(RECORD_KEY)
        && let Some(version) = record.remove("version")
    {
        raw.insert("version".to_owned(), version);
    }
    if let Some(index) = metadata.extra.remove(INDEX_KEY) {
        let workspace = Arc::clone(&gate.workspace);
        let stores = Arc::clone(&gate.stores);
        let caller = caller.clone();
        if let Ok(Some(sealed)) =
            crate::store::store_blocking(move || sealed_index(&index, &workspace, &stores, &caller))
                .await
        {
            metadata.extra.insert(INDEX_KEY.to_owned(), sealed);
        }
    }
    // Only for a result the journal records: a failure is journaled only when the workspace
    // records failures, and nothing else would take the entry back.
    if !raw.is_empty() && journaled {
        let reference = crate::host::new_trace_id();
        gate.stash.put(&reference, raw);
        metadata
            .extra
            .insert(JOURNAL_REF_KEY.to_owned(), Value::String(reference));
    }
}

/// `{ <space>: { applied, head, schema } }` with `applied` and `head` sealed for `caller`;
/// `None` when a store or a filter cannot be read.
fn sealed_index(
    index: &Value,
    workspace: &Workspace,
    stores_hub: &crate::store::Hub,
    caller: &Caller,
) -> Option<Value> {
    let presenter = crate::positions::Presenter::of(workspace, caller).ok()?;
    let config = workspace.config();
    let mut out = Map::new();
    for (space, state) in index.as_object()? {
        let filter = reader_filter(config, space, caller).ok()?;
        let stores = stores_hub.space(space).ok()?;
        let mut shown = state.as_object()?.clone();
        for field in ["applied", "head"] {
            let rev = shown.get(field)?.as_u64()?;
            let last = stores.documents.last_readable_document(rev, &filter).ok()?;
            shown.insert(field.to_owned(), presenter.revision(space, last));
        }
        out.insert(space.clone(), Value::Object(shown));
    }
    Some(Value::Object(out))
}

/// `{ <space>: { applied, head, schema } }` reduced to the spaces of the call, each with three
/// unsigned integers and nothing else; `None` when nothing is left.
fn index_state(value: &Value, spaces: &[String]) -> Option<Value> {
    let kept: Map<String, Value> = value
        .as_object()?
        .iter()
        .filter(|(space, _)| spaces.contains(space))
        .filter_map(|(space, state)| {
            let state = state.as_object()?;
            let fields = ["applied", "head", "schema"];
            let valid = state.len() == fields.len()
                && fields
                    .iter()
                    .all(|field| state.get(*field).is_some_and(Value::is_u64));
            valid.then(|| (space.clone(), Value::Object(state.clone())))
        })
        .collect();
    (!kept.is_empty()).then_some(Value::Object(kept))
}

#[cfg(test)]
mod lift_move_error_tests {
    use super::*;
    use crate::moves::{MoveError, move_error_to_store_error};

    #[test]
    fn lift_move_store_error_pins_all_store_error_prefixes() {
        #[cfg_attr(not(feature = "store-postgres"), allow(unused_mut))]
        let mut cases: Vec<(MoveError, &str, bool)> = vec![
            (
                MoveError::Store(umbel_store::StoreError::Frozen),
                crate::store::codes::SPACE_MOVING,
                true,
            ),
            (
                MoveError::Moved {
                    to: "pg1".to_owned(),
                    move_id: Some("mv-1".to_owned()),
                },
                crate::store::codes::SPACE_MOVED,
                false,
            ),
            (
                MoveError::Unsynced {
                    move_id: Some("mv-1".to_owned()),
                    reason: "source mismatch".to_owned(),
                },
                crate::store::codes::SPACE_BACKEND_UNSYNCED,
                false,
            ),
            (
                MoveError::TargetUnavailable {
                    backend: "pg1".to_owned(),
                    reason: "down".to_owned(),
                },
                crate::store::codes::STORE_UNAVAILABLE,
                true,
            ),
        ];
        #[cfg(feature = "store-postgres")]
        cases.push((
            MoveError::KeyringUnavailable {
                reason: "locked".to_owned(),
            },
            crate::store::codes::KEYRING_UNAVAILABLE,
            true,
        ));

        for (move_err, expected_code, expected_retryable) in cases {
            let store_err = move_error_to_store_error(move_err);
            let host_err = crate::store::host_error(store_err);
            let wrapped = failure(CommandError::new(
                crate::store::codes::STORE_IO,
                format!("plugin failed: {host_err}"),
            ));
            let lifted = lift_move_store_error(wrapped, false);
            let err = lifted.error.expect("error present");
            assert_eq!(
                err.code, expected_code,
                "expected {expected_code} for wrapped `{host_err}`"
            );
            assert_eq!(err.retryable, Some(expected_retryable));
        }

        // Caller-supplied text mentioning a prefix mid-sentence must NOT be rewritten.
        let benign = failure(CommandError::new(
            crate::store::codes::STORE_IO,
            "failed reading user document mentioning SPACE_MOVED: not a move error".to_owned(),
        ));
        let untouched = lift_move_store_error(benign, false);
        let err = untouched.error.expect("error present");
        assert_eq!(err.code, crate::store::codes::STORE_IO);
    }
}
