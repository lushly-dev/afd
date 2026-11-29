//! The host: one registry over one workspace.
//!
//! [`HostBuilder`] opens a workspace and collects commands; [`HostBuilder::seal`] registers the
//! built-in and bootstrap commands, installs the middleware, builds and validates the MCP
//! surface, and returns the [`Host`]. Commands cannot be added after `seal`, which keeps the
//! hybrid tool set fixed while serving (H2).

mod approvals;
mod digest;
mod error;
mod journal_redact;
mod space;

pub(crate) use approvals::as_registered;
pub(crate) use digest::kept_input;

pub use error::HostError;
pub use space::SPACE_NOT_FOUND;

use crate::commands::{self, Builtin};
use crate::events::{EventsError, ProjectingSink, Projector, RepairReport};
use crate::middleware;
use crate::plugins::{self, Catalog, CompiledPlugin, ErasureDrain, LoadedPlugins, LoadedSkill};
use crate::principal::{Authentication, Principal, Transport};
use crate::store::{Hub, Stores};
use crate::surfaces;
use crate::workspace::{Workspace, codes};
use afd::server::{McpServer, SkillCatalog};
use afd::{
    Actor, ApprovalMiddlewareOptions, Clock, CommandContext, CommandDefinition, CommandInterface,
    CommandRegistry, DirectClient, JournalRecorder, create_approval_middleware,
    get_bootstrap_commands,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Arc, OnceLock};

/// The CLI verbs that are not commands, or that run a bootstrap command or a batch. A command
/// whose name starts with one of these could not be reached as `umbel <domain> <action>`, so
/// `seal` refuses it. `umbel call <command>` reaches any CLI-exposed command by its full name.
pub const RESERVED_VERBS: &[&str] = &["init", "serve", "help", "docs", "schema", "call", "batch"];

enum Pending {
    Plain(CommandDefinition),
    Schema(CommandDefinition, Value),
}

impl Pending {
    fn name(&self) -> &str {
        &self.definition().name
    }

    fn definition(&self) -> &CommandDefinition {
        match self {
            Self::Plain(command) | Self::Schema(command, _) => command,
        }
    }
}

/// In a hosted mode, a task's lease (phase 5 section 12.2, ten seconds) must outlast the longest
/// wait for another process's write by a clear margin: a runner's renewal that waits
/// `store.lock_timeout_ms` must still land before the lease runs out, or a live task would be
/// declared lost. So `store.lock_timeout_ms` may be at most half the lease.
#[cfg(feature = "auth")]
fn task_lease_outlasts_lock_wait(config: &crate::workspace::Config) -> Result<(), HostError> {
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

/// Why an embedder's command may not run as an MCP task, if it may not (phase 5 section 12.2,
/// as manifest version 5 refuses `task` on a plugin's command, section 2.3): only a command
/// exposed to MCP becomes a task, and a read's result carries content, which a task record must
/// not keep. AFD's registration refuses the rest (a confirmation, an approval).
fn task_refusal(command: &CommandDefinition) -> Option<&'static str> {
    if !command.task_support().allows_task() {
        None
    } else if !command.expose.mcp {
        Some("may run as a task but is not exposed to MCP: only an MCP tools/call becomes a task")
    } else if !command.mutation {
        Some(
            "may run as a task but is not a mutation: a read's result carries content, which a task record must not keep",
        )
    } else {
        None
    }
}

/// Opens a workspace and collects the commands to register before sealing.
pub struct HostBuilder {
    workspace: Workspace,
    commands: Vec<Pending>,
    compiled: Vec<Arc<dyn CompiledPlugin>>,
    clock: Option<Arc<dyn Clock>>,
    mount_roots: Vec<Vec<u8>>,
    #[cfg(feature = "auth")]
    token_verifier: Option<Arc<dyn afd::server::auth::TokenVerifier>>,
    #[cfg(feature = "auth")]
    auth_environment: crate::auth::fetch::AuthEnvironment,
    /// A test's view of every held approval (`testkit` only); always `None` in a shipped build.
    approval_observer: Option<ApprovalObserver>,
    /// Stub embedders keyed by `[models.<id>]` (`testkit` only); always empty in a shipped build.
    embedders: BTreeMap<String, Arc<dyn umbel_store::Embedder>>,
    /// How usage is recorded (phase 5 section 12.1): the system clock and the default bounds,
    /// unless a test sets them.
    #[cfg(feature = "auth")]
    usage: crate::usage::Setup,
    /// The MCP server's announced name and version: Umbel's, unless the embedder sets its own.
    server_identity: surfaces::mcp::ServerIdentity,
    /// The embedder's journal policies per command (D208, D221, D224); none by default.
    journal: Option<crate::journal_policy::JournalPolicies>,
}

/// What a test sees of a held approval: AFD's request, its token included.
pub(crate) type ApprovalObserver = Arc<dyn Fn(afd::ApprovalRequest) + Send + Sync>;

