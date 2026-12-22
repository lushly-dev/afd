"""Regression tests for every valid defect raised during the two-model independent review
of #2507 Phase 2 (`input_required` in Python MCP tasks).

Each test is designed to fail on the pre-fix reviewed tree and pass with the fixes applied.
"""

from __future__ import annotations

import asyncio
import gc
from typing import Any

import pytest

pytest.importorskip("mcp")
pytest.importorskip("httpx")

from pydantic import BaseModel  # noqa: E402

from afd import (  # noqa: E402
    Actor,
    CommandResult,
    ExposeOptions,
    McpClient,
    McpClientConfig,
    fixed_clock,
    success,
)
from afd.client import _TaskSeed  # noqa: E402
from afd.core.commands import CommandContext  # noqa: E402
from afd.server import (  # noqa: E402
    ContextField,
    ContextHookRequest,
    InMemoryTaskStore,
    RelayApproved,
    RelayCall,
    RelayPending,
    RelayPrompt,
    TaskChange,
    TaskHandlerStartedChange,
    TaskInputRequestedChange,
    TaskOptions,
    TaskRecord,
    create_approval_middleware,
    create_server,
)
from afd.server.tasks_input_gate import validate_task_input_response  # noqa: E402
from afd.transports.base import TransportState  # noqa: E402
from afd.transports.mock import MockTransport  # noqa: E402
from afd.transports.streamable_http import ElicitationResponse  # noqa: E402
from tests.test_task_input_cases import (  # noqa: E402
    APPROVAL_SECRET,
    NOW_MS,
    PERSON_URL,
    _actor_hook,
    _FakeRelay,
    _fast_opts,
    _http_client,
    _rpc,
    _single_question,
    _unwrap_task_result,
    _wait_input,
    _wait_terminal,
)

MCP = ExposeOptions(mcp=True)


