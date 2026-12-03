//! Task `input_required` gate driver (`spec/tasks.md`, "Asking a person in a task", pending
//! `tasks` profile 1.1; #2507): host-verified relay pre-check and runner loop, confirmation
//! elicitation loop, approval step runner, and atomic `handler-started` barrier.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::select;
use rmcp::model::{CallToolRequestParams, ClientCapabilities};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Map, Value};

use super::input_gate::{
    build_relay_prompt_request, confirm_declined_error, confirm_unanswered_error, new_question_key,
    prepare_relay_approval, relay_url_required_error, PreparedRelayApproval,
};
use super::runtime::{due, lock, Outcome, Running, Stage, Stop};
use super::wire::internal;
use super::{
    TaskChange, TaskInputRequest, TaskInputResponse, TaskOptions, TaskOwner, TaskStore,
    DEFAULT_TASK_FORM_TIMEOUT_MS,
};
use crate::approval::relay::{
    AcceptedApproval, ApprovalRelayChannel, RoundAnswers, TaskApprovalStep, APPROVAL_INPUT_KEY,
};
use crate::server::confirmations::{
    approval_requested_schema, confirm_requested_schema, is_modern,
};
use crate::server::human_relay::{
    self, HumanRelay, PendingListOutcome, RelayCall, RelayOutcome, RelayPrompt, RELAY_INPUT_KEY,
};
use crate::{
    error_codes, failure, Actor, Clock, CommandContext, CommandDefinition, CommandError,
    CommandRegistry, CommandResult, Recovery,
};

/// Which gate owns an active `input_required` question (used if a stalled store forces the
/// watchdog to finalize an unanswered question past its deadline).
#[derive(Clone)]
pub(crate) struct ActiveQuestion {
    pub(crate) key: String,
    pub(crate) expires_at: i64,
    pub(crate) is_approval: bool,
    pub(crate) approval_summary: Option<String>,
}

/// Shared state of a running task observed by `drive`, `before_task_handler`, the task approval
/// runner, and pre-executor gate loops.
pub(crate) struct JobShared {
    pub(crate) id: String,
    pub(crate) owner: TaskOwner,
    pub(crate) command: String,
    pub(crate) confirm_prompt: Option<String>,
    pub(crate) store: Arc<dyn TaskStore>,
    pub(crate) options: TaskOptions,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) running: Arc<Running>,
    pub(crate) token_deadline: Option<i64>,
    pub(crate) ttl_deadline: i64,
    pub(crate) run_deadline: i64,
    pub(crate) handler_started: AtomicBool,
    pub(crate) waiting_for_input: AtomicBool,
    pub(crate) relay_pending_wait: AtomicBool,
    pub(crate) active_question: Mutex<Option<ActiveQuestion>>,
    pub(crate) early_outcome: Mutex<Option<Outcome>>,
    pub(crate) confirm_valid_until: Mutex<Option<i64>>,
    pub(crate) used_keys: Mutex<HashSet<String>>,
}

impl JobShared {
    pub(crate) fn set_early_outcome(&self, outcome: Outcome) {
        let mut slot = lock(&self.early_outcome);
        if slot.is_none() {
            *slot = Some(outcome);
        }
    }

    pub(crate) fn take_early_outcome(&self) -> Option<Outcome> {
        lock(&self.early_outcome).take()
    }

    pub(crate) fn current_stage(&self) -> Stage {
        if self.handler_started.load(Ordering::SeqCst) {
            Stage::Running
        } else {
            Stage::NotStarted
        }
    }

    pub(crate) fn unanswered_result_for(&self, question: &ActiveQuestion) -> CommandResult<Value> {
        if question.is_approval {
            failure(approval_unanswered_error(
                &self.command,
                question.approval_summary.as_deref().unwrap_or(""),
            ))
        } else {
            failure(confirm_unanswered_error(&self.command))
        }
    }
}

/// Restores `waiting_for_input` and clears `active_question` when dropped (including on cancel).
struct WaitingGuard<'a> {
    shared: &'a JobShared,
    prev: bool,
    clear_question: bool,
}

impl<'a> WaitingGuard<'a> {
    fn enter(shared: &'a JobShared, question: Option<ActiveQuestion>) -> Self {
        let prev = shared.waiting_for_input.swap(true, Ordering::SeqCst);
        let clear_question = question.is_some();
        if let Some(question) = question {
            *lock(&shared.active_question) = Some(question);
        }
        Self {
            shared,
            prev,
            clear_question,
        }
    }
}

impl Drop for WaitingGuard<'_> {
    fn drop(&mut self) {
        if self.clear_question {
            *lock(&self.shared.active_question) = None;
        }
        self.shared
            .waiting_for_input
            .store(self.prev, Ordering::SeqCst);
    }
}

/// Host-verified relay job carried from `start_task` into the background task runner.
pub(crate) struct TaskRelayJob {
    pub(crate) relay: Arc<dyn HumanRelay>,
    pub(crate) call: RelayCall,
    pub(crate) actor: Option<Actor>,
    pub(crate) credentials_binding: String,
    pub(crate) initial_prompt: Option<RelayPrompt>,
}

/// Result of pre-checking a host-verified task command before creating the task record.
pub(crate) enum PrecheckRelay {
    Error(CommandError),
    Approved(PreparedRelayApproval),
    Ask(Box<TaskRelayJob>),
}

