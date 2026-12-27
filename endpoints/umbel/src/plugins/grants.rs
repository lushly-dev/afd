//! The host services and their gates (specification section 7).
//!
//! [`Services`] is what a compiled plugin is handed at `seal`: the grants its instance holds,
//! and nothing else. Per call, [`Services::call`] makes a [`CallServices`], which reads time and
//! randomness from the command context, packs for the call's space, and events under the
//! caller's principal. A grant that was not declared, or was denied, answers
//! [`ServiceError::NotGranted`].
//!
//! The gates are API discipline and a declaration to the deployer, **not a sandbox**: a compiled
//! plugin is Rust code with the host's privileges (owner decision 1 of 2026-11-01).

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use afd::CommandContext;
use serde_json::Value;
use umbel_sdk::{
    ClockServices, ConfigServices, DeriveServices, DocumentServices, DocumentWriteServices,
    EventServices, GraphServices, GraphWriteServices, HostError as ServiceError, IndexServices,
    IndexWriteServices, Level, LogServices, MaintenanceServices, MemoryServices,
    MemoryWriteServices, PackServices, PipelineAttestation, RandomServices, ReaderServices,
    RecordServices, RecordWriteServices,
};

use std::collections::BTreeMap;

use super::attestation::PipelineAttestations;
use super::files::lexical_problem;
use super::ledger::Ledger;
use super::packs::{PackCopy, PackSet};
use crate::events::Projector;
use crate::store::Hub;
use crate::workspace::{SpaceId, Workspace};
use umbel_sdk::{CollectionMeta, Reader};
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
use umbel_store::memory;
use umbel_store::{
    Change, ChunkHit, Direction, DocMeta, Document, DocumentWrite, Edge, EdgeKey, Envelope, Expect,
    GraphBatch, IndexChunk, IndexQuery, IndexWriterSession, ListQuery, Node, Page, Record,
    RecordMeta, Rev, Subgraph,
};

/// The most pack bytes one call may read (specification section 6.2).
pub const MAX_PACK_READ_BYTES: u64 = 16 * 1024 * 1024;
/// The most log bytes one call may write; further lines are dropped.
pub const MAX_LOG_BYTES: usize = 64 * 1024;
/// The most events one `events` read returns.
const MAX_EVENTS: u32 = 1000;

/// Grants whose use writes, reaches the network or reads secrets. Enabling an instance is not
/// consent to them: the instance must list what it allows, under
/// `[plugins.<id>.grants.<grant>] allow = [...]` (D42, phase 2 specification section 3.3, rule
/// 1). `http` and `secrets` will join them; they are refused as unavailable before this rule
/// applies.
pub(crate) const ALLOW_REQUIRED: &[&str] = super::ALLOW_REQUIRED_GRANTS;

/// Whether `grant` needs a per-instance `allow` list that enabling does not supply.
pub(crate) fn needs_allow(grant: &str, required: &[&str]) -> bool {
    required.contains(&grant)
}

/// What the manifest says about one command that the store services need to know.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CommandPolicy {
    /// The command has the `store-write` effect: it may use derivation reads.
    pub(crate) store_write: bool,
    /// The command is exposed to the CLI alone: it may use `as_reader`.
    pub(crate) cli_only: bool,
    /// `confirm = "require-human"`: the plugin gate ran its person gate before the handler, so
    /// a call of this command can carry that gate's proof (the records host specification,
    /// section 6.1).
    pub(crate) require_human: bool,
    /// The least person assurance per surface the command's manifest names; the default, the
    /// terminal at the CLI and nothing over MCP, for a command that names none.
    pub(crate) person: super::PersonDecl,
}

pub(crate) struct Shared {
    pub(crate) instance: String,
    pub(crate) granted: BTreeSet<String>,
    pub(crate) config: Value,
    /// The spaces the instance is enabled for.
    pub(crate) spaces: Vec<SpaceId>,
    /// The plugin's packs; each space's override is found on each call that reads it (D46, D222).
    pub(crate) packs: Arc<PackSet>,
    pub(crate) workspace: Arc<Workspace>,
    pub(crate) projector: Arc<Projector>,
    /// The stores of the workspace's spaces.
    pub(crate) stores: Hub,
    /// `[plugins.<id>.grants.<grant>] allow`: what each write grant may reach.
    pub(crate) allow: BTreeMap<String, Vec<String>>,
    /// The instance's commands by name.
    pub(crate) commands: BTreeMap<String, CommandPolicy>,
    /// What calls did to the stores, for the plugin gate.
    pub(crate) ledger: Arc<Ledger>,
    /// The pipeline steps in flight, by their trace id (phase 4 section 10.1).
    pub(crate) attestations: Arc<PipelineAttestations>,
    /// `[plugins.<id>.grants.memory_write]`'s sharing policy (phase 3 section 3.2).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) memory_policy: Option<crate::workspace::MemoryWritePolicy>,
    /// The commands' terminal prompts and pipeline steps, set once every instance is loaded
    /// (phase 3 section 3.3).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) prompts: Arc<std::sync::OnceLock<crate::authority::Prompts>>,
    /// The record kinds the instance's manifest declares, by kind (the records host
    /// specification, section 2): a put of one writes its lane rows, and only these are read
    /// through the lane's services.
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) records: BTreeMap<String, umbel_store::lane::RecordDecl>,
    /// `[plugins.<id>.grants.records_write] default_access`: the access set the host gives a
    /// new record of a declared kind (section 4.2).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) records_default_access: crate::workspace::DefaultAccess,
    /// `[plugins.<id>.grants.records_write] writers` (Ideas I1-1b): who may write records
    /// under this instance's `records_write` grant.
    pub(crate) records_writers: crate::workspace::RecordsWriters,
    /// Loaded embedding models and per-kind eval gate states (sections 9 and 10).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) meaning: Arc<crate::meaning::MeaningHub>,
}

/// The host services granted to one plugin instance. Cheap to clone.
#[derive(Clone)]
pub struct Services {
    shared: Arc<Shared>,
}

impl Services {
    pub(crate) fn new(shared: Shared) -> Self {
        Self {
            shared: Arc::new(shared),
        }
    }

