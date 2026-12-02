//! The load sequence (specification section 6), for the kinds this build loads.
//!
//! Per instance, in `plugins.enabled` order: resolve the source, read and validate the manifest,
//! validate the configuration, decide the grants, check the spaces, prepare the kind, check
//! every name, and only then register. A failing instance never leaves part of itself in the
//! registry, because registration runs only after every earlier step succeeded for it.
//!
//! An instance that fails and is `required` (the default) fails `seal`; an optional one is
//! skipped and reported `failed` by `plugin-list`.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use afd::{
    ApprovalPolicy, CommandContext, CommandDefinition, CommandExample, CommandRegistry,
    ContextConfig, ExecutionTime, ExposeOptions, JsonSchema, JsonSchemaType, is_afd_builtin_name,
};
use serde_json::Value;

use super::check_targets::{ConfigCheck, LivePacks, PackCheckSource};
use super::compiled::{CompiledPlugin, PluginCommand, has_space_property};
use super::compiled_gate::gated;
#[cfg(feature = "component")]
use super::component::ComponentRuntime;
use super::config;
use super::files::{AssetFiles, DirFiles, PluginFiles};
use super::grants::{ALLOW_REQUIRED, CommandPolicy, Services, Shared, needs_allow};
use super::manifest::{
    CommandDecl, Effect, JournalMode, Manifest, PluginKind, TaskMode, Transport,
};
#[cfg(feature = "mounted")]
use super::mounted;
use super::packs::{PackSet, PackState};
use super::pipelines::{self, Known, PipelinePlan, PipelineState};
use super::skills::{LoadedSkill, read_skill};
use super::source::{CompiledCatalog, ResolvedSource, resolve_source};
use super::{HOST_DOMAINS, PluginError};
use crate::events::Projector;
use crate::workspace::{PluginInstance, SpaceId, Workspace};

/// Printed beside a compiled plugin's grants (owner decision 1 of 2026-11-01).
pub const TRUST_NOTE: &str = "trusted, not sandboxed";

/// What the host knows about one grant of one instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GrantReport {
    pub name: String,
    pub required: bool,
    pub reason: String,
    /// Whether the plugin holds the grant.
    pub granted: bool,
    /// Why a grant is withheld.
    pub withheld: Option<String>,
}

/// How an instance ended up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Status {
    Loaded,
    Failed(PluginError),
}

/// What a mounted instance's server offered, and what became of it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MountReport {
    /// The prefix the tools are renamed under (the instance's, else the manifest's).
    pub prefix: String,
    pub transport: Transport,
    /// Whether a bearer token is configured (`bearer_env` is set and its variable was read). The
    /// value is never kept.
    pub bearer_configured: bool,
    /// The tools that became commands, in the server's order.
    pub tools: Vec<MountToolReport>,
    /// Tools the server listed that were not mounted.
    pub skipped: Vec<SkippedTool>,
    /// Descriptions the `description-injection` rule matched.
    pub warnings: Vec<ScanWarning>,
}

/// One mounted tool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MountToolReport {
    /// The server's name for the tool.
    pub tool: String,
    /// The registered command name.
    pub command: String,
    pub description: String,
    pub effects: Vec<Effect>,
    pub mutation: bool,
    pub bind_space: bool,
    pub first_class: bool,
}

/// A tool the server listed that was not mounted: a diagnostic, not a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkippedTool {
    pub tool: String,
    /// `PLUGIN_TOOL_UNNAMEABLE` or `PLUGIN_TOOL_SCHEMA_UNSUPPORTED`.
    pub code: &'static str,
    pub message: String,
}

/// A description that matched a pattern of the `description-injection` rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScanWarning {
    pub tool: String,
    /// `description`, or the JSON pointer of the schema description (`inputSchema/properties/...`).
    pub location: String,
    pub pattern: String,
}

/// One instance of `plugins.enabled`, as `plugin-list`, `plugin-show` and the doctor report it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct InstanceReport {
    pub id: String,
    pub required: bool,
    /// The source as configured or defaulted, for display.
    pub source: String,
    /// The spaces the instance is enabled for.
    pub spaces: Vec<String>,
    /// The manifest, when it was read.
    pub manifest: Option<Manifest>,
    pub grants: Vec<GrantReport>,
    /// The commands registered, in manifest order.
    pub commands: Vec<String>,
    /// Each pack with how every one of the instance's spaces is served (D46).
    pub packs: Vec<(String, Vec<PackState>)>,
    /// The AFD contexts the instance contributed.
    pub contexts: Vec<String>,
    /// Each pipeline and whether it was registered (section 8.5).
    pub pipelines: Vec<PipelinePlan>,
    /// A mounted instance's tools, diagnostics and warnings.
    pub mount: Option<MountReport>,
    pub status: Status,
}

impl InstanceReport {
    pub(crate) fn kind(&self) -> Option<PluginKind> {
        self.manifest.as_ref().map(|manifest| manifest.plugin.kind)
    }
}

/// What the plugin gate needs to know about one plugin command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GateEntry {
    pub instance: String,
    pub kind: PluginKind,
    /// The spaces the instance is enabled for.
    pub spaces: Vec<String>,
    /// Whether the command resolves a `space` input. The host builds its set of space commands
    /// from this knowledge, not from the schema alone (a mounted tool's own `space` argument is
    /// not Umbel's).
    pub space_command: bool,
    /// Whether the command has a `spaces` input (an array of space ids), which the host checks
    /// like `space` (phase 2 specification, section 3.3, rule 9).
    pub spaces_command: bool,
    /// `confirm = "require-human"` (manifest version 2): only a person at a terminal may run it.
    pub require_human: bool,
    /// `person` (manifest version 5) on a `require-human` command or pipeline: the least
    /// assurance per surface the plugin gate accepts (phase 5 section 7.1): the terminal check at
    /// the CLI, or a decision on the person page (`verified`) at the CLI or over MCP.
    pub person: Option<crate::plugins::PersonDecl>,
    /// `confirm_preview` (manifest version 4): the preview a person decision renders.
    pub preview: Option<String>,
    /// `journal.show` (manifest version 5): the inputs a person decision holds as text and the
    /// page shows, never journaled (phase 5 step 6).
    pub shown: Vec<String>,
    /// Whether the command is a pipeline. Its steps are journaled and projected as the calls
    /// they are, so the pipeline itself is not projected as a second event.
    pub pipeline: bool,
    /// Whether the instance holds `memory_write`: a successful call that wrote no memory revision
    /// is marked `dev.umbel/no-change` and makes no event (phase 3 section 6.4), and its event's
    /// text-derived envelope fields are nulled (section 6.2, rule 6).
    pub memory_writer: bool,
    /// Whether the instance's manifest declares a record kind (the records host specification,
    /// sections 2 and 14): its event's text-derived envelope fields are removed, as a memory
    /// writer's are.
    pub lane_writer: bool,
    /// Whether the command is a mutation, from its effects: a lane writer's mutation that wrote
    /// nothing at all makes an event only its writer reads (#3296).
    pub mutation: bool,
    /// Whether the instance holds any store write grant (`*_write`, `memory_write` included): a
    /// result it marks `dev.umbel/no-change` itself is not believed (D224). D224's reason, a
    /// ledger keyed by trace id that could not always tell its writes from another call's, is
    /// gone since #3416 keyed the ledger by dispatch id; the rule stays, so this changes nothing.
    pub store_writer: bool,
    /// `journal.mode = "digest"`: the input keys the journal keeps (phase 3 section 7.1). A
    /// pipeline with a digest step inherits digest with no kept key.
    pub digest: Option<Vec<String>>,
    /// The `authority_prompt` the CLI asks before the call (phase 3 section 3.3); a pipeline's
    /// is its steps', in step order.
    pub authority_prompt: Option<String>,
    /// A pipeline's step commands, which run under the context the CLI built for it.
    pub steps: Vec<String>,
}

