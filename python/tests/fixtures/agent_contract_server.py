"""A real AFD server for the CLI's agent contract tests (``tests/test_cli_agent_contract.py``).

``contract-ok`` succeeds; ``contract-fail`` fails with ``NOT_FOUND``; ``contract-unknown``
fails with ``OUTCOME_UNKNOWN``, as a server whose idempotency step lost a reservation;
``contract-crash`` ends the server's process mid-call, so the CLI never gets an answer.

Usage: agent_contract_server.py <port> [ignored...]
"""

import asyncio
import os
import sys

from afd import ExposeOptions, error, success
from afd.server import create_server

server = create_server("agent-contract-fixture")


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
    name="contract-crash", description="Lose the answer", expose=ExposeOptions(mcp=True)
)
async def contract_crash(value):
    os._exit(1)


if __name__ == "__main__":
    asyncio.run(server.run_async("streamable-http", port=int(sys.argv[1])))
