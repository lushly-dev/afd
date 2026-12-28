//! Small sealing and trace-id helpers kept out of `host/mod.rs`.

#[cfg(feature = "auth")]
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::sync::Arc;

use afd::server::{McpServer, SkillCatalog};
use afd::{Clock, CommandContext, CommandDefinition, CommandRegistry};
use serde_json::Value;

use super::{HostError, RESERVED_VERBS, journal_redact};
use crate::plugins::{self, LoadedPlugins, LoadedSkill};
use crate::workspace::Workspace;

/// What workspace-free CLI commands (`plugin-new`, `plugin-check`) read from a binary's
/// `HostBuilder` configuration without opening any workspace on disk.
#[cfg(feature = "cli")]
pub(crate) struct UnsealedSetup {
    pub(crate) compiled: Vec<Arc<dyn plugins::CompiledPlugin>>,
    pub(crate) release_tag: String,
    pub(crate) journal: Option<crate::journal_policy::JournalPolicies>,
}

impl super::HostBuilder {
    /// Pin the upstream Umbel release tag that `plugin-new` writes into generated scaffolds
    /// (phase 7 specification, section 5.3). Independent of [`Self::with_server_identity`], so a
    /// host binary with its own product version (such as a compiled plugin's `umbel-<id>` at
    /// `0.1.0`) still pins generated scaffolds to the Umbel release tag it was built against.
    #[must_use]
    pub fn with_release_tag(mut self, tag: impl Into<String>) -> Self {
        self.release_tag = Some(tag.into());
        self
    }

    /// Consume a builder configured over an in-memory placeholder workspace to inspect its
    /// compiled plugins, release tag and journal policies for workspace-free CLI commands
    /// (`plugin-check` and `plugin-new`, phase 7 section 7.5).
    #[cfg(feature = "cli")]
    pub(crate) fn into_unsealed_setup(self) -> UnsealedSetup {
        let release_tag = self
            .release_tag
            .unwrap_or_else(|| format!("umbel-v{}", env!("CARGO_PKG_VERSION")));
        UnsealedSetup {
            compiled: self.compiled,
            release_tag,
            journal: self.journal,
        }
    }
}

/// In a hosted mode, a task's lease (phase 5 section 12.2, ten seconds) must outlast the longest
/// wait for another process's write by a clear margin.
#[cfg(feature = "auth")]
pub(super) fn task_lease_outlasts_lock_wait(
    config: &crate::workspace::Config,
) -> Result<(), HostError> {
    let wait = config.store.lock_timeout_ms;
    let most = crate::shared::tasks::MAX_LOCK_WAIT_MS;
    if config.auth.mode.is_hosted() && wait > most {
        return Err(HostError::from(
            crate::workspace::WorkspaceError::config_invalid(
                "store.lock_timeout_ms",
                format!(
                    "is {wait}, longer than a hosted workspace allows ({most}): a task's lease lasts {} ms, and a renewal waiting this long for another process's write could let a live task be declared lost; set it to {most} or less",
                    crate::shared::tasks::LEASE_MS
                ),
            ),
        ));
    }
    Ok(())
}

/// Why an embedder's command may not run as an MCP task, if it may not (phase 5 section 12.2).
pub(super) fn task_refusal(command: &CommandDefinition) -> Option<&'static str> {
    if !command.task_support().allows_task() {
        None
    } else if !command.expose.mcp {
        Some("may run as a task but is not exposed to MCP: only an MCP tools/call becomes a task")
    } else if !command.is_mutation() {
        Some(
            "may run as a task but is not a mutation: a read's result carries content, which a task record must not keep",
        )
    } else {
        None
    }
}

/// The gated commands with a `verified` surface, and what their decisions need (phase 5 sections
/// 2.3 and 7.2).
#[cfg(feature = "auth")]
pub(super) fn person_commands(
    registry: &CommandRegistry,
    loaded: &LoadedPlugins,
) -> BTreeMap<String, crate::person::service::PersonCommand> {
    loaded
        .gate
        .iter()
        .filter_map(|(name, entry)| {
            let person = entry.person.filter(|person| person.needs_preview())?;
            if !entry.require_human || entry.pipeline {
                return None;
            }
            let preview = entry.preview.clone()?;
            let properties: Vec<String> = registry
                .get_tool(&preview)
                .and_then(|tool| {
                    tool.get("inputSchema")?
                        .get("properties")?
                        .as_object()
                        .map(|properties| properties.keys().cloned().collect())
                })
                .unwrap_or_default();
            Some((
                name.clone(),
                crate::person::service::PersonCommand {
                    preview,
                    properties,
                    shown: entry.shown.clone(),
                    cli: person.cli,
                    mcp: person.mcp,
                    spaced: entry.space_command || entry.spaces_command,
                    stray: crate::auth::scopes::stray_members(
                        Some(entry),
                        entry.space_command,
                        entry.spaces_command,
                    ),
                },
            ))
        })
        .collect()
}

