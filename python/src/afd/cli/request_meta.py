"""The CLI's request ``_meta`` options: ``--meta key=value`` and ``--context <name>`` on
``afd call`` and ``afd stream``, and ``afd stream --confirm`` (#4183)."""

from __future__ import annotations

from typing import Any

import click

from afd.cli.args import parse_request_meta


def meta_options(func: Any) -> Any:
    """Add ``--meta`` (repeatable) and ``--context`` to a command."""
    func = click.option(
        "--context",
        "context",
        help="Run in this context: sent as _meta['dev.afd/context'] (spec/contexts.md)",
    )(func)
    return click.option(
        "--meta",
        "meta_flags",
        multiple=True,
        metavar="KEY=VALUE",
        help=(
            "A request _meta value, repeatable, such as a declared context field; the value "
            "is JSON when it parses and a string otherwise"
        ),
    )(func)


confirm_option = click.option(
    "--confirm",
    is_flag=True,
    help=(
        "Acknowledge the command's confirmation with the Afd-Confirm header, which a server "
        "enforcing confirmations requires for a command with a confirm prompt"
    ),
)
"""``afd stream --confirm``."""


def resolve_meta(flags: tuple[str, ...], context: str | None) -> dict[str, Any]:
    """The request ``_meta`` from ``--meta`` and ``--context``; a malformed one is a usage error."""
    try:
        return parse_request_meta(flags, context)
    except ValueError as e:
        raise click.UsageError(str(e)) from e
