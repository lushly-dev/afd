"""Shared scenario vectors from ``spec/scenarios.json`` (#2096).

Verifies partial list matching (``containsMatch``, ``containsAll``, ``notContainsMatch``,
``every``, ``minLength``, ``maxLength``), unified array path lookup, strict validation of
malformed matchers and steps, and step-level ``actor`` / ``scope`` overrides (isolation,
step references, and recovery inheritance).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd.core.actor import Actor
from afd.core.commands import CommandContext
from afd.testing.scenarios import (
    Expectation,
    InProcessExecutor,
    InProcessExecutorConfig,
    InvalidExpectationError,
    ParseError,
    ParseSuccess,
    evaluate_result,
    find_expectation_problems,
    parse_scenario,
)

VECTORS_PATH = Path(__file__).resolve().parents[2] / "spec" / "scenarios.json"
VECTORS: dict[str, Any] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


def _to_expectation(raw: dict[str, Any]) -> Expectation:
    return Expectation(
        success=raw["success"],
        data=raw.get("data"),
        metadata=raw.get("metadata"),
        error=raw.get("error"),
        reasoning=raw.get("reasoning"),
        confidence=raw.get("confidence"),
    )


def _actor_to_wire(actor: Actor | None) -> dict[str, Any] | None:
    if actor is None:
        return None
    out: dict[str, Any] = {"kind": actor.kind}
    if actor.id is not None:
        out["id"] = actor.id
    if actor.label is not None:
        out["label"] = actor.label
    if actor.on_behalf_of is not None:
        out["onBehalfOf"] = actor.on_behalf_of
    return out


@pytest.mark.parametrize(
    "vector",
    VECTORS["matchers"],
    ids=[v["id"] for v in VECTORS["matchers"]],
)
def test_matcher_vectors(vector: dict[str, Any]) -> None:
    expectation = _to_expectation(vector["expect"])
    result = evaluate_result(vector["actual"], expectation)
    assert result.passed is vector["passed"], (
        f"Vector {vector['id']}: expected passed={vector['passed']}, assertions={result.assertions}"
    )


@pytest.mark.parametrize(
    "vector",
    VECTORS["invalidMatchers"],
    ids=[v["id"] for v in VECTORS["invalidMatchers"]],
)
def test_invalid_matcher_vectors(vector: dict[str, Any]) -> None:
    expectation = _to_expectation(vector["expect"])
    problems = find_expectation_problems(expectation)
    assert problems, f"Expected validation problems for {vector['id']}"
    with pytest.raises(InvalidExpectationError):
        evaluate_result({"success": True, "data": {}}, expectation)


@pytest.mark.parametrize(
    "vector",
    VECTORS["invalidSteps"],
    ids=[v["id"] for v in VECTORS["invalidSteps"]],
)
def test_invalid_step_vectors(vector: dict[str, Any]) -> None:
    parsed = parse_scenario(vector["yaml"])
    assert isinstance(parsed, ParseError), f"Expected ParseError for {vector['id']}, got {parsed}"


@pytest.mark.asyncio
async def test_step_context_vector() -> None:
    parsed = parse_scenario(VECTORS["stepContext"]["yaml"])
    assert isinstance(parsed, ParseSuccess), f"Failed to parse stepContext vector: {parsed}"

    prepared = False

    async def handler(
        command: str,
        _input: dict[str, Any] | None,
        context: CommandContext | None = None,
    ) -> dict[str, Any]:
        nonlocal prepared
        actor_wire = _actor_to_wire(context.actor if context else None)
        scope = context.extra.get("scope") if context else None

        if command == "echo-context":
            return {"success": True, "data": {"actor": actor_wire, "scope": scope}}

        if command == "prep-action":
            prepared = True
            return {"success": True, "data": {"actor": actor_wire, "scope": scope}}

        if command == "gated-action":
            if not prepared:
                return {
                    "success": False,
                    "error": {
                        "code": "NEEDS_PREP",
                        "message": "Run prep-action first",
                        "suggestion": "Call prep-action before retrying gated-action",
                        "recovery": {
                            "kind": "call",
                            "command": "prep-action",
                            "thenRetry": True,
                        },
                    },
                }
            return {"success": True, "data": {"actor": actor_wire, "scope": scope}}

        raise AssertionError(f"Unexpected command {command}")

    executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
    result = await executor.execute(parsed.scenario)
    assert result.outcome == "pass", [
        (s.step_id, s.outcome, s.error.message if s.error else None) for s in result.step_results
    ]
    assert result.passed_steps == 5
    assert result.failed_steps == 0


@pytest.mark.asyncio
async def test_step_actor_and_scope_do_not_mutate_base_context() -> None:
    yaml_text = """
name: base-context-isolation
description: Verify base context actor and scope are restored between steps and never mutated
job: base-context-isolation
steps:
  - command: inspect
    expect:
      success: true
      data:
        actor: { kind: script, id: base-script }
        scope: { env: staging }
  - command: inspect
    actor: { kind: human, id: alice }
    scope: { env: prod }
    expect:
      success: true
      data:
        actor: { kind: human, id: alice }
        scope: { env: prod }
  - command: inspect
    expect:
      success: true
      data:
        actor: { kind: script, id: base-script }
        scope: { env: staging }
