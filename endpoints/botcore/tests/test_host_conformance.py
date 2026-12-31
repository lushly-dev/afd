"""AFD protocol and vector conformance for a Botcore managed host (#1791).

Builds a real Botcore :class:`CommandHost` serving the shared todo conformance commands
with Botcore :class:`CommandPolicy` declarations through :func:`create_host_mcp_server`,
and runs:

- All 29 cases in ``spec/protocol-conformance.json`` (27 tool cases and 2 handshake cases,
  51 era-specific executions) across both MCP eras (``legacy`` 2025 stateful Streamable HTTP
  and ``modern`` 2026-07-28 stateless Streamable HTTP, both driven via Starlette ``TestClient``),
  enforcing AFD wire rules (``isError`` parity, ``structuredContent`` parity, camelCase / no-null
  envelope keys, and JSON Schema validation against ``spec/schema/{result,batch,pipeline}.json``)
  on every setup, main, and follow-up tool reply.
- Shared HTTP contract-advertisement vectors (``spec/vectors/contract-advertisement.json``:
  ``default-http`` and ``opt-in-http``, asserting both expected-present and ``expectAbsent``).
- Shared hybrid tool-strategy vectors (``spec/vectors/tool-strategies.json``: all 4 server
  vectors ``contexts``, ``no-contexts``, ``ttl``, and ``cap`` with lists, ``ttlMs``, calls and
  confirmations, plus all 10 ``constructionFailures``).
- Botcore policy conformance (``dev.botcore/policy`` T2 key rule, ``EFFECT_DENIED`` under
  the ``inspection`` profile, and ``readOnlyHint``/``destructiveHint``/``_meta.mutation``
  from ``EFFECT_METADATA``).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from afd import PYTHON_SUPPORTED_PROFILES, ExposeOptions, error, success
from afd.core.commands import CommandDefinition
from afd.core.meta_keys import check_meta_entry
from afd.server import ContextConfig, IdempotencyOptions, create_approval_middleware
from afd.server.auth import McpAuthOptions
from afd.server.auth_jwt import TokenRequest, TokenVerification, TokenVerified
from afd.server.auth_rules import Credentials
from afd.server.resources import ResourceContents, ResourceEntry
from referencing import Registry, Resource
from starlette.testclient import TestClient

from botcore.context import ExecutionContext
from botcore.host import BOTCORE_POLICY_META_KEY, CommandHost, CommandPolicy
from botcore.host_surfaces import create_host_mcp_server

ROOT = Path(__file__).resolve().parents[3]
SPEC_DIR = ROOT / "spec"
PROTOCOL_CASES = json.loads((SPEC_DIR / "protocol-conformance.json").read_text(encoding="utf-8"))
CONTRACT_VECTORS = json.loads(
    (SPEC_DIR / "vectors" / "contract-advertisement.json").read_text(encoding="utf-8")
)
STRATEGY_VECTORS = json.loads(
    (SPEC_DIR / "vectors" / "tool-strategies.json").read_text(encoding="utf-8")
)

LEGACY_VERSION = "2025-11-25"
MODERN_VERSION = "2026-07-28"
_LEGACY_INIT = {
    "protocolVersion": LEGACY_VERSION,
    "capabilities": {},
    "clientInfo": {"name": "botcore-conformance", "version": "1.0.0"},
}
_FREE_FORM_KEYS = frozenset({"data", "details", "undoArgs"})

TODO_CONTEXTS = [
    ContextConfig(name="todo-reading", description="Read-only todo inspection"),
    ContextConfig(name="todo-editing", description="Mutating todo edits"),
]


class _StaticResources:
    def list(self) -> list[ResourceEntry]:
        return [
            ResourceEntry(
                uri="ui://botcore/home",
                name="home",
                mime_type="text/html;profile=mcp-app",
            )
        ]

    async def read(self, uri: str) -> ResourceContents:
        return ResourceContents(
            uri=uri,
            mime_type="text/html;profile=mcp-app",
            text="<p>botcore</p>",
        )


class _StaticVerifier:
    async def verify(self, _token: str, _request: TokenRequest | None = None) -> TokenVerification:
        return TokenVerified(
            credentials=Credentials(
                issuer="https://auth.example.test",
                subject="user-1",
                client_id="client-1",
                scopes=("todo:read",),
                resource="https://example.test/mcp",
                expires_at=4_000_000_000,
                issued_at=1_700_000_000,
            )
        )


def _schema_registry() -> Registry[Any]:
    """Local JSON Schema registry resolving relative ``$ref``s inside ``spec/schema/``."""
    resources: list[tuple[str, Resource[Any]]] = []
    for path in sorted((SPEC_DIR / "schema").glob("*.json")):
        schema = json.loads(path.read_text(encoding="utf-8"))
        resource = Resource.from_contents(schema)
        if "$id" in schema:
            resources.append((schema["$id"], resource))
        resources.append((path.name, resource))
        resources.append((path.as_uri(), resource))
    return Registry().with_resources(resources)


_REGISTRY = _schema_registry()
_VALIDATORS: dict[str, jsonschema.Draft202012Validator] = {}


def _validator_for(command: str) -> jsonschema.Draft202012Validator:
    rel = PROTOCOL_CASES["schemas"].get(command, PROTOCOL_CASES["schemas"]["default"])
    if rel not in _VALIDATORS:
        schema = json.loads((ROOT / rel).read_text(encoding="utf-8"))
        _VALIDATORS[rel] = jsonschema.Draft202012Validator(schema, registry=_REGISTRY)
    return _VALIDATORS[rel]


def _check_wire_keys(value: Any, path: str, problems: list[str]) -> None:
    if isinstance(value, list):
        for index, item in enumerate(value):
            _check_wire_keys(item, f"{path}.{index}" if path else str(index), problems)
        return
    if not isinstance(value, dict):
        return
    for key, item in value.items():
        key_path = f"{path}.{key}" if path else key
        if "_" in key:
            problems.append(f"{key_path} is not camelCase")
        if item is None:
            problems.append(f"{key_path} is null (unset fields must be omitted)")
        if key not in _FREE_FORM_KEYS:
            _check_wire_keys(item, key_path, problems)


def _assert_wire_ok(raw: Any, command: str, label: str) -> dict[str, Any]:
    """Validate an MCP ``tools/call`` result against AFD's shared wire rules.

    Mirrors ``wireProblems`` in ``packages/examples/todo/dx/conformance.ts``: ``isError``
    matches ``not success`` for non-pipeline results, ``structuredContent`` matches the
    parsed ``content[0].text`` JSON when present, envelope keys are camelCase with no
    ``null`` fields, and the payload validates against ``spec/schema/{result,batch,pipeline}.json``.
    """
    if isinstance(raw, dict):
        text = raw["content"][0]["text"]
        is_error = bool(raw.get("isError", False))
        structured = raw.get("structuredContent")
    else:
        text = raw.content[0].text
        is_error = bool(getattr(raw, "is_error", getattr(raw, "isError", False)))
        structured = getattr(raw, "structured_content", getattr(raw, "structuredContent", None))

    body: dict[str, Any] = json.loads(text)
    problems: list[str] = []
    if structured is not None and structured != body:
        problems.append("structuredContent does not match content[0].text JSON")
    if command != "afd-pipe" and isinstance(body.get("success"), bool):
        if is_error == body["success"]:
            problems.append(f"isError is {is_error} for a result with success: {body['success']}")
    schema_errors = [err.message for err in _validator_for(command).iter_errors(body)]
    if schema_errors:
        problems.append(f"schema: {'; '.join(schema_errors)}")
    _check_wire_keys(body, "", problems)
    assert not problems, f"{label} ({command}) wire problems: {problems}\nbody={body}"
    return body


class _TodoHost(CommandHost):
    """Declare the fixture's result schema on the AFD definition served over MCP."""

    def definition(self, name: str, *, isolated: bool = False) -> CommandDefinition:
        command = super().definition(name, isolated=isolated)
        if name == "todo-create":
            command.returns = {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "title": {"type": "string"},
                    "description": {"type": ["string", "null"]},
                    "priority": {"type": "string"},
                    "completed": {"type": "boolean"},
                },
                "required": ["id", "title", "description", "priority", "completed"],
            }
        return command


