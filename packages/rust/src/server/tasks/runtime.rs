//! Creating, running and answering for tasks (see the [parent module](super)).

use std::collections::{HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::{select, Either};
use futures_util::FutureExt;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CancelTaskMethod, CancelTaskParams, ConstString,
    CreateTaskResult, GetTaskMethod, GetTaskParams, GetTaskResult, UpdateTaskMethod,
    UpdateTaskParams,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::input_gate::{
    allows_form_elicitation, allows_request_elicitation_mode, confirm_declined_error,
    confirm_required_error, confirm_unanswered_error, has_approval_token_in_result,
    missing_elicitation_capability, strip_approval_token_from_result, validate_task_input_response,
    PreparedRelayApproval,
};
use super::input_runner::{
    ask_confirm_in_task, create_task_approval_relay, mark_handler_started, precheck_host_verified,
    rebind_relay_gate, run_relay_gate, JobShared, PrecheckRelay, TaskRelayJob,
};
use super::wire::{
    completion, declares_tasks, detailed, hook_refusal, internal, internal_error_object,
    is_task_id, missing_capability, new_task_id, run_timeout, task_input_disabled, task_limit,
    task_not_found, token_expired, wire_task,
};
use super::{
    InMemoryTaskStore, TaskChange, TaskOptions, TaskOwner, TaskRecord, TaskState, TaskStore,
    TaskStoreError, DEFAULT_TASK_FORM_TIMEOUT_MS,
};
use crate::approval::relay::RoundAnswers;
use crate::cancellation::{CancellationSignal, TaskProgress};
use crate::commands::BeforeTaskHandler;
use crate::server::confirmations::{
    self, Acknowledgement, ConfirmationMode, Round, Step, AFD_CONFIRM_META_KEY, CONFIRM_INPUT_KEY,
};
use crate::server::{authz, context_hook, router, McpServer};
use crate::{
    error_codes, failure, Clock, CommandContext, CommandDefinition, CommandError, CommandRegistry,
    CommandResult, Credentials, SYSTEM_CLOCK,
};

// ═══════════════════════════════════════════════════════════════════════════════
// THE RUNTIME
// ═══════════════════════════════════════════════════════════════════════════════

/// Why a running task was stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stop {
    /// `tasks/cancel`.
    Cancelled,
    /// The token that started it expired.
    TokenExpired,
    /// Its `ttlMs` ended, or its record is gone.
    TtlEnded,
    /// Its `maxRunMs` execution budget ended while it was working.
    RunTimeout,
    /// The store holds it finished though it still runs here: another process ended it (a
    /// host's store that found its lease run out). It stops, and writes nothing.
    Lost,
}

/// A task running in this process.
pub(super) struct Running {
    pub(super) signal: CancellationSignal,
    reason: Mutex<Option<Stop>>,
    pub(super) input_notify: Notify,
}

impl Running {
    /// Stop it for `reason` (the first reason wins), fire its signal, and wake any question wait.
    pub(super) fn stop(&self, reason: Stop) {
        {
            let mut current = lock(&self.reason);
            if current.is_none() {
                *current = Some(reason);
            }
        }
        self.signal.cancel();
        self.input_notify.notify_waiters();
    }

    pub(super) fn reason(&self) -> Option<Stop> {
        *lock(&self.reason)
    }

    pub(super) fn notify_input(&self) {
        self.input_notify.notify_waiters();
    }
}

pub(super) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The server's tasks: the store, the options and the tasks running in this process.
pub(crate) struct TaskRuntime {
    pub(crate) store: Arc<dyn TaskStore>,
    pub(crate) options: TaskOptions,
    /// What the store's [`TaskStore::keeps_input`] answered, read once when the store was set so
    /// that every later decision uses the same answer.
    store_keeps_input: bool,
    /// Whether this server asks a person in a task: the options' setting, else
    /// `store_keeps_input` (`spec/tasks.md`, "Asking a person in a task"). The build-time
    /// refusal, the advertisement and every task run read this one value.
    allow_input: bool,
    running: Mutex<HashMap<String, Arc<Running>>>,
}

impl Default for TaskRuntime {
    fn default() -> Self {
        Self::new(Arc::new(InMemoryTaskStore::new()), TaskOptions::default())
    }
}

impl TaskRuntime {
    /// A runtime for `store`, reading its [`TaskStore::keeps_input`] once, here.
    pub(crate) fn new(store: Arc<dyn TaskStore>, options: TaskOptions) -> Self {
        let store_keeps_input = store.keeps_input();
        Self::with_keeps_input(store, store_keeps_input, options)
    }

    /// A runtime for the same store with `options`, keeping the store's answer from when it was
    /// set rather than asking it again.
    pub(crate) fn with_options(&self, options: TaskOptions) -> Self {
        Self::with_keeps_input(Arc::clone(&self.store), self.store_keeps_input, options)
    }

    fn with_keeps_input(
        store: Arc<dyn TaskStore>,
        store_keeps_input: bool,
        options: TaskOptions,
    ) -> Self {
        let allow_input = options.allow_input_setting().unwrap_or(store_keeps_input);
        Self {
            store,
            options,
            store_keeps_input,
            allow_input,
            running: Mutex::new(HashMap::new()),
        }
    }

    /// Whether this server asks a person in a task ([`TaskOptions::allows_input_with`] for its
    /// store).
    pub(crate) fn allow_input(&self) -> bool {
        self.allow_input
    }

    /// Hold a place for task `id` among the tasks running in this process, unless
    /// [`TaskOptions::max_running`] already run.
    fn reserve(&self, id: &str) -> Option<Arc<Running>> {
        let mut running = lock(&self.running);
        if running.len() >= self.options.max_running() {
            return None;
        }
        let task = Arc::new(Running {
            signal: CancellationSignal::new(),
            reason: Mutex::new(None),
            input_notify: Notify::new(),
        });
        running.insert(id.to_owned(), Arc::clone(&task));
        Some(task)
    }

