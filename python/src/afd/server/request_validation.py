"""Detect changes to the declarations checked before each server request."""

from typing import Any

from afd.core.commands import CommandDefinition


class _ValidatedCommand:
    """Inputs to request validation, captured after normalization."""

    def __init__(self, command: CommandDefinition) -> None:
        self.command = command
        self.name = command.name
        self.confirmation_mode = command.confirmation_mode
        self.task = command.task
        self.confirm_prompt = command.confirm_prompt
        self.approval = command.approval
        self.output_budget = budget = command.output_budget
        self.default_bytes = budget.default_bytes if budget is not None else None
        self.max_bytes = budget.max_bytes if budget is not None else None
        self.scopes = command.scopes.copy()


class RequestValidation:
    """The last successful check of a server's public, mutable registry."""

    def __init__(self, commands: list[CommandDefinition], options: tuple[Any, ...]) -> None:
        self._commands = [_ValidatedCommand(command) for command in commands]
        self._options = options

    def matches(self, commands: list[CommandDefinition], options: tuple[Any, ...]) -> bool:
        if options != self._options or len(commands) != len(self._commands):
            return False
        # Compare replacements by identity and mutable scopes by value. Keep
        # budget fields separately so even an in-place change from 1 to True fails.
        for command, saved in zip(commands, self._commands, strict=True):
            if (
                command is not saved.command
                or command.name is not saved.name
                or command.confirmation_mode is not saved.confirmation_mode
                or command.task is not saved.task
                or command.confirm_prompt is not saved.confirm_prompt
                or command.approval is not saved.approval
                or command.output_budget is not saved.output_budget
                or (
                    command.output_budget is not None
                    and (
                        command.output_budget.default_bytes is not saved.default_bytes
                        or command.output_budget.max_bytes is not saved.max_bytes
                    )
                )
                or command.scopes != saved.scopes
            ):
                return False
        return True
