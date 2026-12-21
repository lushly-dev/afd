//! The Loam OS host's plugin: the commands that govern machines, compiled into the `loam-os`
//! binary on Umbel's host library (the [Loam OS proposal](../../docs/features/active/loam-os/loam-os.proposal.md)).
//!
//! It ships `host-status` and `host-prune`, the configuration checks `workspace-doctor` runs, the machine
//! commands (`machine-create`, `machine-get`, `machine-list`, `machine-inspect`,
//! `machine-destroy`) and the run
//! commands (`run-start`, `run-get`, `run-wait`, `run-stop`, `run-log`, and the supervisor's own
//! `run-settle`, on no surface), and keeps the host's records of machines and runs ([`records`]),
//! which `host-recover`, the supervisor's own and on no surface too, rebuilds from the runtime
//! after a restart ([`recover`]).
//! The runs themselves are worked by the [`supervisor`], which the binary's `main` runs beside
//! the server, and so is the [`reaper`], which destroys idle machines past their time and prunes on
//! a schedule. The plugin owns the `host`, `machine`, `run` and `checkpoint` domains; their other
//! commands arrive in the later steps of M1 and in M2.
//!
//! The plugin drives the container runtime's command line with no `http` grant, and a caller's
//! values reach it only as arguments of their own (Umbel D226).
#![forbid(unsafe_code)]

mod checkpoints;
pub mod config;
mod disk;
pub mod forward;
pub mod host_id;
mod inspect;
mod machines;
pub mod network;
mod outputs;
mod prune;
pub mod reaper;
pub mod records;
pub mod recover;
mod runs;
pub mod runtime;
pub mod serve;
pub mod source;
mod status;
pub mod supervisor;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use afd::{Actor, ActorKind, CommandResult};
use serde_json::{Value, json};
use umbel::{HostBuilder, JournalHealth, JournalPolicies, JournalPolicy};
use umbel_sdk::{Asset, Cx, Outcome, Plugin, failure, success};

use config::Config;
pub use disk::DEFAULT_DISK_WAIT;
pub use inspect::BUSIEST;
use records::{FileRecords, Records};
pub use runs::{RUN_WAIT_MAX_MS, TAIL_LINES, WAITS_BUSY};
use runtime::{CliRuntime, Runtime};
use source::{GitMirror, Source};
use supervisor::{Dirs, Supervision};

/// The manifest of the compiled plugin.
pub const MANIFEST: &str = include_str!("../manifests/compiled.toml");

/// The plugin's id, and the instance id `umbel.toml` enables it under.
pub const PLUGIN_ID: &str = "loamos";

/// The name the host announces over MCP and in `host-status`.
pub const HOST_NAME: &str = "loam-os";

/// The host's version.
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Each command's journal policy (Umbel D208, D221, D224): what starts something is
/// `required`, what stops or clears something `buffered`, and reads `droppable`. Every command the plugin
/// serves has one, set as the command is added, in the manifest's order. Every command is
/// journaled in digest mode too ([`DIGEST_KEEP`]), so no result enters the journal.
///
/// A `required` command's intent keeps the input keys its manifest's digest mode keeps before
/// the handler has judged them (D224), so it keeps only values of a fixed shape no caller can
/// write words into ([`REQUIRED_KEEP_ALLOWED`]): `machine-create` its time to live, and
/// `run-start` its commits (`head`, `base`), so a refused `run-start` writes its steps nowhere.
pub const JOURNAL_POLICIES: [(&str, JournalPolicy); 16] = [
    ("host-status", JournalPolicy::Droppable),
    ("host-prune", JournalPolicy::Buffered),
    ("machine-create", JournalPolicy::Required),
    ("machine-get", JournalPolicy::Droppable),
    ("machine-list", JournalPolicy::Droppable),
    ("machine-inspect", JournalPolicy::Droppable),
    ("machine-destroy", JournalPolicy::Buffered),
    ("run-start", JournalPolicy::Required),
    ("run-get", JournalPolicy::Droppable),
    ("run-wait", JournalPolicy::Droppable),
    ("run-stop", JournalPolicy::Buffered),
    ("run-log", JournalPolicy::Droppable),
    ("run-settle", JournalPolicy::Buffered),
    ("host-recover", JournalPolicy::Buffered),
    ("checkpoint-create", JournalPolicy::Required),
    ("checkpoint-list", JournalPolicy::Droppable),
];

pub use prune::PRUNE_BUDGET;

