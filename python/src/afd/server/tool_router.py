"""Shared MCP tool call routing for AFD servers."""

from __future__ import annotations

import copy
from collections.abc import Awaitable, Callable, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Literal

from afd.core.actor import Actor, ContextDefaults, with_context_defaults
from afd.core.batch import (
    DEFAULT_MAX_BATCH_PARALLELISM,
    DEFAULT_MAX_BATCH_SIZE,
    check_batch_limits,
    create_failed_batch_result,
)
from afd.core.commands import CommandContext, CommandDefinition
from afd.core.errors import CommandError, Recovery
from afd.core.idempotency import invalid_idempotency_key_error
from afd.core.idempotency_keys import (
    has_idempotency_key_state,
    idempotency_fields,
    resolve_idempotency_key,
)
from afd.core.output_budget import current_output_budget_ask
from afd.core.pipeline import create_pipeline_failure
from afd.core.result import CommandResult, error
from afd.core.result import failure as command_failure
from afd.core.similarity import truncate_name
from afd.server.approval_relay import (
    NEVER_ASKS,
    UpFrontApproval,
    bind_approval_relay,
    current_approval_relay,
)
from afd.server.approver import bind_approver, current_approver_call
from afd.server.auth import credentials_actor
from afd.server.auth_view import (
    ListingPredicate,
    ScopeView,
    known_only,
    listed_commands,
    scope_view_of,
    select_grouped_call,
)
from afd.server.config import refuse_apps_tool_call
from afd.server.confirmations import (
    ConfirmationGate,
    ConfirmationStep,
    declares_confirm_input,
    named_acknowledgement,
    without_confirm,
)
from afd.server.context_fields import current_context_field_values
from afd.server.context_hook import copy_extra, current_hook_outcome
from afd.server.human_relay import HumanRelayGate, host_verified_unrelayable
from afd.server.idempotency_step import (
    IdempotencyCaller,
    IdempotencyStep,
    bind_request_idempotency_key,
    peek_request_idempotency_key,
)
from afd.server.lazy_tools import (
    command_not_found,
    execute_detail,
    execute_discover,
)
from afd.server.tools import derive_group_action, derive_group_name


@dataclass
class ToolRouterDeps:
    execute_command: Callable[[str, Any, CommandContext | None], Awaitable[CommandResult[Any]]]
    # The batch and pipeline executors validate the whole envelope themselves
    # and return a failed BatchResult or PipelineResult for an invalid one.
    execute_batch: Callable[[Any, CommandContext | None], Awaitable[Any]]
    execute_pipeline: Callable[[Any, CommandContext | None], Awaitable[Any]]
    commands: list[CommandDefinition]
    tool_strategy: str
    group_by_fn: Callable[[CommandDefinition], str | None] | None = None
    all_commands: list[CommandDefinition] | None = None
    exposed_command_names: set[str] | None = None
    context_state: Any = None
    # The actor of MCP calls; each call gets its own copy.
    actor: Actor | None = None
    # Confirmation enforcement (`confirmations` server option); None means off.
    confirmations: ConfirmationGate | None = None
    # Host-verified confirmation gate (always enforced on MCP regardless of `confirmations`).
    human_relay: HumanRelayGate | None = None
    # For the up-front approval of afd-batch and afd-pipe over the MCP approval relay: whether
    # an MCP caller can run a command, and one step's validated input as it will run.
    can_run: Callable[[str], bool] | None = None
    validate_step: Callable[[str, Any], tuple[bool, Any]] | None = None
    # MCP Tasks (spec/tasks.md): single-command dispatch and composite refusal.
    dispatch_task: Callable[..., Awaitable[Any]] | None = None
    refuse_composite_task: Callable[[Literal["afd-batch", "afd-pipe"], str], Any] | None = None
    # Verified credentials and per-request ScopeView admitted by AFD's HTTP auth layer, if any.
    get_admitted_credentials: Callable[[], Any] | None = None
    get_scope_view: Callable[[], ScopeView | None] | None = None
    # Batch execution limits enforced before confirmations/approvals (spec/execution-controls.md).
    max_batch_size: int = DEFAULT_MAX_BATCH_SIZE
    max_batch_parallelism: int = DEFAULT_MAX_BATCH_PARALLELISM
    # The idempotency step (spec/idempotency.md), and who the lane says the caller is (S3), from
    # the caller's own actor (a context hook's) and credentials.
    idempotency: IdempotencyStep | None = None
    idempotency_caller: Callable[[Any, Any], IdempotencyCaller | None] | None = None
    is_command_listed: ListingPredicate | None = None
    listing_defaults: ContextDefaults | None = None
    # The server's scope qualifier: afd-detail names each command's scopes qualified (M6).
    scope_qualifier: str | None = None