/// Every instance of the workspace and the plugin commands the host registered.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct LoadedPlugins {
    pub instances: Vec<InstanceReport>,
    pub gate: BTreeMap<String, GateEntry>,
    /// The AFD contexts the loaded instances contribute, in instance order (section 8.5).
    pub contexts: Vec<ContextConfig>,
    /// The commands whose manifest says `first_class = true` and that MCP exposes, in instance
    /// order and manifest order (section 8.4, D45).
    pub suggestions: Vec<String>,
    /// The loaded instances' instructions paragraphs (section 8.7, D211).
    pub instructions: Vec<crate::surfaces::mcp::InstructionsPart>,
    /// Every skill of every loaded instance, in `plugins.enabled` order and manifest order.
    pub skills: Vec<LoadedSkill>,
    /// Every loaded compiled instance, whose space overrides the doctor's `plugins.pack_checks`
    /// finds when it runs and hands to the plugin's own check (D172, D222), in instance order.
    pub pack_checks: Vec<PackCheckSource>,
    /// Each loaded instance's packs, as its calls read them (D222), by instance id.
    pub live_packs: BTreeMap<String, LivePacks>,
    /// Every loaded compiled instance, whose own configuration check the doctor's
    /// `plugins.config_checks` runs, in instance order.
    pub config_checks: Vec<ConfigCheck>,
    /// Every loaded compiled instance that sweeps erasures (phase 5 section 8.5).
    pub sweepers: Vec<super::ErasureSweeper>,
}

impl LoadedPlugins {
    pub(crate) fn instance(&self, id: &str) -> Option<&InstanceReport> {
        self.instances.iter().find(|instance| instance.id == id)
    }
}

/// The compiled plugins a binary was built with, by plugin id.
pub(crate) struct Catalog {
    plugins: BTreeMap<String, Arc<dyn CompiledPlugin>>,
    manifests: CompiledCatalog,
}

impl Catalog {
    pub(crate) fn new(plugins: &[Arc<dyn CompiledPlugin>]) -> Result<Self, PluginError> {
        let mut by_id = BTreeMap::new();
        let mut manifests = CompiledCatalog::new();
        for plugin in plugins {
            let id = embedded_id(plugin.manifest())?;
            manifests = manifests.with(id.clone(), plugin.manifest());
            by_id.insert(id, Arc::clone(plugin));
        }
        Ok(Self {
            plugins: by_id,
            manifests,
        })
    }

    pub(crate) fn manifests(&self) -> &CompiledCatalog {
        &self.manifests
    }
}

/// The `plugin.id` of an embedded manifest, read leniently: the catalog is keyed by it even
/// when the rest of the manifest is invalid, which loading an instance reports.
pub(crate) fn embedded_id(text: &str) -> Result<String, PluginError> {
    let table: toml::Table = text.parse().map_err(|error: toml::de::Error| {
        PluginError::manifest_invalid(
            "compiled plugin manifest",
            "umbel-plugin.toml",
            format!("is not valid TOML: {}", error.message()),
        )
    })?;
    table
        .get("plugin")
        .and_then(|plugin| plugin.get("id"))
        .and_then(toml::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            PluginError::manifest_invalid("compiled plugin manifest", "plugin.id", "is required")
        })
}

pub(crate) struct Inputs<'a> {
    pub workspace: &'a Arc<Workspace>,
    pub projector: &'a Arc<Projector>,
    /// The workspace's stores, shared by every instance's services and the `store-*` commands.
    pub stores: &'a crate::store::Hub,
    /// What calls did to the stores, read by the plugin gate.
    pub ledger: &'a Arc<super::ledger::Ledger>,
    /// The pipeline steps in flight: written by pipeline handlers, read by the services.
    pub attestations: &'a Arc<super::attestation::PipelineAttestations>,
    pub registry: &'a Arc<CommandRegistry>,
    pub catalog: &'a Catalog,
    /// The terminal prompts and pipeline steps, which the host sets after the load (phase 3
    /// section 3.3) and every instance's memory services read.
    pub prompts: &'a Arc<std::sync::OnceLock<crate::authority::Prompts>>,
    /// Extra trusted root certificates (PEM) for HTTPS mounts.
    #[cfg_attr(not(feature = "mounted"), allow(dead_code))]
    pub mount_roots: &'a [Vec<u8>],
    /// The marks the plugin gate's local arm hands to a handler (the Ideas host-review
    /// specification, section 6.2), which each plugin handler's wrapper takes.
    pub local_marks: &'a Arc<crate::person::LocalMarks>,
    /// Loaded embedding models and per-kind eval gate states (sections 9 and 10).
    pub meaning: &'a Arc<crate::meaning::MeaningHub>,
}

/// An instance past steps 1 and 2.
struct Resolved {
    manifest: Manifest,
    files: Arc<dyn PluginFiles + Send + Sync>,
    compiled: Option<Arc<dyn CompiledPlugin>>,
    source: String,
    /// The plugin directory (canonical), for a directory source.
    #[cfg_attr(not(feature = "mounted"), allow(dead_code))]
    root: Option<PathBuf>,
}

/// An instance past step 7, ready to register once its pipelines are decided.
struct Prepared {
    report: InstanceReport,
    manifest: Manifest,
    commands: Vec<(CommandDefinition, Value)>,
    /// The schema a command advertises, where it differs from the one it validates with.
    advertised: BTreeMap<String, Value>,
    gate: Vec<(String, GateEntry)>,
    /// The input schema of each manifest pipeline, in manifest order.
    pipeline_schemas: Vec<Value>,
    contexts: Vec<ContextConfig>,
    suggestions: Vec<String>,
    spaces: Vec<String>,
    /// The instance's skills that no earlier instance of the same plugin already ships.
    skills: Vec<LoadedSkill>,
    /// A compiled instance's source of space overrides, for the doctor (D172).
    pack_check: Option<PackCheckSource>,
    /// The instance's packs, as its calls read them (D222).
    live_packs: LivePacks,
    /// A compiled instance's configuration check, for the doctor.
    config_check: Option<ConfigCheck>,
    /// A compiled instance that sweeps erasures (phase 5 section 8.5).
    sweeper: Option<super::ErasureSweeper>,
}

/// One instance in `plugins.enabled` order: failed, or prepared and waiting for its pipelines.
enum Slot {
    Failed(Box<InstanceReport>),
    Ready(Box<Prepared>),
}

