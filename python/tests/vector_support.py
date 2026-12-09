"""Shared support for the tests that read ``spec/vectors/`` (#3156).

- :func:`load` reads one vector file, and :func:`assert_not_a_gap` checks that Python is not
  listed in its ``gaps``. :func:`load_for` reads a file as an implementation that claims only
  some profiles runs it, the core alone by default (#2904, #4414).
- :func:`cases` names each case for ``pytest.mark.parametrize``, skips cases by name with a
  reason, and fails collection when a skipped name is no longer in the file.
- :func:`assert_result` compares a result with a case's expected ``CommandResult`` members:
  ``success``, ``data``, and the error's ``code``, ``message``, ``suggestion``, ``retryable`` and
  ``recovery``. Feature-specific members stay in each test file.
- The MCP drivers: :func:`http_client` serves a server's Streamable HTTP app in process,
  :func:`post_modern` and :func:`call_tool` send MCP 2026-07-28 requests to it,
  :func:`legacy_session` and :func:`post_legacy` speak 2025-11-25 over a session, and
  :func:`stream_session` runs the server over in-memory JSON-RPC streams, as stdio carries them.
  :func:`tool_result` unwraps the ``CommandResult`` a ``tools/call`` result carries.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import AsyncIterator, Callable, Iterable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest

SPEC = Path(__file__).resolve().parents[2] / "spec"
VECTORS_DIR = SPEC / "vectors"
LANGUAGE = "python"
MODERN = "2026-07-28"
LEGACY = "2025-11-25"


# ─── Loading ──────────────────────────────────────────────────────────────────────────────────


def load(file: str) -> Any:
    """Read and parse ``spec/vectors/<file>``. Name the file in full (``"dispatch.json"``):
    alfred's parity check looks for that literal in each language's vector tests."""
    return json.loads((VECTORS_DIR / file).read_text(encoding="utf-8"))


def _select(value: Any, path: str) -> list[tuple[Any, Any]]:
    """The slots (parent, key) a ``spec/registry.json`` path picks: segments split by ``/``,
    where ``name[*]`` walks every element of array ``name`` and ``name[key=value]`` the element
    whose ``key`` is ``value``. Only slots that exist. This is the grammar ``spec/registry.md``
    states, with string or integer keys; TypeScript's ``select`` also reads forms no registry path
    uses (a numeric step into an array, two ``=`` in a selector), which this does not."""
    nodes = [value]
    picked: list[tuple[Any, Any]] = []
    for segment in path.split("/"):
        match = re.fullmatch(r"([^\[\]]+)(?:\[(\*|[^=\]]+=[^\]]+)\])?", segment)
        if match is None:
            return []
        name, selector = match.group(1), match.group(2)
        following: list[Any] = []
        picked = []
        for node in nodes:
            if not isinstance(node, dict) or name not in node:
                continue
            member = node[name]
            if selector is None:
                picked.append((node, name))
                following.append(member)
            elif isinstance(member, list):
                key, wanted = (None, None) if selector == "*" else selector.split("=", 1)
                for index, item in enumerate(member):
                    if key is None or _member_text(item, key) == wanted:
                        picked.append((member, index))
                        following.append(item)
        nodes = following
    return picked


def _member_text(item: Any, key: str) -> str | None:
    """Member ``key`` of ``item`` as TypeScript's ``String()`` writes it, for ``[key=value]`` and
    the ``parts`` keys; ``None`` when ``item`` has no such member."""
    if not isinstance(item, dict) or key not in item:
        return None
    value = item[key]
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    return value if isinstance(value, str) else json.dumps(value)


def _remove(slots: list[tuple[Any, Any]]) -> None:
    # Array slots go last first, so earlier indexes stay valid.
    for parent, key in reversed(slots):
        del parent[key]


def load_for(file: str, profiles: Iterable[str] = ()) -> Any:
    """``spec/vectors/<file>`` as an implementation that claims only ``profiles`` runs it
    (``spec/registry.md``, "Running the core alone"): the setup ``registry.json``'s
    ``profileSetup`` gives to a profile it does not claim is left out, and so are the sections
    and entries ``parts`` gives to such a profile. With no profiles, this is the core alone.
    Mirrors TypeScript's ``loadVectorsFor`` (``packages/core/test-support/vectors.ts``)."""
    claimed_profiles = set(profiles)

    def claimed(owner: str) -> bool:
        return owner == "core" or owner in claimed_profiles

    path = f"spec/vectors/{file}"
    vectors = copy.deepcopy(load(file))
    registry = json.loads((SPEC / "registry.json").read_text(encoding="utf-8"))

    for setup in registry.get("profileSetup", []):
        if setup["file"] != path or claimed(setup["profile"]):
            continue
        for rule in setup.get("removeNames", []):
            names = set(vectors.get(rule["listedIn"]) or [])
            for parent, key in _select(vectors, rule["from"]):
                parent[key] = [item for item in parent[key] if item not in names]
        for removed in setup.get("remove", []):
            _remove(_select(vectors, removed))

    records = [part for part in registry.get("parts", []) if part["file"] == path]
    # Deeper entries first, so an entry inside an item another rule removes is still found.
    rules = sorted(
        (rule for part in records for rule in part.get("entries", [])),
        key=lambda rule: -len(rule["path"].split("/")),
    )
    for rule in rules:
        dropped = {
            name for owner, names in rule["owners"].items() if not claimed(owner) for name in names
        }
        for parent, key in _select(vectors, rule["path"]):
            items = parent[key]
            if isinstance(items, list):
                parent[key] = [
                    item for item in items if _member_text(item, rule["key"]) not in dropped
                ]
    for part in records:
        for section, owner in part.get("sections", {}).items():
            if not claimed(owner):
                vectors.pop(section, None)
    return vectors