    /// The instance id: what logs and errors call this plugin.
    pub fn instance(&self) -> &str {
        &self.shared.instance
    }

    /// Whether the grant `name` is held: declared by the manifest and not denied.
    pub fn is_granted(&self, name: &str) -> bool {
        self.shared.granted.contains(name)
    }

    /// The grants held, in name order.
    pub fn granted(&self) -> impl Iterator<Item = &str> {
        self.shared.granted.iter().map(String::as_str)
    }

    /// Grant `config`: the instance's configuration, validated, defaults applied.
    ///
    /// # Errors
    /// [`ServiceError::NotGranted`].
    pub fn config(&self) -> Result<Value, ServiceError> {
        self.require("config")?;
        Ok(self.shared.config.clone())
    }

    /// The services of one call, to use in a handler. `input` and `context` are the ones the
    /// handler was called with: the call's space is the input's `space`, else the default
    /// space, which is what the host resolved before the handler ran; its spaces are the
    /// input's `spaces` when it has them.
    ///
    /// The command is not known here, so derivation reads and `as_reader` are refused, and the
    /// call carries no proof that a person decided it: a decision on standing and a mark are
    /// refused (the records host specification, section 6.1). A handler that needs them calls
    /// [`Services::call_command`].
    pub fn call(&self, input: &Value, context: &CommandContext) -> CallServices {
        self.build(None, input, context)
    }

    /// As [`Services::call`] for the manifest command `command`, whose effects and exposure
    /// decide whether derivation reads and `as_reader` are available.
    pub fn call_command(
        &self,
        command: &str,
        input: &Value,
        context: &CommandContext,
    ) -> CallServices {
        self.build(Some(command), input, context)
    }

    fn build(
        &self,
        command: Option<&str>,
        input: &Value,
        context: &CommandContext,
    ) -> CallServices {
        let workspace = &self.shared.workspace;
        let space = workspace
            .resolve_space(input, context)
            .unwrap_or_else(|_| workspace.default_space().clone());
        let spaces = workspace
            .resolve_spaces(input, context)
            .unwrap_or_else(|_| vec![space.clone()]);
        let person_decision = command.and_then(|command| {
            let person = self.shared.commands.get(command)?;
            if !person.require_human {
                return None;
            }
            let person = person.person;
            crate::person::attested(workspace.config(), command, input, context).filter(|decided| {
                match decided.surface.as_str() {
                    "mcp" => person.mcp == Some(crate::plugins::Assurance::Verified),
                    "cli" => person.cli == crate::plugins::Assurance::Verified,
                    _ => false,
                }
            })
        });
        // Whether this call passed the person gate (the records host specification, section
        // 6.1, check 2), decided once, here, where the command, its validated input and the
        // context are all at hand: only for one of this instance's commands declared
        // `confirm = "require-human"`, and only on the proof the plugin gate accepted for it. A
        // call that names no command has none.
        let person_gate = command.and_then(|name| {
            let policy = self.shared.commands.get(name)?;
            if !policy.require_human {
                return None;
            }
            crate::person::gate_proof(workspace.config(), name, policy.person, input, context)
        });
        CallServices {
            shared: Arc::clone(&self.shared),
            context: context.clone(),
            revoked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            space,
            spaces,
            command: command.map(str::to_owned),
            person_decision,
            person_gate,
            as_principal: None,
            read_only: false,
            host_task: None,
            pack_bytes: AtomicU64::new(0),
            pack_copies: Mutex::new(BTreeMap::new()),
            log_bytes: AtomicU64::new(0),
            content_bytes: AtomicU64::new(0),
        }
    }

    /// The services of the host's own task `task` in `space` (phase 5 section 8.5): no caller,
    /// no command and no surface, under `context`, which carries only the host's trace id and
    /// clock. Only the erasure sweep builds these.
    pub(crate) fn host_call(
        &self,
        space: &SpaceId,
        task: umbel_sdk::HostTask,
        context: &CommandContext,
    ) -> CallServices {
        let mut services = self.build(None, &Value::Null, context);
        services.space = space.clone();
        services.spaces = vec![space.clone()];
        services.host_task = Some(task);
        services
    }

    fn require(&self, grant: &str) -> Result<(), ServiceError> {
        require(&self.shared, grant)
    }
}

/// A running task's space is no longer readable by its caller (phase 5 section 10.5).
pub(crate) const TASK_SPACE_UNREADABLE: &str = "TASK_SPACE_UNREADABLE";

/// Why a call's guard refused a host service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The task was stopped: cancelled, its token expired, its time to live ended, or another
    /// process found it lost.
    Stopped,
    /// A non-task call was cancelled: its deadline passed or its caller cancelled the signal.
    Cancelled,
    /// A space of the call is no longer readable by the caller.
    Unreadable,
}

impl Refusal {
    fn into_service_error(self) -> ServiceError {
        ServiceError::NotGranted(match self {
            Self::Stopped => "TASK_STOPPED: the task running this call was stopped (cancelled, its token expired, its time to live ended or it was lost), so it gets no more host services".to_owned(),
            Self::Cancelled => "COMMAND_CANCELLED: this call was cancelled or timed out, so it gets no more host services".to_owned(),
            Self::Unreadable => format!(
                "{TASK_SPACE_UNREADABLE}: a space of this task is no longer readable by its caller"
            ),
        })
    }
}

/// A call's checks before each host service, its batches (phase 5 section 12.2):
/// - A non-task call whose cancellation signal has fired (deadline passed or caller cancelled)
///   gets nothing more (`Refusal::Cancelled`), while space-readability revocation stays
///   task-only.
/// - A stopped task gets nothing more (`Refusal::Stopped`), and for a live task the reader
///   filter is rebuilt from the current configuration and the call's stored scopes and claim
///   groups for every space of the call, refusing one the caller can no longer read
///   (`Refusal::Unreadable`).
pub(crate) fn task_guard(
    config: &crate::workspace::Config,
    context: &CommandContext,
    spaces: &[SpaceId],
) -> Result<(), Refusal> {
    if !context.is_task() {
        return if context.is_cancelled() {
            Err(Refusal::Cancelled)
        } else {
            Ok(())
        };
    }
    if context.is_cancelled() {
        return Err(Refusal::Stopped);
    }
    if unreadable(config, context, spaces) {
        return Err(Refusal::Unreadable);
    }
    Ok(())
}