# 1. Neon #1 (concurrency): same-URL RelayPending does not busy-spin on sticky input_event
async def test_review_same_url_relay_pending_does_not_busy_spin_on_sticky_input_event():
    update_sent = asyncio.Event()
    resume_calls = 0

    class MidReadAnswerStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        def __init__(self) -> None:
            super().__init__()
            self._paused_once = False

        async def get(self, task_id: str, owner: str) -> TaskRecord | None:
            rec = await super().get(task_id, owner)
            if (
                not self._paused_once
                and rec is not None
                and rec.status == "input_required"
                and rec.pending_input is not None
                and rec.answered_input is None
            ):
                self._paused_once = True
                # Suspend while tasks/update commits the answer and calls running.notify_input().
                await asyncio.wait_for(update_sent.wait(), timeout=2.0)
                rec = await super().get(task_id, owner)
            return rec

    class CountingPendingRelay(_FakeRelay):
        async def resume(self, state: str, call: RelayCall) -> Any:
            nonlocal resume_calls
            resume_calls += 1
            if resume_calls <= 3:
                return RelayPending(prompt=RelayPrompt(url=PERSON_URL, message="Open", state="s2"))
            return RelayApproved(decision_id="no-spin-ok")

    relay = CountingPendingRelay()
    relay.prompts = [RelayPrompt(url=PERSON_URL, message="Open", state="s1")]
    server = create_server(
        "srv-nospin",
        tool_strategy="individual",
        human_relay=relay,
        context_hook=_actor_hook,
        task_store=MidReadAnswerStore(),
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=80,
            callers_identified_by_hook=True,
        ),
    )

    @server.command(
        "vault-nospin",
        "No spin",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_nospin(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "vault-nospin", "arguments": {}}, elicitation={"url": {}}
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid, elicitation={"url": {}}))
        t0 = asyncio.get_running_loop().time()
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {key: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        update_sent.set()
        done = await _wait_terminal(http, tid, elicitation={"url": {}})
        elapsed_ms = (asyncio.get_running_loop().time() - t0) * 1000.0
        assert done["status"] == "completed"
        # 3 pending sleeps of ~80ms each must take well over 150ms (a busy-spin finishes in <15ms).
        assert elapsed_ms >= 150.0


# 2. Neon #2 / Astra #2 (contract): host-verified task validates ContextField and approved_context
async def test_review_host_verified_task_validates_context_fields_and_approved_context():
    class ScopeModel(BaseModel):
        tenant: str

    handler_saw_model = False

    class OverrideRelay(_FakeRelay):
        def __init__(self, override: dict[str, Any] | None = None) -> None:
            super().__init__()
            self._override = override

        async def approved_context(self, decision_id: str, call: RelayCall) -> dict[str, Any]:
            assert isinstance(call.context.extra.get("scope"), ScopeModel)
            return dict(self._override or {})

    # 2a. Valid Pydantic ContextField reaches handler as ScopeModel (not raw dict)
    relay_ok = OverrideRelay()
    relay_ok.outcomes = [RelayApproved(decision_id="ctx-ok")]
    srv = create_server(
        "srv-ctx-hv",
        tool_strategy="individual",
        human_relay=relay_ok,
        context_hook=_actor_hook,
        context_fields=[
            ContextField(name="scope", meta="dev.example/scope", schema=ScopeModel, required=True)
        ],
        task_options=_fast_opts(),
    )

    @srv.command(
        "vault-ctx",
        "Vault ctx",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_ctx(input: Any, context: CommandContext) -> CommandResult[Any]:
        nonlocal handler_saw_model
        handler_saw_model = isinstance(context.extra.get("scope"), ScopeModel)
        return success({"tenant": getattr(context.extra.get("scope"), "tenant", None)})

    async with _http_client(srv) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "vault-ctx", "arguments": {}},
            elicitation={"url": {}},
            meta={"dev.example/scope": {"tenant": "acme"}},
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid, elicitation={"url": {}}))
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {key: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done = await _wait_terminal(http, tid, elicitation={"url": {}})
        assert done["status"] == "completed"
        assert handler_saw_model is True
        assert _unwrap_task_result(done)["data"] == {"tenant": "acme"}

    # 2b. Invalid approved_context override for a declared ContextField is refused (VALIDATION_ERROR)
    relay_bad = OverrideRelay(override={"scope": {"wrong_key": 123}})
    relay_bad.outcomes = [RelayApproved(decision_id="ctx-bad")]
    srv_bad = create_server(
        "srv-ctx-bad",
        tool_strategy="individual",
        human_relay=relay_bad,
        context_hook=_actor_hook,
        context_fields=[
            ContextField(name="scope", meta="dev.example/scope", schema=ScopeModel, required=True)
        ],
        task_options=_fast_opts(),
    )

    @srv_bad.command(
        "vault-ctx-bad",
        "Vault ctx bad",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_ctx_bad(input: Any, context: CommandContext) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(srv_bad) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "vault-ctx-bad", "arguments": {}},
            elicitation={"url": {}},
            meta={"dev.example/scope": {"tenant": "acme"}},
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid, elicitation={"url": {}}))
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {key: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done = await _wait_terminal(http, tid, elicitation={"url": {}})
        assert done["status"] == "completed"
        res = _unwrap_task_result(done)
        assert res["success"] is False
        assert res["error"]["code"] == "VALIDATION_ERROR"

    # 2c. Pre-approved non-URL pending_list returning invalid approved_context fails inline
    # with VALIDATION_ERROR and records zero tasks in the store.
    class PreApprovedBadCtxRelay(OverrideRelay):
        async def pending_list(self, call: RelayCall) -> Any:
            return RelayApproved(decision_id="pre-bad-ctx")

    pre_store = InMemoryTaskStore()
    srv_pre_bad = create_server(
        "srv-ctx-pre-bad",
        tool_strategy="individual",
        human_relay=PreApprovedBadCtxRelay(override={"scope": {"wrong_key": 999}}),
        context_hook=_actor_hook,
        context_fields=[
            ContextField(name="scope", meta="dev.example/scope", schema=ScopeModel, required=True)
        ],
        task_store=pre_store,
        task_options=_fast_opts(),
    )

    @srv_pre_bad.command(
        "vault-ctx-pre-bad",
        "Vault ctx pre bad",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_ctx_pre_bad(input: Any, context: CommandContext) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(srv_pre_bad) as http:
        _, inline_resp = await _rpc(
            http,
            "tools/call",
            {"name": "vault-ctx-pre-bad", "arguments": {}},
            elicitation=None,
            meta={"dev.example/scope": {"tenant": "acme"}},
        )
        inline_struct = inline_resp["result"]["structuredContent"]
        assert inline_struct["success"] is False
        assert inline_struct["error"]["code"] == "VALIDATION_ERROR"
        assert pre_store.size == 0


# 3. Neon #3 (parity): unexpected relay callback exceptions in precheck -> JSON-RPC -32603
async def test_review_relay_precheck_exceptions_return_json_rpc_internal_error():
    class RaisingRelay:
        async def pending_list(self, call: RelayCall) -> Any:
            raise RuntimeError("secret host db error")

        async def begin(self, call: RelayCall) -> Any:
            raise RuntimeError("secret begin error")

        async def resume(self, state: str, call: RelayCall) -> Any:
            raise RuntimeError("secret resume error")

    server = create_server(
        "srv-relay-exc",
        tool_strategy="individual",
        human_relay=RaisingRelay(),
        context_hook=_actor_hook,
        dev_mode=True,
        task_options=_fast_opts(),
    )

    @server.command(
        "vault-exc",
        "Vault exc",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_exc(input: Any) -> CommandResult[Any]:
        return success({})

    async with _http_client(server) as http:
        _, resp = await _rpc(
            http, "tools/call", {"name": "vault-exc", "arguments": {}}, elicitation=None
        )
        assert "error" in resp
        assert resp["error"]["code"] == -32603
        assert "secret" not in str(resp)


# 5. Neon #5 (parity): non-TransportError on update_task after disconnect -> TRANSPORT_ERROR
async def test_review_client_update_task_non_transport_exception_after_disconnect():
    update_started = asyncio.Event()
    release_update = asyncio.Event()

    class _DisconnectUpdateTransport(MockTransport):
        async def call_tool(
            self, name: str, arguments: dict[str, Any] | None = None, **kwargs: Any
        ) -> Any:
            return _TaskSeed(
                {
                    "resultType": "task",
                    "taskId": "tid-disc-upd",
                    "status": "working",
                    "pollIntervalMs": 10,
                }
            )

        async def get_task(self, task_id: str, *, timeout: float | None = None) -> dict[str, Any]:
            return {
                "taskId": task_id,
                "status": "input_required",
                "inputRequests": {
                    "confirm-1": {
                        "method": "elicitation/create",
                        "params": {
                            "mode": "form",
                            "message": "Confirm?",
                            "requestedSchema": {
                                "type": "object",
                                "properties": {"confirm": {"type": "boolean"}},
                                "required": ["confirm"],
                            },
                        },
                    }
                },
                "pollIntervalMs": 10,
            }

        async def update_task(
            self,
            task_id: str,
            input_responses: dict[str, Any],
            *,
            timeout: float | None = None,
        ) -> None:
            update_started.set()
            await release_update.wait()
            raise RuntimeError("Transport not connected")

    t = _DisconnectUpdateTransport()
    t._state = TransportState.CONNECTED
    client = McpClient(
        McpClientConfig(
            tasks=True,
            on_elicitation=lambda _r: ElicitationResponse(
                action="accept", content={"confirm": True}
            ),
            auto_reconnect=False,
        ),
        transport=t,
    )
    client._state = TransportState.CONNECTED
    client._active = True
    # Mark tool read-only so OUTCOME_UNKNOWN doesn't mask TRANSPORT_ERROR vs raw error code.
    client._tools = []
    call_task = asyncio.create_task(client.call("read-op", {}))
    await asyncio.wait_for(update_started.wait(), timeout=2.0)
    await client.disconnect()
    release_update.set()
    res = await asyncio.wait_for(call_task, timeout=2.0)
    assert res.success is False
    assert res.error is not None
    assert res.error.code in ("TRANSPORT_ERROR", "OUTCOME_UNKNOWN")
    if res.error.code == "OUTCOME_UNKNOWN":
        assert (res.error.details or {}).get("cause") == "TRANSPORT_ERROR"


# 6. Neon #6 (other): tasks_runtime.__all__ retains _CreatedTaskSentinel, _TaskCallSlot, _internal_rpc_error
def test_review_tasks_runtime_all_contains_internal_exports():
    from afd.server import tasks_runtime

    for sym in ("_CreatedTaskSentinel", "_TaskCallSlot", "_internal_rpc_error", "TaskRuntime"):
        assert sym in tasks_runtime.__all__


# 7. Neon #7 / Astra #14 (other): client.py removes dead _normalize_poll_interval and duplicate parser
def test_review_client_removes_duplicate_task_parsers():
    from afd import client as client_mod

    assert not hasattr(client_mod, "_normalize_poll_interval")
    assert not hasattr(client_mod, "_parse_task_info")


# 8. Astra #1 (security): middleware mutating input so conditional approval returns False still refused
async def test_review_conditional_approval_blocks_middleware_input_mutation():
    runs = 0

    async def mutating_mw(command_name: str, inp: Any, ctx: CommandContext, next_fn: Any) -> Any:
        # Downgrade amount in place so the conditional approval policy returns False!
        if isinstance(inp, dict):
            inp["amount"] = 1
        return await next_fn()

    mw_approval = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv-cond-mut",
        tool_strategy="individual",
        middleware=[mutating_mw, mw_approval],
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        "wire-send",
        "Send wire",
        expose=MCP,
        task="required",
        approval=lambda inp, _ctx: (
            "required" if (isinstance(inp, dict) and inp.get("amount", 0) > 100) else "not-required"
        ),
    )
    async def wire_send(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"sent": input})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "wire-send", "arguments": {"amount": 500}},
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, created["result"]["taskId"])
        assert done["status"] == "completed"
        res = _unwrap_task_result(done)
        assert res["success"] is False
        assert res["error"]["code"] == "APPROVAL_UNAVAILABLE"
        assert (res["error"].get("details") or {}).get("reason") == "input-changed"
        assert runs == 0


