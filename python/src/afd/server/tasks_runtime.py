"""MCP Tasks runtime: creation, background execution, cancellation, deadlines,
``input_required`` gate asking, and ``tasks/get``, ``tasks/update``, ``tasks/cancel`` handlers
(``spec/tasks.md``, "Tasks"; SEP-2663).
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import replace
from typing import Any, Literal, cast

from afd.core.actor import Actor
from afd.core.clock import Clock, system_clock
from afd.core.commands import CommandContext, CommandDefinition
from afd.core.errors import CommandError, ErrorCodes, Recovery
from afd.core.idempotency_keys import idempotency_fields
from afd.core.result import CommandResult, failure
from afd.server.approval import _canonical_json, _canonical_or_none, _plain_input
from afd.server.approval_relay import ApprovalAnswers, bind_approval_relay, current_approval_relay
from afd.server.approver import ApproverPredicate, bind_approver, current_approver_call
from afd.server.auth import credentials_actor
from afd.server.auth_rules import (
    Credentials,
    _clone_verified_credentials,
    _unbrand_verified_credentials,
)
from afd.server.auth_view import ScopeView, scope_view_of
from afd.server.confirmations import (
    ConfirmationMode,
    ConfirmationStep,
    bind_confirmation_channel,
    confirmation_binding,
    current_confirmation_channel,
)
from afd.server.context_fields import ContextField
from afd.server.context_hook import HookOutcome, copy_extra, current_hook_outcome
from afd.server.human_relay import (
    HumanRelay,
    HumanRelayGate,
    bind_human_relay_channel,
)
from afd.server.principal import (
    IncompleteCredentials,
    principal_binding,
    sdk_access_token,
    sdk_credentials,
)
from afd.server.relay_evidence import (
    attach_before_task_handler,
    attach_relay_dispatch_admission,
    attach_relay_evidence,
    attach_relay_validated_input,
    attach_task_input_snapshot,
    attach_task_validated_input,
    clear_relay_state,
    clear_task_input_snapshot,
    pop_before_task_handler,
)
from afd.server.relay_wire import validated_input_for_resolver
from afd.server.session_context import is_modern_protocol
from afd.server.tasks import (
    DEFAULT_TASK_FORM_TIMEOUT_MS,
    TASKS_EXTENSION_ID,
    InMemoryTaskStore,
    TaskCall,
    TaskCancelledChange,
    TaskCancelRequestedChange,
    TaskChange,
    TaskCompletedChange,
    TaskFailedChange,
    TaskInputAnsweredChange,
    TaskOptions,
    TaskProgressChange,
    TaskRecord,
    TaskStore,
    TaskStoreError,
    finished_task_ttl_for,
    is_task_expired,
    is_task_id,
    is_terminal_task_status,
    new_task_id,
    resolve_task_options,
    task_owner_matches,
    task_tool_result,
    task_ttl_for,
)
from afd.server.tasks_input_gate import (
    PreparedRelayApproval,
    allows_request_elicitation_mode,
    apply_validated_relay_context,
    confirm_declined_error,
    confirm_input_not_canonical_error,
    confirm_required_error,
    confirm_unanswered_error,
    has_approval_token_in_result,
    missing_elicitation_capability,
    strip_approval_token_from_result,
    validate_task_input_response,
)
from afd.server.tasks_input_runner import (
    RunningTask,
    StopStage,
    TaskInputRunner,
    TaskJob,
    TaskOutcome,
    TaskRelayJob,
)
from afd.server.tasks_wire import (
    _CreatedTaskSentinel,
    _get_wire_models,
    _insufficient_scope_rpc_error,
    _internal_error_object,
    _internal_rpc_error,
    _method_not_found,
    _request_client_capabilities,
    _task_input_disabled_rpc_error,
    _task_not_found,
    _TaskCallSlot,
    _wire_create_task,
    _wire_detailed_task,
    bind_task_slot,
    completion_change,
    composite_task_error,
    current_task_slot,
    due_task_stop,
    is_created_task_sentinel,
    iso_timestamp,
    missing_tasks_capability,
    request_declares_tasks,
    task_limit_error,
    task_run_timeout_error,
    token_expired_error,
    unidentified_callers_error,
)

logger = logging.getLogger("afd.server")

__all__ = [
    "TaskRuntime",
    "_CreatedTaskSentinel",
    "_TaskCallSlot",
    "_internal_rpc_error",
    "bind_task_slot",
    "completion_change",
    "composite_task_error",
    "current_task_slot",
    "due_task_stop",
    "is_created_task_sentinel",
    "iso_timestamp",
    "missing_tasks_capability",
    "request_declares_tasks",
    "task_limit_error",
    "task_run_timeout_error",
    "token_expired_error",
    "unidentified_callers_error",
]


# ═══════════════════════════════════════════════════════════════════════════════
# RUNTIME
# ═══════════════════════════════════════════════════════════════════════════════


def _task_creation_unconfirmed_scope() -> CommandError:
    """``INSUFFICIENT_SCOPE`` refusal for a task-creating call when no missing scope can be named
    (whether the resolver returned ``"defer"`` or ``ScopeMissing(())``)."""
    return CommandError(
        code=ErrorCodes.INSUFFICIENT_SCOPE,
        message=(
            "Could not confirm that this token may start this task with this input; "
            "no particular scope is known to be missing"
        ),
        suggestion=(
            "Check the input for fields the command does not take and values the caller cannot use. "
            "Making the same call without a task may give the exact reason, though it can run the "
            "command if it is accepted."
        ),
        recovery=Recovery(kind="external"),
        details={"scopes": []},
        retryable=False,
    )


class TaskRuntime:
    """Manages MCP task lifecycle, store access, background execution and ``tasks/*`` handlers."""

    def __init__(
        self,
        *,
        get_exposed_commands: Callable[[], Sequence[CommandDefinition]],
        execute_command: Callable[[str, Any, CommandContext | None], Awaitable[Any]],
        validate_input: Callable[[CommandDefinition, Any], tuple[bool, Any]],
        store: TaskStore | None = None,
        options: TaskOptions | None = None,
        clock: Clock | None = None,
        actor: Actor | None = None,
        has_context_hook: bool = False,
        run_context_hook: Callable[[str, Any], Awaitable[HookOutcome]] | None = None,
        get_admitted_credentials: Callable[[], Credentials | None] | None = None,
        get_scope_view: Callable[[], ScopeView | None] | None = None,
        confirmations: ConfirmationMode | str = "off",
        human_relay: HumanRelay | None = None,
        get_human_relay_gate: Callable[[], HumanRelayGate | None] | None = None,
        approver: ApproverPredicate | None = None,
        context_fields: Sequence[ContextField] = (),
        get_listed_approval_commands: Callable[[], frozenset[str]] | None = None,
        has_auth_layer: bool = False,
        dev_mode: bool = False,
        on_error: Callable[[Exception], Any] | None = None,
    ) -> None:
        self._get_exposed_commands = get_exposed_commands
        self._execute_command = execute_command
        self._validate_input = validate_input
        self.store: TaskStore = store if store is not None else InMemoryTaskStore()
        # ``allow_input`` resolved once, here, where the options meet the store: unset, it is on
        # when the store keeps a task's input (spec/tasks.md, tasks 1.1). A 1.0 store then never
        # receives TaskHandlerStartedChange or the input changes.
        self.options: TaskOptions = resolve_task_options(options, self.store)
        self._clock: Clock = clock if clock is not None else system_clock
        self._actor = actor
        self._has_context_hook = has_context_hook
        self._run_context_hook = run_context_hook
        self._get_admitted_credentials = get_admitted_credentials
        self._get_scope_view = get_scope_view
        self._confirmations = confirmations
        self._human_relay = human_relay
        self._get_human_relay_gate = get_human_relay_gate
        self._approver = approver
        self._context_fields = tuple(context_fields)
        self._get_listed_approval_commands = get_listed_approval_commands
        self._has_auth_layer = has_auth_layer
        self._dev_mode = dev_mode
        self._on_error = on_error
        self._running: dict[str, RunningTask] = {}

    @property
    def allow_input(self) -> bool:
        """Whether this server asks a person in a task: ``options.allow_input`` as resolved for
        the store (``spec/tasks.md``, ``tasks`` 1.1)."""
        return self.options.allow_input is True

    def _make_input_runner(self) -> TaskInputRunner:
        gate = self._get_human_relay_gate() if self._get_human_relay_gate is not None else None
        return TaskInputRunner(
            store=self.store,
            options=self.options,
            clock=self._clock,
            due_task_stop=due_task_stop,
            human_relay=self._human_relay,
            human_relay_gate=gate,
            context_fields=self._context_fields,
            has_auth_layer=self._has_auth_layer,
            dev_mode=self._dev_mode,
            on_error=self._on_error,
        )

    @classmethod
    def for_server(
        cls, server: Any, config: Any, *, allow_input: bool | None = None
    ) -> TaskRuntime:
        """Build a :class:`TaskRuntime` wired to ``server`` and its ``config``.

        ``allow_input`` is the server's effective value, resolved once where it is built, so the
        runtime never reads the store's ``keeps_input`` a second time. ``None`` resolves it here.
        """
        options = config.task_options
        if allow_input is not None:
            options = dataclasses.replace(
                options if options is not None else TaskOptions(), allow_input=allow_input
            )
        return cls(
            get_exposed_commands=lambda: server.list_exposed_commands(
                interface="mcp", include_bootstrap=False, context_filtered=False
            ),
            execute_command=server._execute_command,
            validate_input=server._check_input,
            store=config.task_store,
            options=options,
            clock=config.clock,
            actor=config.actor,
            has_context_hook=config.context_hook is not None,
            run_context_hook=(
                server._run_context_hook if config.context_hook is not None else None
            ),
            get_admitted_credentials=server._current_admitted_credentials,
            get_scope_view=server._current_scope_view,
            confirmations=server._confirmations,
            human_relay=config.human_relay,
            get_human_relay_gate=lambda: server._get_human_relay_gate(
                server.list_exposed_commands(
                    interface="mcp", include_bootstrap=True, context_filtered=False
                )
            ),
            approver=config.approver,
            context_fields=config.context_fields,
            get_listed_approval_commands=server._listed_approval_commands,
            has_auth_layer=server._auth_layer is not None,
            dev_mode=config.dev_mode,
            on_error=config.on_error,
        )

    def _is_gated_task_command(self, command: CommandDefinition) -> bool:
        listed = (
            self._get_listed_approval_commands()
            if self._get_listed_approval_commands is not None
            else frozenset()
        )
        return (
            getattr(command, "confirmation_mode", None) == "host-verified"
            or (self._confirmations != "off" and command.confirm_prompt is not None)
            or (command.approval is not None and command.approval != "not-required")
            or command.name in listed
        )

    @property
    def serves_tasks(self) -> bool:
        """Whether at least one MCP-exposed command declares ``task`` as optional or required."""
        return any(cmd.task in ("optional", "required") for cmd in self._get_exposed_commands())

    @property
    def _hook_identifies_callers(self) -> bool:
        return self.options.callers_identified_by_hook and self._has_context_hook

    def _admitted_credentials(self) -> Credentials | None:
        return (
            self._get_admitted_credentials() if self._get_admitted_credentials is not None else None
        )

    def _current_scope_view(self) -> ScopeView | None:
        return self._get_scope_view() if self._get_scope_view is not None else None

    def identifies_caller(self, request_context: Any) -> bool:
        """Whether callers can be told apart on the transport of ``request_context``."""
        is_http = getattr(request_context, "request", None) is not None
        if not is_http:
            return True
        if self._hook_identifies_callers:
            return True
        if self._admitted_credentials() is not None:
            return True
        return sdk_access_token() is not None

    def declares_tasks_for(self, request_context: Any) -> bool:
        """Whether the server advertises and serves ``io.modelcontextprotocol/tasks`` for ``request_context``."""
        return self.serves_tasks and self.identifies_caller(request_context)

    def dispose(self) -> None:
        """Abort all locally running tasks without overwriting shared store state."""
        for running in list(self._running.values()):
            running.stop("lost")
        self._running.clear()

    async def dispatch_command(
        self,
        command: CommandDefinition,
        command_input: Any,
        context: CommandContext,
        *,
        acknowledged: bool | set[str] | None = None,
        how_to_acknowledge: str | None = None,
    ) -> Any:
        """Decide whether a single-command MCP call runs inline, fails, or starts a task.

        Returns ``None`` to run inline, a ``CommandResult`` failure (e.g. ``UNAUTHORIZED`` or
        ``RATE_LIMITED``), or a :class:`_CreatedTaskSentinel` when a task was started. Raises
        ``MCPError(-32021)`` when ``task == "required"`` and the client did not declare the
        extension.
        """
        if command.task not in ("optional", "required"):
            return None
        slot = current_task_slot()
        if slot is None:
            # Outside an MCP `tools/call` (e.g. direct `route_tool_call` or `server.execute`):
            # run inline.
            return None
        req_ctx = slot.request_context
        if not self.identifies_caller(req_ctx):
            if command.task == "required":
                return failure(unidentified_callers_error(command.name))
            return None
        if not request_declares_tasks(req_ctx):
            if command.task == "required":
                raise missing_tasks_capability()
            return None
        return await self._start_task(
            command,
            command_input,
            context,
            slot,
            acknowledged=acknowledged,
            how_to_acknowledge=how_to_acknowledge,
        )

    async def _start_task(
        self,
        command: CommandDefinition,
        command_input: Any,
        context: CommandContext,
        slot: _TaskCallSlot,
        *,
        acknowledged: bool | set[str] | None = None,
        how_to_acknowledge: str | None = None,
    ) -> Any:
        outcome = current_hook_outcome()
        admitted = self._admitted_credentials()
        default_actor = (
            credentials_actor(admitted)
            if admitted is not None
            else (self._actor or Actor(kind="agent"))
        )
        actor = (
            outcome.actor_at_start
            if outcome is not None and outcome.actor_at_start is not None
            else context.actor or default_actor
        )
        token = None if admitted is not None else sdk_access_token()

        # For a host-verified retry carrying a pending state or pending-list entry, reuse the
        # inline relay's stored validated input first so dynamic defaults stay bound across the
        # decision (spec/tasks.md).
        pending_validated: tuple[Any] | None = None
        if (
            self.options.allow_input
            and getattr(command, "confirmation_mode", None) == "host-verified"
            and self._get_human_relay_gate is not None
        ):
            relay_gate_obj = self._get_human_relay_gate()
            if relay_gate_obj is not None:
                owner_for_pending: str | None = None
                with suppress(IncompleteCredentials, TypeError):
                    creds_for_pending = admitted if admitted is not None else sdk_credentials()
                    owner_for_pending = principal_binding(actor, creds_for_pending)
                if owner_for_pending is not None:
                    pending_validated = relay_gate_obj.resolve_pending_input(
                        command, command_input, owner_for_pending
                    )

        # Validated once, as the inline call would be, before anything is recorded: an input the
        # command refuses is answered inline and gets no task.
        if pending_validated is not None:
            checked = pending_validated[0]
        else:
            valid, checked = self._validate_input(command, command_input)
            if not valid:
                return checked

        try:
            credentials = admitted if admitted is not None else sdk_credentials()
            owner = principal_binding(actor, credentials)
        except (IncompleteCredentials, TypeError):
            logger.warning("refusing task start for '%s': incomplete credentials", command.name)
            raise _internal_rpc_error() from None

        input_runner = self._make_input_runner() if self.options.allow_input else None
        store_input: Any = None
        record_snapshot: Any = None
        snapshot_canonical: str | None = None
        needs_confirm = False
        confirm_valid_until: int | None = None
        pre_approved_relay: PreparedRelayApproval | None = None
        pre_approved_relay_context: CommandContext | None = None
        relay_gate: TaskRelayJob | None = None
        initial_approval_answers: ApprovalAnswers | None = None
        creating_approver = current_approver_call() if self.options.allow_input else None
        confirm_channel = current_confirmation_channel()
        can_elicit_form = bool(confirm_channel is not None and confirm_channel.can_elicit)
        gated_command = self._is_gated_task_command(command)

        if self.options.allow_input:
            assert input_runner is not None
            is_host_verified = getattr(command, "confirmation_mode", None) == "host-verified"
            is_confirm_gated = (
                not is_host_verified
                and self._confirmations != "off"
                and command.confirm_prompt is not None
            )

            # Refusals the inline gates make first: canonical JSON for confirmation before snapshot.
            if is_confirm_gated:
                try:
                    confirmation_binding(
                        [
                            ConfirmationStep(
                                command.name, {} if command_input is None else command_input
                            )
                        ]
                    )
                    _canonical_json(_plain_input(checked))
                except (TypeError, ValueError, RecursionError):
                    return failure(confirm_input_not_canonical_error(command.name))

            # Snapshot the validated input (deep copy in Python) before scope checks and `create`
            # so every check (creation, poll, update) decides on the exact same value.
            try:
                store_input = copy.deepcopy(checked)
                record_snapshot = copy.deepcopy(store_input)
                check_snapshot = copy.deepcopy(store_input)
            except Exception:
                return failure(
                    CommandError(
                        code=ErrorCodes.INTERNAL_ERROR,
                        message="The task could not be recorded, so nothing ran",
                        suggestion="Retry later.",
                        retryable=True,
                    )
                )
            snapshot_canonical = _canonical_or_none(check_snapshot)

            # Before any gate is worked out, check the caller's input-specific scopes on the
            # validated snapshot (a resolver's `defer` counts as a failure).
            if gated_command:
                view = scope_view_of(context) or self._current_scope_view()
                if view is not None:
                    resolver_input = (
                        validated_input_for_resolver(check_snapshot)
                        if view.has_resolver
                        else check_snapshot
                    )
                    decision = view.decide_task_input(command.name, resolver_input)
                    if decision != "proceed":
                        if not decision.forbidden:
                            return failure(_task_creation_unconfirmed_scope())
                        return failure(view.insufficient_scope(decision.forbidden))

            if is_host_verified:
                pre = await input_runner.precheck_host_verified(
                    command,
                    command_input,
                    checked,
                    context,
                    actor,
                    owner,
                )
                if pre.kind == "error":
                    assert pre.error is not None
                    return failure(pre.error)
                if pre.kind == "approved":
                    pre_approved_relay = pre.approval
                    pre_approved_relay_context = pre.relay_context
                    # Validate any ContextField keys replaced by `approved_context` before
                    # `store.create`, so invalid replacements fail inline without creating a task.
                    if pre_approved_relay is not None:
                        staging_ctx = CommandContext(
                            trace_id=context.trace_id,
                            extra=copy_extra(context.extra)
                            if isinstance(context.extra, Mapping)
                            else {},
                            actor=copy.copy(actor) if actor is not None else None,
                            clock=context.clock,
                            random=context.random,
                            credentials=context.credentials,
                        )
                        ctx_err = apply_validated_relay_context(
                            staging_ctx,
                            pre_approved_relay_context,
                            pre_approved_relay.extra,
                            self._context_fields,
                            command.name,
                            dev_mode=self._dev_mode,
                            on_error=self._on_error,
                        )
                        if ctx_err is not None:
                            return failure(ctx_err)
                        pre_approved_relay_context = staging_ctx
                else:
                    relay_gate = pre.gate
            elif is_confirm_gated:
                binding = confirmation_binding(
                    [ConfirmationStep(command.name, {} if command_input is None else command_input)]
                )
                response = (
                    await confirm_channel.response(binding)
                    if confirm_channel is not None
                    else "missing"
                )
                if response == "decline":
                    return failure(confirm_declined_error(command.name))
                if response == "accept":
                    expiry_fn = getattr(confirm_channel, "response_expiry", None)
                    raw_expiry = await expiry_fn(binding) if callable(expiry_fn) else None
                    confirm_valid_until = (
                        raw_expiry
                        if isinstance(raw_expiry, int)
                        else int(self._clock.now()) + DEFAULT_TASK_FORM_TIMEOUT_MS
                    )
                else:
                    covered = self._confirmations == "enforce" and (
                        (confirm_channel is not None and confirm_channel.acknowledged)
                        or acknowledged is True
                        or (isinstance(acknowledged, set) and command.name in acknowledged)
                    )
                    if not covered:
                        if confirm_channel is not None and confirm_channel.can_elicit:
                            needs_confirm = True
                        else:
                            return failure(
                                confirm_required_error(
                                    command,
                                    self._confirmations,
                                    how_to_acknowledge or "repeat the call with confirm: true",
                                )
                            )

            # Carry any inline approval answer/decline from the creating call into the task run.
            inline_approval = current_approval_relay()
            if inline_approval is not None:
                initial_approval_answers = await inline_approval.answers()

        now = int(self._clock.now())
        with suppress(Exception):
            await self.store.expire(now)

        if admitted is not None:
            expires_at_seconds: int | None = admitted.expires_at
        else:
            raw_exp = getattr(token, "expires_at", None) if token is not None else None
            expires_at_seconds = (
                raw_exp if isinstance(raw_exp, int) and not isinstance(raw_exp, bool) else None
            )
        ttl_ms = task_ttl_for(self.options, now, expires_at_seconds)
        task_id = new_task_id()
        record = TaskRecord(
            id=task_id,
            owner=owner,
            command=command.name,
            status="working",
            created_at=now,
            last_updated_at=now,
            ttl_ms=ttl_ms,
            poll_interval_ms=self.options.poll_interval_ms,
            cancel_requested=False,
            handler_started=False if self.options.allow_input else None,
            has_input_snapshot=bool(self.options.allow_input and gated_command),
            input_snapshot=record_snapshot
            if (self.options.allow_input and gated_command)
            else None,
        )

        if len(self._running) >= self.options.max_running:
            return failure(task_limit_error())

        running = RunningTask()
        self._running[task_id] = running
        transferred = False
        task_credentials: Credentials | None = None
        try:
            try:
                # The store's own copy of the very value the command runs with (a model stays a
                # model), built here, so a value that cannot be copied fails the call as a store
                # that cannot record it does: nothing ran.
                call_input = store_input if self.options.allow_input else copy.deepcopy(checked)
                await self.store.create(
                    record, TaskCall(command=command, input=call_input, context=context)
                )
            except TaskStoreError as exc:
                if exc.kind in ("owner-limit", "total-limit"):
                    return failure(task_limit_error())
                # The host's own refusal, answered as the inline call's failure.
                if exc.kind == "refused" and exc.error is not None:
                    return failure(exc.error)
                return failure(
                    CommandError(
                        code=ErrorCodes.INTERNAL_ERROR,
                        message="The task could not be recorded, so nothing ran",
                        suggestion="Retry later.",
                        retryable=True,
                    )
                )
            except Exception:
                return failure(
                    CommandError(
                        code=ErrorCodes.INTERNAL_ERROR,
                        message="The task could not be recorded, so nothing ran",
                        suggestion="Retry later.",
                        retryable=True,
                    )
                )

            progress_state: dict[str, Any] = {"pending": False, "message": None}
            progress_event = asyncio.Event()

            def report_progress(message: str) -> None:
                if isinstance(message, str):
                    progress_state["message"] = message
                    progress_state["pending"] = True
                    progress_event.set()

            def take_progress() -> str | None:
                if not progress_state["pending"]:
                    return None
                progress_state["pending"] = False
                progress_event.clear()
                msg = progress_state["message"]
                progress_state["message"] = None
                return str(msg) if msg is not None else None

            if admitted is not None:
                task_credentials = _clone_verified_credentials(admitted) or admitted

            call_view = scope_view_of(context) or self._current_scope_view()
            task_view = (
                call_view.with_credentials(task_credentials)
                if call_view is not None and task_credentials is not None
                else call_view
            )

            task_extra = copy_extra(context.extra) if isinstance(context.extra, Mapping) else {}

            task_context = CommandContext(
                trace_id=context.trace_id,
                # MCP Tasks are bounded by their own run budget (default 1 h), TTL and cancel_event
                # rather than the inline server default_timeout_ms; keep an explicit timeout if set.
                timeout=context.timeout if context.timeout is not None else 0,
                extra=task_extra,
                actor=copy.copy(actor) if actor is not None else None,
                clock=context.clock,
                random=context.random,
                approval=context.approval if self.options.allow_input else None,
                credentials=task_credentials,
                report_progress=report_progress,
                cancel=running.cancel_event,
                signal=running.cancel_event,
                _output_budget_ask=getattr(context, "_output_budget_ask", None),
                _scope_view=task_view,
                # The handler still gets the call's key (K3), but nothing acts on it: neither
                # the idempotency step nor the retry middleware (spec/idempotency.md, S11).
                **{**idempotency_fields(context), "_task_run": True},
            )
            if creating_approver is not None:
                bind_approver(task_context, creating_approver)
            # The input validated above, taken by the executor in place of validating it again.
            attach_task_validated_input(task_context, command.name, checked)

            token_deadline_ms = (
                expires_at_seconds * 1000 if expires_at_seconds is not None else None
            )
            ttl_deadline_ms = record.created_at + record.ttl_ms
            run_deadline_ms = record.created_at + self.options.max_run_ms

            job = TaskJob(
                id=task_id,
                owner=owner,
                command_name=command.name,
                confirm_prompt=command.confirm_prompt,
                mutation=bool(command.mutation),
                created_at=record.created_at,
                expires_at_seconds=expires_at_seconds,
                command_input=command_input,
                validated_data=checked,
                context=task_context,
                running=running,
                take_progress=take_progress,
                progress_event=progress_event,
                token_deadline_ms=token_deadline_ms,
                ttl_deadline_ms=ttl_deadline_ms,
                run_deadline_ms=run_deadline_ms,
                verified_credentials=task_credentials,
                needs_confirm=needs_confirm,
                can_elicit_form=can_elicit_form,
                confirm_valid_until=confirm_valid_until,
                relay_gate=relay_gate,
            )

            if self.options.allow_input:
                assert input_runner is not None
                if relay_gate is not None:
                    input_runner.rebind_relay_gate(relay_gate, task_context, task_credentials)
                attach_before_task_handler(
                    task_context, lambda: input_runner.mark_handler_started(job)
                )
                if snapshot_canonical is not None:
                    attach_task_input_snapshot(task_context, command.name, snapshot_canonical)
                if pre_approved_relay is not None:
                    apply_validated_relay_context(
                        task_context,
                        pre_approved_relay_context,
                        {},
                        self._context_fields,
                        command.name,
                        dev_mode=self._dev_mode,
                        on_error=self._on_error,
                    )
                    attach_relay_evidence(task_context, pre_approved_relay.evidence)
                    attach_relay_validated_input(task_context, command.name, checked)
                    attach_relay_dispatch_admission(
                        task_context,
                        command.name,
                        pre_approved_relay.validated_canonical,
                        _canonical_or_none,
                    )
                elif (
                    can_elicit_form
                    and creating_approver is None
                    and getattr(command, "confirmation_mode", None) != "host-verified"
                ):
                    job.approval_relay = input_runner.create_task_approval_relay(
                        job, snapshot_canonical, initial_approval_answers
                    )

            driver = asyncio.create_task(self._run_task(job, input_runner))
            running.driver_task = driver
            driver.add_done_callback(_consume_task_exception)
            transferred = True
        finally:
            if not transferred:
                self._running.pop(task_id, None)
                if task_credentials is not None:
                    _unbrand_verified_credentials(task_credentials)
                if "task_context" in locals():
                    pop_before_task_handler(task_context)
                    clear_task_input_snapshot(task_context)
                    clear_relay_state(task_context)

        wire = _wire_create_task(record)
        slot.created_task = wire
        return _CreatedTaskSentinel(wire)

    async def _run_task(self, job: TaskJob, input_runner: TaskInputRunner | None) -> None:
        outcome: TaskOutcome
        try:
            with (
                bind_confirmation_channel(None),
                bind_approval_relay(job.approval_relay),
                bind_human_relay_channel(None),
                bind_task_slot(None),
            ):
                outcome = await self._drive_task(job, input_runner)
        except asyncio.CancelledError:
            outcome = TaskOutcome(
                kind="stopped",
                stop=job.running.reason or "lost",
                stage="running" if job.handler_started else "not-started",
            )
        except Exception:
            outcome = TaskOutcome(kind="internal")
        finally:
            self._running.pop(job.id, None)
            pop_before_task_handler(job.context)
            clear_task_input_snapshot(job.context)
            clear_relay_state(job.context)
            if isinstance(job.verified_credentials, Credentials):
                _unbrand_verified_credentials(job.verified_credentials)

        now = int(self._clock.now())
        final_ttl_ms = finished_task_ttl_for(
            self.options, job.created_at, now, job.expires_at_seconds
        )
        change: TaskChange
        if outcome.kind == "finished":
            err = getattr(outcome.result, "error", None)
            err_details = getattr(err, "details", None) if err is not None else None
            approval_refusal = bool(
                self.options.allow_input
                and isinstance(outcome.result, CommandResult)
                and not outcome.result.success
                and err is not None
                and (
                    err.code == ErrorCodes.APPROVAL_REQUIRED
                    or (isinstance(err_details, Mapping) and "approvalToken" in err_details)
                )
            )
            change = completion_change(
                outcome.result,
                self.options.max_result_bytes,
                now,
                final_ttl_ms,
                approval_refusal=approval_refusal,
            )
        elif outcome.kind == "internal":
            change = TaskFailedChange(error=_internal_error_object(), at=now, ttl_ms=final_ttl_ms)
        elif outcome.stop == "cancelled":
            change = TaskCancelledChange(at=now, ttl_ms=final_ttl_ms)
        elif outcome.stop == "token-expired":
            change = TaskCompletedChange(
                result=task_tool_result(
                    failure(token_expired_error(outcome.stage, job.mutation)),
                    is_error=True,
                ),
                at=now,
                ttl_ms=final_ttl_ms,
            )
        elif outcome.stop == "run-timeout":
            change = TaskCompletedChange(
                result=task_tool_result(
                    failure(task_run_timeout_error(outcome.stage, job.mutation)),
                    is_error=True,
                ),
                at=now,
                ttl_ms=final_ttl_ms,
            )
        elif outcome.stop == "ttl-ended":
            with suppress(Exception):
                await self.store.expire(now)
            return
        else:
            # 'lost': another process or server shutdown ended it; write nothing.
            return

        for attempt in range(3):
            try:
                await self.store.update(job.id, job.owner, change)
                break
            except Exception:
                if attempt < 2:
                    await asyncio.sleep(self.options.check_interval_ms / 1000.0)

    async def _drive_task(
        self,
        job: TaskJob,
        input_runner: TaskInputRunner | None,
    ) -> TaskOutcome:
        initial_stop = (
            due_task_stop(
                job.token_deadline_ms,
                job.ttl_deadline_ms,
                int(self._clock.now()),
                job.run_deadline_ms,
            )
            or job.running.reason
        )
        if initial_stop is not None:
            return TaskOutcome(kind="stopped", stop=initial_stop, stage="not-started")

        async def _run_command() -> TaskOutcome:
            if job.relay_gate is not None:
                assert input_runner is not None
                relayed = await input_runner.run_relay_gate(job, job.relay_gate)
                if relayed is not None:
                    return relayed
            elif job.needs_confirm:
                assert input_runner is not None
                confirmed = await input_runner.ask_confirm_in_task(job)
                if confirmed is not None:
                    return confirmed

            pre_exec_stop = job.running.reason or due_task_stop(
                job.token_deadline_ms,
                job.ttl_deadline_ms,
                int(self._clock.now()),
                job.run_deadline_ms,
            )
            if pre_exec_stop is not None:
                job.running.stop(pre_exec_stop)
                return TaskOutcome(kind="stopped", stop=pre_exec_stop, stage="not-started")

            if not self.options.allow_input:
                job.handler_started = True
            result = await self._execute_command(job.command_name, job.command_input, job.context)
            return TaskOutcome(kind="finished", result=result, stage="finished")

        exec_task: asyncio.Task[TaskOutcome] = asyncio.create_task(_run_command())
        job.running.exec_task = exec_task
        exec_task.add_done_callback(_consume_task_exception)

        def _current_stage() -> StopStage:
            return "running" if job.handler_started else "not-started"

        while True:
            if job.early_outcome is not None:
                if not exec_task.done():
                    exec_task.cancel()
                return job.early_outcome
            if job.running.reason == "lost":
                if not exec_task.done():
                    exec_task.cancel()
                return TaskOutcome(kind="stopped", stop="lost", stage=_current_stage())

            if exec_task.done():
                if job.early_outcome is not None:
                    return job.early_outcome
                if exec_task.cancelled():
                    return TaskOutcome(
                        kind="stopped",
                        stop=job.running.reason or "cancelled",
                        stage=_current_stage(),
                    )
                exc = exec_task.exception()
                if exc is not None:
                    return TaskOutcome(kind="internal", stage=_current_stage())
                exec_outcome = exec_task.result()
                if exec_outcome.kind != "finished":
                    return exec_outcome
                # If a pre-handler stop prevented the handler from starting, report that stop.
                if not job.handler_started and job.running.reason is not None:
                    return TaskOutcome(kind="stopped", stop=job.running.reason, stage="not-started")
                # A handler that already returned keeps its result unless token or TTL expired.
                due = due_task_stop(
                    job.token_deadline_ms, job.ttl_deadline_ms, int(self._clock.now())
                )
                if due is not None:
                    return TaskOutcome(
                        kind="stopped",
                        stop=due,
                        stage="finished" if job.handler_started else "not-started",
                    )
                final_msg = job.take_progress()
                if final_msg is not None:
                    with suppress(Exception):
                        await self.store.update(
                            job.id,
                            job.owner,
                            TaskProgressChange(message=final_msg, at=int(self._clock.now())),
                        )
                return exec_outcome

            now = int(self._clock.now())
            # While an active question owns `waiting_for_input`, it normally enforces its own
            # question/token/TTL deadlines and heartbeats — but keep independent deadline
            # supervision active here so a stalled store operation cannot hold a run slot past
            # token expiry, TTL, question expiry, or the run budget.
            if job.waiting_for_input:
                hard_due = due_task_stop(job.token_deadline_ms, job.ttl_deadline_ms, now, None)
                if hard_due is not None:
                    job.running.stop(hard_due)
                elif job.running.reason is None:
                    q_deadline = (
                        min(job.active_question_deadline_ms, job.run_deadline_ms)
                        if job.active_question_deadline_ms is not None
                        else job.run_deadline_ms
                    )
                    if now >= q_deadline:
                        # Wake a non-stalled `_ask_question` so it can observe any answer written
                        # before the deadline; give it up to one check interval (capped at 1 s)
                        # before concluding a store await is stalled, then recheck current
                        # deadlines and stop state so a newly started follow-up question or a
                        # concurrent cancel/token/TTL stop is never overwritten.
                        grace_s = min(max(0.01, self.options.check_interval_ms / 1000.0), 1.0)
                        job.running.notify_input()
                        with suppress(TimeoutError, asyncio.CancelledError, Exception):
                            await asyncio.wait_for(asyncio.shield(exec_task), timeout=grace_s)
                        now_after = int(self._clock.now())
                        hard_after = due_task_stop(
                            job.token_deadline_ms, job.ttl_deadline_ms, now_after, None
                        )
                        if hard_after is not None:
                            job.running.stop(hard_after)
                        else:
                            cur_q_deadline = (
                                min(job.active_question_deadline_ms, job.run_deadline_ms)
                                if job.active_question_deadline_ms is not None
                                else job.run_deadline_ms
                            )
                            if (
                                not exec_task.done()
                                and job.waiting_for_input
                                and job.running.reason is None
                                and now_after >= cur_q_deadline
                            ):
                                unanswered_fn = job.active_question_unanswered
                                exec_task.cancel()
                                err = (
                                    unanswered_fn()
                                    if unanswered_fn is not None
                                    else confirm_unanswered_error(job.command_name)
                                )
                                return TaskOutcome(kind="finished", result=failure(err))
            else:
                due = due_task_stop(
                    job.token_deadline_ms, job.ttl_deadline_ms, now, job.run_deadline_ms
                )
                if due is not None:
                    job.running.stop(due)

                if job.running.reason is None:
                    msg = job.take_progress()
                    if msg is not None:
                        with suppress(Exception):
                            await self.store.update(
                                job.id, job.owner, TaskProgressChange(message=msg, at=now)
                            )
                    heartbeat = getattr(self.store, "heartbeat", None)
                    if callable(heartbeat):
                        with suppress(Exception):
                            await heartbeat(job.id, job.owner, now)
                    try:
                        current = await self.store.get(job.id, job.owner)
                        if current is None or is_task_expired(current, now):
                            job.running.stop("ttl-ended")
                        elif is_terminal_task_status(current.status):
                            job.running.stop("lost")
                        elif current.cancel_requested:
                            job.running.stop("cancelled")
                    except Exception:
                        # Transient store read failure: try again on the next check.
                        pass

            reason = job.running.reason
            if reason in ("lost", "ttl-ended"):
                if not exec_task.done():
                    exec_task.cancel()
                return TaskOutcome(kind="stopped", stop=reason, stage=_current_stage())
            if exec_task.done():
                continue
            if reason is not None:
                if not exec_task.done():
                    exec_task.cancel()
                if reason == "run-timeout" and job.relay_pending_wait and not job.handler_started:
                    return TaskOutcome(
                        kind="finished",
                        result=failure(confirm_unanswered_error(job.command_name)),
                    )
                return TaskOutcome(kind="stopped", stop=reason, stage=_current_stage())

            hard_deadline = min(job.ttl_deadline_ms, job.run_deadline_ms)
            nearest = (
                min(job.token_deadline_ms, hard_deadline)
                if job.token_deadline_ms is not None
                else hard_deadline
            )
            until_ms = max(1, nearest - now)
            wait_s = min(self.options.check_interval_ms, until_ms) / 1000.0

            stop_waiter = asyncio.create_task(job.running.stop_event.wait())
            progress_waiter = asyncio.create_task(job.progress_event.wait())
            try:
                await asyncio.wait(
                    {exec_task, stop_waiter, progress_waiter},
                    timeout=wait_s,
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                for waiter in (stop_waiter, progress_waiter):
                    if not waiter.done():
                        waiter.cancel()
                        waiter.add_done_callback(_consume_task_exception)
                    else:
                        _consume_task_exception(waiter)

    # ── tasks/* handlers & SDK Extension ──────────────────────────────────

    def _check_mcp_name(self, ctx: Any, task_id: str) -> None:
        """Enforce ``Mcp-Name == params.taskId`` on MCP 2026-07-28 Streamable HTTP (``-32020``)."""
        if not is_modern_protocol(getattr(ctx, "protocol_version", None)):
            return
        request = getattr(ctx, "request", None)
        if request is None:
            return
        headers = getattr(request, "headers", None)
        if headers is None:
            return
        from mcp import MCPError
        from mcp.shared.inbound import MCP_NAME_HEADER, decode_header_value
        from mcp_types import HEADER_MISMATCH

        getlist = getattr(headers, "getlist", None)
        if callable(getlist):
            values = list(getlist(MCP_NAME_HEADER))
        else:
            raw = headers.get(MCP_NAME_HEADER)
            values = [raw] if raw is not None else []
        if len(values) > 1:
            raise MCPError(
                code=HEADER_MISMATCH,
                message=f"{MCP_NAME_HEADER} header appears more than once",
            )
        if not values or decode_header_value(values[0]) != task_id:
            raise MCPError(
                code=HEADER_MISMATCH,
                message=f"{MCP_NAME_HEADER} header does not match the request body's 'taskId' parameter",
            )

    async def _resolve_caller(
        self, method: str, ctx: Any, task_id: str
    ) -> tuple[str, ScopeView | None, CommandContext]:
        from mcp import MCPError
        from mcp_types import INTERNAL_ERROR, INVALID_REQUEST

        if not self.declares_tasks_for(ctx):
            raise _method_not_found(method)
        self._check_mcp_name(ctx, task_id)
        if not request_declares_tasks(ctx):
            raise missing_tasks_capability()

        view = self._current_scope_view()
        if view is not None:
            req_dec = view.decide_request()
            if req_dec != "proceed":
                raise _insufficient_scope_rpc_error(view, req_dec.forbidden)

        admitted = self._admitted_credentials()
        default_actor = (
            credentials_actor(admitted)
            if admitted is not None
            else copy.copy(self._actor or Actor(kind="agent"))
        )
        if self._run_context_hook is not None:
            outcome = await self._run_context_hook(method, ctx)
            if outcome.refusal is not None:
                if outcome.refusal.code == ErrorCodes.INTERNAL_ERROR:
                    raise MCPError(code=INTERNAL_ERROR, message="Internal error")
                data: dict[str, Any] = {"code": outcome.refusal.code}
                if outcome.refusal.suggestion is not None:
                    data["suggestion"] = outcome.refusal.suggestion
                if outcome.refusal.retryable is not None:
                    data["retryable"] = outcome.refusal.retryable
                raise MCPError(
                    code=INVALID_REQUEST,
                    message=outcome.refusal.message,
                    data=data,
                )
            actor = outcome.actor_at_start if outcome.actor_at_start is not None else default_actor
            hooked = outcome.context
        else:
            actor = default_actor
            hooked = None

        try:
            credentials = admitted if admitted is not None else sdk_credentials()
            owner = principal_binding(actor, credentials)
        except (IncompleteCredentials, TypeError):
            logger.warning("refusing %s: incomplete credentials", method)
            raise _internal_rpc_error() from None
        # The context the caller's request runs with, which the store's ``get_for`` and
        # ``approver`` predicate receive: the actor the binding was made from, and only the
        # credentials the server verified itself (``afd.server.Credentials``), never the SDK
        # path's bare identity, which binds the owner but is not one.
        context = copy.copy(hooked) if hooked is not None else CommandContext()
        context.extra = {
            **(copy_extra(context.extra) if isinstance(context.extra, Mapping) else {}),
            "interface": "mcp",
            "remote": True,
        }
        context.actor = actor
        context.credentials = admitted
        return owner, view, context

    async def _find_task(
        self,
        owner: str,
        view: ScopeView | None,
        task_id: str,
        *,
        needs_command: bool,
        caller: CommandContext | None = None,
    ) -> TaskRecord:
        if not is_task_id(task_id):
            raise _task_not_found()
        try:
            get_for = getattr(self.store, "get_for", None)
            record: TaskRecord | None
            if callable(get_for) and caller is not None:
                record = cast("TaskRecord | None", await get_for(task_id, owner, caller))
            else:
                record = await self.store.get(task_id, owner)
        except Exception:
            raise _internal_rpc_error() from None
        now = int(self._clock.now())
        exposed_names = {cmd.name for cmd in self._get_exposed_commands()}
        if (
            record is None
            or record.id != task_id
            or not task_owner_matches(record.owner, owner)
            or is_task_expired(record, now)
            or record.command not in exposed_names
            or (view is not None and not view.known(record.command))
        ):
            raise _task_not_found()
        if needs_command and view is not None:
            decision = view.decide_task(record.command)
            if decision != "proceed":
                raise _insufficient_scope_rpc_error(view, decision.forbidden)
        return record

    def _check_input_scope(self, view: ScopeView | None, record: TaskRecord) -> None:
        if view is None:
            return
        snapshot = record.input_snapshot if record.has_input_snapshot else None
        resolver_input = validated_input_for_resolver(snapshot) if view.has_resolver else snapshot
        decision = view.decide_task_input(record.command, resolver_input)
        if decision != "proceed":
            raise _insufficient_scope_rpc_error(view, decision.forbidden)

    async def handle_get(self, ctx: Any, params: Any) -> Any:
        owner, view, caller = await self._resolve_caller("tasks/get", ctx, params.task_id)
        record = await self._find_task(
            owner, view, params.task_id, needs_command=True, caller=caller
        )
        if record.status == "input_required" and record.pending_input is not None:
            self._check_input_scope(view, record)
            raw_caps = _request_client_capabilities(ctx)
            req = record.pending_input.request
            if not allows_request_elicitation_mode(req, raw_caps):
                req_params = req.get("params")
                mode: Literal["form", "url"] = (
                    "url"
                    if isinstance(req_params, Mapping) and req_params.get("mode") == "url"
                    else "form"
                )
                raise missing_elicitation_capability(mode)
            return _wire_detailed_task(record)
        if record.status == "completed" and (
            record.approval_refusal or has_approval_token_in_result(record.result)
        ):
            if record.approval_refusal and record.has_input_snapshot:
                self._check_input_scope(view, record)
            is_approver = False
            if self._approver is not None:
                try:
                    is_approver = self._approver(caller) is True
                except Exception:
                    raise _internal_rpc_error() from None
            if not is_approver and record.result is not None:
                stripped = replace(record, result=strip_approval_token_from_result(record.result))
                return _wire_detailed_task(stripped)
        return _wire_detailed_task(record)

    async def handle_update(self, ctx: Any, params: Any) -> Any:
        from mcp_types import EmptyResult

        owner, view, caller = await self._resolve_caller("tasks/update", ctx, params.task_id)
        record = await self._find_task(
            owner, view, params.task_id, needs_command=True, caller=caller
        )
        if (
            is_terminal_task_status(record.status)
            or record.cancel_requested
            or record.pending_input is None
            or record.pending_input.answered
            or record.answered_input is not None
        ):
            return EmptyResult()
        responses = params.input_responses
        if not isinstance(responses, Mapping) or record.pending_input.key not in responses:
            return EmptyResult()
        self._check_input_scope(view, record)
        validated = validate_task_input_response(
            record.pending_input.request,
            responses[record.pending_input.key],
        )
        if validated is None:
            return EmptyResult()
        now = int(self._clock.now())
        if not self.options.allow_input:
            if now >= record.pending_input.expires_at:
                return EmptyResult()
            raise _task_input_disabled_rpc_error()
        try:
            res = await self.store.update(
                record.id,
                owner,
                TaskInputAnsweredChange(
                    key=record.pending_input.key,
                    response=validated,
                    at=now,
                ),
            )
            applied = res if isinstance(res, bool) else None
        except Exception:
            raise _internal_rpc_error() from None
        if applied is not False:
            running = self._running.get(record.id)
            if running is not None:
                running.notify_input()
        return EmptyResult()

    async def handle_cancel(self, ctx: Any, params: Any) -> Any:
        from mcp_types import EmptyResult

        owner, view, caller = await self._resolve_caller("tasks/cancel", ctx, params.task_id)
        record = await self._find_task(
            owner, view, params.task_id, needs_command=False, caller=caller
        )
        if is_terminal_task_status(record.status):
            running = self._running.get(record.id)
            if running is not None:
                running.stop("lost")
            return EmptyResult()
        try:
            await self.store.update(record.id, owner, TaskCancelRequestedChange())
        except Exception:
            raise _internal_rpc_error() from None
        running = self._running.get(record.id)
        if running is not None:
            running.stop("cancelled")
        return EmptyResult()

    def create_extension(self) -> Any:
        """Build the ``mcp.server.extension.Extension`` binding ``tasks/*`` and ``tools/call``."""
        from mcp.server.extension import Extension, MethodBinding

        task_id_params, update_task_params, _, _ = _get_wire_models()
        runtime = self

        class _AfdTasksExtension(Extension):
            identifier = TASKS_EXTENSION_ID

            def methods(self) -> Sequence[MethodBinding]:
                return (
                    MethodBinding(
                        method="tasks/get",
                        params_type=task_id_params,
                        handler=runtime.handle_get,
                        protocol_versions=None,
                    ),
                    MethodBinding(
                        method="tasks/update",
                        params_type=update_task_params,
                        handler=runtime.handle_update,
                        protocol_versions=None,
                    ),
                    MethodBinding(
                        method="tasks/cancel",
                        params_type=task_id_params,
                        handler=runtime.handle_cancel,
                        protocol_versions=None,
                    ),
                )

            async def intercept_tool_call(
                self,
                params: Any,
                ctx: Any,
                call_next: Any,
            ) -> Any:
                slot = _TaskCallSlot(request_context=ctx)
                with bind_task_slot(slot):
                    result = await call_next(ctx)
                if slot.created_task is not None:
                    return slot.created_task
                return result

        return _AfdTasksExtension()


def _consume_task_exception(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        with suppress(Exception):
            task.exception()