/// Pre-check a host-verified command before creating a task (`spec/tasks.md`, "Before the task is
/// created").
#[allow(clippy::too_many_arguments)]
pub(crate) async fn precheck_host_verified(
    relay: Option<&Arc<dyn HumanRelay>>,
    registry: &CommandRegistry,
    command: &CommandDefinition,
    validated_input: &Value,
    request: &CallToolRequestParams,
    req_context: &RequestContext<RoleServer>,
    execution_context: &CommandContext,
) -> Result<PrecheckRelay, ErrorData> {
    let name = command.name.clone();
    let names = std::slice::from_ref(&name);
    let Some(relay) = relay else {
        return Ok(PrecheckRelay::Error(human_relay::unrelayable(names, false)));
    };
    if !is_modern(req_context) {
        return Ok(PrecheckRelay::Error(human_relay::unrelayable(names, true)));
    }
    let Ok(creds_binding) = crate::credentials_binding(execution_context.credentials.as_deref())
    else {
        return Err(internal());
    };
    let input_digest = match crate::input_digest(validated_input) {
        Ok(digest) => digest,
        Err(message) => {
            return Ok(PrecheckRelay::Error(
                CommandError::new(error_codes::VALIDATION_ERROR, message.to_string())
                    .with_suggestion("Pass plain JSON input: integers within ±2^53")
                    .with_retryable(false),
            ));
        }
    };
    let mut relay_context = execution_context.clone();
    relay_context.server_mut().approval_relay = None;
    if let Err(error) = registry.validate_context_fields(&name, &mut relay_context) {
        return Ok(PrecheckRelay::Error(*error));
    }

    let capabilities: Option<ClientCapabilities> = req_context.client_capabilities();
    let call = RelayCall::new(
        name.clone(),
        input_digest,
        execution_context.actor.clone(),
        execution_context.credentials.clone(),
        capabilities,
    )
    .with_input(validated_input.clone())
    .with_context(relay_context);

    let answer = match (&request.input_responses, &request.request_state) {
        (Some(responses), Some(state)) => Some((
            responses
                .get(RELAY_INPUT_KEY)
                .and_then(|response| response["action"].as_str())
                .map(str::to_owned),
            state,
        )),
        _ => None,
    };

    if let Some((Some("decline" | "cancel"), _)) = answer
        .as_ref()
        .map(|(action, state)| (action.as_deref(), state))
    {
        return Ok(PrecheckRelay::Error(confirm_declined_error(&name)));
    }

    let can_url = call.supports_url_elicitation();

    // Without URL mode, pending_list answers first when present (`spec/tasks.md`).
    if !can_url {
        if let Some(found) = relay.pending_list(&call).await {
            return match found {
                Ok(PendingListOutcome::Approved { decision_id }) => {
                    let prepared = prepare_relay_approval(
                        relay,
                        decision_id,
                        &call,
                        execution_context.actor.as_ref(),
                        &creds_binding,
                    )
                    .await
                    .ok_or_else(internal)?;
                    Ok(PrecheckRelay::Approved(prepared))
                }
                Ok(PendingListOutcome::Declined) => {
                    Ok(PrecheckRelay::Error(confirm_declined_error(&name)))
                }
                Ok(PendingListOutcome::Pending(pending)) => {
                    let error =
                        human_relay::pending_refusal_error(&name, pending).ok_or_else(internal)?;
                    Ok(PrecheckRelay::Error(error))
                }
                Err(error) => Ok(PrecheckRelay::Error(error)),
            };
        }
    }

    // Carried relay answer (`accept` + `requestState`): call `resume` before task creation.
    if let Some((Some("accept"), state)) = answer
        .as_ref()
        .map(|(action, state)| (action.as_deref(), state))
    {
        match relay.resume(state, &call).await {
            RelayOutcome::Approved { decision_id } => {
                let prepared = prepare_relay_approval(
                    relay,
                    decision_id,
                    &call,
                    execution_context.actor.as_ref(),
                    &creds_binding,
                )
                .await
                .ok_or_else(internal)?;
                return Ok(PrecheckRelay::Approved(prepared));
            }
            RelayOutcome::Declined => {
                return Ok(PrecheckRelay::Error(confirm_declined_error(&name)));
            }
            RelayOutcome::Pending(prompt) => {
                if !can_url {
                    return Ok(PrecheckRelay::Error(relay_url_required_error(&name)));
                }
                let (validated_prompt, _) =
                    build_relay_prompt_request(prompt).ok_or_else(internal)?;
                return Ok(PrecheckRelay::Ask(Box::new(TaskRelayJob {
                    relay: Arc::clone(relay),
                    call,
                    actor: execution_context.actor.clone(),
                    credentials_binding: creds_binding,
                    initial_prompt: Some(validated_prompt),
                })));
            }
            RelayOutcome::Invalid => {}
        }
    }

    if !can_url {
        return match relay.begin(&call).await {
            Err(error) => Ok(PrecheckRelay::Error(error)),
            Ok(_) => Ok(PrecheckRelay::Error(relay_url_required_error(&name))),
        };
    }

    // URL mode declared: defer `relay.begin` until the runner runs after `store.create_for`.
    Ok(PrecheckRelay::Ask(Box::new(TaskRelayJob {
        relay: Arc::clone(relay),
        call,
        actor: execution_context.actor.clone(),
        credentials_binding: creds_binding,
        initial_prompt: None,
    })))
}

