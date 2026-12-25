"""Specification-authored vectors and integration tests for atomic batches (spec/atomic-batch.md, #276)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from afd.cli.batch_stream import batch_text
from afd.client import McpClient, McpClientConfig
from afd.core.batch import BatchResult
from afd.core.command_execution import ExecutorOptions, execute_batch
from afd.core.commands import CommandContext, ExposeOptions
from afd.core.contract import parse_server_contract
from afd.core.errors import CommandError
from afd.core.result import CommandResult, failure, success
from afd.server import create_approval_middleware, create_server
from afd.server.auth_resource import ProtectedResource
from afd.server.auth_rules import Credentials
from afd.server.auth_view import ScopeAuthority
from afd.server.factory import MCPServer
from afd.server.idempotency_step import IdempotencyOptions
from afd.transports.base import TransportState

REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((REPO_ROOT / "spec/vectors/atomic-batch.json").read_text("utf-8"))


class _NameInput(BaseModel):
    name: str


def _create_fixture_harness() -> dict[str, Any]:
    executed: list[str] = []
    idempotency_keys: list[dict[str, str]] = []
    in_flight = 0
    peak_concurrency = 0
    failed_once = False
    hold: dict[str, Any] = {"during": None}

    def track(call: str, key: str | None) -> None:
        executed.append(call)
        if key is not None:
            idempotency_keys.append({"call": call, "key": key})

    async def with_concurrency(fn: Any) -> Any:
        nonlocal in_flight, peak_concurrency
        in_flight += 1
        peak_concurrency = max(peak_concurrency, in_flight)
        try:
            await asyncio.sleep(0.005)
            return await fn()
        finally:
            in_flight -= 1

    server: MCPServer = create_server(
        "atomic-vectors",
        "1.0.0",
        middleware=[create_approval_middleware(secret="a" * 32)],
        idempotency=IdempotencyOptions(),
    )

    mcp_expose = ExposeOptions(mcp=True)

    @server.command(
        name="item-create",
        description="Create item with undo",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_create(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        async def _run() -> CommandResult:
            track(f"item-create:{inp.name}", getattr(context, "idempotency_key", None))
            return success(
                {"name": inp.name},
                undo_command="item-delete",
                undo_args={"name": inp.name},
            )

        return await with_concurrency(_run)

    @server.command(
        name="item-delete",
        description="Delete item",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_delete(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        track(f"item-delete:{inp.name}", getattr(context, "idempotency_key", None))
        return success({"deleted": inp.name})

    @server.command(
        name="item-create-bad-undo",
        description="Create item whose undo fails",
        input_schema=_NameInput,
        mutation=True,
        expose=mcp_expose,
    )
    async def item_create_bad_undo(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        track(f"item-create-bad-undo:{inp.name}", getattr(context, "idempotency_key", None))
        return success(
            {"name": inp.name},
            undo_command="item-delete-fail",
            undo_args={"name": inp.name},
        )

    @server.command(
        name="item-delete-fail",
        description="Failing undo command",
        input_schema=_NameInput,
        mutation=True,
        expose=mcp_expose,
    )
    async def item_delete_fail(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        track(f"item-delete-fail:{inp.name}", getattr(context, "idempotency_key", None))
        return failure(
            CommandError(
                code="COMMAND_EXECUTION_ERROR",
                message=f"Undo failed for {inp.name}",
                suggestion="Reconcile manually",
                retryable=False,
            )
        )

    @server.command(
        name="item-create-gated-undo",
        description="Create item whose undo requires approval",
        input_schema=_NameInput,
        mutation=True,
        expose=mcp_expose,
    )
    async def item_create_gated_undo(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        track(f"item-create-gated-undo:{inp.name}", getattr(context, "idempotency_key", None))
        return success(
            {"name": inp.name},
            undo_command="item-delete-gated",
            undo_args={"name": inp.name},
        )

    @server.command(
        name="item-delete-gated",
        description="Approval-gated undo",
        input_schema=_NameInput,
        mutation=True,
        approval="required",
        expose=mcp_expose,
    )
    async def item_delete_gated(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        track(f"item-delete-gated:{inp.name}", getattr(context, "idempotency_key", None))
        return success({"deleted": inp.name})

    @server.command(
        name="item-read",
        description="Read-only command without undo",
        input_schema=_NameInput,
        mutation=False,
        expose=mcp_expose,
    )
    async def item_read(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        track(f"item-read:{inp.name}", getattr(context, "idempotency_key", None))
        return success({"name": inp.name})

    @server.command(
        name="item-unset-no-undo",
        description="Command with mutation unset and no undo",
        input_schema=_NameInput,
        expose=mcp_expose,
    )
    async def item_unset_no_undo(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        track(f"item-unset-no-undo:{inp.name}", getattr(context, "idempotency_key", None))
        return success({"name": inp.name})

    @server.command(
        name="item-fail",
        description="Always fails",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_fail(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        async def _run() -> CommandResult:
            track(f"item-fail:{inp.name}", getattr(context, "idempotency_key", None))
            return failure(
                CommandError(
                    code="CONFLICT",
                    message=f"Failed on {inp.name}",
                    suggestion="Resolve conflict and retry",
                )
            )

        return await with_concurrency(_run)

    @server.command(
        name="item-refuse",
        description="Relays a refusal nobody may retry",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_refuse(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        async def _run() -> CommandResult:
            track(f"item-refuse:{inp.name}", getattr(context, "idempotency_key", None))
            return failure(
                CommandError(
                    code="IDEMPOTENCY_IN_PROGRESS",
                    message=f"Failed on {inp.name}",
                    suggestion="Check the other call",
                    retryable=False,
                )
            )

        return await with_concurrency(_run)

    @server.command(
        name="item-fail-once",
        description="First call fails with a retryable error",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_fail_once(
        inp: _NameInput, context: CommandContext | None = None
    ) -> CommandResult:
        nonlocal failed_once
        track(f"item-fail-once:{inp.name}", getattr(context, "idempotency_key", None))
        if failed_once:
            return success({"name": inp.name})
        failed_once = True
        return failure(
            CommandError(
                code="SERVICE_UNAVAILABLE",
                message=f"Unavailable for {inp.name}",
                suggestion="Try again",
                retryable=True,
            )
        )

    @server.command(
        name="item-hold",
        description="Still running while a call's `during` calls are sent",
        input_schema=_NameInput,
        mutation=True,
        idempotency="keyed",
        expose=mcp_expose,
    )
    async def item_hold(inp: _NameInput, context: CommandContext | None = None) -> CommandResult:
        track(f"item-hold:{inp.name}", getattr(context, "idempotency_key", None))
        during, hold["during"] = hold["during"], None
        if during is not None:
            await during()
        return success({"name": inp.name})

    return {
        "server": server,
        "hold": hold,
        "executed": executed,
        "idempotency_keys": idempotency_keys,
        "get_peak_concurrency": lambda: peak_concurrency,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("tc", VECTORS["envelopeRejections"], ids=lambda tc: tc["id"])
async def test_envelope_rejection_vectors(tc: dict[str, Any]) -> None:
    harness = _create_fixture_harness()
    result: BatchResult = await harness["server"].execute("afd-batch", tc["request"])
    assert result.success is False
    assert result.error is not None
    assert result.error.code == tc["expectCode"]
    assert result.results == []
    assert harness["executed"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("tc", VECTORS["execution"], ids=lambda tc: tc["id"])
async def test_execution_vectors(tc: dict[str, Any]) -> None:
    harness = _create_fixture_harness()
    ctx = (
        CommandContext(idempotency_key=tc["idempotencyKey"])
        if tc.get("idempotencyKey")
        else CommandContext()
    )
    result: BatchResult = await harness["server"].execute("afd-batch", tc["request"], ctx)
    wire = result.model_dump(by_alias=True, exclude_none=True)

    exp = tc["expect"]
    assert result.success is exp["success"]
    if "errorCode" in exp:
        assert result.error is not None
        assert result.error.code == exp["errorCode"]
    if "resultsLength" in exp:
        assert len(result.results) == exp["resultsLength"]
    for idx in exp.get("skippedIndices", []):
        assert result.results[idx].result.error is not None
        assert result.results[idx].result.error.code == "COMMAND_SKIPPED"
        assert result.results[idx].duration_ms == 0
    if "peakConcurrency" in exp:
        assert harness["get_peak_concurrency"]() <= exp["peakConcurrency"]
    assert wire["summary"] == exp["summary"]
    for key in exp.get("omitSummaryKeys", []):
        assert key not in wire["summary"]
    if "executed" in exp:
        assert harness["executed"] == exp["executed"]
    if "idempotencyKeys" in exp:
        assert harness["idempotency_keys"] == exp["idempotencyKeys"]


async def _run_sequence_call(harness: dict[str, Any], call: dict[str, Any]) -> None:
    executed: list[str] = harness["executed"]
    # What the call around this one has run so far, kept out of this call's list.
    outer = executed.copy()
    executed.clear()
    if "during" in call:

        async def during() -> None:
            for inner in call["during"]:
                await _run_sequence_call(harness, inner)

        harness["hold"]["during"] = during
    result: BatchResult = await harness["server"].execute(
        "afd-batch", call["request"], CommandContext(idempotency_key=call["idempotencyKey"])
    )
    assert harness["hold"]["during"] is None
    exp = call["expect"]
    assert result.success is exp["success"]
    assert len(result.results) == exp.get("resultsLength", len(call["request"]["commands"]))
    if "errorCode" in exp:
        assert result.error is not None
        assert result.error.code == exp["errorCode"]
        assert (result.error.details or {}).get("reason") == exp.get("errorReason")
        assert result.error.retryable is exp["retryable"]
        assert (result.error.details or {}).get("meta") == exp.get("errorMeta")
        if "recovery" in exp:
            wire = result.error.model_dump(by_alias=True, exclude_none=True)
            assert wire["recovery"] == exp["recovery"]
        assert exp["suggestionContains"] in (result.error.suggestion or "")
    else:
        assert result.error is None
    assert result.model_dump(by_alias=True, exclude_none=True)["summary"] == exp["summary"]
    assert executed == exp["executed"]
    executed[:] = outer


@pytest.mark.asyncio
@pytest.mark.parametrize("tc", VECTORS["sequences"], ids=lambda tc: tc["id"])
async def test_sequence_vectors(tc: dict[str, Any]) -> None:
    harness = _create_fixture_harness()
    for call in tc["calls"]:
        await _run_sequence_call(harness, call)


async def _run_atomic(*commands: str, key: str | None) -> BatchResult:
    """Run ``commands`` as entries c0, c1, ... of one atomic batch on a fresh host."""
    request = {
        "commands": [
            {"id": f"c{i}", "command": name, "input": {"name": f"c{i}"}}
            for i, name in enumerate(commands)
        ],
        "options": {"atomic": True},
    }
    return await _create_fixture_harness()["server"].execute(
        "afd-batch", request, CommandContext(idempotency_key=key)
    )


@pytest.mark.asyncio
async def test_unkeyed_rollback_keeps_its_retry_advice() -> None:
    result = await _run_atomic("item-create", "item-fail-once", key=None)
    assert result.error is not None
    assert result.summary.rolled_back == 1
    assert (
        result.error.message
        == "Atomic batch failed at c1 (item-fail-once): rolled back 1 prior command"
    )
    assert result.error.suggestion == "Try again"
    assert result.error.retryable is True


@pytest.mark.asyncio
async def test_keyed_batch_stays_retryable_when_no_undo_was_started() -> None:
    result = await _run_atomic("item-fail-once", key="req-advice")
    assert result.error is not None
    assert result.error.suggestion == "Try again"
    assert result.error.retryable is True

    # The rollback stopped at an entry without an undo, before any undo call (A8).
    result = await _run_atomic("item-unset-no-undo", "item-fail-once", key="req-advice")
    assert result.error is not None
    assert (
        result.error.suggestion
        == "Check which entries are in effect, and send only the missing ones with a new idempotency key"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["item-create-bad-undo", "item-create-gated-undo"])
async def test_keyed_partial_rollback_names_entries_to_reconcile_first(command: str) -> None:
    keyed = await _run_atomic("item-create", command, "item-fail-once", key="req-advice")
    assert keyed.error is not None
    assert keyed.summary.not_rolled_back == ["c1", "c0"]
    assert keyed.error.retryable is False
    assert "reconcile c1, c0 first" in keyed.error.message
    assert "new idempotency key" in (keyed.error.suggestion or "")

    unkeyed = await _run_atomic("item-create", command, "item-fail-once", key=None)
    assert unkeyed.error is not None
    assert "first" not in unkeyed.error.message
    assert unkeyed.error.suggestion == "Reconcile entries not rolled back (c1, c0) before retrying"


@pytest.mark.asyncio
async def test_keyed_uncertain_outcomes_ask_for_a_new_key() -> None:
    async def attempt(
        trigger: str,
        undo_seconds: float = 0,
        check_undo: Any = None,
        key: str | None = "req-advice",
    ) -> BatchResult:
        async def runner(name: str, _input: Any, _ctx: Any) -> CommandResult:
            if name == "create":
                return success({}, undo_command="undo")
            if name == "undo":
                await asyncio.sleep(undo_seconds)
                return success({})
            return failure(CommandError(code=trigger, message="Failed", retryable=True))

        return await execute_batch(
            {
                "commands": [{"id": "c0", "command": "create"}, {"id": "c1", "command": "fail"}],
                "options": {"atomic": True, **({"timeout": 200} if undo_seconds else {})},
            },
            runner,
            CommandContext(idempotency_key=key),
            ExecutorOptions(validate_command=lambda *_args: None, check_undo=check_undo),
        )

    timed_out = await attempt("SERVICE_UNAVAILABLE", undo_seconds=1.0)
    assert timed_out.error is not None
    assert timed_out.summary.not_rolled_back == ["c0"]
    assert timed_out.error.retryable is False
    assert "reconcile c0 first" in timed_out.error.message
    assert "new idempotency key" in (timed_out.error.suggestion or "")

    # Refused by the host's own check, before the undo command runs.
    refusal = CommandError(code="CONFIRMATION_REQUIRED", message="Confirm first")
    refused = await attempt("SERVICE_UNAVAILABLE", check_undo=lambda *_args: refusal)
    assert refused.error is not None
    assert refused.summary.not_rolled_back == ["c0"]
    assert "new idempotency key" in (refused.error.suggestion or "")

    for code in (
        "COMMAND_CANCELLED",
        "TIMEOUT",
        "COMMAND_EXECUTION_ERROR",
        "OUTCOME_UNKNOWN",
        "IDEMPOTENCY_IN_PROGRESS",
    ):
        uncertain = await attempt(code)
        assert uncertain.error is not None
        assert uncertain.summary.rolled_back == 1
        assert uncertain.error.retryable is False
        assert uncertain.error.suggestion == (
            "Check whether c1 (fail) took effect, then send the batch again with a new "
            "idempotency key if nothing it did is still in effect"
        ), code

    certain = await attempt("SERVICE_UNAVAILABLE")
    assert certain.error is not None
    assert certain.error.suggestion == (
        "Resolve the failure in the result of c1 (fail), then send the batch again with a new "
        "idempotency key"
    )
    assert certain.error.retryable is False

    unkeyed = await attempt("TIMEOUT", key=None)
    assert unkeyed.error is not None
    assert unkeyed.error.suggestion == "Fix the failing command and retry the atomic batch"
    assert unkeyed.error.retryable is True


@pytest.mark.asyncio
async def test_ordinary_batch_unknown_option_preserves_main_behavior() -> None:
    """Python keeps extra='forbid' on BatchOptions as on main (FM rule 5)."""
    harness = _create_fixture_harness()
    result: BatchResult = await harness["server"].execute(
        "afd-batch",
        {
            "commands": [{"id": "c0", "command": "item-create", "input": {"name": "a"}}],
            "options": {"maxFailures": 2},
        },
    )
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "INVALID_BATCH_REQUEST"
    assert harness["executed"] == []


@pytest.mark.asyncio
async def test_bare_execute_batch_refuses_atomic_with_unsupported_option() -> None:
    calls: list[str] = []

    async def runner(name: str, _input: Any, _ctx: Any) -> CommandResult:
        calls.append(name)
        return success({})

    result = await execute_batch(
        {
            "commands": [{"id": "c0", "command": "item-create", "input": {"name": "a"}}],
            "options": {"atomic": True},
        },
        runner,
    )
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "UNSUPPORTED_OPTION"
    assert result.results == []
    assert calls == []


@pytest.mark.asyncio
async def test_deadlines_and_uncertain_outcome_on_timeout() -> None:
    calls: list[str] = []
    server = create_server("atomic-timeout", "1.0.0")

    @server.command(
        name="fast-create", description="Fast", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def fast_create(_input: Any) -> CommandResult:
        calls.append("fast-create")
        return success({"ok": True}, undo_command="fast-undo", undo_args={})

    @server.command(
        name="fast-undo", description="Undo", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def fast_undo(_input: Any) -> CommandResult:
        calls.append("fast-undo")
        return success({"undone": True})

    @server.command(
        name="slow-write", description="Slow", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def slow_write(_input: Any) -> CommandResult:
        calls.append("slow-write")
        await asyncio.sleep(0.25)
        return success({"late": True})

    result: BatchResult = await server.execute(
        "afd-batch",
        {
            "commands": [
                {"id": "c0", "command": "fast-create", "input": {}},
                {"id": "c1", "command": "slow-write", "input": {}},
            ],
            "options": {"atomic": True, "timeout": 40},
        },
    )
    assert result.success is False
    assert result.results[1].result.error is not None
    assert result.results[1].result.error.code == "BATCH_TIMEOUT"
    assert result.error is not None
    assert result.error.code == "BATCH_TIMEOUT"
    assert "may still have taken effect" in result.reasoning
    assert "may still have taken effect" in result.error.message
    assert result.error.retryable is False
    assert result.summary.atomic is True
    assert result.summary.rolled_back == 0
    assert result.summary.not_rolled_back == ["c0"]
    assert calls == ["fast-create", "slow-write"]


@pytest.mark.asyncio
async def test_cancellation_pre_and_mid_batch_uncertain_outcome() -> None:
    harness = _create_fixture_harness()
    cancel = asyncio.Event()
    cancel.set()
    pre: BatchResult = await harness["server"].execute(
        "afd-batch",
        {
            "commands": [{"id": "c0", "command": "item-create", "input": {"name": "a"}}],
            "options": {"atomic": True},
        },
        CommandContext(cancel=cancel),
    )
    assert pre.success is False
    assert pre.error is not None
    assert pre.error.code == "COMMAND_CANCELLED"
    assert pre.results == []
    assert harness["executed"] == []

    # Cancelled in-flight entry keeps COMMAND_CANCELLED and notes uncertain outcome (FM Addition 1).
    cancel_mid = asyncio.Event()
    server = create_server("atomic-cancel", "1.0.0")

    @server.command(
        name="cancel-write", description="Cancels", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def cancel_write(_input: Any) -> CommandResult:
        cancel_mid.set()
        return failure(
            CommandError(
                code="COMMAND_CANCELLED",
                message="Cancelled in flight",
                suggestion="Check state",
                retryable=False,
            )
        )

    mid: BatchResult = await server.execute(
        "afd-batch",
        {
            "commands": [{"id": "c0", "command": "cancel-write", "input": {}}],
            "options": {"atomic": True},
        },
        CommandContext(cancel=cancel_mid),
    )
    assert mid.success is False
    assert mid.results[0].result.error is not None
    assert mid.results[0].result.error.code == "COMMAND_CANCELLED"
    assert mid.error is not None
    assert mid.error.code == "COMMAND_CANCELLED"
    assert "may still have taken effect" in mid.reasoning
    assert mid.error.retryable is False


@pytest.mark.asyncio
async def test_mcp_advertisement_confirmations_and_scopes_on_undo() -> None:
    calls: list[str] = []
    server = create_server("atomic-confirm", "1.0.0", confirmations="enforce")

    @server.command(
        name="item-create", description="Create", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def item_create(_input: Any) -> CommandResult:
        calls.append("create")
        return success({"ok": True}, undo_command="item-undo-confirm", undo_args={})

    @server.command(
        name="item-undo-confirm",
        description="Undo requiring confirmation",
        mutation=True,
        confirm_prompt="Confirm undo?",
        expose=ExposeOptions(mcp=True),
    )
    async def item_undo_confirm(_input: Any) -> CommandResult:
        calls.append("undo-confirm")
        return success({"undone": True})

    @server.command(
        name="item-fail", description="Fail", mutation=True, expose=ExposeOptions(mcp=True)
    )
    async def item_fail(_input: Any) -> CommandResult:
        calls.append("fail")
        return failure(CommandError(code="CONFLICT", message="boom", suggestion="retry"))

    # Contract advertisement includes atomic-batch 1.0 and afd-batch schema includes options.atomic.
    contract = parse_server_contract({"dev.afd/contract": server._server_contract(None)})
    assert contract is not None
    assert contract.profiles["atomic-batch"].version == "1.0"
    tools = server.get_tool_definitions()
    batch_tool = next(t for t in tools if t["name"] == "afd-batch")
    assert (
        batch_tool["inputSchema"]["properties"]["options"]["properties"]["atomic"]["type"]
        == "boolean"
    )

    # Unconfirmed undo stops rollback under confirmations="enforce".
    res: BatchResult = await server.execute(
        "afd-batch",
        {
            "commands": [
                {"id": "c0", "command": "item-create", "input": {}},
                {"id": "c1", "command": "item-fail", "input": {}},
            ],
            "options": {"atomic": True},
        },
    )
    assert res.success is False
    assert res.summary.atomic is True
    assert res.summary.rolled_back == 0
    assert res.summary.not_rolled_back == ["c0"]
    assert calls == ["create", "fail"]

    # Static OAuth scope enforcement on undo (A9).
    scope_calls: list[str] = []
    scoped_server = create_server("atomic-scope", "1.0.0")

    @scoped_server.command(
        name="s-create",
        description="Create",
        mutation=True,
        scopes=["todo:write"],
        expose=ExposeOptions(mcp=True),
    )
    async def s_create(_input: Any) -> CommandResult:
        scope_calls.append("s-create")
        return success({"ok": True}, undo_command="s-delete-admin", undo_args={})

    @scoped_server.command(
        name="s-delete-admin",
        description="Admin undo",
        mutation=True,
        scopes=["todo:admin"],
        expose=ExposeOptions(mcp=True),
    )
    async def s_delete_admin(_input: Any) -> CommandResult:
        scope_calls.append("s-delete-admin")
        return success({"deleted": True})

    @scoped_server.command(
        name="s-fail",
        description="Fail",
        mutation=True,
        scopes=["todo:write"],
        expose=ExposeOptions(mcp=True),
    )
    async def s_fail(_input: Any) -> CommandResult:
        scope_calls.append("s-fail")
        return failure(CommandError(code="CONFLICT", message="boom", suggestion="retry"))

    creds = Credentials(
        subject="u1",
        issuer="https://auth.example.test",
        client_id="c1",
        resource="https://example.test/mcp",
        scopes=("todo:write",),
        issued_at=100,
        expires_at=9999999999,
    )
    authority = ScopeAuthority(
        required_scopes=(),
        resolver=None,
        filter_tools_by_scope=False,
        commands=scoped_server.list_exposed_commands(interface="mcp"),
        tool_strategy="individual",
        group_by_fn=None,
        resource=ProtectedResource(
            resource="https://example.test/mcp",
            authorization_servers=("https://auth.example.test",),
            metadata_urls=(),
            metadata_paths=(),
            scopes_supported=("todo:write", "todo:admin"),
            resource_name="atomic-scope",
            require_bound_tokens=False,
        ),
    )
    view = authority.view(creds)
    ctx = CommandContext()
    ctx._scope_view = view  # type: ignore[attr-defined]
    scoped_res: BatchResult = await scoped_server.execute(
        "afd-batch",
        {
            "commands": [
                {"id": "c0", "command": "s-create", "input": {}},
                {"id": "c1", "command": "s-fail", "input": {}},
            ],
            "options": {"atomic": True},
        },
        ctx,
    )
    assert scoped_res.success is False
    assert scoped_res.summary.rolled_back == 0
    assert scoped_res.summary.not_rolled_back == ["c0"]
    assert scope_calls == ["s-create", "s-fail"]


@pytest.mark.asyncio
async def test_client_batch_refuses_unsupported_host_and_cli_formats_summary() -> None:
    calls: list[tuple[str, dict[str, Any]]] = []

    class _FakeTransport:
        def __init__(self, advertise_atomic: bool) -> None:
            self.advertise_atomic = advertise_atomic
            self.server_contract = None
            self.state = TransportState.CONNECTED

        def is_connected(self) -> bool:
            return True

        async def list_tools(self) -> list[dict[str, Any]]:
            props: dict[str, Any] = {"stopOnError": {"type": "boolean"}}
            if self.advertise_atomic:
                props["atomic"] = {"type": "boolean"}
            return [
                {
                    "name": "afd-batch",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "commands": {"type": "array"},
                            "options": {"type": "object", "properties": props},
                        },
                    },
                }
            ]

        async def call_tool(self, name: str, args: dict[str, Any], **_kw: Any) -> dict[str, Any]:
            calls.append((name, args))
            return {
                "success": True,
                "results": [],
                "summary": {
                    "total": 0,
                    "successCount": 0,
                    "failureCount": 0,
                    "skippedCount": 0,
                    "atomic": True,
                    "rolledBack": 0,
                    "notRolledBack": [],
                },
                "timing": {"totalMs": 1, "averageMs": 0, "startedAt": "s", "completedAt": "c"},
                "confidence": 1,
                "reasoning": "ok",
            }

    client_old = McpClient(
        McpClientConfig(url="http://localhost:1/mcp"), transport=_FakeTransport(False)
    )
    client_old._state = TransportState.CONNECTED
    refused = await client_old.batch(
        [{"command": "item-create", "input": {"name": "a"}}],
        {"atomic": True},
    )
    assert refused["success"] is False
    assert refused["error"]["code"] == "UNSUPPORTED_OPTION"
    assert calls == []

    client_new = McpClient(
        McpClientConfig(url="http://localhost:1/mcp"), transport=_FakeTransport(True)
    )
    client_new._state = TransportState.CONNECTED
    ok = await client_new.batch(
        [{"command": "item-create", "input": {"name": "a"}}],
        {"atomic": True},
    )
    assert ok["success"] is True
    assert len(calls) == 1
    assert calls[0][0] == "afd-batch"

    lines = "\n".join(
        batch_text(
            {
                "success": False,
                "results": [],
                "summary": {
                    "total": 2,
                    "successCount": 1,
                    "failureCount": 1,
                    "skippedCount": 0,
                    "atomic": True,
                    "rolledBack": 0,
                    "notRolledBack": ["c0"],
                },
                "timing": {"totalMs": 2, "averageMs": 1, "startedAt": "s", "completedAt": "c"},
                "confidence": 0,
                "reasoning": "Atomic batch failed",
                "error": {"code": "CONFLICT", "message": "boom", "suggestion": "reconcile"},
            }
        )
    )
    assert "Atomic:" in lines
    assert "Rolled back: 0" in lines
    assert "Not rolled back:" in lines
    assert "c0" in lines


def test_positional_stream_executor_options_compat() -> None:
    from afd.core.command_execution import StreamExecutorOptions

    stream_opts = StreamExecutorOptions(False, 500, 16, 3000)
    assert stream_opts.timeout == 3000
    assert stream_opts.validate_command is None


@pytest.mark.asyncio
async def test_undo_clears_ambient_up_front_approval() -> None:
    from afd.core.commands import ExposeOptions
    from afd.server.approval_relay import (
        NEVER_ASKS,
        UpFrontApproval,
        bind_approval_relay,
        current_up_front_approval,
    )

    mcp = ExposeOptions(mcp=True)
    server = create_server(
        "undo-approval-clear",
        version="1.0.0",
        middleware=[create_approval_middleware(secret="a" * 32)],
    )
    saw_up_front_on_undo: list[bool] = []

    @server.command(name="step-write", description="Write", mutation=True, expose=mcp)
    async def _step_write(inp: dict[str, Any]) -> CommandResult[Any]:
        return success({"ok": True}, undo_command="step-undo", undo_args={})

    @server.command(name="step-undo", description="Undo", mutation=True, expose=mcp)
    async def _step_undo(inp: dict[str, Any]) -> CommandResult[Any]:
        saw_up_front_on_undo.append(current_up_front_approval() is not None)
        return success({"undone": True})

    @server.command(name="step-fail", description="Fail", mutation=True, expose=mcp)
    async def _step_fail(inp: dict[str, Any]) -> CommandResult[Any]:
        return failure(CommandError(code="CONFLICT", message="boom", suggestion="retry"))

    ambient_up_front = UpFrontApproval(
        NEVER_ASKS,
        "afd-batch",
        {},
        lambda _name, _ctx: True,
        lambda _name, inp, _ctx: (True, inp),
    )
    with bind_approval_relay(NEVER_ASKS, up_front=ambient_up_front):
        res_undo = await server.execute_batch(
            {
                "commands": [
                    {"id": "c0", "command": "step-write", "input": {}},
                    {"id": "c1", "command": "step-fail", "input": {}},
                ],
                "options": {"atomic": True},
            },
            CommandContext(extra={"interface": "mcp"}),
        )
    assert res_undo.success is False
    assert res_undo.summary.rolled_back == 1
    assert res_undo.summary.not_rolled_back == []
    assert saw_up_front_on_undo == [False]


@pytest.mark.asyncio
async def test_keyed_principal_failure_stops_atomic_preflight() -> None:
    from afd.core.commands import ExposeOptions
    from afd.server.idempotency_step import IdempotencyCaller, IdempotencyOptions

    mcp = ExposeOptions(mcp=True)
    idem_calls: list[str] = []
    idem_server = create_server(
        "idem-preflight",
        version="1.0.0",
        idempotency=IdempotencyOptions(),
    )

    @idem_server.command(name="first-write", description="First", mutation=True, expose=mcp)
    async def _first_write(inp: dict[str, Any]) -> CommandResult[Any]:
        idem_calls.append("first-write")
        return success({"ok": True})

    @idem_server.command(
        name="second-keyed",
        description="Keyed",
        mutation=True,
        idempotency="keyed",
        expose=mcp,
    )
    async def _second_keyed(inp: dict[str, Any]) -> CommandResult[Any]:
        idem_calls.append("second-keyed")
        return success({"ok": True})

    idem_ctx = CommandContext(idempotency_key="k-no-principal", extra={"interface": "mcp"})
    idem_ctx._idempotency_caller = IdempotencyCaller(kind="unidentified")
    idem_res = await idem_server.execute_batch(
        {
            "commands": [
                {"id": "c0", "command": "first-write", "input": {}},
                {"id": "c1", "command": "second-keyed", "input": {}},
            ],
            "options": {"atomic": True},
        },
        idem_ctx,
    )
    assert idem_res.success is False
    assert idem_res.error is not None
    assert idem_res.error.code == "UNAUTHORIZED"
    assert idem_res.results == []
    assert idem_calls == []


@pytest.mark.asyncio
async def test_afd_batch_preserves_caller_signal() -> None:
    from afd.core.commands import ExposeOptions

    mcp = ExposeOptions(mcp=True)
    sig_calls: list[str] = []
    sig_server = create_server("sig-batch", version="1.0.0")

    @sig_server.command(name="sig-write", description="Write", mutation=True, expose=mcp)
    async def _sig_write(inp: dict[str, Any]) -> CommandResult[Any]:
        sig_calls.append("sig-write")
        return success({"ok": True})

    sig_event = asyncio.Event()
    sig_event.set()
    sig_res = await sig_server.execute(
        "afd-batch",
        {
            "commands": [{"id": "c0", "command": "sig-write", "input": {}}],
            "options": {"atomic": True},
        },
        CommandContext(signal=sig_event),
    )
    assert sig_res.success is False
    assert sig_res.error is not None
    assert sig_res.error.code == "COMMAND_CANCELLED"
    assert sig_calls == []


@pytest.mark.asyncio
async def test_tool_info_detection_and_generic_call_tool_guard() -> None:
    from afd.client import tools_advertise_atomic_batch
    from afd.transports.base import ToolInfo

    tool_with_atomic = ToolInfo(
        name="afd-batch",
        description="Batch",
        input_schema={
            "type": "object",
            "properties": {
                "commands": {"type": "array"},
                "options": {"type": "object", "properties": {"atomic": {"type": "boolean"}}},
            },
        },
    )
    tool_without_atomic = ToolInfo(
        name="afd-batch",
        description="Batch",
        input_schema={
            "type": "object",
            "properties": {
                "commands": {"type": "array"},
                "options": {"type": "object", "properties": {}},
            },
        },
    )
    assert tools_advertise_atomic_batch([tool_with_atomic]) is True
    assert tools_advertise_atomic_batch([tool_without_atomic]) is False

    sent_calls: list[str] = []

    class _ToolInfoTransport:
        server_contract = None
        state = TransportState.CONNECTED

        def is_connected(self) -> bool:
            return True

        async def list_tools(self) -> list[ToolInfo]:
            return [tool_without_atomic]

        async def call_tool(self, name: str, args: dict[str, Any], **_kw: Any) -> Any:
            sent_calls.append(name)
            return {}

    raw_client = McpClient(
        McpClientConfig(url="http://localhost:1/mcp"), transport=_ToolInfoTransport()
    )
    raw_client._state = TransportState.CONNECTED
    raw_refused = await raw_client.call_tool(
        "afd-batch",
        {"commands": [{"command": "sig-write", "input": {}}], "options": {"atomic": True}},
    )
    assert raw_refused["success"] is False
    assert raw_refused["error"]["code"] == "UNSUPPORTED_OPTION"
    assert sent_calls == []


@pytest.mark.asyncio
async def test_direct_router_enforces_host_verified_undo_without_relay() -> None:
    from afd.core.commands import ExposeOptions
    from afd.server.tool_router import ToolRouterDeps, create_tool_router

    mcp = ExposeOptions(mcp=True)
    hv_calls: list[str] = []
    hv_server = create_server("hv-direct-router", version="1.0.0")

    @hv_server.command(name="hv-write", description="Write", mutation=True, expose=mcp)
    async def _hv_write(inp: dict[str, Any]) -> CommandResult[Any]:
        hv_calls.append("write")
        return success({"ok": True}, undo_command="hv-undo", undo_args={})

    @hv_server.command(
        name="hv-undo",
        description="HV undo",
        mutation=True,
        confirmation_mode="host-verified",
        expose=mcp,
    )
    async def _hv_undo(inp: dict[str, Any]) -> CommandResult[Any]:
        hv_calls.append("hv-undo")
        return success({"undone": True})

    @hv_server.command(name="hv-fail", description="Fail", mutation=True, expose=mcp)
    async def _hv_fail(inp: dict[str, Any]) -> CommandResult[Any]:
        hv_calls.append("fail")
        return failure(CommandError(code="CONFLICT", message="boom", suggestion="retry"))

    direct_router = create_tool_router(
        ToolRouterDeps(
            execute_command=hv_server.execute,
            execute_batch=hv_server.execute_batch,
            execute_pipeline=hv_server._execute_pipeline,
            commands=hv_server.list_commands(),
            tool_strategy="individual",
            confirmations=None,
            human_relay=None,
        )
    )
    hv_res = await direct_router(
        "afd-batch",
        {
            "commands": [
                {"id": "c0", "command": "hv-write", "input": {}},
                {"id": "c1", "command": "hv-fail", "input": {}},
            ],
            "options": {"atomic": True},
        },
    )
    assert hv_res.success is False
    assert hv_res.summary.not_rolled_back == ["c0"]
    assert hv_calls == ["write", "fail"]


@pytest.mark.asyncio
async def test_atomic_limit_deadline_and_check_undo_regressions() -> None:
    import time

    from afd.core.command_execution import ExecutorOptions
    from afd.core.command_execution import execute_batch as core_execute_batch

    limit_res = await core_execute_batch(
        {"commands": [{"command": "a"}, {"command": "b"}], "options": {"atomic": True}},
        lambda n, i, c: asyncio.sleep(0, result=success({})),
        options=ExecutorOptions(max_batch_size=1, validate_command=lambda n, i, c: None),
    )
    assert limit_res.success is False
    assert limit_res.summary.atomic is True
    assert limit_res.summary.rolled_back == 0
    assert limit_res.summary.not_rolled_back == []

    async def _blocking_handler(name: str, inp: Any, ctx: Any) -> CommandResult[Any]:
        time.sleep(0.04)
        return success({"late": True})

    late_res = await core_execute_batch(
        {"commands": [{"id": "c0", "command": "slow"}], "options": {"atomic": True, "timeout": 15}},
        _blocking_handler,
        options=ExecutorOptions(validate_command=lambda n, i, c: None),
    )
    assert late_res.success is False
    assert late_res.results[0].result.error is not None
    assert late_res.results[0].result.error.code == "BATCH_TIMEOUT"

    async def _slow_validator(name: str, inp: Any, ctx: Any) -> CommandError | None:
        await asyncio.sleep(0.06)
        return None

    val_to_res = await core_execute_batch(
        {"commands": [{"id": "c0", "command": "op"}], "options": {"atomic": True, "timeout": 20}},
        lambda n, i, c: asyncio.sleep(0, result=success({})),
        options=ExecutorOptions(validate_command=_slow_validator),
    )
    assert val_to_res.success is False
    assert val_to_res.error is not None
    assert val_to_res.error.code == "BATCH_TIMEOUT"
    assert val_to_res.results == []

    async def _throwing_check(u: str, a: Any, c: Any) -> CommandError | None:
        raise RuntimeError("check boom")

    chk_res = await core_execute_batch(
        {
            "commands": [{"id": "c0", "command": "ok"}, {"id": "c1", "command": "fail"}],
            "options": {"atomic": True},
        },
        lambda n, i, c: asyncio.sleep(
            0,
            result=success({}, undo_command="u", undo_args={})
            if n == "ok"
            else failure(CommandError(code="CONFLICT", message="boom", suggestion="retry")),
        ),
        options=ExecutorOptions(
            validate_command=lambda n, i, c: None,
            check_undo=_throwing_check,
        ),
    )
    assert chk_res.success is False
    assert chk_res.summary.not_rolled_back == ["c0"]


@pytest.mark.asyncio
async def test_router_scope_refusal_stamps_atomic_summary() -> None:
    from afd.core.commands import ExposeOptions
    from afd.server.tool_router import ToolRouterDeps, create_tool_router

    mcp = ExposeOptions(mcp=True)
    srv = create_server("scope-refusal-atomic", version="1.0.0")

    @srv.command(name="item-write", description="Write", mutation=True, expose=mcp)
    async def _w(inp: dict[str, Any]) -> CommandResult[Any]:
        return success({})

    class _DenyView:
        def decide_call(self, tool_name: str, args: Any, active_context: Any = None) -> Any:
            return type("_Forbidden", (), {"forbidden": ("todo:write",)})()

        def insufficient_scope(self, missing: Any) -> CommandError:
            return CommandError(
                code="INSUFFICIENT_SCOPE",
                message="Missing scope",
                suggestion="Request todo:write",
                retryable=False,
            )

    router = create_tool_router(
        ToolRouterDeps(
            execute_command=srv.execute,
            execute_batch=srv.execute_batch,
            execute_pipeline=srv._execute_pipeline,
            commands=srv.list_commands(),
            tool_strategy="individual",
            get_scope_view=lambda: _DenyView(),
        )
    )
    refused = await router(
        "afd-batch",
        {"commands": [{"command": "item-write", "input": {}}], "options": {"atomic": True}},
    )
    assert refused.success is False
    assert refused.error is not None
    assert refused.error.code == "INSUFFICIENT_SCOPE"
    assert refused.summary.atomic is True
    assert refused.summary.rolled_back == 0
    assert refused.summary.not_rolled_back == []