def _build_todo_host(tmp_path: Path, *, profile: str = "trusted-local") -> CommandHost:
    """A Botcore ``CommandHost`` serving the todo conformance commands with explicit policies."""
    items: dict[str, dict[str, Any]] = {}
    counter = {"n": 0}

    async def todo_create(
        title: str,
        description: str | None = None,
        priority: str = "medium",
    ) -> Any:
        """Create a new todo item."""
        if not title or not title.strip():
            return error(
                "VALIDATION_ERROR",
                "Title must not be empty",
                suggestion="Provide a non-empty title",
            )
        counter["n"] += 1
        item_id = f"todo-{counter['n']}"
        item = {
            "id": item_id,
            "title": title,
            "description": description,
            "priority": priority,
            "completed": False,
        }
        items[item_id] = item
        return success(item)

    async def todo_list(completed: bool | None = None) -> Any:
        """List todo items."""
        selected = [
            item for item in items.values() if completed is None or item["completed"] is completed
        ]
        return success({"items": selected, "total": len(selected)})

    async def todo_get(id: str) -> Any:
        """Get a single todo item by id."""
        item = items.get(id)
        if item is None:
            return error(
                "NOT_FOUND",
                f"Todo '{id}' not found",
                suggestion="Call todo-list to see existing todo ids",
            )
        return success(item)

    async def todo_toggle(id: str) -> Any:
        """Toggle completion of a todo item."""
        item = items.get(id)
        if item is None:
            return error(
                "NOT_FOUND",
                f"Todo '{id}' not found",
                suggestion="Call todo-list to see existing todo ids",
            )
        item["completed"] = not item["completed"]
        return success(item)

    async def todo_delete(id: str) -> Any:
        """Delete a todo item."""
        item = items.pop(id, None)
        if item is None:
            return error(
                "NOT_FOUND",
                f"Todo '{id}' not found",
                suggestion="Call todo-list to see existing todo ids",
            )
        return success({"deleted": id})

    async def todo_clear() -> Any:
        """Clear all todo items."""
        count = len(items)
        items.clear()
        return success({"cleared": count})

    async def todo_stats() -> Any:
        """Return summary statistics for todos."""
        total = len(items)
        done = sum(1 for item in items.values() if item["completed"])
        return success({"total": total, "completed": done, "pending": total - done})

    async def todo_internal_ping() -> Any:
        """Private internal probe not exposed to MCP (D4)."""
        return success({"pong": True})

    host = _TodoHost("botcore-todo", ExecutionContext(tmp_path, profile=profile))
    host.register(
        "todo-create",
        todo_create,
        CommandPolicy(("config-write",), contexts=("todo-editing",)),
    )
    host.register(
        "todo-list",
        todo_list,
        CommandPolicy(("inspect",), contexts=("todo-reading",)),
    )
    host.register(
        "todo-get",
        todo_get,
        CommandPolicy(("inspect",), contexts=("todo-reading",)),
    )
    host.register(
        "todo-toggle",
        todo_toggle,
        CommandPolicy(("config-write",), contexts=("todo-editing",)),
    )
    host.register(
        "todo-delete",
        todo_delete,
        CommandPolicy(("source-write",), contexts=("todo-editing",)),
    )
    host.register(
        "todo-clear",
        todo_clear,
        CommandPolicy(("history-write",), contexts=("todo-editing",)),
    )
    host.register(
        "todo-stats",
        todo_stats,
        CommandPolicy(("inspect",), contexts=("todo-reading",)),
    )
    host.register(
        "todo-internal-ping",
        todo_internal_ping,
        CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False, agent=True)),
    )
    return host


