//! Tool call routing: the meta-tools, grouped tools and command tools, as TypeScript's tool
//! router dispatches them.
//!
//! The context hook ([`super::context_hook`]) runs first, once per call, before the tool is
//! looked up and before the confirmation gate; a refusal answers the call whatever its name.
//! The request's declared context fields (`spec/context-fields.md`) are then added from `_meta`
//! for each name the hook did not set. Every route then ends in
//! [`CommandRegistry::execute`](crate::CommandRegistry::execute)
//! (directly, or for each batch item or pipeline step) with the hook's context, on which the
//! server re-asserts interface `mcp`, the remote flag (under which an unexposed command is
//! indistinguishable from an unknown one, D4), a trace ID, its default actor, clock and random
//! source, and the request's active context, which the hook cannot set. The confirmation gate
//! sees every command a call would run before any of them runs, and the registry's middleware
//! (the approval middleware among them) wraps each execution. No route reaches a command that a
//! direct tool call could not.
//!
//! On an authorized server that filters its listings with a resolver, a command the resolver
//! hides from the caller (`spec/authorization.md`, M6, "Hidden commands") is looked up as a name
//! that does not exist on every route: the router's own lookups (a command's tool, a grouped
//! action, `afd-call`, the confirmation gate, the relay and task checks) and the registry's,
//! which every batch item and pipeline step reaches. So it gets an unknown name's answer before
//! its input is validated, and nothing else looks at it.
//!
//! A host-verified command goes to the host's relay instead of the confirmation gate
//! ([`super::human_relay`]), and only on a route to that one command: a batch or pipeline naming
//! one fails before any step runs. A call to one command that can carry a form elicitation also
//! binds the form-mode approval relay's channel to its context, which the approval middleware
//! claims ([`crate::ApprovalRelay::McpElicitation`]); a host-verified command never gets one.
//!
//! A call to one command that may run as a task becomes a task once every check above has passed,
//! when the request declares the Tasks extension ([`super::tasks`]); a batch or pipeline naming a
//! command that runs only as a task fails before any step runs.
//!
//! Every tool result carries the whole result as `structuredContent` next to the JSON text, as
//! TypeScript's `resultContent` does.

use std::collections::HashSet;
use std::sync::Arc;

use rmcp::model::{CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::commands::Visibility;
use crate::contexts::{not_in_context_error, ContextScope};
use crate::{
    error_codes, execute_pipeline_with_cancellation, failure, BatchRequest, CommandContext,
    CommandDefinition, CommandError, CommandExecutor, CommandResult, PipelineRequest, TaskSupport,
};

use super::approver::{self, ApproverDecision};
use super::authz;
use super::confirmations::{self, Acknowledgement, Decision, Round, Step};
use super::context_hook;
use super::human_relay::{self, RelayDecision, RelayGate};
use super::meta_argument;
use super::meta_tools;
use super::strategy::{command_action, command_group, ToolStrategy};
use super::tasks;
use super::McpServer;
use crate::approval::approver::ApproverCall;
use crate::approval::relay::{ApprovalRelayChannel, RoundAnswers};

mod up_front;

use up_front::{UpFrontCall, UpFrontOutcome};

/// How many approval questions a 2025 connection is asked in band for one call: one, and one more
/// when the first answer expired or was already used.
const LEGACY_APPROVAL_ROUNDS: usize = 2;

/// An opaque random trace ID (`spec/dispatch.md`, "Trace ids", T1).
pub(crate) fn trace_id() -> Result<Option<String>, String> {
    crate::canonical::new_trace_id()
}

/// The answer to a call whose confirmation state cannot be bound: a generic internal error that
/// names no one, as TypeScript and Python answer.
fn confirmation_internal() -> ErrorData {
    ErrorData::internal_error("Internal error", None)
}

fn internal(error: impl std::fmt::Display) -> ErrorData {
    ErrorData::internal_error(error.to_string(), None)
}

/// A tool result: the JSON as text content, the same JSON as `structuredContent` (when it is an
/// object, as every AFD result is), and `isError`.
pub(crate) fn tool_result(
    value: &impl Serialize,
    is_error: bool,
) -> Result<CallToolResponse, ErrorData> {
    let structured = serde_json::to_value(value).map_err(internal)?;
    let text = serde_json::to_string(&structured).map_err(internal)?;
    let content = vec![ContentBlock::text(text)];
    let mut result = if is_error {
        CallToolResult::error(content)
    } else {
        CallToolResult::success(content)
    };
    if structured.is_object() {
        result.structured_content = Some(structured);
    }
    Ok(result.into())
}

fn command_result(result: &CommandResult<Value>) -> Result<CallToolResponse, ErrorData> {
    tool_result(result, !result.success)
}

fn refused(error: CommandError) -> Result<CallToolResponse, ErrorData> {
    command_result(&failure(error))
}

/// The pipeline result of a request that runs no step: one synthetic failed step at index -1,
/// as TypeScript reports it.
fn pipeline_failure(error: &CommandError) -> Value {
    json!({
        "metadata": {
            "confidence": 0,
            "confidenceBreakdown": [],
            "reasoning": [],
            "warnings": [],
            "sources": [],
            "alternatives": [],
            "executionTimeMs": 0,
            "completedSteps": 0,
            "totalSteps": 0,
        },
        "steps": [{
            "index": -1,
            "command": "",
            "status": "failure",
            "executionTimeMs": 0,
            "error": error,
        }],
    })
}

fn batch_failure_with_atomic(
    error: CommandError,
    atomic: bool,
) -> Result<CallToolResponse, ErrorData> {
    let started_at = chrono::Utc::now().to_rfc3339();
    let mut failed = crate::create_failed_batch_result::<Value>(error, &started_at);
    if atomic {
        failed.summary.atomic = Some(true);
        failed.summary.rolled_back = Some(0);
        failed.summary.not_rolled_back = Some(Vec::new());
    }
    tool_result(&failed, true)
}

/// `args` without a top-level `confirm`, which the executors do not know.
fn without_confirm(mut args: Map<String, Value>) -> Map<String, Value> {
    args.remove("confirm");
    args
}

fn named(value: &Value) -> Acknowledgement {
    match value.as_array() {
        Some(names) => Acknowledgement::Names(
            names
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<HashSet<_>>(),
        ),
        None => Acknowledgement::None,
    }
}

fn flag(value: &Value) -> Acknowledgement {
    if value == &Value::Bool(true) {
        Acknowledgement::All
    } else {
        Acknowledgement::None
    }
}

fn input_or_empty(value: Option<&Value>) -> Value {
    match value {
        None | Some(Value::Null) => json!({}),
        Some(value) => value.clone(),
    }
}

/// One tool call being routed.
pub(crate) struct Call<'a> {
    server: &'a McpServer,
    request: &'a CallToolRequestParams,
    context: &'a RequestContext<RoleServer>,
    scope: Option<ContextScope>,
    /// The hook's context, with the server's invariants (see the module docs).
    base: CommandContext,
    /// The listing filter of an authorized caller (`spec/authorization.md`, M6, "Listing").
    visible: Option<Visibility>,
    /// Which commands exist for an authorized caller (M6, "Hidden commands"): any other is
    /// answered as a name that does not exist, on every route.
    known: Option<Visibility>,
    /// An approver client's call ("Approval evidence from an approver client"): on every
    /// execution context of this call, so its carried evidence is taken once.
    approver: Option<Arc<ApproverCall>>,
}