    fn unregister(&self, id: &str) {
        lock(&self.running).remove(id);
    }

    fn running(&self, id: &str) -> Option<Arc<Running>> {
        lock(&self.running).get(id).cloned()
    }

    pub(crate) fn cancel_all_running(&self) {
        let tasks: Vec<Arc<Running>> = lock(&self.running).values().cloned().collect();
        for task in tasks {
            task.stop(Stop::Cancelled);
        }
    }

    #[cfg(test)]
    pub(crate) fn running_count_for_test(&self) -> usize {
        lock(&self.running).len()
    }
}

/// The caller of a `tasks/*` request: its owner key and its verified credentials.
struct Caller {
    owner: TaskOwner,
    credentials: Option<Arc<Credentials>>,
    /// The context the caller's request runs with, which the store's `get_for` and `approver`
    /// receive.
    context: CommandContext,
}

/// Unregisters a task from the running set however its runner ends.
struct Registered(Arc<TaskRuntime>, String);

impl Drop for Registered {
    fn drop(&mut self) {
        self.0.unregister(&self.1);
    }
}

/// Parameters for starting a task from a routed single-command `tools/call`.
pub(crate) struct StartTaskCall<'a> {
    pub(crate) command: &'a CommandDefinition,
    pub(crate) raw_input: Value,
    pub(crate) context: CommandContext,
    pub(crate) request: &'a CallToolRequestParams,
    pub(crate) req_context: &'a RequestContext<RoleServer>,
    pub(crate) acknowledged: Acknowledgement,
    pub(crate) how_to_acknowledge: &'a str,
    pub(crate) round: Arc<Round>,
}

impl McpServer {
    /// Whether an MCP-exposed command may run as a task.
    pub(crate) fn serves_tasks(&self) -> bool {
        self.inner
            .registry
            .list()
            .iter()
            .any(|command| command.expose.mcp && self.task_support(command).allows_task())
    }

    /// Whether `command` is gated by confirmation, approval, or host-verified relay.
    pub(crate) fn is_gated_task_command(&self, command: &CommandDefinition) -> bool {
        command.is_host_verified()
            || (self.inner.confirmations.mode != ConfirmationMode::Off
                && command.confirm_prompt.is_some())
            || !matches!(
                command.approval,
                None | Some(crate::ApprovalPolicy::NotRequired)
            )
            || self
                .inner
                .registry
                .approval_process_state()
                .listed_gated_commands
                .contains(&command.name)
    }

    /// Whether the configuration identifies every HTTP caller: authorization, or the declaration
    /// that the context hook does, while a hook is installed.
    pub(crate) fn identifies_http_callers(&self) -> bool {
        authz::configured(self) || self.hook_identifies_callers()
    }

    /// The host declared that its context hook identifies every caller, and a hook is installed.
    fn hook_identifies_callers(&self) -> bool {
        self.inner.tasks.options.callers_identified_by_hook() && self.inner.context_hook.is_some()
    }

    /// Whether the server declares the extension to the request `context`: a task command, and a
    /// caller it can tell apart from the configuration (a request without HTTP, or a server that
    /// identifies its HTTP callers).
    pub(crate) fn declares_tasks_to(&self, context: &RequestContext<RoleServer>) -> bool {
        self.serves_tasks()
            && (context.extensions.get::<http::request::Parts>().is_none()
                || self.identifies_http_callers())
    }

    /// Whether a task may be created for, or answered to, this caller: a request without HTTP
    /// (one client per connection), verified credentials, or the hook's declaration.
    pub(crate) fn identifies_caller(
        &self,
        context: &RequestContext<RoleServer>,
        credentials: Option<&Credentials>,
    ) -> bool {
        context.extensions.get::<http::request::Parts>().is_none()
            || credentials.is_some()
            || self.hook_identifies_callers()
    }

    /// The clock tasks are timed by: [`McpServer::with_task_clock`], falling back to the
    /// server's [`McpServer::with_clock`] or [`SYSTEM_CLOCK`].
    fn task_clock(&self) -> Arc<dyn Clock> {
        self.inner
            .task_clock
            .clone()
            .or_else(|| self.inner.context_defaults.clock.clone())
            .unwrap_or_else(|| Arc::new(SYSTEM_CLOCK))
    }