/// Whether the caller of `context` can no longer read a space of `spaces`: its reader filter
/// rebuilt from `config` and the principal, scopes and claim groups the call carries.
fn unreadable(
    config: &crate::workspace::Config,
    context: &CommandContext,
    spaces: &[SpaceId],
) -> bool {
    let caller = crate::access::Caller::of(config, context);
    spaces
        .iter()
        .any(|space| crate::access::reader_filter(config, space.as_str(), &caller).is_err())
}

fn require(shared: &Shared, grant: &str) -> Result<(), ServiceError> {
    if shared.granted.contains(grant) {
        Ok(())
    } else {
        Err(ServiceError::NotGranted(format!(
            "the grant `{grant}` was not declared by plugin instance `{}`, or was denied",
            shared.instance
        )))
    }
}

/// The host services of one call. Implements every grant family of the SDK (D218), so it is the
/// `umbel_sdk::AllServices` that `umbel_sdk::Cx` wraps; a raw
/// [`CompiledPlugin`](super::CompiledPlugin) calls the same methods directly.
///
/// The methods block on file reads: call them from a blocking context (`spawn_blocking`), as the
/// SDK wrapper does, not from an async task's hot path.
pub struct CallServices {
    pub(super) shared: Arc<Shared>,
    pub(super) context: CommandContext,
    /// Set when a task's guard found a space of the call no longer readable
    /// ([`task_guard`]): the call's answer becomes `TASK_SPACE_UNREADABLE`.
    pub(super) revoked: Arc<std::sync::atomic::AtomicBool>,
    space: SpaceId,
    spaces: Vec<SpaceId>,
    pub(super) command: Option<String>,
    /// The person-page decision this call carries for its command and validated input,
    /// including the local page's level. Memory accepts only the verified level.
    pub(super) person_decision: Option<umbel_sdk::PersonDecision>,
    /// The proof that a person decided this very call, as the assurance a standing fact records
    /// (the records host specification, section 6.1, check 2): `Some` only for one of the
    /// instance's `require-human` commands, called with the proof the plugin gate's person gate
    /// accepted for that command, surface and input. Set once, when the call's services are
    /// built, from the host's own context fields; nothing a plugin or a caller passes reaches
    /// it. A call that names no command, and the read-only view of `as_reader`, have none.
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(super) person_gate: Option<umbel_store::Assurance>,
    /// Set by `as_reader`: reads use this principal's filter, and nothing writes.
    pub(super) as_principal: Option<String>,
    pub(super) read_only: bool,
    /// The host's own task this call is (phase 5 section 8.5): set only by
    /// [`Services::host_call`], which only the host's erasure sweep calls. Under it the record
    /// services admit the instance's own `proposal` records whatever their access set, and every
    /// other service is refused.
    pub(super) host_task: Option<umbel_sdk::HostTask>,
    pack_bytes: AtomicU64,
    /// Each pack this call has read, as its first read found it: the rest of the call stays on
    /// that copy, the default or the one override directory that was checked (D222). Its files
    /// are still read from disk when asked for, so a copy written meanwhile can show through.
    pack_copies: Mutex<BTreeMap<String, Arc<PackCopy>>>,
    log_bytes: AtomicU64,
    pub(super) content_bytes: AtomicU64,
}

impl CallServices {
    /// The call's resolved space.
    pub fn space(&self) -> &SpaceId {
        &self.space
    }

    /// The same call seen as `principal`: reads use that principal's filter and nothing writes.
    pub(super) fn read_only_view(&self, principal: &str) -> CallServices {
        CallServices {
            shared: Arc::clone(&self.shared),
            context: self.context.clone(),
            revoked: Arc::clone(&self.revoked),
            space: self.space.clone(),
            spaces: self.spaces.clone(),
            command: self.command.clone(),
            person_decision: None,
            // A view that reads as another principal carries no person's decision.
            person_gate: None,
            as_principal: Some(principal.to_owned()),
            read_only: true,
            host_task: self.host_task.clone(),
            pack_bytes: AtomicU64::new(0),
            pack_copies: Mutex::new(BTreeMap::new()),
            log_bytes: AtomicU64::new(0),
            content_bytes: AtomicU64::new(0),
        }
    }

    /// The call's checked spaces: the input's `spaces`, else the one space.
    pub fn spaces(&self) -> &[SpaceId] {
        &self.spaces
    }

    /// The host's attestation that this call is a step of a plugin pipeline (phase 4
    /// specification, section 10.1, D91): `Some` only while a step of a registered pipeline runs
    /// this instance's command under the trace id the host drew for it, and only for that
    /// command. It is read from the host's own table, never from the input or `extra`. A call
    /// made with [`Services::call`], which names no command, has none.
    pub fn pipeline(&self) -> Option<PipelineAttestation> {
        let command = self.command.as_deref()?;
        if !self.shared.commands.contains_key(command) {
            return None;
        }
        let trace = self.context.trace_id.as_deref()?;
        self.shared.attestations.lookup(trace, command)
    }

    /// Whether the caller has authority `person` for this call's command (phase 3 specification,
    /// sections 3.3 and 8.7; D86): the terminal check alone. The memory services make it before a
    /// confirmation, a forget by selector and a sharing write, and `CallContext.person` carries it
    /// to every compiled plugin's command (phase 4 step 4, amendment 9). A call made with
    /// [`Services::call`], which names no command, is a person's only through the library.
    pub fn person(&self) -> bool {
        let empty = crate::authority::Prompts::default();
        let prompts = self.shared.prompts.get().unwrap_or(&empty);
        crate::authority::caller_is_person(
            &self.context,
            self.shared.workspace.config(),
            self.command.as_deref(),
            prompts,
        )
    }