def python_gap(vectors: Mapping[str, Any]) -> Any:
    """What the file's ``gaps`` lists for Python, or ``None``."""
    return vectors["gaps"].get(LANGUAGE)


def assert_not_a_gap(vectors: Mapping[str, Any]) -> None:
    """The file has a ``gaps`` table and Python is not in it."""
    assert isinstance(vectors.get("gaps"), dict), "the vector file has no gaps table"
    assert LANGUAGE not in vectors["gaps"], f"Python is a documented gap: {vectors['gaps']}"


# ─── Named cases ──────────────────────────────────────────────────────────────────────────────


def cases(
    items: Iterable[Any],
    *,
    name: str | Callable[[Any], str] = "description",
    skip: Mapping[str, str] | None = None,
) -> list[Any]:
    """Each case as a ``pytest.param`` named by its ``name`` member (or ``name(case)``).

    ``skip`` maps a case's name to the reason it is skipped. A skipped name the file no longer
    has raises ``ValueError``, so the test module fails to collect instead of skipping nothing.
    """
    items = list(items)
    named = [(item[name] if isinstance(name, str) else name(item), item) for item in items]
    skip = dict(skip or {})
    names = [case_name for case_name, _ in named]
    missing = sorted(set(skip) - set(names))
    if missing:
        raise ValueError(f"skipped cases no longer in the vector file: {missing}")
    shared = sorted(case_name for case_name in skip if names.count(case_name) > 1)
    if shared:
        raise ValueError(f"skipped names more than one case has: {shared}")
    return [
        pytest.param(
            item,
            id=case_name,
            marks=[pytest.mark.skip(reason=skip[case_name])] if case_name in skip else [],
        )
        for case_name, item in named
    ]


# ─── Results ──────────────────────────────────────────────────────────────────────────────────


def wire(value: Any) -> Any:
    """A result as its wire JSON; a dict is returned as it is."""
    if hasattr(value, "model_dump"):
        from afd.core.wire import to_wire

        return to_wire(value)
    return value


def is_subset(actual: Any, expected: Any) -> bool:
    """Whether every member of ``expected`` is in ``actual``, recursively. Lists match item by
    item and must be the same length; other values must be equal, and a boolean on either side
    matches only the same boolean (``1`` is not ``True``)."""
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            key in actual and is_subset(actual[key], value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(actual) == len(expected)
            and all(is_subset(a, e) for a, e in zip(actual, expected, strict=True))
        )
    return same(actual, expected)


def same(actual: Any, expected: Any) -> bool:
    """``actual == expected``, except that a boolean on either side matches only itself."""
    if isinstance(actual, bool) or isinstance(expected, bool):
        return actual is expected
    return actual == expected