/// Load every instance of `plugins.enabled` and register its commands.
///
/// Every instance is prepared first, then the pipelines are decided against every command that
/// will exist (section 8.5), and only then is anything registered.
///
/// # Errors
/// The error of the first required instance that fails; nothing of it is registered.
pub(crate) fn load(inputs: &Inputs<'_>) -> Result<LoadedPlugins, PluginError> {
    let mut taken: BTreeMap<String, String> = inputs
        .registry
        .list()
        .iter()
        .map(|command| (command.name.clone(), "the host".to_owned()))
        .collect();
    let mut contexts_taken: BTreeMap<String, String> = BTreeMap::new();
    let mut shipped: Vec<LoadedSkill> = Vec::new();
    let mut slots: Vec<Slot> = Vec::new();
    for instance in &inputs.workspace.config().plugins.instances {
        let resolved = match resolve(inputs, instance) {
            Ok(resolved) => resolved,
            Err((error, http_mount)) => {
                let required = instance.required.unwrap_or(!http_mount);
                slots.push(fail(instance, required, None, error)?);
                continue;
            }
        };
        let required = instance
            .required
            .unwrap_or(!resolved.manifest.is_http_mount());
        match prepare(
            inputs,
            instance,
            &resolved,
            required,
            &taken,
            &contexts_taken,
            &shipped,
        ) {
            Ok(prepared) => {
                let owner = format!("plugin instance `{}`", instance.id);
                for (definition, _) in &prepared.commands {
                    taken.insert(definition.name.clone(), owner.clone());
                }
                for pipeline in &prepared.manifest.pipelines {
                    taken.insert(pipeline.name.clone(), owner.clone());
                }
                for context in &prepared.contexts {
                    contexts_taken.insert(context.name.clone(), owner.clone());
                }
                shipped.extend(prepared.skills.iter().cloned());
                slots.push(Slot::Ready(Box::new(prepared)));
            }
            Err(error) => slots.push(fail(instance, required, Some(resolved.manifest), error)?),
        }
    }
    settle_pipelines(inputs, &mut slots)?;

    let mut loaded = LoadedPlugins::default();
    let weak = Arc::downgrade(inputs.registry);
    for slot in slots {
        let mut prepared = match slot {
            Slot::Failed(report) => {
                loaded.instances.push(*report);
                continue;
            }
            Slot::Ready(prepared) => *prepared,
        };
        let id = prepared.report.id.clone();
        let advertised = std::mem::take(&mut prepared.advertised);
        // Registered with the approval policy `mcp.approvals` serves (D202): a `require-human`
        // command keeps its own. A pipeline's gate entry is never `require-human`.
        let require_human: HashSet<String> = prepared
            .gate
            .iter()
            .filter(|(_, entry)| entry.require_human)
            .map(|(name, _)| name.clone())
            .collect();
        let register = |definition: CommandDefinition, schema: Value| {
            let name = definition.name.clone();
            let definition = crate::host::as_registered(
                inputs.workspace.config(),
                definition,
                require_human.contains(&name),
            );
            match advertised.get(&name) {
                Some(shown) => {
                    inputs
                        .registry
                        .register_with_schemas(definition, schema, shown.clone())
                }
                None => inputs.registry.register_with_schema(definition, schema),
            }
            .map_err(|message| {
                PluginError::load_failed(&id, format!("cannot register `{name}`: {message}"))
            })
        };
        for (definition, schema) in std::mem::take(&mut prepared.commands) {
            register(definition, schema)?;
        }
        let kind = prepared.manifest.plugin.kind;
        for ((decl, plan), schema) in prepared
            .manifest
            .pipelines
            .iter()
            .zip(&prepared.report.pipelines)
            .zip(&prepared.pipeline_schemas)
        {
            if plan.state != PipelineState::Registered {
                continue;
            }
            let owner = pipelines::Owner {
                plugin: prepared.manifest.plugin.id.clone(),
                instance: id.clone(),
                attestations: Arc::clone(inputs.attestations),
                default_space: inputs.workspace.default_space().as_str().to_owned(),
                // The placement the scope policy and the task store read (`space_command`).
                takes_space: has_space_property(schema),
            };
            register(
                pipelines::definition(decl, plan, weak.clone(), owner),
                schema.clone(),
            )?;
            let mut entry = gate_entry(&id, kind, &prepared.spaces, schema, true, false);
            entry.person = decl.person;
            entry.digest = plan.digest.then(Vec::new);
            entry.authority_prompt = plan.authority_prompt.clone();
            entry.steps = decl.steps.iter().map(|step| step.command.clone()).collect();
            prepared.gate.push((decl.name.clone(), entry));
        }
        loaded.gate.extend(prepared.gate);
        loaded.contexts.extend(prepared.contexts);
        loaded.suggestions.extend(prepared.suggestions);
        crate::surfaces::mcp::InstructionsPart::add(
            &mut loaded.instructions,
            &id,
            &prepared.manifest,
        );
        loaded.skills.extend(prepared.skills);
        loaded.pack_checks.extend(prepared.pack_check);
        loaded.live_packs.insert(id.clone(), prepared.live_packs);
        loaded.config_checks.extend(prepared.config_check);
        loaded.sweepers.extend(prepared.sweeper);
        loaded.instances.push(prepared.report);
    }
    Ok(loaded)
}

fn gate_entry(
    instance: &str,
    kind: PluginKind,
    spaces: &[String],
    schema: &Value,
    pipeline: bool,
    require_human: bool,
) -> GateEntry {
    GateEntry {
        instance: instance.to_owned(),
        kind,
        spaces: spaces.to_vec(),
        space_command: has_space_property(schema),
        spaces_command: has_spaces_property(schema),
        require_human,
        person: None,
        preview: None,
        shown: Vec::new(),
        pipeline,
        memory_writer: false,
        lane_writer: false,
        mutation: false,
        store_writer: false,
        digest: None,
        authority_prompt: None,
        steps: Vec::new(),
    }
}

/// Whether an input schema has a `spaces` property.
fn has_spaces_property(schema: &Value) -> bool {
    schema
        .get("properties")
        .and_then(|properties| properties.get("spaces"))
        .is_some()
}

/// Decide every pipeline against the commands that will exist (section 8.5). A pipeline whose
/// effects do not cover its steps' fails its instance; when that instance is optional it is
/// dropped and the rest are decided again, because the commands it held no longer exist.
fn settle_pipelines(inputs: &Inputs<'_>, slots: &mut [Slot]) -> Result<(), PluginError> {
    loop {
        let known = known_commands(inputs, slots);
        let mut dropped = false;
        for slot in slots.iter_mut() {
            let Slot::Ready(prepared) = slot else {
                continue;
            };
            match pipelines::plan(&prepared.manifest, &known) {
                Ok(plans) => prepared.report.pipelines = plans,
                Err(error) => {
                    if prepared.report.required {
                        return Err(error);
                    }
                    let report = failed_report(&prepared.report, prepared.manifest.clone(), error);
                    *slot = Slot::Failed(Box::new(report));
                    dropped = true;
                    break;
                }
            }
        }
        if !dropped {
            return Ok(());
        }
    }
}

/// Every command a pipeline step may name: the host's, and every prepared instance's.
fn known_commands(inputs: &Inputs<'_>, slots: &[Slot]) -> BTreeMap<String, Known> {
    let mut known: BTreeMap<String, Known> = inputs
        .registry
        .list()
        .iter()
        .map(|command| {
            (
                command.name.clone(),
                Known {
                    effects: (!command.is_mutation()).then(|| vec![Effect::Inspect]),
                    confirm_prompt: command.confirm_prompt.clone(),
                    destructive: command.destructive.unwrap_or(false),
                    pipeline: false,
                    digest: false,
                    digest_by: None,
                    authority_prompt: None,
                    expose: command.expose.clone(),
                    task: TaskMode::Never,
                    person: None,
                },
            )
        })
        .collect();
    for slot in slots {
        let Slot::Ready(prepared) = slot else {
            continue;
        };
        for (definition, _) in &prepared.commands {
            let decl = prepared
                .manifest
                .commands
                .iter()
                .find(|command| command.name == definition.name);
            let effects = prepared
                .manifest
                .commands
                .iter()
                .find(|command| command.name == definition.name)
                .map(|command| command.effects.clone())
                .or_else(|| {
                    // A mounted tool's effects come from the load, not from the manifest.
                    prepared.report.mount.as_ref().and_then(|mount| {
                        mount
                            .tools
                            .iter()
                            .find(|tool| tool.command == definition.name)
                            .map(|tool| tool.effects.clone())
                    })
                });
            let digest = decl.is_some_and(|command| {
                command
                    .journal
                    .as_ref()
                    .is_some_and(|journal| journal.mode == JournalMode::Digest)
            });
            known.insert(
                definition.name.clone(),
                Known {
                    effects,
                    confirm_prompt: definition.confirm_prompt.clone(),
                    destructive: definition.destructive.unwrap_or(false),
                    pipeline: false,
                    digest,
                    // A component's journal mode is only ever the deployer's (D191, D197).
                    digest_by: (digest && prepared.manifest.plugin.kind == PluginKind::Component)
                        .then(|| prepared.report.id.clone()),
                    authority_prompt: decl.and_then(|command| command.authority_prompt.clone()),
                    expose: definition.expose.clone(),
                    task: decl.map_or(TaskMode::Never, |command| command.task),
                    person: decl.and_then(|command| command.person),
                },
            );
        }
        for pipeline in &prepared.manifest.pipelines {
            known.insert(
                pipeline.name.clone(),
                Known {
                    effects: Some(pipeline.effects.clone()),
                    confirm_prompt: None,
                    destructive: false,
                    pipeline: true,
                    digest: false,
                    digest_by: None,
                    authority_prompt: None,
                    expose: ExposeOptions::new()
                        .with_palette(false)
                        .with_mcp(pipeline.expose.mcp)
                        .with_agent(pipeline.expose.agent)
                        .with_cli(pipeline.expose.cli),
                    task: pipeline.task,
                    person: pipeline.person,
                },
            );
        }
    }
    known
}