    /// The person decision this call carries for its own command and validated `input`, which
    /// `CallContext.person_decision` carries to every compiled plugin's command (phase 5 step 6;
    /// [`crate::person::attested`]). A call made with [`Services::call`], which names no command,
    /// has none.
    ///
    /// Since step 10 it counts only on a surface the command's `person` names `verified`, where
    /// the plugin gate admitted the decision (the call's own `input` was read when the services
    /// were built). A local-page decision retains its `local` level.
    pub fn person_decision(&self, _input: &Value) -> Option<umbel_sdk::PersonDecision> {
        self.person_decision.clone()
    }

    /// The command whose person decision is about to be begun, when this call is its preview run
    /// by the host first (phase 5 step 6; [`crate::person::check_of`]), which
    /// `CallContext.person_check` carries.
    pub fn person_check(&self) -> Option<umbel_sdk::PersonCheck> {
        crate::person::check_of(self.command.as_deref()?, &self.context)
    }

    /// The page of its preview the person page asks for, when this call is that page's rendering
    /// (the Ideas host-review specification, section 2; [`crate::person::page_of`]), which
    /// `CallContext.preview_page` carries.
    pub fn preview_page(&self) -> Option<u32> {
        crate::person::page_of(self.command.as_deref()?, &self.context)
    }

    /// Whether the call's caller sees positions sealed (phase 5 section 9.3), which
    /// `CallContext.sealed_positions` carries to every compiled plugin's command.
    pub fn seals_positions(&self) -> bool {
        crate::access::Caller::of(self.shared.workspace.config(), &self.context).seals_positions()
    }

    /// Whether a caller with reader filter `filter` wrote a record/change whose writing principal
    /// is `principal` (#3297, #3406): matches the caller's effective principal and configured
    /// `[principal.equivalents]`, and fails closed when `principal` is `None` or `filter` is a
    /// derivation filter.
    pub(super) fn wrote_principal(
        filter: &umbel_store::ReaderFilter,
        principal: Option<&str>,
    ) -> bool {
        let Some(tokens) = filter.token_list() else {
            return false;
        };
        principal.is_some_and(|p| {
            tokens
                .iter()
                .any(|token| token.strip_prefix("principal:") == Some(p))
        })
    }

    /// The legacy principals the caller's effective principal stands for (phase 5 section 4.6),
    /// which `CallContext.equivalents` carries to every compiled plugin's command.
    pub fn equivalents(&self) -> Vec<String> {
        let principal = crate::access::effective_principal_of(&self.context);
        let mut identities =
            crate::access::identities(self.shared.workspace.config(), principal.as_deref());
        if !identities.is_empty() {
            identities.remove(0);
        }
        identities
    }

    /// Whether the grant `name` is held (declared and not denied).
    #[cfg_attr(not(feature = "component"), allow(dead_code))]
    pub(crate) fn holds(&self, name: &str) -> bool {
        self.shared.granted.contains(name)
    }

    /// The command context the call runs in, for the virtualized clocks and random source.
    #[cfg_attr(not(feature = "component"), allow(dead_code))]
    pub(crate) fn command_context(&self) -> CommandContext {
        self.context.clone()
    }

    /// Whether `len` more bytes of log output fit in the call's budget. The first overrun says
    /// so once; later lines are dropped silently.
    fn log_budget(&self, len: usize) -> bool {
        let used = self.log_bytes.fetch_add(len as u64, Ordering::Relaxed);
        if used + len as u64 > MAX_LOG_BYTES as u64 {
            if used <= MAX_LOG_BYTES as u64 {
                tracing::warn!(
                    plugin = %self.shared.instance,
                    "the plugin's log output for this call passed {MAX_LOG_BYTES} bytes; further lines are dropped"
                );
            }
            return false;
        }
        true
    }

    /// The bytes consumed from the per-call log budget so far.
    #[cfg(all(test, feature = "component"))]
    pub(crate) fn log_bytes_used(&self) -> u64 {
        self.log_bytes.load(Ordering::Relaxed)
    }

