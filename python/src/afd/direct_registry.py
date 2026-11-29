"""The in-memory command registry a DirectClient runs commands from.

:class:`SimpleRegistry` registers plain async handlers and executes them through the shared core
executor; :func:`create_registry` builds one. ``afd.direct`` re-exports every name here.
"""

from __future__ import annotations

import inspect
import logging
from collections.abc import AsyncGenerator, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from afd.core.actor import ContextDefaults
from afd.core.batch import DEFAULT_MAX_BATCH_PARALLELISM, DEFAULT_MAX_BATCH_SIZE, BatchResult
from afd.core.clock import Clock, RandomSource
from afd.core.command_execution import (
    ExecutorOptions,
    StreamExecutorOptions,
    resolve_batch_limit,
)
from afd.core.command_execution import (
    execute_batch as _execute_core_batch,
)
from afd.core.command_execution import (
    execute_stream as _execute_core_stream,
)
from afd.core.commands import CommandDefinition as _CoreCommandDefinition
from afd.core.commands import CommandMiddleware, declared_secret, validate_idempotency
from afd.core.errors import not_found_error, validation_error
from afd.core.idempotency import IdempotencySupport
from afd.core.result import CommandResult, failure
from afd.core.single_executor import CommandExecutionConfig, execute_command
from afd.core.streaming import StreamChunk, StreamOptions

if TYPE_CHECKING:
    from afd.direct import DirectContext

# The registry logs as part of the direct transport.
logger = logging.getLogger("afd.direct")


@dataclass
class CommandInfo:
    """Information about a registered command."""

    name: str
    description: str


@dataclass
class DirectCommandParameter:
    """Direct command parameter definition for validation."""

    name: str
    type: str  # 'string', 'number', 'boolean', 'object', 'array'
    description: str = ""
    required: bool = True
    default: Any = None
    enum: list[Any] | None = None


@dataclass
class DirectCommandDefinition:
    """Full direct command definition with parameters."""

    name: str
    description: str
    parameters: list[DirectCommandParameter] = field(default_factory=list)


@dataclass
class RegisteredCommand:
    """A registered command with its handler and metadata."""

    name: str
    description: str
    handler: Callable
    parameters: list[DirectCommandParameter] = field(default_factory=list)
    secret: bool = False
    """Whether the command takes or returns a secret: a journal records it only with ``redact``."""
    idempotency: IdempotencySupport | None = None
    """What the command declares about repeating a call (``spec/idempotency.md``, D1)."""


def _takes_context(handler: Callable) -> bool:
    """Whether ``handler`` declares a keyword-only ``context`` parameter."""
    try:
        parameter = inspect.signature(handler).parameters.get("context")
    except (TypeError, ValueError):
        return False
    return parameter is not None and parameter.kind is inspect.Parameter.KEYWORD_ONLY


