"""Task ``input_required`` gate driver (``spec/tasks.md``, "Asking a person in a task",
pending ``tasks`` profile 1.1; #2507): host-verified relay pre-check and runner loop,
confirmation elicitation loop, approval step runner, and atomic ``handler-started`` barrier.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any, Literal

from afd.core.actor import Actor
from afd.core.clock import Clock
from afd.core.commands import CommandContext, CommandDefinition
from afd.core.errors import CommandError, ErrorCodes, Recovery
from afd.core.result import CommandResult, failure
from afd.server.approval import _b64url, _canonical_json, _canonical_or_none, _plain_input, _utf8
from afd.server.approval_relay import (
    APPROVAL_REQUESTED_SCHEMA,
    MISSING,
    AcceptedApproval,
    ApprovalAdmission,
    ApprovalAnswer,
    ApprovalAnswers,
    StepsHold,
    TaskApprovalHold,
    TaskApprovalStep,
    bind_approval_relay,
)
from afd.server.auth_rules import Credentials
from afd.server.confirmations import CONFIRM_REQUESTED_SCHEMA
from afd.server.context_fields import ContextField, apply_context_fields
from afd.server.context_hook import copy_extra
from afd.server.human_relay import (
    HumanRelay,
    HumanRelayGate,
    RelayApproved,
    RelayCall,
    RelayDeclined,
    RelayInvalid,
    RelayPending,
    RelayPendingDecision,
    RelayPrompt,
    _relay_internal_error,
    current_human_relay_channel,
    host_verified_unrelayable,
)
from afd.server.principal import (
    IncompleteCredentials,
    PrincipalCredentials,
    credentials_binding,
    sdk_credentials,
)
from afd.server.relay_evidence import (
    attach_relay_dispatch_admission,
    attach_relay_evidence,
    attach_relay_validated_input,
)
from afd.server.tasks import (
    DEFAULT_TASK_FORM_TIMEOUT_MS,
    TaskHandlerStartedChange,
    TaskInputRequestedChange,
    TaskOptions,
    TaskProgressChange,
    TaskStore,
    TaskWorkingChange,
    is_task_expired,
    is_terminal_task_status,
)
from afd.server.tasks_input_gate import (
    PreparedRelayApproval,
    apply_validated_relay_context,
    build_relay_prompt_request,
    confirm_declined_error,
    confirm_unanswered_error,
    new_question_key,
    prepare_relay_approval,
    relay_pending_list_refusal,
    relay_url_required_error,
)

StopReason = Literal["cancelled", "token-expired", "ttl-ended", "run-timeout", "lost"]
StopStage = Literal["not-started", "running", "finished"]


@dataclass
class RunningTask:
    """In-process runtime control handle for one running MCP task."""

    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    input_event: asyncio.Event = field(default_factory=asyncio.Event)
    reason: StopReason | None = None
    exec_task: asyncio.Task[Any] | None = None
    driver_task: asyncio.Task[None] | None = None

    def stop(self, reason: StopReason) -> None:
        if self.reason is None:
            self.reason = reason
        self.cancel_event.set()
        self.stop_event.set()
        self.input_event.set()
        if self.exec_task is not None and not self.exec_task.done():
            self.exec_task.cancel()

    def notify_input(self) -> None:
        self.input_event.set()


@dataclass(frozen=True)
class TaskOutcome:
    """Terminal execution outcome of a background MCP task."""

    kind: Literal["finished", "stopped", "internal"]
    result: Any = None
    stop: StopReason | None = None
    stage: StopStage = "running"


@dataclass
class TaskRelayJob:
    """Host-verified relay state carried into a background task run."""

    relay: HumanRelay
    call: RelayCall
    digest: str
    actor: Actor | None
    creds_binding: str
    validated_canonical: str
    use_sdk_credentials: bool = False
    initial_prompt: RelayPrompt | None = None


@dataclass
class TaskJob:
    """Per-task execution state shared between ``TaskRuntime`` and ``TaskInputRunner``."""

    id: str
    owner: str
    command_name: str
    confirm_prompt: str | None
    mutation: bool
    created_at: int
    expires_at_seconds: int | None
    command_input: Any
    validated_data: Any
    context: CommandContext
    running: RunningTask
    take_progress: Callable[[], str | None]
    progress_event: asyncio.Event
    token_deadline_ms: int | None
    ttl_deadline_ms: int
    run_deadline_ms: int
    verified_credentials: Credentials | None = None
    used_keys: set[str] = field(default_factory=set)
    needs_confirm: bool = False
    can_elicit_form: bool = False
    confirm_valid_until: int | None = None
    relay_gate: TaskRelayJob | None = None
    approval_relay: Any = None
    handler_started: bool = False
    waiting_for_input: bool = False
    relay_pending_wait: bool = False
    active_question_deadline_ms: int | None = None
    active_question_unanswered: Callable[[], CommandError] | None = None
    early_outcome: TaskOutcome | None = None


@dataclass(frozen=True)
class RelayPrecheckResult:
    """Result of pre-checking a host-verified task call before ``store.create``."""

    kind: Literal["error", "approved", "ask"]
    error: CommandError | None = None
    approval: PreparedRelayApproval | None = None
    gate: TaskRelayJob | None = None
    relay_context: CommandContext | None = None


@dataclass(frozen=True)
class _QuestionOutcome:
    kind: Literal["answered", "unanswered", "internal", "stopped"]
    response: dict[str, Any] | None = None
    asked_at: int = 0
    stop: StopReason | None = None


@dataclass(frozen=True)
class _ApprovalAskOutcome:
    kind: Literal["accept", "decline", "unanswered", "expired", "stopped"]
    answer: AcceptedApproval | None = None


class _TaskApprovalRelay:
    """In-task ``ApprovalRelay`` bound while a task with ``allow_input`` runs."""

    def __init__(
        self,
        runner: TaskInputRunner,
        job: TaskJob,
        snapshot_canonical: str | None,
        initial_answers: ApprovalAnswers | None,
    ) -> None:
        self._runner = runner
        self._job = job
        self._snapshot_canonical = snapshot_canonical
        self._initial_answers = initial_answers
        self._claimed = False
        self._initial_consumed = False

    def route(self, command: str) -> None:
        pass

    def claim(self, command: str) -> bool:
        if self._claimed or command != self._job.command_name:
            return False
        self._claimed = True
        return True

    def _read_initial(self, bindings: Sequence[str]) -> ApprovalAnswer:
        if self._initial_consumed or self._initial_answers is None:
            return MISSING
        self._initial_consumed = True
        if any(binding in self._initial_answers.declined for binding in bindings):
            return ApprovalAnswer("decline")
        matches = [item for item in self._initial_answers.accepted if item.binding in bindings]
        if not matches:
            return MISSING
        return ApprovalAnswer("accept", matches[-1])

    async def answer(self, bindings: Sequence[str]) -> ApprovalAnswer:
        return self._read_initial(bindings)

    def hold(self, hold: StepsHold) -> None:
        pass

    async def answers(self) -> ApprovalAnswers:
        return ApprovalAnswers()

    async def run_in_task(self, step: TaskApprovalStep) -> CommandResult[Any]:
        return await self._runner.run_approval_in_task(
            self._job, self._snapshot_canonical, self._read_initial, step
        )


def _consume_exception(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        with suppress(Exception):
            task.exception()


class TaskInputRunner:
    """Drives confirmation, approval and host-verified relay gates inside MCP tasks."""

    def __init__(
        self,
        *,
        store: TaskStore,
        options: TaskOptions,
        clock: Clock,
        due_task_stop: Callable[[int | None, int, int, int | None], StopReason | None],
        human_relay: HumanRelay | None = None,
        human_relay_gate: HumanRelayGate | None = None,
        context_fields: Sequence[ContextField] = (),
        has_auth_layer: bool = False,
        dev_mode: bool = False,
        on_error: Callable[[Exception], Any] | None = None,
    ) -> None:
        self._store = store
        self._options = options
        self._clock = clock
        self._due_task_stop = due_task_stop
        self._human_relay = human_relay
        self._human_relay_gate = human_relay_gate
        self._context_fields = tuple(context_fields)
        self._has_auth_layer = has_auth_layer
        self._dev_mode = dev_mode
        self._on_error = on_error

    def rebind_relay_gate(
        self,
        gate: TaskRelayJob,
        task_context: CommandContext,
        verified_credentials: Credentials | None,
    ) -> None:
        """Rebind a background relay job's :class:`RelayCall` to the task-owned context, signal,
        and cloned verified credentials so ``is_verified_credentials`` stays valid and
        ``context.signal`` stays live after ``CreateTaskResult`` closes the HTTP response."""
        from afd.server.context_fields import JOURNALED_CONTEXT_FIELDS

        credentials: Credentials | PrincipalCredentials | None = (
            verified_credentials if verified_credentials is not None else gate.call.credentials
        )
        prior_ctx = gate.call.context
        # Preserve the already-validated extra from `precheck_host_verified` so Pydantic context
        # models and dynamic defaults stay identical between precheck, background relay, and handler.
        prior_extra = (
            copy_extra(prior_ctx.extra)
            if prior_ctx is not None and isinstance(prior_ctx.extra, Mapping)
            else (copy_extra(task_context.extra) if isinstance(task_context.extra, Mapping) else {})
        )
        relay_context = CommandContext(
            trace_id=task_context.trace_id,
            timeout=task_context.timeout,
            extra=prior_extra,
            actor=copy.copy(gate.actor) if gate.actor is not None else None,
            clock=task_context.clock,
            random=task_context.random,
            credentials=credentials,
            cancel=task_context.cancel,
            signal=task_context.signal,
            _scope_view=getattr(task_context, "_scope_view", None),
        )
        if prior_ctx is not None:
            journaled = getattr(prior_ctx, JOURNALED_CONTEXT_FIELDS, None)
            if journaled is not None:
                setattr(relay_context, JOURNALED_CONTEXT_FIELDS, journaled)
        gate.call = RelayCall(
            command=gate.call.command,
            input_digest=gate.call.input_digest,
            actor=copy.copy(gate.actor) if gate.actor is not None else None,
            credentials=credentials,
            client_capabilities=gate.call.client_capabilities,
            input=gate.call.input,
            context=relay_context,
            _principal_binding=gate.call.principal_binding(),
        )

    async def precheck_host_verified(
        self,
        command: CommandDefinition,
        raw_input: Any,
        validated_data: Any,
        call_context: CommandContext,
        actor: Actor | None,
        bound_principal: str,
    ) -> RelayPrecheckResult:
        """Pre-check a host-verified task call before ``store.create`` (``spec/tasks.md``)."""
        name = command.name
        relay = self._human_relay
        if relay is None:
            return RelayPrecheckResult(
                "error", error=host_verified_unrelayable([name], has_relay=False)
            )
        channel = current_human_relay_channel()
        if channel is None or not channel.modern:
            return RelayPrecheckResult(
                "error", error=host_verified_unrelayable([name], has_relay=True)
            )

        use_sdk_creds = not self._has_auth_layer and call_context.credentials is None
        try:
            credentials: Credentials | PrincipalCredentials | None = (
                sdk_credentials() if use_sdk_creds else call_context.credentials
            )
            creds_binding = credentials_binding(credentials)
        except (IncompleteCredentials, TypeError):
            raise _relay_internal_error() from None

        try:
            validated_canonical = _canonical_json(_plain_input(validated_data))
            digest = _b64url(hashlib.sha256(_utf8(validated_canonical)).digest())
        except (TypeError, ValueError, RecursionError) as exc:
            return RelayPrecheckResult(
                "error",
                error=CommandError(
                    code=ErrorCodes.VALIDATION_ERROR,
                    message=str(exc) or "Input has no canonical JSON form",
                    suggestion="Pass plain JSON input: integers within ±(2^53 - 1)",
                    retryable=False,
                ),
            )

        capabilities = channel.client_capabilities
        relay_context = CommandContext(
            trace_id=call_context.trace_id,
            timeout=call_context.timeout,
            extra=copy_extra(call_context.extra) if isinstance(call_context.extra, Mapping) else {},
            actor=copy.copy(actor) if actor is not None else None,
            clock=call_context.clock,
            random=call_context.random,
            credentials=credentials,
            _scope_view=getattr(call_context, "_scope_view", None),
        )
        if self._context_fields:
            invalid_field = apply_context_fields(
                self._context_fields,
                relay_context,
                name,
                dev_mode=self._dev_mode,
                on_error=self._on_error,
            )
            if invalid_field is not None and invalid_field.error is not None:
                return RelayPrecheckResult("error", error=invalid_field.error)

        call = RelayCall(
            command=name,
            input_digest=digest,
            actor=copy.copy(actor) if actor is not None else None,
            credentials=credentials,
            client_capabilities=copy.deepcopy(capabilities) if capabilities is not None else None,
            input=validated_data,
            context=relay_context,
            _principal_binding=bound_principal,
        )

        is_stop_answer = channel.request_state is not None and channel.relay_action in (
            "decline",
            "cancel",
        )
        if is_stop_answer:
            if self._human_relay_gate is not None:
                self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
            return RelayPrecheckResult("error", error=confirm_declined_error(name))

        can_url = call.supports_url_elicitation()

        # Without URL mode, pending_list answers first if installed (spec/tasks.md).
        pending_list_fn = getattr(relay, "pending_list", None)
        if not can_url and pending_list_fn is not None:
            if not callable(pending_list_fn):
                raise _relay_internal_error()
            try:
                found: Any = pending_list_fn(call)
                if inspect.isawaitable(found):
                    found = await found
            except Exception:
                raise _relay_internal_error() from None
            if found is not None:
                if isinstance(found, RelayApproved):
                    if self._human_relay_gate is not None:
                        self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
                    return RelayPrecheckResult(
                        "approved",
                        approval=await prepare_relay_approval(
                            relay,
                            found.decision_id,
                            call,
                            name,
                            digest,
                            actor,
                            creds_binding,
                            validated_canonical,
                            use_sdk_credentials=use_sdk_creds,
                        ),
                        relay_context=relay_context,
                    )
                if isinstance(found, RelayDeclined):
                    if self._human_relay_gate is not None:
                        self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
                    return RelayPrecheckResult("error", error=confirm_declined_error(name))
                if isinstance(found, RelayPendingDecision):
                    if self._human_relay_gate is not None:
                        self._human_relay_gate.remember_pending_list(
                            command, raw_input, bound_principal, validated_canonical, validated_data
                        )
                    return RelayPrecheckResult(
                        "error", error=relay_pending_list_refusal(name, found)
                    )
                if isinstance(found, CommandError):
                    return RelayPrecheckResult("error", error=found)
                raise _relay_internal_error()

        # Carried relay answer (`accept` + `requestState`): call `resume` before task creation.
        if channel.relay_action == "accept" and channel.request_state:
            try:
                outcome: Any = relay.resume(channel.request_state, call)
                if inspect.isawaitable(outcome):
                    outcome = await outcome
            except Exception:
                raise _relay_internal_error() from None
            if isinstance(outcome, RelayApproved):
                if self._human_relay_gate is not None:
                    self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
                return RelayPrecheckResult(
                    "approved",
                    approval=await prepare_relay_approval(
                        relay,
                        outcome.decision_id,
                        call,
                        name,
                        digest,
                        actor,
                        creds_binding,
                        validated_canonical,
                        use_sdk_credentials=use_sdk_creds,
                    ),
                    relay_context=relay_context,
                )
            if isinstance(outcome, RelayDeclined):
                if self._human_relay_gate is not None:
                    self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
                return RelayPrecheckResult("error", error=confirm_declined_error(name))
            if isinstance(outcome, RelayPending):
                if not can_url:
                    return RelayPrecheckResult("error", error=relay_url_required_error(name))
                prompt, _ = build_relay_prompt_request(outcome.prompt)
                return RelayPrecheckResult(
                    "ask",
                    gate=TaskRelayJob(
                        relay=relay,
                        call=call,
                        digest=digest,
                        actor=actor,
                        creds_binding=creds_binding,
                        validated_canonical=validated_canonical,
                        use_sdk_credentials=use_sdk_creds,
                        initial_prompt=prompt,
                    ),
                    relay_context=relay_context,
                )
            if isinstance(outcome, RelayInvalid):
                if self._human_relay_gate is not None:
                    self._human_relay_gate.forget_pending(command, raw_input, bound_principal)
            else:
                raise _relay_internal_error()

        if not can_url:
            # Without URL mode and with no approving/pending/declining answer, call begin to let
            # a host refusal surface, else refuse inline with CONFIRMATION_REQUIRED.
            try:
                begun: Any = relay.begin(call)
                if inspect.isawaitable(begun):
                    begun = await begun
            except Exception:
                raise _relay_internal_error() from None
            if isinstance(begun, CommandError):
                return RelayPrecheckResult("error", error=begun)
            if isinstance(begun, RelayPrompt):
                return RelayPrecheckResult("error", error=relay_url_required_error(name))
            raise _relay_internal_error()

        # URL mode declared: defer `relay.begin` until the runner runs after `store.create`.
        return RelayPrecheckResult(
            "ask",
            gate=TaskRelayJob(
                relay=relay,
                call=call,
                digest=digest,
                actor=actor,
                creds_binding=creds_binding,
                validated_canonical=validated_canonical,
                use_sdk_credentials=use_sdk_creds,
            ),
            relay_context=relay_context,
        )

    def create_task_approval_relay(
        self,
        job: TaskJob,
        snapshot_canonical: str | None,
        initial_answers: ApprovalAnswers | None,
    ) -> _TaskApprovalRelay:
        return _TaskApprovalRelay(self, job, snapshot_canonical, initial_answers)

    async def mark_handler_started(self, job: TaskJob) -> bool:
        """Atomically record ``handler-started`` before invoking the command handler."""
        # Enforce the 10-minute form confirmation validity window before handler admission
        # (including confirmation-only tasks delayed by slow middleware).
        while (
            job.confirm_valid_until is not None
            and int(self._clock.now()) >= job.confirm_valid_until
        ):
            due_before = job.running.reason or self._due_task_stop(
                job.token_deadline_ms,
                job.ttl_deadline_ms,
                int(self._clock.now()),
                job.run_deadline_ms,
            )
            if due_before is not None:
                job.running.stop(due_before)
                return False
            if job.confirm_prompt is not None and job.can_elicit_form:
                reconfirmed = await self.ask_confirm_in_task(job)
                if reconfirmed is not None:
                    if reconfirmed.kind in ("finished", "internal") and job.early_outcome is None:
                        job.early_outcome = reconfirmed
                    return False
                continue
            job.early_outcome = TaskOutcome(
                kind="finished",
                result=failure(confirm_unanswered_error(job.command_name)),
            )
            return False

        now = int(self._clock.now())
        due = self._due_task_stop(
            job.token_deadline_ms, job.ttl_deadline_ms, now, job.run_deadline_ms
        )
        if due is not None:
            job.running.stop(due)
            return False
        if job.running.reason is not None:
            return False
        try:
            res = await self._store.update(job.id, job.owner, TaskHandlerStartedChange(at=now))
            applied = res if isinstance(res, bool) else None
        except Exception:
            job.early_outcome = TaskOutcome(kind="internal")
            return False
        if applied is False:
            current = None
            with suppress(Exception):
                current = await self._store.get(job.id, job.owner)
            if current is None or is_task_expired(current, now):
                job.running.stop("ttl-ended")
            elif is_terminal_task_status(current.status):
                job.running.stop("lost")
            else:
                job.running.stop("cancelled")
            return False
        if applied is None:
            # Legacy store returning None: require readback proving `handler_started is True`
            # without cancel, and treat a failed read as a store error (never TTL expiry).
            try:
                current = await self._store.get(job.id, job.owner)
            except Exception:
                job.early_outcome = TaskOutcome(kind="internal")
                return False
            if current is None or is_task_expired(current, now):
                job.running.stop("ttl-ended")
                return False
            if is_terminal_task_status(current.status):
                job.running.stop("lost")
                return False
            if current.cancel_requested:
                job.running.stop("cancelled")
                return False
            if current.handler_started is not True:
                job.early_outcome = TaskOutcome(kind="internal")
                return False
        after_now = int(self._clock.now())
        after_due = job.running.reason or self._due_task_stop(
            job.token_deadline_ms, job.ttl_deadline_ms, after_now, job.run_deadline_ms
        )
        if after_due is not None:
            job.running.stop(after_due)
            return False
        if job.confirm_valid_until is not None and after_now >= job.confirm_valid_until:
            job.early_outcome = TaskOutcome(
                kind="finished",
                result=failure(confirm_unanswered_error(job.command_name)),
            )
            return False
        job.handler_started = True
        return True

    async def ask_confirm_in_task(self, job: TaskJob) -> TaskOutcome | None:
        """Ask the confirmation form in ``job``; returns ``None`` on accept, else terminal outcome."""
        prev_waiting = job.waiting_for_input
        job.waiting_for_input = True
        try:
            asked = await self._ask_question(
                job,
                gate="confirm",
                request={
                    "method": "elicitation/create",
                    "params": {
                        "mode": "form",
                        "message": job.confirm_prompt or "",
                        "requestedSchema": CONFIRM_REQUESTED_SCHEMA,
                    },
                },
                private_state={"gate": "confirm"},
                status_message=f"Waiting for confirmation of '{job.command_name}'",
                question_deadline_ms=int(self._clock.now()) + DEFAULT_TASK_FORM_TIMEOUT_MS,
                unanswered_error=lambda: confirm_unanswered_error(job.command_name),
            )
            if asked.kind == "internal":
                outcome = TaskOutcome(kind="internal")
                job.early_outcome = outcome
                return outcome
            if asked.kind == "stopped":
                return TaskOutcome(kind="stopped", stop=asked.stop, stage="not-started")
            if asked.kind == "unanswered":
                outcome = TaskOutcome(
                    kind="finished",
                    result=failure(confirm_unanswered_error(job.command_name)),
                )
                job.early_outcome = outcome
                return outcome
            resp = asked.response or {}
            content = resp.get("content")
            if resp.get("action") != "accept" or not (
                isinstance(content, Mapping) and content.get("confirm") is True
            ):
                outcome = TaskOutcome(
                    kind="finished",
                    result=failure(confirm_declined_error(job.command_name)),
                )
                job.early_outcome = outcome
                return outcome
            job.confirm_valid_until = asked.asked_at + DEFAULT_TASK_FORM_TIMEOUT_MS
            try:
                res = await self._store.update(
                    job.id, job.owner, TaskWorkingChange(at=int(self._clock.now()))
                )
                resumed = res if isinstance(res, bool) else None
            except Exception:
                outcome = TaskOutcome(kind="internal")
                job.early_outcome = outcome
                return outcome
            if resumed is False:
                job.running.stop("cancelled")
                return TaskOutcome(kind="stopped", stop="cancelled", stage="not-started")
            return None
        finally:
            job.waiting_for_input = prev_waiting

    async def run_relay_gate(self, job: TaskJob, gate: TaskRelayJob) -> TaskOutcome | None:
        """Run the host-verified relay loop in ``job``; returns ``None`` on approval, else outcome."""

        async def _begin_prompt() -> tuple[RelayPrompt, dict[str, Any]] | TaskOutcome:
            if job.running.reason is not None:
                return TaskOutcome(kind="stopped", stop=job.running.reason, stage="not-started")
            try:
                begun: Any = gate.relay.begin(gate.call)
                if inspect.isawaitable(begun):
                    begun = await begun
            except Exception:
                return TaskOutcome(kind="internal")
            if job.running.reason is not None:
                return TaskOutcome(kind="stopped", stop=job.running.reason, stage="not-started")
            if isinstance(begun, CommandError):
                return TaskOutcome(kind="finished", result=failure(begun))
            if isinstance(begun, RelayPrompt):
                try:
                    return build_relay_prompt_request(begun)
                except Exception:
                    return TaskOutcome(kind="internal")
            return TaskOutcome(kind="internal")

        async def _apply_approved(decision_id: Any) -> TaskOutcome | None:
            if job.running.reason is not None:
                return TaskOutcome(kind="stopped", stop=job.running.reason, stage="not-started")
            try:
                prepared = await prepare_relay_approval(
                    gate.relay,
                    decision_id,
                    gate.call,
                    job.command_name,
                    gate.digest,
                    gate.actor,
                    gate.creds_binding,
                    gate.validated_canonical,
                    use_sdk_credentials=gate.use_sdk_credentials,
                )
                if job.running.reason is not None:
                    return TaskOutcome(kind="stopped", stop=job.running.reason, stage="not-started")
                ctx_err = apply_validated_relay_context(
                    job.context,
                    gate.call.context,
                    prepared.extra,
                    self._context_fields,
                    job.command_name,
                    dev_mode=self._dev_mode,
                    on_error=self._on_error,
                )
                if ctx_err is not None:
                    return TaskOutcome(kind="finished", result=failure(ctx_err))
                attach_relay_evidence(job.context, prepared.evidence)
                attach_relay_validated_input(job.context, job.command_name, job.validated_data)
                attach_relay_dispatch_admission(
                    job.context,
                    job.command_name,
                    prepared.validated_canonical,
                    _canonical_or_none,
                )
                return None
            except Exception:
                return TaskOutcome(kind="internal")

        if gate.initial_prompt is not None:
            try:
                current = build_relay_prompt_request(gate.initial_prompt)
            except Exception:
                return TaskOutcome(kind="internal")
        else:
            started = await _begin_prompt()
            if isinstance(started, TaskOutcome):
                return started
            current = started

        while True:
            current_prompt, current_request = current
            prev_waiting = job.waiting_for_input
            job.waiting_for_input = True
            try:
                asked = await self._ask_question(
                    job,
                    gate="relay",
                    request=current_request,
                    private_state={"gate": "relay", "state": current_prompt.state},
                    status_message=f"Waiting for confirmation of '{job.command_name}'",
                    question_deadline_ms=job.run_deadline_ms,
                    unanswered_error=lambda: confirm_unanswered_error(job.command_name),
                )
                if asked.kind == "internal":
                    outcome = TaskOutcome(kind="internal")
                    job.early_outcome = outcome
                    return outcome
                if asked.kind == "stopped":
                    return TaskOutcome(kind="stopped", stop=asked.stop, stage="not-started")
                if asked.kind == "unanswered":
                    outcome = TaskOutcome(
                        kind="finished",
                        result=failure(confirm_unanswered_error(job.command_name)),
                    )
                    job.early_outcome = outcome
                    return outcome
                resp = asked.response or {}
                if resp.get("action") != "accept":
                    outcome = TaskOutcome(
                        kind="finished",
                        result=failure(confirm_declined_error(job.command_name)),
                    )
                    job.early_outcome = outcome
                    return outcome
                try:
                    res = await self._store.update(
                        job.id, job.owner, TaskWorkingChange(at=int(self._clock.now()))
                    )
                    resumed = res if isinstance(res, bool) else None
                except Exception:
                    outcome = TaskOutcome(kind="internal")
                    job.early_outcome = outcome
                    return outcome
                if resumed is False:
                    job.running.stop("cancelled")
                    return TaskOutcome(kind="stopped", stop="cancelled", stage="not-started")
            finally:
                job.waiting_for_input = prev_waiting

            state_to_resume = current_prompt.state
            asked_url = current_prompt.url

            prev_inner_waiting = job.waiting_for_input
            try:
                while True:
                    check_now = int(self._clock.now())
                    if job.running.reason is not None:
                        return TaskOutcome(
                            kind="stopped", stop=job.running.reason, stage="not-started"
                        )
                    pre_stop = self._due_task_stop(
                        job.token_deadline_ms, job.ttl_deadline_ms, check_now, None
                    )
                    if pre_stop is not None:
                        job.running.stop(pre_stop)
                        return TaskOutcome(kind="stopped", stop=pre_stop, stage="not-started")
                    if check_now >= job.run_deadline_ms:
                        outcome = TaskOutcome(
                            kind="finished",
                            result=failure(confirm_unanswered_error(job.command_name)),
                        )
                        job.early_outcome = outcome
                        return outcome
                    heartbeat = getattr(self._store, "heartbeat", None)
                    if callable(heartbeat):
                        with suppress(Exception):
                            await heartbeat(job.id, job.owner, check_now)
                    try:
                        stored = await self._store.get(job.id, job.owner)
                        if stored is None or is_task_expired(stored, check_now):
                            job.running.stop("ttl-ended")
                            return TaskOutcome(
                                kind="stopped", stop="ttl-ended", stage="not-started"
                            )
                        if is_terminal_task_status(stored.status):
                            job.running.stop("lost")
                            return TaskOutcome(kind="stopped", stop="lost", stage="not-started")
                        if stored.cancel_requested:
                            job.running.stop("cancelled")
                            return TaskOutcome(
                                kind="stopped", stop="cancelled", stage="not-started"
                            )
                    except Exception:
                        pass

                    after_check_now = int(self._clock.now())
                    post_check_stop = job.running.reason or self._due_task_stop(
                        job.token_deadline_ms, job.ttl_deadline_ms, after_check_now, None
                    )
                    if post_check_stop is not None:
                        job.running.stop(post_check_stop)
                        return TaskOutcome(
                            kind="stopped", stop=post_check_stop, stage="not-started"
                        )
                    if after_check_now >= job.run_deadline_ms:
                        outcome = TaskOutcome(
                            kind="finished",
                            result=failure(confirm_unanswered_error(job.command_name)),
                        )
                        job.early_outcome = outcome
                        return outcome

                    # Yield supervision to `_drive_task` while awaiting the host relay callback.
                    job.waiting_for_input = False
                    try:
                        resumed_outcome: Any = gate.relay.resume(state_to_resume, gate.call)
                        if inspect.isawaitable(resumed_outcome):
                            resumed_outcome = await resumed_outcome
                    except Exception:
                        return TaskOutcome(kind="internal")

                    post_resume_stop = job.running.reason or self._due_task_stop(
                        job.token_deadline_ms, job.ttl_deadline_ms, int(self._clock.now()), None
                    )
                    if post_resume_stop is not None:
                        job.running.stop(post_resume_stop)
                        return TaskOutcome(
                            kind="stopped", stop=post_resume_stop, stage="not-started"
                        )
                    job.relay_pending_wait = False

                    if isinstance(resumed_outcome, RelayApproved):
                        err_outcome = await _apply_approved(resumed_outcome.decision_id)
                        if err_outcome is not None:
                            return err_outcome
                        try:
                            cleared = await self._store.update(
                                job.id, job.owner, TaskWorkingChange(at=int(self._clock.now()))
                            )
                        except Exception:
                            return TaskOutcome(kind="internal")
                        if cleared is False:
                            job.running.stop("cancelled")
                            return TaskOutcome(
                                kind="stopped", stop="cancelled", stage="not-started"
                            )
                        return None
                    if isinstance(resumed_outcome, RelayDeclined):
                        return TaskOutcome(
                            kind="finished",
                            result=failure(confirm_declined_error(job.command_name)),
                        )
                    if isinstance(resumed_outcome, RelayInvalid):
                        restarted = await _begin_prompt()
                        if isinstance(restarted, TaskOutcome):
                            return restarted
                        current = restarted
                        break
                    if isinstance(resumed_outcome, RelayPending):
                        try:
                            next_built = build_relay_prompt_request(resumed_outcome.prompt)
                        except Exception:
                            return TaskOutcome(kind="internal")
                        if next_built[0].url != asked_url:
                            current = next_built
                            break
                        # Same URL: stay `working` with a waiting statusMessage and wait until next poll.
                        job.waiting_for_input = True
                        job.relay_pending_wait = True
                        job.active_question_deadline_ms = job.run_deadline_ms
                        job.active_question_unanswered = lambda: confirm_unanswered_error(
                            job.command_name
                        )
                        state_to_resume = next_built[0].state
                        now = int(self._clock.now())
                        with suppress(Exception):
                            await self._store.update(
                                job.id,
                                job.owner,
                                TaskProgressChange(
                                    message=f"Waiting for decision on '{job.command_name}'",
                                    at=now,
                                ),
                            )
                        deadlines = [job.run_deadline_ms, job.ttl_deadline_ms]
                        if job.token_deadline_ms is not None:
                            deadlines.append(job.token_deadline_ms)
                        wait_ms = min(self._options.check_interval_ms, max(1, min(deadlines) - now))
                        await self._wait_for_tick_or_signal(job.running, wait_ms, watch_input=False)
                        continue
                    return TaskOutcome(kind="internal")
            finally:
                job.waiting_for_input = prev_inner_waiting
                job.relay_pending_wait = False
                job.active_question_deadline_ms = None
                job.active_question_unanswered = None

    async def run_approval_in_task(
        self,
        job: TaskJob,
        snapshot_canonical: str | None,
        read_initial: Callable[[Sequence[str]], ApprovalAnswer],
        step: TaskApprovalStep,
    ) -> CommandResult[Any]:
        """Pause inside the approval middleware to ask in the task via ``input_required``."""
        command_name = job.command_name
        if snapshot_canonical is None or step.input_binding != snapshot_canonical:
            return failure(
                CommandError(
                    code=ErrorCodes.APPROVAL_UNAVAILABLE,
                    message=(
                        f"{command_name} needs a person's approval, and middleware changed "
                        "its input before the approval step"
                    ),
                    suggestion=(
                        "Do not retry: the input changed before the approval step, so the task "
                        "cannot ask about it. Move middleware that modifies input before "
                        "validation."
                    ),
                    retryable=False,
                    recovery=Recovery(kind="external"),
                    details={"reason": "input-changed"},
                )
            )

        def _declined() -> CommandResult[Any]:
            return failure(
                CommandError(
                    code=ErrorCodes.APPROVAL_REQUIRED,
                    message=f"The user did not approve {command_name}",
                    suggestion=(
                        "Do not run this again without asking the user first; the user chose "
                        "not to approve it."
                    ),
                    retryable=False,
                    recovery=Recovery(kind="stop"),
                    details={"summary": step.summary, "reason": "declined"},
                )
            )

        initial = read_initial(step.bindings)
        if initial.kind == "decline":
            return _declined()
        if (
            initial.kind == "accept"
            and initial.accepted is not None
            and await step.admit(initial.accepted)
        ):
            with bind_approval_relay(None):
                return await step.next(
                    ApprovalAdmission(
                        via="elicitation",
                        key=initial.accepted.nonce,
                        expires_at=initial.accepted.expires_at,
                    )
                )

        retry_note: str | None = (
            "The earlier approval expired or was already used; approve again to run it."
            if initial.kind == "accept"
            else None
        )
        while True:
            hold = step.make_hold(retry_note)
            prev_waiting = job.waiting_for_input
            job.waiting_for_input = True
            try:
                outcome = await self._ask_approval_in_task(job, hold, step.summary)
                if outcome.kind == "stopped":
                    return failure(
                        CommandError(
                            code=ErrorCodes.COMMAND_CANCELLED,
                            message=f"{command_name} was cancelled before approval completed",
                            suggestion="Start the task again if the action is still needed.",
                            retryable=False,
                        )
                    )
                if outcome.kind == "decline":
                    result = _declined()
                    job.early_outcome = TaskOutcome(kind="finished", result=result)
                    return result
                if outcome.kind == "unanswered":
                    result = failure(
                        CommandError(
                            code=ErrorCodes.APPROVAL_REQUIRED,
                            message=f"{command_name} was not approved in time",
                            suggestion=(
                                "No one answered the approval in time; start the task again once "
                                "the person is ready."
                            ),
                            retryable=False,
                            recovery=Recovery(kind="external"),
                            details={"summary": step.summary, "reason": "unanswered"},
                        )
                    )
                    job.early_outcome = TaskOutcome(kind="finished", result=result)
                    return result
                if outcome.kind == "expired":
                    retry_note = (
                        "The earlier approval expired or was already used; approve again to run it."
                    )
                    continue
            finally:
                job.waiting_for_input = prev_waiting

            if step.changed():
                return failure(
                    CommandError(
                        code=ErrorCodes.APPROVAL_UNAVAILABLE,
                        message=f"{command_name}'s input changed while approval was being checked",
                        suggestion=(
                            "Pass a plain, immutable input object; do not mutate inputs or use "
                            "getters that return different values."
                        ),
                        retryable=False,
                        details={"reason": "input-changed"},
                    )
                )
            assert outcome.answer is not None
            if await step.admit(outcome.answer):
                with bind_approval_relay(None):
                    return await step.next(
                        ApprovalAdmission(
                            via="elicitation",
                            key=outcome.answer.nonce,
                            expires_at=outcome.answer.expires_at,
                        )
                    )
            retry_note = (
                "The earlier approval expired or was already used; approve again to run it."
            )

    async def _ask_approval_in_task(
        self,
        job: TaskJob,
        hold: TaskApprovalHold,
        summary: str,
    ) -> _ApprovalAskOutcome:
        def _approval_unanswered() -> CommandError:
            return CommandError(
                code=ErrorCodes.APPROVAL_REQUIRED,
                message=f"{job.command_name} was not approved in time",
                suggestion=(
                    "No one answered the approval in time; start the task again once "
                    "the person is ready."
                ),
                retryable=False,
                recovery=Recovery(kind="external"),
                details={"summary": summary, "reason": "unanswered"},
            )

        asked = await self._ask_question(
            job,
            gate="approval",
            request={
                "method": "elicitation/create",
                "params": {
                    "mode": "form",
                    "message": hold.message,
                    "requestedSchema": APPROVAL_REQUESTED_SCHEMA,
                },
            },
            private_state={
                "gate": "approval",
                "nonce": hold.nonce,
                "expiresAt": hold.expires_at,
            },
            status_message=f"Waiting for approval of '{job.command_name}'",
            question_deadline_ms=min(
                hold.expires_at, int(self._clock.now()) + DEFAULT_TASK_FORM_TIMEOUT_MS
            ),
            unanswered_error=_approval_unanswered,
        )
        if asked.kind in ("internal", "stopped"):
            return _ApprovalAskOutcome("stopped")
        if asked.kind == "unanswered":
            return _ApprovalAskOutcome("unanswered")
        resp = asked.response or {}
        content = resp.get("content")
        if resp.get("action") != "accept" or not (
            isinstance(content, Mapping) and content.get("approve") is True
        ):
            return _ApprovalAskOutcome("decline")
        approval_form_deadline = min(hold.expires_at, asked.asked_at + DEFAULT_TASK_FORM_TIMEOUT_MS)
        try:
            res = await self._store.update(
                job.id, job.owner, TaskWorkingChange(at=int(self._clock.now()))
            )
            resumed = res if isinstance(res, bool) else None
        except Exception:
            job.early_outcome = TaskOutcome(kind="internal")
            return _ApprovalAskOutcome("stopped")
        if resumed is False:
            job.running.stop("cancelled")
            return _ApprovalAskOutcome("stopped")
        if int(self._clock.now()) >= approval_form_deadline:
            return _ApprovalAskOutcome("expired")
        # If an earlier confirmation stopped counting while the approval waited, ask confirmation
        # again under a new key before admitting the approval (spec/tasks.md).
        if (
            job.confirm_valid_until is not None
            and int(self._clock.now()) >= job.confirm_valid_until
        ):
            reconfirmed = await self.ask_confirm_in_task(job)
            if reconfirmed is not None:
                if job.early_outcome is None:
                    job.early_outcome = reconfirmed
                return _ApprovalAskOutcome("stopped")
            if int(self._clock.now()) >= approval_form_deadline:
                return _ApprovalAskOutcome("expired")
        return _ApprovalAskOutcome(
            "accept",
            answer=AcceptedApproval(
                binding=hold.binding,
                nonce=hold.nonce,
                expires_at=hold.expires_at,
                mac=hold.mac,
            ),
        )

    async def _ask_question(
        self,
        job: TaskJob,
        *,
        gate: Literal["confirm", "approval", "relay"],
        request: dict[str, Any],
        private_state: dict[str, Any] | None,
        status_message: str,
        question_deadline_ms: int,
        unanswered_error: Callable[[], CommandError],
    ) -> _QuestionOutcome:
        asked_at = int(self._clock.now())
        pre_stop = self._due_task_stop(job.token_deadline_ms, job.ttl_deadline_ms, asked_at, None)
        if pre_stop is not None:
            job.running.stop(pre_stop)
            return _QuestionOutcome("stopped", stop=pre_stop)
        if job.running.reason is not None:
            return _QuestionOutcome("stopped", stop=job.running.reason)

        params = request.get("params")
        mode = params.get("mode") if isinstance(params, Mapping) else None
        deadlines = [question_deadline_ms, job.run_deadline_ms, job.ttl_deadline_ms]
        if mode == "form":
            deadlines.append(asked_at + DEFAULT_TASK_FORM_TIMEOUT_MS)
        if job.token_deadline_ms is not None:
            deadlines.append(job.token_deadline_ms)
        effective_expires_at = min(deadlines)
        if asked_at >= effective_expires_at:
            return _QuestionOutcome("unanswered")

        key = new_question_key(gate, job.used_keys)
        prev_waiting = job.waiting_for_input
        prev_deadline = job.active_question_deadline_ms
        prev_unanswered = job.active_question_unanswered
        job.waiting_for_input = True
        job.active_question_deadline_ms = effective_expires_at
        job.active_question_unanswered = unanswered_error
        try:
            try:
                res = await self._store.update(
                    job.id,
                    job.owner,
                    TaskInputRequestedChange(
                        key=key,
                        request=request,
                        private_state=private_state,
                        expires_at=effective_expires_at,
                        status_message=status_message,
                        at=asked_at,
                    ),
                )
                applied = res if isinstance(res, bool) else None
            except Exception:
                job.early_outcome = TaskOutcome(kind="internal")
                return _QuestionOutcome("internal")
            if applied is False:
                current = None
                with suppress(Exception):
                    current = await self._store.get(job.id, job.owner)
                if current is None or is_task_expired(current, asked_at):
                    job.running.stop("ttl-ended")
                    return _QuestionOutcome("stopped", stop="ttl-ended")
                if is_terminal_task_status(current.status):
                    job.running.stop("lost")
                    return _QuestionOutcome("stopped", stop="lost")
                job.running.stop("cancelled")
                return _QuestionOutcome("stopped", stop="cancelled")

            while True:
                job.running.input_event.clear()
                now = int(self._clock.now())
                if job.running.reason is not None:
                    return _QuestionOutcome("stopped", stop=job.running.reason)
                hard_stop = self._due_task_stop(
                    job.token_deadline_ms, job.ttl_deadline_ms, now, None
                )
                if hard_stop is not None:
                    job.running.stop(hard_stop)
                    return _QuestionOutcome("stopped", stop=hard_stop)

                heartbeat = getattr(self._store, "heartbeat", None)
                if callable(heartbeat):
                    with suppress(Exception):
                        await heartbeat(job.id, job.owner, now)
                try:
                    current = await self._store.get(job.id, job.owner)
                    if current is None or is_task_expired(current, now):
                        job.running.stop("ttl-ended")
                        return _QuestionOutcome("stopped", stop="ttl-ended")
                    if is_terminal_task_status(current.status):
                        job.running.stop("lost")
                        return _QuestionOutcome("stopped", stop="lost")
                    if current.cancel_requested:
                        job.running.stop("cancelled")
                        return _QuestionOutcome("stopped", stop="cancelled")
                    if current.answered_input is not None and current.answered_input.key == key:
                        return _QuestionOutcome(
                            "answered",
                            response=current.answered_input.response,
                            asked_at=asked_at,
                        )
                except Exception:
                    # Transient store failure: retry on next tick.
                    pass

                if now >= effective_expires_at:
                    return _QuestionOutcome("unanswered")

                until = max(1, effective_expires_at - now)
                wait_ms = min(self._options.check_interval_ms, until)
                await self._wait_for_tick_or_signal(job.running, wait_ms)
        finally:
            job.running.input_event.clear()
            job.waiting_for_input = prev_waiting
            job.active_question_deadline_ms = prev_deadline
            job.active_question_unanswered = prev_unanswered

    async def _wait_for_tick_or_signal(
        self, running: RunningTask, wait_ms: int, *, watch_input: bool = True
    ) -> None:
        if (
            running.reason is not None
            or running.stop_event.is_set()
            or (watch_input and running.input_event.is_set())
        ):
            return
        waiters: list[asyncio.Task[Any]] = [asyncio.create_task(running.stop_event.wait())]
        if watch_input:
            waiters.append(asyncio.create_task(running.input_event.wait()))
        try:
            await asyncio.wait(
                waiters,
                timeout=max(0.001, wait_ms / 1000.0),
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            for waiter in waiters:
                if not waiter.done():
                    waiter.cancel()
                    waiter.add_done_callback(_consume_exception)
                else:
                    _consume_exception(waiter)


__all__ = [
    "RelayPrecheckResult",
    "RunningTask",
    "StopReason",
    "StopStage",
    "TaskInputRunner",
    "TaskJob",
    "TaskOutcome",
    "TaskRelayJob",
]