/// Rebind a background relay job's `RelayCall::context` to the task-owned context (with the live
/// task cancellation signal) after `store.create_for`.
pub(crate) fn rebind_relay_gate(
    gate: &mut TaskRelayJob,
    registry: &CommandRegistry,
    task_context: &CommandContext,
) {
    let mut relay_context = task_context.clone();
    relay_context.server_mut().approval_relay = None;
    let _ = registry.validate_context_fields(&gate.call.command, &mut relay_context);
    gate.call.context = relay_context;
}

enum AskedOutcome {
    Answered {
        response: TaskInputResponse,
        asked_at: i64,
    },
    Unanswered,
    Internal,
    Stopped(Stop),
}

struct AskParams {
    gate: &'static str,
    request: TaskInputRequest,
    private_state: Option<Map<String, Value>>,
    status_message: String,
    question_deadline: i64,
    approval_summary: Option<String>,
}

async fn ask_question(shared: &JobShared, params: AskParams) -> AskedOutcome {
    let asked_at = crate::clock::read_clock(&shared.clock).await;
    if let Some(stop) = due(shared.token_deadline, shared.ttl_deadline, None, asked_at) {
        shared.running.stop(stop);
        return AskedOutcome::Stopped(stop);
    }
    if let Some(stop) = shared.running.reason() {
        return AskedOutcome::Stopped(stop);
    }
    let form_cap = if params.request.mode() == Some("form") {
        asked_at.saturating_add(DEFAULT_TASK_FORM_TIMEOUT_MS as i64)
    } else {
        i64::MAX
    };
    let effective_expires_at = params
        .question_deadline
        .min(form_cap)
        .min(shared.run_deadline)
        .min(shared.ttl_deadline)
        .min(shared.token_deadline.unwrap_or(i64::MAX));
    if asked_at >= effective_expires_at {
        return AskedOutcome::Unanswered;
    }

    let key = {
        let mut used = lock(&shared.used_keys);
        match new_question_key(params.gate, &mut used) {
            Ok(key) => key,
            Err(_) => {
                shared.set_early_outcome(Outcome::Internal);
                return AskedOutcome::Internal;
            }
        }
    };

    let applied = match shared
        .store
        .apply_update(
            &shared.id,
            &shared.owner,
            TaskChange::InputRequested {
                key: key.clone(),
                request: params.request,
                private_state: params.private_state,
                expires_at: effective_expires_at,
                status_message: params.status_message,
                at: asked_at,
            },
        )
        .await
    {
        Ok(applied) => applied,
        Err(_) => {
            shared.set_early_outcome(Outcome::Internal);
            return AskedOutcome::Internal;
        }
    };

    if applied == Some(false) {
        return match classify_refused_update(shared, asked_at).await {
            Outcome::Stopped(stop, _) => {
                shared.running.stop(stop);
                AskedOutcome::Stopped(stop)
            }
            Outcome::Internal => {
                shared.set_early_outcome(Outcome::Internal);
                AskedOutcome::Internal
            }
            Outcome::Finished(_) => {
                shared.set_early_outcome(Outcome::Internal);
                AskedOutcome::Internal
            }
        };
    }

    let _guard = WaitingGuard::enter(
        shared,
        Some(ActiveQuestion {
            key: key.clone(),
            expires_at: effective_expires_at,
            is_approval: params.gate == "approval",
            approval_summary: params.approval_summary,
        }),
    );

    let check = shared.options.check_interval_ms();
    loop {
        // Register input wakeup BEFORE reading the store so no concurrent `tasks/update` or
        // `tasks/cancel` notification can be lost between `store.get` and awaiting.
        let notified = shared.running.input_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let now = crate::clock::read_clock(&shared.clock).await;
        if let Some(stop) = shared.running.reason() {
            return AskedOutcome::Stopped(stop);
        }
        if let Some(stop) = due(shared.token_deadline, shared.ttl_deadline, None, now) {
            shared.running.stop(stop);
            return AskedOutcome::Stopped(stop);
        }

        let _ = shared.store.heartbeat(&shared.id, &shared.owner, now).await;
        match shared.store.get(&shared.id, &shared.owner).await {
            Ok(None) => {
                shared.running.stop(Stop::TtlEnded);
                return AskedOutcome::Stopped(Stop::TtlEnded);
            }
            Ok(Some(current)) if current.is_expired(now) => {
                shared.running.stop(Stop::TtlEnded);
                return AskedOutcome::Stopped(Stop::TtlEnded);
            }
            Ok(Some(current)) if current.status.is_terminal() => {
                shared.running.stop(Stop::Lost);
                return AskedOutcome::Stopped(Stop::Lost);
            }
            Ok(Some(current)) if current.cancel_requested => {
                shared.running.stop(Stop::Cancelled);
                return AskedOutcome::Stopped(Stop::Cancelled);
            }
            Ok(Some(current)) => {
                if let Some(answered) = current.answered_input {
                    if answered.key == key {
                        return AskedOutcome::Answered {
                            response: answered.response,
                            asked_at,
                        };
                    }
                }
            }
            Err(_) => {
                // Transient store read failure: retry on next tick.
            }
        }

        let after_now = crate::clock::read_clock(&shared.clock).await;
        if let Some(stop) = shared.running.reason() {
            return AskedOutcome::Stopped(stop);
        }
        if let Some(stop) = due(shared.token_deadline, shared.ttl_deadline, None, after_now) {
            shared.running.stop(stop);
            return AskedOutcome::Stopped(stop);
        }
        if after_now >= effective_expires_at {
            return AskedOutcome::Unanswered;
        }

        let until = u64::try_from(effective_expires_at.saturating_sub(after_now))
            .unwrap_or(0)
            .max(1);
        let wait = Duration::from_millis(check.min(until));
        let tick = Box::pin(tokio::time::sleep(wait));
        let _ = select(notified, tick).await;
    }
}

