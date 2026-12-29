//! [`CommandRegistry`]: registration, lookup, limits and configuration.

#[allow(clippy::wildcard_imports)]
use super::*;

/// Why registering a command or configuring a [`CommandRegistry`] failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RegistryError {
    /// A command name does not follow `domain-action` kebab-case.
    InvalidCommandName(String),
    /// A command with the same name is already registered.
    DuplicateCommand(String),
    /// A command's validation or advertised JSON Schema is invalid or uses unsupported keywords.
    InvalidSchema(String),
    /// An extra `_meta` entry breaks the key rule (`spec/mcp-resources.md`, T2).
    InvalidMeta(String),
    /// An output budget declaration is malformed or out of bounds.
    InvalidOutputBudget(String),
    /// A declared scope is not a valid OAuth scope token.
    InvalidScope(String),
    /// A command definition combines incompatible settings (for example `task` with a person gate).
    InvalidDefinition(String),
    /// A registry limit (`max_batch_size`, `max_batch_parallelism`, `max_validation_issues`) is
    /// invalid.
    InvalidLimit(String),
    /// Idempotency options break `spec/idempotency.md` S8.
    InvalidIdempotency(String),
    /// Context declarations or context fields are invalid.
    InvalidContext(String),
    /// A command example fails the command's input validator
    /// ([`CommandRegistry::check_examples`]; registration does not check examples).
    InvalidExample(String),
}

impl fmt::Display for RegistryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidCommandName(message)
            | Self::DuplicateCommand(message)
            | Self::InvalidSchema(message)
            | Self::InvalidMeta(message)
            | Self::InvalidOutputBudget(message)
            | Self::InvalidScope(message)
            | Self::InvalidDefinition(message)
            | Self::InvalidLimit(message)
            | Self::InvalidIdempotency(message)
            | Self::InvalidContext(message)
            | Self::InvalidExample(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for RegistryError {}

/// How [`CommandRegistry::list_by_tags`] matches tags, as TypeScript's `listByTags` mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum TagMatch {
    /// The command carries every tag.
    All,
    /// The command carries at least one of the tags.
    Any,
}

// COMMAND REGISTRY

/// Registry for managing and executing command definitions.
///
/// Registration takes `&self` (the registry uses interior mutability), so a
/// registry shared as `Arc<CommandRegistry>` can still gain commands, such as
/// the bootstrap commands that describe it
/// ([`register_bootstrap_commands`](crate::bootstrap::register_bootstrap_commands)).
/// [`CommandRegistry::list`] returns commands in registration order.
///
/// [`CommandRegistry::execute`] enforces each command's metadata; see its
/// documentation.
/// Normative server-level default per-command deadline in milliseconds (`spec/execution-controls.md`).
pub const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 30_000;

/// Normative default maximum number of commands in a single batch (`spec/execution-controls.md`).
pub const DEFAULT_MAX_BATCH_SIZE: usize = 500;

/// Normative default maximum concurrent commands in a single batch (`spec/execution-controls.md`).
pub const DEFAULT_MAX_BATCH_PARALLELISM: usize = 16;

/// Normative default cap on reported issues per `VALIDATION_ERROR` (`spec/execution-controls.md`).
pub const DEFAULT_MAX_VALIDATION_ISSUES: usize = 100;

#[derive(Debug, Clone, Copy)]
struct ExecutionLimits {
    default_timeout_ms: Option<u64>,
    max_batch_size: usize,
    max_batch_parallelism: usize,
    max_validation_issues: usize,
}

impl Default for ExecutionLimits {
    fn default() -> Self {
        Self {
            default_timeout_ms: None,
            max_batch_size: DEFAULT_MAX_BATCH_SIZE,
            max_batch_parallelism: DEFAULT_MAX_BATCH_PARALLELISM,
            max_validation_issues: DEFAULT_MAX_VALIDATION_ISSUES,
        }
    }
}

/// Declared context fields paired with their pre-compiled schema validators.
pub(super) type CompiledContextFields = (
    Vec<ContextField>,
    Vec<Arc<crate::schema_validation::CompiledSchema>>,
);

/// Immutable middleware snapshot shared across concurrent calls alongside its cached
/// aggregated [`ApprovalProcessState`](crate::middleware::process_state::ApprovalProcessState).
#[derive(Default, Clone)]
pub(super) struct MiddlewareSnapshot {
    pub(super) layers: Vec<CommandMiddleware>,
    pub(super) approval_state: crate::middleware::process_state::ApprovalProcessState,
}