    /// Create a task for a call routed to `command`, after every check an inline call meets
    /// before dispatch, and start it. `call.context` is the context the task will run with.
    pub(crate) async fn start_task(
        &self,
        call: StartTaskCall<'_>,
    ) -> Result<CallToolResponse, ErrorData> {
        let StartTaskCall {
            command,
            raw_input,
            mut context,
            request,
            req_context,
            acknowledged,
            how_to_acknowledge,
            round,
        } = call;

        // Validated once, as the inline call would be, before anything is recorded: an input the
        // command refuses is answered inline and gets no task. The store sees the input as
        // validated, its schema's defaults filled in, and the runner hands the registry that same
        // value to run on in place of validating it again (`spec/tasks.md`).
        let input = match self.inner.registry.validate(command, raw_input.clone()) {
            Ok(validated) => validated,
            Err(error) => return refused(*error),
        };
        // The owner (M8). Credentials that cannot be bound get no task, and nothing runs.
        let Ok(binding) =
            crate::principal_binding(context.actor.as_ref(), context.credentials.as_deref())
        else {
            return Err(internal());
        };
        let owner = TaskOwner::from_binding(binding);
        let runtime = Arc::clone(&self.inner.tasks);
        let options = runtime.options.clone();
        let allow_input = runtime.allow_input();
        let clock = self.task_clock();

        let gated_command = self.is_gated_task_command(command);
        let mut needs_confirm = false;
        let mut confirm_valid_until: Option<i64> = None;
        let mut pre_approved_relay: Option<PreparedRelayApproval> = None;
        let mut relay_gate: Option<TaskRelayJob> = None;
        let mut initial_approval_answers: Option<Arc<RoundAnswers>> = None;
        let creating_approver = allow_input && context.server().approver.is_some();
        let can_elicit_form = allows_form_elicitation(req_context.client_capabilities().as_ref());

        if allow_input {
            let is_host_verified = command.is_host_verified();
            let is_confirm_gated = !is_host_verified
                && self.inner.confirmations.mode != ConfirmationMode::Off
                && command.confirm_prompt.is_some();

            // Refusals the inline gates make first: canonical JSON for confirmation before snapshot.
            if is_confirm_gated {
                let step = [Step::new(&command.name, raw_input.clone())];
                if round.is_inexact_input()
                    || confirmations::confirm_question(&step).is_err()
                    || crate::canonical::exact(&input).is_err()
                {
                    return refused(confirmations::input_not_canonical(std::slice::from_ref(
                        &command.name,
                    )));
                }
            }

            // Before any gate is worked out, check the caller's input-specific scopes on the
            // validated snapshot (a resolver's `Defer` counts as a failure; `spec/tasks.md`).
            if gated_command {
                if let Some(error) = authz::task_input_command_error(
                    self,
                    &command.name,
                    &input,
                    context.credentials.as_deref(),
                ) {
                    return refused(error);
                }
            }

            if is_host_verified {
                match precheck_host_verified(
                    self.inner.human_relay.as_ref(),
                    &self.inner.registry,
                    command,
                    &input,
                    request,
                    req_context,
                    &context,
                )
                .await?
                {
                    PrecheckRelay::Error(error) => return refused(error),
                    PrecheckRelay::Approved(approval) => pre_approved_relay = Some(approval),
                    PrecheckRelay::Ask(gate) => relay_gate = Some(*gate),
                }
            } else if is_confirm_gated {
                let Some(answers) = round.answers() else {
                    return Err(internal());
                };
                let step = [Step::new(&command.name, raw_input.clone())];
                let Ok(question) = confirmations::confirm_question(&step) else {
                    return refused(confirmations::input_not_canonical(std::slice::from_ref(
                        &command.name,
                    )));
                };
                let asks = |item: &crate::approval::relay::Asked| {
                    item.k == CONFIRM_INPUT_KEY && item.b == question
                };
                if answers.declined.iter().any(asks) {
                    return refused(confirm_declined_error(&command.name));
                }
                if let Some(accepted) = answers.accepted.iter().rev().find(|item| asks(item)) {
                    confirm_valid_until = Some(if round.uses_shared_clock() {
                        // Already issued and verified in the shared task clock domain: keep the
                        // exact shared deadline with no wall-clock domain conversion.
                        accepted.t
                    } else {
                        convert_confirm_deadline(&clock, accepted.t, confirmations::now_ms).await
                    });
                } else {
                    let covered = self.inner.confirmations.mode == ConfirmationMode::Enforce
                        && (req_context.meta.get(AFD_CONFIRM_META_KEY) == Some(&Value::Bool(true))
                            || match &acknowledged {
                                Acknowledgement::None => false,
                                Acknowledgement::All => true,
                                Acknowledgement::Names(names) => names.contains(&command.name),
                            });
                    if !covered {
                        if can_elicit_form {
                            needs_confirm = true;
                        } else {
                            return refused(confirm_required_error(
                                command,
                                self.inner.confirmations.mode,
                                how_to_acknowledge,
                            ));
                        }
                    }
                }
            }

            // Carry any inline approval answer/decline from the creating call into the task run.
            if !is_host_verified {
                initial_approval_answers = round.answers();
            }
        }

        let Ok(id) = new_task_id() else {
            return Err(internal());
        };
        let now = crate::clock::read_clock(&clock).await;
        let _ = runtime.store.expire(now).await;
        let expires_at = context
            .credentials
            .as_ref()
            .map(|credentials| credentials.expires_at);
        let mut record = TaskRecord::new(
            id.clone(),
            owner.clone(),
            command.name.clone(),
            now,
            options.ttl_for(now, expires_at),
            options.poll_interval_ms(),
        );
        if allow_input {
            record.handler_started = Some(false);
            if gated_command {
                record.input_snapshot = Some(input.clone());
            }
        }
        let task = wire_task(&record);
        let created_at = record.created_at;
        let ttl_deadline = record.expires_at();
        let run_deadline =
            created_at.saturating_add(i64::try_from(options.max_run_ms()).unwrap_or(i64::MAX));
        // Reserve a slot in `runtime.running` BEFORE acquiring the host lifecycle guard so any
        // concurrent `begin_shutdown()` + `cancel_running_tasks()` either causes `acquire()` to
        // return `None` (refusing the task and dropping `registered` via RAII without recording
        // or spawning anything) or observes this task in `runtime.running` and marks it cancelled
        // before `drive(job)` can start the handler.
        let Some(running) = runtime.reserve(&id) else {
            return refused(task_limit());
        };
        let registered = Registered(Arc::clone(&runtime), id.clone());
        let task_guard: Option<Arc<dyn std::any::Any + Send + Sync>> =
            match self.acquire_task_guard() {
                Ok(guard) => guard,
                Err(message) => {
                    return refused(
                        CommandError::new(error_codes::INTERNAL_ERROR, message)
                            .with_suggestion("Retry later.")
                            .with_retryable(true),
                    );
                }
            };
        // Durable before the server answers; a store that cannot record it fails the call.
        // Give the store its own clone of the validated input so nothing it does alters the run.
        let store_input = input.clone();
        let task_call = super::TaskCall::new(command, &store_input, &context);
        match runtime.store.create_for(record, task_call).await {
            Ok(()) => {}
            Err(TaskStoreError::OwnerLimit { .. } | TaskStoreError::TotalLimit { .. }) => {
                return refused(task_limit());
            }
            // The host's own refusal, answered as the inline call's failure.
            Err(TaskStoreError::Refused(error)) => return refused(*error),
            Err(_) => {
                return refused(
                    CommandError::new(
                        error_codes::INTERNAL_ERROR,
                        "The task could not be recorded, so nothing ran",
                    )
                    .with_suggestion("Retry later.")
                    .with_retryable(true),
                );
            }
        }

        let progress = Arc::new(TaskProgress::default());
        context.cancellation = Some(running.signal.clone());
        context.server_mut().task_progress = Some(Arc::clone(&progress));
        context.server_mut().task_input = Some(Arc::new((command.name.clone(), input.clone())));
        context.server_mut().lifecycle_guard = task_guard.clone();
        let token_deadline = expires_at.map(|exp| exp.saturating_mul(1000));

        let shared = Arc::new(JobShared {
            id: id.clone(),
            owner: owner.clone(),
            command: command.name.clone(),
            confirm_prompt: command.confirm_prompt.clone(),
            store: Arc::clone(&runtime.store),
            options: options.clone(),
            clock: Arc::clone(&clock),
            running: Arc::clone(&running),
            token_deadline,
            ttl_deadline,
            run_deadline,
            handler_started: AtomicBool::new(false),
            waiting_for_input: AtomicBool::new(false),
            relay_pending_wait: AtomicBool::new(false),
            active_question: Mutex::new(None),
            early_outcome: Mutex::new(None),
            confirm_valid_until: Mutex::new(confirm_valid_until),
            used_keys: Mutex::new(HashSet::new()),
        });

        if let Some(gate) = relay_gate.as_mut() {
            rebind_relay_gate(gate, &self.inner.registry, &context);
        }

        if allow_input {
            let shared_for_barrier = Arc::clone(&shared);
            context.server_mut().before_task_handler =
                Some(BeforeTaskHandler(Arc::new(move || {
                    let shared = Arc::clone(&shared_for_barrier);
                    Box::pin(async move { mark_handler_started(&shared).await })
                })));
            context.server_mut().task_input_snapshot = Some(Arc::new((
                command.name.clone(),
                crate::canonical::exact(&input).ok(),
            )));
        }

        if let Some(prepared) = pre_approved_relay {
            context.server_mut().approval_relay = None;
            context.server_mut().relay_evidence = Some(Arc::new(prepared.evidence));
            context.extra.extend(prepared.extra);
        } else if allow_input
            && can_elicit_form
            && !creating_approver
            && !command.is_host_verified()
        {
            context.server_mut().approval_relay = Some(create_task_approval_relay(
                Arc::clone(&shared),
                initial_approval_answers,
            ));
        }

        let job = Job {
            registered,
            shared,
            registry: Arc::clone(&self.inner.registry),
            mutation: command.is_mutation(),
            allow_input,
            input,
            context,
            progress,
            created_at,
            expires_at,
            needs_confirm,
            relay_gate,
        };
        tokio::spawn(run(job, task_guard));
        Ok(CallToolResponse::Task(CreateTaskResult::new(task)))
    }