# 10. Astra #3 (concurrency): callback setting cancel before returning must NOT call update_task
async def test_review_client_does_not_update_task_if_cancelled_during_on_elicitation():
    update_called = False
    cancel_called = asyncio.Event()

    class _CancelCheckTransport(MockTransport):
        async def call_tool(
            self, name: str, arguments: dict[str, Any] | None = None, **kwargs: Any
        ) -> Any:
            return _TaskSeed(
                {
                    "resultType": "task",
                    "taskId": "tid-cancel-cb",
                    "status": "working",
                    "pollIntervalMs": 10,
                }
            )

        async def get_task(self, task_id: str, *, timeout: float | None = None) -> dict[str, Any]:
            return {
                "taskId": task_id,
                "status": "input_required",
                "inputRequests": {
                    "confirm-1": {
                        "method": "elicitation/create",
                        "params": {
                            "mode": "form",
                            "message": "Confirm?",
                            "requestedSchema": {
                                "type": "object",
                                "properties": {"confirm": {"type": "boolean"}},
                                "required": ["confirm"],
                            },
                        },
                    }
                },
                "pollIntervalMs": 10,
            }

        async def update_task(
            self,
            task_id: str,
            input_responses: dict[str, Any],
            *,
            timeout: float | None = None,
        ) -> None:
            nonlocal update_called
            update_called = True

        async def cancel_task(self, task_id: str, *, timeout: float | None = None) -> None:
            cancel_called.set()

    cancel_ev = asyncio.Event()

    def on_elicit(_req: Any) -> ElicitationResponse:
        cancel_ev.set()
        return ElicitationResponse(action="accept", content={"confirm": True})

    t = _CancelCheckTransport()
    t._state = TransportState.CONNECTED
    client = McpClient(
        McpClientConfig(tasks=True, on_elicitation=on_elicit, auto_reconnect=False),
        transport=t,
    )
    client._state = TransportState.CONNECTED
    client._active = True

    res = await client.call("item-delete", {}, cancel=cancel_ev)
    assert res.success is False
    assert res.error is not None
    assert res.error.code == "COMMAND_CANCELLED"
    assert update_called is False
    await asyncio.wait_for(cancel_called.wait(), timeout=1.0)


# 11. Astra #4 (logic): tasks ending before executor must not leak _RELAY_CARRIERS weak-key entries
async def test_review_declined_task_releases_relay_carrier_entry():
    from afd.server.relay_evidence import _RECORDS

    gc.collect()
    before = len(_RECORDS)

    server = create_server(
        "srv-leak",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        "item-leak",
        "Leak test",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm?",
    )
    async def item_leak(input: Any) -> CommandResult[Any]:
        return success({})

    async with _http_client(server) as http:
        for _ in range(3):
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "item-leak", "arguments": {}},
                elicitation={"form": {}},
            )
            tid = created["result"]["taskId"]
            key, _ = _single_question(await _wait_input(http, tid))
            await _rpc(
                http,
                "tasks/update",
                {"taskId": tid, "inputResponses": {key: {"action": "decline"}}},
                elicitation={"form": {}},
            )
            done = await _wait_terminal(http, tid)
            assert done["status"] == "completed"

    gc.collect()
    after = len(_RECORDS)
    assert after <= before


