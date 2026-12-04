"""The MCP tool view of a command: ``tools/list`` entries, annotations and output schemas.

``afd.core.commands`` re-exports every public name here.
"""

from __future__ import annotations

import copy
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from afd.core.approval import approval_mode
from afd.core.output_budget import (
    AFD_OUTPUT_BUDGET_META_KEY,
    validate_output_budget_declaration,
)
from afd.core.schema_registration import starts_resource
from afd.core.single_executor import is_exposed_to

if TYPE_CHECKING:
    from afd.core.commands import CommandDefinition, CommandExample


def is_mcp_exposed(command: CommandDefinition) -> bool:
    """Whether ``command`` is exposed on the ``mcp`` interface."""
    return is_exposed_to(command, "mcp")


def commands_to_mcp_tools(commands: Sequence[CommandDefinition]) -> list[dict[str, Any]]:
    """Convert MCP-exposed commands to MCP tool definitions."""
    return [command_to_mcp_tool(cmd) for cmd in commands if is_mcp_exposed(cmd)]


def command_to_mcp_tool(
    command: CommandDefinition, *, scope_qualifier: str | None = None
) -> dict[str, Any]:
    """Convert a CommandDefinition to MCP tool format.

    This is used by the server module to expose commands as MCP tools.

    Args:
        command: The command definition.
        scope_qualifier: The server's scope qualifier, prefixed to each of ``_meta.scopes``
            (``spec/authorization.md``, M6 "Tool metadata"); none leaves them bare.

    Returns:
        A dict in MCP tool format with name, description, and inputSchema.

    Example:
        >>> tool = command_to_mcp_tool(my_command)
        >>> tool["name"]
        'my-command'
    """
    if command.advertised_input_schema is not None:
        input_schema = copy.deepcopy(command.advertised_input_schema)
    elif command.input_schema is not None:
        input_schema = copy.deepcopy(command.input_schema)
    else:
        properties: dict[str, dict[str, Any]] = {}
        required: list[str] = []

        for param in command.parameters:
            prop: dict[str, Any] = dict(param.schema or {})
            prop.setdefault("type", param.type)
            prop.setdefault("description", param.description)
            if param.default is not None and "default" not in prop:
                prop["default"] = param.default
            if param.enum is not None and "enum" not in prop:
                prop["enum"] = param.enum
            properties[param.name] = prop

            if param.required:
                required.append(param.name)

        input_schema = {
            "type": "object",
            "properties": properties,
            "required": required,
        }

    tool: dict[str, Any] = {"name": command.name}
    # Display label only (spec/command-metadata.md, "Tool titles"); none when unset.
    if command.title is not None:
        tool["title"] = command.title
    tool["description"] = command.description
    tool["inputSchema"] = input_schema
    annotations = command_tool_annotations(command)
    if annotations:
        tool["annotations"] = annotations

    # Extra tool _meta entries (spec/mcp-resources.md, T1) go before the server's own fields so
    # they can never replace one; the key rule already forbids reserved and unprefixed keys.
    meta: dict[str, Any] = (
        {key: copy.deepcopy(val) for key, val in command.tool_meta.items()}
        if command.tool_meta
        else {}
    )
    # spec/command-metadata.md: tools/list _meta leads with the category, as TypeScript's does.
    if command.category is not None:
        meta["category"] = command.category
    if command.mutation is not None:
        meta["mutation"] = command.mutation
    if command.idempotency is not None:
        meta["idempotency"] = command.idempotency
    # Planning signals only: title and confirm_prompt are display text and stay out of _meta.
    if command.destructive is not None:
        meta["destructive"] = command.destructive
    if command.undoable is not None:
        meta["undoable"] = command.undoable
    approval = approval_mode(command.approval)
    if approval is not None:
        meta["approval"] = approval
    if command.confirmation_mode is not None:
        meta["confirmationMode"] = command.confirmation_mode
    if command.requires:
        meta["requires"] = list(command.requires)
    if command.examples:
        meta["examples"] = serialize_command_examples(command.examples)
    if command.returns:
        meta["outputSchema"] = command.returns
    if command.contexts:
        meta["contexts"] = list(command.contexts)
    if command.scopes:
        # Published scopes (spec/authorization.md, M6 "Tool metadata"): qualified when the
        # server configures a scope qualifier, so a client requests exactly what is listed.
        meta["scopes"] = qualified_scopes(command.scopes, scope_qualifier)
    if command.task is not None:
        meta["task"] = command.task
    if command.output_budget is not None:
        budget = validate_output_budget_declaration(command.name, command.output_budget)
        if budget is not None:
            meta[AFD_OUTPUT_BUDGET_META_KEY] = budget.to_wire_dict()

    if meta:
        tool["_meta"] = meta

    return tool


