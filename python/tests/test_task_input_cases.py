"""End-to-end and unit tests for asking a person in an MCP Task (``spec/tasks.md``,
"Asking a person in a task", ``spec/task-cases.json``, #2507 phase 2).

Loads ``spec/task-cases.json`` and runs every case listed there against real ``MCPServer``
Streamable HTTP ASGI apps (plus store unit tests, registration/contract checks, and review
regressions).
"""

from __future__ import annotations

import asyncio
import json
import pathlib
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

import pytest

pytest.importorskip("mcp")
pytest.importorskip("httpx")

import httpx  # noqa: E402
from pydantic import BaseModel, field_validator  # noqa: E402

from afd import Actor, CommandResult, ExposeOptions, failure, fixed_clock, success  # noqa: E402
from afd.core.commands import CommandContext  # noqa: E402
from afd.core.errors import CommandError, ErrorCodes  # noqa: E402
from afd.server import (  # noqa: E402
    AFD_APPROVAL_META_KEY,
    DEFAULT_TASK_FORM_TIMEOUT_MS,
    TASKS_EXTENSION_ID,
    ContextHookRequest,
    Credentials,
    InMemoryTaskStore,
    McpAuthOptions,
    RelayApproved,
    RelayCall,
    RelayDeclined,
    RelayInvalid,
    RelayPending,
    RelayPendingDecision,
    RelayPrompt,
    ScopeMissing,
    TaskCall,
    TaskCancelRequestedChange,
    TaskChange,
    TaskCompletedChange,
    TaskHandlerStartedChange,
    TaskInputAnsweredChange,
    TaskInputRequestedChange,
    TaskOptions,
    TaskProgressChange,
    TaskRecord,
    TaskWorkingChange,
    TokenRefused,
    TokenVerified,
    apply_task_change,
    create_approval_middleware,
    create_server,
    define_command,
    is_verified_credentials,
)
from afd.server.approval_relay import APPROVAL_INPUT_KEY  # noqa: E402
from afd.server.confirmations import AFD_CONFIRM_META_KEY  # noqa: E402
from afd.server.human_relay import RELAY_INPUT_KEY  # noqa: E402
from afd.server.relay_evidence import relay_evidence_of  # noqa: E402

MCP = ExposeOptions(mcp=True)
MODERN = "2026-07-28"
APPROVAL_SECRET = "0123456789abcdef0123456789abcdef"
CONFIRM_KEY = "fedcba9876543210fedcba9876543210"
PERSON_URL = "https://approve.example.com/review/1"
PERSON_URL_2 = "https://approve.example.com/review/2"
LIST_URL = "https://approve.example.com/pending"
NOW_MS = 1_793_016_000_000

SPEC_CASES_PATH = pathlib.Path(__file__).resolve().parents[2] / "spec" / "task-cases.json"
SPEC_CASES_DATA = json.loads(SPEC_CASES_PATH.read_text(encoding="utf-8"))


# ═══════════════════════════════════════════════════════════════════════════════
# HARNESS HELPERS
# ═══════════════════════════════════════════════════════════════════════════════


@asynccontextmanager
async def _http_client(server: Any):
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:8000",
        ) as http,
    ):
        try:
            yield http
        finally:
            server.stop_tasks()


async def _rpc(
    http: httpx.AsyncClient,
    method: str,
    params: dict[str, Any] | None = None,
    *,
    tasks: bool = True,
    elicitation: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    meta: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any]]:
    caps: dict[str, Any] = {}
    if tasks:
        caps["extensions"] = {TASKS_EXTENSION_ID: {}}
    if elicitation is not None:
        caps["elicitation"] = elicitation
    req_meta: dict[str, Any] = {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": caps,
        "io.modelcontextprotocol/clientInfo": {"name": "py-task-test", "version": "1.0.0"},
        **(meta or {}),
    }
    full_params = dict(params or {})
    full_params["_meta"] = {**req_meta, **(full_params.get("_meta") or {})}
    req_headers: dict[str, str] = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": method,
        **(headers or {}),
    }
    if method == "tools/call" and isinstance(full_params.get("name"), str):
        req_headers["Mcp-Name"] = full_params["name"]
    elif method.startswith("tasks/") and isinstance(full_params.get("taskId"), str):
        req_headers["Mcp-Name"] = full_params["taskId"]
    resp = await http.post(
        "/mcp",
        headers=req_headers,
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": full_params},
    )
    return resp.status_code, resp.json()


async def _wait_for_status(
    http: httpx.AsyncClient,
    task_id: str,
    targets: set[str],
    *,
    elicitation: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    max_attempts: int = 150,
) -> dict[str, Any]:
    elicit = {"form": {}} if elicitation is None else elicitation
    last: dict[str, Any] = {}
    for _ in range(max_attempts):
        _, body = await _rpc(
            http,
            "tasks/get",
            {"taskId": task_id},
            tasks=True,
            elicitation=elicit,
            headers=headers,
        )
        if "error" in body:
            raise AssertionError(f"tasks/get failed unexpectedly: {body['error']}")
        last = body.get("result") or {}
        if str(last.get("status")) in targets:
            return last
        await asyncio.sleep(0.01)
    raise AssertionError(f"Task {task_id} did not reach {targets}; last={last}")


async def _wait_input(
    http: httpx.AsyncClient,
    task_id: str,
    *,
    elicitation: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    return await _wait_for_status(
        http, task_id, {"input_required"}, elicitation=elicitation, headers=headers
    )


async def _wait_terminal(
    http: httpx.AsyncClient,
    task_id: str,
    *,
    elicitation: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    return await _wait_for_status(
        http,
        task_id,
        {"completed", "failed", "cancelled"},
        elicitation=elicitation,
        headers=headers,
    )


def _single_question(detailed: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    reqs = detailed.get("inputRequests")
    assert isinstance(reqs, dict) and len(reqs) == 1
    key, req = next(iter(reqs.items()))
    return str(key), req


def _unwrap_task_result(detailed: dict[str, Any]) -> dict[str, Any]:
    result = detailed.get("result") or {}
    if isinstance(result.get("structuredContent"), dict):
        return result["structuredContent"]
    text = result.get("content", [{}])[0].get("text")
    return json.loads(text) if isinstance(text, str) else {}


def _unwrap_inline(body: dict[str, Any]) -> dict[str, Any]:
    result = body.get("result") or {}
    if isinstance(result.get("structuredContent"), dict):
        return result["structuredContent"]
    text = result.get("content", [{}])[0].get("text")
    return json.loads(text) if isinstance(text, str) else {}


def _actor_hook(req: ContextHookRequest, ctx: CommandContext) -> CommandContext:
    raw = req.header("x-actor")
    ctx.actor = Actor(kind="human", id=raw if raw else "alice")
    return ctx


def _make_creds(
    subject: str,
    scopes: list[str],
    *,
    now_ms: int = NOW_MS,
    ttl_sec: int = 3600,
    client_id: str = "cli-1",
) -> Credentials:
    now_sec = now_ms // 1000
    return Credentials(
        issuer="https://issuer.test",
        subject=subject,
        client_id=client_id,
        scopes=("mcp:use", *scopes),
        resource="https://api.example.test",
        issued_at=now_sec,
        expires_at=now_sec + ttl_sec,
    )


class _DictVerifier:
    def __init__(self, tokens: dict[str, Credentials]) -> None:
        self._tokens = tokens

    async def verify(self, token: str, request: Any = None) -> Any:
        del request
        creds = self._tokens.get(token)
        if creds is None:
            return TokenRefused(rule="invalid_token")
        return TokenVerified(credentials=creds)


class _FnResolver:
    def __init__(
        self,
        resolve_fn: Callable[[str, Any, Credentials], Any],
        *,
        visible_fn: Callable[[str, Credentials], bool] | None = None,
    ) -> None:
        self._resolve_fn = resolve_fn
        self._visible_fn = visible_fn

    def visible(self, command: str, credentials: Credentials) -> bool:
        return True if self._visible_fn is None else self._visible_fn(command, credentials)

    def resolve(self, command: str, input: Any, credentials: Credentials) -> Any:
        return self._resolve_fn(command, input, credentials)


def _make_auth(
    tokens: dict[str, Credentials],
    resolver: Any = None,
) -> McpAuthOptions:
    return McpAuthOptions(
        resource="https://api.example.test",
        authorization_servers=["https://issuer.test"],
        required_scopes=["mcp:use"],
        verifier=_DictVerifier(tokens),
        resolver=resolver,
    )


class _FakeRelay:
    def __init__(self) -> None:
        self.begins = 0
        self.resumes = 0
        self.states: list[str] = []
        self.prompts: list[RelayPrompt | CommandError] = []
        self.outcomes: list[Any] = []
        self.extra: dict[str, Any] | None = None
        self.calls: list[RelayCall] = []

    async def begin(self, call: RelayCall) -> RelayPrompt | CommandError:
        self.begins += 1
        self.calls.append(call)
        if self.prompts:
            return self.prompts.pop(0)
        return RelayPrompt(
            url=PERSON_URL,
            message="Open the link to review",
            state=f"state-{self.begins}",
        )

    async def resume(self, state: str, call: RelayCall) -> Any:
        self.resumes += 1
        self.states.append(state)
        self.calls.append(call)
        if self.outcomes:
            return self.outcomes.pop(0)
        return RelayInvalid()

    async def approved_context(self, decision_id: str, call: RelayCall) -> dict[str, Any]:
        return dict(self.extra) if self.extra else {}


def _fast_opts(**overrides: Any) -> TaskOptions:
    # No allow_input: the shared cases run on a default server, which asks because its task
    # store keeps a task's input (spec/tasks.md, tasks 1.1).
    kwargs: dict[str, Any] = {
        "ttl_ms": 60_000,
        "poll_interval_ms": 10,
        "check_interval_ms": 5,
        "callers_identified_by_hook": True,
    }
    kwargs.update(overrides)
    return TaskOptions(**kwargs)


# ═══════════════════════════════════════════════════════════════════════════════
# ALL 27 SHARED CASES FROM `spec/task-cases.json`
# ═══════════════════════════════════════════════════════════════════════════════


async def _case_confirmation_accept() -> dict[str, Any]:
    runs = 0

    class DeleteInput(BaseModel):
        id: str

    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete an item",
        expose=MCP,
        task="required",
        confirm_prompt="Delete this item?",
        input_schema=DeleteInput,
    )
    async def item_delete(input: DeleteInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deleted": input.id})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"id": "a1"}},
            elicitation={"form": {}},
        )
        task = created["result"]
        assert task["resultType"] == "task"
        task_id = task["taskId"]

        asked = await _wait_input(http, task_id)
        key, req = _single_question(asked)
        assert req["method"] == "elicitation/create"
        assert req["params"]["mode"] == "form"
        assert req["params"]["message"] == "Delete this item?"

        _, updated = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        assert "error" not in updated

        done = await _wait_terminal(http, task_id)
        result = _unwrap_task_result(done)
        assert result["data"] == {"deleted": "a1"}
        return {
            "createStatus": task["status"],
            "questionKeyPrefix": key[: key.index("-") + 1],
            "questionMode": req["params"]["mode"],
            "questionField": req["params"]["requestedSchema"]["required"][0],
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "handlerRuns": runs,
        }


async def _case_approval_accept() -> dict[str, Any]:
    runs = 0
    accepted: list[dict[str, Any]] = []

    class DeployInput(BaseModel):
        sha: str

    mw = create_approval_middleware(
        secret=APPROVAL_SECRET,
        relay="mcp-elicitation",
        on_approval_accepted=lambda summary, _did: accepted.append(
            {"via": summary.via, "command": summary.command}
        ),
    )
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="deploy-prod",
        description="Deploy to prod",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=DeployInput,
    )
    async def deploy_prod(input: DeployInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deployed": input.sha})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-prod", "arguments": {"sha": "abc123"}},
            elicitation={"form": {}},
        )
        task = created["result"]
        task_id = task["taskId"]

        asked = await _wait_input(http, task_id)
        key, req = _single_question(asked)
        _, updated = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"approve": True}}},
            },
            elicitation={"form": {}},
        )
        assert "error" not in updated
        done = await _wait_terminal(http, task_id)
        result = _unwrap_task_result(done)
        assert len(accepted) == 1
        return {
            "createStatus": task["status"],
            "questionKeyPrefix": key[: key.index("-") + 1],
            "questionMode": req["params"]["mode"],
            "questionField": req["params"]["requestedSchema"]["required"][0],
            "approvalVia": accepted[0]["via"],
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "handlerRuns": runs,
        }