impl HostBuilder {
    /// Open the workspace at `path` (see [`Workspace::open`]).
    ///
    /// # Errors
    /// The `WORKSPACE_*` codes of opening a workspace.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, HostError> {
        Ok(Self::from_workspace(Workspace::open(path)?))
    }

    /// Build over a workspace that was opened with overrides (the CLI's `--log` and
    /// `--bind`).
    pub fn from_workspace(workspace: Workspace) -> Self {
        Self {
            workspace,
            commands: Vec::new(),
            compiled: Vec::new(),
            clock: None,
            mount_roots: Vec::new(),
            #[cfg(feature = "auth")]
            token_verifier: None,
            #[cfg(feature = "auth")]
            auth_environment: crate::auth::fetch::AuthEnvironment::default(),
            approval_observer: None,
            embedders: BTreeMap::new(),
            #[cfg(feature = "auth")]
            usage: crate::usage::Setup::default(),
            server_identity: surfaces::mcp::ServerIdentity::default(),
            journal: None,
        }
    }

    /// The workspace this builder opened, for an embedder that keeps state of its own beside the
    /// host's or sets options by what the workspace enables (the Loam OS host keeps its records
    /// of machines and runs under [`Workspace::state_dir`], and sets journal policies only when
    /// its plugin is enabled).
    pub fn workspace(&self) -> &Workspace {
        &self.workspace
    }

    /// Journal the commands `policies` names by their policies (D208 as amended by D221, D224):
    /// `required` writes and syncs an intent before the handler and refuses the call with
    /// `JOURNAL_UNAVAILABLE` when it cannot, `buffered` holds a carried-out call's entry while
    /// the journal cannot be written, `droppable` drops and counts it. Only the embedder sets
    /// them; a plugin manifest cannot. Keep
    /// [`JournalPolicies::health`](crate::JournalPolicies::health) (or read
    /// [`Host::journal_health`]) for `writable`, `pending`, `dropped` and the intents left
    /// unsettled at open. With no policies the journal stays fail-open (D66), as without this
    /// call. `seal` refuses a policy for a command it does not register.
    #[must_use]
    pub fn with_journal_policies(mut self, policies: crate::JournalPolicies) -> Self {
        self.journal = (!policies.is_empty()).then_some(policies);
        self
    }

    /// Announce `name` and `version` as the MCP server's `serverInfo` instead of Umbel's own, for
    /// a binary that embeds the host as a product of its own (the Loam OS host). Only the
    /// announced identity changes: tool names, the registry and every other surface are the same.
    #[must_use]
    pub fn with_server_identity(
        mut self,
        name: impl Into<String>,
        version: impl Into<String>,
    ) -> Self {
        self.server_identity = surfaces::mcp::ServerIdentity {
            name: name.into(),
            version: version.into(),
        };
        self
    }

    /// Make a compiled plugin available as `compiled:<id>`, where `<id>` is the `plugin.id` of
    /// its manifest. It is loaded only when an instance in `plugins.enabled` names it. A binary
    /// built with compiled plugins calls this from the `configure` hook it passes to
    /// [`cli::run`](crate::cli::run).
    #[must_use]
    pub fn with_compiled(mut self, plugin: impl CompiledPlugin) -> Self {
        self.compiled.push(Arc::new(plugin));
        self
    }

    /// Trust one more root certificate (PEM) when an HTTP mount connects over HTTPS, beside the
    /// platform's own roots: for a server behind a private certificate authority.
    #[cfg(feature = "mounted")]
    #[must_use]
    pub fn with_mount_root_certificate(mut self, pem: impl Into<Vec<u8>>) -> Self {
        self.mount_roots.push(pem.into());
        self
    }

    /// The compiled plugins added so far, by id, each with its embedded manifest. The doctor
    /// resolves `compiled:` sources against it, even when `seal` fails.
    ///
    /// # Errors
    /// `PLUGIN_MANIFEST_INVALID` for an embedded manifest that has no readable `plugin.id`.
    pub fn compiled_catalog(&self) -> Result<plugins::CompiledCatalog, HostError> {
        Ok(Catalog::new(&self.compiled)?.manifests().clone())
    }

    /// Give every call of this host the clock `clock`, on every surface: the CLI, the library's
    /// [`Host::context`] and the MCP context hook. For tests and replays; a host has the system
    /// clock by default.
    #[must_use]
    pub fn with_clock(mut self, clock: impl Clock + 'static) -> Self {
        self.clock = Some(Arc::new(clock));
        self
    }

    /// Replace the host's token verifier (phase 5 section 3.3) with `verifier`, for the tests of
    /// the hosted listener. **Test seam** (`testkit` only): a shipped build always verifies with
    /// the verifier it builds from `[auth.issuers]`. A verifier other than the host's maps no
    /// caller, so the context hook refuses every call it admits.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_token_verifier(
        mut self,
        verifier: impl afd::server::auth::TokenVerifier + 'static,
    ) -> Self {
        self.token_verifier = Some(Arc::new(verifier));
        self
    }

    /// Trust one more root certificate (PEM) when token verification fetches an issuer's
    /// metadata and keys or calls its introspection endpoint. **Test seam** (`testkit` only), for
    /// an identity provider with a test certificate authority.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_auth_root_certificate(mut self, pem: impl Into<Vec<u8>>) -> Self {
        self.auth_environment.roots.push(pem.into());
        self
    }

    /// Read token times, and age the key and introspection caches, on `clock`. **Test seam**
    /// (`testkit` only): a shipped build verifies on the system clock, never on the clock of
    /// [`Self::with_clock`], so a replay clock cannot keep an expired token or key alive.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_auth_clock(mut self, clock: impl Clock + 'static) -> Self {
        self.auth_environment.clock = Arc::new(clock);
        self
    }

    /// Read the environment variable `name` as `value` when token verification needs a secret
    /// (an introspection client's). **Test seam** (`testkit` only): tests cannot set a variable.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_auth_secret(mut self, name: &str, value: &str) -> Self {
        self.auth_environment
            .secrets
            .insert(name.to_owned(), value.to_owned());
        self
    }

    /// Time usage events, and their retention, on `clock` (phase 5 section 12.1). **Test seam**
    /// (`testkit` only): a shipped build times them on the system clock, never on the clock of
    /// [`Self::with_clock`], so a replay clock can neither back-date a record nor keep one past
    /// its retention.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_usage_clock(mut self, clock: impl Clock + 'static) -> Self {
        self.usage.clock = Arc::new(clock);
        self
    }

    /// Bound the usage queue at `total` records, and `per_principal` of one principal, instead of
    /// 8192 and 512. **Test seam** (`testkit` only).
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_usage_queue(mut self, total: usize, per_principal: usize) -> Self {
        self.usage.limits = crate::usage::Limits {
            total,
            per_principal,
        };
        self
    }

    /// Call `stall` with each batch's size before the usage writer appends it: it may wait, as a
    /// slow store does, or fail the batch, as a failing one does. **Test seam** (`testkit` only),
    /// for the proof that a request never waits on, or fails because of, its usage record.
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_usage_stall(
        mut self,
        stall: impl Fn(usize) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        self.usage.stall = Some(Arc::new(stall));
        self
    }

    /// Give each outbound fetch of token verification `timeout` instead of 10 seconds. **Test
    /// seam** (`testkit` only).
    #[cfg(all(feature = "auth", feature = "testkit"))]
    #[must_use]
    pub fn with_auth_fetch_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.auth_environment.timeout = timeout;
        self
    }

    /// Hand every approval the middleware holds, with its token, to `observer` as well as
    /// holding it. **Test seam** (`testkit` only): a shipped build never lets an approval token
    /// leave the process it was minted in (approval tokens stay off every surface); the tests of
    /// the shared nonce store (phase 5 section 10.2) need one to present it to a second host.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_approval_observer(
        mut self,
        observer: impl Fn(afd::ApprovalRequest) + Send + Sync + 'static,
    ) -> Self {
        self.approval_observer = Some(Arc::new(observer));
        self
    }

    /// Supply a stub [`umbel_store::Embedder`] for the configured model id `model_id` (the key of
    /// `[models.<id>]`). **Test seam** (`testkit` only): lets integration tests exercise meaning
    /// serving, post-put vector writes, `store-records-reindex` and `store-records-eval` without
    /// loading a real model file or linking a provider feature.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_embedder(
        mut self,
        model_id: impl Into<String>,
        embedder: impl umbel_store::Embedder + 'static,
    ) -> Self {
        self.embedders.insert(model_id.into(), Arc::new(embedder));
        self
    }

    /// Add a command. A registration problem (a reserved CLI verb, a name already taken) is
    /// reported by [`seal`](Self::seal), which is where every command is checked together.
    #[must_use]
    pub fn register(mut self, command: CommandDefinition) -> Self {
        self.commands.push(Pending::Plain(command));
        self
    }

    /// Add a command registered with its whole input JSON Schema.
    #[must_use]
    pub fn register_with_schema(mut self, command: CommandDefinition, schema: Value) -> Self {
        self.commands.push(Pending::Schema(command, schema));
        self
    }

    /// Register the built-in commands, then the added ones, then every plugin instance of
    /// `plugins.enabled` (the load sequence of the phase 1 specification, section 6), then AFD's
    /// bootstrap commands (with `cli: true`); install the middleware; build the MCP server and
    /// validate its surface.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes; `WORKSPACE_CONFIG_INVALID` naming
    /// `mcp.first_class_tools` for an invalid first-class set, or naming the command for a
    /// reserved CLI verb or a name collision; the `PLUGIN_*` code of the first required plugin
    /// instance that fails to load (an optional one is skipped and reported by `plugin-list`).
    pub fn seal(self) -> Result<Host, HostError> {
        #[cfg(feature = "auth")]
        task_lease_outlasts_lock_wait(self.workspace.config())?;
        let workspace = Arc::new(self.workspace);
        let registry = Arc::new(CommandRegistry::new());
        let first_class_cell = Arc::new(OnceLock::new());
        // Section 5.2's rules, which `usage-list` reads to leave out a command hidden from its
        // caller; set once the middleware is installed. Weak: the rules hold every command's
        // definition, `usage-list`'s included, so a strong reference would keep the registry, and
        // a mounted plugin's child process, alive after the host drops.
        #[cfg(feature = "auth")]
        let policy_cell: Arc<OnceLock<std::sync::Weak<crate::auth::scopes::ScopePolicy>>> =
            Arc::new(OnceLock::new());
        let plan_cell: Arc<OnceLock<surfaces::FirstClassPlan>> = Arc::new(OnceLock::new());
        let loaded_cell: Arc<OnceLock<Arc<LoadedPlugins>>> = Arc::new(OnceLock::new());
        let projector = Arc::new(Projector::new(Arc::clone(&workspace)));
        let stores: Hub = Arc::new(Stores::new(Arc::clone(&workspace)));
        let meaning = Arc::new(crate::meaning::MeaningHub::load(
            Arc::clone(&workspace),
            self.embedders,
        ));
        let ledger = Arc::new(plugins::Ledger::default());
        let attestations = Arc::new(plugins::PipelineAttestations::default());
        // The local page's arm and the marks it hands a handler (the Ideas host-review
        // specification, section 6.2); the arm is set once the person service is built.
        let local_marks = Arc::new(crate::person::LocalMarks::default());
        let local_gate: crate::person::LocalGateSlot = Arc::new(OnceLock::new());
        #[cfg(feature = "auth")]
        let local_page_cell: Arc<OnceLock<Arc<crate::person::service::PersonService>>> =
            Arc::new(OnceLock::new());
        let prompts: Arc<OnceLock<crate::authority::Prompts>> = Arc::new(OnceLock::new());
        let catalog = Catalog::new(&self.compiled)?;
        let compiled_catalog = Arc::new(catalog.manifests().clone());

        let builtins: Vec<Builtin> = vec![
            commands::workspace_show(
                Arc::clone(&workspace),
                Arc::clone(&first_class_cell),
                Arc::clone(&loaded_cell),
            ),
            commands::auth_show(),
            #[cfg(feature = "auth")]
            commands::usage_list(
                Arc::clone(&workspace),
                Arc::clone(&self.usage.clock),
                Arc::clone(&policy_cell),
            ),
            commands::plugin_list(Arc::clone(&workspace), Arc::clone(&loaded_cell)),
            commands::plugin_show(Arc::clone(&workspace), Arc::clone(&loaded_cell)),
            commands::skill_list(Arc::clone(&workspace), Arc::clone(&loaded_cell)),
            commands::skill_export(Arc::clone(&loaded_cell)),
            commands::plugin_new(),
            commands::plugin_check(self.compiled.clone()),
            commands::event_list(Arc::clone(&workspace), Arc::clone(&projector)),
            commands::event_ack(Arc::clone(&workspace), Arc::clone(&projector)),
            commands::space_list(Arc::clone(&workspace), Arc::clone(&projector)),
            commands::workspace_doctor(
                Arc::clone(&workspace),
                Arc::downgrade(&registry),
                Arc::clone(&first_class_cell),
                Arc::clone(&plan_cell),
                Arc::clone(&loaded_cell),
                Arc::clone(&compiled_catalog),
                Arc::clone(&stores),
                Arc::clone(&meaning),
                #[cfg(feature = "auth")]
                self.auth_environment.clone(),
            ),
            commands::event_rebuild(Arc::clone(&workspace), Arc::clone(&projector)),
            commands::person_page_serve(
                Arc::clone(&workspace),
                #[cfg(feature = "auth")]
                Arc::clone(&local_page_cell),
            ),
        ];
        #[cfg(feature = "store-embedded")]
        let builtins = {
            let mut builtins = builtins;
            builtins.push(commands::store_show(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::store_check(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::store_backup(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::store_restore(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::workspace_backup(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::workspace_restore(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins.push(commands::store_records_reindex(
                Arc::clone(&workspace),
                Arc::clone(&stores),
                Arc::clone(&loaded_cell),
                Arc::clone(&meaning),
            ));
            builtins.push(commands::store_records_eval(
                Arc::clone(&workspace),
                Arc::clone(&stores),
                Arc::clone(&loaded_cell),
                Arc::clone(&meaning),
            ));
            builtins.push(commands::store_documents_hold(
                Arc::clone(&workspace),
                Arc::clone(&stores),
            ));
            builtins
        };
        let builtin_names: HashSet<String> = builtins
            .iter()
            .map(|builtin| builtin.definition.name.clone())
            .collect();
        for Builtin { definition, schema } in builtins {
            register(&registry, &workspace, Pending::Schema(definition, schema))?;
        }
        for pending in self.commands {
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
            register(&registry, &workspace, pending)?;
        }
        let loaded = Arc::new(plugins::load(&plugins::Inputs {
            workspace: &workspace,
            projector: &projector,
            stores: &stores,
            ledger: &ledger,
            attestations: &attestations,
            registry: &registry,
            catalog: &catalog,
            mount_roots: &self.mount_roots,
            prompts: &prompts,
            local_marks: &local_marks,
            meaning: &meaning,
        })?);
        meaning.populate_gates(&loaded);
        let erasure = Arc::new(ErasureDrain::new(
            loaded.sweepers.clone(),
            Arc::clone(&stores),
            self.clock.clone(),
        ));
        let _ = loaded_cell.set(Arc::clone(&loaded));
        let _ = prompts.set(terminal_prompts(&loaded));
        for command in get_bootstrap_commands(&registry) {
            let expose = command.expose.clone().with_cli(true);
            register(
                &registry,
                &workspace,
                Pending::Plain(command.with_expose(expose)),
            )?;
        }

        let journal = match self.journal {
            None => None,
            Some(policies) => Some(open_journal_policies(
                policies,
                &registry,
                &workspace,
                self.clock.clone(),
                &loaded,
            )?),
        };

        let plan = surfaces::first_class_plan(
            workspace.config().mcp.first_class_tools.as_deref(),
            &registry,
            &loaded.suggestions,
        );
        let first_class = plan.tools.clone();
        let _ = first_class_cell.set(first_class.clone());
        let _ = plan_cell.set(plan);

        // The server comes before the middleware: `with_contexts` registers `afd-context-*`
        // into the registry, and the middleware snapshots the registry (section 8.5).
        let server = surfaces::mcp::build_server(
            &registry,
            &workspace,
            &first_class,
            &loaded.contexts,
            &loaded.instructions,
            self.clock.as_ref(),
            &self.server_identity,
        )?;
        let server = serve_skills(server, &loaded)?;
        let stash = Arc::new(crate::positions::Stash::default());
        // Metrics per command and the call line (D217), outside every other layer, so a call's
        // duration and outcome are what its caller got; one series per command sealed so far,
        // which is every command, so no caller can add one.
        let metrics = Arc::new(crate::metrics::Metrics::new(
            registry.list().iter().map(|command| command.name.clone()),
        ));
        registry.add_middleware(crate::metrics::middleware(Arc::clone(&metrics)));
        let scope_policy = install_middleware(
            &registry,
            &workspace,
            &loaded,
            &ledger,
            &builtin_names,
            self.approval_observer,
            (&stores, &stash, &erasure),
            (&local_gate, &local_marks),
            journal.as_ref(),
            #[cfg(feature = "auth")]
            Arc::clone(&self.auth_environment.clock),
        )?;
        #[cfg(feature = "auth")]
        let _ = policy_cell.set(Arc::downgrade(&scope_policy));
        install_journal(
            &registry,
            &workspace,
            &projector,
            digest_commands(&loaded),
            stash,
            journal.as_ref(),
        );

        // The person page and Umbel's relay (phase 5 step 5), in a hosted mode: a command a
        // person decides over MCP is served only through the relay, and only to callers whose
        // namespace serves verified commands.
        #[cfg(feature = "auth")]
        let person = crate::person::service::PersonService::build(
            &workspace,
            &registry,
            &projector,
            person_commands(&registry, &loaded),
            &self.auth_environment,
        )?;
        // The local page's service is no relay's: the plugin gate's local arm decides for it, and
        // `person-page-serve` serves its page (the Ideas host-review specification, section 6.2).
        #[cfg(feature = "auth")]
        let (person, local_person) = match person {
            Some(service) if service.is_local() => {
                let _ = local_gate.set(Arc::clone(&service) as Arc<dyn crate::person::LocalGate>);
                let _ = local_page_cell.set(Arc::clone(&service));
                (None, Some(service))
            }
            other => (other, None),
        };
        #[cfg(feature = "auth")]
        let server = match &person {
            Some(service) => {
                scope_policy.set_person(Arc::clone(service));
                server.with_human_relay(crate::person::relay::UmbelRelay::new(Arc::clone(service)))
            }
            None => server,
        };

        // A marker left by a crash or a failed projection is repaired before anything else. A
        // stream too damaged to repair does not stop the open: `umbel event rebuild` needs the
        // host, and the doctor reports it.
        match projector.catch_up_if_pending() {
            Err(EventsError::Lock(error)) => return Err(error.into()),
            Err(error) => tracing::warn!("{error}"),
            Ok(()) => {}
        }
        erasure.drain(None, None); // What a crash or a failed sweep left (phase 5 section 8.5).

        Ok(Host {
            journal_health: journal.as_ref().map(|journal| journal.health()),
            workspace,
            registry,
            first_class,
            projector,
            server,
            clock: self.clock,
            loaded,
            scope_policy,
            metrics,
            #[cfg(feature = "auth")]
            token_verifier: self.token_verifier,
            #[cfg(feature = "auth")]
            auth_environment: self.auth_environment,
            #[cfg(feature = "auth")]
            person,
            #[cfg(feature = "auth")]
            local_person,
            #[cfg(feature = "auth")]
            usage: self.usage,
        })
    }
}

/// The gated commands with a `verified` surface, and what their decisions need: the preview and
/// the input properties it declares (phase 5 sections 2.3 and 7.2).
#[cfg(feature = "auth")]
fn person_commands(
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
                },
            ))
        })
        .collect()
}

/// Serve the loaded plugins' skills on the Skills extension and as resources (specification
/// section 8.3). With no skill the server is unchanged: it declares neither.
fn serve_skills(server: McpServer, loaded: &LoadedPlugins) -> Result<McpServer, HostError> {
    if loaded.skills.is_empty() {
        return Ok(server);
    }
    let catalog = SkillCatalog::new(loaded.skills.iter().map(LoadedSkill::to_skill).collect())
        .map_err(|problem| HostError::from(plugins::PluginError::load_failed("skills", problem)))?;
    Ok(server.with_skills(catalog))
}

/// The reserved CLI verb a command name starts with, if any.
fn reserved_verb(name: &str) -> Option<&'static str> {
    let first = name.split('-').next().unwrap_or(name);
    RESERVED_VERBS.iter().copied().find(|verb| *verb == first)
}