def _resolve_path(obj: Any, dotted: str) -> tuple[bool, Any]:
    """Walk a conformance dot-path (supporting ``.0`` indices and ``.length``)."""
    cur = obj
    for part in dotted.split("."):
        if part == "length":
            if isinstance(cur, (list, str, dict)):
                cur = len(cur)
                continue
            return False, None
        if isinstance(cur, list):
            if not part.isdigit():
                return False, None
            idx = int(part)
            if idx >= len(cur):
                return False, None
            cur = cur[idx]
        elif isinstance(cur, dict):
            if part not in cur:
                return False, None
            cur = cur[part]
        else:
            return False, None
    return True, cur


def _assert_expectations(payload: dict[str, Any], expect: dict[str, Any], case_name: str) -> None:
    for key, expected in expect.items():
        found, actual = _resolve_path(payload, key)
        if expected == {"exists": False}:
            assert not found, f"{case_name}: expected {key} to be absent, got {actual!r}"
        elif expected == {"type": "number"}:
            assert found and type(actual) in (int, float), (
                f"{case_name}: expected a number at {key}, got {actual!r}"
            )
        elif expected == {"exists": True}:
            assert found and actual is not None, (
                f"{case_name}: expected {key} to exist in {payload}"
            )
        else:
            assert found, f"{case_name}: missing path {key} in {payload}"
            assert actual == expected, f"{case_name}: {key} expected {expected!r}, got {actual!r}"


