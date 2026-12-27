"""Click commands generated from a managed host's catalog.

Each catalog row (``CommandHost.catalog()``) becomes one click command: its inputs become
options and arguments from their JSON Schema, and a call runs through the host, so the
CLI admits what the host's policy admits and nothing else. ``CliShape`` carries what a
schema cannot say about a command-line spelling: a kept subcommand or flag name, a
positional argument, a value only a terminal supplies (an event printer), or a custom
rendering. ``botcore``'s own CLI (``botcore.cli``) is built this way.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

import click
from click.core import ParameterSource


def _kebab_name(name: str) -> str:
    """AFD's kebab-case spelling of a command name: ``issue_claim`` is ``issue-claim``."""
    return name.replace("_", "-")


#: Runs one command: ``(command name, arguments, json mode, shape)``.
Invoke = Callable[[str, dict[str, Any], bool, "CliShape"], None]


@dataclass(frozen=True)
class CliShape:
    """How one host command appears on a click CLI, beyond what its input schema says.

    ``name`` replaces the subcommand's kebab-case name and ``aliases`` add more.
    ``arguments`` lists the inputs taken positionally, in order (default: the required
    ones). ``options`` gives an input's click declarations, such as ``("--type",)`` or
    ``("--due/--not-due",)``; ``types`` a click type narrower than the schema's (a
    ``click.Choice`` or ``click.IntRange``), and ``help`` an input's help text where the
    handler's docstring has none. ``hidden`` inputs are not offered.
    ``inject(json_mode, arguments)`` supplies call-time inputs (a printer for streamed
    events), ``convert`` maps a parsed value before the call, and
    ``render(result, json_mode, arguments)`` replaces the default output.
    """

    name: str | None = None
    aliases: tuple[str, ...] = ()
    arguments: tuple[str, ...] | None = None
    options: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    types: Mapping[str, click.ParamType] = field(default_factory=dict)
    help: Mapping[str, str] = field(default_factory=dict)
    hidden: tuple[str, ...] = ()
    inject: Callable[[bool, dict[str, Any]], dict[str, Any]] | None = None
    convert: Mapping[str, Callable[[Any], Any]] = field(default_factory=dict)
    render: Callable[[Any, bool, dict[str, Any]], None] | None = None

    def cli_name(self, command: str, prefix: str = "") -> str:
        """The subcommand name: ``name``, else the kebab-case command less ``prefix``."""
        if self.name:
            return self.name
        bare = command[len(prefix) :] if prefix and command.startswith(prefix) else command
        return _kebab_name(bare)


class JsonParam(click.ParamType):
    """A JSON value given as text: an object, an array or any other input the schema
    does not narrow."""

    name = "json"

    def convert(self, value: Any, param: click.Parameter | None, ctx: click.Context | None) -> Any:
        if not isinstance(value, str):
            return value
        try:
            return json.loads(value)
        except ValueError:
            self.fail(f"{value!r} is not valid JSON", param, ctx)


JSON = JsonParam()


def _branches(schema: dict[str, Any]) -> list[dict[str, Any]]:
    """The non-null alternatives of a schema (``int | None`` is ``int``)."""
    alternatives = schema.get("anyOf", [schema])
    return [branch for branch in alternatives if branch.get("type") != "null"]


def _scalar(schema: dict[str, Any]) -> click.ParamType | None:
    kind = schema.get("type")
    if kind == "string" and isinstance(schema.get("enum"), list):
        return click.Choice([str(value) for value in schema["enum"]], case_sensitive=False)
    if kind == "string":
        return click.STRING
    if kind == "integer":
        low, high = schema.get("minimum"), schema.get("maximum")
        return click.IntRange(low, high) if low is not None or high is not None else click.INT
    if kind == "number":
        return click.FLOAT
    return None


def param_kind(schema: dict[str, Any]) -> tuple[str, click.ParamType]:
    """``("flag" | "value" | "multiple", click type)`` for an input's JSON Schema.

    A string alternative wins over a number (``int | str`` is text the handler reads), an
    array of scalars repeats the option, and anything else is JSON text.
    """
    branches = _branches(schema)
    kinds = {branch.get("type") for branch in branches}
    if kinds == {"boolean"}:
        return "flag", click.BOOL
    if "string" in kinds and len(branches) > 1:
        return "value", click.STRING
    if len(branches) == 1:
        if kinds == {"array"}:
            item = _scalar(branches[0].get("items", {}))
            return ("multiple", item) if item is not None else ("value", JSON)
        scalar = _scalar(branches[0])
        if scalar is not None:
            return "value", scalar
    return "value", JSON


def command_help(handler: Callable[..., Any]) -> str:
    """A handler's docstring up to its ``Args:`` section: the command's help text."""
    lines = inspect.cleandoc(getattr(handler, "__doc__", None) or "").splitlines()
    kept: list[str] = []
    for line in lines:
        if line.strip().rstrip(":") in {"Args", "Arguments", "Parameters", "Returns", "Raises"}:
            break
        kept.append(line)
    return "\n".join(kept).strip()