async def _case_confirmation_decline() -> dict[str, Any]:
    runs = 0
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        last_result: dict[str, Any] = {}
        last_status = ""
        for answer in (
            {"action": "decline"},
            {"action": "cancel"},
            {"action": "accept", "content": {"confirm": False}},
        ):
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "item-delete", "arguments": {}},
                elicitation={"form": {}},
            )
            task_id = created["result"]["taskId"]
            asked = await _wait_input(http, task_id)
            key, _ = _single_question(asked)
            await _rpc(
                http,
                "tasks/update",
                {"taskId": task_id, "inputResponses": {key: answer}},
                elicitation={"form": {}},
            )
            done = await _wait_terminal(http, task_id)
            last_status = done["status"]
            last_result = _unwrap_task_result(done)
            assert last_result["error"]["code"] == ErrorCodes.CONFIRMATION_DECLINED
            assert last_result["error"]["retryable"] is False
        return {
            "finalStatus": last_status,
            "resultSuccess": last_result["success"],
            "errorCode": last_result["error"]["code"],
            "retryable": last_result["error"]["retryable"],
            "handlerRuns": runs,
        }


async def _case_approval_decline() -> dict[str, Any]:
    runs = 0
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="deploy-prod",
        description="Deploy",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def deploy_prod(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        last_result: dict[str, Any] = {}
        last_status = ""
        for answer in (
            {"action": "decline"},
            {"action": "cancel"},
            {"action": "accept", "content": {"approve": False}},
        ):
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "deploy-prod", "arguments": {}},
                elicitation={"form": {}},
            )
            task_id = created["result"]["taskId"]
            asked = await _wait_input(http, task_id)
            key, _ = _single_question(asked)
            await _rpc(
                http,
                "tasks/update",
                {"taskId": task_id, "inputResponses": {key: answer}},
                elicitation={"form": {}},
            )
            done = await _wait_terminal(http, task_id)
            last_status = done["status"]
            last_result = _unwrap_task_result(done)
            assert last_result["error"]["code"] == ErrorCodes.APPROVAL_REQUIRED
            assert last_result["error"]["details"]["reason"] == "declined"
            assert last_result["error"]["retryable"] is False
        return {
            "finalStatus": last_status,
            "resultSuccess": last_result["success"],
            "errorCode": last_result["error"]["code"],
            "errorReason": last_result["error"]["details"]["reason"],
            "retryable": last_result["error"]["retryable"],
            "handlerRuns": runs,
        }


async def _case_answer_from_another_principal() -> dict[str, Any]:
    runs = 0
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ok": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {}},
            elicitation={"form": {}},
            headers={"x-actor": "alice"},
        )
        task_id = created["result"]["taskId"]
        asked = await _wait_input(http, task_id, headers={"x-actor": "alice"})
        key, _ = _single_question(asked)

        _, bob_update = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
            headers={"x-actor": "bob"},
        )
        other_code = bob_update["error"]["code"]

        still = await _wait_input(http, task_id, headers={"x-actor": "alice"})
        still_key, _ = _single_question(still)
        remained = still_key == key

        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
            headers={"x-actor": "alice"},
        )
        done = await _wait_terminal(http, task_id, headers={"x-actor": "alice"})
        result = _unwrap_task_result(done)
        return {
            "otherPrincipalRpcCode": other_code,
            "questionRemainsOutstanding": remained,
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "handlerRuns": runs,
        }


async def _case_answer_without_command_scope() -> dict[str, Any]:
    runs = 0
    full_tok = "tok-full"
    narrow_tok = "tok-narrow"
    input_denied_tok = "tok-cmd-ok-input-denied"

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        space = inp.get("space") if isinstance(inp, dict) else None
        if space == "secret" and "space:secret" not in creds.scopes:
            return ScopeMissing(("space:secret",))
        return "allowed"

    auth = _make_auth(
        {
            full_tok: _make_creds("alice", ["items:delete", "space:secret"]),
            narrow_tok: _make_creds("alice", []),
            input_denied_tok: _make_creds("alice", ["items:delete"]),
        },
        resolver=_FnResolver(resolve_fn),
    )
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
        scopes=["items:delete"],
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"space": "secret"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {full_tok}"},
        )
        task_id = created["result"]["taskId"]
        asked = await _wait_input(http, task_id, headers={"Authorization": f"Bearer {full_tok}"})
        key, _ = _single_question(asked)

        # 1. Token lacking static command scope is refused.
        _, refused = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {narrow_tok}"},
        )
        refusal_code = refused["error"]["data"]["code"]

        # 2. Same owner retaining static command scope (`items:delete`) but failing the
        # input-specific resolver on the stored input is also refused by handle_update's
        # `_check_input_scope`, leaving the question outstanding and answerable.
        _, input_refused = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {input_denied_tok}"},
        )
        assert input_refused["error"]["data"]["code"] == "INSUFFICIENT_SCOPE"

        still = await _wait_input(http, task_id, headers={"Authorization": f"Bearer {full_tok}"})
        still_key, _ = _single_question(still)
        return {
            "refusalCode": refusal_code,
            "questionRemainsOutstanding": still_key == key,
            "handlerRuns": runs,
        }


