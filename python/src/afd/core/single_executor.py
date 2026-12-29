"""Shared single-command execution engine.

Centralizes the AFD single-command dispatch pipeline (``spec/dispatch.md``):

1. App-to-app call grant check (``interface == 'apps'``)
2. Direct-client ``allow`` predicate check
3. Command lookup (with visibility filtering and did-you-mean suggestions)
4. Interface exposure check
5. Active context check
6. Input validation
6. The idempotency key's form (K2) and, for a server with the idempotency step,
   whether it can tell the caller apart (S3)
7. Input validation
8. Post-validation hooks (M6 scope re-check, context fields), then the call's
   digest for the idempotency step (S4)
9. Output budget ask validation and effective budget resolution (B2-B4)
10. Pre-execution cancellation check
11. Middleware chain wrapping approval admission, the idempotency step
    (``spec/idempotency.md``, S1 to S13), handler invocation, B5 output budget
    check and optional execution metadata stamping
12. Deadline enforcement (``TIMEOUT`` with cooperative signal propagation, and
    R3's recovery where the step reserved the key) and exception redaction
    (``COMMAND_EXECUTION_ERROR`` outside ``dev_mode``)

``MCPServer``, ``CommandRegistry``, ``SimpleRegistry`` and ``MockServer`` all
execute single commands through this module so dispatch semantics never drift.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import logging
import math
import sys
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AbstractContextManager, nullcontext, suppress
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, cast

from afd.core.actor import ContextDefaults, actor_kind_of, with_context_defaults
from afd.core.clock import system_clock
from afd.core.direct_allow import _is_allowed, _not_allowed
from afd.core.dispatch_id import (
    ENGINE_ENTRY,
    VALIDATED_ENTRY,
    DispatchIdCarrier,
    as_dispatch_context,
    begin_dispatch,
    call_public_handler,
    end_dispatch,
    owned_entry,
)
from afd.core.errors import CommandError, Recovery
from afd.core.idempotency import invalid_idempotency_key_error
from afd.core.idempotency_keys import (
    deliver_idempotency_key,
    has_idempotency_key_state,
    resolve_idempotency_key,
)
from afd.core.output_budget import (
    apply_output_budget,
    check_output_budget,
    coerce_budgeted_result,
    normalize_ask_option,
)
from afd.core.result import (
    CommandResult,
    ResultMetadata,
    coerce_command_result,
    error,
    execution_failure,
    failure,
)
from afd.core.running_command import bind_continuation, handling, open_running_command
from afd.core.secret_scope import current as current_scope
from afd.core.secret_scope import deeper as deeper_scope
from afd.core.secret_scope import entered as entered_scope
from afd.core.similarity import find_similar_tools, truncate_name

if TYPE_CHECKING:
    from afd.core.commands import CallGrant, CommandContext, CommandDefinition, CommandMiddleware

_DEFAULT_LOGGER = logging.getLogger("afd.core")

_VALID_INTERFACES = frozenset({"palette", "mcp", "agent", "cli", "apps"})
_MAX_NOT_FOUND_MATCHES = 3
_MAX_TIMEOUT_MS = 2_147_483_647


def is_exposed_to(command: CommandDefinition, interface: Any) -> bool:
    """Whether ``command`` is exposed on ``interface``.

    An unknown interface exposes nothing and is never looked up as an attribute.
    """
    if not isinstance(interface, str) or interface not in _VALID_INTERFACES:
        return False
    from afd.core.commands import DEFAULT_EXPOSE

    expose = command.expose if command.expose is not None else DEFAULT_EXPOSE
    return bool(getattr(expose, interface, False))


def not_found_suggestion(
    command_name: str,
    command_names: Sequence[str],
    *,
    guide: str | None = None,
    suggest_tools: bool = False,
) -> str:
    """Recovery guidance for an unknown command name.

    Names at most three close matches and points to ``guide`` (``afd-discover`` or
    ``afd-help``) only when the caller can call it (``spec/recovery.md``, "Engine errors").
    """
    resolved_guide = guide if guide is not None else ("afd-discover" if suggest_tools else None)
    if resolved_guide == "afd-discover":
        fallback = "Use afd-discover to list all commands."
    elif resolved_guide == "afd-help":
        fallback = "Use afd-help to list all commands."
    else:
        fallback = "List available commands to see valid options"
    matches = find_similar_tools(command_name, command_names, _MAX_NOT_FOUND_MATCHES)
    if not matches:
        return fallback
    best, *others = matches
    quoted_others = ", ".join(f"'{name}'" for name in others)
    also_close = f" Other close matches: {quoted_others}." if others else ""
    return f"Did you mean '{best}'?{also_close} {fallback}"


def with_execution_metadata(
    result: CommandResult[Any],
    *,
    execution_time_ms: float,
    command_version: str | None,
    trace_id: str | None,
    actor_kind: str | None = None,
) -> CommandResult[Any]:
    """Return a copy of ``result`` carrying execution metadata fields.

    The handler's own result object is never mutated.
    """
    updates: dict[str, Any] = {"execution_time_ms": round(execution_time_ms, 2)}
    if command_version:
        updates["command_version"] = command_version
    if trace_id:
        updates["trace_id"] = trace_id
    if actor_kind:
        updates["actor_kind"] = actor_kind
    metadata = (
        result.metadata.model_copy(update=updates)
        if result.metadata is not None
        else ResultMetadata(**updates)
    )
    return result.model_copy(update={"metadata": metadata})


def _consume_task_exception(task: asyncio.Task[Any]) -> None:
    """Retrieve late exceptions from cancelled tasks so asyncio does not warn."""
    if not task.cancelled():
        with suppress(Exception):
            task.exception()


def _is_context_cancelled(context: Any) -> bool:
    cancel = getattr(context, "cancel", None)
    signal = getattr(context, "signal", None)
    return bool(
        (cancel is not None and cancel.is_set()) or (signal is not None and signal.is_set())
    )


def _cancelled_before_start(name: str) -> CommandResult[Any]:
    return failure(
        CommandError(
            code="COMMAND_CANCELLED",
            message=f"Command '{truncate_name(name)}' was cancelled before it started",
            suggestion="Retry with a fresh signal if the command is still needed.",
            retryable=False,
        )
    )


def _cancelled_during_execution(name: str) -> CommandResult[Any]:
    return failure(
        CommandError(
            code="COMMAND_CANCELLED",
            message=f"Command '{truncate_name(name)}' was cancelled during execution",
            suggestion="Retry with a fresh signal if the command is still needed.",
            retryable=False,
        )
    )


def _resolve_timeout_ms(
    caller_timeout: Any,
    default_timeout_ms: int | float | None,
) -> int | float | None:
    if caller_timeout is None:
        return default_timeout_ms
    if (
        isinstance(caller_timeout, (int, float))
        and not isinstance(caller_timeout, bool)
        and (isinstance(caller_timeout, int) or math.isfinite(caller_timeout))
        and caller_timeout > 0
    ):
        return caller_timeout
    return None


def _default_active_context(context: CommandContext) -> str | None:
    extra = getattr(context, "extra", None)
    if not isinstance(extra, Mapping):
        return None
    active = extra.get("active_context")
    return active if isinstance(active, str) and active else None


async def _swallow_awaitable(awaitable: Awaitable[Any]) -> None:
    with suppress(Exception, asyncio.CancelledError):
        await awaitable


def _snapshot_for_observer(value: Any) -> Any:
    """Return an isolated copy so an observer cannot mutate caller inputs or results."""
    model_copy = getattr(value, "model_copy", None)
    if callable(model_copy):
        try:
            return model_copy(deep=True)
        except Exception:
            pass
    try:
        return copy.deepcopy(value)
    except Exception:
        try:
            return copy.copy(value)
        except Exception:
            return value


async def _report_error(
    on_error: Callable[[Exception], Any] | None,
    exc: Exception,
) -> None:
    """Report ``exc`` to ``on_error``; a failing ``on_error`` is swallowed."""
    if on_error is None:
        return
    try:
        returned = on_error(exc)
        if inspect.isawaitable(returned):
            await returned
    except asyncio.CancelledError:
        current = asyncio.current_task()
        if current is not None and current.cancelling():
            raise
    except Exception:
        pass


def report_error_sync(
    on_error: Callable[[Exception], Any] | None,
    exc: Exception,
) -> None:
    """Synchronous variant of :func:`_report_error` for sync validation callbacks."""
    if on_error is None:
        return
    try:
        returned = on_error(exc)
        if inspect.isawaitable(returned):
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                if inspect.iscoroutine(returned):
                    returned.close()
                return
            task = loop.create_task(_swallow_awaitable(returned))
            task.add_done_callback(_consume_task_exception)
    except Exception:
        pass


async def _run_on_command(
    on_command: Callable[[str, Any, CommandResult[Any]], Any] | None,
    on_error: Callable[[Exception], Any] | None,
    name: str,
    raw_input: Any,
    result: CommandResult[Any],
) -> None:
    """Invoke ``on_command`` with isolated snapshots without altering ``result``; errors go to ``on_error``."""
    if on_command is None:
        return
    try:
        returned = on_command(
            name,
            _snapshot_for_observer(raw_input),
            _snapshot_for_observer(result),
        )
        if inspect.isawaitable(returned):
            await returned
    except asyncio.CancelledError:
        current = asyncio.current_task()
        if current is not None and current.cancelling():
            raise
    except Exception as exc:
        await _report_error(on_error, exc)


def _default_validate_input(
    command: CommandDefinition,
    input: Any,
    context: CommandContext,
    *,
    dev_mode: bool,
    logger: logging.Logger,
    on_error: Callable[[Exception], Any] | None = None,
) -> tuple[bool, Any]:
    decorated_validator = getattr(command.handler, "__afd_validate_input__", None)
    if decorated_validator is None and command.input_schema is None:
        return True, input
    from afd.core.schema_validation import (
        SchemaValidationError,
        schema_validation_failure,
        validate_schema,
    )

    try:
        if decorated_validator is not None:
            return decorated_validator(input)  # type: ignore[no-any-return]
        assert command.input_schema is not None
        validated = validate_schema(command.input_schema, {} if input is None else input)
    except SchemaValidationError as exc:
        return False, schema_validation_failure(exc)
    except Exception as exc:
        logger.error("Input validation for '%s' raised", command.name, exc_info=exc)
        report_error_sync(on_error, exc)
        return False, failure(
            CommandError(
                code="VALIDATION_ERROR",
                message="Input validation failed",
                suggestion=(
                    f"Input validation threw: {exc}"
                    if dev_mode
                    else "Check the input against the command's registered schema and retry"
                ),
            )
        )
    return True, validated


@dataclass(frozen=True)
class CommandExecutionConfig:
    """Host configuration for :func:`execute_command`."""

    lookup: Callable[[str], CommandDefinition | None]
    list_commands: Callable[[], Sequence[CommandDefinition]]
    middleware: Sequence[CommandMiddleware] = ()
    dev_mode: bool = False
    call_grant: CallGrant | None = None
    context_defaults: ContextDefaults | None = None
    default_timeout_ms: int | float | None = None
    logger: logging.Logger = field(default_factory=lambda: _DEFAULT_LOGGER)
    suggest_tools: bool = False
    stamp_metadata: bool = False
    # Optional host hooks (all None for bare core/direct registries).
    context_scope: Callable[[Any, Any], AbstractContextManager[None]] | None = None
    lookup_apps: Callable[[str], CommandDefinition | None] | None = None
    before_request: Callable[[], None] | None = None
    active_context_getter: Callable[[CommandContext], str | None] | None = None
    is_hidden: Callable[[CommandDefinition, CommandContext], bool] | None = None
    is_shown: Callable[[CommandDefinition, CommandContext], bool] | None = None
    not_found_builder: Callable[[str, list[str]], CommandResult[Any]] | None = None
    validate_input: (
        Callable[[CommandDefinition, Any, CommandContext], Awaitable[tuple[bool, Any]]] | None
    ) = None
    post_validate: (
        Callable[[CommandDefinition, Any, CommandContext], CommandResult[Any] | None] | None
    ) = None
    admission_scope: (
        Callable[[CommandContext, CommandDefinition], AbstractContextManager[Any]] | None
    ) = None
    check_admission: (
        Callable[
            [Any, CommandDefinition, Any],
            CommandResult[Any] | Awaitable[CommandResult[Any] | None] | None,
        ]
        | None
    ) = None
    invoke_handler: Callable[[CommandDefinition, Any, CommandContext], Awaitable[Any]] | None = None
    after_execute: Callable[[str, Any], None] | None = None
    # The idempotency step (afd.server.idempotency_step.IdempotencyStep), or None.
    idempotency: Any = None
    on_command: Callable[[str, Any, CommandResult[Any]], Any] | None = None
    on_error: Callable[[Exception], Any] | None = None


def _internal_error(
    logger: logging.Logger,
    command_name: str,
    exc: BaseException,
    dev_mode: bool,
) -> CommandResult[Any]:
    logger.error("Command '%s' raised an unhandled exception", command_name, exc_info=exc)
    return execution_failure(exc, dev_mode)


def _off_tape_runner() -> Callable[[Any, Callable[[], Awaitable[Any]]], Awaitable[Any]] | None:
    """``afd.server.journal.run_off_tape``, or ``None`` while that module was never imported: only
    its journal records, so until then no recording parent can be on a context."""
    journal = sys.modules.get("afd.server.journal")
    runner = getattr(journal, "run_off_tape", None) if journal is not None else None
    return cast("Callable[[Any, Callable[[], Awaitable[Any]]], Awaitable[Any]] | None", runner)


async def _run_chain_with_deadline(
    name: str,
    context: Any,
    next_fn: Callable[[], Awaitable[Any]],
    effective_timeout: int | float | None,
    *,
    dev_mode: bool,
    logger: logging.Logger,
    step_reserved: Callable[[], bool] = lambda: False,
) -> tuple[Any, Exception | None]:
    if effective_timeout is None:
        try:
            return await next_fn(), None
        except Exception as exc:
            return _internal_error(logger, name, exc, dev_mode), exc

    caller_signal = getattr(context, "signal", None)
    caller_cancel = getattr(context, "cancel", None)
    prev_server_signal = getattr(context, "_server_signal", None)
    prev_server_fields = set(getattr(context, "_server_signal_fields", ()) or ())
    has_signal_attr = hasattr(context, "signal")
    has_cancel_attr = hasattr(context, "cancel")
    has_server_signal_attr = hasattr(context, "_server_signal")
    has_server_signal_fields_attr = hasattr(context, "_server_signal_fields")
    deadline_event = asyncio.Event()
    synthesized_fields: list[str] = []
    # Link deadline cancellation onto context.signal/cancel while recording
    # synthesized fields so journal digests remain unchanged for unset fields.
    if has_signal_attr:
        context.signal = deadline_event
        if caller_signal is None or (
            prev_server_signal is not None
            and caller_signal is prev_server_signal
            and "signal" in prev_server_fields
        ):
            synthesized_fields.append("signal")
    if has_cancel_attr:
        context.cancel = deadline_event
        if caller_cancel is None or (
            prev_server_signal is not None
            and caller_cancel is prev_server_signal
            and "cancel" in prev_server_fields
        ):
            synthesized_fields.append("cancel")
    if synthesized_fields and has_server_signal_attr:
        context._server_signal = deadline_event
        if has_server_signal_fields_attr:
            context._server_signal_fields = tuple(synthesized_fields)

    watcher: asyncio.Task[None] | None = None
    caller_events = [ev for ev in (caller_signal, caller_cancel) if ev is not None]
    if any(ev.is_set() for ev in caller_events):
        deadline_event.set()
    elif caller_events:

        async def _mirror_caller() -> None:
            waits = [asyncio.create_task(ev.wait()) for ev in caller_events]
            try:
                await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
                deadline_event.set()
            finally:
                for wait_task in waits:
                    if not wait_task.done():
                        wait_task.cancel()

        watcher = asyncio.create_task(_mirror_caller())
        watcher.add_done_callback(_consume_task_exception)

    timeout_seconds = min(effective_timeout, _MAX_TIMEOUT_MS) / 1000.0

    async def _run_next() -> Any:
        return await next_fn()

    task: asyncio.Task[Any] = asyncio.create_task(_run_next())
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout_seconds)
        if task in done:
            if task.cancelled():
                return _cancelled_during_execution(name), None
            task_exc = task.exception()
            if task_exc is not None:
                if not isinstance(task_exc, Exception):
                    raise task_exc
                return _internal_error(logger, name, task_exc, dev_mode), task_exc
            return task.result(), None

        deadline_event.set()
        task.cancel()
        task.add_done_callback(_consume_task_exception)
        await asyncio.sleep(0)
        # Where the idempotency step holds the call's key, a repeat with that key is answered
        # from its store, so it is safe (spec/idempotency.md, R3); anywhere else it is not.
        keyed = step_reserved()
        return (
            failure(
                CommandError(
                    code="TIMEOUT",
                    message=f"Command '{truncate_name(name)}' timed out after {effective_timeout}ms",
                    suggestion=(
                        "Repeat the call with the same idempotency key and input: this server "
                        "answers it from its store, with the first call's result or "
                        "OUTCOME_UNKNOWN, so the change is not applied twice."
                        if keyed
                        else "Retry with a larger timeout. The command was signalled to abort "
                        "but may have completed, so check its effect before retrying a mutation."
                    ),
                    retryable=True,
                    recovery=Recovery(kind="retry") if keyed else Recovery(kind="external"),
                    details={"command": name, "timeoutMs": effective_timeout},
                )
            ),
            None,
        )
    except asyncio.CancelledError:
        deadline_event.set()
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        raise
    finally:
        if watcher is not None and not watcher.done():
            watcher.cancel()
        if not task.done():
            task.add_done_callback(_consume_task_exception)


def _as_command_result(result: Any, name: str, logger: logging.Logger) -> CommandResult[Any]:
    """``result`` as a CommandResult: one rule for every host and path (#1760).

    A dict with a boolean ``success`` is parsed; anything else that is not a CommandResult
    becomes ``INVALID_COMMAND_RESULT`` (``spec/error-codes.md``).
    """
    if isinstance(result, CommandResult):
        return result
    logger.warning(
        "Command '%s' returned %s instead of a CommandResult", name, type(result).__name__
    )
    return coerce_command_result(result, name)


async def execute_command(
    name: str,
    input: Any,
    context: Any = None,
    *,
    config: CommandExecutionConfig,
    not_found_builder: Callable[[str, list[str]], CommandResult[Any]] | None = None,
    output_budget: Any = None,
    skip_output_budget: bool = False,
) -> Any:
    """Execute one command through the shared AFD dispatch pipeline."""
    exec_context = _dispatch_context(
        context, with_context_defaults(context, config.context_defaults)
    )
    # This dispatch's id (spec/dispatch.md, "The dispatch id"), for the engine's own context object
    # before anything reads it (the app-call grant included): made here, never taken from the
    # caller, and kept by the engine, so every link reads the same value (I3).
    begin_dispatch(exec_context)
    try:
        scope = (
            config.context_scope(context, exec_context)
            if config.context_scope is not None
            else nullcontext()
        )
        with scope:
            result = await _execute_command_inner(
                name,
                input,
                context,
                exec_context,
                config=config,
                not_found_builder=not_found_builder,
                output_budget=output_budget,
                skip_output_budget=skip_output_budget,
            )
    finally:
        end_dispatch(exec_context)
    # A middleware that returns a plain value gets the same answer as a handler that does.
    return _as_command_result(result, name, config.logger)


def _dispatch_context(context: Any, filled: Any) -> Any:
    """The object a dispatch runs on: the engine's copy of the caller's context, which reads
    ``dispatch_id``. When ``with_context_defaults`` could not copy the context, the engine copies
    it here, so the caller's object is never the one a dispatch runs on."""
    if filled is context and isinstance(context, DispatchIdCarrier):
        try:
            # A carrier the engine made copies as its host class: give the copy the property again.
            return as_dispatch_context(copy.copy(context))
        except Exception as exc:
            raise TypeError(f"{type(context).__name__} cannot be copied for a dispatch") from exc
    try:
        return as_dispatch_context(filled)
    except Exception as exc:
        raise TypeError(
            f"{type(filled).__name__} cannot carry a dispatch id: pass an afd CommandContext"
        ) from exc


async def _execute_command_inner(
    name: str,
    input: Any,
    context: Any,
    exec_context: Any,
    *,
    config: CommandExecutionConfig,
    not_found_builder: Callable[[str, list[str]], CommandResult[Any]] | None = None,
    output_budget: Any = None,
    skip_output_budget: bool = False,
) -> Any:
    from afd.core.commands import app_call_granted, call_not_granted

    if output_budget is not None:
        exec_context._output_budget_ask = normalize_ask_option(output_budget)
    skip_budget = skip_output_budget or bool(getattr(exec_context, "_skip_output_budget", False))
    # Consume the stream-only B7 marker before middleware or handlers see the
    # context so nested ordinary execute() calls still enforce their own B5 budget.
    if exec_context is not context and getattr(exec_context, "_skip_output_budget", False):
        with suppress(AttributeError, TypeError):
            exec_context._skip_output_budget = False

    raw_extra = getattr(exec_context, "extra", None)
    interface = raw_extra.get("interface") if isinstance(raw_extra, Mapping) else None
    active_context = (
        config.active_context_getter(exec_context)
        if config.active_context_getter is not None
        else _default_active_context(exec_context)
    )

    # 1. App-to-app calls: checked FIRST with one uniform refusal.
    if interface == "apps":
        apps_lookup = config.lookup_apps or config.lookup
        apps_cmd = apps_lookup(name)
        if (
            apps_cmd is not None
            and config.is_hidden is not None
            and config.is_hidden(apps_cmd, exec_context)
        ):
            apps_cmd = None
        if not app_call_granted(apps_cmd, name, exec_context, config.call_grant):
            return failure(call_not_granted())
        if config.before_request is not None:
            config.before_request()

    # 2. DirectClient allow predicate.
    if not _is_allowed(exec_context, name):
        return failure(_not_allowed(name))

    # 3. Lookup (with visibility filtering).
    command = config.lookup(name)
    if (
        command is not None
        and config.is_hidden is not None
        and config.is_hidden(command, exec_context)
    ):
        command = None

    def _can_call_registered(target_name: str) -> bool:
        lookup = (config.lookup_apps or config.lookup) if interface == "apps" else config.lookup
        candidate = lookup(target_name)
        if candidate is None:
            return False
        if config.is_hidden is not None and config.is_hidden(candidate, exec_context):
            return False
        if config.is_shown is not None and not config.is_shown(candidate, exec_context):
            return False
        if not _is_allowed(exec_context, target_name):
            return False
        if interface is not None and interface != "":
            if not is_exposed_to(candidate, interface):
                return False
            if interface == "apps" and not app_call_granted(
                candidate, target_name, exec_context, config.call_grant
            ):
                return False
        return not active_context or not candidate.contexts or active_context in candidate.contexts

    if command is None:
        callable_names = [
            candidate.name
            for candidate in config.list_commands()
            if (
                not active_context or not candidate.contexts or active_context in candidate.contexts
            )
            and _is_allowed(exec_context, candidate.name)
            and (interface is None or interface == "" or is_exposed_to(candidate, interface))
            and (config.is_hidden is None or not config.is_hidden(candidate, exec_context))
            and (config.is_shown is None or config.is_shown(candidate, exec_context))
        ]
        if not_found_builder is not None:
            return not_found_builder(name, callable_names)
        if config.not_found_builder is not None:
            return config.not_found_builder(name, callable_names)
        if config.suggest_tools and _is_allowed(exec_context, "afd-discover"):
            guide: str | None = "afd-discover"
        elif _can_call_registered("afd-help"):
            guide = "afd-help"
        else:
            guide = None
        return error(
            "COMMAND_NOT_FOUND",
            f"Command '{truncate_name(name)}' not found",
            suggestion=not_found_suggestion(name, callable_names, guide=guide),
            recovery=Recovery(kind="call", command=guide) if guide is not None else None,
        )

    # 4. Exposure check.
    if interface is not None and interface != "" and not is_exposed_to(command, interface):
        known = isinstance(interface, str) and interface in _VALID_INTERFACES
        return error(
            "COMMAND_NOT_EXPOSED",
            f"Command '{command.name}' is not exposed to {interface}",
            suggestion=(
                "Call it from an interface it is exposed to, or set "
                f"expose.{interface} to true in its definition"
                if known
                else "Use one of the interfaces " + ", ".join(sorted(_VALID_INTERFACES))
            ),
            retryable=False,
            recovery=Recovery(kind="external"),
        )

    # 5. Active context check.
    if active_context and command.contexts and active_context not in command.contexts:
        if _can_call_registered("afd-context-list"):
            suggestion = (
                "Use afd-context-list to see available contexts, or afd-context-enter to switch."
                if _can_call_registered("afd-context-enter")
                else "Use afd-context-list to see available contexts."
            )
            recovery: Recovery | None = Recovery(kind="call", command="afd-context-list")
        else:
            contexts = ", ".join(f"'{c}'" for c in command.contexts)
            suggestion = (
                f"Switch to a context this command belongs to ({contexts}), "
                "or call it with no active context."
            )
            recovery = None
        return error(
            "COMMAND_NOT_IN_CONTEXT",
            f"Command '{command.name}' is not available in context '{active_context}'",
            suggestion=suggestion,
            recovery=recovery,
        )

    # 6. The idempotency key (spec/idempotency.md, K1 to K6): decided as every engine decides
    # it, delivered on the context the middleware and handler share, and its form checked
    # before any middleware or handler (K2).
    key = resolve_idempotency_key(exec_context)
    if exec_context is context and has_idempotency_key_state(context):
        # A context the defaults could not copy (a dict, a frozen object): never mark the
        # caller's own object, or its next call would read as nested (K6).
        exec_context = copy.copy(context)
    deliver_idempotency_key(exec_context, key)
    # Off the context before any middleware, so nothing that middleware or the handler runs is taken
    # for one of the atomic batch's calls (spec/atomic-batch.md, A13).
    atomic_guard = getattr(exec_context, "_atomic_guard", None)
    if atomic_guard is not None:
        exec_context._atomic_guard = None
    if key.kind == "invalid":
        return failure(invalid_idempotency_key_error())
    # A task run carries no key for the step or the retry middleware (S11).
    task_run = getattr(exec_context, "_task_run", False) is True
    step = config.idempotency
    step_key = (
        key.key
        if step is not None
        and key.kind == "key"
        and getattr(command, "idempotency", None) == "keyed"
        and not task_run
        else None
    )
    # The step acts only where it can tell this caller apart (S3).
    if step_key is not None:
        decided = step.principal(exec_context)
        if decided.kind == "refused":
            return failure(decided.error)
        if decided.kind != "ok":
            from afd.server.idempotency_step import internal_principal_error

            return failure(internal_principal_error())

    # 7. Input validation.
    if config.validate_input is not None:
        valid, data_or_failure = await config.validate_input(command, input, exec_context)
    else:
        valid, data_or_failure = _default_validate_input(
            command,
            input,
            exec_context,
            dev_mode=config.dev_mode,
            logger=config.logger,
            on_error=config.on_error,
        )
    if not valid:
        return data_or_failure
    data = data_or_failure

    # 8. Post-validation hooks (M6 scope re-check, context fields).
    if config.post_validate is not None:
        post_failure = config.post_validate(command, data, exec_context)
        if post_failure is not None:
            return post_failure

    effective_timeout = _resolve_timeout_ms(
        getattr(exec_context, "timeout", None), config.default_timeout_ms
    )
    # The call the step acts on, digested over its declared context fields and input (S4).
    prepared: Any = None
    if step_key is not None:
        prepared = step.prepare(
            command=command.name,
            key=step_key,
            input=data,
            context=exec_context,
            timeout_ms=effective_timeout,
        )
        if isinstance(prepared, CommandError):
            return failure(prepared)

    # 9. Output budget ask validation & effective budget resolution (B2-B4).
    effective_budget, invalid_budget = apply_output_budget(command, exec_context)
    if invalid_budget is not None:
        return invalid_budget
    if skip_budget:
        effective_budget = None

    # 10. Pre-execution cancellation check.
    caller_signal = getattr(exec_context, "signal", None)
    caller_cancel = getattr(exec_context, "cancel", None)

    def _is_aborted() -> bool:
        return (
            _is_context_cancelled(exec_context)
            or (caller_signal is not None and caller_signal.is_set())
            or (caller_cancel is not None and caller_cancel.is_set())
        )

    if _is_aborted():
        cancelled = _cancelled_before_start(name)
        await _run_on_command(config.on_command, config.on_error, name, input, cancelled)
        return cancelled

    # 11-12. Admission, middleware chain, idempotency step, handler, B5 budget, metadata
    # stamp, deadline.
    scope = (
        config.admission_scope(exec_context, command)
        if config.admission_scope is not None
        else nullcontext(None)
    )
    # The declaration the journal reads: bound to each continuation built for this chain (so it
    # travels with the continuation, across a thread hop too, and a recorder given a `next` of
    # its own reads unknown), and closed when the dispatch ends.
    running = open_running_command(exec_context, command)
    running.has_key = key.kind == "key" and not task_run

    def _mark_reserved() -> None:
        running.idempotency_reserved = True

    with scope as admission_record:

        async def run_handler() -> Any:
            with entered_scope(running.scope), handling(running):
                return await handle()

        async def handle() -> Any:
            if _is_aborted():
                return _cancelled_before_start(name)
            if config.check_admission is not None:
                denied = config.check_admission(admission_record, command, data)
                if inspect.isawaitable(denied):
                    denied = await denied
                if denied is not None:
                    return denied
            clock = getattr(exec_context, "clock", None) or system_clock
            start = clock.now()

            async def invoke() -> CommandResult[Any]:
                if config.invoke_handler is not None:
                    raw = await config.invoke_handler(command, data, exec_context)
                elif (
                    config.validate_input is None
                    and getattr(command.handler, "__afd_validate_input__", None) is not None
                    and (validated_handler := owned_entry(command.handler, VALIDATED_ENTRY))
                    is not None
                ):
                    raw = await validated_handler(data, exec_context)
                else:
                    # An AFD wrapper's own engine entry; its public entry is for plain calls,
                    # which are not a dispatch. Any other handler, a host's decorator around an
                    # AFD wrapper included, is called as it is, as the engine's call.
                    engine_entry = owned_entry(command.handler, ENGINE_ENTRY)
                    if engine_entry is not None:
                        raw = await engine_entry(data, exec_context)
                    else:
                        raw = await call_public_handler(command.handler, data, exec_context)
                # Coerced before the step, the budget check, the metadata stamp and any
                # middleware.
                return _as_command_result(raw, name, config.logger)

            if step is not None:
                # Between the approval admission check and the handler (S1): a stored result
                # passes the budget check and the metadata stamp below as any result does.
                result: Any = await step.run(
                    prepared,
                    context=exec_context,
                    command_name=name,
                    started_at=chain_started,
                    atomic_guard=atomic_guard,
                    handler=invoke,
                    on_reserved=_mark_reserved,
                )
            else:
                result = await invoke()
            if effective_budget is not None:
                normalized = coerce_budgeted_result(result)
                if normalized is not None:
                    result = check_output_budget(command, effective_budget, normalized)
            if config.stamp_metadata and isinstance(result, CommandResult):
                result = with_execution_metadata(
                    result,
                    execution_time_ms=max(0, clock.now() - start),
                    command_version=command.version,
                    trace_id=getattr(exec_context, "trace_id", None),
                    actor_kind=actor_kind_of(getattr(exec_context, "actor", None)),
                )
            return result

        def link(
            current_mw: Any, nxt: Callable[[], Awaitable[Any]]
        ) -> Callable[[], Awaitable[Any]]:
            async def call() -> Any:
                # The dispatch's secret scope again, where a middleware moved the chain (#2891).
                with entered_scope(running.scope):
                    outcome = current_mw(name, data, exec_context, nxt)
                    return await outcome if inspect.isawaitable(outcome) else outcome

            bind_continuation(call, running)
            return call

        bind_continuation(run_handler, running)
        next_fn: Callable[[], Awaitable[Any]] = run_handler
        for mw in reversed(config.middleware):
            next_fn = link(mw, next_fn)

        # When the call's chain and its deadline start, on the step's clock (S7's lease).
        chain_started = step.clock.now() if step is not None else 0

        async def run_chain() -> tuple[Any, Exception | None]:
            running.scope = deeper_scope(running.scope, current_scope())
            return await _run_chain_with_deadline(
                name,
                exec_context,
                next_fn,
                effective_timeout,
                dev_mode=config.dev_mode,
                logger=config.logger,
                step_reserved=lambda: running.idempotency_reserved,
            )

        try:
            # A command declaring `secret` reads off every recording parent's tape, with or without
            # a journal in this chain (spec/journal.md, #2891), as Rust's registry runs it.
            off_tape = _off_tape_runner() if running.secret else None
            raw_result, raised_exc = await (
                off_tape(exec_context, run_chain) if off_tape else run_chain()
            )
        finally:
            running.open = False

    result = _as_command_result(raw_result, name, config.logger)
    if config.after_execute is not None:
        config.after_execute(name, result)
    # Observer hooks run outside the execution try (spec/dispatch.md, rule 12):
    # a raised exception goes to on_error (not on_command); a normal result
    # (including TIMEOUT and middleware short-circuits) goes to on_command with
    # the raw input as originally sent.
    if raised_exc is not None:
        await _report_error(config.on_error, raised_exc)
    else:
        await _run_on_command(config.on_command, config.on_error, name, input, result)
    return result
