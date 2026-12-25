"""An SSE handoff message ends only at CR, LF or CRLF, as the event-stream format says."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

pytest.importorskip("httpx")

from afd.handoff_client import (  # noqa: E402
    HandoffConnectionOptions,
    clear_handoff_handlers,
    connect_handoff,
    register_builtin_handlers,
)


@pytest.fixture(autouse=True)
def _builtin_handlers():
    clear_handoff_handlers()
    register_builtin_handlers()
    yield
    clear_handoff_handlers()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "text",
    [
        pytest.param("one two", id="space-control"),
        pytest.param("one\u2028two", id="line-separator"),
        pytest.param("one\u2029two", id="paragraph-separator"),
        pytest.param("one\x85two", id="next-line"),
    ],
)
async def test_sse_handoff_message_keeps_its_text(text: str) -> None:
    # JavaScript's JSON.stringify writes these characters as they are, not as \u escapes.
    event = f"data: {json.dumps({'text': text}, ensure_ascii=False)}\n\n".encode()

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.readuntil(b"\r\n\r\n")
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
        )
        writer.write(event)
        await writer.drain()
        writer.close()

    messages: list[Any] = []
    ended = asyncio.Event()
    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    async with server:
        port = server.sockets[0].getsockname()[1]
        await connect_handoff(
            {"protocol": "sse", "endpoint": f"http://127.0.0.1:{port}/events"},
            HandoffConnectionOptions(
                on_message=messages.append, on_disconnect=lambda code, reason: ended.set()
            ),
        )
        await asyncio.wait_for(ended.wait(), 5)

    assert messages == [{"text": text}], f"SSE handoff message was cut short: {messages!a}"