"""
    parsed = parse_scenario(yaml_text)
    assert isinstance(parsed, ParseSuccess)

    base_actor = Actor(kind="script", id="base-script")
    base_scope = {"env": "staging"}
    base_ctx = CommandContext(actor=base_actor, extra={"scope": base_scope})

    async def handler(
        _command: str,
        _input: dict[str, Any] | None,
        context: CommandContext | None = None,
    ) -> dict[str, Any]:
        assert context is not None
        # Mutate the per-step context to verify it never leaks into base_ctx or next step.
        scope_val = context.extra.get("scope")
        snapshot = {
            "actor": _actor_to_wire(context.actor),
            "scope": dict(scope_val) if isinstance(scope_val, dict) else scope_val,
        }
        if context.actor is not None:
            context.actor.id = "mutated"
        if isinstance(scope_val, dict):
            scope_val["mutated"] = True
        return {"success": True, "data": snapshot}

    executor = InProcessExecutor(InProcessExecutorConfig(handler=handler, context=base_ctx))
    result = await executor.execute(parsed.scenario)
    assert result.outcome == "pass", [
        (s.step_id, s.outcome, s.error.message if s.error else None) for s in result.step_results
    ]
    assert base_actor.id == "base-script"
    assert base_scope == {"env": "staging"}
    assert base_ctx.extra == {"scope": {"env": "staging"}}


@pytest.mark.asyncio
async def test_step_reference_resolving_to_non_string_actor_or_invalid_scope_fails_step() -> None:
    yaml_bad_actor = """
name: bad-ref-actor
description: Non-string resolved actor.id must fail before dispatch
job: bad-ref-actor
steps:
  - command: seed
    expect: { success: true }
  - command: echo
    actor: { kind: human, id: "${{ steps[0].data.num }}" }
    expect: { success: true }
"""
    yaml_bad_scope = """
name: bad-ref-scope
description: Non-string non-dict resolved scope must fail before dispatch
job: bad-ref-scope
steps:
  - command: seed
    expect: { success: true }
  - command: echo
    scope: "${{ steps[0].data.num }}"
    expect: { success: true }
"""
    dispatched: list[str] = []

    async def handler(
        command: str,
        _input: dict[str, Any] | None,
        context: CommandContext | None = None,
    ) -> dict[str, Any]:
        dispatched.append(command)
        return {"success": True, "data": {"num": 42}}

    for yaml_text in (yaml_bad_actor, yaml_bad_scope):
        dispatched.clear()
        parsed = parse_scenario(yaml_text)
        assert isinstance(parsed, ParseSuccess)
        executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
        result = await executor.execute(parsed.scenario)
        assert result.outcome != "pass"
        assert result.step_results[1].outcome == "error"
        assert dispatched == ["seed"]


@pytest.mark.asyncio
async def test_step_meta_vector() -> None:
    parsed = parse_scenario(VECTORS["stepMeta"]["yaml"])
    assert isinstance(parsed, ParseSuccess), f"Failed to parse stepMeta vector: {parsed}"

    seen_keys: set[str] = set()
    retried = False
    prepared = False

    async def handler(
        command: str,
        input_data: dict[str, Any] | None,
        context: CommandContext | None = None,
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        nonlocal retried, prepared
        key = context.idempotency_key if context else None
        if command == "echo-meta":
            replay = isinstance(key, str) and key in seen_keys
            if isinstance(key, str):
                seen_keys.add(key)
            data: dict[str, Any] = {"tags": ["é", 1.0], "minConf": 0.9}
            if meta is not None:
                data["meta"] = meta
            if key is not None:
                data["key"] = key
            metadata: dict[str, Any] = {}
            if replay:
                metadata["idempotentReplay"] = True
                metadata["seenKey"] = key
            return {"success": True, "confidence": 0.95, "data": data, "metadata": metadata}

        if command == "retry-meta":
            if not retried:
                retried = True
                return {
                    "success": False,
                    "error": {
                        "code": "BUSY",
                        "message": "Try again",
                        "suggestion": "Retry the call",
                        "recovery": {"kind": "retry"},
                    },
                    "metadata": {"stage": "refused"},
                }
            return {"success": True, "data": {"key": key, "firstKey": "k1"}}

        if command == "prep-meta":
            prepared = True
            prep_data: dict[str, Any] = {}
            if meta is not None:
                prep_data["meta"] = meta
            if key is not None:
                prep_data["key"] = key
            return {"success": True, "data": prep_data}

        if command == "gated-meta":
            if not prepared:
                return {
                    "success": False,
                    "error": {
                        "code": "NEEDS_PREP",
                        "message": "Run prep-meta first",
                        "suggestion": "Call prep-meta then retry",
                        "recovery": {
                            "kind": "call",
                            "command": "prep-meta",
                            "thenRetry": True,
                        },
                    },
                }
            return {"success": True, "data": {"key": key, "firstKey": "k1"}}

        if command == "fix-meta":
            if (input_data or {}).get("title") != "good":
                return {
                    "success": False,
                    "error": {
                        "code": "BAD_INPUT",
                        "message": "Title must be good",
                        "suggestion": "Use title good",
                        "recovery": {"kind": "fix-input", "input": {"title": "good"}},
                    },
                }
            fix_data: dict[str, Any] = {"title": (input_data or {}).get("title")}
            if meta is not None:
                fix_data["meta"] = meta
            if key is not None:
                fix_data["key"] = key
            return {"success": True, "data": fix_data}

        raise AssertionError(f"Unexpected command {command}")

    executor = InProcessExecutor(InProcessExecutorConfig(handler=handler))
    result = await executor.execute(parsed.scenario)
    assert result.outcome == "pass", [
        (s.step_id, s.outcome, s.error.message if s.error else None) for s in result.step_results
    ]
    assert result.passed_steps == len(parsed.scenario.steps)
    assert result.failed_steps == 0