def _show_default(schema: dict[str, Any]) -> str | bool:
    default = schema.get("default")
    if default is None or default is False or default == "":
        return False
    return json.dumps(default) if isinstance(default, (dict, list)) else str(default)


def _parameters(
    row: dict[str, Any], shape: CliShape
) -> tuple[list[click.Parameter], dict[str, str]]:
    """The click parameters for a row's inputs, and each one's click name to input name."""
    schema = row["input_schema"]
    properties: dict[str, dict[str, Any]] = schema.get("properties", {})
    required = set(schema.get("required", []))
    positional = (
        shape.arguments
        if shape.arguments is not None
        else tuple(name for name in properties if name in required)
    )
    params: list[click.Parameter] = []
    names: dict[str, str] = {}
    for name in positional:
        kind, kind_type = param_kind(properties[name])
        params.append(
            click.Argument(
                [name],
                type=shape.types.get(name, kind_type),
                required=name in required,
                nargs=-1 if kind == "multiple" else 1,
                default=None if name in required else properties[name].get("default"),
            )
        )
        names[name] = name
    for name, prop in properties.items():
        if name in positional or name in shape.hidden:
            continue
        kind, kind_type = param_kind(prop)
        default = prop.get("default")
        declarations = shape.options.get(name, (f"--{_kebab_name(name)}",))
        text = shape.help.get(name) or prop.get("description")
        if kind == "flag":
            if not any("/" in declaration for declaration in declarations) and default is False:
                option = click.Option([*declarations, name], is_flag=True, default=False, help=text)
            else:
                if not any("/" in declaration for declaration in declarations):
                    flag = declarations[0]
                    declarations = (f"{flag}/--no-{flag.lstrip('-')}", *declarations[1:])
                option = click.Option(
                    [*declarations, name],
                    default=default,
                    required=name in required,
                    help=text,
                    show_default=default is not None,
                )
        else:
            option = click.Option(
                [*declarations, name],
                type=shape.types.get(name, kind_type),
                multiple=kind == "multiple",
                required=name in required,
                default=None if kind == "multiple" else default,
                show_default=_show_default(prop),
                help=text,
            )
        params.append(option)
        names[name] = name
    return params, names


def catalog_command(
    row: dict[str, Any],
    handler: Callable[..., Any],
    invoke: Invoke,
    shape: CliShape | None = None,
    *,
    name: str | None = None,
) -> click.Command:
    """One click command for one host catalog row.

    Only the inputs given on the command line are passed, so the handler's own defaults
    apply to the rest, as they do for a call over MCP.
    """
    shape = shape or CliShape()
    params, names = _parameters(row, shape)
    params.append(
        click.Option(["--json", "json_mode"], is_flag=True, default=False, help="Output as JSON")
    )
    command = row["name"]

    def callback(**values: Any) -> None:
        context = click.get_current_context()
        arguments: dict[str, Any] = {}
        for cli_name, input_name in names.items():
            value = values.get(cli_name)
            source = context.get_parameter_source(cli_name)
            if source in (None, ParameterSource.DEFAULT) or value == ():
                continue
            if isinstance(value, tuple):
                value = list(value)
            convert = shape.convert.get(input_name)
            arguments[input_name] = convert(value) if convert else value
        invoke(command, arguments, json_requested(context), shape)

    return click.Command(
        name or shape.cli_name(command),
        params=params,
        callback=callback,
        help=command_help(handler) or row.get("description") or None,
        short_help=row.get("description") or None,
    )


def json_requested(ctx: click.Context) -> bool:
    """Whether ``--json`` was given on this command or any enclosing group."""
    current: click.Context | None = ctx
    while current is not None:
        if current.params.get("json_mode"):
            return True
        current = current.parent
    return False


class CatalogGroup(click.Group):
    """A click group whose subcommands come from a host catalog, built on first use.

    ``entries`` maps each generated subcommand name to its command; ``build`` makes the
    click command for one. Hand-written subcommands added with ``add_command`` win over
    a generated one of the same name.
    """

    def __init__(
        self,
        *args: Any,
        entries: Callable[[], Mapping[str, str]],
        build: Callable[[str, str], click.Command],
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._entries = entries
        self._build = build
        self._built: dict[str, click.Command] = {}

    def list_commands(self, ctx: click.Context) -> list[str]:
        return sorted({*super().list_commands(ctx), *self._entries()})

    def get_command(self, ctx: click.Context, cmd_name: str) -> click.Command | None:
        written = super().get_command(ctx, cmd_name)
        if written is not None:
            return written
        command = self._entries().get(cmd_name)
        if command is None:
            return None
        if cmd_name not in self._built:
            self._built[cmd_name] = self._build(cmd_name, command)
        return self._built[cmd_name]
