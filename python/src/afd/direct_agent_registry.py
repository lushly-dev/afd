"""The agent boundary over a server's commands: ``create_direct_registry``.

:class:`DirectCommandRegistry` lets an untrusted in-process caller (a DirectClient) run the
commands a server registered, validated, exposed to its interface, in context and with private
approval results. ``afd.direct`` re-exports both names here. The registry of plain handlers,
``SimpleRegistry`` and ``create_registry``, is ``afd.direct_registry``.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from afd.core.commands import CommandDefinition as _CoreCommandDefinition
from afd.core.commands import call_not_granted
from afd.core.direct_allow import _bind_allow, _is_allowed, _not_allowed
from afd.core.direct_approval import _DirectApprovalExchange, _public_result
from afd.core.errors import CommandError, Recovery
from afd.core.result import CommandResult, failure
from afd.core.similarity import truncate_name
from afd.direct_registry import CommandInfo


class DirectCommandRegistry:
    """Validating agent registry over the server engine, with private approval results.

    Use this boundary for untrusted in-process callers. The server's own execute
    remains a trusted host API and preserves out-of-band approval evidence.
    """

    def __init__(self, server: Any, *, interface: str = "agent") -> None:
        if interface == "apps":
            raise ValueError(
                "create_direct_registry cannot use interface='apps'; pass call_grant to "
                "create_server instead"
            )
        self._server = server
        self._interface = interface

    def list_commands(self) -> list[CommandInfo]:
        return [
            CommandInfo(c.name, c.description)
            for c in self._server.list_exposed_commands(
                interface=self._interface, include_bootstrap=False
            )
        ]

    def list_command_names(self) -> list[str]:
        return [c.name for c in self.list_commands()]

    def _lookup(self, name: str) -> _CoreCommandDefinition | None:
        command: _CoreCommandDefinition | None = self._server.registry.get(name)
        if command is not None and command.name == name:
            return command
        # A definition can be renamed after registration, leaving its original key behind.
        return next((c for c in self._server.list_commands() if c.name == name), None)

    def has_command(self, name: str) -> bool:
        command = self._lookup(name)
        return command is not None and self._server._is_exposed_to(command, self._interface)

    def _can_call(self, name: str, context: Any) -> bool:
        """Whether this boundary's caller can call the registered command ``name``: exposed to
        the registry's interface, in the active context and admitted by any ``allow`` list."""
        command = self._lookup(name)
        if command is None or not _is_allowed(context, name):
            return False
        active = self._server._context_state.get_active()
        return self._server._is_exposed_to(command, self._interface) and (
            not active or not command.contexts or active in command.contexts
        )

    async def execute(
        self,
        name: str,
        args: Any = None,
        context: Any = None,
        *,
        allow: Callable[[str], bool] | None = None,
        output_budget: Any = None,
    ) -> CommandResult[Any]:
        from afd.core.direct_approval import _exchange, _public_context
        from afd.direct import DirectContext, _generate_trace_id, _is_apps_context

        if _is_apps_context(context):
            return failure(call_not_granted())
        if context is None:
            fresh_trace = _generate_trace_id()
            if fresh_trace is None:
                from afd.core.dispatch_id import trace_id_entropy_error

                return failure(trace_id_entropy_error())
            context = DirectContext(trace_id=fresh_trace)
        context = _bind_allow(context, allow)
        if not _is_allowed(context, name):
            return failure(_not_allowed(name))
        # server.execute also routes MCP meta-tools, which build a fresh MCP context.
        # Only registered commands may cross this direct boundary; never dispatch a router.
        definition = self._lookup(name)
        if definition is None:
            # So afd-discover is never callable here; afd-help is when a registered command by
            # that name is exposed to this interface, in context and allowed (spec/recovery.md).
            help_callable = self._can_call("afd-help", context)
            return failure(
                CommandError(
                    code="COMMAND_NOT_FOUND",
                    message=f"Command '{truncate_name(name)}' not found",
                    suggestion=(
                        "Use afd-help to list all commands."
                        if help_callable
                        else "List available commands to see valid options"
                    ),
                    retryable=False,
                    recovery=Recovery(kind="call", command="afd-help") if help_callable else None,
                )
            )
        if not self._server._is_exposed_to(definition, self._interface):
            return failure(
                CommandError(
                    code="COMMAND_NOT_EXPOSED",
                    message=f"Command '{truncate_name(name)}' is not exposed to {self._interface}",
                    suggestion="Call a command exposed to the registry's configured interface",
                    retryable=False,
                    recovery=Recovery(kind="external"),
                )
            )
        exchange = _exchange(context)
        owned = exchange is None
        exchange = exchange or _DirectApprovalExchange()
        clean = _public_context(context)
        clean._direct_approval = exchange
        clean.extra["interface"] = self._interface
        clean.extra.pop("remote", None)
        try:
            return self._callable_here(
                _public_result(
                    await self._server.execute(
                        name, {} if args is None else args, clean, output_budget=output_budget
                    ),
                    name,
                ),
                definition,
                context,
            )
        finally:
            if owned:
                exchange.dispose()

    def _callable_here(
        self, result: CommandResult[Any], definition: Any, context: Any
    ) -> CommandResult[Any]:
        """The server names the context commands its caller can call, but only registered
        commands cross this boundary, never the context commands the server provides. Name them
        only when this caller can call a registered command by that name, and otherwise the
        command's own contexts, with no recovery (spec/recovery.md, rule 2)."""
        from afd.server.tool_router import not_in_context_error

        error = result.error if not result.success else None
        active = self._server._context_state.get_active()
        if (
            error is None
            or error.code != "COMMAND_NOT_IN_CONTEXT"
            or error.recovery is None
            or error.message
            != f"Command '{definition.name}' is not available in context '{active}'"
        ):
            return result
        here = not_in_context_error(
            definition.name,
            active,
            can=lambda name: self._can_call(name, context),
            belongs_to=definition.contexts,
        ).error
        assert here is not None
        return result.model_copy(
            update={
                "error": error.model_copy(
                    update={"suggestion": here.suggestion, "recovery": here.recovery}
                )
            }
        )


def create_direct_registry(
    commands: Sequence[Callable[..., Any] | _CoreCommandDefinition],
    *,
    middleware: list[Any] | None = None,
    interface: str = "agent",
    **options: Any,
) -> DirectCommandRegistry:
    """Create an agent boundary for decorated commands or ``CommandDefinition`` objects."""
    from afd.server import create_server

    server = create_server("direct-registry", middleware=middleware, **options)
    for command in commands:
        server.register(command)
    return DirectCommandRegistry(server, interface=interface)