    /// Authorize a `tasks/*` request as a `tools/call` that names no command, run the context
    /// hook, and bind the caller (`spec/tasks.md`).
    async fn task_caller<M: ConstString>(
        &self,
        context: &RequestContext<RoleServer>,
    ) -> Result<Caller, ErrorData> {
        let method = M::VALUE;
        // A server that cannot tell its HTTP callers apart has no tasks: the answer of a server
        // without the extension, whatever the request declared.
        if !self.declares_tasks_to(context) {
            return Err(ErrorData::method_not_found::<M>());
        }
        // `rmcp` refuses a request that does not declare the extension; a 2025 request is
        // refused here too, since the extension is not defined for it.
        if !declares_tasks(context) {
            return Err(missing_capability());
        }
        // With authorization, the request reached here only with verified credentials.
        let credentials = authz::check_request(self, context)?;
        let mut base = self.base_context();
        match router::trace_id() {
            Ok(Some(id)) => base = base.with_trace_id(id),
            Ok(None) => {}
            Err(message) => {
                return Err(ErrorData::internal_error(
                    "Internal error",
                    Some(json!({
                        "code": error_codes::COMMAND_EXECUTION_ERROR,
                        "message": message,
                        "suggestion": "The system random source failed; try again later",
                    })),
                ));
            }
        }
        let mut defaults = self.inner.context_defaults.clone();
        if let Some(credentials) = &credentials {
            base.credentials = Some(Arc::clone(credentials));
            base.actor = Some(credentials.default_actor());
            defaults.actor = Some(credentials.default_actor());
        }
        let base = context_hook::build_context(
            self.inner.context_hook.as_ref(),
            &defaults,
            method,
            context,
            base,
        )
        .await
        .map_err(|error| hook_refusal(*error))?;
        // The verified credentials, whatever the hook did with them.
        let Ok(binding) = crate::principal_binding(base.actor.as_ref(), credentials.as_deref())
        else {
            return Err(internal());
        };
        // Only the server sets credentials, as on `tools/call`: the store's context carries the
        // verified ones the owner binding used, whatever the hook did with them.
        let mut context = base;
        context.credentials = credentials.clone();
        Ok(Caller {
            owner: TaskOwner::from_binding(binding),
            credentials,
            context,
        })
    }