class SimpleRegistry:
    """Simple in-memory command registry.

    Handlers take the command's arguments as keyword arguments. A handler
    that also declares a keyword-only ``context`` parameter (after ``*``)
    receives the call's context, with ``clock``, ``random`` and ``actor``
    (``human`` from a :class:`DirectClient`); ``clock`` and ``random`` default
    to the registry's, then to the real ones. Handlers without it are called
    as before. Arguments cannot be named ``context`` for such a handler.

    A handler that raises returns COMMAND_EXECUTION_ERROR with the message
    "An internal error occurred", and the exception is logged to the
    ``afd.direct`` logger. Pass ``dev_mode=True`` to return the exception
    text instead.

    Example:
        >>> registry = SimpleRegistry()
        >>>
        >>> @registry.command(name='hello', description='Say hello')
        ... async def hello(name: str = 'World'):
        ...     return success({'message': f'Hello, {name}!'})
        >>>
        >>> client = DirectClient(registry)
        >>> result = await client.call('hello', {'name': 'Agent'})
        >>>
        >>> @registry.command(name='dice-roll', description='Roll a die')
        ... async def roll(*, context):
        ...     return success({'roll': 1 + int(context.random.next() * 6)})
    """

    def __init__(
        self,
        *,
        dev_mode: bool = False,
        clock: Clock | None = None,
        random: RandomSource | None = None,
        middleware: Sequence[CommandMiddleware] | None = None,
        max_batch_size: int = DEFAULT_MAX_BATCH_SIZE,
        max_batch_parallelism: int = DEFAULT_MAX_BATCH_PARALLELISM,
        idempotency: Any = None,
        on_command: Callable[[str, Any, CommandResult[Any]], Any] | None = None,
        on_error: Callable[[Exception], Any] | None = None,
    ):
        """
        Args:
            dev_mode: Return a raising handler's exception text.
            clock: Clock for handlers when the call's context has none.
            random: Random source for handlers when the call's context has none.
            middleware: Optional middleware wrapping each command execution.
            max_batch_size: Maximum commands accepted in one batch (default: 500).
            max_batch_parallelism: Maximum batch parallelism (default: 16).
            idempotency: The idempotency step (``afd.server.create_idempotency_step``), for
                commands registered with ``idempotency="keyed"`` (``spec/idempotency.md``).
            on_command: Observer called after the middleware chain returns a result.
            on_error: Observer called when middleware, a handler, or ``on_command`` raises.
        """
        from afd.core.commands import _checked_step

        if on_command is not None and not callable(on_command):
            raise TypeError("on_command must be callable")
        if on_error is not None and not callable(on_error):
            raise TypeError("on_error must be callable")
        self._idempotency = _checked_step(idempotency)
        self._commands: dict[str, RegisteredCommand] = {}
        self._definitions: dict[str, _CoreCommandDefinition] = {}
        self._dev_mode = dev_mode
        self._context_defaults = ContextDefaults(clock=clock, random=random)
        self._middleware: list[CommandMiddleware] = list(middleware or [])
        self._max_batch_size = resolve_batch_limit(
            max_batch_size, DEFAULT_MAX_BATCH_SIZE, "max_batch_size"
        )
        self._max_batch_parallelism = resolve_batch_limit(
            max_batch_parallelism, DEFAULT_MAX_BATCH_PARALLELISM, "max_batch_parallelism"
        )
        self._on_command = on_command
        self._on_error = on_error

    def _build_definition(self, registered: RegisteredCommand) -> _CoreCommandDefinition:
        handler = registered.handler

        async def adapted(data: Any, context: Any) -> CommandResult:
            kwargs = dict(data) if isinstance(data, dict) else {}
            if _takes_context(handler):
                kwargs["context"] = context
            return await handler(**kwargs)

        return _CoreCommandDefinition(
            name=registered.name,
            description=registered.description,
            handler=adapted,
            secret=registered.secret,
            idempotency=registered.idempotency,
        )

    async def _validate_kwargs(
        self,
        command: _CoreCommandDefinition,
        input: Any,
        context: Any,
    ) -> tuple[bool, Any]:
        registered = self._commands[command.name]
        if input is not None and not isinstance(input, Mapping):
            return (
                False,
                failure(
                    validation_error(
                        f"Invalid arguments for '{command.name}': input must be an object"
                    )
                ),
            )
        kwargs = dict(input or {})
        if _takes_context(registered.handler):
            if "context" in kwargs:
                return (
                    False,
                    failure(
                        validation_error(
                            f"Invalid arguments for '{command.name}': "
                            "'context' is reserved for the command context"
                        )
                    ),
                )
            bind_kwargs = {**kwargs, "context": context}
        else:
            bind_kwargs = kwargs
        try:
            inspect.signature(registered.handler).bind(**bind_kwargs)
        except TypeError as exc:
            return (
                False,
                failure(validation_error(f"Invalid arguments for '{command.name}': {exc}")),
            )
        except ValueError:
            pass  # no introspectable signature: let the call decide
        return True, kwargs

    def command(
        self,
        name: str,
        description: str = "",
        parameters: list[DirectCommandParameter] | None = None,
        *,
        secret: bool = False,
        idempotency: IdempotencySupport | None = None,
    ) -> Callable:
        """Decorator to register a command.

        Args:
            name: Command name (use dot.notation for namespacing)
            description: What the command does
            parameters: Parameter definitions for validation
            secret: Whether the command takes or returns a secret (also read from a
                ``define_command`` decoration): a journal records it only with ``redact``.
            idempotency: ``"natural"`` or ``"keyed"`` (``spec/idempotency.md``, D1), for the
                retry middleware and the idempotency step.
        """

        def decorator(func: Callable) -> Callable:
            self.register(
                name,
                func,
                description=description,
                parameters=parameters,
                secret=secret,
                idempotency=idempotency,
            )
            return func

        return decorator

    def register(
        self,
        name: str,
        handler: Callable,
        description: str = "",
        parameters: list[DirectCommandParameter] | None = None,
        *,
        secret: bool = False,
        idempotency: IdempotencySupport | None = None,
    ) -> None:
        """Register a command imperatively (``secret`` and ``idempotency`` as for
        :meth:`command`)."""
        registered = RegisteredCommand(
            name=name,
            description=description or handler.__doc__ or "",
            handler=handler,
            parameters=parameters or [],
            secret=declared_secret(name, handler, secret),
            idempotency=validate_idempotency(name, idempotency),
        )
        self._commands[name] = registered
        self._definitions[name] = self._build_definition(registered)

    async def execute(
        self,
        name: str,
        args: dict[str, Any] | None = None,
        context: DirectContext | None = None,
        *,
        output_budget: Any = None,
    ) -> CommandResult:
        """Execute a command by name through the shared core executor."""
        config = CommandExecutionConfig(
            lookup=self._definitions.get,
            list_commands=lambda: list(self._definitions.values()),
            middleware=self._middleware,
            dev_mode=self._dev_mode,
            call_grant=None,
            context_defaults=self._context_defaults,
            logger=logger,
            suggest_tools=False,
            stamp_metadata=False,
            not_found_builder=lambda n, _: failure(not_found_error("Command", n)),
            validate_input=self._validate_kwargs,
            idempotency=self._idempotency,
            on_command=self._on_command,
            on_error=self._on_error,
        )
        return await execute_command(
            name,
            args,
            context,
            config=config,
            output_budget=output_budget,
        )

    async def execute_batch(
        self,
        request: Any,
        context: Any = None,
    ) -> BatchResult[Any]:
        """Execute a batch of commands through this registry's ``execute``."""
        return await _execute_core_batch(
            request,
            self.execute,
            context,
            ExecutorOptions(
                dev_mode=self._dev_mode,
                max_batch_size=self._max_batch_size,
                max_batch_parallelism=self._max_batch_parallelism,
            ),
        )

    def execute_stream(
        self,
        name: str,
        args: dict[str, Any] | None = None,
        options: StreamOptions | None = None,
        context: Any = None,
    ) -> AsyncGenerator[StreamChunk, None]:
        """Execute a command through this registry's ``execute`` and stream its result."""
        timeout = options.timeout if options is not None else None
        return _execute_core_stream(
            name,
            args,
            self.execute,
            context,
            StreamExecutorOptions(dev_mode=self._dev_mode, timeout=timeout),
        )

    def has_command(self, name: str) -> bool:
        """Check if command exists."""
        return name in self._commands

    def list_commands(self) -> list[CommandInfo]:
        """List all registered commands."""
        return [
            CommandInfo(name=cmd.name, description=cmd.description)
            for cmd in self._commands.values()
        ]

    def list_command_names(self) -> list[str]:
        """List command names only."""
        return list(self._commands.keys())

    def get_command(self, name: str) -> DirectCommandDefinition | None:
        """Get command definition for validation."""
        cmd = self._commands.get(name)
        if not cmd:
            return None
        return DirectCommandDefinition(
            name=cmd.name,
            description=cmd.description,
            parameters=cmd.parameters,
        )


def create_registry(
    *,
    dev_mode: bool = False,
    clock: Clock | None = None,
    random: RandomSource | None = None,
) -> SimpleRegistry:
    """Create a new SimpleRegistry instance.

    Args:
        dev_mode: Return a raising handler's exception text instead of
            "An internal error occurred" (see :class:`SimpleRegistry`).
        clock: Clock for handlers that take a ``context``, when the call's
            context has none.
        random: Random source for those handlers, when the call's context has none.

    Example:
        >>> registry = create_registry()
        >>>
        >>> @registry.command(name='ping', description='Health check')
        ... async def ping():
        ...     return success({'status': 'ok'})
    """
    return SimpleRegistry(dev_mode=dev_mode, clock=clock, random=random)