/// Registry that stores AFD command definitions and dispatches validated executions.
#[derive(Default)]
pub struct CommandRegistry {
    pub(super) commands: RwLock<RegisteredCommands>,
    /// Copied on write, so a call takes the list and its cached approval state with one refcount.
    pub(super) middleware: RwLock<Arc<MiddlewareSnapshot>>,
    pub(super) journal: RwLock<Option<Arc<JournalRecorder>>>,
    pub(super) context_fields: RwLock<Arc<CompiledContextFields>>,
    pub(super) call_grant: RwLock<Option<CallGrant>>,
    pub(super) hooks: RwLock<RegistryHooks>,
    /// The idempotency step ([`CommandRegistry::set_idempotency`]).
    pub(super) idempotency: RwLock<Option<Arc<crate::idempotency::step::IdempotencyStep>>>,
    limits: RwLock<ExecutionLimits>,
    /// `tasks` profile 1.1 (#2507): when `true` ([`CommandRegistry::set_allow_task_input`] with
    /// `false`), registration refuses commands combining `task: Optional | Required` with
    /// `confirm_prompt`, an approval policy, or `confirmation_mode`. Stored inverted so the
    /// derived default, `false`, accepts them.
    refuse_task_input: std::sync::atomic::AtomicBool,
}

/// A host's grant check for app-to-app calls ([`CommandRegistry::set_call_grant`]): whether the
/// caller in the context holds a grant naming the command.
pub type CallGrant = Arc<dyn Fn(&str, &CommandContext) -> bool + Send + Sync>;

/// The one `CALL_NOT_GRANTED` refusal (`spec/app-calls.md`): fixed
/// bytes that name neither the command nor the reason.
pub(super) fn call_not_granted() -> CommandError {
    CommandError::new(
        error_codes::CALL_NOT_GRANTED,
        "This app may not call that command",
    )
    .with_suggestion(
        "Ask the deployer for a calls grant that names the command; the command must also set expose.apps",
    )
    .with_retryable(false)
    .with_recovery(crate::errors::Recovery::external())
}

/// Commands by name, plus their registration order.
#[derive(Default)]
pub(super) struct RegisteredCommands {
    pub(super) by_name: HashMap<String, Arc<CommandDefinition>>,
    pub(super) ordered: Arc<Vec<Arc<CommandDefinition>>>,
    /// Compiled input validators for every registered command (both legacy `parameters` and whole
    /// schemas), built once at registration and shared in an `Arc`.
    pub(super) validators: HashMap<String, Arc<crate::schema_validation::CompiledSchema>>,
    /// The whole input schemas commands validate with ([`CommandRegistry::register_with_schema`]).
    pub(super) schemas: HashMap<String, Arc<serde_json::Value>>,
    /// The input schemas commands advertise in place of the validation schema
    /// ([`CommandRegistry::register_with_schemas`]).
    pub(super) advertised: HashMap<String, serde_json::Value>,
}

/// Read a lock, ignoring poisoning: no registry invariant spans a panic.
pub(super) fn read_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(PoisonError::into_inner)
}

pub(super) fn write_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(PoisonError::into_inner)
}

/// Check a batch request against `max_batch_size` and `max_batch_parallelism`
/// (`spec/execution-controls.md`).
///
/// Returns `Some(CommandError)` with `INVALID_BATCH_REQUEST` (`retryable: false`)
/// when either ceiling is exceeded, or `None` when the request is within bounds.
pub fn check_batch_limits<T>(
    request: &BatchRequest<T>,
    max_batch_size: usize,
    max_batch_parallelism: usize,
) -> Option<CommandError> {
    let hint = format!(
        "Send between 1 and {max_batch_size} commands with parallelism at most {max_batch_parallelism}"
    );
    if request.commands.len() > max_batch_size {
        let mut details = HashMap::new();
        details.insert(
            "count".to_string(),
            serde_json::json!(request.commands.len()),
        );
        details.insert(
            "maxBatchSize".to_string(),
            serde_json::json!(max_batch_size),
        );
        return Some(
            CommandError::new(
                error_codes::INVALID_BATCH_REQUEST,
                format!(
                    "Batch size {} exceeds maximum of {max_batch_size} commands",
                    request.commands.len(),
                ),
            )
            .with_suggestion(hint)
            .with_retryable(false)
            .with_details(details),
        );
    }
    let requested_parallelism = request
        .options
        .as_ref()
        .and_then(|opts| opts.parallelism)
        .unwrap_or(1);
    if requested_parallelism > max_batch_parallelism {
        let mut details = HashMap::new();
        details.insert(
            "parallelism".to_string(),
            serde_json::json!(requested_parallelism),
        );
        details.insert(
            "maxBatchParallelism".to_string(),
            serde_json::json!(max_batch_parallelism),
        );
        return Some(
            CommandError::new(
                error_codes::INVALID_BATCH_REQUEST,
                format!(
                    "Batch parallelism {requested_parallelism} exceeds maximum of {max_batch_parallelism}"
                ),
            )
            .with_suggestion(hint)
            .with_retryable(false)
            .with_details(details),
        );
    }
    None
}

impl CommandRegistry {
    /// Create a new empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the registry's default per-command deadline in milliseconds (`spec/execution-controls.md`).
    /// `None` or `Some(0)` disables the default deadline.
    pub fn set_default_timeout_ms(&self, timeout_ms: Option<u64>) {
        write_lock(&self.limits).default_timeout_ms = timeout_ms.filter(|&ms| ms > 0);
    }

    /// The registry's default per-command deadline in milliseconds, if configured.
    pub fn default_timeout_ms(&self) -> Option<u64> {
        read_lock(&self.limits).default_timeout_ms
    }