    /// The caller's live task `id`, or the one unknown-task answer. `needs_command` also asks
    /// that the caller still hold what the task's command needs; `tasks/cancel` does not, since
    /// stopping a task only takes authority away.
    async fn find_task(
        &self,
        caller: &Caller,
        id: &str,
        needs_command: bool,
    ) -> Result<TaskRecord, ErrorData> {
        if !is_task_id(id) {
            return Err(task_not_found());
        }
        let found = self
            .inner
            .tasks
            .store
            .get_for(id, &caller.owner, &caller.context)
            .await
            .map_err(|_| internal())?;
        // Read after the store answered, so a task that expired while a host's store checked
        // its caller is not returned.
        let now = crate::clock::read_clock(&self.task_clock()).await;
        // The owner check again, whatever the store did, and the TTL, whether or not the store
        // purged. Also confirm this serving process knows the command (`spec/tasks.md`).
        let record = match found {
            Some(record)
                if record.id == id
                    && record.owner.matches(&caller.owner)
                    && !record.is_expired(now)
                    && self
                        .inner
                        .registry
                        .get(&record.command)
                        .is_some_and(|command| command.expose.mcp) =>
            {
                record
            }
            _ => return Err(task_not_found()),
        };
        // A task whose command no longer exists for its owner is a task that does not exist,
        // whatever the method (`spec/authorization.md`, M6, "Hidden commands").
        if !authz::task_known(self, &record.command, caller.credentials.as_deref()) {
            return Err(task_not_found());
        }
        // The owner must still hold what the task's command needs.
        if needs_command {
            if let Some(refusal) =
                authz::task_refusal(self, &record.command, caller.credentials.as_deref())
            {
                return Err(refusal);
            }
        }
        Ok(record)
    }

    pub(crate) async fn serve_get_task(
        &self,
        params: GetTaskParams,
        context: &RequestContext<RoleServer>,
    ) -> Result<GetTaskResult, ErrorData> {
        let caller = self.task_caller::<GetTaskMethod>(context).await?;
        let mut record = self.find_task(&caller, &params.task_id, true).await?;

        if record.status == TaskState::InputRequired {
            if let Some(pending) = &record.pending_input {
                let snapshot = record.input_snapshot.as_ref().unwrap_or(&Value::Null);
                if let Some(refusal) = authz::task_input_refusal(
                    self,
                    &record.command,
                    snapshot,
                    caller.credentials.as_deref(),
                ) {
                    return Err(refusal);
                }
                if !allows_request_elicitation_mode(
                    &pending.request,
                    context.client_capabilities().as_ref(),
                ) {
                    return Err(missing_elicitation_capability(
                        pending.request.mode().unwrap_or("form"),
                    ));
                }
                return Ok(GetTaskResult::new(detailed(&record)));
            }
        }

        if record.status == TaskState::Completed
            && (record.approval_refusal || has_approval_token_in_result(record.result.as_ref()))
        {
            if record.approval_refusal {
                if let Some(snapshot) = &record.input_snapshot {
                    if let Some(refusal) = authz::task_input_refusal(
                        self,
                        &record.command,
                        snapshot,
                        caller.credentials.as_deref(),
                    ) {
                        return Err(refusal);
                    }
                }
            }
            let is_approver = match &self.inner.approver {
                Some(predicate) => {
                    let check =
                        std::panic::catch_unwind(AssertUnwindSafe(|| predicate(&caller.context)));
                    match check {
                        Ok(flag) => flag,
                        Err(_) => return Err(internal()),
                    }
                }
                None => false,
            };
            if !is_approver {
                if let Some(result) = &record.result {
                    record.result = Some(strip_approval_token_from_result(result));
                }
            }
        }

        Ok(GetTaskResult::new(detailed(&record)))
    }

    /// Answer an outstanding `input_required` question when `allow_input` is enabled, refuse a
    /// valid answer on a `tasks` 1.0 process rather than dropping it silently, and ignore every
    /// non-outstanding key or non-answer response (`spec/tasks.md`).
    pub(crate) async fn serve_update_task(
        &self,
        params: UpdateTaskParams,
        context: &RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        let caller = self.task_caller::<UpdateTaskMethod>(context).await?;
        let record = self.find_task(&caller, &params.task_id, true).await?;
        let runtime = &self.inner.tasks;
        if record.status.is_terminal() || record.cancel_requested {
            return Ok(());
        }
        let Some(pending) = &record.pending_input else {
            return Ok(());
        };
        if pending.answered || record.answered_input.is_some() {
            return Ok(());
        }
        let Some(raw) = params.input_responses.get(&pending.key) else {
            return Ok(());
        };
        // Any update carrying a response under the outstanding key must pass the input-specific
        // scope check before validating or recording (`spec/tasks.md`, "Who may answer").
        let snapshot = record.input_snapshot.as_ref().unwrap_or(&Value::Null);
        if let Some(refusal) = authz::task_input_refusal(
            self,
            &record.command,
            snapshot,
            caller.credentials.as_deref(),
        ) {
            return Err(refusal);
        }
        let Some(validated) = validate_task_input_response(&pending.request, raw) else {
            return Ok(());
        };
        let now = crate::clock::read_clock(&self.task_clock()).await;
        if !runtime.allow_input() {
            if now >= pending.expires_at {
                return Ok(());
            }
            return Err(task_input_disabled());
        }
        let applied = runtime
            .store
            .apply_update(
                &record.id,
                &caller.owner,
                TaskChange::InputAnswered {
                    key: pending.key.clone(),
                    response: validated,
                    at: now,
                },
            )
            .await
            .map_err(|_| internal())?;
        if applied != Some(false) {
            if let Some(running) = runtime.running(&record.id) {
                running.notify_input();
            }
        }
        Ok(())
    }