/// Classify a store refusal (`apply_update -> Ok(Some(false))`) by inspecting the stored record.
/// Only returns `Stop::Cancelled` when `cancel_requested` is actually set; an unexplained store
/// refusal or read failure returns `Outcome::Internal` so misconfigured stores fail visibly.
async fn classify_refused_update(shared: &JobShared, now: i64) -> Outcome {
    match shared.store.get(&shared.id, &shared.owner).await {
        Ok(Some(current)) if current.is_expired(now) => {
            Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted)
        }
        Ok(Some(current)) if current.status.is_terminal() => {
            Outcome::Stopped(Stop::Lost, Stage::NotStarted)
        }
        Ok(Some(current)) if current.cancel_requested => {
            Outcome::Stopped(Stop::Cancelled, Stage::NotStarted)
        }
        Ok(None) => Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted),
        Ok(Some(_)) | Err(_) => Outcome::Internal,
    }
}

/// Apply `TaskChange::Working` and handle atomic refusals as well as legacy stores (`Ok(None)`)
/// by re-reading the record so a remote cancellation is observed before spending an approval
/// nonce or invoking relay `resume`.
async fn apply_working_transition(shared: &JobShared) -> Result<(), Outcome> {
    let now = crate::clock::read_clock(&shared.clock).await;
    match shared
        .store
        .apply_update(&shared.id, &shared.owner, TaskChange::Working { at: now })
        .await
    {
        Ok(Some(true)) => Ok(()),
        Ok(Some(false)) => {
            let outcome = classify_refused_update(shared, now).await;
            match outcome {
                Outcome::Stopped(stop, _) => {
                    shared.running.stop(stop);
                    Err(Outcome::Stopped(stop, Stage::NotStarted))
                }
                _ => {
                    shared.set_early_outcome(Outcome::Internal);
                    Err(Outcome::Internal)
                }
            }
        }
        Ok(None) => match shared.store.get(&shared.id, &shared.owner).await {
            Err(_) => {
                shared.set_early_outcome(Outcome::Internal);
                Err(Outcome::Internal)
            }
            Ok(None) => {
                shared.running.stop(Stop::TtlEnded);
                Err(Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted))
            }
            Ok(Some(current)) if current.is_expired(now) => {
                shared.running.stop(Stop::TtlEnded);
                Err(Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted))
            }
            Ok(Some(current)) if current.status.is_terminal() => {
                shared.running.stop(Stop::Lost);
                Err(Outcome::Stopped(Stop::Lost, Stage::NotStarted))
            }
            Ok(Some(current)) if current.cancel_requested => {
                shared.running.stop(Stop::Cancelled);
                Err(Outcome::Stopped(Stop::Cancelled, Stage::NotStarted))
            }
            Ok(Some(_)) => Ok(()),
        },
        Err(_) => {
            shared.set_early_outcome(Outcome::Internal);
            Err(Outcome::Internal)
        }
    }
}

/// Ask confirmation inside a running task (`spec/tasks.md`, "Asking").
pub(crate) async fn ask_confirm_in_task(shared: &JobShared) -> Result<(), Outcome> {
    let _guard = WaitingGuard::enter(shared, None);
    let mut private_state = Map::new();
    private_state.insert("gate".into(), json!("confirm"));
    let asked = ask_question(
        shared,
        AskParams {
            gate: "confirm",
            request: TaskInputRequest::form(
                shared.confirm_prompt.clone().unwrap_or_default(),
                confirm_requested_schema(),
            ),
            private_state: Some(private_state),
            status_message: format!("Waiting for confirmation of '{}'", shared.command),
            question_deadline: crate::clock::read_clock(&shared.clock)
                .await
                .saturating_add(DEFAULT_TASK_FORM_TIMEOUT_MS as i64),
            approval_summary: None,
        },
    )
    .await;
    match asked {
        AskedOutcome::Internal => {
            shared.set_early_outcome(Outcome::Internal);
            return Err(Outcome::Internal);
        }
        AskedOutcome::Stopped(stop) => {
            return Err(Outcome::Stopped(stop, Stage::NotStarted));
        }
        AskedOutcome::Unanswered => {
            let outcome =
                Outcome::Finished(Box::new(failure(confirm_unanswered_error(&shared.command))));
            shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                confirm_unanswered_error(&shared.command),
            ))));
            return Err(outcome);
        }
        AskedOutcome::Answered { response, asked_at } => {
            let confirmed = response.action == "accept"
                && response.content.as_ref().and_then(|c| c.get("confirm"))
                    == Some(&Value::Bool(true));
            if !confirmed {
                shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                    confirm_declined_error(&shared.command),
                ))));
                return Err(Outcome::Finished(Box::new(failure(
                    confirm_declined_error(&shared.command),
                ))));
            }
            *lock(&shared.confirm_valid_until) =
                Some(asked_at.saturating_add(DEFAULT_TASK_FORM_TIMEOUT_MS as i64));
        }
    }

    apply_working_transition(shared).await
}