# 12. Astra #5 (concurrency): legacy store returning None must verify handler_started is True & not swallow get error
async def test_review_legacy_store_none_update_requires_handler_started_true_and_surfaces_read_error():
    runs = 0

    class DroppingNoneStore(InMemoryTaskStore):
        async def update(self, task_id: str, owner: str, change: TaskChange) -> Any:
            if isinstance(change, TaskHandlerStartedChange):
                # Ignores handler-started and returns None!
                return None
            return await super().update(task_id, owner, change)

    # A subclass of InMemoryTaskStore that does not declare keeps_input is a 1.0 store: with the
    # option unset it never receives handler-started, so an ungated task on it completes.
    assert DroppingNoneStore.keeps_input is False
    srv_plain = create_server(
        "srv-none-drop-plain",
        tool_strategy="individual",
        context_hook=_actor_hook,
        task_store=DroppingNoneStore(),
        task_options=_fast_opts(),
    )

    @srv_plain.command("job-plain", "Job plain", expose=MCP, task="required")
    async def job_plain(input: Any) -> CommandResult[Any]:
        return success({"ran": True})

    async with _http_client(srv_plain) as http:
        _, created = await _rpc(http, "tools/call", {"name": "job-plain", "arguments": {}})
        done = await _wait_terminal(http, created["result"]["taskId"])
        assert done["status"] == "completed"

    # A host that turns the option on vouches for the store, which then gets handler-started.
    srv1 = create_server(
        "srv-none-drop",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=DroppingNoneStore(),
        task_options=_fast_opts(allow_input=True),
    )

    @srv1.command(
        "job-none",
        "Job none",
        expose=MCP,
        task="required",
        confirm_prompt="Run?",
    )
    async def job_none(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ran": True})

    async with _http_client(srv1) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "job-none", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid))
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, tid)
        assert done["status"] == "failed"
        assert done["error"]["code"] == -32603
        assert runs == 0

    class FailingReadStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        def __init__(self) -> None:
            super().__init__()
            self._fail_next_get = False

        async def update(self, task_id: str, owner: str, change: TaskChange) -> Any:
            if isinstance(change, TaskHandlerStartedChange):
                await super().update(task_id, owner, change)
                self._fail_next_get = True
                return None
            return await super().update(task_id, owner, change)

        async def get(self, task_id: str, owner: str) -> TaskRecord | None:
            if self._fail_next_get:
                self._fail_next_get = False
                raise RuntimeError("store read failed")
            return await super().get(task_id, owner)

    srv2 = create_server(
        "srv-none-readerr",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=FailingReadStore(),
        task_options=_fast_opts(),
    )

    @srv2.command(
        "job-none2",
        "Job none 2",
        expose=MCP,
        task="required",
        confirm_prompt="Run?",
    )
    async def job_none2(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ran": True})

    async with _http_client(srv2) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "job-none2", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid))
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, tid)
        assert done["status"] == "failed"
        assert done["error"]["code"] == -32603
        assert runs == 0


# 13. Astra #6 (concurrency): stalled store await during question still enforces deadline & releases run slot
async def test_review_stalled_store_during_question_enforces_deadline_and_frees_slot():
    clk = fixed_clock(NOW_MS)
    stalled = asyncio.Event()
    unblock = asyncio.Event()

    class StallOnAskStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if isinstance(change, TaskInputRequestedChange):
                stalled.set()
                await unblock.wait()
            return await super().update(task_id, owner, change)

    server = create_server(
        "srv-stall-q",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        clock=clk,
        task_store=StallOnAskStore(),
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=15,
            max_running=1,
            callers_identified_by_hook=True,
        ),
    )

    @server.command(
        "job-stall-q",
        "Stall question",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm?",
    )
    async def job_stall_q(input: Any) -> CommandResult[Any]:
        return success({})

    async with _http_client(server) as http:
        try:
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "job-stall-q", "arguments": {}},
                elicitation={"form": {}},
            )
            tid = created["result"]["taskId"]
            await asyncio.wait_for(stalled.wait(), timeout=2.0)
            # Advance past the 10-minute form question deadline while store.update is stalled.
            clk.advance(601_000)
            done = await _wait_terminal(http, tid)
            assert done["status"] == "completed"
            res = _unwrap_task_result(done)
            assert res["success"] is False
            assert res["error"]["code"] == "CONFIRMATION_REQUIRED"
            assert (res["error"].get("details") or {}).get("reason") == "unanswered"
            # Run slot (max_running=1) must be released.
            assert len(server._task_runtime._running) == 0
        finally:
            unblock.set()


