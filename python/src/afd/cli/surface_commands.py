"""The commands ``afd validate --surface`` evaluates.

They are read from a remote server's tool listing whatever its tool strategy:

- individual: one tool per command;
- grouped: one tool per group; TypeScript servers list each command in the
  tool's ``_meta.actions``, other servers only advertise ``action``/``params``,
  so their commands are listed with afd-discover and afd-detail;
- lazy: no command tools, so commands are listed with afd-discover and afd-detail.

Tools and commands that AFD servers provide themselves (afd-call, afd-batch,
afd-help, afd-context-list, ...) are skipped: they are not the application's
surface, and findings about them tell the user nothing they can fix.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from afd.core.builtin_names import is_afd_builtin_name
from afd.transports.base import ToolInfo, Transport

DISCOVER_PAGE_SIZE = 200
"""Page size for afd-discover (its maximum)."""

DETAIL_BATCH_SIZE = 10
"""Most commands afd-detail describes per call."""

MAX_DISCOVER_PAGES = 50
"""Stop paging afd-discover after this many pages."""


def _tool_to_command(tool: ToolInfo) -> dict[str, Any]:
    meta = tool.meta or {}
    return {
        "name": tool.name,
        "description": tool.description or "",
        "category": meta.get("category"),
        "jsonSchema": tool.input_schema or {"type": "object", "properties": {}},
        "outputJsonSchema": meta.get("outputSchema"),
        "requires": meta.get("requires"),
        "contexts": meta.get("contexts"),
        "mutation": meta.get("mutation"),
        "idempotency": meta.get("idempotency"),
    }


def _action_to_command(action: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": action["command"],
        "description": action.get("description") or "",
        "category": action.get("category"),
        "jsonSchema": action.get("inputSchema"),
        "outputJsonSchema": action.get("outputSchema"),
        "requires": action.get("requires"),
        "contexts": action.get("contexts"),
        "mutation": action.get("mutation"),
        "idempotency": action.get("idempotency"),
    }


def _grouped_actions(tool: ToolInfo) -> list[dict[str, Any]] | None:
    """The well-formed ``_meta.actions`` entries of a grouped tool, or None."""
    actions = (tool.meta or {}).get("actions")
    if not isinstance(actions, list):
        return None
    return [
        action
        for action in actions
        if isinstance(action, dict) and isinstance(action.get("command"), str) and action["command"]
    ]


def approval_policy_warnings(tool: ToolInfo) -> list[dict[str, str]]:
    """A ``MISSING_APPROVAL_POLICY`` warning for each command in the listing that is
    ``mutation: true`` or ``destructive: true`` but declares no ``_meta.approval`` policy.
    For a grouped tool, each ``_meta.actions`` entry is a command of its own."""
    meta = tool.meta if isinstance(tool.meta, Mapping) else {}
    entries: list[tuple[str, Mapping[str, Any]]] = [("_meta", meta)]
    actions = meta.get("actions")
    if isinstance(actions, list):
        entries.extend(
            (f"_meta.actions[{index}]", action)
            for index, action in enumerate(actions)
            if isinstance(action, Mapping)
        )
    return [
        {
            "path": f"{path}.approval",
            "message": (
                f"{'Destructive' if meta.get('destructive') is True else 'Mutating'} command "
                "declares no approval policy; set approval: 'required' or 'not-required' "
                "(or a function) on its definition"
            ),
            "code": "MISSING_APPROVAL_POLICY",
        }
        for path, meta in entries
        if (meta.get("mutation") is True or meta.get("destructive") is True)
        and meta.get("approval") is None
    ]


def is_opaque_grouped_tool(tool: ToolInfo) -> bool:
    """Whether a tool looks grouped (``action`` enum plus ``params``) but lists no actions."""
    if _grouped_actions(tool) is not None:
        return False
    schema = tool.input_schema or {}
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return False
    action = properties.get("action")
    required = schema.get("required")
    return (
        isinstance(action, dict)
        and isinstance(action.get("enum"), list)
        and isinstance(properties.get("params"), dict)
        and isinstance(required, list)
        and "action" in required
    )


def commands_from_tools(tools: list[ToolInfo]) -> list[dict[str, Any]]:
    """Surface commands from a tool listing alone.

    Built-in AFD tools are skipped and grouped tools are replaced by one command
    per ``_meta.actions`` entry (built-in actions skipped).
    """
    commands: list[dict[str, Any]] = []
    for tool in tools:
        if is_afd_builtin_name(tool.name):
            continue
        actions = _grouped_actions(tool)
        if actions is None:
            commands.append(_tool_to_command(tool))
            continue
        commands.extend(
            _action_to_command(action)
            for action in actions
            if not is_afd_builtin_name(action["command"])
        )
    return commands


async def collect_surface_commands(
    transport: Transport, tools: list[ToolInfo]
) -> tuple[list[dict[str, Any]], list[str]]:
    """Collect the commands to validate, and warnings about anything left out.

    afd-discover and afd-detail are called only when the listing does not carry
    the commands: a lazy server (only built-in tools, including afd-discover), or
    grouped tools that do not list their actions. If discovery fails, those
    tools are validated as they are and a warning says why.
    """
    commands = commands_from_tools(tools)
    opaque = {
        tool.name
        for tool in tools
        if not is_afd_builtin_name(tool.name) and is_opaque_grouped_tool(tool)
    }
    lazy = not commands and any(tool.name == "afd-discover" for tool in tools)
    if not lazy and not opaque:
        return commands, []

    try:
        discovered = await _discover_commands(transport)
    except Exception as exc:  # noqa: BLE001 - non-auth failures fall back to the listing
        from afd.cli.credentials import redact_urls_in_text
        from afd.transports.base import HttpStatusError

        if isinstance(exc, HttpStatusError) and exc.status in (401, 403):
            raise
        safe_exc = redact_urls_in_text(str(exc))
        if lazy:
            return commands, [
                f"Could not list commands with afd-discover ({safe_exc}); no commands were validated."
            ]
        names = ", ".join(sorted(opaque))
        return commands, [
            f"Could not list the commands of grouped tools {names} with afd-discover ({safe_exc}); "
            "they were validated as tools."
        ]

    # A tool that only looks grouped may be a real command; discovery then lists it again.
    listed = [command for command in commands if command["name"] not in opaque]
    known = {command["name"] for command in listed}
    return listed + [command for command in discovered if command["name"] not in known], []


def _payload(result: Any, tool_name: str) -> Any:
    """The ``data`` of a CommandResult-shaped response; raise when it failed."""
    if isinstance(result, dict):
        if result.get("success") is False:
            error = result.get("error")
            message = error.get("message") if isinstance(error, dict) else None
            raise RuntimeError(f"{tool_name} failed: {message or 'unknown error'}")
        return result.get("data", result)
    return result


async def _discover_commands(transport: Transport) -> list[dict[str, Any]]:
    """List every command with afd-discover, then describe each with afd-detail."""
    names: list[str] = []
    offset = 0
    for _ in range(MAX_DISCOVER_PAGES):
        data = _payload(
            await transport.call_tool(
                "afd-discover", {"limit": DISCOVER_PAGE_SIZE, "offset": offset}
            ),
            "afd-discover",
        )
        entries = data.get("commands") if isinstance(data, dict) else None
        if not isinstance(entries, list):
            raise RuntimeError("afd-discover returned no commands list")
        names.extend(
            entry["name"]
            for entry in entries
            if isinstance(entry, dict) and isinstance(entry.get("name"), str)
        )
        if data.get("hasMore") is not True or not entries:
            break
        offset += len(entries)

    wanted = [name for name in dict.fromkeys(names) if not is_afd_builtin_name(name)]
    commands: list[dict[str, Any]] = []
    for start in range(0, len(wanted), DETAIL_BATCH_SIZE):
        batch = wanted[start : start + DETAIL_BATCH_SIZE]
        details = _payload(
            await transport.call_tool(
                "afd-detail", {"command": batch, "includeOutputSchema": False}
            ),
            "afd-detail",
        )
        if not isinstance(details, list):
            raise RuntimeError("afd-detail returned no command list")
        for entry in details:
            if not isinstance(entry, dict) or entry.get("found") is not True:
                continue
            if not isinstance(entry.get("name"), str):
                continue
            commands.append(
                {
                    "name": entry["name"],
                    "description": entry.get("description") or "",
                    "category": entry.get("category"),
                    "jsonSchema": entry.get("inputSchema"),
                    "outputJsonSchema": entry.get("outputSchema"),
                    "hasOutputSchema": isinstance(entry.get("outputSchemaOmitted"), dict)
                    or isinstance(entry.get("outputSchema"), dict),
                    "requires": entry.get("requires"),
                    "contexts": entry.get("contexts"),
                    "mutation": entry.get("mutation"),
                    "idempotency": entry.get("idempotency"),
                }
            )
    return commands


async def load_surface_commands(
    transport: Transport,
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """Load the commands to validate, configured contexts, and warnings.

    Uses the bootstrap tools (afd-help, afd-schema) when they are listed, else the
    tool listing (grouped tools expanded, lazy servers enumerated with
    afd-discover). AFD's built-in tools are skipped either way.
    """
    tools = await transport.list_tools()
    tool_names = {tool.name for tool in tools}
    configured_contexts: list[str] = []

    if "afd-context-list" in tool_names:
        try:
            context_result = await transport.call_tool("afd-context-list", {})
            context_payload = (
                context_result.get("data", context_result)
                if isinstance(context_result, dict)
                else {}
            )
            configured_contexts = [
                item["name"]
                for item in context_payload.get("contexts", [])
                if isinstance(item, dict) and "name" in item
            ]
        except Exception as exc:
            from afd.transports.base import HttpStatusError

            if isinstance(exc, HttpStatusError) and exc.status in (401, 403):
                raise
            configured_contexts = []

    if "afd-help" in tool_names and "afd-schema" in tool_names:
        help_result = await transport.call_tool("afd-help", {"format": "full"})
        schema_result = await transport.call_tool("afd-schema", {"format": "json"})
        help_payload = help_result.get("data", help_result) if isinstance(help_result, dict) else {}
        schema_payload = (
            schema_result.get("data", schema_result) if isinstance(schema_result, dict) else {}
        )
        schema_map = {
            item["name"]: item
            for item in schema_payload.get("schemas", [])
            if isinstance(item, dict) and "name" in item
        }
        commands: list[dict[str, Any]] = []
        for item in help_payload.get("commands", []):
            if not isinstance(item, dict) or is_afd_builtin_name(str(item.get("name", ""))):
                continue
            schema = schema_map.get(item["name"], {})
            commands.append(
                {
                    "name": item["name"],
                    "description": item.get("description", ""),
                    "category": item.get("category"),
                    "jsonSchema": schema.get("input_schema") or schema.get("inputSchema"),
                    "outputJsonSchema": (schema.get("output_schema") or schema.get("outputSchema")),
                    "requires": item.get("requires"),
                    "contexts": item.get("contexts"),
                    "mutation": item.get("mutation"),
                    "idempotency": item.get("idempotency"),
                }
            )
        return commands, configured_contexts, []

    commands, warnings = await collect_surface_commands(transport, tools)
    return commands, configured_contexts, warnings