/// Append the host's built-in skills to `loaded` unless `[skills] host = false` turns them off
/// (phase 7 specification, section 6.1; D254).
pub(super) fn attach_host_skills(
    loaded: &mut LoadedPlugins,
    workspace: &Workspace,
    version: &str,
    release_tag: &str,
) -> Result<(), HostError> {
    if !workspace.config().skills.host {
        return Ok(());
    }
    loaded
        .skills
        .extend(crate::skills::load_host_skills(version, release_tag)?);
    Ok(())
}

/// Serve the host and loaded plugins' skills on the Skills extension and as resources
/// (specification section 8.3, phase 7 section 6.1). With no skill the server is unchanged: it
/// declares neither.
pub(super) fn serve_skills(
    server: McpServer,
    loaded: &LoadedPlugins,
) -> Result<McpServer, HostError> {
    if loaded.skills.is_empty() {
        return Ok(server);
    }
    let catalog = SkillCatalog::new(loaded.skills.iter().map(LoadedSkill::to_skill).collect())
        .map_err(|problem| HostError::from(plugins::PluginError::load_failed("skills", problem)))?;
    Ok(server.with_skills(catalog))
}

/// Validate an embedder-supplied command before registering it on the host.
pub(super) fn validate_embedder_command(pending: &super::Pending) -> Result<(), HostError> {
    if let Some(problem) = task_refusal(pending.definition()) {
        return Err(HostError::config_invalid(
            &format!("Command `{}`", pending.name()),
            problem,
            "Run it inline (TaskSupport::Never), or make it a mutation exposed to MCP whose result holds counts and ids, never content.",
        ));
    }
    if let Some(verb) = reserved_verb(pending.name()) {
        return Err(HostError::config_invalid(
            &format!("Command `{}`", pending.name()),
            &format!("starts with `{verb}`, a reserved CLI verb"),
            &format!(
                "Rename the command so that its first word is not one of: {}.",
                RESERVED_VERBS.join(", ")
            ),
        ));
    }
    Ok(())
}

/// The reserved CLI verb a command name starts with, if any.
pub(super) fn reserved_verb(name: &str) -> Option<&'static str> {
    let first = name.split('-').next().unwrap_or(name);
    RESERVED_VERBS.iter().copied().find(|verb| *verb == first)
}

/// Whether the command's input schema has a property called `property`.
pub(super) fn has_property(registry: &CommandRegistry, name: &str, property: &str) -> bool {
    registry
        .get_tool(name)
        .and_then(|tool| {
            tool.get("inputSchema")?
                .get("properties")?
                .get(property)
                .cloned()
        })
        .is_some()
}

/// Open the embedder's journal policies over the sealed commands: each must name a registered
/// command; the write-ahead file is read for the unsettled report.
pub(super) fn open_journal_policies(
    policies: crate::JournalPolicies,
    registry: &CommandRegistry,
    workspace: &Workspace,
    clock: Option<Arc<dyn Clock>>,
    loaded: &LoadedPlugins,
) -> Result<Arc<crate::journal_policy::Policies>, HostError> {
    let names: HashSet<String> = registry
        .list()
        .iter()
        .map(|command| command.name.clone())
        .collect();
    if let Some(unknown) = policies.names().find(|name| !names.contains(*name)) {
        return Err(HostError::config_invalid(
            &format!("Journal policy for `{unknown}`"),
            "names a command this host does not register",
            "Name a command the host registers (a built-in, the embedder's own or a loaded plugin's), or remove the policy.",
        ));
    }
    policies
        .open(
            workspace.layout().journal_ahead_file(),
            clock,
            journal_redact::digest_commands(loaded),
        )
        .map_err(|problem| {
            HostError::config_invalid(
                "Journal policies",
                &problem,
                "Build a new JournalPolicies for each host.",
            )
        })
}

/// The terminal prompts and pipeline steps of the loaded plugins (phase 3 section 3.3).
pub(super) fn terminal_prompts(loaded: &LoadedPlugins) -> crate::authority::Prompts {
    let mut prompts = crate::authority::Prompts::default();
    for (name, entry) in &loaded.gate {
        if let Some(prompt) = &entry.authority_prompt {
            prompts.prompts.insert(name.clone(), prompt.clone());
        }
        if entry.pipeline {
            prompts
                .steps
                .insert(name.clone(), entry.steps.iter().cloned().collect());
        }
    }
    prompts
}

/// `context` with its trace id as its request id (D217), so the calls it makes share the id.
pub(super) fn with_request_id(mut context: CommandContext) -> CommandContext {
    if let Some(trace) = context.trace_id.clone() {
        context.extra.insert(
            crate::logging::REQUEST_ID_KEY.to_owned(),
            Value::String(trace),
        );
    }
    context
}