    /// Cooperative cancellation: record the request, so a runner in any process sharing the
    /// store stops the task, and stop it now when it runs here. A finished task is unchanged.
    pub(crate) async fn serve_cancel_task(
        &self,
        params: CancelTaskParams,
        context: &RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        let caller = self.task_caller::<CancelTaskMethod>(context).await?;
        let record = self.find_task(&caller, &params.task_id, false).await?;
        let runtime = &self.inner.tasks;
        if record.status.is_terminal() {
            // Finished in the store, but still running here (another process ended it): stop it,
            // and write nothing over the end the store holds.
            if let Some(running) = runtime.running(&record.id) {
                running.stop(Stop::Lost);
            }
            return Ok(());
        }
        runtime
            .store
            .apply_update(&record.id, &caller.owner, TaskChange::CancelRequested)
            .await
            .map_err(|_| internal())?;
        if let Some(running) = runtime.running(&record.id) {
            running.stop(Stop::Cancelled);
        }
        Ok(())
    }
}

fn refused(error: CommandError) -> Result<CallToolResponse, ErrorData> {
    router::tool_result(&failure::<Value>(error), true)
}

// ═══════════════════════════════════════════════════════════════════════════════
// THE RUNNER
// ═══════════════════════════════════════════════════════════════════════════════

struct Job {
    /// Keeps the task in the running set until the runner ends, however it ends.
    registered: Registered,
    shared: Arc<JobShared>,
    registry: Arc<CommandRegistry>,
    /// Whether the command changes state, so a stopped run may have changed it.
    mutation: bool,
    allow_input: bool,
    input: Value,
    context: CommandContext,
    progress: Arc<TaskProgress>,
    /// When the task was created, in milliseconds.
    created_at: i64,
    /// The credentials' `expiresAt`, in seconds.
    expires_at: Option<i64>,
    needs_confirm: bool,
    relay_gate: Option<TaskRelayJob>,
}

/// How far the handler got when a task was stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stage {
    /// It never started.
    NotStarted,
    /// It was stopped at an `.await`.
    Running,
    /// It returned, after the stop was due.
    Finished,
}

pub(super) enum Outcome {
    Finished(Box<CommandResult<Value>>),
    Stopped(Stop, Stage),
    /// The runner itself failed.
    Internal,
}

/// What is due at `now`: the token's expiry first, then the TTL, then the execution run budget.
pub(super) fn due(
    token_deadline: Option<i64>,
    ttl_deadline: i64,
    run_deadline: Option<i64>,
    now: i64,
) -> Option<Stop> {
    if token_deadline.is_some_and(|deadline| now >= deadline) {
        Some(Stop::TokenExpired)
    } else if now >= ttl_deadline {
        Some(Stop::TtlEnded)
    } else if run_deadline.is_some_and(|deadline| now >= deadline) {
        Some(Stop::RunTimeout)
    } else {
        None
    }
}

/// The outcome of a handler that returned: its result, unless the token had expired or the TTL
/// had ended by then. A `tasks/cancel` or `maxRunMs` timeout that came too late to stop it does
/// not discard a result the command already produced (SEP-2663: a cancelled task "MAY ultimately
/// reach a terminal status other than `cancelled` if the work finished before cancellation could
/// take effect").
fn finished(due: Option<Stop>, result: CommandResult<Value>) -> Outcome {
    match due {
        Some(stop) => Outcome::Stopped(stop, Stage::Finished),
        None => Outcome::Finished(Box::new(result)),
    }
}

async fn run(job: Job, task_guard: Option<Arc<dyn std::any::Any + Send + Sync>>) {
    // Scope `task_guard` as `current_lifecycle_guard` across the ENTIRE task runner execution
    // (including `CommandRegistry::execute`, `JournalRecorder`, middlewares, handlers, and final
    // store updates) so any blocking worker spawned inside any layer captures a clone of the
    // guard automatically, and drop `task_guard` only after the runner exits.
    crate::server::scope_lifecycle_guard(task_guard.clone(), async move {
        let shared = Arc::clone(&job.shared);
        let store = Arc::clone(&shared.store);
        let clock = Arc::clone(&shared.clock);
        let id = shared.id.clone();
        let owner = shared.owner.clone();
        let mutation = job.mutation;
        let allow_input = job.allow_input;
        let created_at = job.created_at;
        let expires_at = job.expires_at;
        let options = shared.options.clone();
        let outcome = AssertUnwindSafe(drive(job))
            .catch_unwind()
            .await
            .unwrap_or(Outcome::Internal);
        let now = crate::clock::read_clock(&clock).await;
        let final_ttl = options.finished_ttl_for(created_at, now, expires_at);
        let change = match outcome {
            Outcome::Finished(result) => {
                let approval_refusal = allow_input
                    && !result.success
                    && result.error.as_ref().is_some_and(|err| {
                        err.code == error_codes::APPROVAL_REQUIRED
                            || err
                                .details
                                .as_ref()
                                .is_some_and(|details| details.contains_key("approvalToken"))
                    });
                completion(
                    &result,
                    options.max_result_bytes(),
                    now,
                    Some(final_ttl),
                    approval_refusal,
                )
            }
            Outcome::Stopped(Stop::Cancelled, _) => TaskChange::Cancelled {
                at: now,
                ttl_ms: Some(final_ttl),
            },
            Outcome::Stopped(Stop::TokenExpired, stage) => completion(
                &failure(token_expired(stage, mutation)),
                usize::MAX,
                now,
                Some(final_ttl),
                false,
            ),
            Outcome::Stopped(Stop::RunTimeout, stage) => completion(
                &failure(run_timeout(stage, mutation)),
                usize::MAX,
                now,
                Some(final_ttl),
                false,
            ),
            Outcome::Stopped(Stop::TtlEnded, _) => {
                // Gone: its record goes with its TTL.
                let _ = store.expire(now).await;
                return;
            }
            // Its record already holds its end, which this runner did not write.
            Outcome::Stopped(Stop::Lost, _) => return,
            Outcome::Internal => TaskChange::Failed {
                error: internal_error_object(),
                at: now,
                ttl_ms: Some(final_ttl),
            },
        };
        // A store that fails is asked again; the task stays `working` until its TTL if it never
        // answers.
        let pause = Duration::from_millis(options.check_interval_ms());
        for attempt in 0..3 {
            if store.update(&id, &owner, change.clone()).await.is_ok() {
                break;
            }
            if attempt < 2 {
                tokio::time::sleep(pause).await;
            }
        }
    })
    .await;
    drop(task_guard);
}