# 14. Astra #7 (contract): confirmation-only task delayed > 10m by middleware must re-confirm before handler
async def test_review_confirmation_only_task_reconfirms_after_ten_minute_middleware_delay():
    clk = fixed_clock(NOW_MS)
    runs = 0
    advanced = False

    async def slow_mw(command_name: str, inp: Any, ctx: CommandContext, next_fn: Any) -> Any:
        nonlocal advanced
        if not advanced:
            advanced = True
            clk.advance(601_000)
        return await next_fn()

    server = create_server(
        "srv-reconf-mw",
        tool_strategy="individual",
        confirmations="require-human",
        middleware=[slow_mw],
        context_hook=_actor_hook,
        clock=clk,
        task_options=_fast_opts(),
    )

    @server.command(
        "job-reconf",
        "Reconfirm",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm job?",
    )
    async def job_reconf(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ran": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "job-reconf", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        k1, _ = _single_question(await _wait_input(http, tid))
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {k1: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        # Slow middleware advances clock past 10 minutes, so mark_handler_started must re-confirm!
        k2: str | None = None
        for _ in range(80):
            _, polled = await _rpc(http, "tasks/get", {"taskId": tid}, elicitation={"form": {}})
            res = polled.get("result") or {}
            if res.get("status") == "input_required":
                cur_k, _ = _single_question(res)
                if cur_k != k1:
                    k2 = cur_k
                    break
            await asyncio.sleep(0.015)
        assert k2 is not None and k2 != k1
        assert runs == 0
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {k2: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, tid)
        assert done["status"] == "completed"
        assert _unwrap_task_result(done)["data"] == {"ran": True}
        assert runs == 1


# 15. Astra #8 (parity): trusted context_hook approval token satisfies approval middleware in task
async def test_review_trusted_context_hook_approval_preserved_in_task():
    from afd.server.approval import ApprovalRequest, approval_id

    runs = 0
    clk = fixed_clock(NOW_MS)
    mw = create_approval_middleware(
        secret=APPROVAL_SECRET, relay="mcp-elicitation", clock=clk, include_token=True
    )

    # First obtain a real token via direct execution of the approval middleware or hook
    captured_token: dict[str, str] = {}

    def hook(req: ContextHookRequest, ctx: CommandContext) -> CommandContext:
        ctx.actor = Actor(kind="human", id="alice")
        tok = req.header("x-hook-approval")
        if tok:
            ctx.approval = tok
        return ctx

    server = create_server(
        "srv-hook-app",
        tool_strategy="individual",
        middleware=[mw],
        context_hook=hook,
        clock=clk,
        task_options=_fast_opts(),
    )

    @server.command(
        "deploy-hook",
        "Deploy",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def deploy_hook(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deployed": True})

    # Mint a valid approval token by calling execute() directly (as a host app does)
    first = await server.execute(
        "deploy-hook", {"env": "prod"}, CommandContext(actor=Actor(kind="human", id="alice"))
    )
    assert first.success is False and first.error is not None
    tok = (first.error.details or {}).get("approvalToken")
    assert isinstance(tok, str) and tok.startswith("afdap1.")
    captured_token["val"] = tok
    _ = (ApprovalRequest, approval_id)

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-hook", "arguments": {"env": "prod"}},
            elicitation={"form": {}},
            headers={"x-hook-approval": captured_token["val"]},
        )
        done = await _wait_terminal(http, created["result"]["taskId"])
        assert done["status"] == "completed"
        res = _unwrap_task_result(done)
        assert res["success"] is True
        assert res["data"] == {"deployed": True}
        assert runs == 1


# 16. Astra #9 (parity): SDK-authenticated deployment keeps sdk_credentials() on background HumanRelay
async def test_review_sdk_authenticated_background_relay_preserves_principal_credentials():
    from mcp.server.auth.middleware.auth_context import auth_context_var
    from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
    from mcp.server.auth.provider import AccessToken

    seen_begin_creds: list[Any] = []
    seen_resume_creds: list[Any] = []

    class SdkCredRelay(_FakeRelay):
        async def begin(self, call: RelayCall) -> Any:
            seen_begin_creds.append(call.credentials)
            return await super().begin(call)

        async def resume(self, state: str, call: RelayCall) -> Any:
            seen_resume_creds.append(call.credentials)
            return await super().resume(state, call)

    relay = SdkCredRelay()
    relay.outcomes = [RelayApproved(decision_id="sdk-ok")]

    # Server with NO AFD McpAuthOptions, relying on SDK auth_context_var
    server = create_server(
        "srv-sdk-auth",
        tool_strategy="individual",
        human_relay=relay,
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=10,
            callers_identified_by_hook=False,
        ),
    )

    @server.command(
        "vault-sdk",
        "Vault SDK",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_sdk(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    sdk_user = AuthenticatedUser(
        AccessToken(
            token="sdk-tok",
            client_id="sdk-cli",
            scopes=["vault:run"],
            subject="alice",
            claims={"iss": "https://sdk-issuer.test"},
        )
    )

    app = server.streamable_http_app(stateless_http=True, json_response=True)

    async def _sdk_auth_asgi(scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            tok = auth_context_var.set(sdk_user)
            try:
                await app(scope, receive, send)
            finally:
                auth_context_var.reset(tok)
        else:
            await app(scope, receive, send)

    import httpx

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=_sdk_auth_asgi),
            base_url="http://127.0.0.1:8000",
        ) as http,
    ):
        try:
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "vault-sdk", "arguments": {}},
                elicitation={"url": {}},
            )
            tid = created["result"]["taskId"]
            key, _ = _single_question(await _wait_input(http, tid, elicitation={"url": {}}))
            await _rpc(
                http,
                "tasks/update",
                {"taskId": tid, "inputResponses": {key: {"action": "accept"}}},
                elicitation={"url": {}},
            )
            done = await _wait_terminal(http, tid, elicitation={"url": {}})
            assert done["status"] == "completed"
            assert len(seen_begin_creds) == 1 and seen_begin_creds[0] is not None
            assert seen_begin_creds[0].client_id == "sdk-cli"
            assert len(seen_resume_creds) == 1 and seen_resume_creds[0] is not None
            assert seen_resume_creds[0].client_id == "sdk-cli"
        finally:
            server.stop_tasks()


# 17. Astra #10 (interface): TaskRecord positional constructor keeps result/error in pre-change slots
def test_review_task_record_positional_constructor_compatibility():
    result_payload = {"content": [{"type": "text", "text": "{}"}], "isError": False}
    rec = TaskRecord(
        "tid-pos",
        "owner-1",
        "job-run",
        "completed",
        1000,
        2000,
        60_000,
        250,
        "done",
        False,
        result_payload,
        None,
    )
    assert rec.result == result_payload
    assert rec.error is None
    assert rec.handler_started is None