/// A required instance's failure stops the host; an optional one is recorded and skipped.
fn fail(
    instance: &PluginInstance,
    required: bool,
    manifest: Option<Manifest>,
    error: PluginError,
) -> Result<Slot, PluginError> {
    if required {
        return Err(error);
    }
    Ok(Slot::Failed(Box::new(InstanceReport {
        id: instance.id.clone(),
        required,
        source: instance
            .source
            .clone()
            .unwrap_or_else(|| format!("compiled:{} or plugins/{}", instance.id, instance.id)),
        spaces: Vec::new(),
        manifest,
        grants: Vec::new(),
        commands: Vec::new(),
        packs: Vec::new(),
        contexts: Vec::new(),
        pipelines: Vec::new(),
        mount: None,
        status: Status::Failed(error),
    })))
}

/// The report of an instance that was prepared and then failed.
fn failed_report(
    prepared: &InstanceReport,
    manifest: Manifest,
    error: PluginError,
) -> InstanceReport {
    InstanceReport {
        id: prepared.id.clone(),
        required: prepared.required,
        source: prepared.source.clone(),
        spaces: Vec::new(),
        manifest: Some(manifest),
        grants: Vec::new(),
        commands: Vec::new(),
        packs: Vec::new(),
        contexts: Vec::new(),
        pipelines: Vec::new(),
        mount: prepared.mount.clone(),
        status: Status::Failed(error),
    }
}

/// Steps 1 and 2: resolve the source, read and validate the manifest and the instance's keys
/// against its kind. The error carries whether the manifest said this is an HTTP mount, which
/// makes the instance optional by default.
fn resolve(
    inputs: &Inputs<'_>,
    instance: &PluginInstance,
) -> Result<Resolved, (PluginError, bool)> {
    let root = inputs.workspace.root();
    let resolved = resolve_source(
        root,
        &instance.id,
        instance.source.as_deref(),
        Some(inputs.catalog.manifests()),
    )
    .map_err(|error| (error, false))?;
    let mut opened = match resolved {
        ResolvedSource::Unresolved { id } => {
            return Err((
                PluginError::not_found(&instance.id, format!("compiled:{id} cannot be resolved")),
                false,
            ));
        }
        ResolvedSource::Compiled { id, manifest } => {
            let plugin = inputs.catalog.plugins.get(&id).map(Arc::clone);
            let Some(plugin) = plugin else {
                return Err((
                    PluginError::not_found(
                        &instance.id,
                        format!("compiled:{id} is not a plugin this binary was built with"),
                    ),
                    false,
                ));
            };
            let manifest = Manifest::parse(&manifest, &format!("compiled:{id}"))
                .map_err(|error| (error, false))?;
            let files = AssetFiles::new(plugin.assets());
            manifest
                .validate_files(&files)
                .map_err(|error| (error, manifest.is_http_mount()))?;
            Resolved {
                manifest,
                files: Arc::new(files),
                compiled: Some(plugin),
                source: format!("compiled:{id}"),
                root: None,
            }
        }
        ResolvedSource::Directory { dir } => {
            let manifest = Manifest::load(&dir).map_err(|error| (error, false))?;
            let files = DirFiles::new(&dir).map_err(|error| {
                (
                    PluginError::not_found(&instance.id, error),
                    manifest.is_http_mount(),
                )
            })?;
            let relative = dir
                .strip_prefix(std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()))
                .map_or_else(
                    |_| dir.display().to_string(),
                    |path| path.display().to_string(),
                );
            Resolved {
                manifest,
                files: Arc::new(files),
                compiled: None,
                source: relative,
                root: Some(dir),
            }
        }
    };
    let http = opened.manifest.is_http_mount();
    super::doctor::fits(instance, &opened.manifest, opened.compiled.is_some())
        .map_err(|error| (error, http))?;
    super::doctor::apply_journal(instance, &mut opened.manifest);
    let unavailable = match opened.manifest.plugin.kind {
        PluginKind::Component => !cfg!(feature = "component"),
        PluginKind::Mounted => !cfg!(feature = "mounted"),
        _ => false,
    };
    if unavailable {
        return Err((
            PluginError::kind_unavailable(&instance.id, opened.manifest.plugin.kind),
            http,
        ));
    }
    Ok(opened)
}