NOT_IN_CONTEXT_SUGGESTION = (
    "Use afd-context-list to see available contexts, or afd-context-enter to switch."
)
"""The ``COMMAND_NOT_IN_CONTEXT`` suggestion when the caller can call ``afd-context-list`` and
``afd-context-enter`` (spec/error-codes.md). Without ``afd-context-enter`` it ends after the
first clause."""

GROUPED_UNKNOWN_ACTION_SUGGESTION = (
    "Use afd-call with the full command name, or list tools to find a valid action."
)
"""A grouped tool's unknown-action (and ambiguous-action) suggestion, the same in every language:
it names no command a recovery could call (spec/recovery.md, "Engine errors")."""


def not_in_context_error(
    command_name: str,
    active_context: str | None,
    *,
    can: Callable[[str], bool],
    belongs_to: Sequence[str] = (),
    message: str | None = None,
) -> CommandResult[Any]:
    """The ``COMMAND_NOT_IN_CONTEXT`` result (spec/recovery.md, "Engine errors").

    ``can(name)`` is whether the caller can call the context command ``name``, decided once for
    both the suggestion and the recovery: when it can call ``afd-context-list``, the suggestion
    names it, and ``afd-context-enter`` too when it can call that, and the recovery calls
    ``afd-context-list``; when it cannot, the suggestion names ``belongs_to``, the command's own
    contexts, and there is no recovery.
    """
    if can("afd-context-list"):
        suggestion = (
            NOT_IN_CONTEXT_SUGGESTION
            if can("afd-context-enter")
            else "Use afd-context-list to see available contexts."
        )
        recovery: Recovery | None = Recovery(kind="call", command="afd-context-list")
    else:
        contexts = ", ".join(f"'{name}'" for name in belongs_to)
        suggestion = (
            f"Switch to a context this command belongs to ({contexts}), "
            "or call it with no active context."
            if contexts
            else "Call it with no active context."
        )
        recovery = None
    return error(
        "COMMAND_NOT_IN_CONTEXT",
        message or f"Command '{command_name}' is not available in context '{active_context}'",
        suggestion=suggestion,
        recovery=recovery,
    )


_MCP_ACTOR = Actor(kind="agent")
"""The default actor of a call over MCP."""


def new_trace_id(_prefix: str = "") -> str:
    """An opaque random trace ID for one tool call (``spec/dispatch.md``, T1)."""
    from afd.core.dispatch_id import create_trace_id

    return create_trace_id()


def is_command_accessible(
    command: CommandDefinition | None,
    active_context: str | None,
) -> bool:
    """Return whether the command is visible in the active context."""
    if not active_context or command is None:
        return True
    if not command.contexts:
        return True
    return active_context in command.contexts


def _index_by_name(commands: list[CommandDefinition]) -> dict[str, CommandDefinition]:
    """Name -> command; the first command with a name wins, as a linear search would."""
    index: dict[str, CommandDefinition] = {}
    for command in commands:
        index.setdefault(command.name, command)
    return index


_ROUTE_KEY: ContextVar[Any] = ContextVar("afd_route_idempotency_key", default=None)
"""The request's raw idempotency key, as the route that is building a call's context read it."""


@contextmanager
def _bind_route_key(key: Any) -> Iterator[None]:
    token = _ROUTE_KEY.set(key)
    try:
        yield
    finally:
        _ROUTE_KEY.reset(token)


