//! Built-in commands the command line runs without sealing a host: `workspace-migrate`, on a
//! workspace that does not open until it runs; `plugin-manifest-upgrade`, for a plugin whose
//! retired manifest stops the host sealing; and `plugin-new` / `plugin-check`, which operate on a
//! plugin directory without needing a workspace (phase 7 specification, sections 1.4, 1.7 and 7.5).

use std::path::PathBuf;
use std::sync::Arc;

use afd::{CommandInterface, error_codes};
use serde_json::Value;

#[cfg(feature = "store-embedded")]
use super::discover;
use super::{Environment, Input, Writers, stdin};
use crate::host::HostBuilder;
#[cfg(feature = "store-embedded")]
use crate::host::HostError;
use crate::host::helpers::UnsealedSetup;
use crate::journal_policy::{JOURNAL_UNAVAILABLE, JournalPolicy};
use crate::workspace::Workspace;

/// Whether `command` runs locally without opening or locating a workspace, so a CLI [`super::Forward`]
/// must never intercept it (phase 7 specification, sections 1.7 and 7.5).
pub(super) fn is_workspace_free(command: &str) -> bool {
    #[cfg(feature = "testkit")]
    if command == "guide-reference" {
        return true;
    }
    matches!(
        command,
        "plugin-manifest-upgrade" | "plugin-new" | "plugin-check"
    )
}