impl Call<'_> {
    fn active(&self) -> Option<String> {
        self.scope.as_ref().and_then(ContextScope::active)
    }

    /// MCP-exposed commands in the active context that the caller may see.
    fn callable(&self) -> Vec<Arc<CommandDefinition>> {
        let active = self.active();
        self.server
            .exposed_commands()
            .into_iter()
            .filter(|command| command.is_accessible_in_context(active.as_deref()))
            .filter(|command| self.shows(command))
            .collect()
    }

    /// Whether a listing shows `command` to this caller.
    fn shows(&self, command: &CommandDefinition) -> bool {
        self.visible
            .as_ref()
            .is_none_or(|visible| visible.allows(command))
    }

    /// Whether `command` exists for this caller (M6, "Hidden commands").
    fn knows(&self, command: &CommandDefinition) -> bool {
        self.known
            .as_ref()
            .is_none_or(|known| known.allows(command))
    }

    /// The MCP-exposed command named `name` that exists for this caller: every route looks a
    /// command up here, so one hidden from the caller follows an unknown name's path from the
    /// start.
    fn exposed(&self, name: &str) -> Option<Arc<CommandDefinition>> {
        self.server
            .inner
            .registry
            .get(name)
            .filter(|command| command.expose.mcp && self.knows(command))
    }

    /// The `COMMAND_NOT_IN_CONTEXT` result when `command` is outside the active context.
    fn denial(&self, command: &CommandDefinition) -> Option<Result<CallToolResponse, ErrorData>> {
        let active = self.active()?;
        if command.is_accessible_in_context(Some(&active)) {
            return None;
        }
        // Whether the caller can call a context command, the same test for the suggestion and
        // the recovery (`spec/recovery.md`, rule 2): served, existing for the caller and listed.
        let can = |name: &str| {
            self.exposed(name).is_some_and(|tool| {
                tool.is_accessible_in_context(Some(&active)) && self.shows(&tool)
            })
        };
        Some(refused(not_in_context_error(command, &active, can)))
    }

    /// The context every execution of this call starts from: the hook's context with the
    /// request's context scope and the tool surface `afd-help` reports, which only the server
    /// sets.
    fn execution_context(&self) -> CommandContext {
        let mut context = self.base.clone();
        context.context_scope = self.scope.clone();
        // Apply the server's default deadline without mutating `context.timeout_ms`, so
        // journal context digests match calls that supply no explicit per-call timeout and
        // `with_default_timeout_ms(None)` overrides any registry-level default.
        context.default_timeout_override = Some(self.server.inner.default_timeout_ms);
        let mut surface = self.server.tool_surface();
        // `afd-help` reports the first-class tools: only those this caller's list shows.
        if let (Some(names), Some(visible)) = (&surface.first_class_tools, &self.visible) {
            let registry = &self.server.inner.registry;
            let shown: Vec<String> = names
                .iter()
                .filter(|name| {
                    registry
                        .get(name)
                        .is_some_and(|command| visible.allows(&command))
                })
                .cloned()
                .collect();
            surface.first_class_tools = Some(Arc::new(shown));
        }
        surface.visible = self.visible.clone();
        let scope_check = authz::execution_check(self.server, context.credentials.as_ref());
        let server = context.server_mut();
        server.tool_surface = Some(surface);
        server.known = self.known.clone();
        server.approver = self.approver.clone();
        server.scope_check = scope_check;
        server.instance_guard = self.server.instance_guard();
        context
    }

    /// Context for an MCP Task run: keeps any explicit hook `timeout_ms`, otherwise lets the
    /// task's own `ttl_ms` govern execution rather than the inline server `default_timeout_ms`.
    fn task_execution_context(&self) -> CommandContext {
        let mut context = self.execution_context();
        context.default_timeout_override = Some(None);
        context
    }

    /// The call's principal binding (#532): who is calling, as the hook (and the verified
    /// credentials) left the context, so a state answered for one caller is never another's.
    /// `None` for credentials with an empty issuer, subject or client id (only host code could
    /// build them), which are never bound: no state is then read or minted.
    fn principal(&self) -> Option<String> {
        crate::principal_binding(self.base.actor.as_ref(), self.base.credentials.as_deref()).ok()
    }

    /// The round of this call, which runs `steps`: the answers its retry carries.
    async fn round(&self, steps: &[Step], principal: Option<&str>) -> Arc<Round> {
        let channel = self.channel(principal);
        let (clock, clock_now_ms) = match self.server.inner.task_clock.as_ref() {
            Some(clock) if confirmations::is_modern(self.context) => {
                let now = crate::clock::read_clock(clock).await;
                (Some(Arc::clone(clock)), Some(now))
            }
            _ => (None, None),
        };
        Arc::new(Round::new_with_clock(
            Arc::clone(&self.server.inner.confirmations),
            &channel,
            steps,
            clock,
            clock_now_ms,
        ))
    }

    fn channel<'a>(&'a self, principal: Option<&'a str>) -> confirmations::Channel<'a> {
        confirmations::Channel {
            request: self.request,
            context: self.context,
            legacy_back_channel: self.server.inner.legacy_back_channel,
            principal,
        }
    }

    async fn confirm(
        &self,
        steps: &[Step],
        acknowledged: Acknowledgement,
        how_to_acknowledge: &str,
        round: &Round,
        principal: Option<&str>,
    ) -> Decision {
        let registry = &self.server.inner.registry;
        let channel = self.channel(principal);
        confirmations::check(
            &self.server.inner.confirmations,
            steps,
            |name| {
                // A host-verified command is never confirmed with a form or an acknowledgement,
                // and a command hidden from the caller is never named in a prompt.
                registry
                    .get(name)
                    .filter(|command| {
                        command.expose.mcp && self.knows(command) && !command.is_host_verified()
                    })
                    .and_then(|command| command.confirm_prompt.clone())
            },
            acknowledged,
            how_to_acknowledge,
            &channel,
            round,
        )
        .await
    }

    /// The refusal of a batch or pipeline that names a host-verified command: only a call to that
    /// one command can be relayed, so nothing runs.
    fn host_verified_steps(&self, steps: &[Step]) -> Option<CommandError> {
        let mut names: Vec<String> = Vec::new();
        for step in steps {
            let host_verified = self
                .exposed(&step.command)
                .is_some_and(|command| command.is_host_verified());
            if host_verified && !names.contains(&step.command) {
                names.push(step.command.clone());
            }
        }
        (!names.is_empty())
            .then(|| human_relay::unrelayable(&names, self.server.inner.human_relay.is_some()))
    }

    /// S3's refusal of a call to `command` that the idempotency step would act on, from an HTTP
    /// caller the server cannot tell apart. Only a call that runs inline is one: a task run is not
    /// (S11), so an `optional` command is refused here only when it cannot become a task (tasks
    /// cannot tell the caller apart either, or the request does not declare the extension), and a
    /// `required` one is left to the tasks refusal in `dispatch`.
    fn unidentified_keyed_call(&self, command: &CommandDefinition) -> Option<CommandError> {
        let unidentified = self.base.server().idempotency_caller
            == Some(crate::idempotency::step::IdempotencyCaller::Http { identified: false });
        let inline = match self.server.task_support(command) {
            TaskSupport::Optional => {
                !tasks::declares_tasks(self.context)
                    || !self
                        .server
                        .identifies_caller(self.context, self.base.credentials.as_deref())
            }
            TaskSupport::Required => false,
            _ => true,
        };
        (unidentified
            && inline
            && self.base.idempotency_key.is_some()
            && command.idempotency == Some(crate::IdempotencySupport::Keyed))
        .then(crate::idempotency::unidentified_callers_error)
    }

    /// Whether this request can carry a form elicitation: a modern request that declares it, or
    /// a 2025 connection with a back channel whose client declared it.
    /// An approver's call never can: its token takes precedence over the relay ("Approval
    /// evidence from an approver client", rule 2).
    fn can_elicit(&self) -> bool {
        self.approver.is_none()
            && confirmations::allows_form_elicitation(self.context)
            && (confirmations::is_modern(self.context) || self.server.inner.legacy_back_channel)
    }

    /// Run a call that routes to the one command `command` with `input` as sent: as an MCP task
    /// when eligible (`spec/tasks.md`), else the host's relay for a host-verified command, else
    /// the confirmation gate and the form-mode approval relay.
    async fn single(
        &self,
        command: &CommandDefinition,
        input: Value,
        acknowledged: Acknowledgement,
        how_to_acknowledge: &str,
    ) -> Result<CallToolResponse, ErrorData> {
        let name = command.name.as_str();
        // A keyed call the step would act on, from a caller the server cannot tell apart, is
        // refused before any confirmation or relay (`spec/idempotency.md`, S3).
        if let Some(error) = self.unidentified_keyed_call(command) {
            return refused(error);
        }
        let support = self.server.task_support(command);
        if support.allows_task() {
            // No task without an owner that tells callers apart: an `optional` command runs
            // inline, and a `required` one, which cannot, is refused before anything runs.
            if !self
                .server
                .identifies_caller(self.context, self.base.credentials.as_deref())
            {
                if support == TaskSupport::Required {
                    return refused(tasks::unidentified_callers(&command.name));
                }
            } else if tasks::declares_tasks(self.context) {
                let principal = self.principal();
                let steps = [Step::new(name, input.clone())];
                let round = self.round(&steps, principal.as_deref()).await;
                return self
                    .server
                    .start_task(tasks::StartTaskCall {
                        command,
                        raw_input: input,
                        context: self.task_execution_context(),
                        request: self.request,
                        req_context: self.context,
                        acknowledged,
                        how_to_acknowledge,
                        round,
                    })
                    .await;
            } else if support == TaskSupport::Required {
                return Err(tasks::missing_capability());
            }
        }
        if command.is_host_verified() {
            let execution = self.execution_context();
            let gate = RelayGate {
                relay: self.server.inner.human_relay.as_ref(),
                request: self.request,
                context: self.context,
                registry: &self.server.inner.registry,
                command,
                execution: &execution,
            };
            return match human_relay::check(gate, input.clone()).await {
                RelayDecision::Proceed(evidence, extra) => {
                    let mut execution = execution;
                    execution.server_mut().relay_evidence = Some(Arc::new(evidence));
                    // The host's own fields for the approved call: never the request's, which
                    // reach `extra` only as declared context fields, and which these replace.
                    execution.extra.extend(extra);
                    command_result(
                        &self
                            .server
                            .inner
                            .registry
                            .execute(name, input, Some(execution))
                            .await,
                    )
                }
                RelayDecision::Refuse(error) => refused(error),
                RelayDecision::Ask(response) => Ok(response),
                RelayDecision::Internal => Err(confirmation_internal()),
            };
        }
        let principal = self.principal();
        let steps = [Step::new(name, input.clone())];
        let round = self.round(&steps, principal.as_deref()).await;
        match self
            .confirm(
                &steps,
                acknowledged,
                how_to_acknowledge,
                &round,
                principal.as_deref(),
            )
            .await
        {
            Decision::Proceed => self.execute_asking(&command.name, input, round).await,
            Decision::Refuse(error) => refused(error),
            Decision::Ask(response) => Ok(response),
            Decision::Internal => Err(confirmation_internal()),
        }
    }

    /// The refusal of a batch or pipeline with a step naming a command that runs only as a task:
    /// only a call to that one command can become a task, so nothing runs.
    fn task_only_steps(&self, steps: &[Step], code: &str, kind: &str) -> Option<CommandError> {
        let mut names: Vec<String> = Vec::new();
        for step in steps {
            let required = self
                .exposed(&step.command)
                .is_some_and(|command| self.server.task_support(&command) == TaskSupport::Required);
            if required && !names.contains(&step.command) {
                names.push(step.command.clone());
            }
        }
        if names.is_empty() {
            return None;
        }
        Some(
            CommandError::new(
                code,
                format!(
                    "{} runs only as a task, which a {kind} step cannot be",
                    confirmations::quoted(&names)
                ),
            )
            .with_suggestion(format!(
                "Call each of {} on its own (its tool or afd-call) from a client that declares the {} extension; nothing ran.",
                confirmations::quoted(&names),
                tasks::TASKS_EXTENSION_ID
            ))
            .with_retryable(false),
        )
    }

    /// Execute the one command this call routes to with the form-mode approval relay's channel
    /// on its context when the request can carry a form elicitation: a hold the approval
    /// middleware records becomes `input_required` on MCP 2026-07-28, or a server-sent elicitation
    /// on a 2025 connection with a back channel.
    async fn execute_asking(
        &self,
        name: &str,
        input: Value,
        round: Arc<Round>,
    ) -> Result<CallToolResponse, ErrorData> {
        if !self.can_elicit() {
            return self.execute(name, input).await;
        }
        if confirmations::is_modern(self.context) {
            let answers = Arc::clone(&round);
            let channel = Arc::new(ApprovalRelayChannel::asking(
                name,
                Box::new(move || answers.answers()),
            ));
            let result = self.execute_with_relay(name, input, &channel).await;
            if channel.unbindable() {
                return Err(confirmation_internal());
            }
            return match channel.held() {
                Some(hold) => {
                    if round.is_inexact_input() {
                        command_result(&failure::<Value>(
                            crate::approval::relay::input_not_canonical(name),
                        ))
                    } else {
                        round
                            .ask_approval(&hold)
                            .await
                            .ok_or_else(confirmation_internal)
                    }
                }
                None => command_result(&result),
            };
        }
        // A 2025 connection asks in band, then runs the call again with the answer.
        let mut answers = RoundAnswers::default();
        for _ in 0..LEGACY_APPROVAL_ROUNDS {
            let carried = Arc::new(answers);
            let channel = Arc::new(ApprovalRelayChannel::asking(
                name,
                Box::new(move || Some(Arc::clone(&carried))),
            ));
            let result = self.execute_with_relay(name, input.clone(), &channel).await;
            let Some(hold) = channel.held() else {
                return command_result(&result);
            };
            let elicitation = json!({
                "mode": "form",
                "message": hold.message,
                "requestedSchema": confirmations::approval_requested_schema(),
            });
            let Ok(params) = serde_json::from_value(elicitation) else {
                return command_result(&result);
            };
            let Ok(answer) = self.context.peer.create_elicitation(params).await else {
                return command_result(&result);
            };
            let answer = serde_json::to_value(answer).unwrap_or(Value::Null);
            let accept =
                answer["action"] == "accept" && answer["content"]["approve"] == Value::Bool(true);
            answers = RoundAnswers::default();
            for question in &hold.questions {
                let asked = question.asked(i64::MAX);
                if accept {
                    answers.accepted.push(asked);
                } else {
                    answers.declined.push(asked);
                }
            }
        }
        let carried = Arc::new(answers);
        let channel = Arc::new(ApprovalRelayChannel::asking(
            name,
            Box::new(move || Some(Arc::clone(&carried))),
        ));
        command_result(&self.execute_with_relay(name, input, &channel).await)
    }

    async fn execute_with_relay(
        &self,
        name: &str,
        input: Value,
        channel: &Arc<ApprovalRelayChannel>,
    ) -> CommandResult<Value> {
        let mut context = self.execution_context();
        context.server_mut().approval_relay = Some(Arc::clone(channel));
        self.server
            .inner
            .registry
            .execute(name, input, Some(context))
            .await
    }

    /// The context of a batch's or pipeline's steps: when the request could carry a form
    /// elicitation, a relay channel that never asks, so the approval middleware tells the agent
    /// to call the command on its own.
    fn step_context(&self) -> CommandContext {
        let mut context = self.execution_context();
        if self.can_elicit() {
            context.server_mut().approval_relay =
                Some(Arc::new(ApprovalRelayChannel::never_asks()));
        }
        context
    }

    async fn execute(&self, name: &str, input: Value) -> Result<CallToolResponse, ErrorData> {
        let result = self
            .server
            .inner
            .registry
            .execute(name, input, Some(self.execution_context()))
            .await;
        command_result(&result)
    }

    async fn afd_call(&self, args: &Map<String, Value>) -> Result<CallToolResponse, ErrorData> {
        let args = match meta_tools::parse_args(
            "afd-call",
            args,
            "Provide { command: \"command-name\", input: {...} }",
        ) {
            Ok(args) => args,
            Err(error) => return refused(*error),
        };
        let name = args["command"].as_str().unwrap_or_default();
        let Some(command) = self.exposed(name) else {
            // An unexposed command gets the same answer as an unknown one (D4).
            let callable: Vec<String> = self
                .callable()
                .iter()
                .map(|command| command.name.clone())
                .collect();
            return refused(crate::commands::command_not_found(name, &callable, true));
        };
        if let Some(denied) = self.denial(&command) {
            return denied;
        }
        let input = input_or_empty(args.get("input"));
        self.single(
            &command,
            input,
            flag(&args["confirm"]),
            "repeat the afd-call with confirm: true",
        )
        .await
    }

    fn afd_discover(&self, args: &Map<String, Value>) -> Result<CallToolResponse, ErrorData> {
        match meta_tools::parse_args(
            "afd-discover",
            args,
            "Provide optional { category, tag, tagMode, search, includeMutation, limit, offset }",
        ) {
            Ok(args) => command_result(&meta_tools::discover(&self.callable(), &args)),
            Err(error) => refused(*error),
        }
    }

    fn afd_detail(&self, args: &Map<String, Value>) -> Result<CallToolResponse, ErrorData> {
        match meta_tools::parse_args(
            "afd-detail",
            args,
            "Provide { command: \"command-name\" } or { command: [\"name-1\", \"name-2\"] } (max 10)",
        ) {
            Ok(args) => {
                let commands: Vec<_> = self
                    .callable()
                    .into_iter()
                    .map(|command| {
                        let tool = self.server.command_tool(&command.name);
                        (command, tool)
                    })
                    .collect();
                let mut result = meta_tools::detail(
                    &commands,
                    &args,
                    self.known.as_ref(),
                    authz::scope_qualifier(self.server),
                );
                // What this server does with each command's `task` (`with_inline_gated_tasks`).
                for entry in result.data.iter_mut().filter_map(Value::as_array_mut).flatten() {
                    let overridden = commands.iter().any(|(command, _)| {
                        entry["name"] == command.name.as_str()
                            && self.server.task_support(command) != command.task_support()
                    });
                    if overridden {
                        entry["task"] = serde_json::json!(TaskSupport::Never);
                    }
                }
                command_result(&result)
            }
            Err(error) => refused(*error),
        }
    }

    async fn afd_batch(&self, args: Map<String, Value>) -> Result<CallToolResponse, ErrorData> {
        const USAGE: &str = "Provide { commands: [...] } with command objects";
        let atomic_requested = args
            .get("options")
            .and_then(Value::as_object)
            .and_then(|opts| opts.get("atomic"))
            .and_then(Value::as_bool)
            == Some(true);
        let fail_batch = |error: CommandError| batch_failure_with_atomic(error, atomic_requested);
        let invalid = |suggestion: String, details: Option<&CommandError>| {
            let mut error = CommandError::new(
                error_codes::INVALID_BATCH_REQUEST,
                "Invalid batch request envelope",
            )
            .with_suggestion(suggestion);
            if let Some(details) = details.and_then(|error| error.details.clone()) {
                error = error.with_details(details);
            }
            fail_batch(error)
        };
        if let Err(error) = meta_tools::check_args("afd-batch", Value::Object(args.clone())) {
            return invalid(
                format!("{}. {USAGE}", meta_tools::usage_prefix(&error)),
                Some(&error),
            );
        }
        let acknowledged = named(args.get("confirm").unwrap_or(&Value::Null));
        // `BatchRequest::context`, which the in-process batch API merges into each item's
        // `extra`, is not an `afd-batch` argument (`spec/meta-tools.json`): declared context
        // fields come only from `_meta` (`spec/context-fields.md`). So a `context` argument is
        // ignored, like any other argument the tool does not declare.
        let mut args = without_confirm(args);
        args.remove("context");
        let request: BatchRequest<Value> = match serde_json::from_value(Value::Object(args)) {
            Ok(request) => request,
            Err(_) => return invalid(USAGE.to_owned(), None),
        };
        if let Some(error) = self.server.inner.registry.check_batch_limits(&request) {
            return fail_batch(error);
        }
        let steps: Vec<Step> = request
            .commands
            .iter()
            .map(|item| Step::new(&item.command, input_or_empty(Some(&item.input))))
            .collect();
        if let Some(error) =
            self.task_only_steps(&steps, error_codes::INVALID_BATCH_REQUEST, "batch")
        {
            return fail_batch(error);
        }
        if let Some(error) = self.host_verified_steps(&steps) {
            return fail_batch(error);
        }
        let principal = self.principal();
        let round = self.round(&steps, principal.as_deref()).await;
        match self
            .confirm(
                &steps,
                acknowledged.clone(),
                "repeat the afd-batch with confirm: [the command names]",
                &round,
                principal.as_deref(),
            )
            .await
        {
            Decision::Proceed => {}
            Decision::Refuse(error) => return fail_batch(error),
            Decision::Ask(response) => return Ok(response),
            Decision::Internal => return Err(confirmation_internal()),
        }
        let registry = &self.server.inner.registry;
        let check_undo = if request.options.as_ref().is_some_and(|o| o.is_atomic()) {
            let server = self.server.clone();
            let known = self.known.clone();
            let step_ctx = self.step_context();
            let credentials = step_ctx.credentials.clone();
            let undo_scope = authz::undo_scope_check(self.server, credentials.as_ref());
            let ack_meta = self
                .context
                .meta
                .get("dev.afd/confirm")
                .and_then(Value::as_bool)
                == Some(true);
            let ack = acknowledged.clone();
            Some(crate::commands::UndoCheck(Arc::new(
                move |undo_name: &str, undo_input: &Value| {
                    let undo_cmd = server.inner.registry.get(undo_name)?;
                    // Never leak existence or prompt text of unexposed or hidden commands: let the
                    // ordinary execution engine answer `COMMAND_NOT_FOUND` (M6, A9).
                    if !undo_cmd.expose.mcp || !known.as_ref().is_none_or(|k| k.allows(&undo_cmd)) {
                        return None;
                    }
                    if let (Some(check), Some(creds)) = (&undo_scope, &credentials) {
                        if let Some(err) = (check.0)(&undo_cmd, undo_input, creds) {
                            return Some(err);
                        }
                    }
                    if undo_cmd.is_host_verified() {
                        return Some(
                            CommandError::new(
                                error_codes::CONFIRMATION_REQUIRED,
                                format!("Undo '{undo_name}' requires host-verified confirmation"),
                            )
                            .with_suggestion(format!("Confirm and run '{undo_name}' manually"))
                            .with_retryable(false),
                        );
                    }
                    if server.inner.confirmations.mode != super::ConfirmationMode::Off {
                        if let Some(prompt) = undo_cmd.confirm_prompt.as_deref() {
                            if server.inner.confirmations.mode
                                == super::ConfirmationMode::RequireHuman
                            {
                                return Some(
                                    CommandError::new(
                                        error_codes::CONFIRMATION_REQUIRED,
                                        format!("Undo '{undo_name}' requires human confirmation"),
                                    )
                                    .with_suggestion(format!(
                                        "Confirm and run '{undo_name}' manually"
                                    ))
                                    .with_retryable(false),
                                );
                            }
                            let is_acked = ack_meta
                                || match &ack {
                                    Acknowledgement::All => true,
                                    Acknowledgement::Names(names) => names.contains(undo_name),
                                    Acknowledgement::None => false,
                                };
                            if !is_acked {
                                return Some(
                                    CommandError::new(
                                        error_codes::CONFIRMATION_REQUIRED,
                                        format!(
                                            "Undo '{undo_name}' requires confirmation: {prompt}"
                                        ),
                                    )
                                    .with_suggestion(format!(
                                        "Include '{undo_name}' in confirm or run it manually"
                                    ))
                                    .with_retryable(false),
                                );
                            }
                        }
                    }
                    None
                },
            )))
        } else {
            None
        };
        let attach_undo = |mut ctx: CommandContext| {
            if let Some(check) = &check_undo {
                ctx.server_mut().check_undo = Some(check.clone());
            }
            ctx
        };
        let Some(steps) = self.batch_up_front(&request) else {
            let result = registry
                .execute_batch_with_context(request, attach_undo(self.step_context()))
                .await;
            return tool_result(&result, !result.success);
        };
        // Steps cannot ask mid-run: the whole batch is approved up front, or nothing runs.
        let call = UpFrontCall::new("afd-batch", &request, false);
        let outcome = self
            .run_up_front(call, steps, &round, |context| {
                registry.execute_batch_with_context(request.clone(), attach_undo(context))
            })
            .await;
        match outcome {
            UpFrontOutcome::Ran(result) => tool_result(&result, !result.success),
            UpFrontOutcome::Refused(error) => fail_batch(error),
            UpFrontOutcome::Ask(response) => Ok(response),
            UpFrontOutcome::Internal => Err(confirmation_internal()),
        }
    }

    async fn afd_pipe(&self, args: Map<String, Value>) -> Result<CallToolResponse, ErrorData> {
        const USAGE: &str = "Provide steps with nonempty command names, object inputs, valid conditions, and correctly typed options; input must be JSON";
        let invalid = |suggestion: String, details: Option<&CommandError>| {
            let mut error = CommandError::new(
                error_codes::INVALID_PIPELINE_REQUEST,
                "Invalid pipeline request envelope",
            )
            .with_suggestion(suggestion);
            if let Some(details) = details.and_then(|error| error.details.clone()) {
                error = error.with_details(details);
            }
            tool_result(&pipeline_failure(&error), true)
        };
        if let Err(error) = meta_tools::check_args("afd-pipe", Value::Object(args.clone())) {
            return invalid(
                format!("{}. {USAGE}", meta_tools::usage_prefix(&error)),
                Some(&error),
            );
        }
        let acknowledged = named(args.get("confirm").unwrap_or(&Value::Null));
        let request: PipelineRequest =
            match serde_json::from_value(Value::Object(without_confirm(args))) {
                Ok(request) => request,
                Err(_) => return invalid(USAGE.to_owned(), None),
            };
        let steps: Vec<Step> = request
            .steps
            .iter()
            .map(|step| Step::new(&step.command, input_or_empty(step.input.as_ref())))
            .collect();
        if let Some(error) =
            self.task_only_steps(&steps, error_codes::INVALID_PIPELINE_REQUEST, "pipeline")
        {
            return tool_result(&pipeline_failure(&error), true);
        }
        if let Some(error) = self.host_verified_steps(&steps) {
            return tool_result(&pipeline_failure(&error), true);
        }
        let principal = self.principal();
        let round = self.round(&steps, principal.as_deref()).await;
        match self
            .confirm(
                &steps,
                acknowledged,
                "repeat the afd-pipe with confirm: [the command names]",
                &round,
                principal.as_deref(),
            )
            .await
        {
            Decision::Proceed => {}
            Decision::Refuse(error) => return tool_result(&pipeline_failure(&error), true),
            Decision::Ask(response) => return Ok(response),
            Decision::Internal => return Err(confirmation_internal()),
        }
        let run = |base: CommandContext| {
            // The request's key is the base of each step's (K4); one it inherited is none (K6).
            let mut base = crate::idempotency::key::request_context(base);
            // The pipeline's deadline fires a child of the call's own signal, so a step still
            // running at the deadline (and work it spawned) can stop; the call's signal is not
            // fired by it.
            // Without a deadline, the call's own signal, which only stops later steps.
            let has_deadline = request
                .options
                .as_ref()
                .is_some_and(|options| options.timeout_ms.is_some());
            let deadline_signal = if has_deadline {
                let signal = base.cancellation().map_or_else(
                    crate::cancellation::CancellationSignal::new,
                    crate::cancellation::CancellationSignal::child,
                );
                base = base.with_cancellation(signal.clone());
                Some(signal)
            } else {
                base.cancellation().cloned()
            };
            let registry = Arc::clone(&self.server.inner.registry);
            let executor: CommandExecutor = Arc::new(move |command, input, step| {
                let registry = Arc::clone(&registry);
                let mut context = base.clone();
                if let Some(trace) = step.get("traceId").and_then(Value::as_str) {
                    context.trace_id = Some(trace.to_owned());
                }
                // Step `i` runs under `<key>:step:<i>` (`spec/idempotency.md`, K4).
                if let Some(index) = step
                    .get("stepIndex")
                    .and_then(Value::as_u64)
                    .and_then(|index| usize::try_from(index).ok())
                {
                    context = crate::idempotency::key::derived_context(
                        context,
                        crate::IdempotencyRequestKind::Pipeline,
                        index,
                    );
                }
                Box::pin(async move { registry.execute(&command, input, Some(context)).await })
            });
            let request = &request;
            async move {
                execute_pipeline_with_cancellation(request, &executor, None, deadline_signal).await
            }
        };
        let result = match self.pipeline_up_front(&request) {
            None => run(self.step_context()).await,
            // Steps cannot ask mid-run: the whole pipeline is approved up front, or nothing runs.
            Some(steps) => match self
                .run_up_front(
                    UpFrontCall::new(
                        "afd-pipe",
                        &request,
                        request.steps.iter().any(|step| step.when.is_some()),
                    ),
                    steps,
                    &round,
                    run,
                )
                .await
            {
                UpFrontOutcome::Ran(result) => result,
                UpFrontOutcome::Refused(error) => {
                    return tool_result(&pipeline_failure(&error), true)
                }
                UpFrontOutcome::Ask(response) => return Ok(response),
                UpFrontOutcome::Internal => return Err(confirmation_internal()),
            },
        };
        let failed = result
            .steps
            .iter()
            .any(|step| step.status == crate::StepStatus::Failure);
        tool_result(&result, failed)
    }

    /// A grouped tool call; `None` when `name` is not a group.
    async fn grouped(
        &self,
        name: &str,
        args: &Map<String, Value>,
    ) -> Option<Result<CallToolResponse, ErrorData>> {
        let group_by = self.server.inner.group_by.as_ref();
        // A member hidden from the caller is not one: an action naming it is an unknown action,
        // and a group of hidden members is a tool that does not exist (M6, "Hidden commands").
        let members: Vec<Arc<CommandDefinition>> = self
            .server
            .exposed_commands()
            .into_iter()
            .filter(|command| command_group(command, group_by) == name)
            .filter(|command| self.knows(command))
            .collect();
        if let Some(action) = args
            .get("action")
            .and_then(Value::as_str)
            .filter(|a| !a.is_empty())
        {
            let candidates: Vec<&Arc<CommandDefinition>> = members
                .iter()
                .filter(|command| command_action(command) == action)
                .collect();
            let [command] = candidates.as_slice() else {
                let code = if candidates.is_empty() {
                    error_codes::COMMAND_NOT_FOUND
                } else {
                    error_codes::AMBIGUOUS_ACTION
                };
                return Some(refused(
                    CommandError::new(
                        code,
                        format!(
                            "Action '{}' does not identify one command in group '{}'",
                            crate::commands::truncate_name(action),
                            crate::commands::truncate_name(name)
                        ),
                    )
                    .with_suggestion(
                        "Use afd-call with the full command name, or list tools to find a valid action.",
                    ),
                ));
            };
            if let Some(denied) = self.denial(command) {
                return Some(denied);
            }
            let params = input_or_empty(args.get("params"));
            return Some(
                self.single(
                    command,
                    params,
                    flag(args.get("confirm").unwrap_or(&Value::Null)),
                    &format!("repeat the {name} call with confirm: true"),
                )
                .await,
            );
        }
        // A group whose every action the caller may not see looks like a tool that does not
        // exist (`spec/authorization.md`, M6, "Listing").
        let actions: Vec<String> = members
            .iter()
            .filter(|command| self.shows(command))
            .map(|command| command_action(command))
            .collect();
        if actions.is_empty() {
            return None;
        }
        Some(refused(
            CommandError::new(
                error_codes::INVALID_GROUPED_CALL,
                format!("Grouped tool '{name}' requires an 'action' parameter"),
            )
            .with_suggestion(format!(
                "Provide {{ action: \"<action>\", params: {{...}} }}. Available actions: {}",
                actions.join(", ")
            )),
        ))
    }

    /// A call to a command's own tool (in any strategy).
    async fn direct(
        &self,
        name: &str,
        args: Map<String, Value>,
    ) -> Result<CallToolResponse, ErrorData> {
        let command = self.exposed(name);
        if let Some(denied) = command.as_ref().and_then(|command| self.denial(command)) {
            return denied;
        }
        // A confirm-gated tool advertises an optional `confirm` argument, removed here before the
        // command validates its input, unless the command's own schema declares `confirm`. A
        // host-verified command advertises none and accepts none: a `confirm` it receives is input
        // like any other.
        let mut input = args;
        let mut acknowledged = Acknowledgement::None;
        let gated = command
            .as_ref()
            .is_some_and(|command| command.confirm_prompt.is_some() && !command.is_host_verified());
        if gated && self.server.inner.confirmations.mode != confirmations::ConfirmationMode::Off {
            acknowledged = flag(input.get("confirm").unwrap_or(&Value::Null));
            if !confirmations::declares_confirm(self.server.command_tool(name).as_ref()) {
                input.remove("confirm");
            }
        }
        let input = Value::Object(input);
        match command {
            Some(command) => {
                self.single(
                    &command,
                    input,
                    acknowledged,
                    "repeat the call with confirm: true",
                )
                .await
            }
            // Unknown or unexposed: the registry answers, as for any other name.
            None => self.execute(name, input).await,
        }
    }
}