    /// Minimal `CallServices` for WASI unit tests in `plugins::component::wasi`.
    #[cfg(all(test, feature = "component"))]
    #[allow(clippy::unwrap_used)]
    pub(crate) fn for_wasi_test(workspace: Workspace, context: CommandContext) -> Self {
        let workspace = Arc::new(workspace);
        let projector = Arc::new(Projector::new(Arc::clone(&workspace)));
        let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&workspace)));
        let meaning = Arc::new(crate::meaning::MeaningHub::load(
            Arc::clone(&workspace),
            BTreeMap::new(),
        ));
        let space = workspace.default_space().clone();
        let files: Arc<dyn super::files::PluginFiles + Send + Sync> =
            Arc::new(super::files::AssetFiles::new(&[]));
        let packs = PackSet::load(
            &workspace.root().join("spaces"),
            "wasi-test",
            &[],
            &files,
            std::slice::from_ref(&space),
        )
        .unwrap();
        let shared = Arc::new(Shared {
            instance: "wasi-test".to_owned(),
            granted: BTreeSet::new(),
            config: Value::Null,
            spaces: vec![space.clone()],
            packs: Arc::new(packs),
            workspace,
            projector,
            stores,
            allow: BTreeMap::new(),
            commands: BTreeMap::new(),
            ledger: Arc::new(Ledger::default()),
            attestations: Arc::new(PipelineAttestations::default()),
            memory_policy: None,
            prompts: Arc::new(std::sync::OnceLock::new()),
            records: BTreeMap::new(),
            records_default_access: crate::workspace::DefaultAccess::Private,
            records_writers: crate::workspace::RecordsWriters::Any,
            meaning,
        });
        Self {
            shared,
            context,
            revoked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            space: space.clone(),
            spaces: vec![space],
            command: None,
            person_decision: None,
            person_gate: None,
            as_principal: None,
            read_only: false,
            host_task: None,
            pack_bytes: AtomicU64::new(0),
            pack_copies: Mutex::new(BTreeMap::new()),
            log_bytes: AtomicU64::new(0),
            content_bytes: AtomicU64::new(0),
        }
    }

    /// A line a component wrote to stdout or stderr. Always linked, never granted, and under the
    /// same per-call cap and cancellation guard as the `log` grant (specification section 4).
    #[cfg_attr(not(feature = "component"), allow(dead_code))]
    pub(crate) fn wasi_line(&self, stderr: bool, line: &str) {
        if self.task_guard().is_err() {
            return;
        }
        if !self.log_budget(line.len()) {
            return;
        }
        let plugin = &self.shared.instance;
        if stderr {
            tracing::warn!(plugin = %plugin, source = "wasi", "{line}");
        } else {
            tracing::info!(plugin = %plugin, source = "wasi", "{line}");
        }
    }

    /// Every host service a plugin calls passes here first: a stopped task or a cancelled/timed-out
    /// inline call gets no more host services, so the plugin, which runs on a blocking thread AFD
    /// cannot preempt, stops at its next host call (phase 5 section 12.2, "Cancel is cooperative,
    /// between batches", and `spec/execution-controls.md`).
    pub(super) fn require(&self, grant: &str) -> Result<(), ServiceError> {
        self.host_bound(Some(grant))?;
        self.guard()?;
        require(&self.shared, grant)
    }

    /// The grant `grant` held by the instance, under the host's own task only: the sweep's record
    /// services, which check the kind themselves (phase 5 section 8.5).
    pub(super) fn require_for_sweep(&self, grant: &str) -> Result<(), ServiceError> {
        if self.host_task.is_none() {
            return Err(ServiceError::NotGranted(
                "not the host's own task".to_owned(),
            ));
        }
        require(&self.shared, grant)
    }

    /// The host task's bound (phase 5 section 8.5): under [`Self::host_task`] only `clock`, which
    /// reads no store, passes here; every other grant and every service that checks none is
    /// refused. The four record services the sweep uses take their own path
    /// (`store_services::sweep_stores`), which admits the instance's own `proposal` records alone.
    fn host_bound(&self, grant: Option<&str>) -> Result<(), ServiceError> {
        match (&self.host_task, grant) {
            (None, _) | (Some(_), Some("clock")) => Ok(()),
            (Some(_), _) => Err(ServiceError::NotGranted(format!(
                "the erasure sweep of `{}` reaches only its own proposal records",
                self.shared.instance
            ))),
        }
    }

    /// The call's trace id; empty when it has none.
    pub(crate) fn trace_id(&self) -> &str {
        self.context.trace_id.as_deref().unwrap_or_default()
    }

    /// The host's own task this call is, if any ([`umbel_sdk::CallContext::host_task`]).
    pub fn host_task(&self) -> Option<umbel_sdk::HostTask> {
        self.host_task.clone()
    }

    /// A call's checks before every host service (phase 5 section 12.2), which every service
    /// passes: [`Self::require`], the derivation reads, maintenance, `as_reader` and each step
    /// of an index writer session. Non-task calls check only `context.is_cancelled()`; space
    /// revocation and `testkit::note_task_service` stay strictly gated on `context.is_task()`.
    pub(super) fn task_guard(&self) -> Result<(), ServiceError> {
        self.host_bound(None)?;
        self.guard()
    }

    /// [`Self::task_guard`] without the host task's bound, for [`Self::require`], which checks
    /// the bound by grant.
    fn guard(&self) -> Result<(), ServiceError> {
        let outcome = task_guard(self.shared.workspace.config(), &self.context, &self.spaces);
        if matches!(&outcome, Err(Refusal::Unreadable)) {
            self.revoked.store(true, Ordering::SeqCst);
        }
        #[cfg(feature = "testkit")]
        if self.context.is_task() {
            crate::testkit::note_task_service(
                self.command.as_deref().unwrap_or_default(),
                outcome.is_err(),
            );
        }
        outcome.map_err(Refusal::into_service_error)
    }

    /// Whether a task's guard found a space of this call no longer readable.
    pub(crate) fn revoked(&self) -> Arc<std::sync::atomic::AtomicBool> {
        Arc::clone(&self.revoked)
    }

    /// The call's space's effective copy of the pack `id`: the space's override, else the
    /// plugin's default. The first read in a call finds it and checks an override against
    /// section 8.2's rules; the call's later reads take the same copy (D222).
    fn pack(&self, id: &str) -> Result<Arc<PackCopy>, ServiceError> {
        let mut copies = self
            .pack_copies
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(copy) = copies.get(id) {
            return Ok(Arc::clone(copy));
        }
        let found = self
            .shared
            .packs
            .effective(id, &self.space)
            .ok_or_else(|| {
                ServiceError::NotFound(format!(
                    "the plugin declares no pack `{id}`; its packs are: {}",
                    self.shared.packs.ids().collect::<Vec<_>>().join(", ")
                ))
            })?;
        let copy = found.map_err(|error| {
            tracing::warn!(plugin = %self.shared.instance, pack = id, "{error}");
            ServiceError::Invalid(error.to_string())
        })?;
        copies.insert(id.to_owned(), Arc::clone(&copy));
        Ok(copy)
    }
}

impl ConfigServices for CallServices {
    fn config(&self) -> Result<Value, ServiceError> {
        self.require("config")?;
        Ok(self.shared.config.clone())
    }
}

impl LogServices for CallServices {
    fn log(&self, level: Level, message: &str) {
        if self.require("log").is_err() {
            return;
        }
        if !self.log_budget(message.len()) {
            return;
        }
        let plugin = &self.shared.instance;
        match level {
            Level::Error => tracing::error!(plugin = %plugin, "{message}"),
            Level::Warn => tracing::warn!(plugin = %plugin, "{message}"),
            Level::Info => tracing::info!(plugin = %plugin, "{message}"),
            Level::Debug => tracing::debug!(plugin = %plugin, "{message}"),
            Level::Trace => tracing::trace!(plugin = %plugin, "{message}"),
        }
    }
}

