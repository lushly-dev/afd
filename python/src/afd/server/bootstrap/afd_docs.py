"""``afd-docs`` bootstrap command."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel, Field, ValidationError

from afd.core.approval import approval_mode
from afd.core.commands import CommandContext, CommandDefinition, CommandParameter
from afd.core.result import CommandResult, success
from afd.core.wire import WireModel
from afd.server.auth_view import ListingPredicate, bootstrap_listing
from afd.server.bootstrap.afd_context import BOOTSTRAP_EXPOSE
from afd.server.validation import _input_validation_failure


class AfdDocsInput(BaseModel):
    """Input for ``afd-docs``."""

    command: str | None = Field(default=None, description="Specific command name, or omit for all")


class AfdDocsOutput(WireModel):
    """Output for ``afd-docs``."""

    markdown: str
    command_count: int


def _json_block(value: dict[str, Any]) -> str:
    return f"```json\n{json.dumps(value, indent=2)}\n```"


def _table_cell(value: object) -> str:
    """``value`` as one Markdown table cell.

    A line break would end the row, so it becomes a space, and a ``|`` is escaped. Backslashes
    just before a ``|`` are doubled, or they would undo its escape.
    """
    cell: list[str] = []
    backslashes = 0
    for char in re.sub(r"\r\n|\r|\n", " ", str(value)):
        if char == "|":
            cell.append("\\" * (backslashes + 1))
        backslashes = backslashes + 1 if char == "\\" else 0
        cell.append(char)
    return "".join(cell)


async def _afd_docs_handler(
    input: AfdDocsInput,
    context: CommandContext | None,
    get_commands: Callable[[], list[CommandDefinition]],
    is_command_listed: ListingPredicate | None = None,
) -> CommandResult[AfdDocsOutput]:
    commands, _ = bootstrap_listing(get_commands(), context, is_command_listed)
    if input.command:
        commands = [command for command in commands if command.name == input.command]

    if input.command and not commands:
        return success(
            AfdDocsOutput(markdown="", command_count=0),
            reasoning=f'Command "{input.command}" not found',
            confidence=1.0,
        )

    lines: list[str] = ["# Command Documentation", ""]
    grouped: dict[str, list[CommandDefinition]] = {}
    for command in commands:
        grouped.setdefault(command.category or "General", []).append(command)

    for category in sorted(grouped):
        lines.append(f"## {category}")
        lines.append("")
        for command in sorted(grouped[category], key=lambda item: item.name):
            lines.append(f"### `{command.name}`")
            lines.append("")
            lines.append(command.description)
            lines.append("")

            if command.tags:
                lines.append(f"**Tags:** {', '.join(f'`{tag}`' for tag in command.tags)}")
                lines.append("")

            if command.mutation is not None:
                lines.append(f"**Mutation:** {'Yes' if command.mutation else 'No (read-only)'}")
                lines.append("")

            if command.destructive is not None:
                lines.append(f"**Destructive:** {'Yes' if command.destructive else 'No'}")
                lines.append("")

            if command.confirm_prompt:
                lines.append(f"**Confirmation prompt:** {command.confirm_prompt}")
                lines.append("")

            if command.undoable is not None:
                lines.append(f"**Undoable:** {'Yes' if command.undoable else 'No'}")
                lines.append("")

            approval = approval_mode(command.approval)
            if approval is not None:
                lines.append(f"**Approval:** {approval}")
                lines.append("")

            if command.output_budget is not None:
                lines.append(
                    f"**Output budget:** default {command.output_budget.default_bytes} bytes, "
                    f"max {command.output_budget.max_bytes} bytes"
                )
                lines.append("")

            if command.requires:
                lines.append(f"**Requires:** {', '.join(f'`{name}`' for name in command.requires)}")
                lines.append("")

            if command.contexts:
                lines.append(f"**Contexts:** {', '.join(f'`{name}`' for name in command.contexts)}")
                lines.append("")

            if command.parameters:
                lines.append("**Parameters:**")
                lines.append("")
                lines.append("| Name | Type | Required | Description |")
                lines.append("|------|------|----------|-------------|")
                for parameter in command.parameters:
                    lines.append(
                        f"| {_table_cell(parameter.name)} | {_table_cell(parameter.type)} | "
                        f"{'Yes' if parameter.required else 'No'} | "
                        f"{_table_cell(parameter.description)} |"
                    )
                lines.append("")

            if command.examples:
                lines.append("**Examples:**")
                lines.append("")
                for example in command.examples:
                    lines.append(f"- `{example.title}`")
                    lines.append("")
                    lines.append(
                        _json_block(
                            example.input
                            if isinstance(example.input, dict)
                            else {"value": example.input}
                        )
                    )
                    lines.append("")

            shown_schema = command.advertised_input_schema or command.input_schema
            if shown_schema:
                lines.append("**Input Schema:**")
                lines.append("")
                lines.append(_json_block(shown_schema))
                lines.append("")

            if command.returns:
                lines.append("**Output Schema:**")
                lines.append("")
                lines.append(_json_block(command.returns))
                lines.append("")

            lines.append("---")
            lines.append("")

    markdown = "\n".join(lines)
    reasoning = (
        f'Generated documentation for "{input.command}"'
        if input.command
        else f"Generated documentation for {len(commands)} commands"
    )
    return success(
        AfdDocsOutput(markdown=markdown, command_count=len(commands)),
        reasoning=reasoning,
        confidence=1.0,
    )


def create_afd_docs_command(
    get_commands: Callable[[], list[CommandDefinition]],
    is_command_listed: ListingPredicate | None = None,
) -> CommandDefinition:
    """Create the ``afd-docs`` bootstrap command."""

    async def handler(
        input: Any,
        context: CommandContext | None = None,
    ) -> CommandResult[AfdDocsOutput]:
        try:
            parsed_input = (
                input if isinstance(input, AfdDocsInput) else AfdDocsInput(**(input or {}))
            )
        except ValidationError as exc:
            return _input_validation_failure(AfdDocsInput, input, exc)
        return await _afd_docs_handler(parsed_input, context, get_commands, is_command_listed)

    return CommandDefinition(
        name="afd-docs",
        description="Generate markdown documentation for available commands",
        handler=handler,
        category="bootstrap",
        tags=["bootstrap", "read", "safe"],
        mutation=False,
        version="1.0.0",
        parameters=[
            CommandParameter(
                name="command",
                type="string",
                description="Specific command name, or omit for all",
                required=False,
            )
        ],
        input_schema=AfdDocsInput.model_json_schema(),
        returns=AfdDocsOutput.model_json_schema(mode="serialization"),
        expose=BOOTSTRAP_EXPOSE,
    )
