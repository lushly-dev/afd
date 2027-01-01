"""``afd-schema`` bootstrap command."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Callable
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError

from afd.core.commands import CommandContext, CommandDefinition, CommandParameter
from afd.core.result import CommandResult, success
from afd.core.wire import WireModel
from afd.server.auth_view import ListingPredicate, bootstrap_listing
from afd.server.bootstrap.afd_context import BOOTSTRAP_EXPOSE
from afd.server.validation import _input_validation_failure


class AfdSchemaInput(BaseModel):
    """Input for ``afd-schema``."""

    format: Literal["json", "typescript"] = Field(
        default="json",
        description='Output format: "json" or "typescript"',
    )


class SchemaInfo(WireModel):
    """Schema information for one command."""

    name: str
    description: str
    input_schema: dict[str, Any]
    output_schema: dict[str, Any] | None = None
    typescript: str | None = None


class AfdSchemaOutput(WireModel):
    """Output for ``afd-schema``."""

    schemas: list[SchemaInfo]
    count: int
    format: Literal["json", "typescript"]


def _build_schema_from_parameters(parameters: list[CommandParameter]) -> dict[str, Any]:
    properties: dict[str, dict[str, Any]] = {}
    required: list[str] = []
    for parameter in parameters:
        prop = dict(parameter.schema or {})
        prop.setdefault("type", parameter.type)
        if parameter.schema is None and parameter.type == "object":
            prop["additionalProperties"] = True
        if parameter.description:
            prop.setdefault("description", parameter.description)
        if parameter.default is not None:
            prop.setdefault("default", parameter.default)
        if parameter.enum is not None:
            prop.setdefault("enum", parameter.enum)
        properties[parameter.name] = prop
        if parameter.required:
            required.append(parameter.name)

    return {
        "type": "object",
        "properties": properties,
        "required": required,
    }


_MAX_DEPTH = 32
_IDENTIFIER = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")


def _schema_list(value: Any) -> list[dict[str, Any] | bool] | None:
    if not isinstance(value, list) or not value:
        return None
    items = [item for item in value if isinstance(item, (dict, bool))]
    return items or None


def _literal(value: Any) -> str:
    if isinstance(value, float) and not math.isfinite(value):
        return "null"
    try:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError):
        return "unknown"


def _comment(description: Any, indent: str) -> str:
    if not isinstance(description, str) or not description:
        return ""
    sanitized = re.sub(r"\s*\n\s*", " ", description.replace("*/", r"*\/"))
    return f"{indent}/** {sanitized} */\n"


def _has_top_level_operator(type_expr: str) -> bool:
    """Whether a type expression has a ``|`` or ``&`` outside brackets and string literals."""
    depth = 0
    in_string = False
    i = 0
    length = len(type_expr)
    while i < length:
        char = type_expr[i]
        if in_string:
            if char == "\\":
                i += 2
                continue
            if char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "{(<[":
            depth += 1
        elif char in "})>]":
            depth -= 1
        elif depth == 0 and char in "|&":
            return True
        i += 1
    return False


def _union(members: list[str], separator: Literal[" | ", " & "]) -> str:
    unique = list(dict.fromkeys(members))
    if not unique:
        return "unknown"
    if len(unique) == 1:
        return unique[0]
    return separator.join(
        f"({member})" if _has_top_level_operator(member) else member for member in unique
    )


def _object_type(schema: dict[str, Any], indent: str, depth: int) -> str:
    raw_properties = schema.get("properties")
    properties = raw_properties if isinstance(raw_properties, dict) else {}
    raw_required = schema.get("required")
    required = (
        {item for item in raw_required if isinstance(item, str)}
        if isinstance(raw_required, list)
        else set()
    )
    inner = f"{indent}\t"
    lines: list[str] = []
    property_types: list[str] = []
    has_optional_property = False
    for key, value in properties.items():
        key_str = str(key)
        name = (
            key_str if _IDENTIFIER.fullmatch(key_str) else json.dumps(key_str, ensure_ascii=False)
        )
        optional = "" if key_str in required else "?"
        if optional:
            has_optional_property = True
        description = value.get("description") if isinstance(value, dict) else None
        prop_type = _schema_to_typescript(value, inner, depth + 1)
        property_types.append(prop_type)
        lines.append(f"{_comment(description, inner)}{inner}{name}{optional}: {prop_type};")

    extra = schema.get("additionalProperties")
    if isinstance(extra, dict):
        extra_type = _schema_to_typescript(extra, inner, depth + 1)
        if property_types and extra_type != "unknown":
            members = [extra_type, *property_types]
            if has_optional_property:
                members.append("undefined")
            index_type = _union(members, " | ")
            note = (
                _comment(
                    f"Extra keys have type {extra_type}; the index signature also covers the named fields.",
                    inner,
                )
                if index_type != extra_type
                else ""
            )
            lines.append(f"{note}{inner}[key: string]: {index_type};")
        else:
            lines.append(f"{inner}[key: string]: {extra_type};")
    elif extra is True:
        lines.append(f"{inner}[key: string]: unknown;")

    if not lines:
        return "Record<string, never>"
    body = "\n".join(lines)
    return f"{{\n{body}\n{indent}}}"


def _type_keyword(schema_type: Any, schema: dict[str, Any], indent: str, depth: int) -> str:
    if schema_type in ("string", "number", "boolean", "null"):
        return str(schema_type)
    if schema_type == "integer":
        return "number"
    if schema_type == "array":
        items = schema.get("items")
        if isinstance(items, (dict, bool)):
            return f"Array<{_schema_to_typescript(items, indent, depth + 1)}>"
        return "unknown[]"
    if schema_type == "object":
        return _object_type(schema, indent, depth)
    return "unknown"


def _schema_to_typescript(
    schema: dict[str, Any] | bool | None, indent: str = "", depth: int = 0
) -> str:
    if depth > _MAX_DEPTH:
        return "unknown"
    if schema is False:
        return "never"
    if schema is True or not isinstance(schema, dict):
        return "unknown"

    if "const" in schema:
        return _literal(schema["const"])

    enum_values = schema.get("enum")
    if isinstance(enum_values, list) and len(enum_values) > 0:
        return _union([_literal(value) for value in enum_values], " | ")

    alternatives = _schema_list(schema.get("anyOf")) or _schema_list(schema.get("oneOf"))
    if alternatives is not None:
        return _union(
            [_schema_to_typescript(item, indent, depth + 1) for item in alternatives],
            " | ",
        )

    parts = _schema_list(schema.get("allOf"))
    if parts is not None:
        return _union(
            [_schema_to_typescript(item, indent, depth + 1) for item in parts],
            " & ",
        )

    schema_type = schema.get("type")
    if isinstance(schema_type, list) and len(schema_type) > 0:
        return _union(
            [_type_keyword(item, schema, indent, depth) for item in schema_type],
            " | ",
        )

    if schema_type is None and isinstance(schema.get("properties"), dict):
        return _object_type(schema, indent, depth)

    return _type_keyword(schema_type, schema, indent, depth)


def _command_type_name(command_name: str) -> str:
    parts = [part for part in re.split(r"[^A-Za-z0-9]+", command_name) if part]
    pascal = "".join(part[0].upper() + part[1:] for part in parts)
    base = pascal if pascal else "Command"
    return f"_{base}" if base[0].isdigit() else base


def _render_named_typescript_type(name: str, schema: dict[str, Any] | None) -> str:
    rendered = _schema_to_typescript(schema)
    if (
        isinstance(schema, dict)
        and schema.get("type") == "object"
        and not any(key in schema for key in ("const", "enum", "oneOf", "anyOf", "allOf"))
        and rendered.startswith("{")
    ):
        return f"export interface {name} {rendered}"
    return f"export type {name} = {rendered};"


def _render_typescript(
    command: CommandDefinition,
    input_schema: dict[str, Any],
    output_schema: dict[str, Any] | None,
    type_names: tuple[str, str] | None = None,
) -> str:
    if type_names is None:
        base_name = _command_type_name(command.name)
        input_name, output_name = f"{base_name}Input", f"{base_name}Output"
    else:
        input_name, output_name = type_names
    return "\n".join(
        [
            _render_named_typescript_type(input_name, input_schema),
            _render_named_typescript_type(output_name, output_schema),
        ]
    )


async def _afd_schema_handler(
    input: AfdSchemaInput,
    context: CommandContext | None,
    get_commands: Callable[[], list[CommandDefinition]],
    get_json_schema: Callable[[CommandDefinition], dict[str, Any]] | None = None,
    is_command_listed: ListingPredicate | None = None,
) -> CommandResult[AfdSchemaOutput]:
    commands, _ = bootstrap_listing(get_commands(), context, is_command_listed)
    schemas: list[SchemaInfo] = []
    used_type_names: set[str] = set()

    for command in commands:
        input_schema = (
            get_json_schema(command)
            if get_json_schema is not None
            else command.advertised_input_schema
            or command.input_schema
            or _build_schema_from_parameters(command.parameters)
        )
        output_schema = command.returns
        typescript = None
        if input.format == "typescript":
            base_name = _command_type_name(command.name)
            input_name = f"{base_name}Input"
            output_name = f"{base_name}Output"
            suffix = 2
            while input_name in used_type_names or output_name in used_type_names:
                input_name = f"{base_name}Input{suffix}"
                output_name = f"{base_name}Output{suffix}"
                suffix += 1
            used_type_names.add(input_name)
            used_type_names.add(output_name)
            typescript = _render_typescript(
                command, input_schema, output_schema, (input_name, output_name)
            )

        schemas.append(
            SchemaInfo(
                name=command.name,
                description=command.description,
                input_schema=input_schema,
                output_schema=output_schema,
                typescript=typescript,
            )
        )

    return success(
        AfdSchemaOutput(schemas=schemas, count=len(schemas), format=input.format),
        reasoning=f"Exported {len(schemas)} command schemas in {input.format} format",
        confidence=1.0,
    )


def create_afd_schema_command(
    get_commands: Callable[[], list[CommandDefinition]],
    get_json_schema: Callable[[CommandDefinition], dict[str, Any]] | None = None,
    is_command_listed: ListingPredicate | None = None,
) -> CommandDefinition:
    """Create the ``afd-schema`` bootstrap command."""

    async def handler(
        input: Any,
        context: CommandContext | None = None,
    ) -> CommandResult[AfdSchemaOutput]:
        try:
            parsed_input = (
                input if isinstance(input, AfdSchemaInput) else AfdSchemaInput(**(input or {}))
            )
        except ValidationError as exc:
            return _input_validation_failure(AfdSchemaInput, input, exc)
        return await _afd_schema_handler(
            parsed_input, context, get_commands, get_json_schema, is_command_listed
        )

    return CommandDefinition(
        name="afd-schema",
        description="Export input and output schemas for available commands",
        handler=handler,
        category="bootstrap",
        tags=["bootstrap", "read", "safe"],
        mutation=False,
        version="1.0.0",
        parameters=[
            CommandParameter(
                name="format",
                type="string",
                description='Output format: "json" or "typescript"',
                required=False,
                enum=["json", "typescript"],
            )
        ],
        input_schema=AfdSchemaInput.model_json_schema(),
        returns=AfdSchemaOutput.model_json_schema(mode="serialization"),
        expose=BOOTSTRAP_EXPOSE,
    )