async fn begin_relay_prompt(
    shared: &JobShared,
    gate: &TaskRelayJob,
) -> Result<(RelayPrompt, TaskInputRequest), Outcome> {
    if let Some(stop) = shared.running.reason() {
        return Err(Outcome::Stopped(stop, Stage::NotStarted));
    }
    let result = gate.relay.begin(&gate.call).await;
    if let Some(stop) = shared.running.reason() {
        return Err(Outcome::Stopped(stop, Stage::NotStarted));
    }
    match result {
        Ok(prompt) => build_relay_prompt_request(prompt).ok_or(Outcome::Internal),
        Err(error) => Err(Outcome::Finished(Box::new(failure(error)))),
    }
}

/// Drive the host-verified relay loop inside a running task (`spec/tasks.md`, "Asking").
pub(crate) async fn run_relay_gate(
    shared: &JobShared,
    mut gate: TaskRelayJob,
    context: &mut CommandContext,
) -> Result<(), Outcome> {
    let mut current = match gate.initial_prompt.take() {
        Some(prompt) => build_relay_prompt_request(prompt).ok_or(Outcome::Internal)?,
        None => begin_relay_prompt(shared, &gate).await?,
    };

    loop {
        let asked_url = current.0.url.clone();
        let mut state_to_resume = current.0.state.clone();
        {
            let _guard = WaitingGuard::enter(shared, None);
            let mut private_state = Map::new();
            private_state.insert("gate".into(), json!("relay"));
            private_state.insert("state".into(), json!(state_to_resume));
            let asked = ask_question(
                shared,
                AskParams {
                    gate: "relay",
                    request: current.1,
                    private_state: Some(private_state),
                    status_message: format!("Waiting for confirmation of '{}'", shared.command),
                    question_deadline: shared.run_deadline,
                    approval_summary: None,
                },
            )
            .await;
            match asked {
                AskedOutcome::Internal => {
                    shared.set_early_outcome(Outcome::Internal);
                    return Err(Outcome::Internal);
                }
                AskedOutcome::Stopped(stop) => {
                    return Err(Outcome::Stopped(stop, Stage::NotStarted));
                }
                AskedOutcome::Unanswered => {
                    shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                        confirm_unanswered_error(&shared.command),
                    ))));
                    return Err(Outcome::Finished(Box::new(failure(
                        confirm_unanswered_error(&shared.command),
                    ))));
                }
                AskedOutcome::Answered { response, .. } => {
                    if response.action != "accept" {
                        shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                            confirm_declined_error(&shared.command),
                        ))));
                        return Err(Outcome::Finished(Box::new(failure(
                            confirm_declined_error(&shared.command),
                        ))));
                    }
                }
            }
            apply_working_transition(shared).await?;
        }

        // Inner loop: call `resume` and poll same-URL `Pending` without re-asking the person.
        // Deadlines, heartbeats, and cancellation are checked BEFORE every `resume` call so a
        // single-use decision is never spent past expiry or cancellation.
        struct ClearPendingWait<'a>(&'a JobShared);
        impl Drop for ClearPendingWait<'_> {
            fn drop(&mut self) {
                self.0.relay_pending_wait.store(false, Ordering::SeqCst);
                self.0.waiting_for_input.store(false, Ordering::SeqCst);
            }
        }
        let _clear_pending = ClearPendingWait(shared);

        loop {
            let check_now = crate::clock::read_clock(&shared.clock).await;
            if let Some(stop) = shared.running.reason() {
                return Err(Outcome::Stopped(stop, Stage::NotStarted));
            }
            if let Some(stop) = due(shared.token_deadline, shared.ttl_deadline, None, check_now) {
                shared.running.stop(stop);
                return Err(Outcome::Stopped(stop, Stage::NotStarted));
            }
            if check_now >= shared.run_deadline {
                shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                    confirm_unanswered_error(&shared.command),
                ))));
                return Err(Outcome::Finished(Box::new(failure(
                    confirm_unanswered_error(&shared.command),
                ))));
            }
            let _ = shared
                .store
                .heartbeat(&shared.id, &shared.owner, check_now)
                .await;
            match shared.store.get(&shared.id, &shared.owner).await {
                Ok(None) => {
                    shared.running.stop(Stop::TtlEnded);
                    return Err(Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted));
                }
                Ok(Some(stored)) if stored.is_expired(check_now) => {
                    shared.running.stop(Stop::TtlEnded);
                    return Err(Outcome::Stopped(Stop::TtlEnded, Stage::NotStarted));
                }
                Ok(Some(stored)) if stored.status.is_terminal() => {
                    shared.running.stop(Stop::Lost);
                    return Err(Outcome::Stopped(Stop::Lost, Stage::NotStarted));
                }
                Ok(Some(stored)) if stored.cancel_requested => {
                    shared.running.stop(Stop::Cancelled);
                    return Err(Outcome::Stopped(Stop::Cancelled, Stage::NotStarted));
                }
                Ok(Some(_)) | Err(_) => {}
            }
            let after_check = crate::clock::read_clock(&shared.clock).await;
            if let Some(stop) = shared.running.reason().or_else(|| {
                due(
                    shared.token_deadline,
                    shared.ttl_deadline,
                    None,
                    after_check,
                )
            }) {
                shared.running.stop(stop);
                return Err(Outcome::Stopped(stop, Stage::NotStarted));
            }
            if after_check >= shared.run_deadline {
                shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                    confirm_unanswered_error(&shared.command),
                ))));
                return Err(Outcome::Finished(Box::new(failure(
                    confirm_unanswered_error(&shared.command),
                ))));
            }

            // Yield supervision to `drive` while awaiting `relay.resume`.
            shared.waiting_for_input.store(false, Ordering::SeqCst);
            let outcome = gate.relay.resume(&state_to_resume, &gate.call).await;
            let stop_after_resume = match shared.running.reason() {
                Some(stop) => Some(stop),
                None => due(
                    shared.token_deadline,
                    shared.ttl_deadline,
                    None,
                    crate::clock::read_clock(&shared.clock).await,
                ),
            };
            if let Some(stop) = stop_after_resume {
                shared.running.stop(stop);
                return Err(Outcome::Stopped(stop, Stage::NotStarted));
            }
            // Clear same-URL pending wait now that `resume` resolved; the same-URL `Pending`
            // branch sets it again before sleeping, while `Approved` / `Invalid` run under
            // standard run-timeout semantics.
            shared.relay_pending_wait.store(false, Ordering::SeqCst);

            match outcome {
                RelayOutcome::Approved { decision_id } => {
                    let prepared = prepare_relay_approval(
                        &gate.relay,
                        decision_id,
                        &gate.call,
                        gate.actor.as_ref(),
                        &gate.credentials_binding,
                    )
                    .await
                    .ok_or(Outcome::Internal)?;
                    if let Some(stop) = shared.running.reason() {
                        return Err(Outcome::Stopped(stop, Stage::NotStarted));
                    }
                    context.server_mut().approval_relay = None;
                    context.server_mut().relay_evidence = Some(Arc::new(prepared.evidence));
                    context.extra.extend(prepared.extra);
                    return apply_working_transition(shared).await;
                }
                RelayOutcome::Declined => {
                    return Err(Outcome::Finished(Box::new(failure(
                        confirm_declined_error(&shared.command),
                    ))));
                }
                RelayOutcome::Invalid => {
                    current = begin_relay_prompt(shared, &gate).await?;
                    break;
                }
                RelayOutcome::Pending(next_prompt) => {
                    let next_built =
                        build_relay_prompt_request(next_prompt).ok_or(Outcome::Internal)?;
                    if next_built.0.url != asked_url {
                        current = next_built;
                        break;
                    }
                    // Same URL: stay `working` with a waiting statusMessage and poll `resume` at
                    // the check interval without re-asking the person.
                    shared.waiting_for_input.store(true, Ordering::SeqCst);
                    shared.relay_pending_wait.store(true, Ordering::SeqCst);
                    state_to_resume = next_built.0.state;
                    let now = crate::clock::read_clock(&shared.clock).await;
                    let _ = shared
                        .store
                        .apply_update(
                            &shared.id,
                            &shared.owner,
                            TaskChange::Progress {
                                message: format!("Waiting for decision on '{}'", shared.command),
                                at: now,
                            },
                        )
                        .await;
                    let nearest = shared
                        .run_deadline
                        .min(shared.ttl_deadline)
                        .min(shared.token_deadline.unwrap_or(i64::MAX));
                    let until = u64::try_from(nearest.saturating_sub(now))
                        .unwrap_or(0)
                        .max(1);
                    let wait = Duration::from_millis(shared.options.check_interval_ms().min(until));
                    let stopped = shared.running.signal.cancelled();
                    let tick = Box::pin(tokio::time::sleep(wait));
                    let _ = select(stopped, tick).await;
                }
            }
        }
    }
}

