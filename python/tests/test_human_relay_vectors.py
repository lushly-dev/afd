"""The language-neutral vectors in spec/vectors/human-relay.json.

The relay's pending list (spec/confirmations.md, "The pending list"): each ``pending`` case is
answered over MCP 2026-07-28 HTTP, from a client without URL-mode elicitation, with exactly its
``error``; each ``invalid`` case is an internal error (``-32603``) and runs nothing.
"""

from __future__ import annotations

from typing import Any

import pytest

pytest.importorskip("mcp")

from afd import CommandError, ExposeOptions, success  # noqa: E402
from afd.server import (  # noqa: E402
    RelayCall,
    RelayInvalid,
    RelayPendingDecision,
    create_server,
)
from tests.vector_support import (  # noqa: E402
    assert_not_a_gap,
    call_tool,
    http_client,
    load,
    tool_result,
)

MCP = ExposeOptions(mcp=True)

VECTORS = load("human-relay.json")


class _ListingRelay:
    def __init__(self, pending: RelayPendingDecision) -> None:
        self._pending = pending

    def begin(self, call: RelayCall) -> CommandError:
        return CommandError(code="UNEXPECTED", message="begin is never asked here")

    def resume(self, state: str, call: RelayCall) -> RelayInvalid:
        return RelayInvalid()

    def pending_list(self, call: RelayCall) -> RelayPendingDecision:
        return self._pending


async def _call_without_url(command_name: str, entry: dict[str, str]) -> tuple[dict[str, Any], int]:
    runs = 0
    relay = _ListingRelay(
        RelayPendingDecision(
            decision=entry["decision"],
            url=entry["url"],
            list=entry["list"],
        )
    )
    server = create_server(
        "human-relay-vectors",
        tool_strategy="individual",
        human_relay=relay,
    )

    @server.command(
        name=command_name,
        description="A command only the host confirms",
        mutation=True,
        confirmation_mode="host-verified",
        expose=MCP,
    )
    async def run_cmd(input: Any) -> Any:
        nonlocal runs
        runs += 1
        return success({"ran": True})

    async with http_client(server) as http:
        response = await call_tool(
            http,
            command_name,
            {},
            meta={"io.modelcontextprotocol/clientCapabilities": {"elicitation": {"form": {}}}},
        )
        return response, runs


def test_python_is_not_a_gap() -> None:
    assert_not_a_gap(VECTORS)
    assert VECTORS["pending"]
    assert VECTORS["invalid"]


async def test_each_pending_case_is_refused_with_exactly_its_error() -> None:
    for case in VECTORS["pending"]:
        response, runs = await _call_without_url(case["command"], case["relay"])
        refused = tool_result(response)
        assert refused["success"] is False, case["name"]
        assert refused["error"] == case["error"], case["name"]
        assert runs == 0, case["name"]


async def test_each_invalid_case_is_an_internal_error() -> None:
    for case in VECTORS["invalid"]:
        response, runs = await _call_without_url("memory-erase", case["relay"])
        assert response["error"]["code"] == -32603, f"{case['name']}: {response}"
        assert runs == 0, case["name"]