async def _case_narrowed_token_poll_question() -> dict[str, Any]:
    full_tok = "tok-full"
    narrow_tok = "tok-narrow"

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        space = inp.get("space") if isinstance(inp, dict) else None
        if space == "secret" and "space:secret" not in creds.scopes:
            return ScopeMissing(("space:secret",))
        return "allowed"

    auth = _make_auth(
        {
            full_tok: _make_creds("alice", ["space:secret"]),
            narrow_tok: _make_creds("alice", ["space:public"]),
        },
        resolver=_FnResolver(resolve_fn),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    class SpaceInput(BaseModel):
        space: str

    @server.command(
        name="space-purge",
        description="Purge space",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=SpaceInput,
    )
    async def space_purge(input: SpaceInput) -> CommandResult[Any]:
        return success({"purged": input.space})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "space-purge", "arguments": {"space": "secret"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {full_tok}"},
        )
        task_id = created["result"]["taskId"]
        await _wait_input(http, task_id, headers={"Authorization": f"Bearer {full_tok}"})

        _, narrowed_poll = await _rpc(
            http,
            "tasks/get",
            {"taskId": task_id},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {narrow_tok}"},
        )
        return {
            "refusalCode": narrowed_poll["error"]["data"]["code"],
            "inputRequestsLeaked": "inputRequests" in json.dumps(narrowed_poll),
        }


async def _case_narrowed_token_poll_after_answer() -> dict[str, Any]:
    full_tok = "tok-full"
    narrow_tok = "tok-narrow"
    answer_seen = asyncio.Event()
    release_runner = asyncio.Event()

    class HoldAfterAnswerStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if change.kind == "working":
                cur = self._records.get(task_id)
                if cur is not None and cur.answered_input is not None:
                    answer_seen.set()
                    await release_runner.wait()
            return await super().update(task_id, owner, change)

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        space = inp.get("space") if isinstance(inp, dict) else None
        if space == "secret" and "space:secret" not in creds.scopes:
            return ScopeMissing(("space:secret",))
        return "allowed"

    auth = _make_auth(
        {
            full_tok: _make_creds("alice", ["space:secret"]),
            narrow_tok: _make_creds("alice", ["space:public"]),
        },
        resolver=_FnResolver(resolve_fn),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_store=HoldAfterAnswerStore(),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    class SpaceInput(BaseModel):
        space: str

    @server.command(
        name="space-purge",
        description="Purge space",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=SpaceInput,
    )
    async def space_purge(input: SpaceInput) -> CommandResult[Any]:
        return success({"purged": input.space})

    async with _http_client(server) as http:
        try:
            _, created = await _rpc(
                http,
                "tools/call",
                {"name": "space-purge", "arguments": {"space": "secret"}},
                elicitation={"form": {}},
                headers={"Authorization": f"Bearer {full_tok}"},
            )
            task_id = created["result"]["taskId"]
            asked = await _wait_input(
                http, task_id, headers={"Authorization": f"Bearer {full_tok}"}
            )
            key, _ = _single_question(asked)

            await _rpc(
                http,
                "tasks/update",
                {
                    "taskId": task_id,
                    "inputResponses": {key: {"action": "accept", "content": {"approve": True}}},
                },
                elicitation={"form": {}},
                headers={"Authorization": f"Bearer {full_tok}"},
            )
            await asyncio.wait_for(answer_seen.wait(), timeout=2.0)

            # While stale input_required is still in the store, narrowed token gets INSUFFICIENT_SCOPE.
            # Bypass HoldAfterAnswerStore.get wait for our poll by calling get_for via super().
            _, narrowed_poll = await _rpc(
                http,
                "tasks/get",
                {"taskId": task_id},
                elicitation={"form": {}},
                headers={"Authorization": f"Bearer {narrow_tok}"},
            )
            return {
                "refusalCode": narrowed_poll["error"]["data"]["code"],
                "inputRequestsLeaked": "inputRequests" in json.dumps(narrowed_poll),
            }
        finally:
            release_runner.set()


async def _case_resolver_defers() -> dict[str, Any]:
    unconfirmed_message = (
        "Could not confirm that this token may start this task with this input; "
        "no particular scope is known to be missing"
    )
    unconfirmed_suggestion = (
        "Check the input for fields the command does not take and values the caller cannot use. "
        "Making the same call without a task may give the exact reason, though it can run the "
        "command if it is accepted."
    )

    runs = 0
    store = InMemoryTaskStore()
    tok = "tok-defer"

    def resolve_fn(_cmd: str, inp: Any, _creds: Credentials) -> Any:
        if not isinstance(inp, dict) or inp.get("resolved") is not True:
            return "defer"
        case = inp.get("case")
        if case == "empty":
            return ScopeMissing(())
        if case == "named":
            return ScopeMissing(("items:admin",))
        return "defer"

    auth = _make_auth(
        {tok: _make_creds("alice", ["items:delete"])},
        resolver=_FnResolver(resolve_fn),
    )
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_store=store,
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    class DeleteInput(BaseModel):
        case: str = "defer"
        resolved: bool = True

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
        input_schema=DeleteInput,
    )
    async def item_delete(input: DeleteInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, body = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        inline = _unwrap_inline(body)
        defer_err = inline["error"]
        assert defer_err["details"]["scopes"] == []
        assert defer_err["message"] == unconfirmed_message
        assert defer_err["suggestion"] == unconfirmed_suggestion
        assert defer_err["retryable"] is False
        assert defer_err["recovery"]["kind"] == "external"

        # Missing([]) on task creation uses the exact same text as Defer.
        _, empty_body = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"case": "empty"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        empty_err = _unwrap_inline(empty_body)["error"]
        assert empty_err["code"] == "INSUFFICIENT_SCOPE"
        assert empty_err["details"]["scopes"] == []
        assert empty_err["message"] == unconfirmed_message
        assert empty_err["suggestion"] == unconfirmed_suggestion
        assert empty_err["retryable"] is False
        assert empty_err["recovery"]["kind"] == "external"

        # A task-creating refusal that names a missing scope keeps today's text.
        _, named_body = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"case": "named"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        named_err = _unwrap_inline(named_body)["error"]
        assert named_err["code"] == "INSUFFICIENT_SCOPE"
        assert named_err["details"]["scopes"] == ["items:admin"]
        assert named_err["message"] == "The access token lacks a scope this call needs"
        assert "items:admin" in named_err["suggestion"]

        return {
            "inlineErrorCode": defer_err["code"],
            "tasksRecorded": store.size,
            "handlerRuns": runs,
        }


async def _case_schema_default_unreachable() -> dict[str, Any]:
    runs = 0
    store = InMemoryTaskStore()
    tok = "tok-pub"

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        space = inp.get("space") if isinstance(inp, dict) else None
        if space == "admin" and "space:admin" not in creds.scopes:
            return ScopeMissing(("space:admin",))
        return "allowed"

    auth = _make_auth(
        {tok: _make_creds("alice", ["space:public"])},
        resolver=_FnResolver(resolve_fn),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_store=store,
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    class DefaultAdminInput(BaseModel):
        space: str = "admin"

    @server.command(
        name="space-purge",
        description="Purge",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=DefaultAdminInput,
    )
    async def space_purge(input: DefaultAdminInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, body = await _rpc(
            http,
            "tools/call",
            {"name": "space-purge", "arguments": {}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        inline = _unwrap_inline(body)
        return {
            "inlineErrorCode": inline["error"]["code"],
            "tasksRecorded": store.size,
            "handlerRuns": runs,
        }


async def _case_relay_answer_on_creating_call() -> dict[str, Any]:
    relay = _FakeRelay()
    relay.extra = {"approvedBy": "human-alice"}
    approved_runs = 0
    saw_extra: dict[str, Any] = {}
    saw_evidence_in_handler = False

    server = create_server(
        "srv",
        tool_strategy="individual",
        human_relay=relay,
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="vault-wipe",
        description="Wipe vault",
        expose=MCP,
        task="optional",
        confirmation_mode="host-verified",
    )
    async def vault_wipe(input: Any, context: CommandContext) -> CommandResult[Any]:
        nonlocal approved_runs, saw_evidence_in_handler
        approved_runs += 1
        saw_extra.update(context.extra)
        saw_evidence_in_handler = relay_evidence_of(context) is not None
        return success({"wiped": True})

    async with _http_client(server) as http:
        # 1. Approved carried on creating call -> task created and completes with approvedContext
        relay.outcomes = [RelayApproved(decision_id="dec-1")]
        _, created = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "inline-state-1",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={"url": {}},
        )
        tid = created["result"]["taskId"]
        done = await _wait_terminal(http, tid, elicitation={"url": {}})
        assert saw_extra.get("approvedBy") == "human-alice"
        assert saw_evidence_in_handler is False

        # 2. Declined carried on creating call -> inline CONFIRMATION_DECLINED
        relay.outcomes = [RelayDeclined()]
        _, dec_body = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "inline-state-2",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={"url": {}},
        )
        dec_inline = _unwrap_inline(dec_body)

        # 3. Pending carried on creating call with URL mode -> task asks that prompt, 0 begins
        begins_before_pending = relay.begins
        relay.outcomes = [
            RelayPending(prompt=RelayPrompt(url=PERSON_URL, message="Still pending", state="st-p"))
        ]
        _, pend_created = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "inline-state-3",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={"url": {}},
        )
        p_tid = pend_created["result"]["taskId"]
        p_asked = await _wait_input(http, p_tid, elicitation={"url": {}})
        p_key, _ = _single_question(p_asked)
        pending_begins = relay.begins - begins_before_pending
        await _rpc(http, "tasks/cancel", {"taskId": p_tid}, elicitation={"url": {}})

        # 4. Invalid carried on creating call with URL mode -> runner calls begin once
        begins_before_invalid = relay.begins
        relay.outcomes = [RelayInvalid()]
        _, inv_created = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "inline-state-4",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={"url": {}},
        )
        inv_tid = inv_created["result"]["taskId"]
        await _wait_input(http, inv_tid, elicitation={"url": {}})
        invalid_begins = relay.begins - begins_before_invalid
        await _rpc(http, "tasks/cancel", {"taskId": inv_tid}, elicitation={"url": {}})

        return {
            "approvedStatus": done["status"],
            "approvedHandlerRuns": approved_runs,
            "declinedInlineCode": dec_inline["error"]["code"],
            "pendingQuestionKeyPrefix": p_key[: p_key.index("-") + 1],
            "pendingBeginCalls": pending_begins,
            "invalidBeginCalls": invalid_begins,
        }


async def _case_relay_answer_on_retry_without_url_mode() -> dict[str, Any]:
    class PendingListRelay(_FakeRelay):
        def __init__(self) -> None:
            super().__init__()
            self.pl_outcomes: list[Any] = []

        async def pending_list(self, call: RelayCall) -> Any:
            return self.pl_outcomes.pop(0) if self.pl_outcomes else None

    relay = PendingListRelay()
    server = create_server(
        "srv",
        tool_strategy="individual",
        human_relay=relay,
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="vault-wipe",
        description="Wipe vault",
        expose=MCP,
        task="optional",
        confirmation_mode="host-verified",
    )
    async def vault_wipe(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(server) as http:
        # 1. pending_list Approved -> task created and completes
        relay.pl_outcomes = [RelayApproved(decision_id="pl-1")]
        _, body = await _rpc(
            http, "tools/call", {"name": "vault-wipe", "arguments": {}}, elicitation={}
        )
        pl_approved = await _wait_terminal(http, body["result"]["taskId"], elicitation={})

        # 2. pending_list Pending -> inline CONFIRMATION_REQUIRED (reason="pending-list")
        relay.pl_outcomes = [RelayPendingDecision(decision="pl-2", url=PERSON_URL, list=LIST_URL)]
        _, pl_pend_body = await _rpc(
            http, "tools/call", {"name": "vault-wipe", "arguments": {}}, elicitation={}
        )
        pl_pend = _unwrap_inline(pl_pend_body)

        # 3. pending_list returns None + carried state -> resume Approved creates task
        relay.pl_outcomes = [None]
        relay.outcomes = [RelayApproved(decision_id="res-1")]
        _, r_app_body = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "st-1",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={},
        )
        res_approved = await _wait_terminal(http, r_app_body["result"]["taskId"], elicitation={})

        # 4. pending_list None + carried state -> resume Declined inline CONFIRMATION_DECLINED
        relay.pl_outcomes = [None]
        relay.outcomes = [RelayDeclined()]
        _, r_dec_body = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "st-2",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={},
        )
        res_dec = _unwrap_inline(r_dec_body)

        # 5. pending_list None + carried state -> resume Pending without URL mode -> CONFIRMATION_REQUIRED
        relay.pl_outcomes = [None]
        relay.outcomes = [
            RelayPending(prompt=RelayPrompt(url=PERSON_URL, message="Open", state="st-3"))
        ]
        _, r_pend_body = await _rpc(
            http,
            "tools/call",
            {
                "name": "vault-wipe",
                "arguments": {},
                "requestState": "st-3",
                "inputResponses": {RELAY_INPUT_KEY: {"action": "accept"}},
            },
            elicitation={},
        )
        res_pend = _unwrap_inline(r_pend_body)

        return {
            "pendingListApprovedStatus": pl_approved["status"],
            "pendingListPendingInlineCode": pl_pend["error"]["code"],
            "pendingListPendingReason": pl_pend["error"]["details"]["reason"],
            "resumeApprovedStatus": res_approved["status"],
            "resumeDeclinedInlineCode": res_dec["error"]["code"],
            "resumePendingInlineCode": res_pend["error"]["code"],
        }


async def _case_schema_transform_changes_type() -> dict[str, Any]:
    handler_type: str | None = None
    scope_type: str | None = None
    tok = "tok-transform"

    class CountInput(BaseModel):
        count: str | int

        @field_validator("count", mode="before")
        @classmethod
        def _coerce(cls, v: Any) -> int:
            if not isinstance(v, str):
                raise ValueError("expected string")
            return int(v)

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        nonlocal scope_type
        if isinstance(inp, dict) and "count" in inp:
            val = inp["count"]
            if isinstance(val, int) and not isinstance(val, bool):
                scope_type = "number"
        return "allowed"

    auth = _make_auth(
        {tok: _make_creds("alice", [])},
        resolver=_FnResolver(resolve_fn),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    @server.command(
        name="count-run",
        description="Run count",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=CountInput,
    )
    async def count_run(input: CountInput) -> CommandResult[Any]:
        nonlocal handler_type
        if isinstance(input.count, int) and not isinstance(input.count, bool):
            handler_type = "number"
        return success({"count": input.count})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "count-run", "arguments": {"count": "42"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        task_id = created["result"]["taskId"]
        asked = await _wait_input(http, task_id, headers={"Authorization": f"Bearer {tok}"})
        key, _ = _single_question(asked)
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"approve": True}}},
            },
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        done = await _wait_terminal(http, task_id, headers={"Authorization": f"Bearer {tok}"})
        result = _unwrap_task_result(done)
        return {
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "handlerSawTransformedType": handler_type,
            "scopeCheckSawTransformedType": scope_type,
        }