impl PackServices for CallServices {
    fn pack_list(&self, pack: &str) -> Result<Vec<String>, ServiceError> {
        self.require("packs")?;
        let copy = self.pack(pack)?;
        copy.list().map_err(|error| {
            if copy.is_gone() {
                return ServiceError::NotFound(format!("the pack `{pack}` was removed"));
            }
            tracing::warn!(plugin = %self.shared.instance, pack, "{error}");
            ServiceError::Invalid(error.to_string())
        })
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, ServiceError> {
        self.require("packs")?;
        let copy = self.pack(pack)?;
        if let Some(problem) = lexical_problem(path) {
            return Err(ServiceError::Invalid(format!(
                "the path `{path}` {problem}: it must stay inside the pack"
            )));
        }
        let size = copy.len(path).map_err(|_| {
            ServiceError::NotFound(format!("the pack `{pack}` has no file `{path}`"))
        })?;
        let total = self.pack_bytes.fetch_add(size, Ordering::Relaxed) + size;
        if total > MAX_PACK_READ_BYTES {
            return Err(ServiceError::TooLarge(format!(
                "a call may read at most {MAX_PACK_READ_BYTES} bytes of pack files"
            )));
        }
        copy.read(path).map_err(ServiceError::NotFound)
    }
}

impl EventServices for CallServices {
    fn events(
        &self,
        space: Option<&str>,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Value, ServiceError> {
        self.require("events")?;
        let config = self.shared.workspace.config();
        let reader = crate::access::Caller::of(config, &self.context);
        let target = match space {
            None => self.space.clone(),
            Some(name) => {
                // A hosted caller who is not the operator learns nothing of a space it may not
                // read: undeclared and unreadable alike get section 5.4's one answer, before the
                // instance's own spaces are consulted.
                if reader.gets_one_answer()
                    && !config
                        .spaces
                        .iter()
                        .any(|space| space.id.as_str() == name && reader.reads(config, space))
                {
                    let refusal = crate::access::space_unavailable();
                    return Err(ServiceError::NotGranted(format!(
                        "{}: {}",
                        refusal.code, refusal.message
                    )));
                }
                let id = SpaceId::parse(name)
                    .ok()
                    .filter(|id| self.shared.workspace.has_space(id.as_str()))
                    .ok_or_else(|| {
                        ServiceError::Invalid(format!(
                            "the space `{name}` is not declared in this workspace"
                        ))
                    })?;
                if !self.shared.spaces.contains(&id) {
                    return Err(ServiceError::NotGranted(format!(
                        "plugin instance `{}` is not enabled for the space `{name}`",
                        self.shared.instance
                    )));
                }
                id
            }
        };
        if !(1..=MAX_EVENTS).contains(&limit) {
            return Err(ServiceError::Invalid(format!(
                "limit must be from 1 to {MAX_EVENTS}"
            )));
        }
        crate::commands::read_events(
            &self.shared.workspace,
            &self.shared.projector,
            target,
            after.map(str::to_owned),
            usize::try_from(limit).unwrap_or(usize::MAX),
            crate::commands::caller(&self.context),
            reader,
        )
        .map_err(|error| ServiceError::Invalid(format!("{}: {}", error.code, error.message)))
    }
}

impl ClockServices for CallServices {
    fn now_ms(&self) -> Result<i64, ServiceError> {
        self.require("clock")?;
        Ok(self.context.clock().now())
    }
}

impl RandomServices for CallServices {
    fn random(&self) -> Result<f64, ServiceError> {
        self.require("random")?;
        Ok(self.context.random().next())
    }
}

impl DocumentServices for CallServices {
    fn doc_get(&self, space: &str, id: &str) -> Result<Option<Document>, ServiceError> {
        self.timed("doc_get", || self.svc_doc_get(space, id))
    }

    fn doc_exists(&self, space: &str, ids: &[String]) -> Result<BTreeSet<String>, ServiceError> {
        self.timed("doc_exists", || self.svc_doc_exists(space, ids))
    }