/// Steps 3 to 7, and building every definition, without touching the registry.
fn prepare(
    inputs: &Inputs<'_>,
    instance: &PluginInstance,
    resolved: &Resolved,
    required: bool,
    taken: &BTreeMap<String, String>,
    contexts_taken: &BTreeMap<String, String>,
    shipped: &[LoadedSkill],
) -> Result<Prepared, PluginError> {
    let manifest = &resolved.manifest;
    let workspace = inputs.workspace;
    let files = resolved.files.as_ref() as &dyn PluginFiles;
    let hosted = person_page_served(workspace.config());
    // Where a person-decided command is registered for MCP: the hosted page's workspaces, and a
    // workspace whose local page is served (the Ideas host-review specification, section 6.2).
    let served = hosted || local_page_served(workspace.config());

    // 3. The instance configuration.
    let configuration = config::resolve(&instance.id, manifest, files, &instance.config)?;

    // 4. The grants.
    let spaces_enabled: Vec<SpaceId> = {
        let declared: Vec<SpaceId> = workspace
            .spaces()
            .iter()
            .map(|space| space.id.clone())
            .collect();
        instance.enabled_spaces(&declared).to_vec()
    };
    let (grants, granted) = decide_grants(instance, manifest, &spaces_enabled)?;

    // 5. The spaces.
    let declared: Vec<SpaceId> = workspace
        .spaces()
        .iter()
        .map(|space| space.id.clone())
        .collect();
    let spaces: Vec<SpaceId> = instance.enabled_spaces(&declared).to_vec();
    let mut schemas: Vec<Value> = Vec::new();
    let mut returns: Vec<Option<Value>> = Vec::new();
    for (index, command) in manifest.commands.iter().enumerate() {
        returns.push(match &command.returns {
            Some(returns) => Some(returns.load(files).map_err(|problem| {
                PluginError::manifest_invalid(
                    &manifest.file,
                    &format!("commands[{index}].returns"),
                    problem,
                )
            })?),
            None => None,
        });
        let schema = command.input_schema.load(files).map_err(|problem| {
            PluginError::manifest_invalid(
                &manifest.file,
                &format!("commands[{index}].input_schema"),
                problem,
            )
        })?;
        if !has_space_property(&schema) && !spaces.contains(workspace.default_space()) {
            return Err(PluginError::config_invalid(
                &instance.id,
                "spaces",
                format!(
                    "must include the default space `{}`: the command `{}` has no space input",
                    workspace.default_space(),
                    command.name
                ),
            ));
        }
        schemas.push(schema);
    }
    let mut pipeline_schemas: Vec<Value> = Vec::new();
    for (index, pipeline) in manifest.pipelines.iter().enumerate() {
        let schema = pipeline.input_schema.load(files).map_err(|problem| {
            PluginError::manifest_invalid(
                &manifest.file,
                &format!("pipelines[{index}].input_schema"),
                problem,
            )
        })?;
        if !has_space_property(&schema) && !spaces.contains(workspace.default_space()) {
            return Err(PluginError::config_invalid(
                &instance.id,
                "spaces",
                format!(
                    "must include the default space `{}`: the pipeline `{}` has no space input",
                    workspace.default_space(),
                    pipeline.name
                ),
            ));
        }
        pipeline_schemas.push(schema);
    }

    // 5b. The packs: the plugin's defaults and the spaces' overrides, checked now (D46) and each
    // override again on each call that reads it (D222).
    let packs = Arc::new(PackSet::load(
        &workspace.layout().spaces_dir(),
        &manifest.plugin.id,
        &manifest.packs,
        &resolved.files,
        &spaces,
    )?);
    let pack_states = packs.states(&|_| true);

    // The skills, read and checked before any plugin code runs (section 8.3).
    let skills = read_skills(instance, manifest, files)?;

    // 6 and 7 for a mounted plugin: connect, list the tools and name them.
    #[cfg(feature = "mounted")]
    if manifest.plugin.kind == PluginKind::Mounted {
        let enabled: Vec<String> = spaces
            .iter()
            .map(|space| space.as_str().to_owned())
            .collect();
        let built = mounted::build(&mounted::Request {
            instance,
            manifest,
            root: resolved.root.as_deref().unwrap_or_else(|| workspace.root()),
            workspace,
            spaces: &enabled,
            taken,
            roots: inputs.mount_roots,
        })?;
        // Pipelines and contexts are data in the manifest, so a mounted plugin may ship them; the
        // names they take must not collide with the tools just named.
        for pipeline in &manifest.pipelines {
            check_name(&pipeline.name, &instance.id, taken)?;
            if built.commands.iter().any(|(d, _)| d.name == pipeline.name) {
                return Err(PluginError::conflict(format!(
                    "plugin instance `{}` declares the pipeline `{}`, but a mounted tool already maps to that command",
                    instance.id, pipeline.name
                )));
            }
        }
        check_context_names(instance, manifest, contexts_taken)?;
        let skills = check_skill_names(instance, skills, shipped)?;
        let suggestions = built
            .report
            .tools
            .iter()
            .filter(|tool| tool.first_class)
            .map(|tool| tool.command.clone())
            .collect();
        return Ok(Prepared {
            report: InstanceReport {
                id: instance.id.clone(),
                required,
                source: resolved.source.clone(),
                spaces: enabled.clone(),
                manifest: Some(manifest.clone()),
                grants,
                commands: built
                    .report
                    .tools
                    .iter()
                    .map(|tool| tool.command.clone())
                    .collect(),
                packs: pack_states,
                contexts: manifest.contexts.iter().map(|c| c.name.clone()).collect(),
                pipelines: Vec::new(),
                mount: Some(built.report),
                status: Status::Loaded,
            },
            manifest: manifest.clone(),
            commands: built.commands,
            advertised: built.advertised,
            gate: built.gate,
            pipeline_schemas,
            contexts: context_configs(manifest),
            suggestions,
            spaces: enabled,
            skills,
            pack_check: None,
            live_packs: LivePacks(Arc::clone(&packs)),
            config_check: None,
            sweeper: None,
        });
    }

    // 6. Prepare the kind: a compiled plugin builds its handlers; a pack plugin has no code.
    let memory_writer = granted.contains("memory_write");
    let lane_writer = !manifest.records.is_empty();
    let store_writer = crate::store::STORE_GRANTS
        .iter()
        .any(|grant| grant.ends_with("_write") && granted.contains(*grant));
    let services = Services::new(Shared {
        instance: instance.id.clone(),
        granted,
        config: configuration,
        spaces: spaces.clone(),
        packs: Arc::clone(&packs),
        workspace: Arc::clone(workspace),
        projector: Arc::clone(inputs.projector),
        stores: Arc::clone(inputs.stores),
        allow: instance.allow.clone(),
        commands: manifest
            .commands
            .iter()
            .map(|command| {
                (
                    command.name.clone(),
                    CommandPolicy {
                        store_write: command.effects.contains(&Effect::StoreWrite),
                        cli_only: command.expose.cli
                            && !mcp_registered(command, served)
                            && !command.expose.agent,
                        require_human: command.require_human,
                        person: command.person.unwrap_or_default(),
                    },
                )
            })
            .collect(),
        ledger: Arc::clone(inputs.ledger),
        attestations: Arc::clone(inputs.attestations),
        memory_policy: instance.memory_write.clone(),
        prompts: Arc::clone(inputs.prompts),
        records: manifest
            .records
            .iter()
            .map(|decl| (decl.kind.clone(), decl.clone()))
            .collect(),
        records_default_access: instance.records_default_access,
        records_writers: instance.records_writers.clone(),
        meaning: Arc::clone(inputs.meaning),
    });
    let pack_check = resolved.compiled.as_ref().map(|plugin| {
        PackCheckSource::new(
            instance.id.clone(),
            required,
            LivePacks(Arc::clone(&packs)),
            Arc::clone(plugin),
            services.clone(),
        )
    });
    let config_check = resolved.compiled.as_ref().map(|plugin| ConfigCheck {
        instance: instance.id.clone(),
        required,
        plugin: Arc::clone(plugin),
        services: services.clone(),
        in_flight: Arc::new(tokio::sync::Mutex::new(())),
        space: (!spaces_enabled.contains(workspace.default_space()))
            .then(|| spaces_enabled.first())
            .flatten()
            .map(|space| space.as_str().to_owned()),
    });
    let names: Vec<String> = manifest.commands.iter().map(|c| c.name.clone()).collect();
    let who = (instance.id.as_str(), manifest.plugin.id.as_str());
    let sweeper =
        super::ErasureSweeper::of(who, resolved.compiled.as_ref(), &services, &spaces, &names);
    let implementations = match &resolved.compiled {
        Some(plugin) => plugin.commands(services)?,
        #[cfg(feature = "component")]
        None if manifest.plugin.kind == PluginKind::Component => {
            let runtime =
                ComponentRuntime::load(&instance.id, manifest, files, &services, &instance.limits)?;
            manifest
                .commands
                .iter()
                .zip(&schemas)
                .map(|(command, schema)| runtime.command(&command.name, has_space_property(schema)))
                .collect()
        }
        None => Vec::new(),
    };

    // 7. Every name the instance would add, against every name already taken.
    for command in &manifest.commands {
        check_name(&command.name, &instance.id, taken)?;
    }
    for pipeline in &manifest.pipelines {
        check_name(&pipeline.name, &instance.id, taken)?;
    }
    check_context_names(instance, manifest, contexts_taken)?;

    let skills = check_skill_names(instance, skills, shipped)?;

    // 8 (prepared). The definitions; registration itself is the caller's.
    let definitions = definitions(
        &instance.id,
        manifest,
        &schemas,
        returns,
        implementations,
        Registration {
            served,
            hosted,
            local_marks: local_page_served(workspace.config())
                .then(|| Arc::clone(inputs.local_marks)),
            gate: (manifest.plugin.kind == PluginKind::Compiled)
                .then(|| Arc::clone(workspace.compiled_gate())),
        },
    )?;
    let space_names: Vec<String> = spaces
        .iter()
        .map(|space| space.as_str().to_owned())
        .collect();
    let gate = manifest
        .commands
        .iter()
        .zip(&schemas)
        .map(|(command, schema)| {
            (command.name.clone(), {
                let mut entry = gate_entry(
                    &instance.id,
                    manifest.plugin.kind,
                    &space_names,
                    schema,
                    false,
                    command.require_human,
                );
                entry.memory_writer = memory_writer;
                entry.lane_writer = lane_writer;
                entry.mutation = command.mutation();
                entry.store_writer = store_writer;
                entry.person = command.person;
                entry.preview = command.confirm_preview.clone();
                entry.shown = command
                    .journal
                    .as_ref()
                    .map(|journal| journal.show.clone())
                    .unwrap_or_default();
                entry.digest = command
                    .journal
                    .as_ref()
                    .filter(|journal| journal.mode == JournalMode::Digest)
                    .map(|journal| journal.keep.clone());
                entry.authority_prompt = command.authority_prompt.clone();
                entry
            })
        })
        .collect();
    let contexts = context_configs(manifest);
    let suggestions = manifest
        .commands
        .iter()
        .filter(|command| command.first_class && mcp_registered(command, served))
        .map(|command| command.name.clone())
        .collect();
    Ok(Prepared {
        report: InstanceReport {
            id: instance.id.clone(),
            required,
            source: resolved.source.clone(),
            spaces: space_names.clone(),
            manifest: Some(manifest.clone()),
            grants,
            commands: manifest.commands.iter().map(|c| c.name.clone()).collect(),
            packs: pack_states,
            contexts: manifest.contexts.iter().map(|c| c.name.clone()).collect(),
            pipelines: Vec::new(),
            mount: None,
            status: Status::Loaded,
        },
        manifest: manifest.clone(),
        commands: definitions,
        advertised: BTreeMap::new(),
        gate,
        pipeline_schemas,
        contexts,
        suggestions,
        spaces: space_names,
        skills,
        pack_check,
        live_packs: LivePacks(packs),
        config_check,
        sweeper,
    })
}