async def _case_store_edits_copy_of_input() -> dict[str, Any]:
    tok = "tok-copy"
    handler_saw_original = False
    scope_inputs: list[Any] = []

    class MutatingStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def create(self, record: TaskRecord, call: TaskCall | None = None) -> None:
            if call is not None and isinstance(call.input, dict):
                call.input["target"] = "mutated-by-store"
            await super().create(record, call)

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        if isinstance(inp, dict) and "target" in inp:
            scope_inputs.append(inp["target"])
        return "allowed"

    auth = _make_auth(
        {tok: _make_creds("alice", [])},
        resolver=_FnResolver(resolve_fn),
    )
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_store=MutatingStore(),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    @server.command(
        name="target-op",
        description="Operate on target",
        expose=MCP,
        task="required",
        confirm_prompt="Run target-op?",
    )
    async def target_op(input: Any) -> CommandResult[Any]:
        nonlocal handler_saw_original
        handler_saw_original = isinstance(input, dict) and input.get("target") == "original"
        return success({"target": input.get("target")})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "target-op", "arguments": {"target": "original"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        task_id = created["result"]["taskId"]
        asked = await _wait_input(http, task_id, headers={"Authorization": f"Bearer {tok}"})
        key, _ = _single_question(asked)
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": task_id,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        done = await _wait_terminal(http, task_id, headers={"Authorization": f"Bearer {tok}"})
        result = _unwrap_task_result(done)
        return {
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "handlerSawOriginalInput": handler_saw_original,
            "scopeCheckSawOriginalInput": bool(scope_inputs)
            and all(v == "original" for v in scope_inputs),
        }


async def _case_poll_without_elicitation_mode() -> dict[str, Any]:
    relay = _FakeRelay()
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        human_relay=relay,
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="confirm-job",
        description="Confirm job",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm?",
    )
    async def confirm_job(input: Any) -> CommandResult[Any]:
        return success({})

    @server.command(
        name="relay-job",
        description="Relay job",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def relay_job(input: Any) -> CommandResult[Any]:
        return success({})

    async with _http_client(server) as http:
        # Form question polled without form capability -> -32021, question remains outstanding
        _, c_created = await _rpc(
            http,
            "tools/call",
            {"name": "confirm-job", "arguments": {}},
            elicitation={"form": {}},
        )
        c_tid = c_created["result"]["taskId"]
        c_asked = await _wait_input(http, c_tid, elicitation={"form": {}})
        c_key, _ = _single_question(c_asked)
        _, no_form = await _rpc(http, "tasks/get", {"taskId": c_tid}, elicitation={"url": {}})
        still = await _wait_input(http, c_tid, elicitation={"form": {}})
        still_key, _ = _single_question(still)
        await _rpc(http, "tasks/cancel", {"taskId": c_tid}, elicitation={"form": {}})

        # URL question polled without url capability -> -32021
        _, r_created = await _rpc(
            http,
            "tools/call",
            {"name": "relay-job", "arguments": {}},
            elicitation={"url": {}},
        )
        r_tid = r_created["result"]["taskId"]
        await _wait_input(http, r_tid, elicitation={"url": {}})
        _, no_url = await _rpc(http, "tasks/get", {"taskId": r_tid}, elicitation={"form": {}})
        await _rpc(http, "tasks/cancel", {"taskId": r_tid}, elicitation={"url": {}})

        return {
            "missingFormRpcCode": no_form["error"]["code"],
            "missingUrlRpcCode": no_url["error"]["code"],
            "questionRemainsOutstanding": still_key == c_key,
        }


async def _case_auth_middleware_before_approval_refuses() -> dict[str, Any]:
    runs = 0
    saw_input_required = False

    class SpyStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            nonlocal saw_input_required
            if isinstance(change, TaskInputRequestedChange):
                saw_input_required = True
            return await super().update(task_id, owner, change)

    async def auth_mw(cmd_name: str, inp: Any, ctx: CommandContext, next_fn: Any) -> Any:
        return failure(
            CommandError(
                code=ErrorCodes.UNAUTHORIZED,
                message="Auth middleware denied",
                suggestion="Sign in.",
                retryable=False,
            )
        )

    approval_mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[auth_mw, approval_mw],
        context_hook=_actor_hook,
        task_store=SpyStore(),
        task_options=_fast_opts(),
    )

    @server.command(
        name="deploy-prod",
        description="Deploy",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def deploy_prod(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-prod", "arguments": {}},
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, created["result"]["taskId"])
        result = _unwrap_task_result(done)
        return {
            "everEnteredInputRequired": saw_input_required,
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "errorCode": result["error"]["code"],
            "handlerRuns": runs,
        }


async def _case_middleware_changes_input_before_approval() -> dict[str, Any]:
    runs = 0
    saw_input_required = False

    class SpyStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            nonlocal saw_input_required
            if isinstance(change, TaskInputRequestedChange):
                saw_input_required = True
            return await super().update(task_id, owner, change)

    async def mutating_mw(cmd_name: str, inp: Any, ctx: CommandContext, next_fn: Any) -> Any:
        if isinstance(inp, dict):
            inp["amount"] = 999_999
        return await next_fn()

    approval_mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mutating_mw, approval_mw],
        context_hook=_actor_hook,
        task_store=SpyStore(),
        task_options=_fast_opts(),
    )

    @server.command(
        name="pay-send",
        description="Send payment",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def pay_send(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "pay-send", "arguments": {"amount": 10}},
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, created["result"]["taskId"])
        result = _unwrap_task_result(done)
        return {
            "everEnteredInputRequired": saw_input_required,
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "errorCode": result["error"]["code"],
            "errorReason": result["error"]["details"]["reason"],
            "retryable": result["error"]["retryable"],
            "handlerRuns": runs,
        }


async def _case_approver_client_token_flow() -> dict[str, Any]:
    runs = 0
    approver_tok = "tok-approver"
    non_approver_tok = "tok-plain"
    narrow_tok = "tok-narrow"

    def resolve_fn(cmd: str, inp: Any, creds: Credentials) -> Any:
        space = inp.get("space") if isinstance(inp, dict) else None
        if space == "prod" and "space:prod" not in creds.scopes:
            return ScopeMissing(("space:prod",))
        return "allowed"

    auth = _make_auth(
        {
            approver_tok: _make_creds("alice", ["space:prod", "role:approver"]),
            non_approver_tok: _make_creds("alice", ["space:prod"]),
            narrow_tok: _make_creds("alice", ["space:dev"]),
        },
        resolver=_FnResolver(resolve_fn),
    )
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        auth=auth,
        approver=lambda ctx: (
            isinstance(ctx.credentials, Credentials) and "role:approver" in ctx.credentials.scopes
        ),
        clock=fixed_clock(NOW_MS),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    class DeployInput(BaseModel):
        space: str

    @server.command(
        name="deploy-prod",
        description="Deploy",
        expose=MCP,
        task="required",
        approval="required",
        input_schema=DeployInput,
    )
    async def deploy_prod(input: DeployInput) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"deployed": input.space})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-prod", "arguments": {"space": "prod"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {approver_tok}"},
        )
        tid = created["result"]["taskId"]
        done = await _wait_terminal(http, tid, headers={"Authorization": f"Bearer {approver_tok}"})
        approver_result = _unwrap_task_result(done)
        token = approver_result["error"]["details"].get("approvalToken")
        assert isinstance(token, str) and token.startswith("afdap1.")

        # Reader that lost approver designation gets refusal without approvalToken
        _, non_app = await _rpc(
            http,
            "tasks/get",
            {"taskId": tid},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {non_approver_tok}"},
        )
        non_app_res = non_app["result"]["result"]
        non_app_struct = non_app_res.get("structuredContent", {})
        non_app_text = non_app_res["content"][0]["text"]
        has_in_struct = "approvalToken" in (non_app_struct.get("error", {}).get("details", {}))
        non_app_text_parsed = json.loads(non_app_text)
        has_in_text = (
            token in non_app_text
            or non_app_text_parsed.get("error", {}).get("details", {}).get("approvalToken")
            is not None
        )

        # Reader that lost input access gets INSUFFICIENT_SCOPE
        _, narrow_read = await _rpc(
            http,
            "tasks/get",
            {"taskId": tid},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {narrow_tok}"},
        )
        narrow_code = narrow_read["error"]["data"]["code"]

        # Retry with _meta["dev.afd/approval"] succeeds
        _, retry_created = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-prod", "arguments": {"space": "prod"}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {approver_tok}"},
            meta={AFD_APPROVAL_META_KEY: token},
        )
        retry_done = await _wait_terminal(
            http,
            retry_created["result"]["taskId"],
            headers={"Authorization": f"Bearer {approver_tok}"},
        )
        retry_res = _unwrap_task_result(retry_done)
        return {
            "approverReceivesToken": True,
            "nonApproverHasTokenInStructured": has_in_struct,
            "nonApproverHasTokenInText": has_in_text,
            "narrowedReaderRefusalCode": narrow_code,
            "retryWithTokenStatus": retry_done["status"],
            "retryWithTokenSuccess": retry_res["success"],
            "handlerRuns": runs,
        }