/// Atomic `handler-started` barrier (plus re-confirmation check if an earlier confirmation lapsed
/// during middleware execution) run immediately before a task's handler runs (`spec/tasks.md`).
pub(crate) async fn mark_handler_started(shared: &JobShared) -> bool {
    // Re-ask confirmation if an earlier confirmation stopped counting while middleware ran.
    let mut now = crate::clock::read_clock(&shared.clock).await;
    let confirm_expired = match *lock(&shared.confirm_valid_until) {
        Some(until) => now >= until,
        None => false,
    };
    if confirm_expired {
        if let Err(outcome) = ask_confirm_in_task(shared).await {
            shared.set_early_outcome(outcome);
            return false;
        }
        now = crate::clock::read_clock(&shared.clock).await;
    }
    if let Some(until) = *lock(&shared.confirm_valid_until) {
        if now >= until {
            shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                confirm_unanswered_error(&shared.command),
            ))));
            return false;
        }
    }
    if let Some(stop) = due(
        shared.token_deadline,
        shared.ttl_deadline,
        Some(shared.run_deadline),
        now,
    ) {
        shared.running.stop(stop);
        return false;
    }
    if shared.running.reason().is_some() {
        return false;
    }

    let applied = match shared
        .store
        .apply_update(
            &shared.id,
            &shared.owner,
            TaskChange::HandlerStarted { at: now },
        )
        .await
    {
        Ok(applied) => applied,
        Err(_) => {
            shared.set_early_outcome(Outcome::Internal);
            return false;
        }
    };

    if applied == Some(false) {
        match classify_refused_update(shared, now).await {
            Outcome::Stopped(stop, _) => shared.running.stop(stop),
            _ => shared.set_early_outcome(Outcome::Internal),
        }
        return false;
    }

    if applied.is_none() {
        // Legacy store implementing only `update`: re-read to confirm `handler_started == Some(true)`
        // without cancellation; surface read errors or unpersisted `handler_started` as internal
        // error (`-32603`) rather than silently cancelling.
        match shared.store.get(&shared.id, &shared.owner).await {
            Err(_) => {
                shared.set_early_outcome(Outcome::Internal);
                return false;
            }
            Ok(None) => {
                shared.running.stop(Stop::TtlEnded);
                return false;
            }
            Ok(Some(current)) if current.is_expired(now) => {
                shared.running.stop(Stop::TtlEnded);
                return false;
            }
            Ok(Some(current)) if current.status.is_terminal() => {
                shared.running.stop(Stop::Lost);
                return false;
            }
            Ok(Some(current)) if current.cancel_requested => {
                shared.running.stop(Stop::Cancelled);
                return false;
            }
            Ok(Some(current)) if current.handler_started != Some(true) => {
                shared.set_early_outcome(Outcome::Internal);
                return false;
            }
            Ok(Some(_)) => {}
        }
    }

    // Recheck stop signal, deadlines, and confirmation expiry after the store await so a delayed
    // `handler-started` acknowledgement never starts a handler after timeout, token expiry, or
    // confirmation expiry.
    let after_now = crate::clock::read_clock(&shared.clock).await;
    let stop_after_start = match shared.running.reason() {
        Some(stop) => Some(stop),
        None => due(
            shared.token_deadline,
            shared.ttl_deadline,
            Some(shared.run_deadline),
            after_now,
        ),
    };
    if let Some(stop) = stop_after_start {
        shared.running.stop(stop);
        return false;
    }
    if let Some(until) = *lock(&shared.confirm_valid_until) {
        if after_now >= until {
            shared.set_early_outcome(Outcome::Finished(Box::new(failure(
                confirm_unanswered_error(&shared.command),
            ))));
            return false;
        }
    }
    shared.handler_started.store(true, Ordering::SeqCst);
    true
}