/// A context the instance declares must not already be taken by another instance.
fn check_context_names(
    instance: &PluginInstance,
    manifest: &Manifest,
    contexts_taken: &BTreeMap<String, String>,
) -> Result<(), PluginError> {
    for context in &manifest.contexts {
        if let Some(owner) = contexts_taken.get(&context.name) {
            return Err(PluginError::conflict(format!(
                "plugin instance `{}` declares the context `{}`, but it is already taken by {owner}",
                instance.id, context.name
            )));
        }
    }
    Ok(())
}

/// The AFD contexts a manifest contributes.
fn context_configs(manifest: &Manifest) -> Vec<ContextConfig> {
    manifest
        .contexts
        .iter()
        .map(|context| {
            let mut config = ContextConfig::new(&context.name)
                .with_description(&context.description)
                .with_priority(context.priority);
            if !context.triggers.is_empty() {
                config = config.with_triggers(context.triggers.clone());
            }
            config
        })
        .collect()
}

/// Read and validate every skill the manifest declares (`SKILL_INVALID`).
fn read_skills(
    instance: &PluginInstance,
    manifest: &Manifest,
    files: &dyn PluginFiles,
) -> Result<Vec<LoadedSkill>, PluginError> {
    manifest
        .skills
        .iter()
        .map(|decl| {
            let (loaded, entry) = read_skill(files, &decl.name, &decl.path)
                .map_err(|problem| PluginError::skill_invalid(&decl.path, problem))?;
            Ok(LoadedSkill {
                name: decl.name.clone(),
                instance: instance.id.clone(),
                plugin: manifest.plugin.id.clone(),
                version: manifest.plugin.version.clone(),
                files: loaded,
                entry,
            })
        })
        .collect()
}

/// Step 7 for skills. A name is served once: a second instance of one plugin shipping the same
/// bytes adds nothing, and any other repeat of a name is a conflict naming both owners.
fn check_skill_names(
    instance: &PluginInstance,
    skills: Vec<LoadedSkill>,
    shipped: &[LoadedSkill],
) -> Result<Vec<LoadedSkill>, PluginError> {
    let mut added = Vec::new();
    for skill in skills {
        match shipped.iter().find(|other| other.name == skill.name) {
            None => added.push(skill),
            Some(other) if other.plugin == skill.plugin && other.same_content(&skill) => {}
            Some(other) => {
                return Err(PluginError::conflict(format!(
                    "plugin instance `{}` ships the skill `{}`, but plugin instance `{}` already ships a skill of that name{}",
                    instance.id,
                    skill.name,
                    other.instance,
                    if other.plugin == skill.plugin {
                        " with other content"
                    } else {
                        ""
                    },
                )));
            }
        }
    }
    Ok(added)
}

/// Step 4 (section 7.2): each declared grant is granted, withheld, or fails the load.
///
/// A store grant is refused to a component (no world 1.x has an import for it yet; D189)
/// and when the build links no store backend. A write grant needs `allow` entries in `umbel.toml`
/// naming only spaces the instance is enabled for (D42, specification section 3.3, rule 1).
fn decide_grants(
    instance: &PluginInstance,
    manifest: &Manifest,
    spaces: &[SpaceId],
) -> Result<(Vec<GrantReport>, BTreeSet<String>), PluginError> {
    let mut reports = Vec::new();
    let mut granted = BTreeSet::new();
    for grant in &manifest.grants {
        let name = grant.name.as_str();
        let mut report = GrantReport {
            name: grant.name.clone(),
            required: grant.required,
            reason: grant.reason.clone(),
            granted: false,
            withheld: None,
        };
        let unavailable = if let Some(problem) = super::unavailable_grant(name) {
            Some(problem)
        } else if crate::store::STORE_GRANTS.contains(&name)
            && manifest.plugin.kind != PluginKind::Compiled
        {
            Some(format!(
                "is held by compiled plugins only in protocol 1; no WIT world yet gives a component store imports (a later minor version of world 1 may), and a {} plugin never does",
                manifest.plugin.kind.as_str()
            ))
        } else if crate::store::STORE_GRANTS.contains(&name) && !crate::store::AVAILABLE {
            Some("needs a host built with the `store-embedded` feature".to_owned())
        } else {
            None
        };
        if let Some(problem) = unavailable {
            let error = PluginError::grant_unavailable(&instance.id, name, &problem);
            if grant.required {
                return Err(error);
            }
            report.withheld = Some(format!("unavailable: {problem}"));
        } else if instance.deny.iter().any(|denied| denied == name) {
            if grant.required {
                return Err(PluginError::grant_denied(&instance.id, name));
            }
            report.withheld = Some("denied by plugins.<id>.deny".to_owned());
        } else if needs_allow(name, ALLOW_REQUIRED) {
            // Enabling an instance is not consent to a grant that writes: the instance must list
            // what it allows, and only in spaces it is enabled for.
            let entries = instance.allow.get(name).map_or(&[][..], Vec::as_slice);
            let outside = entries.iter().find(|entry| {
                let space = entry.split('/').next().unwrap_or(entry);
                space != "*" && !spaces.iter().any(|enabled| enabled.as_str() == space)
            });
            let withheld = if entries.is_empty() {
                Some(format!(
                    "needs an allow list: add [plugins.{}.grants.{name}] allow = [...] to umbel.toml",
                    instance.id
                ))
            } else {
                outside.map(|entry| {
                    format!(
                        "its allow entry `{entry}` names a space the instance is not enabled for"
                    )
                })
            };
            if let Some(why) = withheld {
                if grant.required {
                    return Err(PluginError::grant_denied_because(&instance.id, name, &why));
                }
                report.withheld = Some(why);
            } else {
                report.granted = true;
                granted.insert(name.to_owned());
            }
        } else {
            report.granted = true;
            granted.insert(name.to_owned());
        }
        reports.push(report);
    }
    Ok((reports, granted))
}

/// Step 7 for one name.
pub(super) fn check_name(
    name: &str,
    instance: &str,
    taken: &BTreeMap<String, String>,
) -> Result<(), PluginError> {
    let first = name.split('-').next().unwrap_or(name);
    let collision = if let Some(owner) = taken.get(name) {
        Some(format!("it is already taken by {owner}"))
    } else if is_afd_builtin_name(name) {
        Some("it is one of AFD's built-in command names".to_owned())
    } else if HOST_DOMAINS.contains(&first) {
        Some(format!("`{first}` is a host domain"))
    } else if crate::RESERVED_VERBS.contains(&first) {
        Some(format!("`{first}` is a reserved CLI verb"))
    } else {
        None
    };
    match collision {
        Some(why) => Err(PluginError::conflict(format!(
            "plugin instance `{instance}` declares the command `{name}`, but {why}"
        ))),
        None => Ok(()),
    }
}

/// How the definitions of one instance are registered: where a person-decided command is
/// registered for MCP (`served`), where it is host-verified (`hosted`, the hosted page's
/// workspaces), and the local arm's marks where the local page is served.
struct Registration {
    served: bool,
    hosted: bool,
    local_marks: Option<Arc<crate::person::LocalMarks>>,
    gate: Option<Arc<super::CompiledGate>>,
}

/// The key of a plugin tool's origin in the tool's `_meta` (section 8.1).
pub const ORIGIN_KEY: &str = "dev.umbel/origin";