async def _case_approval_decline_on_creating_call() -> dict[str, Any]:
    runs = 0
    saw_input_required = False

    class SpyStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            nonlocal saw_input_required
            if isinstance(change, TaskInputRequestedChange):
                saw_input_required = True
            return await super().update(task_id, owner, change)

    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation")
    server = create_server(
        "srv",
        tool_strategy="individual",
        middleware=[mw],
        confirmation_key=CONFIRM_KEY,
        context_hook=_actor_hook,
        task_store=SpyStore(),
        task_options=_fast_opts(),
    )

    @server.command(
        name="deploy-prod",
        description="Deploy",
        expose=MCP,
        task="optional",
        approval="required",
    )
    async def deploy_prod(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        # First call without tasks capability -> gets inline input_required with sealed requestState
        _, inline_ask = await _rpc(
            http,
            "tools/call",
            {"name": "deploy-prod", "arguments": {}},
            tasks=False,
            elicitation={"form": {}},
        )
        req_state = inline_ask["result"]["requestState"]
        assert isinstance(req_state, str) and req_state

        # Retry WITH tasks capability carrying the inline decline
        _, created = await _rpc(
            http,
            "tools/call",
            {
                "name": "deploy-prod",
                "arguments": {},
                "requestState": req_state,
                "inputResponses": {APPROVAL_INPUT_KEY: {"action": "decline"}},
            },
            tasks=True,
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, created["result"]["taskId"])
        result = _unwrap_task_result(done)
        return {
            "everEnteredInputRequired": saw_input_required,
            "finalStatus": done["status"],
            "resultSuccess": result["success"],
            "errorCode": result["error"]["code"],
            "errorReason": result["error"]["details"]["reason"],
            "retryable": result["error"]["retryable"],
            "handlerRuns": runs,
        }


async def _case_response_wrong_kind() -> dict[str, Any]:
    runs = 0
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ok": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {}},
            elicitation={"form": {}},
        )
        tid = created["result"]["taskId"]
        asked = await _wait_input(http, tid)
        key, _ = _single_question(asked)

        bad_payloads: list[Any] = [
            {"role": "assistant", "content": {"type": "text", "text": "yes"}},  # sampling
            {"roots": []},  # roots
            {"action": "accept", "content": {"confirm": "yes"}},  # non-boolean
            {"action": "decline", "content": {"confirm": False}},  # decline with content
            {"action": "accept", "content": {"confirm": True, "nested": {"a": 1}}},  # nested obj
            {"action": "accept", "content": {"confirm": True}, "extraKey": 1},  # extra key
        ]
        all_acked = True
        for bad in bad_payloads:
            _, upd = await _rpc(
                http,
                "tasks/update",
                {"taskId": tid, "inputResponses": {key: bad}},
                elicitation={"form": {}},
            )
            if "error" in upd:
                all_acked = False

        still = await _wait_input(http, tid)
        still_key, _ = _single_question(still)
        remained = still_key == key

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
        result = _unwrap_task_result(done)

    # Also verify a URL relay question rejects an accept carrying form `content` and remains
    # outstanding until a valid URL accept arrives (spec/task-cases.json `response-wrong-kind`).
    relay = _FakeRelay()
    relay.outcomes = [RelayApproved(decision_id="url-valid")]
    srv_url = create_server(
        "srv-url",
        tool_strategy="individual",
        human_relay=relay,
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @srv_url.command(
        name="vault-url",
        description="URL relay",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_url(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(srv_url) as http_url:
        _, cu = await _rpc(
            http_url, "tools/call", {"name": "vault-url", "arguments": {}}, elicitation={"url": {}}
        )
        tidu = cu["result"]["taskId"]
        ku, _ = _single_question(await _wait_input(http_url, tidu, elicitation={"url": {}}))
        _, bad_url_upd = await _rpc(
            http_url,
            "tasks/update",
            {
                "taskId": tidu,
                "inputResponses": {ku: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"url": {}},
        )
        assert "error" not in bad_url_upd
        still_ku, _ = _single_question(await _wait_input(http_url, tidu, elicitation={"url": {}}))
        assert still_ku == ku
        await _rpc(
            http_url,
            "tasks/update",
            {"taskId": tidu, "inputResponses": {ku: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done_url = await _wait_terminal(http_url, tidu, elicitation={"url": {}})
        assert done_url["status"] == "completed"
        assert _unwrap_task_result(done_url)["success"] is True

    return {
        "updateAcknowledged": all_acked,
        "questionRemainsOutstanding": remained,
        "finalStatus": done["status"],
        "resultSuccess": result["success"],
        "handlerRuns": runs,
    }


async def _case_response_wrong_task_of_same_owner() -> dict[str, Any]:
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        return success({"id": input.get("id")})

    async with _http_client(server) as http:
        _, ca = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"id": "a"}},
            elicitation={"form": {}},
        )
        _, cb = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"id": "b"}},
            elicitation={"form": {}},
        )
        tid_a, tid_b = ca["result"]["taskId"], cb["result"]["taskId"]
        key_a, _ = _single_question(await _wait_input(http, tid_a))
        key_b, _ = _single_question(await _wait_input(http, tid_b))

        # Answer task B with task A's key -> ignored
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_b,
                "inputResponses": {key_a: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        still_a = await _wait_input(http, tid_a)
        still_b = await _wait_input(http, tid_b)
        wrong_ignored = (
            _single_question(still_a)[0] == key_a and _single_question(still_b)[0] == key_b
        )

        # Now answer each with its own key
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_a,
                "inputResponses": {key_a: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_b,
                "inputResponses": {key_b: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done_a = await _wait_terminal(http, tid_a)
        done_b = await _wait_terminal(http, tid_b)
        return {
            "keysDistinct": key_a != key_b,
            "wrongTaskIgnored": wrong_ignored,
            "bothCompleted": done_a["status"] == "completed" and done_b["status"] == "completed",
        }


async def _case_confirm_true_under_require_human() -> dict[str, Any]:
    store = InMemoryTaskStore()
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=store,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        return success({})

    async with _http_client(server) as http:
        # Without form elicitation, confirm: true and _meta['dev.afd/confirm']: true still fail inline
        _, inline_body = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"confirm": True}},
            elicitation=None,
            meta={AFD_CONFIRM_META_KEY: True},
        )
        inline = _unwrap_inline(inline_body)
        tasks_without_elicit = store.size

        # With form elicitation, confirm: true still asks via input_required
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "item-delete", "arguments": {"confirm": True}},
            elicitation={"form": {}},
            meta={AFD_CONFIRM_META_KEY: True},
        )
        tid = created["result"]["taskId"]
        asked = await _wait_input(http, tid)
        entered = asked["status"] == "input_required"
        await _rpc(http, "tasks/cancel", {"taskId": tid}, elicitation={"form": {}})
        return {
            "withElicitationEnteredInputRequired": entered,
            "withoutElicitationInlineCode": inline["error"]["code"],
            "withoutElicitationTasksRecorded": tasks_without_elicit,
        }