_ERROR_MEMBERS = ("code", "message", "suggestion", "retryable", "recovery")


def assert_result(
    actual: Any,
    expected: Mapping[str, Any],
    where: str = "",
    *,
    data_subset: bool = False,
    require: Iterable[str] = (),
) -> dict[str, Any]:
    """Check the generic ``CommandResult`` members ``expected`` names against ``actual`` (a
    result model or its wire JSON) and return the wire JSON.

    ``success`` and ``data`` are compared exactly, ``data`` as a subset with ``data_subset``; a
    case's ``data`` needs a ``data`` member, even ``null``. The
    error members ``code``, ``message``, ``suggestion``, ``retryable`` and ``recovery`` are
    compared with the error's; an absent member reads as ``None``, so ``"recovery": null`` means
    the error carries none. Each member ``require`` names must be in ``expected``, so a case that
    drops one fails instead of checking less.
    """
    missing = [member for member in require if member not in expected]
    assert not missing, f"{where}: the case has no {missing}"
    value = wire(actual)
    said = f"{where}: {json.dumps(value, default=str)}" if where else json.dumps(value, default=str)
    if "success" in expected:
        assert value["success"] is expected["success"], said
    if "data" in expected:
        assert "data" in value, f"no data, {said}"
        if data_subset:
            assert is_subset(value.get("data"), expected["data"]), said
        else:
            assert value.get("data") == expected["data"], said
    named = [member for member in _ERROR_MEMBERS if member in expected]
    if named:
        error = value.get("error")
        assert isinstance(error, dict), said
        for member in named:
            assert same(error.get(member), expected[member]), f"error.{member}, {said}"
    return value


# ─── MCP drivers ──────────────────────────────────────────────────────────────────────────────


def modern_meta(extra: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """The request ``_meta`` an MCP 2026-07-28 client sends; ``extra`` adds or replaces keys."""
    return {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {"name": "vectors", "version": "0"},
        **(extra or {}),
    }


def tool_result(value: Any) -> Any:
    """The ``CommandResult`` JSON a ``tools/call`` result carries.

    Takes a JSON-RPC response body, its ``result`` or an SDK ``CallToolResult``, and reads the
    first text content, else ``structuredContent``. When both are there they must agree.
    """
    if hasattr(value, "content"):
        parsed = json.loads(value.content[0].text)
        structured = getattr(value, "structured_content", None)
    else:
        result = value["result"] if "jsonrpc" in value else value
        content = result.get("content") or []
        structured = result.get("structuredContent")
        if not (content and content[0].get("type") == "text"):
            assert structured is not None, f"the result carries no CommandResult: {result}"
            return structured
        parsed = json.loads(content[0]["text"])
    assert structured is None or structured == parsed, "structuredContent differs from the text"
    return parsed


@asynccontextmanager
async def http_client(
    server: Any, *, stateless: bool = True, asgi_middleware: Any = None
) -> AsyncIterator[Any]:
    """An ``httpx.AsyncClient`` on the server's Streamable HTTP app (JSON responses), with the
    app's lifespan running."""
    import httpx

    app = server.streamable_http_app(stateless_http=stateless, json_response=True)
    if asgi_middleware is not None:
        app.add_middleware(asgi_middleware)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000"
        ) as http,
    ):
        yield http


_NAMED_BY = {"tools/call": "name", "prompts/get": "name", "resources/read": "uri"}


async def post_modern(
    http: Any,
    method: str,
    params: Mapping[str, Any] | None = None,
    *,
    headers: Mapping[str, str] | None = None,
    include_mcp_name: bool = True,
    request_id: int = 1,
    expected_status: int | None = 200,
) -> tuple[int, dict[str, Any]]:
    """One MCP 2026-07-28 request over Streamable HTTP: returns the status and JSON body.

    ``params["_meta"]`` is merged over :func:`modern_meta`. ``Mcp-Name`` is sent for
    ``tools/call``, ``prompts/get`` and ``resources/read`` unless ``include_mcp_name`` is false.
    """
    full_params = dict(params or {})
    full_params["_meta"] = modern_meta(full_params.get("_meta"))
    request_headers = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": method,
    }
    named_by = _NAMED_BY.get(method)
    if include_mcp_name and named_by and isinstance(full_params.get(named_by), str):
        request_headers["Mcp-Name"] = full_params[named_by]
    request_headers.update(headers or {})
    response = await http.post(
        "/mcp",
        headers=request_headers,
        json={"jsonrpc": "2.0", "id": request_id, "method": method, "params": full_params},
    )
    if expected_status is not None:
        assert response.status_code == expected_status, response.text
    return response.status_code, response.json()