/// The input keys a `required` command's intent may keep. The intent is written before the
/// handler has judged anything, so what it keeps is the caller's to the letter, refused or not: only
/// a value of a fixed shape no caller can write words into may stay (a whole number; a commit, 40
/// hexadecimal digits, by the schema). Not a branch (#3166), nor a name or an id: a name the schema
/// accepts may be one the host refuses, and an id's shape allows words. A test holds the
/// manifest's `journal.keep` of every required command to it, and another pins this list.
pub const REQUIRED_KEEP_ALLOWED: [&str; 3] = ["ttlMinutes", "head", "base"];

/// The input keys each command's journal entry keeps (its manifest's digest mode, M1 step 9): the
/// entry keeps its metadata and these, and neither the input's other keys nor the result, so no
/// log line, output, process or caller's text enters the journal or the event log. A required
/// command's are [`REQUIRED_KEEP_ALLOWED`]'s; the others' entries are written after the handler,
/// and keep no input when it refused, so theirs are a record id, a state or a number the call was
/// answered for. A test holds the manifest to this list, command by command.
pub const DIGEST_KEEP: [(&str, &[&str]); 16] = [
    ("host-status", &[]),
    ("host-prune", &["dryRun"]),
    ("machine-create", &["ttlMinutes"]),
    ("machine-get", &["id"]),
    ("machine-list", &["state", "limit"]),
    ("machine-inspect", &["id"]),
    ("machine-destroy", &["id", "force"]),
    ("run-start", &["head", "base"]),
    ("run-get", &["id"]),
    ("run-wait", &["id"]),
    ("run-stop", &["id"]),
    ("run-log", &["id"]),
    ("run-settle", &["id"]),
    ("host-recover", &["after"]),
    ("checkpoint-create", &[]),
    ("checkpoint-list", &[]),
];

/// What a `JOURNAL_UNAVAILABLE` refusal tells the caller to do.
pub const JOURNAL_SUGGESTION: &str = "The host's journal cannot be written, so nothing new is started. Call host-status to see the journal's state, and free its disk or its lock; reads and stops still run.";

/// The plugin. With no runtime given it drives the configured runtime's command line on each
/// call; a test gives it fakes of its own.
#[derive(Clone, Default)]
pub struct LoamOs {
    runtime: Option<Arc<dyn Runtime>>,
    source: Option<Arc<dyn Source>>,
    records: Option<Arc<dyn Records>>,
    journal: Option<JournalHealth>,
    /// Held while a machine is made or destroyed, so two calls never both take the last seat or
    /// both make a machine for one branch.
    machines: Arc<Mutex<()>>,
    /// The runtime's disk and what the host's labelled objects use of it, kept between calls.
    disk: disk::DiskGauge,
    /// The trim after a destroy, one at a time.
    trimmer: disk::Trimmer,
    /// How long `machine-create` waits for a disk measure; [`DEFAULT_DISK_WAIT`] when unset.
    disk_wait: Option<Duration>,
    /// What the run commands share with the supervisor; with none, `run-start` starts nothing.
    supervision: Option<Arc<Supervision>>,
    /// The workspace's state directory, where runs keep their logs, outputs and mirrors.
    state: Option<PathBuf>,
    /// Held while a repository's mirror fetches.
    mirrors: Arc<Mutex<()>>,
    /// The workspace's id, given, or read from (or made in) its state at the first call.
    host_id: Option<String>,
    /// The ids read from (or made in) workspaces' state, by state folder: a clone installed in
    /// another workspace reads that workspace's own, and only an id that was had is kept, so a
    /// repaired file is read again at the next call.
    resolved_host: Arc<Mutex<std::collections::BTreeMap<PathBuf, String>>>,
    /// How long one `host-prune` removes things; [`PRUNE_BUDGET`] when unset.
    prune_budget: Option<Duration>,
    /// What the last prune could not remove, tried after the rest by the next (src/prune.rs).
    prune_memory: Arc<Mutex<std::collections::BTreeMap<String, prune::PruneMemory>>>,
    /// Machine ids to draw before any random one, for a test that needs a known id.
    drawn: Arc<Mutex<std::collections::VecDeque<String>>>,
    /// How many `run-wait` calls may wait at once: one fewer than the workspace's
    /// `limits.compiled_calls`, set by [`install`].
    waits: runs::WaitTurns,
    /// Checkpoint ids actively being created by this host process so `host-recover` leaves them
    /// alone and only cleans up interrupted creates left by an earlier process.
    in_flight_checkpoints: Arc<Mutex<std::collections::BTreeSet<String>>>,
}