def qualified_scopes(scopes: Sequence[str], scope_qualifier: str | None) -> list[str]:
    """A command's declared ``scopes`` as tool metadata names them (``spec/authorization.md``,
    M6 "Tool metadata"): each prefixed with ``scope_qualifier`` when one is configured, in order.
    The declaration itself, and every scope decision, stays bare."""
    prefix = scope_qualifier or ""
    return [f"{prefix}{scope}" for scope in scopes]


def command_tool_annotations(command: CommandDefinition) -> dict[str, bool] | None:
    """MCP tool annotations for a command (``spec/command-metadata.md``, "Annotations").

    Only what the command declares is reported: ``mutation=False`` gives
    ``readOnlyHint: True``; ``mutation=True`` gives ``readOnlyHint: False`` and
    ``destructiveHint`` from ``destructive`` (``False`` when unset); an unset
    ``mutation`` (``None``) gives neither. ``idempotency="natural"`` adds
    ``idempotentHint: True`` (``spec/idempotency.md``, D2); no other value, and
    no default, reports it.
    """
    annotations: dict[str, bool] = {}
    if command.mutation is False:
        annotations["readOnlyHint"] = True
    elif command.mutation is True:
        annotations["readOnlyHint"] = False
        annotations["destructiveHint"] = bool(command.destructive)
    if command.idempotency == "natural":
        annotations["idempotentHint"] = True
    return annotations or None


# Keywords of the schema subset (spec/validation.md) whose value is a schema, an array of
# schemas, or a map from names to schemas.
_SCHEMA_KEYWORDS = frozenset(
    {
        "items",
        "additionalProperties",
        "not",
        "if",
        "then",
        "else",
        "contains",
        "propertyNames",
        "additionalItems",
        "unevaluatedItems",
        "unevaluatedProperties",
    }
)
_SCHEMA_LIST_KEYWORDS = frozenset({"allOf", "anyOf", "oneOf", "prefixItems", "items"})
# `dependencies` (draft-07) maps a name to a schema or to a list of property names; only a
# schema is walked.
_SCHEMA_MAP_KEYWORDS = frozenset(
    {"properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"}
)


def _retarget_root(schema: Any, target: str, root: bool = True) -> Any:
    """A copy of ``schema`` in which every ``"$ref": "#"`` naming its root, outside any nested
    schema resource, names ``target``. Values and annotations (``const``, ``enum``,
    ``default``, ``examples``) are left as they are."""
    if not isinstance(schema, dict) or (not root and starts_resource(schema)):
        return schema
    out: dict[str, Any] = {}
    for key, value in schema.items():
        if key == "$ref" and value == "#":
            out[key] = target
        elif key in _SCHEMA_LIST_KEYWORDS and isinstance(value, list):
            out[key] = [_retarget_root(item, target, False) for item in value]
        elif key in _SCHEMA_KEYWORDS:
            out[key] = _retarget_root(value, target, False)
        elif key in _SCHEMA_MAP_KEYWORDS and isinstance(value, dict):
            out[key] = {name: _retarget_root(item, target, False) for name, item in value.items()}
        else:
            out[key] = value
    return out


def command_result_output_schema(data_schema: dict[str, Any]) -> dict[str, Any]:
    """The MCP ``outputSchema`` of a command tool: the CommandResult envelope, with
    ``data`` typed by ``data_schema`` (``spec/command-metadata.md``, "Structured results").

    When ``data`` starts a schema resource (a string ``$id`` that is not a bare fragment, the
    validators' test), its local references resolve against it, so its definitions stay
    inside it. Otherwise its definitions move to the envelope, and a ``"$ref": "#"`` that
    named ``data`` becomes ``"#/properties/data"``, since ``#`` now names the envelope. The
    wire format omits a model field set to ``None``, so a property that accepts ``null`` is
    not listed as required."""
    data = _optional_nullable_properties(data_schema)
    data.pop("$schema", None)
    resource = starts_resource(data)
    if not resource:
        data = _retarget_root(data, "#/properties/data")
    envelope: dict[str, Any] = {
        "type": "object",
        "properties": {
            "success": {"type": "boolean"},
            "data": data,
            "error": {
                "type": "object",
                "properties": {
                    "code": {"type": "string"},
                    "message": {"type": "string"},
                    "suggestion": {"type": "string"},
                    "retryable": {"type": "boolean"},
                },
                "required": ["code", "message"],
            },
            "metadata": {"type": "object"},
        },
        "required": ["success"],
    }
    if not resource:
        for key in ("$defs", "definitions"):
            if key in data:
                envelope[key] = data.pop(key)
    return envelope