def create_tool_router(deps: ToolRouterDeps) -> Callable[..., Awaitable[Any]]:
    """Create a router that dispatches built-in, grouped, or direct MCP tools.

    Lookups are precomputed when the router is created, so a call costs the
    same at 10 or 1,000 commands. The active context is read on every call.
    """
    all_commands = deps.all_commands or deps.commands
    exposed_command_names = deps.exposed_command_names or {
        command.name for command in deps.commands
    }
    commands_by_name = _index_by_name(deps.commands)
    get_group = deps.group_by_fn or derive_group_name
    commands_by_group: dict[str, list[CommandDefinition]] = {}
    for command in deps.commands:
        commands_by_group.setdefault(get_group(command) or "general", []).append(command)

    def key_values(
        source: Any, own_actor: Any, credentials: Any, request_key: Any
    ) -> dict[str, Any]:
        """The idempotency key a call's context carries (K1): the host's own (an in-process
        caller's, or the context hook's), marks included, else the one from the request's
        ``_meta``; who the lane says the caller is (S3); and whether this is a task run."""
        values: dict[str, Any] = {"idempotency_key": request_key}
        if source is not None and has_idempotency_key_state(source):
            values = idempotency_fields(source)
        values["_idempotency_caller"] = (
            deps.idempotency_caller(own_actor, credentials)
            if deps.idempotency_caller is not None
            else None
        )
        values["_task_run"] = getattr(source, "_task_run", False) is True
        return values

    def mcp_context(
        prefix: str,
        active_context: str | None,
        view: ScopeView | None = None,
        caller_context: CommandContext | None = None,
        *,
        generate_trace: bool = True,
    ) -> CommandContext | None:
        from afd.core.dispatch_id import try_create_trace_id

        def resolve_trace(existing: str | None) -> tuple[bool, str | None]:
            if existing:
                return True, existing
            if not generate_trace:
                return True, None
            generated = try_create_trace_id()
            if generated is None:
                return False, None
            return True, generated

        # Precedence (spec/context-fields.md, "Trusted code wins"):
        # 1. Declared context fields from the request's _meta (caller claims)
        # 2. The host's context_hook values (trusted code wins over _meta)
        # 3. The server's own invariants (interface, remote, active_context, credentials, scope view)
        ambient_creds = (
            deps.get_admitted_credentials() if deps.get_admitted_credentials is not None else None
        )
        # When a background task or nested call forwards its explicit CommandContext into a
        # meta-tool, keep its credentials and ScopeView even after the HTTP request has closed.
        admitted = (
            caller_context.credentials
            if caller_context is not None and caller_context.credentials is not None
            else (
                view.credentials
                if caller_context is not None and view is not None
                else ambient_creds
            )
        )
        default_actor = (
            credentials_actor(admitted) if admitted is not None else (deps.actor or _MCP_ACTOR)
        )
        request_key = _ROUTE_KEY.get()
        if caller_context is not None:
            ok_trace, trace_id = resolve_trace(caller_context.trace_id)
            if not ok_trace:
                return None
            caller_budget = (
                current_output_budget_ask()
                if current_output_budget_ask() is not None
                else getattr(caller_context, "_output_budget_ask", None)
            )
            return CommandContext(
                trace_id=trace_id,
                timeout=caller_context.timeout,
                extra={
                    **current_context_field_values(),
                    **copy_extra(caller_context.extra),
                    "interface": "mcp",
                    "remote": True,
                    "active_context": active_context,
                },
                actor=copy.copy(caller_context.actor)
                if caller_context.actor is not None
                else copy.copy(default_actor),
                clock=caller_context.clock,
                random=caller_context.random,
                approval=caller_context.approval,
                credentials=admitted,
                report_progress=caller_context.report_progress,
                cancel=caller_context.cancel,
                signal=caller_context.signal,
                _output_budget_ask=caller_budget,
                _scope_view=view,
                **key_values(caller_context, caller_context.actor, admitted, request_key),
            )
        outcome = current_hook_outcome()
        hook_ctx = outcome.context if outcome is not None else None
        approver_call = current_approver_call()
        if hook_ctx is not None:
            ok_trace, trace_id = resolve_trace(hook_ctx.trace_id)
            if not ok_trace:
                return None
            budget_ask = (
                hook_ctx._output_budget_ask
                if hook_ctx._output_budget_ask is not None
                else current_output_budget_ask()
            )
            ctx = CommandContext(
                trace_id=trace_id,
                timeout=hook_ctx.timeout,
                extra={
                    **current_context_field_values(),
                    **copy_extra(hook_ctx.extra),
                    "interface": "mcp",
                    "remote": True,
                    "active_context": active_context,
                },
                actor=copy.copy(hook_ctx.actor)
                if hook_ctx.actor is not None
                else copy.copy(default_actor),
                clock=hook_ctx.clock,
                random=hook_ctx.random,
                approval=hook_ctx.approval,
                cancel=hook_ctx.cancel,
                signal=hook_ctx.signal,
                credentials=admitted,
                _output_budget_ask=budget_ask,
                _scope_view=view,
                **key_values(hook_ctx, hook_ctx.actor, admitted, request_key),
            )
            if approver_call is not None:
                bind_approver(ctx, approver_call)
            return ctx
        ok_trace, trace_id = resolve_trace(None)
        if not ok_trace:
            return None
        ctx = CommandContext(
            trace_id=trace_id,
            extra={
                **current_context_field_values(),
                "interface": "mcp",
                "remote": True,
                "active_context": active_context,
            },
            actor=copy.copy(default_actor),
            credentials=admitted,
            _output_budget_ask=current_output_budget_ask(),
            _scope_view=view,
            **key_values(None, None, admitted, request_key),
        )
        if approver_call is not None:
            bind_approver(ctx, approver_call)
        return ctx

    def context_command_callable(
        name: str, view: ScopeView | None, active_context: str | None
    ) -> bool:
        """Whether an MCP caller can call the context command ``name`` here: served (the server
        registers them with contexts), shown to the caller's scopes, and in the active context."""
        command = commands_by_name.get(name)
        return (
            command is not None
            and (view is None or view.shown(command.name))
            and is_command_accessible(command, active_context)
        )

    def not_in_context(
        command: CommandDefinition,
        active_context: str | None,
        view: ScopeView | None,
    ) -> CommandResult[Any]:
        return not_in_context_error(
            command.name,
            active_context,
            can=lambda name: context_command_callable(name, view, active_context),
            belongs_to=command.contexts,
        )

    gate = deps.confirmations if deps.confirmations and deps.confirmations.mode != "off" else None

    async def unconfirmed(
        steps: list[ConfirmationStep],
        acknowledged: bool | set[str] | None,
        how: str,
        to_result: Callable[[Any], Any] | None = None,
    ) -> Any:
        """``None`` when the call may run; otherwise its result (an error, or an
        ``input_required`` result for a request that can elicit)."""
        if gate is None:
            return None
        outcome = await gate.check(steps, acknowledged, how)
        if outcome.kind == "proceed":
            return None
        if outcome.kind == "input-required":
            return outcome.result
        refusal = outcome.error
        if to_result is not None:
            return to_result(refusal)
        if refusal is None:
            raise RuntimeError("confirmation gate refused without an error")
        return command_failure(refusal)

    def refuse_host_verified_steps(
        steps: list[ConfirmationStep], known: dict[str, CommandDefinition]
    ) -> Any:
        if deps.human_relay is not None:
            return deps.human_relay.refuse_steps(steps)
        names: list[str] = []
        for step in steps:
            cmd = known.get(step.command)
            if (
                cmd is not None
                and getattr(cmd, "confirmation_mode", None) == "host-verified"
                and step.command not in names
            ):
                names.append(step.command)
        return host_verified_unrelayable(names, has_relay=False) if names else None

    async def dispatch_host_verified(
        command: CommandDefinition,
        command_input: Any,
        ctx: CommandContext,
    ) -> Any:
        """Gate and dispatch a single host-verified command (never form-elicited or acknowledged)."""
        if deps.human_relay is None:
            return command_failure(host_verified_unrelayable([command.name], has_relay=False))
        outcome = await deps.human_relay.check(command, command_input, ctx)
        if outcome.kind == "input-required":
            return outcome.result
        if outcome.kind == "error":
            if outcome.error is None:
                raise RuntimeError("human relay gate refused without an error")
            return command_failure(outcome.error)
        with bind_approval_relay(NEVER_ASKS):
            return await deps.execute_command(
                command.name,
                command_input,
                outcome.context if outcome.context is not None else ctx,
            )

    def routed(command_name: str) -> None:
        """Name the one command this tool call routes to: only it may ask for approval."""
        relay = current_approval_relay()
        if relay is not None:
            relay.route(command_name)

    async def approved_up_front(
        tool: Literal["afd-batch", "afd-pipe"],
        request: Any,
        run: Callable[[], Awaitable[Any]],
        refused: Callable[[Any], Any],
    ) -> Any:
        """Run an ``afd-batch`` or ``afd-pipe``. On a call that can carry a form elicitation,
        its steps never ask one at a time (asking mid-run would run the earlier steps again on
        the retry): the approval middleware approves the whole call up front, before any step
        runs (#459), and a refusal answers the call instead of the run."""
        relay = current_approval_relay()
        if relay is None or deps.can_run is None or deps.validate_step is None:
            return await run()
        up_front = UpFrontApproval(
            relay, tool, request, deps.can_run, deps.validate_step, commands_by_name.get
        )
        with bind_approval_relay(NEVER_ASKS, up_front):
            result = await run()
        if up_front.refusal is not None:
            return refused(up_front.refusal)
        return result

    def idempotency_refusal(
        steps: Sequence[str],
        active_context: str | None,
        view: ScopeView | None,
        caller_context: CommandContext | None,
        by_name: dict[str, CommandDefinition],
    ) -> CommandError | None:
        """The refusal of a call's idempotency key before confirmation, or ``None``: K2's form,
        and S3 for a step that names a ``keyed`` command on a server with the idempotency step.
        Credentials the step cannot bind are raised to the lane, which answers an internal
        error naming no one."""
        probe = mcp_context("probe", active_context, view, caller_context, generate_trace=False)
        assert probe is not None
        # Decided as the engine decides it: a key the outer handler was given is none (K6), and
        # a derived or restored one is the engine's.
        key = resolve_idempotency_key(probe)
        if key.kind == "none":
            return None
        if key.kind == "invalid":
            return invalid_idempotency_key_error()
        step = deps.idempotency
        if step is None or not any(
            getattr(by_name.get(name), "idempotency", None) == "keyed" for name in steps
        ):
            return None
        decided = step.principal(probe)
        if decided.kind == "refused":
            return decided.error
        if decided.kind == "internal":
            from afd.server.tasks_runtime import _internal_rpc_error

            raise _internal_rpc_error()
        return None

    async def route_tool_call(
        tool_name: str, args: Any, caller_context: CommandContext | None = None
    ) -> Any:
        # The request's idempotency key is read once, here, for the call this route builds, and
        # unbound for the rest of the route: a command its middleware or handler runs during
        # the call starts without it (K6). The binding returns when the route ends, so a round
        # the lane runs again (an approval asked in band) reads it again.
        with (
            _bind_route_key(peek_request_idempotency_key()),
            bind_request_idempotency_key(None),
        ):
            return await route(tool_name, args, caller_context)

    async def route(tool_name: str, args: Any, caller_context: CommandContext | None = None) -> Any:
        # App-to-app calls (spec/app-calls.md) are never routed
        # through MCP tools or meta-tools, and must not be overwritten with interface="mcp".
        refused = refuse_apps_tool_call(tool_name, caller_context)
        if refused is not None:
            return refused

        active_context = deps.context_state.get_active() if deps.context_state else None
        view = scope_view_of(caller_context) if caller_context is not None else None
        if view is None and deps.get_scope_view is not None:
            view = deps.get_scope_view()

        # M6: after routing (and context_hook) and before the confirmation gate, every call
        # carrying credentials is decided again; a batch or pipeline fails as a whole.
        if view is not None:
            decision = view.decide_call(tool_name, args, active_context=active_context)
            if decision != "proceed":
                insufficient = view.insufficient_scope(decision.forbidden)
                if tool_name == "afd-batch":
                    failed = create_failed_batch_result(insufficient)
                    raw_opts = args.get("options") if isinstance(args, dict) else None
                    if isinstance(raw_opts, dict) and raw_opts.get("atomic") is True:
                        failed.summary = failed.summary.model_copy(
                            update={"atomic": True, "rolled_back": 0, "not_rolled_back": []}
                        )
                    return failed
                if tool_name == "afd-pipe":
                    return create_pipeline_failure(insufficient)
                return command_failure(insufficient)

        # M6 ("Hidden commands"): commands the caller does not know do not exist on any route.
        known_commands = known_only(deps.commands, view)
        known_all_commands = known_only(all_commands, view)
        known_by_name = commands_by_name if view is None else _index_by_name(known_commands)

        def listing(commands: list[CommandDefinition]) -> list[CommandDefinition]:
            context = None
            if deps.is_command_listed is not None:
                context = mcp_context(
                    "listing", active_context, view, caller_context, generate_trace=False
                )
                context = with_context_defaults(context, deps.listing_defaults)
            return [
                cmd
                for cmd in listed_commands(commands, view, deps.is_command_listed, context)
                if is_command_accessible(cmd, active_context)
            ]

        if tool_name == "afd-call":
            payload = {} if args is None else args
            command_name = payload.get("command") if isinstance(payload, dict) else None
            if not command_name or not isinstance(command_name, str):
                return error(
                    "VALIDATION_ERROR",
                    "Missing required field: command",
                    suggestion="Provide { command: 'command-name', input: {...} }.",
                )

            command = known_by_name.get(command_name)
            if command is None:
                # An unexposed or hidden command gets the same answer as an unknown one, so a
                # remote caller cannot learn that it exists (spec/error-codes.md, D4; M6).
                # The router serves afd-discover in every strategy, so the caller can call it.
                callable_names = [item.name for item in listing(known_commands)]
                return command_not_found(command_name, callable_names, "afd-discover")

            if not is_command_accessible(command, active_context):
                return not_in_context(command, active_context, view)

            command_input = payload.get("input", {})
            key_refused = idempotency_refusal(
                [command_name], active_context, view, caller_context, known_by_name
            )
            if key_refused is not None:
                return command_failure(key_refused)
            ctx = mcp_context("afd-call", active_context, view, caller_context)
            if ctx is None:
                from afd.core.dispatch_id import trace_id_entropy_error

                return command_failure(trace_id_entropy_error())
            if deps.dispatch_task is not None:
                task_result = await deps.dispatch_task(
                    command,
                    command_input,
                    ctx,
                    acknowledged=payload.get("confirm") is True,
                    how_to_acknowledge="repeat the afd-call with confirm: true",
                )
                if task_result is not None:
                    return task_result
            if getattr(command, "confirmation_mode", None) == "host-verified":
                return await dispatch_host_verified(command, command_input, ctx)

            refused = await unconfirmed(
                [ConfirmationStep(command_name, command_input)],
                payload.get("confirm") is True,
                "repeat the afd-call with confirm: true",
            )
            if refused is not None:
                return refused

            routed(command_name)
            return await deps.execute_command(
                command_name,
                command_input,
                ctx,
            )

        if tool_name == "afd-discover":
            return execute_discover(listing(known_commands), {} if args is None else args)

        if tool_name == "afd-detail":
            visible_all_commands = listing(known_all_commands)
            return execute_detail(
                visible_all_commands,
                exposed_command_names,
                {} if args is None else args,
                scope_qualifier=deps.scope_qualifier,
            )

        if tool_name == "afd-batch":
            raw_opts = args.get("options") if isinstance(args, dict) else None
            atomic_requested = isinstance(raw_opts, dict) and raw_opts.get("atomic") is True

            def _failed_batch(err: CommandError) -> Any:
                failed = create_failed_batch_result(err)
                if atomic_requested:
                    failed.summary = failed.summary.model_copy(
                        update={"atomic": True, "rolled_back": 0, "not_rolled_back": []}
                    )
                return failed

            limit_error = check_batch_limits(
                args,
                max_batch_size=deps.max_batch_size,
                max_batch_parallelism=deps.max_batch_parallelism,
            )
            if limit_error is not None:
                return _failed_batch(limit_error)
            if deps.refuse_composite_task is not None:
                required_task = _first_required_task(args, "commands", known_by_name)
                if required_task is not None:
                    return _failed_batch(deps.refuse_composite_task("afd-batch", required_task))
            batch_steps = [
                step
                for step in _steps(args, "commands")
                if view is None or view.known(step.command)
            ]
            hv_refused = refuse_host_verified_steps(batch_steps, known_by_name)
            if hv_refused is not None:
                return _failed_batch(hv_refused)
            key_refused = idempotency_refusal(
                [step.command for step in batch_steps],
                active_context,
                view,
                caller_context,
                known_by_name,
            )
            if key_refused is not None:
                return _failed_batch(key_refused)
            refused = await unconfirmed(
                batch_steps,
                named_acknowledgement(args.get("confirm") if isinstance(args, dict) else None),
                "repeat the afd-batch with confirm: [the command names]",
                lambda failure: _failed_batch(failure),
            )
            if refused is not None:
                return refused
            request = without_confirm(args)
            batch_ctx = mcp_context("batch", active_context, view, caller_context)
            if batch_ctx is None:
                from afd.core.dispatch_id import trace_id_entropy_error

                return _failed_batch(trace_id_entropy_error())
            from afd.server.confirmations import current_confirmation_channel

            channel = current_confirmation_channel()
            channel_ack = getattr(channel, "acknowledgement", None)
            ack_names = (
                "all"
                if (channel is not None and getattr(channel, "acknowledged", False))
                else (
                    channel_ack.names
                    if channel_ack is not None
                    else named_acknowledgement(
                        args.get("confirm") if isinstance(args, dict) else None
                    )
                )
            )

            async def _check_undo(
                undo_name: str, undo_input: Any, _undo_ctx: CommandContext
            ) -> CommandError | None:
                undo_cmd = known_by_name.get(undo_name)
                if undo_cmd is None:
                    return None
                hv_err = refuse_host_verified_steps(
                    [ConfirmationStep(command=undo_name, input=undo_input)],
                    known_by_name,
                )
                if isinstance(hv_err, CommandError):
                    return hv_err
                if (
                    deps.confirmations is not None
                    and deps.confirmations.mode != "off"
                    and undo_cmd.confirm_prompt
                ):
                    if deps.confirmations.mode == "require-human":
                        return CommandError(
                            code="CONFIRMATION_REQUIRED",
                            message=f"Undo '{undo_name}' requires human confirmation",
                            suggestion=f"Confirm and run '{undo_name}' manually",
                            retryable=False,
                        )
                    if ack_names != "all" and not (
                        isinstance(ack_names, (set, frozenset)) and undo_name in ack_names
                    ):
                        return CommandError(
                            code="CONFIRMATION_REQUIRED",
                            message=(
                                f"Undo '{undo_name}' requires confirmation: "
                                f"{undo_cmd.confirm_prompt}"
                            ),
                            suggestion=f"Include '{undo_name}' in confirm or run it manually",
                            retryable=False,
                        )
                return None

            batch_ctx._check_undo = _check_undo
            return await approved_up_front(
                "afd-batch",
                request,
                lambda: deps.execute_batch(request, batch_ctx),
                _failed_batch,
            )

        if tool_name == "afd-pipe":
            if deps.refuse_composite_task is not None:
                required_task = _first_required_task(args, "steps", known_by_name)
                if required_task is not None:
                    return create_pipeline_failure(
                        deps.refuse_composite_task("afd-pipe", required_task)
                    )
            pipe_steps = [
                step for step in _steps(args, "steps") if view is None or view.known(step.command)
            ]
            hv_refused = refuse_host_verified_steps(pipe_steps, known_by_name)
            if hv_refused is not None:
                return create_pipeline_failure(hv_refused)
            key_refused = idempotency_refusal(
                [step.command for step in pipe_steps],
                active_context,
                view,
                caller_context,
                known_by_name,
            )
            if key_refused is not None:
                return create_pipeline_failure(key_refused)
            refused = await unconfirmed(
                pipe_steps,
                named_acknowledgement(args.get("confirm") if isinstance(args, dict) else None),
                "repeat the afd-pipe with confirm: [the command names]",
                lambda failure: create_pipeline_failure(failure),
            )
            if refused is not None:
                return refused
            request = without_confirm(args)
            pipe_ctx = mcp_context("pipeline", active_context, view, caller_context)
            if pipe_ctx is None:
                from afd.core.dispatch_id import trace_id_entropy_error

                return create_pipeline_failure(trace_id_entropy_error())
            return await approved_up_front(
                "afd-pipe",
                request,
                lambda: deps.execute_pipeline(request, pipe_ctx),
                create_pipeline_failure,
            )

        # A group name routes under ``grouped``, and under every other strategy when no command
        # the caller knows has the name and a member is one it knows, so a grouped call keeps
        # working whichever list is served (#2632). Hidden commands decide nothing (M6).
        if deps.tool_strategy == "grouped" or (
            (tool_name not in commands_by_name or (view is not None and not view.known(tool_name)))
            and bool(known_only(commands_by_group.get(tool_name, []), view))
        ):
            payload = {} if args is None else args
            action = payload.get("action") if isinstance(payload, dict) else None
            members = known_only(commands_by_group.get(tool_name, []), view)
            selection = select_grouped_call(
                members,
                active_context=active_context,
                action=action,
                is_shown=lambda cmd: view is None or view.shown(cmd.name),
            )
            if selection.kind == "not_in_context_action" and selection.command is not None:
                return not_in_context(selection.command, active_context, view)
            if selection.kind == "missing_action":
                actions = selection.available_actions
                if deps.is_command_listed is not None:
                    actions = tuple(derive_group_action(cmd) for cmd in listing(members))
                if not actions:
                    # A listing decision must never redirect a missing action to a
                    # same-named command. Keep explicit action routing unchanged.
                    return command_not_found(tool_name, [], "afd-discover")
                return error(
                    "INVALID_GROUPED_CALL",
                    f"Grouped tool '{tool_name}' requires an action parameter",
                    suggestion=(
                        "Provide { action: '<action>', params: {...} }. "
                        f"Available actions: {', '.join(actions)}"
                    ),
                )
            if selection.kind == "ambiguous":
                return error(
                    "AMBIGUOUS_ACTION",
                    f"Action '{truncate_name(str(action))}' does not identify one command in group '{truncate_name(tool_name)}'",
                    suggestion=GROUPED_UNKNOWN_ACTION_SUGGESTION,
                )
            if selection.kind == "unknown_action":
                # No recovery: the caller spells the action correctly or uses afd-call, and the
                # shared text names no command a recovery could call (spec/recovery.md).
                return error(
                    "COMMAND_NOT_FOUND",
                    f"Action '{action}' is not available for grouped tool '{tool_name}'",
                    suggestion=GROUPED_UNKNOWN_ACTION_SUGGESTION,
                )
            if selection.kind == "command" and selection.command is not None:
                command = selection.command
                params = payload.get("params", {})
                key_refused = idempotency_refusal(
                    [command.name], active_context, view, caller_context, known_by_name
                )
                if key_refused is not None:
                    return command_failure(key_refused)
                ctx = mcp_context("trace", active_context, view, caller_context)
                if ctx is None:
                    from afd.core.dispatch_id import trace_id_entropy_error

                    return command_failure(trace_id_entropy_error())
                if deps.dispatch_task is not None:
                    task_result = await deps.dispatch_task(
                        command,
                        params,
                        ctx,
                        acknowledged=payload.get("confirm") is True,
                        how_to_acknowledge=f"repeat the {tool_name} call with confirm: true",
                    )
                    if task_result is not None:
                        return task_result
                if getattr(command, "confirmation_mode", None) == "host-verified":
                    return await dispatch_host_verified(command, params, ctx)
                refused = await unconfirmed(
                    [ConfirmationStep(command.name, params)],
                    payload.get("confirm") is True,
                    f"repeat the {tool_name} call with confirm: true",
                )
                if refused is not None:
                    return refused
                routed(command.name)
                return await deps.execute_command(
                    command.name,
                    params,
                    ctx,
                )

        command = known_by_name.get(tool_name)
        if command is not None and not is_command_accessible(command, active_context):
            return not_in_context(command, active_context, view)

        # A confirm-gated tool advertises an optional `confirm` argument, removed here before
        # the command validates its input, unless the command's own schema declares it.
        # Host-verified commands never advertise or accept `confirm`.
        command_input = {} if args is None else args
        if command is not None:
            key_refused = idempotency_refusal(
                [command.name], active_context, view, caller_context, known_by_name
            )
            if key_refused is not None:
                return command_failure(key_refused)
        acknowledged = False
        if (
            gate is not None
            and command is not None
            and getattr(command, "confirmation_mode", None) != "host-verified"
            and command.confirm_prompt
            and isinstance(command_input, dict)
        ):
            acknowledged = command_input.get("confirm") is True
            if not declares_confirm_input(command):
                command_input = without_confirm(command_input)
        ctx = mcp_context("trace", active_context, view, caller_context)
        if ctx is None:
            from afd.core.dispatch_id import trace_id_entropy_error

            return command_failure(trace_id_entropy_error())
        if command is not None and deps.dispatch_task is not None:
            task_result = await deps.dispatch_task(
                command,
                command_input,
                ctx,
                acknowledged=acknowledged,
                how_to_acknowledge="repeat the call with confirm: true",
            )
            if task_result is not None:
                return task_result
        if command is not None and getattr(command, "confirmation_mode", None) == "host-verified":
            return await dispatch_host_verified(command, command_input, ctx)
        if command is not None:
            refused = await unconfirmed(
                [ConfirmationStep(tool_name, command_input)],
                acknowledged,
                "repeat the call with confirm: true",
            )
            if refused is not None:
                return refused

        routed(tool_name)
        return await deps.execute_command(
            tool_name,
            command_input,
            ctx,
        )

    return route_tool_call


def _first_required_task(
    args: Any, key: str, commands_by_name: dict[str, CommandDefinition]
) -> str | None:
    """First MCP-exposed command in an ``afd-batch`` or ``afd-pipe`` that declares ``task='required'``."""
    items = args.get(key) if isinstance(args, dict) else None
    if not isinstance(items, list):
        return None
    for item in items:
        if not isinstance(item, dict):
            continue
        name = item.get("command")
        if not isinstance(name, str):
            continue
        cmd = commands_by_name.get(name)
        if cmd is not None and cmd.task == "required":
            return cmd.name
    return None


def _steps(args: Any, key: str) -> list[ConfirmationStep]:
    """The commands of an ``afd-batch`` (``commands``) or ``afd-pipe`` (``steps``) request."""
    items = args.get(key) if isinstance(args, dict) else None
    if not isinstance(items, list):
        return []
    return [
        ConfirmationStep(item["command"], item.get("input", {}))
        for item in items
        if isinstance(item, dict) and isinstance(item.get("command"), str)
    ]