/// `{ plugin, kind, version, effects }`: where a plugin tool comes from. The host sets it from
/// the manifest; a plugin's own finished definition cannot keep a value of its own for the key.
fn origin(instance: &str, manifest: &Manifest, command: &CommandDecl) -> Value {
    serde_json::json!({
        "plugin": instance,
        "kind": manifest.plugin.kind.as_str(),
        "version": manifest.plugin.version,
        "effects": command.effects.iter().map(|effect| effect.as_str()).collect::<Vec<_>>(),
    })
}

/// Whether a workspace serves its person page, so that a command a person decides over MCP is
/// registered for MCP (phase 5 section 7.1), with `auth.filter_tools_by_scope`, the only setting
/// under which AFD asks Umbel's resolver whether such a command exists for a caller (so a caller
/// whose namespace serves no verified commands gets an unknown name): mode `oauth`, beside the MCP
/// path; or mode `gateway` with `[http.person]`, on the page's own listener, which browsers reach
/// directly and never through the gateway (the owner's decision of 2026-11-09, step 5b). Mode
/// `gateway` without it serves no person page: the gateway would stand between the person and the
/// page (step 5's review).
pub(crate) fn person_page_served(config: &crate::workspace::Config) -> bool {
    use crate::workspace::AuthMode;
    config.auth.filter_tools_by_scope
        && match config.auth.mode {
            AuthMode::Oauth => true,
            AuthMode::Gateway => config.http.person.is_some(),
            AuthMode::None => false,
        }
}

/// Whether a workspace serves the local person page (the Ideas host-review specification,
/// section 6.2): mode `none` with `person.local.enabled`, which configuration admits only in a
/// build with the `auth` feature. Its page is `umbel person page-serve`'s, on a loopback address.
pub(crate) fn local_page_served(config: &crate::workspace::Config) -> bool {
    config.auth.mode == crate::workspace::AuthMode::None && config.person.local.enabled
}

/// Whether a person-decided command is registered for MCP in the workspace: where the hosted
/// page is served ([`person_page_served`]) or the local page is ([`local_page_served`]).
pub(crate) fn person_mcp_served(config: &crate::workspace::Config) -> bool {
    person_page_served(config) || local_page_served(config)
}

/// Whether the command is registered for MCP: as [`CommandDecl::mcp_exposed`] says, and, where
/// a person page is served ([`person_mcp_served`], `served`), a `require-human` command whose
/// `person` names `mcp` and which declares `expose.mcp` (phase 5 section 7.1). On the hosted page
/// such a command is host-verified ([`definitions`]), and the scope resolver lists and serves it
/// only to callers whose namespace serves verified commands; on the local page it is not, and the
/// plugin gate's local arm decides it (the Ideas host-review specification, section 6.2);
/// elsewhere it stays off MCP, as in phases 2 to 4.
pub(crate) fn mcp_registered(command: &CommandDecl, served: bool) -> bool {
    command.mcp_exposed() || (served && person_mcp(command) && command.expose.mcp)
}

/// Whether the command's `person` names MCP.
fn person_mcp(command: &CommandDecl) -> bool {
    command.require_human && command.person.is_some_and(|person| person.mcp.is_some())
}

/// The command's exposure as registered ([`mcp_registered`]).
fn expose(command: &CommandDecl, hosted: bool) -> ExposeOptions {
    ExposeOptions::new()
        .with_palette(command.expose.palette)
        .with_mcp(mcp_registered(command, hosted))
        .with_agent(command.expose.agent)
        .with_cli(command.expose.cli)
}

fn returns_schema(value: Value) -> JsonSchema {
    serde_json::from_value::<JsonSchema>(value).unwrap_or_else(|_| JsonSchema {
        schema_type: Some(JsonSchemaType::Object),
        ..JsonSchema::default()
    })
}

/// Match each manifest command with the plugin's implementation of it and build the definition
/// the registry gets (specification section 6.1).
fn definitions(
    instance: &str,
    manifest: &Manifest,
    schemas: &[Value],
    returns: Vec<Option<Value>>,
    implementations: Vec<PluginCommand>,
    registration: Registration,
) -> Result<Vec<(CommandDefinition, Value)>, PluginError> {
    let Registration {
        served,
        hosted,
        local_marks,
        gate,
    } = registration;
    let bad =
        |key: String, problem: String| PluginError::manifest_invalid(&manifest.file, &key, problem);
    let mut remaining: Vec<Option<PluginCommand>> = implementations.into_iter().map(Some).collect();
    for implementation in remaining.iter().flatten() {
        if !manifest
            .commands
            .iter()
            .any(|command| command.name == implementation.name())
        {
            return Err(bad(
                "commands".to_owned(),
                format!(
                    "the plugin implements `{}`, which the manifest does not declare",
                    implementation.name()
                ),
            ));
        }
    }
    let mut built = Vec::new();
    for (index, ((command, schema), returns)) in manifest
        .commands
        .iter()
        .zip(schemas)
        .zip(returns)
        .enumerate()
    {
        let key = format!("commands[{index}]");
        let slot = remaining
            .iter_mut()
            .find(|slot| slot.as_ref().is_some_and(|c| c.name() == command.name))
            .and_then(Option::take);
        let Some(implementation) = slot else {
            return Err(bad(
                key,
                format!("`{}` has no implementation in the plugin", command.name),
            ));
        };
        let definition = match implementation {
            PluginCommand::Handler { handler, .. } => {
                let mut definition = CommandDefinition::new(
                    &command.name,
                    &command.description,
                    vec![],
                    super::compiled::Marked {
                        handler: gated(gate.as_ref(), instance, &command.name, handler),
                        name: command.name.clone(),
                        local_marks: local_marks.clone().filter(|_| person_mcp(command)),
                    },
                );
                if let Some(category) = &command.category {
                    definition = definition.with_category(category);
                }
                if !command.tags.is_empty() {
                    definition = definition.with_tags(command.tags.clone());
                }
                if let Some(version) = &command.version {
                    definition = definition.with_version(version);
                }
                if !command.contexts.is_empty() {
                    definition = definition.with_contexts(command.contexts.clone());
                }
                if let Some(prompt) = &command.confirm_prompt {
                    definition = definition.with_confirm_prompt(prompt);
                }
                if command.destructive {
                    definition = definition.with_destructive(true);
                }
                if let Some(policy) = command.approval.policy() {
                    definition = definition.with_approval(policy);
                }
                if let Some(time) = &command.execution_time
                    && let Ok(time) =
                        serde_json::from_value::<ExecutionTime>(Value::String(time.clone()))
                {
                    definition = definition.with_execution_time(time);
                }
                if !command.examples.is_empty() {
                    definition = definition.with_examples(
                        command
                            .examples
                            .iter()
                            .map(|(title, input)| CommandExample::new(title, input.clone()))
                            .collect(),
                    );
                }
                if let Some(returns) = returns {
                    definition = definition.with_returns(returns_schema(returns));
                }
                definition = definition.with_mutation(command.mutation());
                definition
            }
            PluginCommand::Definition {
                definition,
                schema: given,
            } => {
                if let Some(problem) = mismatch(command, &definition, &given, schema) {
                    return Err(bad(key, problem));
                }
                let mut definition = definition
                    .map_handler(|handler| gated(gate.as_ref(), instance, &command.name, handler));
                // Enforce the host's canonical policy for `non-human` (D202), so no plugin
                // closure can bypass approval based on input values or hidden state.
                if let Some(policy) = command.approval.policy() {
                    definition = definition.with_approval(policy);
                }
                definition = definition.with_mutation(command.mutation());
                definition
            }
        };
        let mut definition = definition
            .with_expose(expose(command, served))
            .with_tool_meta(ORIGIN_KEY, origin(instance, manifest, command));
        // A command a person decides over MCP is confirmed by the host alone (step 1's
        // amendment): AFD never sends it a form nor takes an acknowledgement, whatever
        // `mcp.confirmations` says, and only Umbel's relay can confirm it. On the local page it
        // has no confirmation mode: AFD's own confirmation is all AFD adds, and the plugin gate's
        // local arm decides it (the Ideas host-review specification, section 6.2).
        if person_mcp(command) && (hosted || !served) {
            definition =
                definition.with_confirmation_mode(afd::CommandConfirmationMode::HostVerified);
        }
        // `task` (manifest version 5, section 12.2), with step 1's refusals applied at parse: AFD
        // runs the command as a task only for a request that declares the extension, from a
        // caller the server can tell apart (step 8).
        // The manifest decides, whatever a compiled plugin's own definition said.
        definition = definition.with_task(command.task.support());
        // The budget the manifest declares (version 2; a component's must export world 1.1.0,
        // checked at load): AFD checks it in
        // the innermost link of the middleware chain and the handler fits its result to it.
        if let Some(budget) = command.output_budget {
            definition = definition.with_output_budget(budget.default_bytes, budget.max_bytes);
        }
        built.push((definition, schema.clone()));
    }
    Ok(built)
}

