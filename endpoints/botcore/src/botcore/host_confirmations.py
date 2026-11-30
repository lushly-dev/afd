"""MCP confirmation enforcement for Botcore managed hosts (``spec/confirmations.md``).

Every ``CommandPolicy`` that requires confirmation (unconditional ``confirm=True`` or
conditional ``confirm=Callable``) carries ``CommandDefinition.confirm_prompt`` so AFD's own
tool listing, ``_sdk_tool_schemas`` and tool router handle schema advertisement, scope/context
filtering, batch limits, idempotency refusals, grouped precedence and ``confirm`` stripping
identically for static and conditional commands.

:class:`_HostConfirmationGate` plugs into AFD's router at its native ``ConfirmationGate`` seam
to evaluate conditional predicates on validated, default-bound arguments, resolve static
``$input`` pipeline references (failing closed on runtime ``$prev``/``$first``/``$steps``
references), preserve per-rule prompts from :func:`narrow_policy`, enforce ``require_human``
commands, and record human elicitation acceptance for handlers via
:func:`botcore.host.is_human_confirmed`.
"""

from __future__ import annotations

import contextlib
import inspect
import threading
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any

from afd.core.commands import CommandContext, CommandDefinition
from afd.core.errors import ErrorCodes, Recovery
from afd.core.result import CommandError
from afd.server.confirmations import (
    PROCEED,
    ConfirmationGate,
    ConfirmationOutcome,
    ConfirmationStep,
    confirmation_binding,
    current_confirmation_channel,
)

from botcore.host_inputs import validate_arguments

if TYPE_CHECKING:
    from afd.server.factory import MCPServer as AfdMCPServer

    from botcore.host import CommandHost, CommandPolicy

_ROUTER_LOCK = threading.Lock()
_IN_PIPELINE: ContextVar[bool] = ContextVar("botcore_confirm_in_pipeline", default=False)
_CURRENT_PIPE_INPUT: ContextVar[Any] = ContextVar("botcore_confirm_pipe_input", default=None)
_HUMAN_CONFIRMED_DISPATCH: ContextVar[dict[str, bool] | None] = ContextVar(
    "botcore_human_confirmed_dispatch", default=None
)
_HANDLER_HUMAN_CONFIRMED: ContextVar[bool] = ContextVar(
    "botcore_handler_human_confirmed", default=False
)


def is_human_confirmed() -> bool:
    """Whether the current host handler call was confirmed by human MCP elicitation."""
    return _HANDLER_HUMAN_CONFIRMED.get()


@contextlib.contextmanager
def _bind_handler_human_confirmed(confirmed: bool) -> Iterator[None]:
    """Expose ``confirmed`` to this handler and clear outer dispatch state for nested calls."""
    handler_token = _HANDLER_HUMAN_CONFIRMED.set(confirmed)
    dispatch_token = _HUMAN_CONFIRMED_DISPATCH.set(None)
    try:
        yield
    finally:
        _HUMAN_CONFIRMED_DISPATCH.reset(dispatch_token)
        _HANDLER_HUMAN_CONFIRMED.reset(handler_token)


def _step_human_confirmed(
    served: str, policy: CommandPolicy, handler: Callable[..., Any], kwargs: dict[str, Any]
) -> bool:
    """Whether ``served`` with ``kwargs`` was individually confirmed by human MCP elicitation."""
    dispatch_confirmed = _HUMAN_CONFIRMED_DISPATCH.get()
    if dispatch_confirmed is None or served not in dispatch_confirmed:
        return False
    if dispatch_confirmed[served] or policy.confirm is True:
        return True
    try:
        bound = inspect.signature(handler).bind(**kwargs)
        bound.apply_defaults()
        return bool(policy.needs_confirmation(dict(bound.arguments)))
    except Exception:
        return True


class _DynamicReferenceError(Exception):
    """Raised when a pipeline step references runtime step output ($prev/$first/$steps)."""


def _resolve_pipeline_input(step_input: Any, pipeline_input: Any) -> Any:
    """Resolve static ``$input`` references; raise ``_DynamicReferenceError`` for runtime refs."""
    from afd.core.pipeline_variables import ABSENT, pipeline_view, resolve_input

    input_view = pipeline_view(pipeline_input) if pipeline_input is not None else ABSENT

    def lookup(ref: Any) -> Any:
        if ref.root == "input":
            return input_view
        raise _DynamicReferenceError(ref.root)

    resolved = resolve_input(step_input, lookup)
    return {} if resolved is ABSENT else resolved