impl std::fmt::Debug for LoamOs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoamOs")
            .field(
                "runtime",
                &self
                    .runtime
                    .as_ref()
                    .map(|runtime| runtime.kind().to_owned()),
            )
            .field("source", &self.source.is_some())
            .field("records", &self.records.is_some())
            .field("journal", &self.journal)
            .field("supervision", &self.supervision.is_some())
            .finish_non_exhaustive()
    }
}

/// The plugin, driving the configured runtime.
pub fn plugin() -> LoamOs {
    LoamOs::default()
}

impl LoamOs {
    /// The plugin, driving `runtime` instead of the configured one.
    #[must_use]
    pub fn with_runtime(mut self, runtime: Arc<dyn Runtime>) -> Self {
        self.runtime = Some(runtime);
        self
    }

    /// The plugin, reading commits from `source` instead of the repositories' configured ones.
    #[must_use]
    pub fn with_source(mut self, source: Arc<dyn Source>) -> Self {
        self.source = Some(source);
        self
    }

    /// The plugin, keeping its records in `records` instead of the workspace's state.
    #[must_use]
    pub fn with_records(mut self, records: Arc<dyn Records>) -> Self {
        self.records = Some(records);
        self
    }

    /// The plugin, waiting at most `wait` for the runtime's disk measure in `machine-create`
    /// instead of [`DEFAULT_DISK_WAIT`].
    #[must_use]
    pub fn with_disk_wait(mut self, wait: Duration) -> Self {
        self.disk_wait = Some(wait);
        self
    }

    /// The plugin, handing its runs to `supervision`'s supervisor, which the binary's `main`
    /// runs beside the server ([`supervisor::Supervisor::run`]).
    #[must_use]
    pub fn with_supervision(mut self, supervision: Arc<Supervision>) -> Self {
        self.supervision = Some(supervision);
        self
    }

    /// The plugin with no supervision, as a process that runs no supervisor builds it:
    /// `run-start` there starts nothing.
    #[must_use]
    pub fn without_supervision(mut self) -> Self {
        self.supervision = None;
        self
    }

    /// The plugin, drawing `ids` (in order) as its next machine ids before any random one: for a
    /// test that needs an id it knows, such as one another workspace's host already used.
    #[doc(hidden)]
    #[must_use]
    pub fn with_drawn_ids(self, ids: impl IntoIterator<Item = String>) -> Self {
        self.drawn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend(ids);
        self
    }

    /// The plugin, keeping its runs' logs, outputs and mirrors under `state` instead of the
    /// workspace's state directory.
    #[must_use]
    pub fn with_state(mut self, state: impl Into<PathBuf>) -> Self {
        self.state = Some(state.into());
        self
    }

    /// The plugin, labelling what it makes with the workspace id `id` instead of the one kept in
    /// the workspace's state ([`host_id`]).
    #[must_use]
    pub fn with_host_id(mut self, id: impl Into<String>) -> Self {
        self.host_id = Some(id.into());
        self
    }

    /// The plugin, letting one `host-prune` remove things for at most `budget` instead of
    /// [`PRUNE_BUDGET`].
    #[must_use]
    pub fn with_prune_budget(mut self, budget: Duration) -> Self {
        self.prune_budget = Some(budget);
        self
    }

    /// The workspace's id: the one given, or the one in its state, made there the first time.
    fn host(&self) -> Result<String, Outcome> {
        if let Some(id) = &self.host_id {
            return Ok(id.clone());
        }
        let resolved = match &self.state {
            Some(state) => {
                let mut cache = self
                    .resolved_host
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match cache.get(state) {
                    Some(id) => Ok(id.clone()),
                    None => host_id::read_or_make(state).inspect(|id| {
                        cache.insert(state.clone(), id.clone());
                    }),
                }
            }
            None => Err("the host was built with no state directory".to_owned()),
        };
        resolved.map_err(|message| {
            failure(
                "HOST_STATE_UNREADABLE",
                &format!("the workspace's id cannot be had: {message}"),
                "Check that state/loamos under the workspace is writable and that state/loamos/host-id holds h- and 16 hexadecimal digits, then call again.",
            )
        })
    }

    fn source(&self, config: &Config) -> Option<Arc<dyn Source>> {
        if let Some(source) = &self.source {
            return Some(Arc::clone(source));
        }
        let state = self.state.as_ref()?;
        let sources = config
            .repositories
            .iter()
            .map(|(name, repository)| (name.clone(), repository.source.clone()))
            .collect();
        Some(Arc::new(GitMirror::new(
            Dirs::in_state(state).mirrors(),
            sources,
            Arc::clone(&self.mirrors),
        )))
    }