/// A new trace id: 16 random bytes as lowercase hex, or the clock's nanoseconds when the
/// operating system's random source fails.
pub(crate) fn new_trace_id() -> String {
    random_trace_id().unwrap_or_else(|| {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        hex(&nanos.to_be_bytes())
    })
}

/// A new trace id from the operating system's random source alone: 16 random bytes as
/// lowercase hex, `None` when the source fails. A pipeline step's trace id, which keys its
/// attestation (phase 4 section 10.1), is never drawn from the clock.
pub(crate) fn random_trace_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).ok()?;
    Some(hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Guard a [`McpServer`] clone handed out by [`super::Host::mcp_server`] so embedders cannot
/// bypass shared-deployment serving leases or the single-mode cutover lock (Astra B1):
/// - In `shared` mode, direct serving (`serve_stdio`, `try_streamable_http_service`, custom
///   `rmcp::ServiceExt::serve`, or background tasks) fails closed and directs callers to
///   `Host::serve_stdio`, `Host::serve_stdio_until`, `Host::serve_transport`, or
///   `Host::http_server`; metadata inspection such as `tools()` remains available.
/// - In `single` mode, direct serving acquires and scopes `SingleServeGuard` for the full
///   duration of `serve_stdio`, `McpHttpService`, every `ServerHandler` request, and every
///   spawned background task (including offloaded blocking workers via `current_lifecycle_guard`).
pub(super) fn guard_direct_mcp_server(server: &McpServer, workspace: &Workspace) -> McpServer {
    if workspace.is_shared_deployment() {
        const MSG: &str = "cannot serve a shared deployment through `Host::mcp_server()` directly; use `Host::serve_stdio()`, `Host::serve_stdio_until()`, `Host::serve_transport()`, or `Host::http_server()` so the shared serving lease is registered and maintained";
        return server
            .for_new_connection()
            .with_serve_guard(|| Err(MSG.to_owned()))
            .with_task_guard(|| None);
    }
    let state_dir_serve = workspace.layout().state_dir();
    let state_dir_task = workspace.layout().state_dir();
    server
        .for_new_connection()
        .with_task_store(afd::server::InMemoryTaskStore::new())
        .with_serve_guard(move || {
            umbel_store_embedded::state::acquire_single_serve_guard(&state_dir_serve)
                .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send + Sync>)
                .map_err(|err| err.to_string())
        })
        .with_task_guard(move || {
            umbel_store_embedded::state::acquire_single_serve_guard(&state_dir_task)
                .ok()
                .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send + Sync>)
        })
}

#[cfg(feature = "cli")]
impl super::HostBuilder {
    /// Extract the workspace, embedder journal policies, and clock configured by an embedder
    /// callback for CLI-only direct storage commands (`store-init`, `store-certify`, `store-move`,
    /// `store-move-abort`) that run outside a full sealed [`super::Host`].
    pub(crate) fn into_direct_cli_parts(
        self,
    ) -> (
        Workspace,
        Option<crate::journal_policy::JournalPolicies>,
        Option<Arc<dyn Clock>>,
    ) {
        (self.workspace, self.journal, self.clock)
    }
}

impl super::Host {
    /// A context for a library call: `actor`, a new trace id, and the principal under
    /// `extra["dev.umbel/principal"]` with transport `library` and authentication `embedder`.
    pub fn context(&self, actor: afd::Actor) -> CommandContext {
        let mut context = with_request_id(CommandContext::new().with_trace_id(new_trace_id()));
        crate::principal::Principal::new(
            actor,
            crate::principal::Transport::Library,
            crate::principal::Authentication::Embedder,
        )
        .with_policy_version(self.workspace.config().policy_version.clone())
        .apply(&mut context);
        self.apply_clock(&mut context);
        context
    }

    fn apply_clock(&self, context: &mut CommandContext) {
        if let Some(clock) = &self.clock {
            context.clock = Some(Arc::clone(clock));
        }
    }

    /// What the CLI projection calls through: a [`afd::DirectClient`] with the CLI interface, so
    /// the registry enforces `expose.cli`. Add the approval hook with `with_on_approval_needed`.
    pub fn cli_client(&self) -> afd::DirectClient {
        afd::DirectClient::new(self.registry()).with_interface(afd::CommandInterface::Cli)
    }

    /// The context of a CLI call: a human, `principal.local_id`, transport `cli`, authentication
    /// `process`.
    #[cfg(feature = "cli")]
    pub(crate) fn cli_context(&self) -> CommandContext {
        let actor = afd::Actor::new(afd::ActorKind::Human)
            .with_id(&self.workspace.config().principal.local_id);
        let mut context = with_request_id(CommandContext::new().with_trace_id(new_trace_id()));
        crate::principal::Principal::new(
            actor,
            crate::principal::Transport::Cli,
            crate::principal::Authentication::Process,
        )
        .with_policy_version(self.workspace.config().policy_version.clone())
        .apply(&mut context);
        self.apply_clock(&mut context);
        crate::authority::seal_cli(&mut context);
        context
    }
}