/// Run pre-executor gates and then the command until it finishes or the task is stopped.
async fn drive(job: Job) -> Outcome {
    let Job {
        registered: _registered,
        shared,
        registry,
        mutation: _,
        allow_input,
        input,
        mut context,
        progress,
        created_at: _,
        expires_at: _,
        needs_confirm,
        relay_gate,
    } = job;
    let store = Arc::clone(&shared.store);
    let clock = Arc::clone(&shared.clock);
    let running = Arc::clone(&shared.running);
    let id = shared.id.clone();
    let owner = shared.owner.clone();
    let token_deadline = shared.token_deadline;
    let ttl_deadline = shared.ttl_deadline;
    let run_deadline = shared.run_deadline;
    let check = shared.options.check_interval_ms();

    // A token that expired before the task could start, or a cancel that came first: the
    // handler never runs.
    if let Some(stop) = due(
        token_deadline,
        ttl_deadline,
        Some(run_deadline),
        crate::clock::read_clock(&clock).await,
    )
    .or(running.reason())
    {
        return Outcome::Stopped(stop, Stage::NotStarted);
    }

    let exec_shared = Arc::clone(&shared);
    let mut execution = Box::pin(async move {
        if let Some(gate) = relay_gate {
            if let Err(outcome) = run_relay_gate(&exec_shared, gate, &mut context).await {
                return outcome;
            }
        } else if needs_confirm {
            if let Err(outcome) = ask_confirm_in_task(&exec_shared).await {
                return outcome;
            }
        }
        let pre_exec = match exec_shared.running.reason() {
            Some(stop) => Some(stop),
            None => due(
                exec_shared.token_deadline,
                exec_shared.ttl_deadline,
                Some(exec_shared.run_deadline),
                crate::clock::read_clock(&exec_shared.clock).await,
            ),
        };
        if let Some(stop) = pre_exec {
            exec_shared.running.stop(stop);
            return Outcome::Stopped(stop, Stage::NotStarted);
        }
        if !allow_input {
            exec_shared.handler_started.store(true, Ordering::SeqCst);
        }
        let result = registry
            .execute(&exec_shared.command, input, Some(context))
            .await;
        Outcome::Finished(Box::new(result))
    });

    let mut started = false;
    let mut stalled_question_key: Option<String> = None;
    let mut stalled_waiting_no_question = false;
    loop {
        if let Some(early) = shared.take_early_outcome() {
            return early;
        }
        let now = crate::clock::read_clock(&clock).await;
        let waiting = shared.waiting_for_input.load(Ordering::SeqCst);
        if waiting {
            // While an active question owns `waiting_for_input`, it enforces question expiry
            // (`unanswered`), token expiry, TTL, heartbeats and cancellation directly.
            // Still enforce hard stops and catch a stalled store past question or run expiry here.
            if let Some(stop) = due(token_deadline, ttl_deadline, None, now) {
                running.stop(stop);
            }
            if let Some(stop) = running.reason() {
                return Outcome::Stopped(stop, shared.current_stage());
            }
            let active = lock(&shared.active_question).clone();
            if let Some(question) = active {
                stalled_waiting_no_question = false;
                if now >= question.expires_at {
                    if stalled_question_key.as_deref() == Some(question.key.as_str()) {
                        return Outcome::Finished(Box::new(
                            shared.unanswered_result_for(&question),
                        ));
                    }
                    stalled_question_key = Some(question.key);
                } else {
                    stalled_question_key = None;
                }
            } else {
                stalled_question_key = None;
                // Waiting window without an active question (store I/O on `InputRequested` or
                // `Working`, or same-URL `HumanRelay` `Pending` wait): enforce `run_deadline` on
                // the second tick so stalled store I/O never outlives `maxRunMs`.
                if now >= run_deadline {
                    if stalled_waiting_no_question {
                        if shared.relay_pending_wait.load(Ordering::SeqCst)
                            && !shared.handler_started.load(Ordering::SeqCst)
                        {
                            return Outcome::Finished(Box::new(failure(confirm_unanswered_error(
                                &shared.command,
                            ))));
                        }
                        running.stop(Stop::RunTimeout);
                        return Outcome::Stopped(Stop::RunTimeout, shared.current_stage());
                    }
                    stalled_waiting_no_question = true;
                } else {
                    stalled_waiting_no_question = false;
                }
            }
        } else {
            stalled_question_key = None;
            stalled_waiting_no_question = false;
            if let Some(stop) = due(token_deadline, ttl_deadline, Some(run_deadline), now) {
                running.stop(stop);
            }
            if running.reason().is_none() {
                if let Some(message) = progress.take() {
                    let _ = store
                        .update(&id, &owner, TaskChange::Progress { message, at: now })
                        .await;
                }
                // The runner is alive: a host's shared store renews its lease.
                let _ = store.heartbeat(&id, &owner, now).await;
                // A cancellation recorded by another process, a record another process finished,
                // or a record that is gone.
                match store.get(&id, &owner).await {
                    Ok(Some(record)) if record.status.is_terminal() => running.stop(Stop::Lost),
                    Ok(Some(record)) if record.cancel_requested => running.stop(Stop::Cancelled),
                    Ok(Some(record)) if record.is_expired(now) => running.stop(Stop::TtlEnded),
                    Ok(None) => running.stop(Stop::TtlEnded),
                    _ => {}
                }
            }
            // Recheck deadlines after awaited store I/O so an expired run budget or token never
            // polls an unstarted handler (e.g. a mutation) with a stale clock reading.
            let after_io = crate::clock::read_clock(&clock).await;
            if let Some(stop) = due(token_deadline, ttl_deadline, Some(run_deadline), after_io) {
                running.stop(stop);
            }
            if let Some(stop) = running.reason() {
                if stop == Stop::RunTimeout
                    && shared.relay_pending_wait.load(Ordering::SeqCst)
                    && !shared.handler_started.load(Ordering::SeqCst)
                {
                    return Outcome::Finished(Box::new(failure(confirm_unanswered_error(
                        &shared.command,
                    ))));
                }
                let stage = if allow_input {
                    shared.current_stage()
                } else if started {
                    Stage::Running
                } else {
                    Stage::NotStarted
                };
                // Dropping the execution stops the handler at its next `.await` (or never polls it).
                return Outcome::Stopped(stop, stage);
            }
        }

        let after_now = crate::clock::read_clock(&clock).await;
        let budget = ttl_deadline.min(run_deadline);
        let nearest = token_deadline.map_or(budget, |token| token.min(budget));
        let until = u64::try_from(nearest.saturating_sub(after_now))
            .unwrap_or(0)
            .max(1);
        let wait = Duration::from_millis(check.min(until));
        let stopped = running.signal.cancelled();
        let tick = Box::pin(tokio::time::sleep(wait));
        started = true;
        match select(execution.as_mut(), select(stopped, tick)).await {
            Either::Left((outcome, _)) => {
                if let Some(early) = shared.take_early_outcome() {
                    return early;
                }
                match outcome {
                    Outcome::Finished(result) => {
                        let handler_ran =
                            !allow_input || shared.handler_started.load(Ordering::SeqCst);
                        if !handler_ran {
                            if let Some(stop) = running.reason() {
                                return Outcome::Stopped(stop, Stage::NotStarted);
                            }
                        }
                        let stop_due = due(
                            token_deadline,
                            ttl_deadline,
                            None,
                            crate::clock::read_clock(&clock).await,
                        );
                        if handler_ran {
                            return finished(stop_due, *result);
                        }
                        if let Some(stop) = stop_due {
                            return Outcome::Stopped(stop, Stage::NotStarted);
                        }
                        return Outcome::Finished(result);
                    }
                    other => return other,
                }
            }
            Either::Right(_) => continue,
        }
    }
}

