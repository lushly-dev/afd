"""A command registry for tests that executes through the server engine (#4427).

Core's ``create_command_registry`` executes through the core executor alone: it skips the server
engine's input validation callbacks, approval admission, context fields, hidden-command checks and
result metadata, so a test built on it can pass where production fails. :class:`ServerTestRegistry`
keeps the ``CommandRegistry`` shape (``register``, ``get``, ``has``, ``list``, ...) and runs
``execute``, ``execute_batch`` and ``execute_stream`` through ``create_server``'s engine. It is
the trusted host's call; TypeScript's ``createDirectTestRegistry`` (#1747) is the agent boundary,
which in Python is ``afd.direct.create_direct_registry``.
"""

from __future__ import annotations

import builtins
from collections.abc import AsyncGenerator, Callable, Iterable
from typing import TYPE_CHECKING, Any

from afd.core.batch import BatchResult
from afd.core.commands import CommandContext, CommandDefinition
from afd.core.result import CommandResult, error
from afd.core.streaming import StreamChunk, StreamOptions

if TYPE_CHECKING:
    from afd.server.factory import MCPServer

__all__ = ["ServerTestRegistry", "create_server_test_registry"]

# Router tools whose result is not a CommandResult, with where to run them instead. An app's call
# still reaches the server, which refuses it with CALL_NOT_GRANTED first (spec/app-calls.md).
_NOT_COMMAND_RESULTS = {
    "afd-batch": "Run a batch with execute_batch, which returns its BatchResult",
    "afd-pipe": "Run a pipeline through the server (ServerTestRegistry.server.execute)",
}


class ServerTestRegistry:
    """A ``CommandRegistry`` whose execution is the server engine's.

    Commands are registered on an in-process server (``create_server``) and run with its
    validation, middleware, approval admission, context fields and result metadata. ``execute`` is
    the trusted host's call, as ``MCPServer.execute`` is; to test what an untrusted in-process
    agent sees, use ``afd.direct.create_direct_registry``.
    """

    def __init__(self, server: MCPServer) -> None:
        self._server = server

    @property
    def server(self) -> MCPServer:
        """The server whose engine runs this registry's commands."""
        return self._server

    def register(self, command: CommandDefinition | Callable[..., Any]) -> None:
        """Register a ``CommandDefinition`` or a ``define_command`` function."""
        self._server.register(command)

    def get(self, name: str) -> CommandDefinition | None:
        return self._server.registry.get(name)

    def has(self, name: str) -> bool:
        return self._server.registry.has(name)

    def list(self) -> builtins.list[CommandDefinition]:
        return self._server.registry.list()

    def list_by_category(self, category: str) -> builtins.list[CommandDefinition]:
        return self._server.registry.list_by_category(category)

    def list_by_exposure(self, interface: str) -> builtins.list[CommandDefinition]:
        return self._server.registry.list_by_exposure(interface)

    async def execute(
        self,
        name: str,
        input: Any,
        context: CommandContext | None = None,
        *,
        output_budget: Any = None,
    ) -> CommandResult[Any]:
        """Execute a registered command through the server engine.

        ``afd-call``, ``afd-discover`` and ``afd-detail`` run as on the server. ``afd-batch`` and
        ``afd-pipe`` return a ``BatchResult`` or ``PipelineResult``, not a ``CommandResult``, so
        outside an app's call they are not found here: use ``execute_batch``, or
        ``server.execute`` for a pipeline.
        """
        interface = context.extra.get("interface") if context is not None else None
        if name in _NOT_COMMAND_RESULTS and interface != "apps":
            return error(
                "COMMAND_NOT_FOUND",
                f"Command '{name}' not found",
                suggestion=_NOT_COMMAND_RESULTS[name],
            )
        result: CommandResult[Any] = await self._server.execute(
            name, input, context, output_budget=output_budget
        )
        return result

    async def execute_batch(
        self,
        request: Any,
        context: CommandContext | None = None,
    ) -> BatchResult[Any]:
        """Execute a batch through the server engine."""
        return await self._server.execute_batch(request, context)

    def execute_stream(
        self,
        name: str,
        input: Any,
        options: StreamOptions | None = None,
        context: CommandContext | None = None,
    ) -> AsyncGenerator[StreamChunk, None]:
        """Execute a command through the server engine and stream its result."""
        return self._server.execute_stream(name, input, options, context)


def create_server_test_registry(
    commands: Iterable[CommandDefinition | Callable[..., Any]] = (),
    **server_options: Any,
) -> ServerTestRegistry:
    """Create a :class:`ServerTestRegistry` holding ``commands``.

    ``server_options`` go to ``create_server`` (``middleware``, ``dev_mode``, ``call_grant``,
    ``context_fields``, ``clock``, ``random``, ...).

    Example:
        >>> registry = create_server_test_registry([my_command], dev_mode=True)
        >>> result = await registry.execute("my-command", {"name": "Alice"})
    """
    from afd.server import create_server

    registry = ServerTestRegistry(create_server("afd-test-registry", **server_options))
    for command in commands:
        registry.register(command)
    return registry
