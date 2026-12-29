"""Reusable server settings for the single-command executor."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from afd.core.actor import ContextDefaults
from afd.core.single_executor import CommandExecutionConfig

if TYPE_CHECKING:
    from afd.server.factory import MCPServer


def execution_config(server: MCPServer, check_before_request: bool) -> CommandExecutionConfig:
    # Keep the live middleware list (including in-place edits). Compare hooks by
    # identity so callable objects need neither hashing nor user-defined equality.
    cached = server._execution_configs.get(check_before_request)
    if (
        cached is not None
        and cached.middleware is server._middleware
        and cached.dev_mode is server.config.dev_mode
        and cached.call_grant is server.config.call_grant
        and cached.context_defaults is not None
        and cached.context_defaults.clock is server.config.clock
        and cached.context_defaults.random is server.config.random
        and cached.default_timeout_ms is server._default_timeout_ms
        and cached.idempotency is server._idempotency
        and cached.on_command is server.config.on_command
        and cached.on_error is server.config.on_error
    ):
        return cached
    config = CommandExecutionConfig(
        lookup=server._find_command,
        lookup_apps=server._registry.get,
        list_commands=lambda: list(server._get_command_index().values()),
        middleware=server._middleware,
        dev_mode=server.config.dev_mode,
        call_grant=server.config.call_grant,
        context_defaults=ContextDefaults(clock=server.config.clock, random=server.config.random),
        default_timeout_ms=server._default_timeout_ms,
        logger=logging.getLogger("afd.server"),
        stamp_metadata=True,
        context_scope=server._context_scope_for_execution,
        before_request=server._check_before_request if check_before_request else None,
        active_context_getter=lambda _ctx: server._context_state.get_active(),
        is_hidden=server._is_hidden_for_execution,
        is_shown=server._is_shown_for_execution,
        validate_input=server._validate_for_execution,
        post_validate=server._post_validate_for_execution,
        admission_scope=server._admission_scope_for_execution,
        check_admission=server._check_admission_for_execution,
        invoke_handler=server._invoke_handler_for_execution,
        after_execute=server._refresh_dynamic_tools,
        idempotency=server._idempotency,
        on_command=server.config.on_command,
        on_error=server.config.on_error,
    )
    server._execution_configs[check_before_request] = config
    return config