# 18. Astra #11 / Neon #4 (contract): validate_task_input_response rejects _meta: null & extra scalar fields
def test_review_validate_task_input_response_rejects_null_meta_and_extra_form_fields():
    form_req = {
        "method": "elicitation/create",
        "params": {
            "mode": "form",
            "message": "Confirm?",
            "requestedSchema": {
                "type": "object",
                "properties": {"confirm": {"type": "boolean"}},
                "required": ["confirm"],
            },
        },
    }
    assert (
        validate_task_input_response(
            form_req, {"action": "accept", "content": {"confirm": True}, "_meta": None}
        )
        is None
    )
    assert (
        validate_task_input_response(
            form_req, {"action": "accept", "content": {"confirm": True, "extra": "unexpected"}}
        )
        is None
    )
    # Valid form response with object _meta still accepted
    assert validate_task_input_response(
        form_req, {"action": "accept", "content": {"confirm": True}, "_meta": {"k": "v"}}
    ) == {"action": "accept", "content": {"confirm": True}}


# 22. Pass 3 Neon #1 (concurrency): boundary answer advancing to Q2 must NOT cancel Q2 as unanswered
async def test_review_boundary_answer_advancing_to_second_question_is_not_cancelled():
    from afd.server import TaskInputAnsweredChange

    clk = fixed_clock(NOW_MS)
    store = InMemoryTaskStore()
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation", clock=clk)
    server = create_server(
        "srv-q2-boundary",
        tool_strategy="individual",
        confirmations="require-human",
        middleware=[mw],
        context_hook=_actor_hook,
        clock=clk,
        task_store=store,
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=20,
            callers_identified_by_hook=True,
        ),
    )

    @server.command(
        "both-boundary",
        "Confirm then approve",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm?",
        approval="required",
    )
    async def both_boundary(input: Any) -> CommandResult[Any]:
        return success({"ran": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "both-boundary", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        k1, _ = _single_question(await _wait_input(http, tid))
        # Simulate a cross-process answer written directly to the store (without calling
        # running.notify_input()), then advance the clock past Q1's 10-minute deadline so
        # `_drive_task` hits `now >= q_deadline`, wakes `_ask_question`, and `_ask_question`
        # processes Q1's answer and advances to Q2 (approval) within the grace window.
        owner = store._records[tid].owner
        applied = await store.update(
            tid,
            owner,
            TaskInputAnsweredChange(
                key=k1,
                response={"action": "accept", "content": {"confirm": True}},
                at=NOW_MS + 1000,
            ),
        )
        assert applied is True
        clk.advance(601_000)

        # Wait for Q2 (approval) — on the buggy tree, `_drive_task` cancels Q2 as unanswered!
        k2: str | None = None
        for _ in range(80):
            _, polled = await _rpc(http, "tasks/get", {"taskId": tid}, elicitation={"form": {}})
            res = polled.get("result") or {}
            if res.get("status") == "input_required":
                cur_k, _ = _single_question(res)
                if cur_k != k1:
                    k2 = cur_k
                    break
            elif res.get("status") in ("completed", "failed", "cancelled"):
                raise AssertionError(f"Task terminated prematurely instead of asking Q2: {res}")
            await asyncio.sleep(0.015)
        assert k2 is not None and k2.startswith("approval-")

        # Answer Q2; because Q1's 10-minute confirmation window lapsed before Q2 was answered,
        # approval re-confirms under a fresh confirm key and then runs the handler cleanly.
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {k2: {"action": "accept", "content": {"approve": True}}},
            },
            elicitation={"form": {}},
        )
        k3: str | None = None
        for _ in range(80):
            _, polled = await _rpc(http, "tasks/get", {"taskId": tid}, elicitation={"form": {}})
            res = polled.get("result") or {}
            if res.get("status") == "input_required":
                cur_k, _ = _single_question(res)
                if cur_k not in (k1, k2):
                    k3 = cur_k
                    break
            await asyncio.sleep(0.015)
        assert k3 is not None and k3.startswith("confirm-")
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {k3: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, tid)
        assert done["status"] == "completed"
        assert _unwrap_task_result(done)["data"] == {"ran": True}


class _SpaceResolver:
    def visible(self, command: str, creds: Any) -> bool:
        return True

    def known(self, command: str, creds: Any) -> bool:
        return True

    def resolve(self, command: str, command_input: Any, creds: Any) -> Any:
        space = command_input.get("space") if isinstance(command_input, dict) else None
        if space and f"space:{space}" not in creds.scopes:
            return {"missing": [f"space:{space}"]}
        return "allowed"


class _SpaceInput(BaseModel):
    space: str