    /// Set the maximum number of commands accepted in a single batch (default: 500).
    pub fn set_max_batch_size(&self, max: usize) -> Result<(), RegistryError> {
        if max == 0 {
            return Err(RegistryError::InvalidLimit(
                "max_batch_size must be at least 1".to_string(),
            ));
        }
        write_lock(&self.limits).max_batch_size = max;
        Ok(())
    }

    /// The maximum number of commands accepted in a single batch.
    pub fn max_batch_size(&self) -> usize {
        read_lock(&self.limits).max_batch_size
    }

    /// Set the maximum `options.parallelism` accepted in a single batch (default: 16).
    pub fn set_max_batch_parallelism(&self, max: usize) -> Result<(), RegistryError> {
        if max == 0 {
            return Err(RegistryError::InvalidLimit(
                "max_batch_parallelism must be at least 1".to_string(),
            ));
        }
        write_lock(&self.limits).max_batch_parallelism = max;
        Ok(())
    }

    /// The maximum `options.parallelism` accepted in a single batch.
    pub fn max_batch_parallelism(&self) -> usize {
        read_lock(&self.limits).max_batch_parallelism
    }

    /// Set the maximum number of validation issues reported per `VALIDATION_ERROR` (default: 100).
    pub fn set_max_validation_issues(&self, max: usize) -> Result<(), RegistryError> {
        if max == 0 {
            return Err(RegistryError::InvalidLimit(
                "max_validation_issues must be at least 1".to_string(),
            ));
        }
        write_lock(&self.limits).max_validation_issues = max;
        Ok(())
    }

    /// The maximum number of validation issues reported per `VALIDATION_ERROR`.
    pub fn max_validation_issues(&self) -> usize {
        read_lock(&self.limits).max_validation_issues
    }

    /// `tasks` profile 1.1 (`spec/tasks.md`, "Asking a person in a task"; #2507): whether
    /// registration accepts commands that combine `task: Optional | Required` with
    /// `confirm_prompt`, an approval policy other than `NotRequired`, or `confirmation_mode`.
    /// On by default; `false` refuses them at registration, as `tasks` 1.0 does.
    ///
    /// The registry does not know the server's task store, so the `McpServer` serving it makes
    /// the authoritative check when it is built: it refuses a gated task command unless it asks
    /// a person in a task, which it does when its store keeps a task's input
    /// (`TaskStore::keeps_input`, true for the default in-memory store) or
    /// `TaskOptions::with_allow_input(true)` is set. In-process callers (`DirectClient`, the CLI,
    /// a registry with no server) always run such a command inline and never as a task, as for
    /// any gated command: the registry does not enforce `confirm_prompt` there, and the host is
    /// responsible for asking its person (`spec/confirmations.md`).
    pub fn set_allow_task_input(&self, allow: bool) {
        self.refuse_task_input
            .store(!allow, std::sync::atomic::Ordering::SeqCst);
    }

