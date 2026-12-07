"""Answer server elicitations at the terminal, such as an AFD server's confirmation of a
command with ``confirm_prompt`` (``spec/confirmations.md``).

Only yes/no forms are asked: every property of the requested schema must be a boolean.
Any other form is cancelled, because the CLI cannot collect it safely. The prompt goes
to stderr so that stdout keeps only the command's output. Mirrors
``packages/cli/src/elicitation.ts``.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import threading
import unicodedata
from collections.abc import Awaitable, Callable
from typing import Any

import click

from afd.transports.streamable_http import (
    ElicitationHandler,
    ElicitationRequest,
    ElicitationResponse,
)

Confirm = Callable[[str], Awaitable[bool]]
"""Asks a ``[y/N]`` question and returns whether the answer was yes."""


def _boolean_properties(schema: dict[str, Any]) -> list[str] | None:
    """The boolean property names of a form schema, or ``None`` for any other form."""
    properties = schema.get("properties")
    if not isinstance(properties, dict) or not properties:
        return None
    if all(isinstance(p, dict) and p.get("type") == "boolean" for p in properties.values()):
        return list(properties)
    return None


def _escaped(char: str) -> bool:
    # Cc: C0, DEL and C1 (ESC, BEL). Cf, Zl, Zp: bidi overrides, zero-width and line
    # separators, which can reorder or split the prompt around " [y/N] ".
    return unicodedata.category(char) in ("Cc", "Cf", "Zl", "Zp")


def _plain(text: str) -> str:
    """Escape control and format characters so a server cannot drive the terminal or
    disguise the prompt; printable text, in any script, is kept."""
    return "".join(f"\\u{ord(char):04x}" if _escaped(char) else char for char in text)


def terminal_elicitation(confirm: Confirm) -> ElicitationHandler:
    """An elicitation handler that asks through ``confirm``. A yes accepts with every
    boolean set to ``True``; anything else declines."""

    async def handler(request: ElicitationRequest) -> ElicitationResponse:
        names = _boolean_properties(request.requested_schema)
        message = _plain(request.message)
        if names is None:
            click.echo(f"The server asked for input the CLI cannot collect: {message}", err=True)
            return ElicitationResponse(action="cancel")
        if not await confirm(f"{message} [y/N] "):
            return ElicitationResponse(action="decline")
        return ElicitationResponse(action="accept", content=dict.fromkeys(names, True))

    return handler


def interactive_elicitation(confirm: Confirm) -> ElicitationHandler | None:
    """The terminal handler when stdin and stderr are both terminals; ``None`` otherwise."""
    if sys.stdin.isatty() and sys.stderr.isatty():
        return terminal_elicitation(confirm)
    return None


async def terminal_yes(prompt: str) -> bool:
    """Ask a yes/no question on stderr; only ``y`` or ``yes`` is a yes.

    An unanswered terminal must not keep asyncio.run's executor shutdown alive.
    """
    loop = asyncio.get_running_loop()
    decision = loop.create_future()

    click.echo(prompt, err=True, nl=False)
    descriptor = sys.stdin.fileno()

    def ask() -> None:
        # Unbuffered reads avoid holding stdin's Python buffer lock during shutdown.
        # This daemon may remain in the OS read after timeout; it owns no approval authority.
        line = bytearray()
        try:
            while len(line) < 1024:
                char = os.read(descriptor, 1)
                if not char or char in (b"\n", b"\r"):
                    break
                line.extend(char)
            answer = bytes(line).strip().lower() in (b"y", b"yes")
        except (OSError, ValueError):
            answer = False

        def finish() -> None:
            if not decision.done():
                decision.set_result(answer is True)

        # The call may have expired and its event loop already closed.
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(finish)

    threading.Thread(target=ask, daemon=True).start()
    return await decision