    /// The plugin, reporting the journal through `health` (Umbel's required mode).
    #[must_use]
    pub fn with_journal(mut self, health: JournalHealth) -> Self {
        self.journal = Some(health);
        self
    }

    fn runtime(&self, config: &Config) -> Arc<dyn Runtime> {
        match &self.runtime {
            Some(runtime) => Arc::clone(runtime),
            None => {
                let runtime = CliRuntime::new(
                    config.runtime.kind.as_str(),
                    config.runtime.program(),
                    Duration::from_millis(config.runtime.timeout_ms),
                );
                Arc::new(match config.runtime.vm() {
                    Some(vm) => runtime.with_vm(vm),
                    None => runtime.with_checkpoint_storage(config),
                })
            }
        }
    }
}

/// The host's journal policies, one per command ([`JOURNAL_POLICIES`]), writing to the
/// workspace's own write-ahead file. A test adds storage of its own with
/// [`JournalPolicies::with_storage`].
pub fn journal_policies() -> JournalPolicies {
    JOURNAL_POLICIES
        .iter()
        .fold(JournalPolicies::new(), |policies, (command, policy)| {
            policies.with(*command, *policy)
        })
        .with_unavailable_suggestion(JOURNAL_SUGGESTION)
}

/// Whether the workspace enables the plugin: an instance named for it with no source of its own
/// (the default rule), or one whose source is the compiled plugin.
fn enabled(builder: &HostBuilder) -> bool {
    let compiled = format!("compiled:{PLUGIN_ID}");
    builder
        .workspace()
        .config()
        .plugins
        .instances
        .iter()
        .any(|instance| {
            (instance.id == PLUGIN_ID && instance.source.is_none())
                || instance.source.as_deref() == Some(compiled.as_str())
        })
}

/// Build the host around `plugin`: the compiled plugin, its records in the workspace's state
/// unless it has its own, the journal policies with their health handed to the plugin, and the
/// server's identity. The binary and the tests both build it here, so they build the same host.
///
/// A workspace that does not enable the plugin gets no journal policies, since Umbel refuses a
/// policy for a command it does not register (D224).
pub fn install(builder: HostBuilder, plugin: LoamOs, policies: JournalPolicies) -> HostBuilder {
    let mut plugin = plugin;
    if plugin.records.is_none() {
        plugin.records = Some(Arc::new(FileRecords::in_state(
            &builder.workspace().state_dir(),
        )));
    }
    if plugin.state.is_none() {
        plugin.state = Some(builder.workspace().state_dir());
    }
    // A wait holds a compiled-call turn while it waits, so waits never take every turn.
    plugin.waits =
        runs::WaitTurns::leaving_one_of(builder.workspace().call_limits().compiled_calls);
    let builder = if enabled(&builder) {
        plugin.journal = Some(policies.health());
        builder.with_journal_policies(policies)
    } else {
        builder
    };
    // What says, when the supervisor starts, whether the records hold something to rebuild.
    if let (Some(supervision), Some(records)) = (&plugin.supervision, &plugin.records) {
        supervision.attach(Arc::clone(records), plugin.journal.clone());
    }
    builder
        .with_compiled(umbel::plugins::sdk(plugin))
        .with_server_identity(HOST_NAME, HOST_VERSION)
}

/// Call `command` as the host's own `service` actor `service` (the supervisor, the reaper),
/// through the registry like any caller's call, so it has a dispatch id of its own (Umbel D221)
/// and is in the journal and the event log beside its callers' (the proposal's job 11).
pub async fn call_as_service(
    host: &umbel::Host,
    service: &str,
    command: &str,
    input: Value,
) -> CommandResult<Value> {
    let actor = Actor::new(ActorKind::Service).with_id(service);
    host.registry()
        .execute(command, input, Some(host.context(actor)))
        .await
}

/// The configuration, or the refusal a command answers when it cannot be read.
fn read_config(cx: &Cx) -> Result<Config, Outcome> {
    let value = cx.config().map_err(|error| {
        failure(
            "HOST_CONFIG_UNREADABLE",
            &format!("the host's configuration cannot be read: {error}"),
            "Enable the loamos plugin with its config grant, and do not deny it.",
        )
    })?;
    Config::from_value(value).map_err(|message| {
        failure(
            "HOST_CONFIG_INVALID",
            &format!("the host's configuration does not have the expected shape: {message}"),
            "Fix [plugins.loamos.config] in umbel.toml against schemas/config.schema.json, then run workspace-doctor.",
        )
    })
}

