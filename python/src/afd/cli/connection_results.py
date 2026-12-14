"""JSON ``CommandResult`` output of ``connect``, ``disconnect``, ``status`` and ``validate``.

The shapes are the TypeScript CLI's (``packages/cli/README.md``, Output Formats / JSON),
so an agent reads the same fields from either CLI. Every ``url`` is redacted.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import click

from afd.cli.credentials import redact_url
from afd.cli.terminal import safe_json


def json_text(value: Any) -> str:
    """``value`` as indented JSON that is safe for a terminal (:func:`safe_json`)."""
    return safe_json(value, indent=2, ensure_ascii=False)


def echo_success(data: Mapping[str, Any], warnings: list[dict[str, str]] | None = None) -> None:
    """Print a successful ``CommandResult`` holding ``data`` (and ``warnings``)."""
    result: dict[str, Any] = {"success": True, "data": dict(data)}
    if warnings:
        result["warnings"] = warnings
    click.echo(json_text(result))


def echo_validation_failed(message: str, suggestion: str, report: Mapping[str, Any]) -> None:
    """Print ``validate``'s failure: ``VALIDATION_FAILED`` with the report in ``details``."""
    click.echo(
        json_text(
            {
                "success": False,
                "error": {
                    "code": "VALIDATION_FAILED",
                    "message": message,
                    "suggestion": suggestion,
                    "retryable": False,
                    "details": dict(report),
                },
            }
        )
    )


def server_info(transport: Any) -> dict[str, str] | None:
    """The ``{name, version}`` a connected transport's server sent at initialization."""
    info = getattr(transport, "_server_info", None)
    if not isinstance(info, Mapping) or not isinstance(info.get("name"), str):
        return None
    shown = {"name": info["name"]}
    if isinstance(info.get("version"), str):
        shown["version"] = info["version"]
    return shown


def connection_data(
    *, connected: bool, url: str, transport_kind: str | None, transport: Any = None
) -> dict[str, Any]:
    """``{connected, url, transport?, serverInfo?}``: ``transport`` and ``serverInfo`` are
    left out where there are none, as for ``mock``."""
    data: dict[str, Any] = {"connected": connected, "url": redact_url(url)}
    if transport_kind is not None:
        data["transport"] = transport_kind
    info = server_info(transport) if transport is not None else None
    if info is not None:
        data["serverInfo"] = info
    return data