def resolve_confirmation_args(
    host: CommandHost, served: str, raw_args: Any
) -> tuple[bool, dict[str, Any]]:
    """Bind, validate and apply handler defaults so predicates see the same args as dispatch.

    Returns ``(ok, bound_args)``. When ``ok`` is ``False`` (for example, an unresolved dynamic
    pipeline reference or unbindable input), callers fail closed and require confirmation.
    """
    effective = raw_args
    if _IN_PIPELINE.get():
        try:
            effective = _resolve_pipeline_input(raw_args, _CURRENT_PIPE_INPUT.get())
        except Exception:
            return False, {}
    if effective is None:
        raw_dict: dict[str, Any] = {}
    elif isinstance(effective, dict):
        raw_dict = dict(effective)
    else:
        return False, {}

    handler = host.handler(served)
    kwargs, refusal = validate_arguments(served, handler, raw_dict)
    candidate = kwargs if refusal is None else raw_dict
    sig = inspect.signature(handler)
    try:
        bound = sig.bind(**candidate)
        bound.apply_defaults()
        return True, dict(bound.arguments)
    except TypeError:
        try:
            partial = sig.bind_partial(**candidate)
            partial.apply_defaults()
            return True, dict(partial.arguments)
        except TypeError:
            return False, raw_dict


def policy_needs_confirmation(
    host: CommandHost, served: str, raw_args: Any
) -> tuple[bool, dict[str, Any]]:
    """Return ``(needs_confirmation, bound_args)`` for ``served``, failing closed on errors."""
    policy = host.policy(served)
    if not policy.requires_confirmation():
        return False, {}
    if policy.confirm is True:
        _, bound = resolve_confirmation_args(host, served, raw_args)
        return True, bound
    ok, bound = resolve_confirmation_args(host, served, raw_args)
    if not ok:
        return True, bound
    try:
        return bool(policy.needs_confirmation(bound)), bound
    except Exception:
        return True, bound


def check_confirmation_policies(
    host: CommandHost, names: Iterable[str], confirmations: str
) -> None:
    """Refuse serving commands whose confirmation policy cannot be enforced by ``confirmations``."""
    gated = sorted(
        name
        for name in names
        if host.policy(name).is_mcp_exposed() and host.policy(name).requires_confirmation()
    )
    if confirmations == "off" and gated:
        raise ValueError(
            f"Host {host.name} has commands requiring confirmation ({', '.join(gated)}); "
            "pass confirmations='enforce' or confirmations='require-human' to "
            "create_host_mcp_server"
        )
    human_only = sorted(name for name in gated if host.policy(name).require_human)
    if confirmations != "require-human" and human_only:
        raise ValueError(
            f"Host {host.name} has commands requiring human confirmation "
            f"({', '.join(human_only)}); pass confirmations='require-human' to "
            "create_host_mcp_server"
        )


def _names(steps: Sequence[ConfirmationStep]) -> list[str]:
    return list(dict.fromkeys(step.command for step in steps))