impl Plugin for LoamOs {
    fn manifest(&self) -> &'static str {
        MANIFEST
    }

    fn assets(&self) -> &'static [Asset] {
        umbel_sdk::embedded_assets!()
    }

    fn handle(&self, name: &str, input: Value, cx: &mut Cx) -> Outcome {
        let config = match read_config(cx) {
            Ok(config) => config,
            Err(refusal) => return refusal,
        };
        let runtime = self.runtime(&config);
        let disk_wait = self.disk_wait.unwrap_or(DEFAULT_DISK_WAIT);
        if name == "host-status" {
            return status::host_status(
                &config,
                &runtime,
                self.records.as_deref(),
                self.journal.as_ref(),
                (&self.disk, disk_wait),
                self.host(),
                self.supervision
                    .as_ref()
                    .and_then(|supervision| supervision.restarted_at()),
            );
        }
        let host = match self.host() {
            Ok(host) => host,
            Err(refusal) => return refusal,
        };
        let Some(records_arc) = self.records.clone() else {
            return failure(
                "RECORDS_UNREADABLE",
                "the host was built with no records",
                "Build the host with loam_os_host::install, which keeps the records in the workspace's state.",
            );
        };
        let records = records_arc.as_ref();
        if name == "host-prune" {
            return prune::Prune {
                config: &config,
                runtime: &runtime,
                records,
                source: self.source(&config),
                dirs: self.state.as_deref().map(Dirs::in_state),
                disk: &self.disk,
                disk_wait,
                trimmer: &self.trimmer,
                lock: &self.machines,
                host: &host,
                budget: self.prune_budget.unwrap_or(PRUNE_BUDGET),
                memory: &self.prune_memory,
                supervision: self.supervision.as_ref(),
            }
            .prune(input, cx);
        }
        if name == "host-recover" {
            return recover::Recover {
                config: &config,
                runtime: &runtime,
                records,
                journal: self.journal.as_ref(),
                supervision: self.supervision.as_ref(),
                lock: &self.machines,
                disk: &self.disk,
                host: &host,
                in_flight_checkpoints: &self.in_flight_checkpoints,
                resume: match (self.source(&config), self.state.as_deref()) {
                    (Some(source), Some(state)) => Some(recover::Resuming {
                        records: Arc::clone(&records_arc),
                        source,
                        dirs: Dirs::in_state(state),
                        lifecycle: &self.machines,
                    }),
                    _ => None,
                },
            }
            .recover(input, cx);
        }
        if name == "checkpoint-create" || name == "checkpoint-list" {
            let checkpoints = checkpoints::Checkpoints {
                config: &config,
                runtime: &runtime,
                records,
                disk: &self.disk,
                lock: &self.machines,
                supervision: self.supervision.as_ref(),
                host: &host,
                in_flight: &self.in_flight_checkpoints,
            };
            return if name == "checkpoint-create" {
                checkpoints.create(input, cx)
            } else {
                checkpoints.list(input)
            };
        }
        if name.starts_with("run-") {
            let Some(source) = self.source(&config) else {
                return failure(
                    "HOST_CONFIG_INVALID",
                    "the host was built with no state directory for its mirrors",
                    "Build the host with loam_os_host::install, which keeps them in the workspace's state.",
                );
            };
            let runs = runs::Runs {
                config: &config,
                runtime: &runtime,
                records: Arc::clone(&records_arc),
                source,
                supervision: self.supervision.as_ref(),
                dirs: self.state.as_deref().map(Dirs::in_state),
                lock: &self.machines,
                host: &host,
                waits: &self.waits,
            };
            return match name {
                "run-start" => runs.start(input, cx),
                "run-get" => runs.get(input),
                "run-wait" => runs.wait(input),
                "run-stop" => runs.stop(input, cx),
                "run-log" => runs.log(input),
                "run-settle" => runs.settle(input, cx),
                other => failure(
                    "COMMAND_NOT_FOUND",
                    &format!("the Loam OS host has no command `{other}`"),
                    "Call host-status, or afd-discover for the host's commands.",
                ),
            };
        }
        let machines = machines::Machines {
            config: &config,
            runtime: &runtime,
            records,
            disk: &self.disk,
            disk_wait,
            trimmer: &self.trimmer,
            lock: &self.machines,
            supervision: self.supervision.as_ref(),
            host: &host,
            drawn: &self.drawn,
        };
        match name {
            // Each takes the lock itself, after anything slow (src/machines.rs).
            "machine-create" => machines.create(input, cx),
            "machine-destroy" => machines.destroy(input, cx),
            "machine-get" => machines.get(input),
            "machine-list" => machines.list(input),
            "machine-inspect" => inspect::Inspect {
                runtime: &runtime,
                records,
                disk: &self.disk,
                disk_wait,
                supervision: self.supervision.as_ref(),
                host: &host,
            }
            .inspect(input),
            other => failure(
                "COMMAND_NOT_FOUND",
                &format!("the Loam OS host has no command `{other}`"),
                "Call host-status, or afd-discover for the host's commands.",
            ),
        }
    }

    fn check_config(&self, cx: &mut Cx) -> Option<Outcome> {
        let config = match read_config(cx) {
            Ok(config) => config,
            Err(refusal) => return Some(refusal),
        };
        let problems = config.problems();
        if let Some(first) = problems.first() {
            let count = problems.len();
            let message = if count == 1 {
                first.message.clone()
            } else {
                format!("{} (and {} more problem(s))", first.message, count - 1)
            };
            return Some(
                failure(
                    "HOST_CONFIG_INVALID",
                    &message,
                    "Fix each problem at its pointer in [plugins.loamos.config], then run workspace-doctor again.",
                )
                .with_error_details(json!({
                    "problems": problems.iter().map(config::Problem::to_value).collect::<Vec<_>>(),
                    "count": count,
                })),
            );
        }
        // The runtime last: a configuration that is right but whose runtime is down is a warning
        // (retryable), not a failure.
        let runtime = self.runtime(&config);
        if let Err(error) = runtime.version() {
            return Some(
                failure(
                    "RUNTIME_UNAVAILABLE",
                    &format!("the {} runtime cannot be reached: {error}", runtime.kind()),
                    "Start the container runtime (Docker Desktop, the Docker service or Podman), or fix runtime.command, then run workspace-doctor again.",
                )
                .with_retryable(true),
            );
        }
        #[cfg(target_os = "linux")]
        if runtime.supports_checkpoints() {
            let check = runtime
                .checkpoint_filesystem()
                .map_err(|error| error.message)
                .and_then(|detected| {
                    let Some(path) = config.checkpoints.path.as_deref().or(detected) else {
                        if runtime.kind() == "docker"
                            && config.runtime.vm.is_none()
                            && config.repositories.values().any(|repo| repo.checkpoint_steps.is_some())
                        {
                            return Err("checkpoint steps are configured but Docker's checkpoint filesystem could not be identified".to_owned());
                        }
                        return Ok(());
                    };
                    let cp = CliRuntime::new(
                        "cp",
                        "/usr/bin/cp",
                        Duration::from_millis(config.runtime.timeout_ms),
                    );
                    cp.probe_reflink(path)
                        .map_err(|error| format!("cannot make a reflink in `{path}`: {error}"))
                });
            if let Err(error) = check {
                return Some(failure(
                    "CHECKPOINT_STORAGE_UNAVAILABLE",
                    &error,
                    "Set checkpoints.path to a writable directory on the reflink-capable filesystem holding Docker volumes, then run workspace-doctor again.",
                ));
            }
        }
        Some(success(json!({
            "repositories": config.repositories.len(),
            "images": config.images.len(),
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn builder(plugins: &str) -> (tempfile::TempDir, HostBuilder) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("umbel.toml"),
            format!("config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\n\n{plugins}"),
        )
        .unwrap();
        let builder = HostBuilder::open(dir.path()).unwrap();
        (dir, builder)
    }

    #[test]
    fn the_plugin_is_enabled_by_its_name_or_its_compiled_source_only() {
        let (_dir, by_name) = builder("[plugins]\nenabled = [\"loamos\"]\n");
        assert!(enabled(&by_name));
        let (_dir, by_source) = builder(
            "[plugins]\nenabled = [\"host\"]\n\n[plugins.host]\nsource = \"compiled:loamos\"\n",
        );
        assert!(enabled(&by_source));
        // A directory plugin that took the name is not this one.
        let (_dir, other) = builder(
            "[plugins]\nenabled = [\"loamos\"]\n\n[plugins.loamos]\nsource = \"plugins/loamos\"\n",
        );
        assert!(!enabled(&other));
        let (_dir, none) = builder("[plugins]\nenabled = []\n");
        assert!(!enabled(&none));
    }
}
