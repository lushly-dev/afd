"""Validate server command inputs and translate validator failures."""

import logging
from typing import Any

from pydantic import ValidationError as PydanticValidationError

from afd.core.commands import CommandDefinition
from afd.core.result import error
from afd.core.schema_validation import SchemaValidationError
from afd.core.single_executor import report_error_sync
from afd.server.config import ServerConfig
from afd.server.decorators import get_command_metadata, validate_command_input
from afd.server.validation import _input_validation_failure

logger = logging.getLogger("afd.server")


def check_command_input(
    command: CommandDefinition, input: Any, config: ServerConfig, max_issues: int
) -> tuple[bool, Any]:
    metadata = get_command_metadata(command.handler)
    input_schema = metadata.input_schema if metadata is not None else command.input_schema
    try:
        data = validate_command_input(input_schema, input, max_issues=max_issues)
    except (PydanticValidationError, SchemaValidationError) as exc:
        if input_schema is None:
            raise
        return (
            False,
            _input_validation_failure(
                input_schema,
                {} if input is None else input,
                exc,
                max_issues=max_issues,
            ),
        )
    except Exception as exc:
        # A validator that raises something other than ValueError or
        # AssertionError: the input is still what failed, as in TypeScript.
        logger.error("Input validation for '%s' raised", command.name, exc_info=exc)
        report_error_sync(config.on_error, exc)
        return (
            False,
            error(
                "VALIDATION_ERROR",
                "Input validation failed",
                suggestion=(
                    f"Input validation threw: {exc}"
                    if config.dev_mode
                    else f"Check the input against the input schema of '{command.name}' "
                    "(afd-detail returns it) and retry"
                ),
            ),
        )
    return True, data
