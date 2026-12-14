"""The server engine and the afd.testing registries agree on each pinned call (#4427).

The cases live in ``fixtures/registry_parity.json``. Core's deprecated
``create_command_registry().execute`` is held to a case only where the fixture says it
agrees; it skips approval admission and result metadata. TypeScript's
``createDirectTestRegistry`` (#1747) returns the same codes, recovery and details.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd import create_command_registry, success
from afd.core.actor import Actor
from afd.core.commands import CommandContext, CommandDefinition
from afd.core.result import CommandResult
from afd.core.wire import to_wire
from afd.server import create_server
from afd.testing.fixtures import isolated_registry  # noqa: F401

_FIXTURE = Path(__file__).parent / "fixtures" / "registry_parity.json"
_CASES: list[dict[str, Any]] = json.loads(_FIXTURE.read_text(encoding="utf-8"))["cases"]
_ENGINES = ("server-engine", "isolated-registry", "core-registry")
# Core's deprecated registry execution is held only to the cases it agrees on.
_RUNS = [
    pytest.param(case, engine, id=f"{case['id']}-{engine}")
    for case in _CASES
    for engine in _ENGINES
    if engine != "core-registry" or case["coreRegistry"] == "agrees"
]


def _context(case: dict[str, Any]) -> CommandContext | None:
    spec = case.get("context")
    if spec is None:
        return None
    actor = Actor(kind=spec["actor"]) if "actor" in spec else None
    return CommandContext(trace_id=spec.get("traceId"), actor=actor)


@pytest.mark.parametrize(("case", "engine"), _RUNS)
async def test_engines_return_the_pinned_result(
    case: dict[str, Any],
    engine: str,
    isolated_registry: Any,  # noqa: F811
) -> None:
    calls: list[Any] = []

    async def handler(inp: Any, ctx: Any = None) -> CommandResult[Any]:
        calls.append(inp)
        return success({"echo": inp})

    command = CommandDefinition(
        name=case["command"],
        description="Registry parity case",
        handler=handler,
        input_schema=case.get("inputSchema"),
        approval=case.get("approval"),
        version=case.get("version"),
    )
    if engine == "core-registry":
        target: Any = create_command_registry()
    elif engine == "server-engine":
        target = create_server("registry-parity")
    else:
        target = isolated_registry
    target.register(command)

    result = await target.execute(case["command"], case["input"], _context(case))

    wire = to_wire(result)
    metadata = wire.pop("metadata", None)
    assert wire == case["expected"]
    assert bool(calls) is case["handlerCalled"]
    expected_metadata = case["expectedMetadata"]
    if expected_metadata is None:
        assert metadata is None
    else:
        assert metadata is not None
        elapsed = metadata.pop("executionTimeMs")
        assert isinstance(elapsed, int | float) and elapsed >= 0
        assert metadata == expected_metadata