/// Run `command` here when it is one the command line runs without a host, or hand back `input`.
pub(super) async fn run<F>(
    command: &str,
    flag: &Option<PathBuf>,
    input: Input,
    configure: &mut Option<F>,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> Result<i32, Input>
where
    F: FnOnce(HostBuilder) -> HostBuilder,
{
    match command {
        #[cfg(feature = "store-embedded")]
        "workspace-migrate" => {
            Ok(Box::pin(run_workspace_migrate(flag, input, environment, writers)).await)
        }
        "plugin-manifest-upgrade" => {
            Ok(Box::pin(run_manifest_upgrade(input, environment, writers)).await)
        }
        "plugin-new" => Ok(Box::pin(run_plugin_new(input, configure, environment, writers)).await),
        "plugin-check" => {
            Ok(Box::pin(run_plugin_check(input, configure, environment, writers)).await)
        }
        #[cfg(feature = "testkit")]
        "guide-reference" => Ok(Box::pin(run_guide_reference(input, environment, writers)).await),
        _ => {
            let _ = (flag, configure);
            Err(input)
        }
    }
}

/// Whether `command` with `input` must bypass [`crate::host::HostBuilder::seal`] and run directly against an
/// opened workspace.
///
/// Any `store-move` or `store-move-abort` call carrying `space` stays on the sealed [`crate::host::Host`] path
/// so deployment admission (single-mode cutover fence, shared-mode `CertificationScope::Full` and
/// authority checks), embedder `JournalPolicies`, and ordinary mutation audit journaling all apply.
/// Calls without `space` (host-state `--state` migrations and bare selectorless probes) stay on
/// the direct CLI path; `MoveHandler` and `AbortHandler` refuse to execute any space operation
/// unless `space` is present.
pub(super) fn should_run_direct_cli(command: &str, input: &Input) -> bool {
    match command {
        "store-init"
        | "store-certify"
        | "store-rebind"
        | "store-rekey"
        | "store-root-rotate"
        | "store-keyring-verify" => true,
        "store-move" | "store-move-abort" => !matches!(
            input,
            Input::Ready(value) | Input::ReadyFromStdin(value) if value.get("space").is_some()
        ),
        _ => false,
    }
}

/// `workspace-migrate` on the command line (the phase 7 specification, section 1.4): run against
/// the discovered workspace's root without opening it as the host would, since a workspace that
/// needs migrating does not open, and without the embedder's journal policies: it writes no
/// journal entry, and a workspace with nothing to migrate is left byte for byte as it was.
#[cfg(feature = "store-embedded")]
async fn run_workspace_migrate(
    flag: &Option<PathBuf>,
    input: Input,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    let located = match discover(
        flag.as_deref(),
        environment.workspace.as_ref(),
        &environment.cwd,
    ) {
        Ok(located) => located,
        Err(error) => return writers.host_error(HostError::from(error)),
    };
    let Some(input) = read_input(input, environment, writers) else {
        return 1;
    };
    let builtin = crate::commands::workspace_migrate(located.root, None);
    run_unsealed(builtin, input, environment, writers).await
}

/// `plugin-manifest-upgrade` on the command line (the phase 7 specification, section 1.7): run
/// without a host, since a workspace that enables a plugin with a retired manifest does not seal,
/// and the plugin directory need not be in a workspace at all. A relative `path` is the caller's,
/// from the directory the command runs in.
async fn run_manifest_upgrade(
    input: Input,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    let Some(mut input) = read_input(input, environment, writers) else {
        return 1;
    };
    if let Some(path) = input.get("path").and_then(Value::as_str)
        && !path.is_empty()
    {
        let absolute = environment.cwd.join(path).display().to_string();
        input["path"] = Value::String(absolute);
    }
    run_unsealed(
        crate::commands::plugin_manifest_upgrade(),
        input,
        environment,
        writers,
    )
    .await
}

/// Inspect the binary's compiled plugins, release tag and journal policies without opening any
/// workspace on disk.
fn probe_binary<F>(configure: &mut Option<F>, environment: &Environment) -> UnsealedSetup
where
    F: FnOnce(HostBuilder) -> HostBuilder,
{
    let fallback = || UnsealedSetup {
        compiled: Vec::new(),
        release_tag: format!("umbel-v{}", env!("CARGO_PKG_VERSION")),
        journal: None,
    };
    let Some(configure) = configure.take() else {
        return fallback();
    };
    match Workspace::unwritten(&environment.cwd) {
        Ok(workspace) => configure(HostBuilder::from_workspace(workspace)).into_unsealed_setup(),
        Err(_) => fallback(),
    }
}

/// Refuse an unsealed command before side effects when the embedder requires a durable journal
/// entry for it: no workspace is open here, so a required write-ahead intent cannot be recorded.
fn enforce_required_journal(
    command: &str,
    setup: &UnsealedSetup,
    writers: &mut Writers<'_>,
) -> Option<i32> {
    let policies = setup.journal.as_ref()?;
    if policies.policy(command) != Some(JournalPolicy::Required) {
        return None;
    }
    let error = afd::CommandError::new(
        JOURNAL_UNAVAILABLE,
        format!(
            "{command} requires a durable journal entry by host policy, and no workspace journal is open on the workspace-free CLI path"
        ),
    )
    .with_suggestion(policies.unavailable_suggestion())
    .with_retryable(true);
    Some(writers.exit_for(&afd::failure(error)))
}

/// `plugin-new` on the command line (phase 7 specification, section 7.5): runs outside a workspace
/// because it writes a new plugin directory and reads no workspace.
async fn run_plugin_new<F>(
    input: Input,
    configure: &mut Option<F>,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32
where
    F: FnOnce(HostBuilder) -> HostBuilder,
{
    let Some(input) = read_input(input, environment, writers) else {
        return 1;
    };
    let setup = probe_binary(configure, environment);
    if let Some(code) = enforce_required_journal("plugin-new", &setup, writers) {
        return code;
    }
    run_unsealed(
        crate::commands::plugin_new(setup.release_tag, Some(environment.cwd.clone())),
        input,
        environment,
        writers,
    )
    .await
}

/// `plugin-check` on the command line (phase 7 specification, section 7.5): runs outside a
/// workspace; `boot` already seals its own temporary host, and compiled plugins are read from the
/// binary's `configure` hook without opening any workspace.
async fn run_plugin_check<F>(
    input: Input,
    configure: &mut Option<F>,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32
where
    F: FnOnce(HostBuilder) -> HostBuilder,
{
    let Some(mut input) = read_input(input, environment, writers) else {
        return 1;
    };
    let setup = probe_binary(configure, environment);
    if let Some(code) = enforce_required_journal("plugin-check", &setup, writers) {
        return code;
    }
    if let Some(path) = input.get("path").and_then(Value::as_str)
        && !path.is_empty()
    {
        let absolute = environment.cwd.join(path).display().to_string();
        input["path"] = Value::String(absolute);
    }
    run_unsealed(
        crate::commands::plugin_check(setup.compiled),
        input,
        environment,
        writers,
    )
    .await
}

/// `guide-reference` on the command line (phase 7 specification, section 7.4; development only,
/// behind `testkit`): writes `manifest.md`, `grants.md` and `errors.md` from the binary's tables.
#[cfg(feature = "testkit")]
async fn run_guide_reference(
    input: Input,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    let Some(mut input) = read_input(input, environment, writers) else {
        return 1;
    };
    if let Some(dir) = input.get("dir").and_then(Value::as_str)
        && !dir.is_empty()
    {
        let absolute = environment.cwd.join(dir).display().to_string();
        input["dir"] = Value::String(absolute);
    }
    run_unsealed(
        crate::guide_reference::command(),
        input,
        environment,
        writers,
    )
    .await
}

/// The command's input as one JSON value, or `None` once the failure is written.
fn read_input(input: Input, environment: &Environment, writers: &mut Writers<'_>) -> Option<Value> {
    match input {
        Input::Ready(value) | Input::ReadyFromStdin(value) => Some(value),
        Input::Stdin => match stdin::read_object(environment.console.as_ref()) {
            Ok(value) => Some(value),
            Err(error) => {
                writers.exit_for(&afd::failure(*error));
                None
            }
        },
    }
}

/// Run one built-in command on the command line without sealing a host: its own registry, the
/// CLI interface and the environment's clock.
async fn run_unsealed(
    builtin: crate::commands::Builtin,
    input: Value,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    let name = builtin.definition.name.clone();
    let registry = afd::CommandRegistry::new();
    if let Err(error) = registry.register_with_schema(builtin.definition, builtin.schema) {
        return writers.failure(
            error_codes::INTERNAL_ERROR,
            &format!("failed to register {name}: {error}"),
            "Report this internal error.",
        );
    }
    let mut context = afd::CommandContext::new()
        .with_trace_id(crate::host::new_trace_id())
        .with_interface(CommandInterface::Cli);
    if let Some(at) = environment.clock {
        context.clock = Some(Arc::new(afd::fixed_clock(at)) as Arc<dyn afd::Clock>);
    }
    let result = registry.execute(&name, input, Some(context)).await;
    writers.exit_for(&result)
}