/// Build the `ApprovalRelayChannel` for an `allow_input` task run, carrying any inline approval
/// answers from the creating call.
pub(crate) fn create_task_approval_relay(
    shared: Arc<JobShared>,
    initial_answers: Option<Arc<RoundAnswers>>,
) -> Arc<ApprovalRelayChannel> {
    let command = shared.command.clone();
    let initial = Arc::new(Mutex::new(initial_answers));
    let runner: crate::approval::relay::TaskApprovalRunner = Arc::new(move |step| {
        let shared = Arc::clone(&shared);
        let initial = Arc::clone(&initial);
        Box::pin(async move { run_approval_in_task(shared, initial, step).await })
    });
    Arc::new(ApprovalRelayChannel::for_task(command, runner))
}

enum InitialApproval {
    Missing,
    Decline,
    Accept(AcceptedApproval),
}

fn take_initial_approval(
    initial: &Mutex<Option<Arc<RoundAnswers>>>,
    bindings: &[String],
) -> InitialApproval {
    let Some(answers) = lock(initial).take() else {
        return InitialApproval::Missing;
    };
    let matches = |item: &&crate::approval::relay::Asked| {
        item.k == APPROVAL_INPUT_KEY && bindings.contains(&item.b)
    };
    if answers.declined.iter().any(|item| matches(&item)) {
        return InitialApproval::Decline;
    }
    match answers.accepted.iter().rev().find(matches) {
        Some(asked) => match (&asked.n, asked.x, &asked.m) {
            (Some(nonce), Some(expires_at), Some(mac)) => {
                InitialApproval::Accept(AcceptedApproval {
                    binding: asked.b.clone(),
                    nonce: nonce.clone(),
                    expires_at,
                    mac: mac.clone(),
                })
            }
            _ => InitialApproval::Missing,
        },
        None => InitialApproval::Missing,
    }
}

fn approval_declined_error(command_name: &str, summary: &str) -> CommandError {
    CommandError::new(
        error_codes::APPROVAL_REQUIRED,
        format!("The user did not approve {command_name}"),
    )
    .with_suggestion(
        "Do not run this again without asking the user first; the user chose not to approve it.",
    )
    .with_retryable(false)
    .with_recovery(Recovery::stop())
    .with_details(HashMap::from([
        ("summary".to_owned(), json!(summary)),
        ("reason".to_owned(), json!("declined")),
    ]))
}

fn approval_unanswered_error(command_name: &str, summary: &str) -> CommandError {
    CommandError::new(
        error_codes::APPROVAL_REQUIRED,
        format!("{command_name} was not approved in time"),
    )
    .with_suggestion(
        "No one answered the approval in time; start the task again once the person is ready.",
    )
    .with_retryable(false)
    .with_recovery(Recovery::external())
    .with_details(HashMap::from([
        ("summary".to_owned(), json!(summary)),
        ("reason".to_owned(), json!("unanswered")),
    ]))
}