    fn doc_metas(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeMap<String, DocMeta>, ServiceError> {
        self.timed("doc_metas", || self.svc_doc_metas(space, ids))
    }

    fn doc_list(&self, space: &str, query: &ListQuery) -> Result<Page<DocMeta>, ServiceError> {
        self.timed("doc_list", || self.svc_doc_list(space, query))
    }

    fn doc_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, ServiceError> {
        self.svc_doc_changes(space, after, limit, trace)
    }

    fn doc_position(&self, space: &str, rev: Rev) -> Result<Value, ServiceError> {
        self.timed("doc_position", || self.svc_doc_position(space, rev))
    }

    fn doc_position_of(&self, space: &str, value: &Value) -> Result<Rev, ServiceError> {
        self.svc_doc_position_of(space, value)
    }

    fn reader_tokens(&self, space: &str) -> Result<Vec<String>, ServiceError> {
        self.timed("reader_tokens", || self.svc_reader_tokens(space))
    }

    fn readable_collections(&self, space: &str) -> Result<Vec<CollectionMeta>, ServiceError> {
        self.svc_readable_collections(space)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn doc_own(
        &self,
        space: &str,
        doc: &str,
    ) -> Result<Option<umbel_store::lane::OwnInfo>, ServiceError> {
        self.svc_doc_own(space, doc)
    }
}

impl DocumentWriteServices for CallServices {
    fn doc_put(
        &self,
        space: &str,
        doc: DocumentWrite,
        expect: Expect,
    ) -> Result<DocMeta, ServiceError> {
        self.timed("doc_put", || self.svc_doc_put(space, doc, expect))
    }

    fn doc_delete(
        &self,
        space: &str,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, ServiceError> {
        self.timed("doc_delete", || {
            self.svc_doc_delete(space, id, expect, envelope)
        })
    }
}

impl RecordServices for CallServices {
    fn record_get(
        &self,
        space: &str,
        kind: &str,
        id: &str,
    ) -> Result<Option<Record>, ServiceError> {
        self.timed("record_get", || self.svc_record_get(space, kind, id))
    }

    fn record_list(
        &self,
        space: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<Record>, ServiceError> {
        self.timed("record_list", || {
            self.svc_record_list(space, kind, after, limit)
        })
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_read(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        standings: &[umbel_store::lane::Standing],
        verified_only: bool,
    ) -> Result<Option<umbel_store::lane::LaneRecord>, ServiceError> {
        self.svc_record_read(space, kind, id, standings, verified_only)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_find(
        &self,
        space: &str,
        query: &umbel_store::lane::RecordFind,
    ) -> Result<umbel_store::lane::FindPage, ServiceError> {
        self.svc_record_find(space, query)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_match(
        &self,
        space: &str,
        query: &umbel_store::lane::RecordMatch,
    ) -> Result<umbel_store::lane::MatchPage, ServiceError> {
        self.svc_record_match(space, query)
    }
}

impl RecordWriteServices for CallServices {
    fn record_put(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, ServiceError> {
        self.timed("record_put", || {
            self.svc_record_put(space, kind, id, body, envelope, expect)
        })
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_put_cited(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        evidence: umbel_store::lane::Evidence,
    ) -> Result<RecordMeta, ServiceError> {
        self.svc_record_put_cited(space, kind, id, body, envelope, expect, evidence)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_put_with(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        options: umbel_sdk::RecordPutOptions,
    ) -> Result<RecordMeta, ServiceError> {
        self.svc_record_put_with(space, kind, id, body, envelope, expect, options)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_put_many(
        &self,
        space: &str,
        puts: Vec<umbel_sdk::RecordPut>,
    ) -> Result<Vec<Result<RecordMeta, ServiceError>>, ServiceError> {
        self.svc_record_put_many(space, puts)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn record_decide(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        decision: umbel_store::lane::Decision,
    ) -> Result<umbel_store::lane::StandingLabel, ServiceError> {
        self.svc_record_decide(space, kind, id, decision)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn doc_own_mark(
        &self,
        space: &str,
        doc: &str,
        content_hash: &umbel_store::ContentHash,
        speaker: Option<&str>,
    ) -> Result<Rev, ServiceError> {
        self.svc_doc_own_mark(space, doc, content_hash, speaker)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn doc_own_unmark(&self, space: &str, doc: &str) -> Result<Rev, ServiceError> {
        self.svc_doc_own_unmark(space, doc)
    }

    fn record_forget_history(
        &self,
        space: &str,
        kind: &str,
        id: &str,
    ) -> Result<u64, ServiceError> {
        self.svc_record_forget_history(space, kind, id)
    }
}

impl IndexServices for CallServices {
    fn index_search(&self, space: &str, query: &IndexQuery) -> Result<Vec<ChunkHit>, ServiceError> {
        self.svc_index_search(space, query)
    }

    fn index_chunks(&self, space: &str, doc: &str) -> Result<Vec<IndexChunk>, ServiceError> {
        self.svc_index_chunks(space, doc)
    }

    fn index_applied(&self, space: &str) -> Result<Rev, ServiceError> {
        self.svc_index_applied(space)
    }
}

impl IndexWriteServices for CallServices {
    fn index_writer(&self, space: &str) -> Result<Box<dyn IndexWriterSession>, ServiceError> {
        self.svc_index_writer(space)
    }
}

impl GraphServices for CallServices {
    fn graph_neighbors(
        &self,
        space: &str,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>, ServiceError> {
        self.svc_graph_neighbors(space, node, kinds, direction, limit)
    }

    fn graph_nodes(&self, space: &str, ids: &[String]) -> Result<Vec<Node>, ServiceError> {
        self.svc_graph_nodes(space, ids)
    }

    fn graph_edges(
        &self,
        space: &str,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>, ServiceError> {
        self.svc_graph_edges(space, kind, after, limit)
    }

    fn graph_subgraph(&self, space: &str) -> Result<Subgraph, ServiceError> {
        self.svc_graph_subgraph(space)
    }

    fn graph_applied(&self, space: &str) -> Result<Rev, ServiceError> {
        self.svc_graph_applied(space)
    }
}

impl GraphWriteServices for CallServices {
    fn graph_apply(
        &self,
        space: &str,
        batch: GraphBatch,
        applied: Rev,
    ) -> Result<(), ServiceError> {
        self.svc_graph_apply(space, batch, applied)
    }
}

impl DeriveServices for CallServices {
    fn derive_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>, ServiceError> {
        self.svc_derive_changes(space, after, limit)
    }

    fn derive_document(&self, space: &str, id: &str) -> Result<Option<Document>, ServiceError> {
        self.svc_derive_document(space, id)
    }

    fn derive_documents_exist(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeSet<String>, ServiceError> {
        self.svc_derive_documents_exist(space, ids)
    }

    fn derive_head(&self, space: &str) -> Result<Rev, ServiceError> {
        self.svc_derive_head(space)
    }
}

impl MaintenanceServices for CallServices {
    fn checkpoint(&self, space: &str) -> Result<(), ServiceError> {
        self.timed("checkpoint", || self.svc_checkpoint(space))
    }

    fn truncate_wal(&self, space: &str) -> Result<umbel_sdk::WalCheckpoint, ServiceError> {
        self.svc_truncate_wal(space)
    }
}

impl ReaderServices for CallServices {
    fn as_reader(&self, principal: &str) -> Result<Reader, ServiceError> {
        self.svc_as_reader(principal)
    }
}

impl MemoryServices for CallServices {
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_get(
        &self,
        space: &str,
        id: &str,
        as_of: umbel_store::AsOf,
        flags: umbel_store::ReadFlags,
    ) -> Result<Option<umbel_store::MemoryRecord>, ServiceError> {
        self.svc_memory_get(space, id, as_of, flags)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_history(
        &self,
        space: &str,
        id: &str,
    ) -> Result<Vec<umbel_store::MemoryRecord>, ServiceError> {
        self.svc_memory_history(space, id)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_list(
        &self,
        space: &str,
        query: &memory::MemoryList,
    ) -> Result<memory::MemoryPage, ServiceError> {
        self.svc_memory_list(space, query)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_recall(
        &self,
        space: &str,
        query: &memory::RecallQuery,
    ) -> Result<memory::RecallPage, ServiceError> {
        self.svc_memory_recall(space, query)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_left_out(
        &self,
        space: &str,
        query: &umbel_sdk::LeftOutQuery,
    ) -> Result<memory::LeftOut, ServiceError> {
        self.svc_memory_left_out(space, query)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<memory::MemoryChange>, ServiceError> {
        self.svc_memory_changes(space, after, limit, trace)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_counts(
        &self,
        space: &str,
        now: memory::Millis,
        expiring_within_ms: memory::Millis,
    ) -> Result<memory::MemoryCounts, ServiceError> {
        self.svc_memory_counts(space, now, expiring_within_ms)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_usage(
        &self,
        space: &str,
        since: memory::Millis,
    ) -> Result<memory::MemoryUsage, ServiceError> {
        self.svc_memory_usage(space, since)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_head(&self, space: &str) -> Result<Rev, ServiceError> {
        self.svc_memory_head(space)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_key_file(&self, space: &str) -> Result<memory::KeyFileState, ServiceError> {
        self.svc_memory_key_file(space)
    }
}

impl MemoryWriteServices for CallServices {
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_write(
        &self,
        space: &str,
        request: umbel_sdk::MemoryWriteRequest,
    ) -> Result<memory::MemoryReceipt, ServiceError> {
        self.svc_memory_write(space, request)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_invalidate(
        &self,
        space: &str,
        request: memory::Invalidate,
    ) -> Result<memory::MemoryVersionMeta, ServiceError> {
        self.svc_memory_invalidate(space, request)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_confirm(
        &self,
        space: &str,
        request: memory::Confirm,
    ) -> Result<memory::MemoryVersionMeta, ServiceError> {
        self.svc_memory_confirm(space, request)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_forget(
        &self,
        space: &str,
        selector: umbel_store::ForgetSelector,
    ) -> Result<memory::ForgetReceipt, ServiceError> {
        self.svc_memory_forget(space, selector)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_erase(
        &self,
        space: &str,
        call: umbel_sdk::EraseCall,
    ) -> Result<umbel_sdk::EraseAnswer, ServiceError> {
        self.svc_memory_erase(space, call)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_erase_preview(
        &self,
        space: &str,
        call: umbel_sdk::EraseCall,
    ) -> Result<umbel_sdk::ErasePreview, ServiceError> {
        self.svc_memory_erase_preview(space, call)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_sweep(
        &self,
        space: &str,
        limit: u32,
        retention: memory::Retention,
    ) -> Result<memory::SweepReceipt, ServiceError> {
        self.svc_memory_sweep(space, limit, retention)
    }

    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn memory_reindex(
        &self,
        space: &str,
        remove_orphans: bool,
    ) -> Result<memory::ReindexReceipt, ServiceError> {
        self.svc_memory_reindex(space, remove_orphans)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_grants_need_an_allow_list() {
        assert!(!needs_allow("config", ALLOW_REQUIRED));
        assert!(needs_allow("http", &["http", "secrets"]));
        assert!(!needs_allow("clock", &["http", "secrets"]));
    }
}

#[cfg(test)]
mod task_guard_tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::principal::{Authentication, Principal, Transport};
    use afd::{Actor, ActorKind};

    fn config(readers: &str) -> Workspace {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("umbel.toml"),
            format!(
                "config_version = 10\ndefault_space = \"main\"\n[spaces.main]\n[spaces.alpha]\nreaders = [{readers}]\n"
            ),
        )
        .unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        std::mem::forget(dir);
        workspace
    }

    fn of(person: &str) -> CommandContext {
        let mut context = CommandContext::new();
        Principal::new(
            Actor::new(ActorKind::Human).with_id(person),
            Transport::Library,
            Authentication::Embedder,
        )
        .apply(&mut context);
        context
    }

    #[test]
    fn a_batch_finds_a_space_its_caller_no_longer_reads() {
        let alpha = [SpaceId::parse("alpha").unwrap()];
        let before = config("\"human:ada\"");
        let after = config("\"human:bo\"");
        let ada = of("ada");
        // The same call, its configuration read again with ada no longer among alpha's readers.
        assert!(!unreadable(before.config(), &ada, &alpha));
        assert!(unreadable(after.config(), &ada, &alpha));
        // A space removed altogether is unreadable too, and the default space stays readable.
        let main = [SpaceId::parse("main").unwrap()];
        assert!(!unreadable(after.config(), &ada, &main));
        assert!(unreadable(
            after.config(),
            &ada,
            &[SpaceId::parse("gone").unwrap()]
        ));
        // A call that is not a task is never refused for unreadable spaces, even when carrying an
        // uncancelled deadline-linked cancellation signal.
        assert_eq!(task_guard(after.config(), &ada, &alpha), Ok(()));
        let signal = afd::CancellationSignal::new();
        let inline_with_signal = ada.with_cancellation(signal.clone());
        assert_eq!(
            task_guard(after.config(), &inline_with_signal, &alpha),
            Ok(())
        );
        // Once that non-task signal is cancelled, the guard refuses with `Refusal::Cancelled`
        // (and not `Stopped` or `Unreadable`), even when the space is readable.
        signal.cancel();
        assert_eq!(
            task_guard(before.config(), &inline_with_signal, &alpha),
            Err(Refusal::Cancelled)
        );
        assert_eq!(
            task_guard(after.config(), &inline_with_signal, &alpha),
            Err(Refusal::Cancelled)
        );
        match Refusal::Stopped.into_service_error() {
            ServiceError::NotGranted(message) => {
                assert!(message.starts_with("TASK_STOPPED:"), "{message}");
            }
            other => panic!("expected NotGranted for Stopped, got {other:?}"),
        }
        match Refusal::Unreadable.into_service_error() {
            ServiceError::NotGranted(message) => {
                assert!(message.starts_with("TASK_SPACE_UNREADABLE:"), "{message}");
            }
            other => panic!("expected NotGranted for Unreadable, got {other:?}"),
        }
        match Refusal::Cancelled.into_service_error() {
            ServiceError::NotGranted(message) => {
                assert!(message.starts_with("COMMAND_CANCELLED:"), "{message}");
                assert!(!message.contains("TASK_STOPPED"), "{message}");
                assert!(!message.contains(TASK_SPACE_UNREADABLE), "{message}");
            }
            other => panic!("expected NotGranted for Cancelled, got {other:?}"),
        }
    }
}