class _HostConfirmationGate(ConfirmationGate):
    """``ConfirmationGate`` evaluating Botcore conditional policies at AFD's native seam."""

    def __init__(self, mode: str, commands: Sequence[CommandDefinition], host: CommandHost) -> None:
        super().__init__(mode, commands)
        self._host = host

    def _evaluate_step(
        self, step: ConfirmationStep
    ) -> tuple[bool, ConfirmationStep, str | None, bool]:
        if step.command not in self._prompts:
            return False, step, None, False
        served = self._host.resolve(step.command)
        if served != step.command:
            return True, step, self._prompts[step.command], True
        policy = self._host.policy(served)
        needs, bound = policy_needs_confirmation(self._host, served, step.input)
        if not needs:
            return False, step, None, False
        bound_step = step
        dynamic = False
        if _IN_PIPELINE.get():
            pipe_input = _CURRENT_PIPE_INPUT.get()
            try:
                resolved = _resolve_pipeline_input(step.input, pipe_input)
                if pipe_input is not None:
                    bound_step = ConfirmationStep(step.command, resolved)
            except Exception:
                dynamic = True
                if pipe_input is not None:
                    bound_step = ConfirmationStep(
                        step.command, {"input": pipe_input, "step": step.input}
                    )
        return True, bound_step, policy.triggered_prompt(served, bound), dynamic

    def gated(self, steps: Sequence[ConfirmationStep]) -> list[ConfirmationStep]:
        if self.mode == "off":
            return []
        out: list[ConfirmationStep] = []
        for step in steps:
            needs, bound_step, _, _ = self._evaluate_step(step)
            if needs:
                out.append(bound_step)
        return out

    def _format_message(
        self, gated_steps: Sequence[ConfirmationStep], prompts: Sequence[str]
    ) -> str:
        if len(gated_steps) == 1:
            return prompts[0]
        lines = ["This request runs commands that need confirmation:"]
        lines += [
            f"- {step.command}: {prompt}" for step, prompt in zip(gated_steps, prompts, strict=True)
        ]
        return "\n".join(lines)

    async def check(
        self,
        steps: Sequence[ConfirmationStep],
        acknowledged: bool | set[str] | None,
        how_to_acknowledge: str,
    ) -> ConfirmationOutcome:
        if self.mode == "off":
            return PROCEED
        gated_entries: list[tuple[ConfirmationStep, str, bool]] = []
        for step in steps:
            needs, bound_step, prompt, dynamic = self._evaluate_step(step)
            if needs and prompt is not None:
                gated_entries.append((bound_step, prompt, dynamic))
        if not gated_entries:
            return PROCEED

        gated = [entry[0] for entry in gated_entries]
        prompts = [entry[1] for entry in gated_entries]
        names = _names(gated)
        confirmed_map: dict[str, bool] = {}
        for bound_step, _prompt, dynamic in gated_entries:
            confirmed_map[bound_step.command] = (
                confirmed_map.get(bound_step.command, False) or dynamic
            )
        effective_mode = (
            "require-human"
            if self.mode == "require-human"
            or any(
                self._host.resolve(name) == name and self._host.policy(name).require_human
                for name in names
            )
            else self.mode
        )
        try:
            binding = confirmation_binding(gated)
        except (TypeError, ValueError, RecursionError):
            return ConfirmationOutcome(
                "error",
                CommandError(
                    code=ErrorCodes.VALIDATION_ERROR,
                    message="Confirmation input cannot be encoded as canonical JSON",
                    suggestion=(
                        "Send plain JSON input using only finite numbers representable as exact "
                        "JSON numbers (within ±(2^53 - 1) for integers), then repeat the call."
                    ),
                    retryable=False,
                    details={"commands": names, "reason": "input-not-canonical"},
                ),
            )

        channel = current_confirmation_channel()
        response = await channel.response(binding) if channel else "missing"
        if response == "accept":
            self._mark_human_confirmed(confirmed_map)
            return PROCEED
        if response == "decline":
            return self._declined(names)

        if effective_mode == "enforce":
            covered = (
                (channel is not None and channel.acknowledged)
                or acknowledged is True
                or (isinstance(acknowledged, set) and all(name in acknowledged for name in names))
            )
            if covered:
                return PROCEED

        if channel is not None and channel.can_elicit:
            answer = await channel.ask(self._format_message(gated, prompts), binding)
            if answer == "accept":
                self._mark_human_confirmed(confirmed_map)
                return PROCEED
            if answer == "decline":
                return self._declined(names)
            return ConfirmationOutcome("input-required", result=answer)

        first = gated[0]
        message = (
            f"'{first.command}' needs confirmation: {prompts[0]}"
            if len(names) == 1
            else f"{', '.join(repr(name) for name in names)} need confirmation"
        )
        suggestion = (
            f"Make sure the user intends this, then {how_to_acknowledge}."
            if effective_mode == "enforce"
            else "This server accepts only a confirmation from the user: "
            "use an MCP client that supports elicitation."
        )
        return ConfirmationOutcome(
            "error",
            CommandError(
                code=ErrorCodes.CONFIRMATION_REQUIRED,
                message=message,
                suggestion=suggestion,
                retryable=False,
                details={"commands": names},
                recovery=Recovery(kind="external"),
            ),
        )

    @staticmethod
    def _mark_human_confirmed(confirmed: dict[str, bool]) -> None:
        dispatch = _HUMAN_CONFIRMED_DISPATCH.get()
        if dispatch is not None:
            for name, dynamic in confirmed.items():
                dispatch[name] = dispatch.get(name, False) or dynamic


def install_host_confirmation_gate(afd_server: AfdMCPServer, host: CommandHost) -> None:
    """Install :class:`_HostConfirmationGate` on ``afd_server`` for conditional & human gates."""
    if afd_server.config.confirmations == "off":
        return

    import afd.server.factory as afd_factory

    orig_get_router = afd_server._get_router
    orig_route = afd_server.route_tool_call

    def host_get_router() -> Any:
        afd_server._check_before_request()
        if afd_server._router is not None:
            return orig_get_router()
        with _ROUTER_LOCK:
            if afd_server._router is not None:
                return orig_get_router()
            prev_cls = afd_factory.ConfirmationGate

            def _make_gate(mode: str, commands: Sequence[CommandDefinition]) -> ConfirmationGate:
                return _HostConfirmationGate(mode, commands, host)

            setattr(afd_factory, "ConfirmationGate", _make_gate)
            try:
                return orig_get_router()
            finally:
                setattr(afd_factory, "ConfirmationGate", prev_cls)

    async def guarded_route_tool_call(
        tool_name: str,
        args: Any = None,
        *,
        caller_context: CommandContext | None = None,
    ) -> Any:
        in_pipe = tool_name == "afd-pipe" and isinstance(args, dict)
        pipe_input = args.get("input") if in_pipe else None
        confirmed: dict[str, bool] = {}
        pipe_flag_token = _IN_PIPELINE.set(in_pipe)
        pipe_input_token = _CURRENT_PIPE_INPUT.set(pipe_input)
        confirmed_token = _HUMAN_CONFIRMED_DISPATCH.set(confirmed)
        try:
            return await orig_route(tool_name, args, caller_context=caller_context)
        finally:
            _HUMAN_CONFIRMED_DISPATCH.reset(confirmed_token)
            _CURRENT_PIPE_INPUT.reset(pipe_input_token)
            _IN_PIPELINE.reset(pipe_flag_token)

    afd_server._get_router = host_get_router  # type: ignore[method-assign]
    afd_server.route_tool_call = guarded_route_tool_call  # type: ignore[method-assign]