async fn run_approval_in_task(
    shared: Arc<JobShared>,
    initial: Arc<Mutex<Option<Arc<RoundAnswers>>>>,
    step: TaskApprovalStep,
) -> CommandResult<Value> {
    let command_name = shared.command.clone();
    let mut retry_note: Option<&'static str> = None;

    match take_initial_approval(&initial, &step.bindings) {
        InitialApproval::Decline => {
            return failure(approval_declined_error(&command_name, &step.summary));
        }
        InitialApproval::Accept(accepted) => {
            let nonce = accepted.nonce.clone();
            let expires_at = accepted.expires_at;
            if (step.admit)(accepted).await {
                return (step.next)(nonce, expires_at).await;
            }
            retry_note =
                Some("The earlier approval expired or was already used; approve again to run it.");
        }
        InitialApproval::Missing => {}
    }

    loop {
        // Sample the task clock BEFORE issuing the approval hold so a slow/blocking task-clock
        // read can never extend the published question deadline past the hold's actual expiry.
        let task_now_before_hold = crate::clock::read_clock(&shared.clock).await;
        let (hold, hold_now) = match (step.make_hold)(retry_note.map(str::to_owned)).await {
            Ok(pair) => pair,
            Err(error) => return failure(*error),
        };
        let Some(question) = hold.questions.first().cloned() else {
            shared.set_early_outcome(Outcome::Internal);
            return failure(CommandError::internal("Approval question missing"));
        };
        // Project the hold's remaining TTL from the approval middleware's clock (`hold_now`) onto
        // the server's pre-hold task clock so distinct approval and task clocks never widen the
        // hold's lifetime.
        let hold_remaining_ms = question.expires_at.saturating_sub(hold_now);
        let task_approval_deadline = if hold_remaining_ms <= 0 {
            i64::MIN
        } else {
            task_now_before_hold
                .saturating_add(hold_remaining_ms.min(DEFAULT_TASK_FORM_TIMEOUT_MS as i64))
        };
        let asked_at;
        {
            let _guard = WaitingGuard::enter(&shared, None);
            let mut private_state = Map::new();
            private_state.insert("gate".into(), json!("approval"));
            private_state.insert("nonce".into(), json!(question.nonce));
            private_state.insert("expiresAt".into(), json!(question.expires_at));
            let asked = ask_question(
                &shared,
                AskParams {
                    gate: "approval",
                    request: TaskInputRequest::form(hold.message, approval_requested_schema()),
                    private_state: Some(private_state),
                    status_message: format!("Waiting for approval of '{command_name}'"),
                    question_deadline: task_approval_deadline,
                    approval_summary: Some(step.summary.clone()),
                },
            )
            .await;
            match asked {
                AskedOutcome::Internal | AskedOutcome::Stopped(_) => {
                    return failure(crate::commands::command_cancelled_error(&command_name));
                }
                AskedOutcome::Unanswered => {
                    let result = failure(approval_unanswered_error(&command_name, &step.summary));
                    shared.set_early_outcome(Outcome::Finished(Box::new(result.clone())));
                    return result;
                }
                AskedOutcome::Answered {
                    response,
                    asked_at: at,
                } => {
                    asked_at = at;
                    let approved = response.action == "accept"
                        && response.content.as_ref().and_then(|c| c.get("approve"))
                            == Some(&Value::Bool(true));
                    if !approved {
                        let result = failure(approval_declined_error(&command_name, &step.summary));
                        shared.set_early_outcome(Outcome::Finished(Box::new(result.clone())));
                        return result;
                    }
                }
            }
            if apply_working_transition(&shared).await.is_err() {
                return failure(crate::commands::command_cancelled_error(&command_name));
            }
        }

        let approval_form_deadline = task_approval_deadline
            .min(asked_at.saturating_add(DEFAULT_TASK_FORM_TIMEOUT_MS as i64));
        if crate::clock::read_clock(&shared.clock).await >= approval_form_deadline {
            retry_note =
                Some("The earlier approval expired or was already used; approve again to run it.");
            continue;
        }

        // If an earlier confirmation stopped counting while the approval waited, ask confirmation
        // again under a new key before admitting the approval (`spec/tasks.md`).
        let valid_until = *lock(&shared.confirm_valid_until);
        let confirm_expired = match valid_until {
            Some(until) => crate::clock::read_clock(&shared.clock).await >= until,
            None => false,
        };
        if confirm_expired {
            if let Err(outcome) = ask_confirm_in_task(&shared).await {
                shared.set_early_outcome(outcome);
                return failure(crate::commands::command_cancelled_error(&command_name));
            }
            if crate::clock::read_clock(&shared.clock).await >= approval_form_deadline {
                retry_note = Some(
                    "The earlier approval expired or was already used; approve again to run it.",
                );
                continue;
            }
        }

        let accepted = AcceptedApproval {
            binding: question.binding,
            nonce: question.nonce.clone(),
            expires_at: question.expires_at,
            mac: question.mac,
        };
        if (step.admit)(accepted).await {
            return (step.next)(question.nonce, question.expires_at).await;
        }
        retry_note =
            Some("The earlier approval expired or was already used; approve again to run it.");
    }
}