    /// Whether registration accepts gated task commands (see [`Self::set_allow_task_input`]);
    /// `true` unless it was set to `false`.
    pub fn allow_task_input(&self) -> bool {
        !self
            .refuse_task_input
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Check batch size and parallelism against the registry's configured limits
    /// (`spec/execution-controls.md`).
    pub(crate) fn check_batch_limits(
        &self,
        request: &BatchRequest<serde_json::Value>,
    ) -> Option<CommandError> {
        let limits = *read_lock(&self.limits);
        check_batch_limits(request, limits.max_batch_size, limits.max_batch_parallelism)
    }

    /// Register a command.
    ///
    /// # Errors
    /// Returns an error if the name is not `domain-action` kebab-case, a
    /// command with the same name already exists, an extra `_meta` key of
    /// [`CommandDefinition::with_tool_meta`] breaks the key rule, a scope of
    /// [`CommandDefinition::with_scopes`] is not a scope token, or, after
    /// [`Self::set_allow_task_input`] with `false`, the command may run as a task
    /// ([`CommandDefinition::with_task`]) beside `confirm_prompt`, an approval policy other than
    /// `not-required`, or a `confirmation_mode`. By default such a command is accepted here, and
    /// an `McpServer` serving the registry refuses it when it is built unless the server asks a
    /// person in a task (`TaskStore::keeps_input` or `TaskOptions::with_allow_input(true)`).
    pub fn register(&self, command: CommandDefinition) -> Result<(), RegistryError> {
        validate_command_name(&command.name)?;
        validate_tool_meta(&command)?;
        validate_output_budget(&command)?;
        validate_scopes(&command)?;
        validate_person_gates(&command, self.allow_task_input())?;
        let schema = crate::schema_validation::parameters_to_schema(&command.parameters)
            .map_err(RegistryError::InvalidSchema)?;
        let validator = Arc::new(
            crate::schema_validation::CompiledSchema::compile(&schema)
                .map_err(RegistryError::InvalidSchema)?,
        );

        let mut commands = write_lock(&self.commands);
        if commands.by_name.contains_key(&command.name) {
            return Err(RegistryError::DuplicateCommand(format!(
                "Command '{}' is already registered",
                command.name
            )));
        }
        commands.validators.insert(command.name.clone(), validator);
        commands
            .schemas
            .insert(command.name.clone(), Arc::new(schema));
        let command = Arc::new(command);
        commands
            .by_name
            .insert(command.name.clone(), Arc::clone(&command));
        Arc::make_mut(&mut commands.ordered).push(command);
        Ok(())
    }

    /// Register a whole input JSON Schema without converting it to legacy parameters.
    /// Unsupported keywords fail registration. Use [`Self::get_tool`] to export this schema.
    pub fn register_with_schema(
        &self,
        command: CommandDefinition,
        schema: serde_json::Value,
    ) -> Result<(), RegistryError> {
        self.register_whole(command, schema, None)
    }

    fn register_whole(
        &self,
        command: CommandDefinition,
        schema: serde_json::Value,
        advertised: Option<serde_json::Value>,
    ) -> Result<(), RegistryError> {
        // A boolean schema is allowed below the root, but a command's input is an object
        // (spec/validation.md).
        if !schema.is_object() {
            return Err(RegistryError::InvalidSchema(format!(
                "Command '{}': an input schema must be a JSON Schema object",
                command.name
            )));
        }
        let validator = Arc::new(
            crate::schema_validation::CompiledSchema::compile(&schema)
                .map_err(RegistryError::InvalidSchema)?,
        );
        validate_command_name(&command.name)?;
        validate_tool_meta(&command)?;
        validate_output_budget(&command)?;
        validate_scopes(&command)?;
        validate_person_gates(&command, self.allow_task_input())?;
        let mut commands = write_lock(&self.commands);
        if commands.by_name.contains_key(&command.name) {
            return Err(RegistryError::DuplicateCommand(format!(
                "Command '{}' is already registered",
                command.name
            )));
        }
        commands.validators.insert(command.name.clone(), validator);
        commands
            .schemas
            .insert(command.name.clone(), Arc::new(schema));
        if let Some(advertised) = advertised {
            commands.advertised.insert(command.name.clone(), advertised);
        }
        let command = Arc::new(command);
        commands
            .by_name
            .insert(command.name.clone(), Arc::clone(&command));
        Arc::make_mut(&mut commands.ordered).push(command);
        Ok(())
    }

    /// [`Self::register_with_schema`] with a second schema the command advertises
    /// (`spec/mcp-resources.md`, V1 and V2).
    ///
    /// `validation` is compiled and every call is validated against it, exactly as for
    /// [`Self::register_with_schema`]. `advertised` is what every surface shows (a tool's
    /// `inputSchema`, grouped `_meta.actions`, `afd-detail`, `afd-schema` and `afd-docs`) and is
    /// checked for one thing only: a JSON object whose `type` is `"object"`. Nothing else in it is
    /// compiled, so it may use keywords the validator refuses. AFD cannot prove the two agree;
    /// keeping `validation` no wider than `advertised` is the caller's duty.
    ///
    /// # Errors
    /// The command is refused, naming it, when `advertised` is not an object schema, and for every
    /// reason [`Self::register_with_schema`] refuses one.
    pub fn register_with_schemas(
        &self,
        command: CommandDefinition,
        validation: serde_json::Value,
        advertised: serde_json::Value,
    ) -> Result<(), RegistryError> {
        if advertised.get("type").and_then(serde_json::Value::as_str) != Some("object") {
            return Err(RegistryError::InvalidSchema(format!(
                "Command '{}': the advertised input schema must be a JSON object whose type is \"object\"",
                command.name
            )));
        }
        self.register_whole(command, validation, Some(advertised))
    }

    /// Export the authoritative MCP tool, including any whole schema registered with it.
    ///
    /// The tool carries the command's `title` only when it sets one, and its `_meta` the approval
    /// mode, the output budget declaration (`dev.afd/outputBudget`: `{ defaultBytes,
    /// maxBytes }`), the `scopes` (when not empty), `confirmationMode`, `task` and the extra tool
    /// `_meta` entries, each only when set.
    ///
    /// A command with `mutation` set also carries MCP `annotations` (`spec/command-metadata.md`):
    /// `Some(false)` gives `readOnlyHint: true`; `Some(true)` gives `readOnlyHint: false` and
    /// `destructiveHint` from `destructive`; `None` gives neither.
    pub fn get_tool(&self, name: &str) -> Option<serde_json::Value> {
        let commands = read_lock(&self.commands);
        let command = commands.by_name.get(name)?;
        let schema = commands
            .advertised
            .get(name)
            .or_else(|| commands.schemas.get(name).map(AsRef::as_ref))?;
        let mut tool = serde_json::json!({
            "name": command.name,
            "description": command.description,
        });
        tool["inputSchema"] = schema.clone();
        if let Some(title) = &command.title {
            tool["title"] = serde_json::Value::String(title.clone());
        }
        if let Some(annotations) = command_tool_annotations(command) {
            tool["annotations"] = annotations;
        }
        if let Some(mutation) = command.mutation {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["mutation"] = serde_json::json!(mutation);
        }
        if let Some(approval) = approval_mode(command.approval.as_ref()) {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["approval"] = serde_json::json!(approval);
        }
        // The output budget declaration (`spec/output-budgets.md`, B1).
        if let Some(budget) = &command.output_budget {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"][crate::output_budget::AFD_OUTPUT_BUDGET_META_KEY] =
                serde_json::json!(budget);
        }
        // The scopes the command needs (`spec/authorization.md`, "Scopes"); `_meta` omits an
        // empty array.
        if let Some(scopes) = command.scopes.as_ref().filter(|scopes| !scopes.is_empty()) {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["scopes"] = serde_json::json!(scopes);
        }
        // Only the host can confirm it (`spec/confirmations.md`, "Host-verified confirmation").
        if let Some(mode) = command.confirmation_mode {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["confirmationMode"] = serde_json::json!(mode);
        }
        // What the command promises about repeats (`spec/idempotency.md`, D3), when set.
        if let Some(idempotency) = command.idempotency {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["idempotency"] = serde_json::json!(idempotency);
        }
        // Whether a call may run as a task (`spec/tasks.md`), when set.
        if let Some(task) = command.task {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            tool["_meta"]["task"] = serde_json::json!(task);
        }
        // The key rule keeps these from replacing any entry the server sets.
        if let Some(extra) = command.tool_meta.as_ref().filter(|extra| !extra.is_empty()) {
            if !tool["_meta"].is_object() {
                tool["_meta"] = serde_json::json!({});
            }
            for (key, value) in extra {
                tool["_meta"][key] = value.clone();
            }
        }
        Some(tool)
    }

    /// Add a middleware to the chain that wraps every command execution.
    ///
    /// Middleware runs in the order it was added (the first added is the
    /// outermost), after input validation, with the validated input. Each one
    /// calls `next(context)` to run the rest of the chain with the context it passes, and can
    /// inspect or replace the result, or return without calling `next` to short-circuit.
    pub fn add_middleware(&self, middleware: CommandMiddleware) {
        let state = crate::middleware::process_state::approval_process_state(&middleware);
        let mut guard = write_lock(&self.middleware);
        let snapshot = Arc::make_mut(&mut guard);
        if let Some(state) = state {
            snapshot.approval_state.merge(&state);
        }
        snapshot.layers.push(middleware);
    }

    /// Cached aggregated per-process approval state for all middleware installed on this registry
    /// (directly or inside [`crate::middleware::compose_middleware`]).
    #[cfg(feature = "server")]
    pub(crate) fn approval_process_state(
        &self,
    ) -> crate::middleware::process_state::ApprovalProcessState {
        read_lock(&self.middleware).approval_state.clone()
    }

    /// Record every accepted call to a journal (`spec/journal.md`), replacing any recorder set
    /// before.
    ///
    /// The recorder runs after input validation and around the middleware chain; see
    /// [`JournalRecorder`]. Replay with [`replay_journal`](crate::replay_journal).
    pub fn set_journal(&self, recorder: JournalRecorder) {
        *write_lock(&self.journal) = Some(Arc::new(recorder));
    }

    /// Give the registry the idempotency step (`spec/idempotency.md`, S1 to S13), replacing any
    /// set before. It acts on a call that carries an idempotency key
    /// ([`CommandContext::idempotency_key`]) to a command that declares
    /// [`Keyed`](crate::IdempotencySupport::Keyed) and does not run as an MCP task (S2, S11).
    /// Between the approval admission check and the handler, it answers a repeat with the same
    /// key, input and declared context fields from `options`' store, with
    /// `metadata.idempotentReplay: true`, or refuses it (`IDEMPOTENCY_KEY_REUSED`,
    /// `IDEMPOTENCY_IN_PROGRESS`, `OUTCOME_UNKNOWN`); the first call's success or failure that is
    /// not retryable is kept for `ttl_ms` (S5, S6). The scope is the principal binding the
    /// context holds after middleware ran, the command and the key (K5).
    ///
    /// The engine drops a call at its deadline (S7): its reservation then stays live until
    /// `lease_ms` past the deadline, and a repeat gets `OUTCOME_UNKNOWN` after that. With the step
    /// on the registry, a handler's own `metadata.idempotentReplay` is removed from every result
    /// (S9).
    ///
    /// # Errors
    /// A configuration S8 refuses against the registry's current default deadline
    /// ([`Self::set_default_timeout_ms`]): `ttl_ms` must be greater than it plus `lease_ms`. The
    /// MCP server checks again against its own default deadline when it starts. A default
    /// deadline set later with [`Self::set_default_timeout_ms`] is not checked again: set the step
    /// after it.
    pub fn set_idempotency(&self, options: crate::IdempotencyOptions) -> Result<(), RegistryError> {
        let step =
            crate::idempotency::step::IdempotencyStep::new(options, self.default_timeout_ms())?;
        *write_lock(&self.idempotency) = Some(Arc::new(step));
        Ok(())
    }

    /// Remove the idempotency step set with [`Self::set_idempotency`].
    pub fn clear_idempotency(&self) {
        *write_lock(&self.idempotency) = None;
    }

    /// The registry's idempotency step.
    pub(crate) fn idempotency_step(
        &self,
    ) -> Option<Arc<crate::idempotency::step::IdempotencyStep>> {
        read_lock(&self.idempotency).clone()
    }

    /// Whether a journal recorder is set ([`Self::set_journal`]), so the MCP server advertises the
    /// `journal` profile (`spec/tool-strategies.md#contract-advertisement`).
    #[cfg_attr(not(feature = "server"), allow(dead_code))]
    pub(crate) fn has_journal(&self) -> bool {
        read_lock(&self.journal).is_some()
    }

    /// Stop recording to the journal set with [`Self::set_journal`].
    pub fn clear_journal(&self) {
        *write_lock(&self.journal) = None;
    }

    /// Declare the request values calls may carry (`spec/context-fields.md`), replacing any
    /// declared before; an empty list removes them.
    ///
    /// A call carries its value for a field in [`CommandContext::extra`] under the field's name.
    /// [`Self::execute`] validates it after the input and before the middleware and the handler,
    /// and gives them the schema's output. An invalid value, or a missing required one, fails
    /// the call with `VALIDATION_ERROR`. A journal recorder keeps the values of the fields
    /// declared `journal: true`, and [`replay_journal`](crate::replay_journal) restores them;
    /// see [`crate::context_fields`]. The MCP server (feature `server`) reads the values from
    /// each `tools/call`'s `_meta` and lists the fields in `server/discover`; `afd-help` returns
    /// them as `contextFields`.
    ///
    /// # Errors
    /// Returns a message naming the field, and keeps the previous declarations, for an empty,
    /// reserved or repeated name, a `meta` key without a reverse-DNS prefix, with a reserved
    /// prefix (`dev.afd/`, or a label `mcp` or `modelcontextprotocol`) or repeated, or a schema
    /// outside the subset [`Self::register_with_schema`] supports.
    pub fn set_context_fields(
        &self,
        fields: impl IntoIterator<Item = ContextField>,
    ) -> Result<(), RegistryError> {
        let fields: Vec<ContextField> = fields.into_iter().collect();
        let validators = check_context_fields(&fields).map_err(RegistryError::InvalidContext)?;
        *write_lock(&self.context_fields) = Arc::new((fields, validators));
        Ok(())
    }

    /// Set the host's grant check for app-to-app calls (`spec/app-calls.md`, "App-to-app
    /// calls"): whether the caller in `context` holds a grant naming `command`. AFD does not
    /// define a grant's shape or who the caller is; a host reads its own declared context field,
    /// such as Loam's `caller`, from [`CommandContext::extra`].
    ///
    /// A call with [`CommandInterface::Apps`] runs only when the command exists for the caller,
    /// sets [`ExposeOptions::apps`] and this returns `true`. Otherwise, and without a grant
    /// check, it returns `CALL_NOT_GRANTED` before any other check ([`Self::execute`]). A grant
    /// check that panics refuses (where the target can unwind). It replaces any earlier one.
    pub fn set_call_grant(
        &self,
        grant: impl Fn(&str, &CommandContext) -> bool + Send + Sync + 'static,
    ) {
        *write_lock(&self.call_grant) = Some(Arc::new(grant));
    }

    /// Whether an app's call to `name` may run (see [`Self::set_call_grant`]).
    pub(super) fn app_call_granted(&self, name: &str, context: &CommandContext) -> bool {
        let Some(grant) = read_lock(&self.call_grant).clone() else {
            return false;
        };
        let exposed = self
            .get_known(name, context)
            .is_some_and(|command| command.expose.apps);
        exposed
            && std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| grant(name, context)))
                .unwrap_or(false)
    }

    /// The context fields declared with [`Self::set_context_fields`], in declaration order.
    pub fn context_fields(&self) -> Vec<ContextField> {
        read_lock(&self.context_fields).0.clone()
    }

    /// Validate and apply declared context fields to `context` for `command`.
    #[cfg(feature = "server")]
    pub(crate) fn validate_context_fields(
        &self,
        command: &str,
        context: &mut CommandContext,
    ) -> Result<(), Box<CommandError>> {
        let fields = Arc::clone(&read_lock(&self.context_fields));
        apply_context_fields(&fields.0, &fields.1, command, context)
    }

    /// Get a command by name.
    pub fn get(&self, name: &str) -> Option<Arc<CommandDefinition>> {
        read_lock(&self.commands).by_name.get(name).cloned()
    }

    /// Apply the request's name filter before lookup, including for nested calls.
    pub(super) fn get_known(
        &self,
        name: &str,
        context: &CommandContext,
    ) -> Option<Arc<CommandDefinition>> {
        if context
            .server()
            .known
            .as_ref()
            .is_some_and(|known| !known.allows_name(name))
        {
            return None;
        }
        self.get(name)
    }

    /// Check if a command exists.
    pub fn has(&self, name: &str) -> bool {
        read_lock(&self.commands).by_name.contains_key(name)
    }

    /// Get all registered commands, in registration order.
    pub fn list(&self) -> Vec<Arc<CommandDefinition>> {
        self.command_snapshot().as_ref().clone()
    }

    /// Keep registration order and membership stable across a request without holding the
    /// registry lock while calling a host's scope resolver.
    pub(crate) fn command_snapshot(&self) -> Arc<Vec<Arc<CommandDefinition>>> {
        Arc::clone(&read_lock(&self.commands).ordered)
    }

    fn list_where(&self, keep: impl Fn(&CommandDefinition) -> bool) -> Vec<Arc<CommandDefinition>> {
        read_lock(&self.commands)
            .ordered
            .iter()
            .filter(|command| keep(command))
            .cloned()
            .collect()
    }

    /// Check `command`'s examples ([`CommandDefinition::with_examples`]) against `schema`, the
    /// whole validation schema of [`Self::register_with_schema`] or
    /// [`Self::register_with_schemas`], or against its `parameters` when `None`. Registration
    /// does not run this check: a host that wants it calls this first.
    ///
    /// # Errors
    /// [`RegistryError::InvalidExample`] for the first example that fails, or
    /// [`RegistryError::InvalidSchema`] for a schema that does not compile.
    pub fn check_examples(
        command: &CommandDefinition,
        schema: Option<&serde_json::Value>,
    ) -> Result<(), RegistryError> {
        let compiled = match schema {
            Some(schema) => {
                if !schema.is_object() {
                    return Err(RegistryError::InvalidSchema(format!(
                        "Command '{}': an input schema must be a JSON Schema object",
                        command.name
                    )));
                }
                crate::schema_validation::CompiledSchema::compile(schema)
                    .map_err(RegistryError::InvalidSchema)?
            }
            None => {
                let schema = crate::schema_validation::parameters_to_schema(&command.parameters)
                    .map_err(RegistryError::InvalidSchema)?;
                crate::schema_validation::CompiledSchema::compile(&schema)
                    .map_err(RegistryError::InvalidSchema)?
            }
        };
        validate_examples(command, |input| {
            compiled.execute_with_limit(input, DEFAULT_MAX_VALIDATION_ISSUES)
        })
    }

    /// Get commands by category.
    pub fn list_by_category(&self, category: &str) -> Vec<Arc<CommandDefinition>> {
        self.list_where(|command| command.category.as_deref() == Some(category))
    }

    /// Get the commands carrying `tags`, in registration order: with
    /// [`TagMatch::All`] every one of them, with [`TagMatch::Any`] at least one. No tags match
    /// nothing, and a command without tags never matches.
    pub fn list_by_tags<S: AsRef<str>>(
        &self,
        tags: &[S],
        mode: TagMatch,
    ) -> Vec<Arc<CommandDefinition>> {
        if tags.is_empty() {
            return Vec::new();
        }
        self.list_where(|command| {
            let carried = command.tags.as_deref().unwrap_or_default();
            let has = |tag: &S| carried.iter().any(|carried| carried == tag.as_ref());
            match mode {
                TagMatch::All => tags.iter().all(has),
                TagMatch::Any => tags.iter().any(has),
            }
        })
    }

    /// Set the hook called once a command run returns a result, replacing any earlier one. It
    /// gets the command name, the input as the caller sent it (before validation) and the
    /// result, as TypeScript's `onCommand` does.
    ///
    /// It is called for every call that reaches the middleware chain, with what the chain
    /// returned (a handler's failure or `OUTPUT_BUDGET_EXCEEDED` included), and with the
    /// `TIMEOUT` failure of a call that outlasted its deadline. It is not called when a check
    /// before the chain refuses the call (`COMMAND_NOT_FOUND`, `VALIDATION_ERROR` and the
    /// rest), nor when a middleware layer or the handler panics (that goes to
    /// [`Self::set_on_error`]). A panic in the hook goes to `on_error` and never changes the
    /// result. The hook runs on the caller's task, so keep it short.
    pub fn set_on_command<F>(&self, hook: F)
    where
        F: Fn(&str, &serde_json::Value, &CommandResult<serde_json::Value>) + Send + Sync + 'static,
    {
        write_lock(&self.hooks).on_command = Some(Arc::new(hook));
    }

    /// Remove any `on_command` hook previously installed with [`Self::set_on_command`].
    pub fn clear_on_command(&self) {
        write_lock(&self.hooks).on_command = None;
    }

    /// Set the hook called with what went wrong inside a command run, replacing any earlier
    /// one, as TypeScript's `onError` is: a middleware layer or handler that panicked (the
    /// caller gets the redacted `COMMAND_EXECUTION_ERROR`) and an `on_command` hook that
    /// panicked. [`DispatchError::message`] holds the panic payload for the host's logs; the
    /// caller never sees it. A panic in this hook is dropped. It needs unwinding panics: a
    /// build that aborts on panic (`panic = "abort"`, wasm32) never calls it, and there an
    /// approval hook's refusal reaches `on_command` as `COMMAND_EXECUTION_ERROR`.
    pub fn set_on_error<F>(&self, hook: F)
    where
        F: Fn(&DispatchError) + Send + Sync + 'static,
    {
        write_lock(&self.hooks).on_error = Some(Arc::new(hook));
    }

    /// Remove any `on_error` hook previously installed with [`Self::set_on_error`].
    pub fn clear_on_error(&self) {
        write_lock(&self.hooks).on_error = None;
    }

    /// Get the commands exposed to `interface`.
    pub fn list_by_exposure(&self, interface: CommandInterface) -> Vec<Arc<CommandDefinition>> {
        self.list_where(|command| command.expose.is_exposed_to(interface))
    }

    /// Get all handoff commands.
    pub fn list_handoff_commands(&self) -> Vec<Arc<CommandDefinition>> {
        self.list_where(crate::handoff::is_handoff_command)
    }
}

