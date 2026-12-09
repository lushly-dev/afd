"""A real AFD server for the CLI's agent contract tests (``tests/test_cli_agent_contract.py``).

``contract-ok`` succeeds; ``contract-fail`` fails with ``NOT_FOUND``; ``contract-unknown``
fails with ``OUTCOME_UNKNOWN``, as a server whose idempotency step lost a reservation;
``contract-read-lost`` (read-only) and ``contract-write-lost`` (mutation) fail with HTTP 500
while the server stays up so the CLI can list tools; ``contract-crash`` and
``contract-read-crash`` (read-only) end the server's process mid-call, so the CLI never gets
an answer and cannot list tools either.

Usage: agent_contract_server.py <port> [ignored...]
"""

import asyncio
import json
import os
import sys

import uvicorn

from afd import ExposeOptions, error, success
from afd.server import create_server

server = create_server("agent-contract-fixture")

_LOST_TOOLS = frozenset({"contract-read-lost", "contract-write-lost"})


@server.command(name="contract-ok", description="Succeed", expose=ExposeOptions(mcp=True))
async def contract_ok(value):
    return success({"ok": True})


@server.command(name="contract-fail", description="Fail", expose=ExposeOptions(mcp=True))
async def contract_fail(value):
    return error("NOT_FOUND", "No such record", suggestion="List the records first")


@server.command(
    name="contract-unknown", description="Unknown outcome", expose=ExposeOptions(mcp=True)
)
async def contract_unknown(value):
    return error(
        "OUTCOME_UNKNOWN",
        "The first request with this key never finished",
        suggestion="Check whether it took effect before repeating it",
        retryable=False,
    )


@server.command(
    name="contract-read-lost",
    description="Read-only tool whose answer is lost with HTTP 500",
    mutation=False,
    expose=ExposeOptions(mcp=True),
)
async def contract_read_lost(value):
    return success({"ok": True})


@server.command(
    name="contract-write-lost",
    description="Write tool whose answer is lost with HTTP 500",
    mutation=True,
    expose=ExposeOptions(mcp=True),
)
async def contract_write_lost(value):
    return success({"ok": True})


@server.command(
    name="contract-read-crash",
    description="Read-only tool that ends the server mid-call",
    mutation=False,
    expose=ExposeOptions(mcp=True),
)
async def contract_read_crash(value):
    os._exit(1)


@server.command(
    name="contract-crash", description="Lose the answer", expose=ExposeOptions(mcp=True)
)
async def contract_crash(value):
    os._exit(1)


def _wrap_lost_calls(app):
    """Answer ``tools/call`` for ``_LOST_TOOLS`` with HTTP 500 while keeping ``tools/list`` up."""

    async def asgi(scope, receive, send):
        if scope["type"] == "http" and scope.get("method") == "POST":
            chunks = []
            more = True
            while more:
                message = await receive()
                chunks.append(message.get("body", b""))
                more = message.get("more_body", False)
            body = b"".join(chunks)
            try:
                payload = json.loads(body)
            except ValueError:
                payload = None
            if (
                isinstance(payload, dict)
                and payload.get("method") == "tools/call"
                and isinstance(payload.get("params"), dict)
                and payload["params"].get("name") in _LOST_TOOLS
            ):
                await send(
                    {
                        "type": "http.response.start",
                        "status": 500,
                        "headers": [(b"content-type", b"text/plain")],
                    }
                )
                await send({"type": "http.response.body", "body": b"simulated failure"})
                return

            sent = False

            async def replay():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()

            await app(scope, replay, send)
            return
        await app(scope, receive, send)

    return asgi


if __name__ == "__main__":
    app = _wrap_lost_calls(server.streamable_http_app())
    asyncio.run(
        uvicorn.Server(
            uvicorn.Config(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="error")
        ).serve()
    )