def _local_pointer(root: dict[str, Any], ref: str) -> Any:
    """The value a local JSON Pointer reference (``#`` or ``#/...``) names, or None."""
    if ref == "#":
        return root
    if not ref.startswith("#/"):
        return None
    target: Any = root
    for token in ref[2:].split("/"):
        token = token.replace("~1", "/").replace("~0", "~")
        if isinstance(target, dict) and token in target:
            target = target[token]
        elif (
            isinstance(target, list)
            and token.isascii()
            and token.isdigit()
            and int(token) < len(target)
        ):
            target = target[int(token)]
        else:
            return None
    return target


def _accepts_null(schema: Any, root: dict[str, Any], seen: frozenset[int] = frozenset()) -> bool:
    """Whether ``schema`` admits ``null``: a ``null`` type, enum value or const, a schema
    that constrains nothing (``{}``, as for ``Any``), a nullable ``anyOf``/``oneOf`` branch,
    or a local ``$ref`` to one of those."""
    if schema is True:
        return True
    if not isinstance(schema, dict):
        return False
    # A local `$ref` resolves against the nearest schema resource (spec/validation.md).
    if starts_resource(schema):
        root = schema
    ref = schema.get("$ref")
    if isinstance(ref, str):
        # Output schemas are not checked against the `$ref` subset, so any local pointer is
        # followed, its tokens decoded (`~1` is "/", `~0` is "~").
        target: Any = _local_pointer(root, ref)
        # Visited by target, since the same reference text names a target in each resource.
        if (
            target is not None
            and id(target) not in seen
            and _accepts_null(target, root, seen | {id(target)})
        ):
            return True
    kind = schema.get("type")
    if kind == "null" or (isinstance(kind, list) and "null" in kind):
        return True
    if None in (schema.get("enum") or []) or ("const" in schema and schema["const"] is None):
        return True
    branches = [*(schema.get("anyOf") or []), *(schema.get("oneOf") or [])]
    if any(_accepts_null(branch, root, seen) for branch in branches):
        return True
    constraining = {"type", "enum", "const", "$ref", "anyOf", "oneOf", "allOf", "not"}
    return not constraining & schema.keys()


def _optional_nullable_properties(node: Any, root: dict[str, Any] | None = None) -> Any:
    """A copy of a schema whose objects no longer require a property that accepts ``null``.

    Only schema positions are walked: a value (``const``, ``enum``, ``default``, ``examples``)
    is data, left as it is."""
    if not isinstance(node, dict):
        return node
    if root is None or starts_resource(node):
        root = node
    out: dict[str, Any] = {}
    for key, value in node.items():
        if key in _SCHEMA_LIST_KEYWORDS and isinstance(value, list):
            out[key] = [_optional_nullable_properties(item, root) for item in value]
        elif key in _SCHEMA_KEYWORDS:
            out[key] = _optional_nullable_properties(value, root)
        elif key in _SCHEMA_MAP_KEYWORDS and isinstance(value, dict):
            out[key] = {
                name: _optional_nullable_properties(item, root) for name, item in value.items()
            }
        else:
            out[key] = value
    properties, required = node.get("properties"), node.get("required")
    if isinstance(properties, dict) and isinstance(required, list):
        out["required"] = [
            name for name in required if not _accepts_null(properties.get(name), root)
        ]
        if not out["required"]:
            del out["required"]
    return out


def serialize_command_examples(examples: list[CommandExample]) -> list[dict[str, Any]]:
    """Convert normalized examples to JSON-serializable dictionaries."""
    return [
        {
            **({"title": example.title} if example.title else {}),
            **({"description": example.description} if example.description else {}),
            "input": example.input,
        }
        for example in examples
    ]