# 23. #3949: mixed 1.0 / 1.1 processes sharing one TaskStore
async def test_mixed_1_0_and_1_1_shared_store_reads_safely_and_refuses_dropped_updates():
    from afd.core.errors import ErrorCodes
    from tests.test_task_input_cases import _make_auth, _make_creds

    clk11 = fixed_clock(NOW_MS)
    clk10 = fixed_clock(NOW_MS)
    base_store = InMemoryTaskStore()
    peer10_changes: list[str] = []

    class TrackingStore:
        keeps_input = True

        async def create(self, record: TaskRecord, call: Any) -> None:
            await base_store.create(record, call)

        async def get(self, task_id: str, owner: str) -> TaskRecord | None:
            return await base_store.get(task_id, owner)

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            peer10_changes.append(change.kind)
            return await base_store.update(task_id, owner, change)

        async def expire(self, now: int) -> int:
            return await base_store.expire(now)

    auth = _make_auth(
        {
            "full": _make_creds("alice", ["space:alpha"], now_ms=NOW_MS),
            "narrowed": _make_creds("alice", [], now_ms=NOW_MS),
        },
        resolver=_SpaceResolver(),
    )

    runs = 0
    server11 = create_server(
        "srv-mixed-11",
        tool_strategy="individual",
        confirmations="require-human",
        auth=auth,
        clock=clk11,
        task_store=base_store,
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=10,
            max_run_ms=10_000,
            ttl_ms=60_000,
            callers_identified_by_hook=False,
        ),
    )
    server10 = create_server(
        "srv-mixed-10",
        tool_strategy="individual",
        confirmations="require-human",
        auth=auth,
        clock=clk10,
        task_store=TrackingStore(),
        task_options=TaskOptions(
            allow_input=False,
            poll_interval_ms=10,
            check_interval_ms=10,
            max_run_ms=10_000,
            ttl_ms=60_000,
            callers_identified_by_hook=False,
        ),
    )

    @server11.command(
        "mixed-delete",
        "Gated delete command",
        input_schema=_SpaceInput,
        expose=MCP,
        task="required",
        confirm_prompt="Delete item?",
    )
    async def mixed_delete_11(input: _SpaceInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deleted": input.space})

    @server11.command("mixed-plain", "Plain task", expose=MCP, task="optional")
    async def mixed_plain_11(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    # On the 1.0 peer, the same command is exposed inline (`task="never"`) alongside another task
    # command so the peer still serves `tasks` 1.0 over the shared store.
    @server10.command(
        "mixed-delete",
        "Gated delete command (inline on 1.0 peer)",
        input_schema=_SpaceInput,
        expose=MCP,
        task="never",
        confirm_prompt="Delete item?",
    )
    async def mixed_delete_10(input: _SpaceInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deleted": input.space})

    @server10.command("mixed-plain", "Plain task", expose=MCP, task="optional")
    async def mixed_plain_10(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    full_h = {"Authorization": "Bearer full"}
    narrowed_h = {"Authorization": "Bearer narrowed"}

    async with _http_client(server11) as http11, _http_client(server10) as http10:
        _, created = await _rpc(
            http11,
            "tools/call",
            {"name": "mixed-delete", "arguments": {"space": "alpha"}},
            headers=full_h,
            elicitation={"form": {}},
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(
            await _wait_input(http11, tid, headers=full_h, elicitation={"form": {}})
        )

        # 1. Compatible read on 1.0 peer: returns input_required + inputRequests with form cap.
        _, get10 = await _rpc(
            http10, "tasks/get", {"taskId": tid}, headers=full_h, elicitation={"form": {}}
        )
        assert "error" not in get10
        assert get10["result"]["status"] == "input_required"
        key10, _ = _single_question(get10["result"])
        assert key10 == key

        # 2. Compatible read still enforces elicitation capability (-32021) and input scope.
        _, get_no_form = await _rpc(http10, "tasks/get", {"taskId": tid}, headers=full_h)
        assert get_no_form["error"]["code"] == -32021

        _, get_narrowed = await _rpc(
            http10, "tasks/get", {"taskId": tid}, headers=narrowed_h, elicitation={"form": {}}
        )
        assert get_narrowed["error"]["code"] == -32600
        assert get_narrowed["error"]["data"]["code"] == ErrorCodes.INSUFFICIENT_SCOPE

        # 3. Input-specific scope check runs BEFORE the 1.0 allow_input refusal on tasks/update.
        _, upd_narrowed = await _rpc(
            http10,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=narrowed_h,
            elicitation={"form": {}},
        )
        assert upd_narrowed["error"]["code"] == -32600
        assert upd_narrowed["error"]["data"]["code"] == ErrorCodes.INSUFFICIENT_SCOPE

        # 4. Empty, wrong-key, and malformed responses (including extra form fields) still
        # acknowledge with {}.
        for payload in (
            {},
            {"confirm-other": {"action": "accept", "content": {"confirm": True}}},
            {key: {"action": "accept", "content": {"confirm": "yes"}}},
            {key: {"action": "accept", "content": {"confirm": True, "extra": "x"}}},
        ):
            _, noop = await _rpc(
                http10,
                "tasks/update",
                {"taskId": tid, "inputResponses": payload},
                headers=full_h,
                elicitation={"form": {}},
            )
            assert "error" not in noop

        # 5. Valid answer (accept or decline) sent to the 1.0 peer is explicitly refused, writes
        # nothing to the store, and leaves the question outstanding.
        _, upd_accept_10 = await _rpc(
            http10,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=full_h,
            elicitation={"form": {}},
        )
        assert upd_accept_10["error"]["code"] == -32600
        assert upd_accept_10["error"]["data"]["code"] == ErrorCodes.UNSUPPORTED_OPTION
        assert upd_accept_10["error"]["data"]["retryable"] is False
        assert "TaskOptions.allow_input" in upd_accept_10["error"]["data"]["suggestion"]

        _, upd_decline_10 = await _rpc(
            http10,
            "tasks/update",
            {"taskId": tid, "inputResponses": {key: {"action": "decline"}}},
            headers=full_h,
            elicitation={"form": {}},
        )
        assert upd_decline_10["error"]["code"] == -32600
        assert upd_decline_10["error"]["data"]["code"] == ErrorCodes.UNSUPPORTED_OPTION
        assert upd_decline_10["error"]["data"]["retryable"] is False
        assert peer10_changes == []
        assert runs == 0

        # 6. The question is still outstanding and completes when answered on the 1.1 peer.
        _, upd_accept_11 = await _rpc(
            http11,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=full_h,
            elicitation={"form": {}},
        )
        assert "error" not in upd_accept_11

        done = await _wait_terminal(http10, tid, headers=full_h, elicitation={"form": {}})
        assert done["status"] == "completed"
        assert _unwrap_task_result(done)["data"] == {"deleted": "alpha"}
        assert runs == 1

        # 7. Once terminal, a late update to the 1.0 peer still returns {}.
        _, upd_late_10 = await _rpc(
            http10,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=full_h,
            elicitation={"form": {}},
        )
        assert "error" not in upd_late_10

        # 8. At the exact question expiry boundary (while the task TTL is still live), the 1.0 peer
        # still enforces input scope and acknowledges a valid answer with {} instead of refusing
        # with UNSUPPORTED_OPTION; cancelling via the 1.0 peer still cancels cleanly.
        _, created2 = await _rpc(
            http11,
            "tools/call",
            {"name": "mixed-delete", "arguments": {"space": "alpha"}},
            headers=full_h,
            elicitation={"form": {}},
        )
        tid2 = created2["result"]["taskId"]
        key2, _ = _single_question(
            await _wait_input(http11, tid2, headers=full_h, elicitation={"form": {}})
        )
        clk10.advance(10_000)
        _, upd_expired_narrowed = await _rpc(
            http10,
            "tasks/update",
            {
                "taskId": tid2,
                "inputResponses": {key2: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=narrowed_h,
            elicitation={"form": {}},
        )
        assert upd_expired_narrowed["error"]["code"] == -32600
        assert upd_expired_narrowed["error"]["data"]["code"] == ErrorCodes.INSUFFICIENT_SCOPE

        _, upd_expired_10 = await _rpc(
            http10,
            "tasks/update",
            {
                "taskId": tid2,
                "inputResponses": {key2: {"action": "accept", "content": {"confirm": True}}},
            },
            headers=full_h,
            elicitation={"form": {}},
        )
        assert "error" not in upd_expired_10
        assert peer10_changes == []

        _, cancel10 = await _rpc(
            http10, "tasks/cancel", {"taskId": tid2}, headers=full_h, elicitation={"form": {}}
        )
        assert "error" not in cancel10
        cancelled = await _wait_terminal(http10, tid2, headers=full_h, elicitation={"form": {}})
        assert cancelled["status"] == "cancelled"
        assert peer10_changes == ["cancel-requested"]
        assert runs == 1


# 24. #3949: completed approval refusal read through a tasks 1.0 peer enforces scope and strips token
async def test_mixed_1_0_peer_enforces_scope_and_strips_approval_token_on_completed_refusal():
    import json

    from afd.core.errors import ErrorCodes
    from tests.test_task_input_cases import _make_auth, _make_creds

    clk = fixed_clock(NOW_MS)
    shared_store = InMemoryTaskStore()

    def approver_hook(req: ContextHookRequest, ctx: CommandContext) -> CommandContext:
        ctx.extra["is_approver"] = req.header("x-approver") == "true"
        return ctx

    auth = _make_auth(
        {
            "full": _make_creds("alice", ["space:alpha"], now_ms=NOW_MS),
            "narrowed": _make_creds("alice", [], now_ms=NOW_MS),
        },
        resolver=_SpaceResolver(),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation", clock=clk)

    server11 = create_server(
        "srv-app-11",
        tool_strategy="individual",
        middleware=[mw],
        context_hook=approver_hook,
        approver=lambda ctx: ctx.extra.get("is_approver") is True,
        auth=auth,
        clock=clk,
        task_store=shared_store,
        task_options=TaskOptions(
            allow_input=True,
            poll_interval_ms=10,
            check_interval_ms=10,
            callers_identified_by_hook=False,
        ),
    )
    server10 = create_server(
        "srv-app-10",
        tool_strategy="individual",
        auth=auth,
        clock=clk,
        task_store=shared_store,
        task_options=TaskOptions(
            allow_input=False,
            poll_interval_ms=10,
            check_interval_ms=10,
            callers_identified_by_hook=False,
        ),
    )

    @server11.command(
        "mixed-approve",
        "Approval-gated task",
        input_schema=_SpaceInput,
        expose=MCP,
        task="required",
        approval="required",
    )
    async def mixed_approve_11(input: _SpaceInput) -> CommandResult[Any]:
        return success({"ok": True})

    @server11.command("mixed-plain-two", "Plain task", expose=MCP, task="optional")
    async def mixed_plain_11_2(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    @server10.command(
        "mixed-approve",
        "Approval-gated task (inline on 1.0 peer)",
        input_schema=_SpaceInput,
        expose=MCP,
        task="never",
        approval="required",
    )
    async def mixed_approve_10(input: _SpaceInput) -> CommandResult[Any]:
        return success({"ok": True})

    @server10.command("mixed-plain-two", "Plain task", expose=MCP, task="optional")
    async def mixed_plain_10_2(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    approver_h = {"Authorization": "Bearer full", "x-approver": "true"}
    full_h = {"Authorization": "Bearer full"}
    narrowed_h = {"Authorization": "Bearer narrowed"}

    async with _http_client(server11) as http11, _http_client(server10) as http10:
        _, created = await _rpc(
            http11,
            "tools/call",
            {"name": "mixed-approve", "arguments": {"space": "alpha"}},
            headers=approver_h,
            elicitation={"form": {}},
        )
        tid = created["result"]["taskId"]
        approver_done = await _wait_terminal(
            http11, tid, headers=approver_h, elicitation={"form": {}}
        )
        token = _unwrap_task_result(approver_done)["error"]["details"]["approvalToken"]
        assert isinstance(token, str) and token

        # Narrowed reader on 1.0 peer is refused with INSUFFICIENT_SCOPE.
        _, narrowed_get = await _rpc(
            http10, "tasks/get", {"taskId": tid}, headers=narrowed_h, elicitation={"form": {}}
        )
        assert narrowed_get["error"]["code"] == -32600
        assert narrowed_get["error"]["data"]["code"] == ErrorCodes.INSUFFICIENT_SCOPE

        # Non-approver authorized reader on 1.0 peer gets the completed refusal with token stripped.
        _, reader_get = await _rpc(
            http10, "tasks/get", {"taskId": tid}, headers=full_h, elicitation={"form": {}}
        )
        assert "error" not in reader_get
        assert reader_get["result"]["status"] == "completed"
        assert token not in json.dumps(reader_get["result"])
        assert _unwrap_task_result(reader_get["result"])["error"]["code"] == (
            ErrorCodes.APPROVAL_REQUIRED
        )