async def call_tool(
    http: Any,
    name: str,
    arguments: Any,
    *,
    meta: Mapping[str, Any] | None = None,
    headers: Mapping[str, str] | None = None,
    request_id: int = 1,
    expected_status: int | None = 200,
    **params: Any,
) -> dict[str, Any]:
    """One MCP 2026-07-28 ``tools/call`` over Streamable HTTP: returns the JSON-RPC body.
    ``params`` adds members to the request's ``params`` (an ``inputResponses`` round, say)."""
    _, body = await post_modern(
        http,
        "tools/call",
        {"name": name, "arguments": arguments, "_meta": dict(meta or {}), **params},
        headers=headers,
        request_id=request_id,
        expected_status=expected_status,
    )
    return body


_JSON_HEADERS = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
}


async def legacy_session(http: Any) -> tuple[str, dict[str, Any]]:
    """Open an MCP 2025-11-25 session (``initialize``, then ``notifications/initialized``) on a
    stateful app: returns the session id and the ``initialize`` result."""
    init = await http.post(
        "/mcp",
        headers=_JSON_HEADERS,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": LEGACY,
                "capabilities": {},
                "clientInfo": {"name": "legacy-test", "version": "0"},
            },
        },
    )
    assert init.status_code == 200, init.text
    session_id = init.headers["mcp-session-id"]
    notified = await http.post(
        "/mcp",
        headers={**_JSON_HEADERS, "Mcp-Session-Id": session_id, "MCP-Protocol-Version": LEGACY},
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
    )
    assert notified.status_code in (200, 202), notified.text
    return session_id, init.json()["result"]


async def post_legacy(
    http: Any, session_id: str, method: str, params: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """One MCP 2025-11-25 request on an open session: returns the JSON body."""
    body: dict[str, Any] = {"jsonrpc": "2.0", "id": 2, "method": method}
    if params is not None:
        body["params"] = dict(params)
    response = await http.post(
        "/mcp",
        headers={**_JSON_HEADERS, "Mcp-Session-Id": session_id, "MCP-Protocol-Version": LEGACY},
        json=body,
    )
    assert response.status_code == 200, response.text
    return response.json()


@asynccontextmanager
async def stream_session(server: Any) -> AsyncIterator[tuple[Any, Any]]:
    """Run the server's low-level MCP server over in-memory JSON-RPC streams, the messages stdio
    carries. Yields ``send(method, params=None, *, req_id=1)``, which returns the reply as JSON,
    and ``notify(method, params=None)``."""
    import anyio
    from mcp.shared.message import SessionMessage
    from mcp_types import JSONRPCNotification, JSONRPCRequest

    from afd.server.sdk_internals import lowlevel_server

    lowlevel = lowlevel_server(server._create_mcp_server())
    assert lowlevel is not None
    c2s_send, c2s_recv = anyio.create_memory_object_stream[SessionMessage | Exception](32)
    s2c_send, s2c_recv = anyio.create_memory_object_stream[SessionMessage](32)

    async def send(
        method: str, params: Mapping[str, Any] | None = None, *, req_id: int = 1
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = dict(params)
        await c2s_send.send(SessionMessage(JSONRPCRequest.model_validate(payload)))
        reply = await s2c_recv.receive()
        return reply.message.model_dump(by_alias=True, exclude_none=True)

    async def notify(method: str, params: Mapping[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = dict(params)
        await c2s_send.send(SessionMessage(JSONRPCNotification.model_validate(payload)))

    async with anyio.create_task_group() as tg:
        tg.start_soon(lowlevel.run, c2s_recv, s2c_send, lowlevel.create_initialization_options())
        try:
            yield send, notify
        finally:
            await c2s_send.aclose()
            await s2c_recv.aclose()
            tg.cancel_scope.cancel()