/// Register a host command (a built-in, an embedder's or a bootstrap one) with the approval policy
/// `mcp.approvals` serves it with ([`as_registered`]); none of them is `require-human`, which only
/// a plugin manifest declares.
fn register(
    registry: &CommandRegistry,
    workspace: &Workspace,
    pending: Pending,
) -> Result<(), HostError> {
    let name = pending.name().to_owned();
    let config = workspace.config();
    let result = match pending {
        Pending::Plain(command) => registry.register(as_registered(config, command, false)),
        Pending::Schema(command, schema) => {
            registry.register_with_schema(as_registered(config, command, false), schema)
        }
    };
    result.map_err(|message| {
        HostError::config_invalid(
            &format!("Command `{name}`"),
            &format!("cannot be registered: {message}"),
            "Give the command a unique domain-action name and a valid input schema.",
        )
    })
}

/// Whether the command's input schema has a property called `property`.
fn has_property(registry: &CommandRegistry, name: &str, property: &str) -> bool {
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

/// Install the middleware inside the metrics layer `seal` adds first, outermost first: the event
/// stamp, the hidden-instance check, the space
/// check, the access check, the scope gate, the read limit (hosted modes), the plugin gate, the
/// shared store's spend reporting (hosted modes), approvals (phase 5 section 6.3, layer 7). Returns section 5.2's rules over the sealed commands, which the scope gate and
/// the HTTP surface's resolver share.
///
/// The set of space commands is the host's own knowledge: a built-in by its `space` property, a
/// plugin command by what its instance's load decided (a mounted tool's own `space` argument is
/// the server's, not Umbel's).
#[allow(clippy::too_many_arguments)]
fn install_middleware(
    registry: &Arc<CommandRegistry>,
    workspace: &Arc<Workspace>,
    loaded: &LoadedPlugins,
    ledger: &Arc<plugins::Ledger>,
    builtins: &HashSet<String>,
    observer: Option<ApprovalObserver>,
    (stores, stash, erasure): (&Hub, &Arc<crate::positions::Stash>, &Arc<ErasureDrain>),
    (local_gate, local_marks): (
        &crate::person::LocalGateSlot,
        &Arc<crate::person::LocalMarks>,
    ),
    journal: Option<&Arc<crate::journal_policy::Policies>>,
    #[cfg(feature = "auth")] auth_clock: Arc<dyn Clock>,
) -> Result<Arc<crate::auth::scopes::ScopePolicy>, HostError> {
    let commands = registry.list();
    let with_space: Arc<HashSet<String>> = Arc::new(
        commands
            .iter()
            .filter(|command| match loaded.gate.get(&command.name) {
                Some(entry) => entry.space_command,
                None => has_property(registry, &command.name, "space"),
            })
            .map(|command| command.name.clone())
            .collect(),
    );
    // A `spaces` input is checked like `space` (phase 2 specification, section 3.3, rule 9).
    let with_spaces: Arc<HashSet<String>> = Arc::new(
        commands
            .iter()
            .filter(|command| match loaded.gate.get(&command.name) {
                Some(entry) => entry.spaces_command,
                None => has_property(registry, &command.name, "spaces"),
            })
            .map(|command| command.name.clone())
            .collect(),
    );
    // A pipeline's steps are journaled and projected as the calls they are, so the pipeline
    // itself is not projected as a second event.
    let mutations: HashSet<String> = commands
        .iter()
        .filter(|command| {
            command.mutation
                && !middleware::UNPROJECTED_MUTATIONS.contains(&command.name.as_str())
                && !loaded
                    .gate
                    .get(&command.name)
                    .is_some_and(|entry| entry.pipeline)
        })
        .map(|command| command.name.clone())
        .collect();

    let policy = Arc::new(crate::auth::scopes::ScopePolicy::new(
        Arc::clone(workspace),
        registry,
        &loaded.gate,
        builtins,
        &with_space,
        &with_spaces,
    ));
    registry.add_middleware(middleware::event_stamp(
        mutations,
        Arc::clone(&with_space),
        workspace.default_space().to_string(),
    ));
    registry.add_middleware(crate::auth::scope_gate::hidden_check(Arc::clone(&policy)));
    // Which command ran for an HTTP request, for its usage record (phase 5 section 12.1): inside
    // the hidden-instance check, so a hidden command is never named, and outside the space check,
    // so the space a result names is the one it ran in.
    #[cfg(feature = "auth")]
    registry.add_middleware(crate::usage::middleware());
    let resolve: middleware::ResolveSpace = {
        let resolver = Arc::clone(workspace);
        Arc::new(move |input, context| {
            resolver
                .resolve_space(input, context)
                .map(|space| space.to_string())
        })
    };
    let resolve_many: middleware::ResolveSpaces = {
        let resolver = Arc::clone(workspace);
        Arc::new(move |input, context| {
            resolver
                .resolve_spaces(input, context)
                .map(|spaces| spaces.into_iter().map(|space| space.to_string()).collect())
        })
    };
    // The commands that run in spaces the access check reads: a plugin command (from its input
    // when it has a space input, else the default space), and any other command with a `space` or
    // `spaces` input.
    let spaced: BTreeMap<String, bool> = commands
        .iter()
        .filter_map(|command| {
            let name = command.name.clone();
            match loaded.gate.get(&name) {
                Some(entry) => Some((name, entry.space_command || entry.spaces_command)),
                None if with_space.contains(&name) || with_spaces.contains(&name) => {
                    Some((name, true))
                }
                None => None,
            }
        })
        .collect();
    // The space members a command does not declare, refused before anything reads them (phase 5
    // step 3's review): a member the scope rules never looked at must not name the spaces a
    // plugin's host services reach.
    let stray: BTreeMap<String, Vec<&'static str>> = commands
        .iter()
        .filter_map(|command| {
            let name = &command.name;
            let space = with_space.contains(name);
            let spaces = with_spaces.contains(name);
            let members: Vec<&'static str> = match loaded.gate.get(name) {
                Some(entry) if entry.kind == plugins::PluginKind::Mounted => {
                    if space && !spaces {
                        vec!["spaces"]
                    } else {
                        Vec::new()
                    }
                }
                Some(_) | None if space && !spaces => vec!["spaces"],
                Some(_) | None if spaces && !space => vec!["space"],
                // A pipeline's steps run through the registry, each checked on its own input,
                // so its own input may carry a space for them; a compiled or component
                // command's host services would read one.
                Some(entry) if !space && !spaces && !entry.pipeline => vec!["space", "spaces"],
                _ => Vec::new(),
            };
            (!members.is_empty()).then(|| (name.clone(), members))
        })
        .collect();
    registry.add_middleware(middleware::space_check(
        Arc::clone(workspace),
        with_space,
        with_spaces,
        Arc::new(stray),
        Arc::clone(&resolve),
        Arc::clone(&resolve_many),
    ));
    registry.add_middleware(middleware::access_check(
        Arc::clone(workspace),
        Arc::new(spaced),
        Arc::clone(&resolve_many),
    ));
    registry.add_middleware(crate::auth::scope_gate::scope_gate(Arc::clone(&policy)));
    // The read limit's store opens on the first limited call, so the operator, never limited,
    // never depends on `state/shared/`.
    #[cfg(feature = "auth")]
    if workspace.config().auth.mode.is_hosted() {
        let config = workspace.config();
        registry.add_middleware(crate::shared::read_limit::read_limit(
            Arc::clone(workspace),
            Arc::new(crate::shared::read_limit::LazyLimits::new(Arc::clone(
                workspace,
            ))),
            config.limits.read_bytes_per_minute,
            std::time::Duration::from_millis(config.store.lock_timeout_ms),
        ));
    }
    let entries: BTreeMap<_, _> = loaded.gate.clone();
    registry.add_middleware(middleware::plugin_gate(
        Arc::new(entries),
        middleware::GateContext {
            workspace: Arc::clone(workspace),
            ledger: Arc::clone(ledger),
            resolve_many,
            default_space: workspace.default_space().to_string(),
            stores: Arc::clone(stores),
            stash: Arc::clone(stash),
            erasure: Arc::clone(erasure),
            #[cfg(feature = "auth")]
            decisions: (workspace.config().auth.mode.is_hosted()
                || crate::plugins::loader::local_page_served(workspace.config()))
            .then(|| {
                Arc::new(crate::person::service::Ledger::new(
                    workspace,
                    Arc::clone(&auth_clock),
                )) as Arc<dyn crate::person::DecisionLedger>
            }),
            #[cfg(not(feature = "auth"))]
            decisions: None,
            local: crate::plugins::loader::local_page_served(workspace.config()).then(|| {
                middleware::LocalArm {
                    gate: Arc::clone(local_gate),
                    marks: Arc::clone(local_marks),
                }
            }),
        },
    ));

    let key = workspace.approval_key()?;
    // `mcp.approvals = "off"` (D202) is in the policies the commands were registered with
    // ([`as_registered`]), so every mode builds the middleware from the registry.
    let options =
        ApprovalMiddlewareOptions::new(key, commands.iter().map(|command| command.as_ref()))
            .with_include_token(false);
    let options =
        if workspace.config().mcp.approvals == crate::workspace::McpApprovals::McpElicitation {
            options.with_relay(afd::ApprovalRelay::McpElicitation)
        } else {
            options
        };
    // In a hosted mode, approval nonces and relay evidence (`relay:<decisionId>`) are spent once
    // across every process behind one URL (phase 5 section 10.2), not once per process; a failed
    // spend is reported as the shared store's, not as a spent token. Mode `none` keeps AFD's store
    // in memory, as phases 2 to 4 did.
    #[cfg(feature = "auth")]
    let hosted_nonces = workspace.config().auth.mode.is_hosted();
    #[cfg(feature = "auth")]
    let options = if hosted_nonces {
        options.with_nonce_store(crate::shared::nonces::SharedApprovalNonces::new(Arc::new(
            crate::shared::nonces::SqliteNonces::new(
                &workspace.layout().nonces_store(),
                workspace.config().store.lock_timeout_ms,
            ),
        )))
    } else {
        options
    };
    let options = match observer {
        Some(observer) => options.with_on_approval_required(move |request| {
            observer(request);
            Box::pin(async {})
        }),
        None => options,
    };
    // The approval that admitted a held required call, filed beside its intent (D221).
    let options = match journal {
        Some(journal) => {
            let journal = Arc::clone(journal);
            options.with_on_approval_accepted(move |summary, dispatch_id| {
                let journal = Arc::clone(&journal);
                Box::pin(async move {
                    journal.file_approval(&summary, dispatch_id).await;
                    Ok(())
                })
            })
        }
        None => options,
    };
    let approval = create_approval_middleware(options).map_err(|message| {
        HostError::new(
            codes::WORKSPACE_KEY_INVALID,
            format!(
                "{} is invalid: {message}",
                workspace.layout().approval_key().display()
            ),
            format!(
                "Delete {}; the next open creates a new key.",
                workspace.layout().approval_key().display()
            ),
        )
    })?;
    #[cfg(feature = "auth")]
    if hosted_nonces {
        registry.add_middleware(crate::shared::nonces::spend_failures());
    }
    registry.add_middleware(approval);
    // Innermost, right before the handler: a call any layer above refuses writes no intent.
    if let Some(journal) = journal {
        registry.add_middleware(crate::journal_policy::middleware(Arc::clone(journal)));
    }
    Ok(policy)
}