/// Refuse a command whose output budget declaration is out of bounds, naming the command and the
/// field (`spec/output-budgets.md`, B1).
fn validate_output_budget(command: &CommandDefinition) -> Result<(), RegistryError> {
    match &command.output_budget {
        Some(budget) => budget.check().map_err(|reason| {
            RegistryError::InvalidOutputBudget(format!("Command '{}': {reason}", command.name))
        }),
        None => Ok(()),
    }
}

/// Refuse a command whose `scopes` hold something that is not a scope token, naming the command
/// and the scope (`spec/authorization.md`, "Scopes").
fn validate_scopes(command: &CommandDefinition) -> Result<(), RegistryError> {
    for scope in command.scopes.iter().flatten() {
        if !crate::credentials::is_scope_token(scope) {
            return Err(RegistryError::InvalidScope(format!(
                "Command '{}': scope {scope:?} is not an OAuth scope token (one or more visible ASCII characters other than '\"' and '\\', RFC 6749 3.3)",
                command.name
            )));
        }
    }
    Ok(())
}

/// The setting that makes a call to `command` ask a person when it may also run as a task
/// (`task: optional` or `required`): `confirm_prompt`, an approval policy other than
/// `not-required`, or `confirmation_mode`, named for an error message. `None` when the command
/// is never a task or asks no one.
#[cfg_attr(not(feature = "server"), allow(dead_code))]
pub(crate) fn person_gate(command: &CommandDefinition) -> Option<&'static str> {
    if !command.task_support().allows_task() {
        return None;
    }
    let asks_approval = !matches!(
        command.approval,
        None | Some(crate::ApprovalPolicy::NotRequired)
    );
    if command.confirm_prompt.is_some() {
        Some("confirm_prompt")
    } else if asks_approval {
        Some("an approval policy other than not-required")
    } else if command.confirmation_mode.is_some() {
        Some("confirmation_mode")
    } else {
        None
    }
}