def _parse_rpc_response(response: Any) -> dict[str, Any]:
    assert response.status_code == 200, response.text
    body = response.text
    if body.startswith("event"):
        data_line = next(line for line in body.splitlines() if line.startswith("data: "))
        return json.loads(data_line[6:])
    return response.json()


def _start_legacy_session(
    http: TestClient, extra_headers: dict[str, str] | None = None
) -> tuple[str, dict[str, Any]]:
    """Open a stateful MCP 2025 session over Streamable HTTP and return ``(session_id, init)``."""
    headers = {"Accept": "application/json, text/event-stream", **(extra_headers or {})}
    init_res = http.post(
        "/mcp",
        headers=headers,
        json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": _LEGACY_INIT},
    )
    session_id = init_res.headers.get("mcp-session-id", "")
    init_payload = _parse_rpc_response(init_res)["result"]
    notif_headers = {**headers, "MCP-Protocol-Version": LEGACY_VERSION}
    if session_id:
        notif_headers["Mcp-Session-Id"] = session_id
    http.post(
        "/mcp",
        headers=notif_headers,
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
    )
    return session_id, init_payload


def _post_legacy_rpc(
    http: TestClient,
    session_id: str,
    method: str,
    params: dict[str, Any] | None = None,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    headers = {
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": LEGACY_VERSION,
        **(extra_headers or {}),
    }
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    response = http.post(
        "/mcp",
        headers=headers,
        json={"jsonrpc": "2.0", "id": 2, "method": method, "params": params or {}},
    )
    return _parse_rpc_response(response)


def _post_modern_rpc(
    http: TestClient,
    method: str,
    params: dict[str, Any] | None = None,
    extra_meta: dict[str, Any] | None = None,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    meta = {
        "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        **(extra_meta or {}),
    }
    headers = {
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": MODERN_VERSION,
        "Mcp-Method": method,
        **(extra_headers or {}),
    }
    if params and "name" in params:
        headers["Mcp-Name"] = params["name"]
    response = http.post(
        "/mcp",
        headers=headers,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": {**(params or {}), "_meta": meta},
        },
    )
    return _parse_rpc_response(response)


# ── spec/protocol-conformance.json (both MCP eras) ──────────────────────────


@pytest.mark.parametrize(
    "case",
    [c for c in PROTOCOL_CASES["tests"] if c.get("era") in (None, "legacy")],
    ids=lambda c: c["name"],
)
def test_protocol_conformance_legacy_era(tmp_path: Path, case: dict[str, Any]) -> None:
    host = _build_todo_host(tmp_path)
    server = create_host_mcp_server(host, contexts=TODO_CONTEXTS, skills=None)
    app = server.streamable_http_app(stateless_http=False)
    with TestClient(app, base_url="http://127.0.0.1:8000") as http:
        session_id, init_result = _start_legacy_session(http)
        if case["command"] == "mcp/handshake":
            contract = init_result.get("_meta", {}).get("dev.afd/contract")
            payload = {"success": True, "data": {"contract": contract}}
            _assert_expectations(payload, case["expect"], case["name"])
            return

        for idx, step in enumerate(case.get("setup", [])):
            rpc = _post_legacy_rpc(
                http,
                session_id,
                "tools/call",
                {"name": step["command"], "arguments": step.get("input", {})},
            )
            setup_reply = _assert_wire_ok(
                rpc["result"], step["command"], f"{case['name']}.setup[{idx}]"
            )
            assert setup_reply.get("success") is True, f"{case['name']} setup failed: {setup_reply}"

        rpc = _post_legacy_rpc(
            http,
            session_id,
            "tools/call",
            {"name": case["command"], "arguments": case.get("input", {})},
        )
        reply = _assert_wire_ok(rpc["result"], case["command"], case["name"])
        _assert_expectations(reply, case["expect"], case["name"])

        if "then" in case:
            then = case["then"]
            then_rpc = _post_legacy_rpc(
                http,
                session_id,
                "tools/call",
                {"name": then["command"], "arguments": then.get("input", {})},
            )
            then_reply = _assert_wire_ok(
                then_rpc["result"], then["command"], f"{case['name']}.then"
            )
            _assert_expectations(then_reply, then["expect"], f"{case['name']}.then")


@pytest.mark.parametrize(
    "case",
    [c for c in PROTOCOL_CASES["tests"] if c.get("era") in (None, "modern")],
    ids=lambda c: c["name"],
)
def test_protocol_conformance_modern_era(tmp_path: Path, case: dict[str, Any]) -> None:
    host = _build_todo_host(tmp_path)
    server = create_host_mcp_server(host, contexts=TODO_CONTEXTS, skills=None)
    app = server.streamable_http_app(stateless_http=True)

    with TestClient(app, base_url="http://127.0.0.1:8000") as http:
        if case["command"] == "mcp/handshake":
            discover = _post_modern_rpc(http, "server/discover")["result"]
            contract = discover.get("_meta", {}).get("dev.afd/contract")
            payload = {"success": True, "data": {"contract": contract}}
            _assert_expectations(payload, case["expect"], case["name"])
            return

        for idx, step in enumerate(case.get("setup", [])):
            rpc = _post_modern_rpc(
                http,
                "tools/call",
                {"name": step["command"], "arguments": step.get("input", {})},
            )
            setup_reply = _assert_wire_ok(
                rpc["result"], step["command"], f"{case['name']}.setup[{idx}]"
            )
            assert setup_reply.get("success") is True, f"{case['name']} setup failed: {setup_reply}"

        rpc = _post_modern_rpc(
            http,
            "tools/call",
            {"name": case["command"], "arguments": case.get("input", {})},
            extra_meta=case.get("meta"),
        )
        reply = _assert_wire_ok(rpc["result"], case["command"], case["name"])
        _assert_expectations(reply, case["expect"], case["name"])

        if "then" in case:
            then = case["then"]
            then_rpc = _post_modern_rpc(
                http,
                "tools/call",
                {"name": then["command"], "arguments": then.get("input", {})},
                extra_meta=then.get("meta"),
            )
            then_reply = _assert_wire_ok(
                then_rpc["result"], then["command"], f"{case['name']}.then"
            )
            _assert_expectations(then_reply, then["expect"], f"{case['name']}.then")


# ── spec/vectors/contract-advertisement.json & tool-strategies.json ─────────


def _contract_server_options(features: dict[str, Any]) -> dict[str, Any]:
    options: dict[str, Any] = {"skills": None, "instances": "single"}
    middleware = []
    if features.get("approvals"):
        middleware.append(create_approval_middleware(secret="a" * 32))
    if middleware:
        options["middleware"] = middleware
    if features.get("confirmations"):
        options["confirmations"] = "enforce"
    if features.get("contexts"):
        options["contexts"] = TODO_CONTEXTS
    if features.get("idempotency"):
        options["idempotency"] = IdempotencyOptions()
    if features.get("resourcesAndSkills"):
        options["resources"] = _StaticResources()
    if features.get("authorization"):
        options["auth"] = McpAuthOptions(
            resource="https://example.test/mcp",
            authorization_servers=["https://auth.example.test"],
            verifier=_StaticVerifier(),
        )
    return options


@pytest.mark.parametrize(
    "vector",
    [v for v in CONTRACT_VECTORS["server"] if v["transport"] == "http"],
    ids=lambda v: v["id"],
)
def test_contract_advertisement_vectors(tmp_path: Path, vector: dict[str, Any]) -> None:
    host = _build_todo_host(tmp_path)
    features = vector["features"]
    server = create_host_mcp_server(host, **_contract_server_options(features))
    auth_headers = {"Authorization": "Bearer test-token"} if features.get("authorization") else {}

    def _assert_contract(contract: dict[str, Any], era: str) -> None:
        assert contract["version"] == CONTRACT_VECTORS["coreVersion"]
        profiles = contract["profiles"]
        assert list(profiles) == sorted(profiles)
        for name in vector.get("expectPresent", []):
            assert profiles[name] == {"version": PYTHON_SUPPORTED_PROFILES[name]}
        for name in vector.get("expectIfSupported", []):
            if name in PYTHON_SUPPORTED_PROFILES and name != "tasks":
                assert profiles[name] == {"version": PYTHON_SUPPORTED_PROFILES[name]}, (
                    f"{vector['id']} {era} missing supported profile {name}"
                )
            elif name not in PYTHON_SUPPORTED_PROFILES:
                assert name not in profiles
        for name in vector.get("expectAbsent", []):
            assert name not in profiles, f"{vector['id']} {era} unexpectedly advertised {name}"

    # Legacy 2025 initialize over stateful Streamable HTTP
    legacy_app = server.streamable_http_app(stateless_http=False)
    with TestClient(legacy_app, base_url="http://127.0.0.1:8000") as http:
        _, init_result = _start_legacy_session(http, extra_headers=auth_headers)
        _assert_contract(init_result["_meta"][CONTRACT_VECTORS["metaKey"]], "legacy")

    # Modern 2026-07-28 server/discover over stateless Streamable HTTP
    modern_app = server.streamable_http_app(stateless_http=True)
    with TestClient(modern_app, base_url="http://127.0.0.1:8000") as http:
        discover = _post_modern_rpc(http, "server/discover", extra_headers=auth_headers)["result"]
        _assert_contract(discover["_meta"][CONTRACT_VECTORS["metaKey"]], "modern")


def _build_strategy_host(tmp_path: Path, *, with_confirmations: bool = False) -> CommandHost:
    host = CommandHost("notes", ExecutionContext(tmp_path, profile="trusted-local"))
    for spec_cmd in STRATEGY_VECTORS["commands"]:
        expose_cfg = spec_cmd.get("expose", {"mcp": True})
        effects = (
            ("source-write",)
            if spec_cmd.get("destructive")
            else ("config-write",)
            if spec_cmd.get("mutation")
            else ("inspect",)
        )
        confirm_prompt = spec_cmd.get("confirmPrompt") if with_confirmations else None

        async def _handler(_cmd_name: str = spec_cmd["name"]) -> Any:
            return success({"ran": _cmd_name})

        _handler.__doc__ = spec_cmd["description"]
        host.register(
            spec_cmd["name"],
            _handler,
            CommandPolicy(
                effects,
                contexts=tuple(spec_cmd.get("contexts", ())),
                expose=ExposeOptions(mcp=bool(expose_cfg.get("mcp", True))),
                confirm=bool(confirm_prompt),
                confirm_prompt=confirm_prompt,
            ),
        )
    return host


def _strategy_contexts() -> list[ContextConfig]:
    return [
        ContextConfig(name=c["name"], description=c["description"])
        for c in STRATEGY_VECTORS["contexts"]
    ]


@pytest.mark.parametrize(
    "vector",
    STRATEGY_VECTORS["servers"],
    ids=lambda s: s["id"],
)
def test_hybrid_tool_strategy_vectors(tmp_path: Path, vector: dict[str, Any]) -> None:
    cfg = vector["config"]
    host = _build_strategy_host(tmp_path, with_confirmations=bool(cfg.get("confirmations")))
    options: dict[str, Any] = {
        "tool_strategy": cfg["toolStrategy"],
        "first_class_tools": cfg["firstClassTools"],
        "bootstrap": cfg["bootstrap"],
        "skills": None,
        "instances": "single",
    }
    if cfg.get("contexts"):
        options["contexts"] = _strategy_contexts()
    if "toolsListTtlMs" in cfg:
        options["tools_list_ttl_ms"] = cfg["toolsListTtlMs"]
    if "confirmations" in cfg:
        options["confirmations"] = cfg["confirmations"]

    server = create_host_mcp_server(host, **options)
    app = server.streamable_http_app(stateless_http=True)

    with TestClient(app, base_url="http://127.0.0.1:8000") as http:
        for list_case in vector["lists"]:
            extra_meta = (
                {"dev.afd/context": list_case["context"]}
                if list_case["context"] is not None
                else None
            )
            listed = _post_modern_rpc(http, "tools/list", extra_meta=extra_meta)["result"]
            assert [tool["name"] for tool in listed["tools"]] == list_case["tools"]
            assert listed["ttlMs"] == vector["ttlMs"]

        for call_idx, call_case in enumerate(vector["calls"]):
            extra_meta = (
                {"dev.afd/context": call_case["context"]}
                if call_case["context"] is not None
                else None
            )
            rpc = _post_modern_rpc(
                http,
                "tools/call",
                {"name": call_case["tool"], "arguments": call_case.get("arguments", {})},
                extra_meta=extra_meta,
            )
            reply = _assert_wire_ok(
                rpc["result"], call_case["tool"], f"{vector['id']}.calls[{call_idx}]"
            )
            expected = call_case["expected"]
            assert reply["success"] is expected["success"], (
                f"{vector['id']} call {call_case}: {reply}"
            )
            if "code" in expected:
                assert reply["error"]["code"] == expected["code"]
            if "recovery" in expected:
                assert reply["error"]["recovery"] == expected["recovery"]


@pytest.mark.parametrize(
    "vector",
    STRATEGY_VECTORS["constructionFailures"],
    ids=lambda f: f["id"],
)
def test_hybrid_tool_strategy_construction_failures(tmp_path: Path, vector: dict[str, Any]) -> None:
    host = _build_strategy_host(tmp_path)
    cfg = vector["config"]
    options: dict[str, Any] = {
        "tool_strategy": cfg["toolStrategy"],
        "bootstrap": cfg["bootstrap"],
        "skills": None,
    }
    if "firstClassTools" in cfg:
        options["first_class_tools"] = cfg["firstClassTools"]
    if cfg.get("contexts"):
        options["contexts"] = _strategy_contexts()

    with pytest.raises(ValueError) as exc_info:
        create_host_mcp_server(host, **options)
    if vector["entry"] is not None:
        assert vector["entry"] in str(exc_info.value)


# ── Botcore-specific policy conformance on the todo host ────────────────────


async def test_botcore_conformance_policy_extension_annotations_and_profile_gate(
    tmp_path: Path,
) -> None:
    # BOTCORE_POLICY_META_KEY satisfies AFD's T2 _meta key rule.
    assert (
        check_meta_entry(BOTCORE_POLICY_META_KEY, {"effects": ["inspect"]}, allow_ui=True) is None
    )

    # Individual tools surface dev.botcore/policy and exact EFFECT_METADATA annotations.
    host = _build_todo_host(tmp_path, profile="trusted-local")
    server = create_host_mcp_server(host, command_tools=True, skills=None)
    listed = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await server.list_tools()
    }
    assert "todo-internal-ping" not in listed
    assert listed["todo-list"]["annotations"] == {"readOnlyHint": True, "destructiveHint": False}
    assert listed["todo-list"]["_meta"]["mutation"] is False
    assert listed["todo-create"]["annotations"] == {"readOnlyHint": False, "destructiveHint": False}
    assert listed["todo-create"]["_meta"]["mutation"] is True
    assert listed["todo-delete"]["annotations"] == {"readOnlyHint": False, "destructiveHint": True}
    assert listed["todo-delete"]["_meta"]["mutation"] is True
    assert listed["todo-clear"]["annotations"] == {"readOnlyHint": False, "destructiveHint": True}
    assert listed["todo-delete"]["_meta"][BOTCORE_POLICY_META_KEY]["effects"] == ["source-write"]

    # Inspection profile denies mutating commands with EFFECT_DENIED while allowing reads.
    ro_host = _build_todo_host(tmp_path, profile="inspection")
    ro_server = create_host_mcp_server(ro_host, skills=None)
    listed_ok = _assert_wire_ok(
        await ro_server.call_tool("afd-call", {"command": "todo-list", "input": {}}),
        "afd-call",
        "botcore-ro-list",
    )
    assert listed_ok["success"] is True
    denied = _assert_wire_ok(
        await ro_server.call_tool(
            "afd-call", {"command": "todo-create", "input": {"title": "Blocked"}}
        ),
        "afd-call",
        "botcore-ro-create",
    )
    assert denied["success"] is False and denied["error"]["code"] == "EFFECT_DENIED"