/// Open the embedder's journal policies over the sealed commands: each must name a registered
/// command; the write-ahead file is read for the unsettled report.
fn open_journal_policies(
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
            digest_commands(loaded),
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
fn terminal_prompts(loaded: &LoadedPlugins) -> crate::authority::Prompts {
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

/// The digest commands and their kept keys, fixed at seal (phase 3 section 7.1): the plugin
/// commands declared `journal.mode = "digest"`, and the built-ins journaled so (`store-records-reindex`,
/// `store-records-eval`, and `store-documents-hold`; records host specification, section 12), whose
/// kept inputs are all non-content metadata.
fn digest_commands(loaded: &LoadedPlugins) -> digest::DigestCommands {
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
    let mut commands: digest::DigestCommands = loaded
        .gate
        .iter()
        .filter_map(|(name, entry)| entry.digest.clone().map(|keep| (name.clone(), keep)))
        .collect();
    #[cfg(feature = "store-embedded")]
    for (name, kept) in [
        (
            commands::STORE_RECORDS_REINDEX,
            commands::STORE_RECORDS_REINDEX_KEPT,
        ),
        (
            commands::STORE_RECORDS_EVAL,
            commands::STORE_RECORDS_EVAL_KEPT,
        ),
        (
            commands::STORE_DOCUMENTS_HOLD,
            commands::STORE_DOCUMENTS_HOLD_KEPT,
        ),
    ] {
        commands.insert(
            name.to_owned(),
            kept.iter().map(|key| (*key).to_owned()).collect(),
        );
    }
    commands
}

/// The journal recorder: the outermost layer, so the stamps are in the journaled result and the
/// journal alone is enough to rebuild every stream. Its redact step first puts back the host
/// metadata a sealed result left out (phase 5 section 9.3), so every entry records it whole, then
/// reduces the entry of every digest command, on every route that records: a direct call, a
/// batch item, a pipe or pipeline step, each journaled under its own name. It drops the entry of
/// every command declaring `secret` ([`journal_redact::entry`]).
fn install_journal(
    registry: &CommandRegistry,
    workspace: &Workspace,
    projector: &Arc<Projector>,
    digests: digest::DigestCommands,
    stash: Arc<crate::positions::Stash>,
    journal: Option<&Arc<crate::journal_policy::Policies>>,
) {
    let projecting: Arc<dyn afd::JournalSink> =
        Arc::new(ProjectingSink::new(Arc::clone(projector)));
    // The policies' sink holds or drops what the journal cannot take (D208); without policies
    // the journal is the projecting sink alone, fail-open as before (D66).
    let sink: Arc<dyn afd::JournalSink> = match journal {
        Some(journal) => Arc::new(crate::journal_policy::PolicySink::new(projecting, journal)),
        None => projecting,
    };
    registry.set_journal(
        JournalRecorder::new(sink)
            .with_record_failures(workspace.config().journal.record_failures)
            .with_redact_info(move |record, info| {
                journal_redact::entry(&digests, &stash, record, info.secret)
            })
            .with_on_error(|message| tracing::error!("journal: {message}")),
    );
}

/// A sealed host: the registry, the workspace, and the surfaces built over them.
pub struct Host {
    /// The journal policies' live state, when the embedder set any (D208, D224).
    journal_health: Option<crate::JournalHealth>,
    workspace: Arc<Workspace>,
    registry: Arc<CommandRegistry>,
    first_class: Vec<String>,
    projector: Arc<Projector>,
    server: McpServer,
    clock: Option<Arc<dyn Clock>>,
    loaded: Arc<LoadedPlugins>,
    /// Section 5.2's rules over the sealed commands, for the resolver and the scope gate.
    #[cfg_attr(not(feature = "auth"), allow(dead_code))]
    scope_policy: Arc<crate::auth::scopes::ScopePolicy>,
    /// Metrics per command (D217), which `umbel serve --metrics-bind` exposes.
    metrics: Arc<crate::metrics::Metrics>,
    #[cfg(feature = "auth")]
    token_verifier: Option<Arc<dyn afd::server::auth::TokenVerifier>>,
    #[cfg(feature = "auth")]
    auth_environment: crate::auth::fetch::AuthEnvironment,
    /// The person page's decisions, in a hosted mode (phase 5 step 5).
    #[cfg(feature = "auth")]
    person: Option<Arc<crate::person::service::PersonService>>,
    /// The local page's decisions, in mode `none` with `[person.local]` (the Ideas host-review
    /// specification, section 6).
    #[cfg(feature = "auth")]
    local_person: Option<Arc<crate::person::service::PersonService>>,
    /// How usage is recorded (phase 5 section 12.1).
    #[cfg(feature = "auth")]
    usage: crate::usage::Setup,
}

impl Host {
    /// The one registry. A bare `registry.execute` carries no principal: a command that needs
    /// one answers `UNAUTHORIZED`. Use [`Host::context`] for a library call.
    pub fn registry(&self) -> Arc<CommandRegistry> {
        Arc::clone(&self.registry)
    }

    /// Metrics per command in the Prometheus text exposition format, version 0.0.4 (D217):
    /// `umbel_command_calls_total` by command and outcome, and the
    /// `umbel_command_duration_seconds` histogram by command. Labels name registered commands
    /// only; no principal, space or content.
    pub fn metrics_text(&self) -> String {
        self.metrics.render()
    }

    #[cfg(feature = "cli")]
    pub(crate) fn metrics(&self) -> Arc<crate::metrics::Metrics> {
        Arc::clone(&self.metrics)
    }

    /// The journal policies' live state (`writable`, `pending`, `dropped`, the intents left
    /// unsettled at open), when the embedder set policies with
    /// [`HostBuilder::with_journal_policies`]; `None` for Umbel's default journal (D66).
    pub fn journal_health(&self) -> Option<crate::JournalHealth> {
        self.journal_health.clone()
    }

    /// The workspace.
    pub fn workspace(&self) -> &Workspace {
        &self.workspace
    }

    /// Whether `command` is a plugin command with `confirm = "require-human"`: only a person at a
    /// terminal confirms it, and the CLI refuses `--yes` and `--approve` for it.
    #[cfg(feature = "cli")]
    pub(crate) fn requires_human(&self, command: &str) -> bool {
        self.loaded
            .gate
            .get(command)
            .is_some_and(|entry| entry.require_human)
    }

    /// The `confirm_preview` of `command` (manifest version 4, phase 4 section 8.1): the
    /// command of the same plugin the CLI runs, and shows, before its confirmation prompt.
    #[cfg(feature = "cli")]
    pub(crate) fn confirm_preview(&self, command: &str) -> Option<String> {
        let entry = self.loaded.gate.get(command)?;
        self.loaded
            .instance(&entry.instance)?
            .manifest
            .as_ref()?
            .commands
            .iter()
            .find(|decl| decl.name == command)?
            .confirm_preview
            .clone()
    }

    /// The `authority_prompt` the CLI asks before `command` (phase 3 section 3.3): the command's
    /// own, or a pipeline's union of its steps'.
    #[cfg(feature = "cli")]
    pub(crate) fn authority_prompt(&self, command: &str) -> Option<String> {
        self.loaded
            .gate
            .get(command)
            .and_then(|entry| entry.authority_prompt.clone())
    }

    /// What the load sequence decided for every plugin instance, for `plugin-check`'s `boot`.
    pub(crate) fn loaded(&self) -> &LoadedPlugins {
        &self.loaded
    }

    /// Catch every event stream up with the journal under the workspace lock, whether or not
    /// `projection.pending` is there, so a stream damaged by hand is repaired too. `umbel serve`
    /// calls it at start. Blocks while it waits for the lock (up to `journal.lock_timeout_ms`);
    /// an async caller should run it with `spawn_blocking`.
    ///
    /// # Errors
    /// `WORKSPACE_LOCK_TIMEOUT` when the lock is not taken in time; `WORKSPACE_UNHEALTHY` when a
    /// stream or the journal is too damaged to repair (run `umbel event rebuild`).
    pub fn repair_events(&self) -> Result<RepairReport, HostError> {
        self.projector
            .repair()
            .map_err(EventsError::into_host_error)
    }

    /// The first-class tools of the hybrid MCP surface, in list order.
    pub fn first_class_tools(&self) -> &[String] {
        &self.first_class
    }

    /// The configured MCP server (hybrid strategy, the first-class tools, confirmations signed
    /// with the workspace's shared key, the context hook of phase 5 section 4.2). It serves stdio and
    /// Streamable HTTP; the hook tells them apart by whether the request has HTTP parts. In a hosted
    /// mode it carries an authorization that admits no HTTP caller (phase 5 section 6.3): serve
    /// HTTP with [`Self::http_server`], stdio with `serve_stdio`, and mark any other transport
    /// trusted (`with_trusted_transport`) only when the process boundary vouches for its peer.
    /// Cloning is cheap, but a stdio connection needs a server of its own
    /// ([`McpServer::serve_stdio`] makes one).
    pub fn mcp_server(&self) -> McpServer {
        self.server.clone()
    }

    /// The HTTP router of mode `none` without TLS: the MCP endpoint at `http.path` and
    /// `GET /health`, every request behind the bearer layer, behind the body size limit. The
    /// token is read from `state/keys/http.token`, created race-safe with mode 0600 when missing;
    /// to rotate it, delete the file and build a new router. For an embedder serving it its own
    /// way, and for in-process drivers; `umbel serve --http` uses [`Self::http_server`].
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID` naming `auth.mode` or `http.tls` for a hosted mode or
    /// `[http.tls]`, which only [`Self::http_server`]'s listener serves; `WORKSPACE_KEY_INVALID`
    /// for a malformed token, `WORKSPACE_STATE_UNWRITABLE` when it cannot be created.
    pub fn http_router(&self) -> Result<axum::Router, HostError> {
        surfaces::http::plain_router(
            &self.server,
            &self.workspace,
            #[cfg(feature = "auth")]
            &self.usage,
        )
    }

    /// The HTTP surface `umbel.toml` configures, ready to serve on a listener
    /// ([`HttpServer::serve`](crate::HttpServer::serve)): TLS per `[http.tls]`, and the layers of
    /// phase 5 section 6.3 in order. Mode `none` serves phase 0's token layer. Mode `oauth` serves
    /// the body limit, the per-IP limit, `/health` and the protected-resource metadata in public,
    /// and AFD's bearer layer around the MCP service, verifying tokens with the verifier it
    /// builds from `[auth.issuers]` (phase 5 step 2b). Mode `gateway` serves the body limit, the
    /// per-IP limit and `/health`, no metadata, and the gateway layer around the MCP service: the
    /// pinned channel and a verified, single-use assertion per request (phase 5 step 4).
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID` naming `auth.mode` for a mode this build does not serve, the
    /// `[auth]` key the verifier cannot be built from, `auth.gateway.keys` for a pinned key set
    /// that cannot be used, or the `[http.tls]` key whose file is missing or invalid; the errors
    /// of [`Self::http_router`]
    /// in mode `none`; `WORKSPACE_STATE_UNWRITABLE` when `state/shared/limits.sqlite3` cannot be
    /// opened.
    pub fn http_server(&self) -> Result<crate::HttpServer, HostError> {
        surfaces::http::server(
            &self.server,
            &self.workspace,
            #[cfg(feature = "auth")]
            &self.scope_policy,
            #[cfg(feature = "auth")]
            self.token_verifier.clone(),
            #[cfg(feature = "auth")]
            &self.auth_environment,
            #[cfg(feature = "auth")]
            self.person.as_ref(),
            #[cfg(feature = "auth")]
            self.clock.as_ref(),
            #[cfg(feature = "auth")]
            &self.usage,
        )
    }

    /// The person page's own listener, in mode `gateway` with `[http.person]` (phase 5 step 5b,
    /// the owner's decision of 2026-11-09): the page's routes and `/health` alone, behind TLS of
    /// its own, a body cap, a per-IP limit and a host check of their own, for browsers to reach
    /// directly and never through the gateway. `umbel serve --http` binds it at
    /// `http.person.bind` beside [`Self::http_server`]; an embedder serving mode `gateway` with
    /// verified commands serves both. `Ok(None)` where the workspace serves no such listener
    /// (mode `oauth` serves the page on [`Self::http_server`] itself).
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID` naming the `[http.person.tls]` key whose file is missing or
    /// invalid; `WORKSPACE_STATE_UNWRITABLE` when `state/shared/limits.sqlite3` cannot be opened.
    pub fn person_server(&self) -> Result<Option<crate::HttpServer>, HostError> {
        #[cfg(feature = "auth")]
        return surfaces::http::person_server(&self.workspace, self.person.as_ref());
        #[cfg(not(feature = "auth"))]
        Ok(None)
    }

    /// The local person page (the Ideas host-review specification, section 6.3), ready to serve
    /// on a listener bound at `person.local.bind`, as `umbel person page-serve` serves it: the
    /// page's routes alone, over plain HTTP, its `Host` and `Origin` held to that bind.
    /// `Ok(None)` where the local page is not served (mode `none` with `[person.local]` enabled,
    /// in a build with the `auth` feature).
    ///
    /// # Errors
    /// `WORKSPACE_STATE_UNWRITABLE` when `state/shared/limits.sqlite3` cannot be opened.
    pub fn local_person_server(&self) -> Result<Option<crate::HttpServer>, HostError> {
        #[cfg(feature = "auth")]
        return self
            .local_person
            .as_ref()
            .map(|service| surfaces::http::local_person_server(&self.workspace, service))
            .transpose();
        #[cfg(not(feature = "auth"))]
        Ok(None)
    }

    /// Ask every person login's provider now, as serving does at start (phase 5 section 7.1):
    /// a namespace's verified commands are served once its login passes `auth.person`. Does
    /// nothing in mode `none`.
    pub async fn check_person_logins(&self) {
        #[cfg(feature = "auth")]
        if let Some(person) = &self.person {
            person.check_logins().await;
        }
    }

    /// The person service, for the CLI's decisions.
    #[cfg(all(feature = "auth", feature = "cli"))]
    pub(crate) fn person(&self) -> Option<&Arc<crate::person::service::PersonService>> {
        self.person.as_ref()
    }

    /// The `person` of `command` (manifest version 5), when it is a `require-human` command.
    #[cfg(feature = "cli")]
    pub(crate) fn person_decl(&self, command: &str) -> Option<crate::plugins::PersonDecl> {
        self.loaded
            .gate
            .get(command)
            .filter(|entry| entry.require_human)
            .map(|entry| entry.person.unwrap_or_default())
    }

    /// A context for a library call: `actor`, a new trace id, and the principal under
    /// `extra["dev.umbel/principal"]` with transport `library` and authentication `embedder`.
    pub fn context(&self, actor: Actor) -> CommandContext {
        let mut context = with_request_id(CommandContext::new().with_trace_id(new_trace_id()));
        Principal::new(actor, Transport::Library, Authentication::Embedder)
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

    /// What the CLI projection calls through: a [`DirectClient`] with the CLI interface, so the
    /// registry enforces `expose.cli`. Add the approval hook with `with_on_approval_needed`.
    pub fn cli_client(&self) -> DirectClient {
        DirectClient::new(self.registry()).with_interface(CommandInterface::Cli)
    }

    /// The context of a CLI call: a human, `principal.local_id`, transport `cli`, authentication
    /// `process`.
    #[cfg(feature = "cli")]
    pub(crate) fn cli_context(&self) -> CommandContext {
        let actor =
            Actor::new(afd::ActorKind::Human).with_id(&self.workspace.config().principal.local_id);
        let mut context = with_request_id(CommandContext::new().with_trace_id(new_trace_id()));
        Principal::new(actor, Transport::Cli, Authentication::Process)
            .with_policy_version(self.workspace.config().policy_version.clone())
            .apply(&mut context);
        self.apply_clock(&mut context);
        crate::authority::seal_cli(&mut context);
        context
    }
}

/// `context` with its trace id as its request id (D217), so the calls it makes share the id.
fn with_request_id(mut context: CommandContext) -> CommandContext {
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