/// The registration check of the settings that make a call ask a person.
///
/// When [`CommandRegistry::set_allow_task_input`] turned gated task commands off, a command that
/// may run as a task is refused beside any of them, naming the command and the setting
/// (`spec/tasks.md`: a 1.0 task never asks a person). Otherwise (the default) it is accepted,
/// and an `McpServer` that does not ask a person in a task refuses it when it is built.
fn validate_person_gates(
    command: &CommandDefinition,
    allow_task_input: bool,
) -> Result<(), RegistryError> {
    if allow_task_input {
        return Ok(());
    }
    match person_gate(command) {
        Some(gate) => Err(RegistryError::InvalidDefinition(format!(
            "Command '{}': task \"{}\" cannot be combined with {gate}: this registry refuses tasks that ask a person (CommandRegistry::set_allow_task_input(false); spec/tasks.md)",
            command.name,
            command.task_support(),
        ))),
        None => Ok(()),
    }
}

/// Refuse a command whose extra tool `_meta` breaks the key rule, naming the command and the key.
fn validate_tool_meta(command: &CommandDefinition) -> Result<(), RegistryError> {
    for (key, value) in command.tool_meta.iter().flatten() {
        crate::meta_keys::check_meta_entry(key, value, true).map_err(|reason| {
            RegistryError::InvalidMeta(format!("Command '{}': {reason}", command.name))
        })?;
    }
    Ok(())
}

/// Check each of `command`'s examples with `validate`: an example is a raw input, before
/// defaults, and the error has the prefix TypeScript's `defineCommand` uses.
fn validate_examples(
    command: &CommandDefinition,
    validate: impl Fn(serde_json::Value) -> Result<serde_json::Value, Box<CommandError>>,
) -> Result<(), RegistryError> {
    for example in command.examples.iter().flatten() {
        if let Err(error) = validate(example.input.clone()) {
            let issues = error.suggestion.unwrap_or(error.message);
            return Err(RegistryError::InvalidExample(format!(
                "Example \"{}\" for command \"{}\" fails schema validation: {issues}",
                example.title, command.name
            )));
        }
    }
    Ok(())
}

/// Create an empty [`CommandRegistry`].
pub fn create_command_registry() -> CommandRegistry {
    CommandRegistry::new()
}