/// Whether a call to `name` is routed as a grouped tool: under `Grouped`, and under every other
/// strategy when no exposed command the caller `knows` has the name and a command it knows is in
/// that group, so a grouped call keeps working whichever list is served (#2632). Hidden commands
/// decide nothing (M6): a group whose members are all hidden is a name that does not exist.
pub(crate) fn routes_group(
    server: &McpServer,
    name: &str,
    knows: &dyn Fn(&CommandDefinition) -> bool,
) -> bool {
    if server.inner.strategy == ToolStrategy::Grouped {
        return true;
    }
    let commands = server.exposed_commands();
    let group_by = server.inner.group_by.as_ref();
    !commands
        .iter()
        .any(|command| command.name == name && knows(command))
        && commands
            .iter()
            .any(|command| command_group(command, group_by) == name && knows(command))
}

/// Route one `tools/call`.
pub(crate) async fn route(
    server: &McpServer,
    request: &CallToolRequestParams,
    context: &RequestContext<RoleServer>,
) -> Result<CallToolResponse, ErrorData> {
    let name = request.name.as_ref();
    // M1: on a server with authorization, an HTTP request the bearer layer did not verify is
    // refused before anything else runs.
    let credentials = match authz::call_credentials(server, context) {
        Ok(credentials) => credentials,
        Err(error) => return refused(*error),
    };
    // Approval evidence is never input, from any caller: refused before anything else runs
    // ("Approval evidence from an approver client", rule 5), the `meta` argument included.
    if let Some(error) = approver::key_in_arguments(request.arguments.as_ref()) {
        return refused(error);
    }
    // A meta-tool's `meta` argument counts as `_meta` from here on, for the hook, the active
    // context and the declared context fields alike (TypeScript lifts it first too).
    let keys = meta_argument::meta_argument_keys(&server.inner.registry.context_fields());
    let lifted = match meta_argument::lift_meta_argument(
        name,
        request.arguments.as_ref(),
        &context.meta,
        &keys,
    ) {
        Ok(lifted) => lifted,
        Err(error) => return refused(*error),
    };
    let (owned_request, owned_context);
    let (request, context) = match lifted {
        None => (request, context),
        Some(lifted) => {
            let mut params = request.clone();
            params.arguments = lifted.args;
            let mut scoped = context.clone();
            **scoped.meta = lifted.meta;
            owned_request = params;
            owned_context = scoped;
            (&owned_request, &owned_context)
        }
    };
    // The hook runs before anything else but that, so a refused caller reaches neither a confirmation
    // prompt nor the unknown-tool answer.
    // Which commands exist for this caller (M6, "Hidden commands"), from the verified
    // credentials alone, which the hook cannot change.
    let known = authz::known(server, credentials.as_ref());
    let mut base = server.base_context();
    match trace_id() {
        Ok(Some(id)) => base = base.with_trace_id(id),
        Ok(None) => {}
        Err(message) => {
            return refused(
                CommandError::new(error_codes::COMMAND_EXECUTION_ERROR, message)
                    .with_suggestion("The system random source failed; try again later"),
            );
        }
    }
    // Verified credentials (`spec/authorization.md`, M4): the hook sees them and the actor they
    // map to by default, `{ kind: "agent", id: <clientId>, onBehalfOf: <subject> }`, which also
    // replaces an actor the hook removes.
    let mut defaults = server.inner.context_defaults.clone();
    if let Some(credentials) = &credentials {
        base.credentials = Some(Arc::clone(credentials));
        base.actor = Some(credentials.default_actor());
        defaults.actor = Some(credentials.default_actor());
    }
    let mut base = match context_hook::build_context(
        server.inner.context_hook.as_ref(),
        &defaults,
        name,
        context,
        base,
    )
    .await
    {
        Ok(base) => base,
        Err(error) => return refused(*error),
    };
    // Only the server sets credentials, from the verified request: the hook cannot add, change
    // or drop them.
    base.credentials = credentials;
    // M6 after routing: every call that carries credentials is decided again, after the hook and
    // before the confirmation gate, so a missing scope reaches neither a handler nor a person.
    let args = request.arguments.clone().unwrap_or_default();
    let atomic_batch_requested = name == "afd-batch"
        && args
            .get("options")
            .and_then(Value::as_object)
            .and_then(|opts| opts.get("atomic"))
            .and_then(Value::as_bool)
            == Some(true);
    if let Some(error) = authz::call_refusal(server, name, &args, base.credentials.as_deref()) {
        return match name {
            "afd-batch" => batch_failure_with_atomic(error, atomic_batch_requested),
            "afd-pipe" => tool_result(&pipeline_failure(&error), true),
            _ => refused(error),
        };
    }
    // The declared context fields from `_meta`, after the hook so a name it set wins. `rmcp`
    // moves `params._meta` into the request context on both eras and both transports.
    context_hook::add_declared_fields(
        &server.inner.registry.context_fields(),
        &context.meta,
        &mut base,
    );
    // The idempotency key (`spec/idempotency.md`, K1, K2): from `_meta`, where the `meta` argument
    // has been lifted, unless the hook set one, which wins. A key not of K2's form, from either,
    // fails the call before any confirmation runs; `null` is no key.
    let invalid_key = match context.meta.get(crate::AFD_IDEMPOTENCY_KEY_META_KEY) {
        _ if base.idempotency_key.is_some() => false,
        None | Some(Value::Null) => false,
        Some(Value::String(key)) => {
            base.idempotency_key = Some(key.clone());
            false
        }
        Some(_) => true,
    } || base
        .idempotency_key
        .as_deref()
        .is_some_and(|key| !crate::is_idempotency_key(key));
    if invalid_key {
        let error = crate::invalid_idempotency_key_error();
        return match name {
            "afd-batch" => batch_failure_with_atomic(error, atomic_batch_requested),
            "afd-pipe" => tool_result(&pipeline_failure(&error), true),
            _ => refused(error),
        };
    }
    // Who the transport says the caller is, for the idempotency step (S3): an HTTP caller,
    // identified or not, or a connection transport, whose caller with no identity of its own (no
    // credentials, and no actor, a bare agent or the server's default actor) the step tells apart
    // by the connection alone. The step decides that from the context as middleware left it.
    if let Some(step) = server.inner.registry.idempotency_step() {
        let http = context.extensions.get::<http::request::Parts>().is_some();
        let caller = if http {
            Some(crate::idempotency::step::IdempotencyCaller::Http {
                identified: base.credentials.is_some()
                    || (step.callers_identified_by_hook() && server.inner.context_hook.is_some()),
            })
        } else {
            Some(crate::idempotency::step::IdempotencyCaller::Connection {
                connection: Arc::clone(&server.connection),
                default_actor: defaults.actor.clone(),
            })
        };
        base.server_mut().idempotency_caller = caller;
    }
    // An approver's call carries its token in `_meta`, and is never asked with a form. Decided
    // on the request's own `_meta`: the `meta` argument cannot carry the key (refused above).
    let approver = match approver::decide(
        server.inner.approver.as_ref(),
        &base,
        &context.meta,
        name,
        confirmations::is_modern(context),
    ) {
        ApproverDecision::Other => None,
        ApproverDecision::Approver(call) => Some(call),
        ApproverDecision::Refuse(error) => return refused(error),
        ApproverDecision::Unbindable => return Err(confirmation_internal()),
    };
    let scope = server.request_scope(context)?;
    let visible = authz::visibility(server, base.credentials.as_ref());
    let call = Call {
        server,
        request,
        context,
        scope,
        base,
        visible,
        known,
        approver,
    };
    match name {
        "afd-call" => call.afd_call(&args).await,
        "afd-discover" => call.afd_discover(&args),
        "afd-detail" => call.afd_detail(&args),
        "afd-batch" => call.afd_batch(args).await,
        "afd-pipe" => call.afd_pipe(args).await,
        _ => {
            if routes_group(server, name, &|command| call.knows(command)) {
                if let Some(response) = call.grouped(name, &args).await {
                    return response;
                }
            }
            call.direct(name, args).await
        }
    }
}