/// How a finished definition differs from its manifest entry, if it does.
fn mismatch(
    command: &CommandDecl,
    definition: &CommandDefinition,
    given: &Value,
    declared: &Value,
) -> Option<String> {
    let name = &command.name;
    if definition.description != command.description {
        return Some(format!(
            "`{name}`: the definition's description differs from the manifest's"
        ));
    }
    if given != declared {
        return Some(format!(
            "`{name}`: the definition's input schema differs from the manifest's"
        ));
    }
    if definition.is_mutation() != command.mutation() {
        return Some(format!(
            "`{name}`: the definition's `mutation` ({}) disagrees with the manifest's effects",
            definition.is_mutation()
        ));
    }
    if definition.confirm_prompt != command.confirm_prompt {
        return Some(format!(
            "`{name}`: the definition's confirm_prompt differs from the manifest's"
        ));
    }
    if !approval_matches(command.approval, definition.approval.as_ref()) {
        return Some(format!(
            "`{name}`: the definition's approval differs from the manifest's"
        ));
    }
    let contexts = definition.contexts.clone().unwrap_or_default();
    if contexts != command.contexts {
        return Some(format!(
            "`{name}`: the definition's contexts differ from the manifest's"
        ));
    }
    None
}

/// Whether `actual` equals the manifest's `declared` approval policy (D202).
///
/// For `non-human`, `actual` must be a synchronous conditional policy that returns `NotRequired`
/// for `ActorKind::Human` and `Required` for every other [`afd::ActorKind`] (including an agent
/// acting `on_behalf_of` a human) and for an absent actor. A policy that yields `Pending` or
/// panics during probing is refused.
fn approval_matches(
    declared: super::manifest::ApprovalDecl,
    actual: Option<&ApprovalPolicy>,
) -> bool {
    use super::manifest::ApprovalDecl;
    match declared {
        ApprovalDecl::None => matches!(actual, None | Some(ApprovalPolicy::NotRequired)),
        ApprovalDecl::Required => matches!(actual, Some(ApprovalPolicy::Required)),
        ApprovalDecl::NonHuman => {
            let Some(policy @ ApprovalPolicy::Conditional(_)) = actual else {
                return false;
            };
            let input = Value::Object(serde_json::Map::new());
            let probe = |actor: Option<afd::Actor>, expected: afd::ApprovalDecision| -> bool {
                let mut context = CommandContext::new();
                context.actor = actor;
                let decision = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let mut future = Box::pin(policy.decide(&input, &context));
                    let waker = std::task::Waker::noop();
                    let mut cx = std::task::Context::from_waker(waker);
                    match future.as_mut().poll(&mut cx) {
                        std::task::Poll::Ready(decision) => Some(decision),
                        std::task::Poll::Pending => None,
                    }
                }));
                matches!(decision, Ok(Some(actual)) if actual == expected)
            };
            afd::ACTOR_KINDS.into_iter().all(|kind| {
                let expected = if kind == afd::ActorKind::Human {
                    afd::ApprovalDecision::NotRequired
                } else {
                    afd::ApprovalDecision::Required
                };
                probe(Some(afd::Actor::new(kind).with_id("probe")), expected)
            }) && probe(
                Some(
                    afd::Actor::new(afd::ActorKind::Agent)
                        .with_id("probe")
                        .with_on_behalf_of("human"),
                ),
                afd::ApprovalDecision::Required,
            ) && probe(None, afd::ApprovalDecision::Required)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::ConfigFile;
    use std::path::Path;

    fn instance(extra: &str) -> PluginInstance {
        let text = format!(
            "config_version = 3\n[spaces.main]\n[plugins]\nenabled = [\"notes\"]\n[plugins.notes]\nsource = \"plugins/notes\"\n{extra}"
        );
        ConfigFile::parse(&text)
            .and_then(|file| file.into_config(Path::new("/w")))
            .expect("a valid configuration")
            .plugins
            .instances
            .remove(0)
    }

    fn manifest(kind: &str, grant: &str, required: bool) -> Manifest {
        let component = if kind == "component" {
            "\n[component]\npath = \"x.wasm\"\n"
        } else {
            ""
        };
        let text = format!(
            "manifest_version = 2\nprotocol = 1\n[plugin]\nid = \"notes\"\ntitle = \"Notes\"\nversion = \"0.1.0\"\ndescription = \"d\"\nkind = \"{kind}\"\ndomains = [\"notes\"]\n{component}\n[[grants]]\nname = \"{grant}\"\nrequired = {required}\nreason = \"Needed.\"\n\n[[commands]]\nname = \"notes-find\"\ndescription = \"Find.\"\neffects = [\"inspect\"]\ninput_schema = {{ type = \"object\" }}\n"
        );
        Manifest::parse(&text, "notes").expect("a valid manifest")
    }

    fn spaces() -> Vec<SpaceId> {
        vec![SpaceId::parse("main").unwrap()]
    }

    #[test]
    fn a_component_holds_no_store_grant_in_protocol_1() {
        for grant in [
            "documents",
            "index",
            "graph",
            "records",
            "content",
            "documents_write",
        ] {
            let error = decide_grants(
                &instance(""),
                &manifest("component", grant, true),
                &spaces(),
            )
            .expect_err(grant);
            assert_eq!(error.code(), "PLUGIN_GRANT_UNAVAILABLE", "{grant}");
            assert!(
                error.message().contains("a later minor version of world 1")
                    && !error.message().contains("1.1.0"),
                "{error}"
            );
        }
        // Optional: withheld, not a failure; and the older grants are untouched.
        let (reports, granted) = decide_grants(
            &instance(""),
            &manifest("component", "documents", false),
            &spaces(),
        )
        .unwrap();
        assert!(!reports[0].granted && reports[0].withheld.is_some());
        assert!(granted.is_empty());
        let (_, granted) = decide_grants(
            &instance(""),
            &manifest("component", "clock", true),
            &spaces(),
        )
        .unwrap();
        assert!(granted.contains("clock"));
    }

    #[test]
    fn a_compiled_plugin_gets_read_grants_and_write_grants_with_an_allow_list() {
        let (_, granted) = decide_grants(
            &instance(""),
            &manifest("compiled", "documents", true),
            &spaces(),
        )
        .unwrap();
        assert!(granted.contains("documents"));
        let error = decide_grants(
            &instance(""),
            &manifest("compiled", "documents_write", true),
            &spaces(),
        )
        .unwrap_err();
        assert_eq!(error.code(), "PLUGIN_GRANT_DENIED");
        let allowed = instance("[plugins.notes.grants.documents_write]\nallow = [\"main/*\"]\n");
        let (_, granted) = decide_grants(
            &allowed,
            &manifest("compiled", "documents_write", true),
            &spaces(),
        )
        .unwrap();
        assert!(granted.contains("documents_write"));
        // `deny` still wins over an allow list.
        let denied = instance(
            "deny = [\"documents_write\"]\n[plugins.notes.grants.documents_write]\nallow = [\"main/*\"]\n",
        );
        let error = decide_grants(
            &denied,
            &manifest("compiled", "documents_write", true),
            &spaces(),
        )
        .unwrap_err();
        assert_eq!(error.code(), "PLUGIN_GRANT_DENIED");
    }
}