/// Convert an inline confirmation deadline from the confirmation source clock into the task clock
/// domain. Samples `clock` BEFORE `source_now` so waiting on a slow/blocking task clock never
/// extends a confirmation that expired during the wait.
async fn convert_confirm_deadline(
    clock: &Arc<dyn Clock>,
    accepted_until_ms: i64,
    source_now: impl Fn() -> i64,
) -> i64 {
    let task_now = crate::clock::read_clock(clock).await;
    let remaining = accepted_until_ms.saturating_sub(source_now());
    if remaining <= 0 {
        i64::MIN
    } else {
        task_now.saturating_add(remaining.min(DEFAULT_TASK_FORM_TIMEOUT_MS as i64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_is_due_before_the_ttl_and_run_timeout() {
        assert_eq!(due(Some(10), 10, Some(10), 10), Some(Stop::TokenExpired));
        assert_eq!(due(Some(20), 10, Some(10), 10), Some(Stop::TtlEnded));
        assert_eq!(due(Some(20), 20, Some(10), 10), Some(Stop::RunTimeout));
        assert_eq!(due(None, 20, None, 10), None);
        assert_eq!(due(None, 10, Some(15), 9), None);
        assert_eq!(due(Some(10), 20, Some(15), 9), None);
    }

    #[test]
    fn a_late_cancel_keeps_a_finished_result_and_a_late_token_does_not() {
        let result = || crate::success(json!(1));
        assert!(matches!(finished(None, result()), Outcome::Finished(_)));
        assert!(matches!(
            finished(Some(Stop::TokenExpired), result()),
            Outcome::Stopped(Stop::TokenExpired, Stage::Finished)
        ));
        assert!(matches!(
            finished(Some(Stop::TtlEnded), result()),
            Outcome::Stopped(Stop::TtlEnded, Stage::Finished)
        ));
    }

    #[tokio::test]
    async fn slow_blocking_task_clock_does_not_extend_expired_confirmation() {
        use std::sync::atomic::{AtomicI64, Ordering};

        // Confirmation source clock starts at 1_000 with an accepted deadline at 1_050 (50ms left).
        // The blocking task clock advances the source clock past 1_050 while "waiting" on I/O,
        // then returns its own post-wait timestamp (5_000).
        struct AdvancingBlockingClock {
            source_clock: Arc<AtomicI64>,
        }
        impl Clock for AdvancingBlockingClock {
            fn now(&self) -> i64 {
                self.source_clock.store(1_200, Ordering::SeqCst);
                5_000
            }

            fn may_block(&self) -> bool {
                true
            }
        }

        let source_clock = Arc::new(AtomicI64::new(1_000));
        let task_clock: Arc<dyn Clock> = Arc::new(AdvancingBlockingClock {
            source_clock: Arc::clone(&source_clock),
        });
        let source_reader = Arc::clone(&source_clock);
        let valid_until = convert_confirm_deadline(&task_clock, 1_050, move || {
            source_reader.load(Ordering::SeqCst)
        })
        .await;
        // Post-wait, `source_clock` is 1_200 > 1_050, so the confirmation MUST already be expired
        // under the handler-start check (`read_clock >= valid_until`).
        assert!(
            5_000 >= valid_until,
            "expired confirmation must not be extended past task clock (valid_until={valid_until})"
        );
        assert_eq!(valid_until, i64::MIN);
    }
}