#[cfg(test)]
mod trace_id_tests {
    use super::trace_id;
    use crate::canonical::trace_id_from;

    fn is_t1(id: &str) -> bool {
        id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && id.bytes().any(|b| b != b'0')
    }

    // `spec/dispatch.md` T1: 32 lowercase hex digits, no prefix naming the tool or kind of call.
    #[test]
    fn a_trace_id_is_128_random_bits_and_nothing_else() {
        let id = trace_id().expect("a random source").expect("an id");
        assert!(is_t1(&id), "{id}");
    }

    // #3297: trace IDs used to end with a process-wide call counter, so two that reached someone
    // else told them how many calls the process served between them.
    #[test]
    fn trace_ids_count_no_calls_between_them() {
        let ids: Vec<String> = (0..64)
            .map(|_| trace_id().expect("a random source").expect("an id"))
            .collect();
        let unique: std::collections::BTreeSet<&String> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len(), "every trace ID is new");
        for id in &ids {
            assert!(is_t1(id), "no prefix, clock or counter segment: {id}");
        }
        // Successive IDs are not ordered: no clock or counter sorts them.
        let ordered = ids.windows(2).all(|pair| pair[0] < pair[1]);
        assert!(!ordered, "{ids:?}");
    }

    // With no random source the call is refused: no clock or counter stands in for the bits.
    #[test]
    fn no_random_source_is_an_error_not_a_guessable_id() {
        let refused = trace_id_from(|_: &mut [u8]| Err("no entropy"));
        let error = refused.expect_err("no ID without randomness");
        assert!(error.starts_with("Cannot draw a trace id"), "{error}");
        let zeros = trace_id_from(|bytes: &mut [u8]| {
            bytes.fill(0);
            Ok::<(), &str>(())
        });
        assert!(zeros.is_err(), "an all-zero draw is never an id");
        let drawn = trace_id_from(|bytes: &mut [u8]| {
            bytes.fill(0xab);
            Ok::<(), &str>(())
        });
        assert_eq!(drawn.expect("drawn"), "ab".repeat(16));
    }
}