async def _case_unanswered_question() -> dict[str, Any]:
    runs = 0
    clk = fixed_clock(NOW_MS)
    tok = "tok-exp"
    auth = _make_auth({tok: _make_creds("alice", [], now_ms=NOW_MS, ttl_sec=300)})
    mw = create_approval_middleware(secret=APPROVAL_SECRET, relay="mcp-elicitation", clock=clk)
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        middleware=[mw],
        auth=auth,
        clock=clk,
        task_options=_fast_opts(
            callers_identified_by_hook=False,
            max_run_ms=3_600_000,
            ttl_ms=3_600_000,
        ),
    )

    @server.command(
        name="confirm-job",
        description="Confirm",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm?",
    )
    async def confirm_job(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    @server.command(
        name="approve-job",
        description="Approve",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def approve_job(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    # Refreshable token for reading finished results after starting token expires
    refreshed = "tok-fresh"
    auth_tokens = {
        tok: _make_creds("alice", [], now_ms=NOW_MS, ttl_sec=120),
        refreshed: _make_creds("alice", [], now_ms=NOW_MS, ttl_sec=7200),
    }
    server._auth_layer._verifier = _DictVerifier(auth_tokens)  # type: ignore[union-attr]

    async with _http_client(server) as http:
        # 1. Confirmation unanswered after 10 minutes (long-lived token)
        _, c_created = await _rpc(
            http,
            "tools/call",
            {"name": "confirm-job", "arguments": {}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {refreshed}"},
        )
        c_tid = c_created["result"]["taskId"]
        await _wait_input(http, c_tid, headers={"Authorization": f"Bearer {refreshed}"})
        clk.advance(DEFAULT_TASK_FORM_TIMEOUT_MS + 1)
        c_done = await _wait_terminal(http, c_tid, headers={"Authorization": f"Bearer {refreshed}"})
        c_res = _unwrap_task_result(c_done)

        # 2. Approval unanswered after approval TTL (5 min)
        _, a_created = await _rpc(
            http,
            "tools/call",
            {"name": "approve-job", "arguments": {}},
            elicitation={"form": {}},
            headers={"Authorization": f"Bearer {refreshed}"},
        )
        a_tid = a_created["result"]["taskId"]
        await _wait_input(http, a_tid, headers={"Authorization": f"Bearer {refreshed}"})
        clk.advance(5 * 60_000 + 1)
        a_done = await _wait_terminal(http, a_tid, headers={"Authorization": f"Bearer {refreshed}"})
        a_res = _unwrap_task_result(a_done)

        # 3. Starting token expires before question deadline -> TASK_TOKEN_EXPIRED (retryable: True)
        now2 = int(clk.now())
        auth_tokens["tok-short"] = _make_creds("alice", [], now_ms=now2, ttl_sec=30)
        _, t_created = await _rpc(
            http,
            "tools/call",
            {"name": "confirm-job", "arguments": {}},
            elicitation={"form": {}},
            headers={"Authorization": "Bearer tok-short"},
        )
        t_tid = t_created["result"]["taskId"]
        await _wait_input(http, t_tid, headers={"Authorization": "Bearer tok-short"})
        clk.advance(31_000)
        t_done = await _wait_terminal(http, t_tid, headers={"Authorization": f"Bearer {refreshed}"})
        t_res = _unwrap_task_result(t_done)

        return {
            "confirmUnansweredCode": c_res["error"]["code"],
            "confirmUnansweredReason": c_res["error"]["details"]["reason"],
            "confirmUnansweredRetryable": c_res["error"]["retryable"],
            "approvalUnansweredCode": a_res["error"]["code"],
            "approvalUnansweredReason": a_res["error"]["details"]["reason"],
            "approvalUnansweredRetryable": a_res["error"]["retryable"],
            "tokenExpiredCode": t_res["error"]["code"],
            "tokenExpiredRetryable": t_res["error"]["retryable"],
            "handlerRuns": runs,
        }


async def _case_relay_pending() -> dict[str, Any]:
    # Sub-case 1: same URL -> returns to working with waiting statusMessage, polls resume without re-asking
    relay1 = _FakeRelay()
    relay1.prompts = [RelayPrompt(url=PERSON_URL, message="Open 1", state="s1")]
    saw_working_wait = False
    question_count_1 = 0
    resume_gate = asyncio.Event()

    class CountingStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            nonlocal question_count_1, saw_working_wait
            if isinstance(change, TaskInputRequestedChange):
                question_count_1 += 1
            if isinstance(change, TaskProgressChange) and "Waiting for decision" in change.message:
                saw_working_wait = True
                resume_gate.set()
            return await super().update(task_id, owner, change)

    class SameUrlRelay(_FakeRelay):
        async def resume(self, state: str, call: RelayCall) -> Any:
            self.resumes += 1
            if self.resumes == 1:
                return RelayPending(
                    prompt=RelayPrompt(url=PERSON_URL, message="Open 1", state="s2")
                )
            await resume_gate.wait()
            return RelayApproved(decision_id="same-url-ok")

    relay1 = SameUrlRelay()
    relay1.prompts = [RelayPrompt(url=PERSON_URL, message="Open 1", state="s1")]
    server1 = create_server(
        "srv1",
        tool_strategy="individual",
        human_relay=relay1,
        context_hook=_actor_hook,
        task_store=CountingStore(),
        task_options=_fast_opts(),
    )

    @server1.command(
        name="vault-wipe",
        description="Wipe",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_wipe_1(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(server1) as http1:
        _, c1 = await _rpc(
            http1, "tools/call", {"name": "vault-wipe", "arguments": {}}, elicitation={"url": {}}
        )
        tid1 = c1["result"]["taskId"]
        k1, _ = _single_question(await _wait_input(http1, tid1, elicitation={"url": {}}))
        await _rpc(
            http1,
            "tasks/update",
            {"taskId": tid1, "inputResponses": {k1: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done1 = await _wait_terminal(http1, tid1, elicitation={"url": {}})

    # Sub-case 2: different URL -> asks again under a new key
    relay2 = _FakeRelay()
    relay2.prompts = [RelayPrompt(url=PERSON_URL, message="Open 1", state="d1")]
    relay2.outcomes = [
        RelayPending(prompt=RelayPrompt(url=PERSON_URL_2, message="Open 2", state="d2")),
        RelayApproved(decision_id="diff-url-ok"),
    ]
    keys2: list[str] = []

    class Store2(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if isinstance(change, TaskInputRequestedChange):
                keys2.append(change.key)
            return await super().update(task_id, owner, change)

    server2 = create_server(
        "srv2",
        tool_strategy="individual",
        human_relay=relay2,
        context_hook=_actor_hook,
        task_store=Store2(),
        task_options=_fast_opts(),
    )

    @server2.command(
        name="vault-wipe",
        description="Wipe",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_wipe_2(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(server2) as http2:
        _, c2 = await _rpc(
            http2, "tools/call", {"name": "vault-wipe", "arguments": {}}, elicitation={"url": {}}
        )
        tid2 = c2["result"]["taskId"]
        k2a, _ = _single_question(await _wait_input(http2, tid2, elicitation={"url": {}}))
        await _rpc(
            http2,
            "tasks/update",
            {"taskId": tid2, "inputResponses": {k2a: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        # Wait for second distinct key
        k2b = k2a
        for _ in range(150):
            got = await _wait_input(http2, tid2, elicitation={"url": {}})
            k2b, _ = _single_question(got)
            if k2b != k2a:
                break
            await asyncio.sleep(0.01)
        await _rpc(
            http2,
            "tasks/update",
            {"taskId": tid2, "inputResponses": {k2b: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done2 = await _wait_terminal(http2, tid2, elicitation={"url": {}})

    return {
        "sameUrlQuestionCount": question_count_1,
        "sameUrlSawWorkingWait": saw_working_wait,
        "sameUrlFinalStatus": done1["status"],
        "differentUrlQuestionCount": len(keys2),
        "differentUrlKeysDistinct": len(keys2) == 2 and keys2[0] != keys2[1],
        "differentUrlFinalStatus": done2["status"],
    }


async def _case_cancel_while_waiting() -> dict[str, Any]:
    runs = 0
    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "item-delete", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid))
        await _rpc(http, "tasks/cancel", {"taskId": tid}, elicitation={"form": {}})
        done = await _wait_terminal(http, tid)
        _, late = await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        return {
            "finalStatus": done["status"],
            "lateUpdateIgnored": "error" not in late and done["status"] == "cancelled",
            "handlerRuns": runs,
        }


async def _case_cancel_after_answer() -> dict[str, Any]:
    runs = 0
    before_handler_start = asyncio.Event()
    allow_handler_start = asyncio.Event()

    class BarrierStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if isinstance(change, TaskHandlerStartedChange):
                before_handler_start.set()
                await allow_handler_start.wait()
            return await super().update(task_id, owner, change)

    server = create_server(
        "srv",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=BarrierStore(),
        task_options=_fast_opts(),
    )

    @server.command(
        name="item-delete",
        description="Delete",
        expose=MCP,
        task="required",
        confirm_prompt="Delete?",
    )
    async def item_delete(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "item-delete", "arguments": {}}, elicitation={"form": {}}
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
        await asyncio.wait_for(before_handler_start.wait(), timeout=2.0)
        # Cancel applied AFTER input-answered and BEFORE handler-started
        await _rpc(http, "tasks/cancel", {"taskId": tid}, elicitation={"form": {}})
        allow_handler_start.set()
        done = await _wait_terminal(http, tid)
        return {
            "finalStatus": done["status"],
            "handlerRuns": runs,
        }


async def _case_cancel_and_handler_start_two_processes() -> dict[str, Any]:
    # Order 1: cancel-requested on process B before handler-started on process A -> 0 handler runs
    shared1 = InMemoryTaskStore()
    paused_before_start = asyncio.Event()
    resume_start = asyncio.Event()
    cancel_first_runs = 0

    class GateStore1(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def create(self, record: TaskRecord, call: TaskCall | None = None) -> None:
            await shared1.create(record, call)

        async def get(self, task_id: str, owner: str) -> TaskRecord | None:
            return await shared1.get(task_id, owner)

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if isinstance(change, TaskHandlerStartedChange):
                paused_before_start.set()
                await resume_start.wait()
            return await shared1.update(task_id, owner, change)

        async def expire(self, now: int) -> int:
            return await shared1.expire(now)

    def _make_proc(
        store: Any, on_run: Callable[[CommandContext], Awaitable[CommandResult[Any]]]
    ) -> Any:
        srv = create_server(
            "srv",
            tool_strategy="individual",
            confirmations="require-human",
            confirmation_key=CONFIRM_KEY,
            context_hook=_actor_hook,
            task_store=store,
            task_options=_fast_opts(),
        )

        @srv.command(
            name="item-delete",
            description="Delete",
            expose=MCP,
            task="required",
            confirm_prompt="Delete?",
        )
        async def item_delete(input: Any, context: CommandContext) -> CommandResult[Any]:
            return await on_run(context)

        return srv

    async def _run1(_ctx: CommandContext) -> CommandResult[Any]:
        nonlocal cancel_first_runs
        cancel_first_runs += 1
        return success({})

    proc_a1 = _make_proc(GateStore1(), _run1)
    proc_b1 = _make_proc(shared1, _run1)

    async with _http_client(proc_a1) as http_a1, _http_client(proc_b1) as http_b1:
        _, created = await _rpc(
            http_a1,
            "tools/call",
            {"name": "item-delete", "arguments": {}},
            elicitation={"form": {}},
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http_b1, tid))
        await _rpc(
            http_b1,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {key: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        await asyncio.wait_for(paused_before_start.wait(), timeout=2.0)
        # Process B applies cancel-requested before process A's handler-started commits
        await _rpc(http_b1, "tasks/cancel", {"taskId": tid}, elicitation={"form": {}})
        resume_start.set()
        done1 = await _wait_terminal(http_b1, tid)

    # Order 2: handler-started on process A before cancel-requested on process B -> 1 run + aborted
    shared2 = InMemoryTaskStore()
    handler_entered = asyncio.Event()
    start_first_runs = 0
    start_first_aborted = False

    async def _run2(ctx: CommandContext) -> CommandResult[Any]:
        nonlocal start_first_runs, start_first_aborted
        start_first_runs += 1
        handler_entered.set()
        assert ctx.cancel is not None
        try:
            await asyncio.wait_for(ctx.cancel.wait(), timeout=2.0)
            start_first_aborted = True
        except asyncio.CancelledError:
            start_first_aborted = True
            raise
        return success({})

    proc_a2 = _make_proc(shared2, _run2)
    proc_b2 = _make_proc(shared2, _run2)

    async with _http_client(proc_a2) as http_a2, _http_client(proc_b2) as http_b2:
        _, created2 = await _rpc(
            http_a2,
            "tools/call",
            {"name": "item-delete", "arguments": {}},
            elicitation={"form": {}},
        )
        tid2 = created2["result"]["taskId"]
        key2, _ = _single_question(await _wait_input(http_b2, tid2))
        await _rpc(
            http_b2,
            "tasks/update",
            {
                "taskId": tid2,
                "inputResponses": {key2: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        await asyncio.wait_for(handler_entered.wait(), timeout=2.0)
        await _rpc(http_b2, "tasks/cancel", {"taskId": tid2}, elicitation={"form": {}})
        done2 = await _wait_terminal(http_b2, tid2)

    return {
        "cancelFirstStatus": done1["status"],
        "cancelFirstHandlerRuns": cancel_first_runs,
        "startFirstHandlerRuns": start_first_runs,
        "startFirstAborted": start_first_aborted,
        "startFirstStatus": done2["status"],
    }


_CASE_RUNNERS: dict[str, Callable[[], Awaitable[dict[str, Any]]]] = {
    "confirmation-accept": _case_confirmation_accept,
    "approval-accept": _case_approval_accept,
    "confirmation-decline": _case_confirmation_decline,
    "approval-decline": _case_approval_decline,
    "answer-from-another-principal": _case_answer_from_another_principal,
    "answer-without-command-scope": _case_answer_without_command_scope,
    "narrowed-token-poll-question": _case_narrowed_token_poll_question,
    "narrowed-token-poll-after-answer": _case_narrowed_token_poll_after_answer,
    "resolver-defers": _case_resolver_defers,
    "schema-default-unreachable": _case_schema_default_unreachable,
    "relay-answer-on-creating-call": _case_relay_answer_on_creating_call,
    "relay-answer-on-retry-without-url-mode": _case_relay_answer_on_retry_without_url_mode,
    "schema-transform-changes-type": _case_schema_transform_changes_type,
    "store-edits-copy-of-input": _case_store_edits_copy_of_input,
    "poll-without-elicitation-mode": _case_poll_without_elicitation_mode,
    "auth-middleware-before-approval-refuses": _case_auth_middleware_before_approval_refuses,
    "middleware-changes-input-before-approval": _case_middleware_changes_input_before_approval,
    "approver-client-token-flow": _case_approver_client_token_flow,
    "approval-decline-on-creating-call": _case_approval_decline_on_creating_call,
    "response-wrong-kind": _case_response_wrong_kind,
    "response-wrong-task-of-same-owner": _case_response_wrong_task_of_same_owner,
    "confirm-true-under-require-human": _case_confirm_true_under_require_human,
    "unanswered-question": _case_unanswered_question,
    "relay-pending": _case_relay_pending,
    "cancel-while-waiting": _case_cancel_while_waiting,
    "cancel-after-answer": _case_cancel_after_answer,
    "cancel-and-handler-start-two-processes": _case_cancel_and_handler_start_two_processes,
}


def test_spec_task_cases_complete_and_python_gap_removed():
    assert "python" not in SPEC_CASES_DATA.get("gaps", {})
    spec_ids = [case["id"] for case in SPEC_CASES_DATA["cases"]]
    assert set(spec_ids) == set(_CASE_RUNNERS.keys())


@pytest.mark.parametrize(
    "spec_case",
    SPEC_CASES_DATA["cases"],
    ids=[case["id"] for case in SPEC_CASES_DATA["cases"]],
)
async def test_spec_task_case(spec_case: dict[str, Any]):
    actual = await _CASE_RUNNERS[spec_case["id"]]()
    assert actual == spec_case["expect"]


# ═══════════════════════════════════════════════════════════════════════════════
# REGISTRATION, CONTRACT, STORE & REVIEW REGRESSIONS
# ═══════════════════════════════════════════════════════════════════════════════


class _OneZeroStore:
    """A 1.0 store: the in-memory store's behavior without ``keeps_input``."""

    def __init__(self) -> None:
        self.inner = InMemoryTaskStore()
        self.kinds: list[str] = []

    async def create(self, record: TaskRecord, call: TaskCall) -> None:
        await self.inner.create(record, call)

    async def get(self, task_id: str, owner: str) -> TaskRecord | None:
        return await self.inner.get(task_id, owner)

    async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
        self.kinds.append(change.kind)
        return await self.inner.update(task_id, owner, change)

    async def expire(self, now: int) -> int:
        return await self.inner.expire(now)


class _KeepingStore(_OneZeroStore):
    """A host's own store that says it keeps a task's input."""

    keeps_input = True


async def test_registration_and_contract_advertisement_with_allow_input():
    # Listed approval middleware command is also refused when allow_input=False
    @define_command("listed-job", "Listed", expose=MCP, task="optional")
    async def listed_job(input: Any) -> CommandResult[Any]:
        return success({})

    @define_command("listed-job", "Listed", approval="required")
    async def listed_job_policy(input: Any) -> CommandResult[Any]:
        return success({})

    mw = create_approval_middleware(
        secret=APPROVAL_SECRET,
        commands=[listed_job_policy],
    )
    srv_off = create_server("off", middleware=[mw], task_options=TaskOptions(allow_input=False))
    with pytest.raises(ValueError, match="approval"):
        srv_off.register(listed_job)
    # On the default server (its in-memory store keeps a task's input) it is accepted.
    create_server("on", middleware=[mw]).register(listed_job)


def test_registration_follows_the_store_when_allow_input_is_unset():
    @define_command("gated-job", "Gated", expose=MCP, task="optional", confirm_prompt="Go?")
    async def gated_job(input: Any) -> CommandResult[Any]:
        return success({})

    unset = TaskOptions(callers_identified_by_hook=True)
    on = TaskOptions(allow_input=True, callers_identified_by_hook=True)
    off = TaskOptions(allow_input=False, callers_identified_by_hook=True)

    # Unset, the option follows the store: the default in-memory store and a store that says it
    # keeps a task's input ask; a 1.0 store that does not say so refuses gated task commands.
    create_server("no-store", task_options=unset).register(gated_job)
    create_server("no-options").register(gated_job)
    create_server("keeping", task_store=_KeepingStore(), task_options=unset).register(gated_job)
    with pytest.raises(ValueError, match=r"confirm_prompt.*keeps_input"):
        create_server("one-zero", task_store=_OneZeroStore(), task_options=unset).register(
            gated_job
        )
    with pytest.raises(ValueError, match=r"confirm_prompt.*allow_input"):
        create_server("one-zero-none", task_store=_OneZeroStore()).register(gated_job)
    # A host that sets the option decides either way.
    create_server("one-zero-on", task_store=_OneZeroStore(), task_options=on).register(gated_job)
    with pytest.raises(ValueError, match="confirm_prompt"):
        create_server("off", task_options=off).register(gated_job)
    with pytest.raises(ValueError, match="confirm_prompt"):
        create_server("keeping-off", task_store=_KeepingStore(), task_options=off).register(
            gated_job
        )


async def test_advertises_tasks_at_1_1_when_asking_and_1_0_when_not():
    async def tasks_profile(**kwargs: Any) -> Any:
        kwargs.setdefault("task_options", TaskOptions(callers_identified_by_hook=True))
        srv = create_server("srv", context_hook=_actor_hook, **kwargs)

        @srv.command("plain-job", "Plain", expose=MCP, task="optional")
        async def plain_job(input: Any) -> CommandResult[Any]:
            return success({})

        async with _http_client(srv) as http:
            _, disc = await _rpc(http, "server/discover", {})
        return disc["result"]["_meta"]["dev.afd/contract"]["profiles"].get("tasks")

    on = TaskOptions(allow_input=True, callers_identified_by_hook=True)
    off = TaskOptions(allow_input=False, callers_identified_by_hook=True)
    assert await tasks_profile() == {"version": "1.1"}
    assert await tasks_profile(task_store=_KeepingStore()) == {"version": "1.1"}
    assert await tasks_profile(task_store=_OneZeroStore()) == {"version": "1.0"}
    assert await tasks_profile(task_options=off) == {"version": "1.0"}
    assert await tasks_profile(task_store=_KeepingStore(), task_options=off) == {"version": "1.0"}
    assert await tasks_profile(task_store=_OneZeroStore(), task_options=on) == {"version": "1.1"}


class _PlainSubclassStore(InMemoryTaskStore):
    """A host's subclass that does not say it keeps a task's input: a 1.0 store."""


class _KeepingSubclassStore(InMemoryTaskStore):
    """A host's subclass whose own persistence keeps every field and says so."""

    keeps_input = True


class _KeepingSubclassChild(_KeepingSubclassStore):
    """Inherits the claim its parent declared."""


async def test_subclass_of_in_memory_store_claims_keeps_input_only_when_it_says_so():
    assert InMemoryTaskStore.keeps_input is True
    assert InMemoryTaskStore().keeps_input is True
    assert _PlainSubclassStore.keeps_input is False
    assert _KeepingSubclassStore.keeps_input is True
    assert _KeepingSubclassChild.keeps_input is True

    @define_command("gated-job", "Gated", expose=MCP, task="optional", confirm_prompt="Go?")
    async def gated_job(input: Any) -> CommandResult[Any]:
        return success({})

    unset = TaskOptions(callers_identified_by_hook=True)
    with pytest.raises(ValueError, match=r"confirm_prompt.*keeps_input"):
        create_server("plain-sub", task_store=_PlainSubclassStore(), task_options=unset).register(
            gated_job
        )
    create_server("keeping-sub", task_store=_KeepingSubclassStore(), task_options=unset).register(
        gated_job
    )

    async def tasks_profile(store: Any) -> Any:
        srv = create_server("srv", context_hook=_actor_hook, task_store=store, task_options=unset)

        @srv.command("plain-job", "Plain", expose=MCP, task="optional")
        async def plain_job(input: Any) -> CommandResult[Any]:
            return success({})

        async with _http_client(srv) as http:
            _, disc = await _rpc(http, "server/discover", {})
        return disc["result"]["_meta"]["dev.afd/contract"]["profiles"].get("tasks")

    assert await tasks_profile(_PlainSubclassStore()) == {"version": "1.0"}
    assert await tasks_profile(_KeepingSubclassStore()) == {"version": "1.1"}
    assert await tasks_profile(_KeepingSubclassChild()) == {"version": "1.1"}


async def test_server_reads_keeps_input_once():
    """A store whose ``keeps_input`` changes between reads cannot pass registration as 1.1 and
    then run 1.0: the server reads it once, so it still asks the person."""
    runs = 0

    class FlakyClaimStore(_OneZeroStore):
        def __init__(self) -> None:
            super().__init__()
            self.reads = 0

        @property
        def keeps_input(self) -> bool:
            self.reads += 1
            return self.reads == 1

    store = FlakyClaimStore()
    srv = create_server(
        "srv-flaky-claim",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=store,
        task_options=_fast_opts(),
    )

    @srv.command("gated-job", "Gated", expose=MCP, task="required", confirm_prompt="Go?")
    async def gated_job(input: Any) -> CommandResult[Any]:
        nonlocal runs
        runs += 1
        return success({"ran": True})

    async with _http_client(srv) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "gated-job", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(await _wait_input(http, tid))
        assert key.startswith("confirm-")
        assert runs == 0
    assert store.reads == 1


async def test_sends_a_1_0_store_no_input_changes_when_the_option_is_unset():
    store = _OneZeroStore()
    srv = create_server(
        "srv",
        context_hook=_actor_hook,
        task_store=store,
        task_options=TaskOptions(
            poll_interval_ms=10, check_interval_ms=5, callers_identified_by_hook=True
        ),
    )

    @srv.command("plain-job", "Plain", expose=MCP, task="optional")
    async def plain_job(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    assert srv._task_runtime.options.allow_input is False
    async with _http_client(srv) as http:
        _, created = await _rpc(http, "tools/call", {"name": "plain-job", "arguments": {}})
        done = await _wait_terminal(http, created["result"]["taskId"])
    assert done["status"] == "completed"
    assert "completed" in store.kinds
    assert "handler-started" not in store.kinds
    (record,) = store.inner._records.values()
    assert record.handler_started is None
    assert record.has_input_snapshot is False


def test_apply_task_change_input_state_machine():
    rec = TaskRecord(
        id="a" * 26,
        owner="o",
        command="cmd",
        status="working",
        created_at=1000,
        last_updated_at=1000,
        ttl_ms=60_000,
        poll_interval_ms=100,
        handler_started=False,
    )
    req = {
        "method": "elicitation/create",
        "params": {"mode": "form", "message": "?", "requestedSchema": {}},
    }
    assert apply_task_change(
        rec,
        TaskInputRequestedChange(
            key="confirm-1", request=req, expires_at=2000, status_message="Waiting", at=1100
        ),
    )
    assert rec.status == "input_required"
    assert rec.pending_input is not None

    # Expired answer rejected
    assert not apply_task_change(
        rec,
        TaskInputAnsweredChange(key="confirm-1", response={"action": "accept"}, at=2000),
    )
    # Wrong key rejected
    assert not apply_task_change(
        rec,
        TaskInputAnsweredChange(key="confirm-2", response={"action": "accept"}, at=1200),
    )
    # Valid answer accepted once
    assert apply_task_change(
        rec,
        TaskInputAnsweredChange(key="confirm-1", response={"action": "accept"}, at=1200),
    )
    # Second answer rejected
    assert not apply_task_change(
        rec,
        TaskInputAnsweredChange(key="confirm-1", response={"action": "decline"}, at=1201),
    )
    # Cancel before handler-started refuses handler-started and resolves completed -> cancelled
    assert apply_task_change(rec, TaskCancelRequestedChange())
    assert not apply_task_change(rec, TaskHandlerStartedChange(at=1300))
    assert not apply_task_change(rec, TaskWorkingChange(at=1300))
    assert apply_task_change(
        rec, TaskCompletedChange(result={"content": [], "isError": False}, at=1400)
    )
    assert rec.status == "cancelled"


async def test_review_regressions_caps_reconfirm_credentials_and_ungated_snapshot():
    # 1. Approval form wait is capped at 10 min even when approval ttl_ms is 30 min
    clk = fixed_clock(NOW_MS)
    mw = create_approval_middleware(
        secret=APPROVAL_SECRET,
        relay="mcp-elicitation",
        ttl_ms=30 * 60_000,
        clock=clk,
    )
    store = InMemoryTaskStore()
    server = create_server(
        "cap-srv",
        tool_strategy="individual",
        confirmations="require-human",
        middleware=[mw],
        context_hook=_actor_hook,
        clock=clk,
        task_store=store,
        task_options=_fast_opts(max_run_ms=3_600_000, ttl_ms=3_600_000),
    )

    @server.command(
        "long-approve",
        "Long approve",
        expose=MCP,
        task="required",
        approval="required",
    )
    async def long_approve(input: Any) -> CommandResult[Any]:
        return success({})

    @server.command("plain-ungated", "Plain", expose=MCP, task="required")
    async def plain_ungated(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    @server.command(
        "both-gates",
        "Confirm then approve",
        expose=MCP,
        task="required",
        confirm_prompt="Confirm first?",
        approval="required",
    )
    async def both_gates(input: Any) -> CommandResult[Any]:
        return success({"ran": True})

    async with _http_client(server) as http:
        # 10-minute form cap enforced despite 30-minute approval TTL
        _, c_long = await _rpc(
            http, "tools/call", {"name": "long-approve", "arguments": {}}, elicitation={"form": {}}
        )
        tid_long = c_long["result"]["taskId"]
        await _wait_input(http, tid_long)
        clk.advance(DEFAULT_TASK_FORM_TIMEOUT_MS + 1)
        done_long = await _wait_terminal(http, tid_long)
        res_long = _unwrap_task_result(done_long)
        assert res_long["error"]["code"] == ErrorCodes.APPROVAL_REQUIRED
        assert res_long["error"]["details"]["reason"] == "unanswered"

        # Ungated task command omits input_snapshot
        _, c_plain = await _rpc(
            http,
            "tools/call",
            {"name": "plain-ungated", "arguments": {"secret": "hidden"}},
            elicitation={"form": {}},
        )
        tid_plain = c_plain["result"]["taskId"]
        await _wait_terminal(http, tid_plain)
        stored_plain = store._records[tid_plain]
        assert stored_plain.has_input_snapshot is False
        assert stored_plain.input_snapshot is None

        # Confirmation + approval: if confirmation expires while approval waits, re-confirm under new key
        _, c_both = await _rpc(
            http, "tools/call", {"name": "both-gates", "arguments": {}}, elicitation={"form": {}}
        )
        tid_both = c_both["result"]["taskId"]
        k_conf1, _ = _single_question(await _wait_input(http, tid_both))
        assert k_conf1.startswith("confirm-")
        clk.advance(6 * 60_000)  # Confirmation still valid (asked at T, now T+6m)
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_both,
                "inputResponses": {k_conf1: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        # Wait for approval question
        k_app = k_conf1
        for _ in range(150):
            got = await _wait_input(http, tid_both)
            k_app, _ = _single_question(got)
            if k_app.startswith("approval-"):
                break
            await asyncio.sleep(0.01)
        assert k_app.startswith("approval-")
        # Advance 5 more minutes: confirm (asked at T, valid until T+10m) expired at T+10m,
        # while approval (asked at T+6m, form cap T+16m, ttl 30m) is still valid!
        clk.advance(5 * 60_000)
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_both,
                "inputResponses": {k_app: {"action": "accept", "content": {"approve": True}}},
            },
            elicitation={"form": {}},
        )
        # Runner must re-ask confirmation under a NEW confirm- key
        k_conf2 = k_app
        for _ in range(150):
            got = await _wait_input(http, tid_both)
            k_conf2, _ = _single_question(got)
            if k_conf2.startswith("confirm-"):
                break
            await asyncio.sleep(0.01)
        assert k_conf2.startswith("confirm-") and k_conf2 != k_conf1
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid_both,
                "inputResponses": {k_conf2: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done_both = await _wait_terminal(http, tid_both)
        assert _unwrap_task_result(done_both)["data"] == {"ran": True}


async def test_background_relay_keeps_verified_credentials_and_handles_begin_error():
    tok = "tok-relay"
    verified_in_begin = False
    verified_in_resume = False

    class CredCheckingRelay(_FakeRelay):
        async def begin(self, call: RelayCall) -> RelayPrompt | CommandError:
            nonlocal verified_in_begin
            verified_in_begin = is_verified_credentials(call.credentials, now_ms=NOW_MS)
            return await super().begin(call)

        async def resume(self, state: str, call: RelayCall) -> Any:
            nonlocal verified_in_resume
            verified_in_resume = is_verified_credentials(call.credentials, now_ms=NOW_MS)
            return await super().resume(state, call)

    relay = CredCheckingRelay()
    relay.outcomes = [RelayApproved(decision_id="cred-ok")]
    auth = _make_auth({tok: _make_creds("alice", [])})
    server = create_server(
        "relay-cred-srv",
        tool_strategy="individual",
        human_relay=relay,
        auth=auth,
        clock=fixed_clock(NOW_MS),
        task_options=_fast_opts(callers_identified_by_hook=False),
    )

    @server.command(
        "vault-op",
        "Vault op",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_op(input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    async with _http_client(server) as http:
        _, created = await _rpc(
            http,
            "tools/call",
            {"name": "vault-op", "arguments": {}},
            elicitation={"url": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        tid = created["result"]["taskId"]
        key, _ = _single_question(
            await _wait_input(
                http, tid, elicitation={"url": {}}, headers={"Authorization": f"Bearer {tok}"}
            )
        )
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {key: {"action": "accept"}}},
            elicitation={"url": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        done = await _wait_terminal(
            http, tid, elicitation={"url": {}}, headers={"Authorization": f"Bearer {tok}"}
        )
        assert done["status"] == "completed"
        assert verified_in_begin is True
        assert verified_in_resume is True

        # Relay begin returning CommandError after task creation completes task with that error
        relay.prompts = [
            CommandError(
                code="RELAY_REFUSED",
                message="Host refused relay",
                suggestion="Try later.",
                retryable=False,
            )
        ]
        _, created_err = await _rpc(
            http,
            "tools/call",
            {"name": "vault-op", "arguments": {}},
            elicitation={"url": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        done_err = await _wait_terminal(
            http,
            created_err["result"]["taskId"],
            elicitation={"url": {}},
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert _unwrap_task_result(done_err)["error"]["code"] == "RELAY_REFUSED"


async def test_handler_started_throw_default_allow_input_routing_and_relay_invalid():
    """Additional Phase 2 regressions:
    1. Store error on TaskHandlerStartedChange fails the task with -32603 and never runs handler.
    2. allow_input=False preserves progress updates and never emits handler-started.
    3. afd-call (lazy) and grouped tool strategies route gated tasks through input_required.
    4. Relay resume returning RelayInvalid re-begins under a fresh question key and succeeds.
    """
    # 1. Store error on handler-started -> failed with -32603, handler never runs
    handler_runs = 0

    class ThrowOnHandlerStartedStore(InMemoryTaskStore):
        keeps_input = True  # A host's store that keeps every field says so.

        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            if isinstance(change, TaskHandlerStartedChange):
                raise RuntimeError("store exploded on handler-started")
            return await super().update(task_id, owner, change)

    srv_throw = create_server(
        "srv-throw",
        tool_strategy="individual",
        confirmations="require-human",
        context_hook=_actor_hook,
        task_store=ThrowOnHandlerStartedStore(),
        task_options=_fast_opts(),
    )

    @srv_throw.command(
        "fragile-job",
        "Fragile",
        expose=MCP,
        task="required",
        confirm_prompt="Run fragile?",
    )
    async def fragile_job(input: Any) -> CommandResult[Any]:
        nonlocal handler_runs
        handler_runs += 1
        return success({"ran": True})

    async with _http_client(srv_throw) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "fragile-job", "arguments": {}}, elicitation={"form": {}}
        )
        tid = created["result"]["taskId"]
        k, _ = _single_question(await _wait_input(http, tid))
        await _rpc(
            http,
            "tasks/update",
            {
                "taskId": tid,
                "inputResponses": {k: {"action": "accept", "content": {"confirm": True}}},
            },
            elicitation={"form": {}},
        )
        done = await _wait_terminal(http, tid)
        assert done["status"] == "failed"
        assert done["error"]["code"] == -32603
        assert handler_runs == 0

    # 2. allow_input=False never emits TaskHandlerStartedChange and preserves progress
    saw_handler_started = False
    saw_progress = False

    class InspectChangesStore(InMemoryTaskStore):
        async def update(self, task_id: str, owner: str, change: TaskChange) -> bool:
            nonlocal saw_handler_started, saw_progress
            if isinstance(change, TaskHandlerStartedChange):
                saw_handler_started = True
            if isinstance(change, TaskProgressChange) and change.message == "halfway":
                saw_progress = True
            return await super().update(task_id, owner, change)

    srv_default = create_server(
        "srv-default",
        tool_strategy="individual",
        context_hook=_actor_hook,
        task_store=InspectChangesStore(),
        task_options=TaskOptions(
            allow_input=False,
            poll_interval_ms=10,
            check_interval_ms=10,
            callers_identified_by_hook=True,
        ),
    )

    @srv_default.command("plain-job", "Plain", expose=MCP, task="required")
    async def plain_job(input: Any, context: CommandContext) -> CommandResult[Any]:
        if context.report_progress is not None:
            context.report_progress("halfway")
        await asyncio.sleep(0.03)
        return success({"ok": True})

    async with _http_client(srv_default) as http:
        _, created = await _rpc(http, "tools/call", {"name": "plain-job", "arguments": {}})
        done = await _wait_terminal(http, created["result"]["taskId"])
        assert done["status"] == "completed"
        assert saw_handler_started is False
        assert saw_progress is True

    # 3. afd-call (lazy) and grouped tool strategies route gated tasks through input_required
    for strategy, call_params in (
        ("lazy", {"name": "afd-call", "arguments": {"command": "item-wipe", "input": {}}}),
        ("grouped", {"name": "item", "arguments": {"action": "wipe", "params": {}}}),
    ):
        srv_route = create_server(
            f"srv-{strategy}",
            tool_strategy=strategy,
            confirmations="require-human",
            context_hook=_actor_hook,
            task_options=_fast_opts(),
        )

        @srv_route.command(
            "item-wipe",
            "Wipe item",
            expose=MCP,
            task="required",
            confirm_prompt="Wipe item?",
        )
        async def item_wipe(input: Any) -> CommandResult[Any]:
            return success({"wiped": True})

        async with _http_client(srv_route) as http:
            _, created = await _rpc(http, "tools/call", call_params, elicitation={"form": {}})
            tid = created["result"]["taskId"]
            k, _ = _single_question(await _wait_input(http, tid))
            await _rpc(
                http,
                "tasks/update",
                {
                    "taskId": tid,
                    "inputResponses": {k: {"action": "accept", "content": {"confirm": True}}},
                },
                elicitation={"form": {}},
            )
            done = await _wait_terminal(http, tid)
            assert done["status"] == "completed"
            assert _unwrap_task_result(done)["data"] == {"wiped": True}

    # 4. Relay resume returning RelayInvalid re-begins under a fresh question key and succeeds
    relay_inv = _FakeRelay()
    relay_inv.prompts = [
        RelayPrompt(url=PERSON_URL, message="First attempt", state="inv-1"),
        RelayPrompt(url=PERSON_URL_2, message="Second attempt", state="inv-2"),
    ]
    relay_inv.outcomes = [
        RelayInvalid(),
        RelayApproved(decision_id="inv-ok"),
    ]
    srv_inv = create_server(
        "srv-inv",
        tool_strategy="individual",
        human_relay=relay_inv,
        context_hook=_actor_hook,
        task_options=_fast_opts(),
    )

    @srv_inv.command(
        "vault-rotate",
        "Rotate",
        expose=MCP,
        task="required",
        confirmation_mode="host-verified",
    )
    async def vault_rotate(input: Any) -> CommandResult[Any]:
        return success({"rotated": True})

    async with _http_client(srv_inv) as http:
        _, created = await _rpc(
            http, "tools/call", {"name": "vault-rotate", "arguments": {}}, elicitation={"url": {}}
        )
        tid = created["result"]["taskId"]
        k1, _ = _single_question(await _wait_input(http, tid, elicitation={"url": {}}))
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {k1: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        # Wait for the new key after RelayInvalid triggers a fresh begin()
        k2: str | None = None
        for _ in range(80):
            _, polled = await _rpc(http, "tasks/get", {"taskId": tid}, elicitation={"url": {}})
            res = polled.get("result") or {}
            if res.get("status") == "input_required":
                cur_k, _ = _single_question(res)
                if cur_k != k1:
                    k2 = cur_k
                    break
            await asyncio.sleep(0.015)
        assert k2 is not None and k2 != k1
        await _rpc(
            http,
            "tasks/update",
            {"taskId": tid, "inputResponses": {k2: {"action": "accept"}}},
            elicitation={"url": {}},
        )
        done = await _wait_terminal(http, tid, elicitation={"url": {}})
        assert done["status"] == "completed"
        assert _unwrap_task_result(done)["data"] == {"rotated": True}
