"""Tests for the skill catalog check in ``afd validate --surface``."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from contextlib import contextmanager
from typing import Any

import pytest
from click.testing import CliRunner
from pydantic import BaseModel

from afd import ExposeOptions, success
from afd.cli.main import cli
from afd.cli.surface_skills import SKILLS_EXTENSION_ID, check_skill_catalog
from afd.transports.base import JsonRpcError
from afd.transports.mock import MockTransport


class _FakeSkillsTransport:
    def __init__(
        self,
        *,
        capabilities: dict[str, Any] | None = None,
        handler: Any = None,
    ) -> None:
        self.capabilities = capabilities
        self._handler = handler
        self.requests: list[tuple[str, dict[str, Any] | None]] = []

    async def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        del timeout
        self.requests.append((method, params))
        if callable(self._handler):
            value = self._handler(method, params)
            if asyncio.iscoroutine(value):
                return await value
            return value
        raise JsonRpcError(-32601, f"Method not found: {method}")


def _skill_md(name: str) -> str:
    return f"---\nname: {name}\ndescription: The {name} skill\n---\n\n# {name}\n"


@pytest.mark.asyncio
async def test_skips_skills_list_when_extension_not_declared() -> None:
    transport = _FakeSkillsTransport(capabilities={"tools": {}})
    result = await check_skill_catalog(transport)
    assert result.skill_count is None
    assert result.findings == []
    assert result.warning is None
    assert transport.requests == []

    no_caps = _FakeSkillsTransport(capabilities=None)
    result_none = await check_skill_catalog(no_caps)
    assert result_none.findings == []
    assert result_none.warning is None
    assert no_caps.requests == []


@pytest.mark.asyncio
async def test_warns_when_declared_extension_fails_or_is_unrouted() -> None:
    caps = {"extensions": {SKILLS_EXTENSION_ID: {}}}

    not_found = _FakeSkillsTransport(capabilities=caps)
    res_nf = await check_skill_catalog(not_found)
    assert res_nf.findings == []
    assert res_nf.warning is not None
    assert "does not serve skills/list" in res_nf.warning

    def _boom(_method: str, _params: Any) -> Any:
        raise RuntimeError("socket hang up")

    failing = _FakeSkillsTransport(capabilities=caps, handler=_boom)
    res_fail = await check_skill_catalog(failing)
    assert res_fail.findings == []
    assert res_fail.warning == "Could not read the skill catalog (skills/list): socket hang up"

    empty = _FakeSkillsTransport(capabilities=caps, handler=lambda _m, _p: {})
    res_empty = await check_skill_catalog(empty)
    assert res_empty.warning is not None
    assert "no skills array" in res_empty.warning


@pytest.mark.asyncio
async def test_paginates_counts_malformed_and_stops_on_repeating_cursor() -> None:
    caps = {"extensions": {SKILLS_EXTENSION_ID: {}}}

    def _entry(name: str) -> dict[str, Any]:
        return {
            "uri": f"skill://{name}/SKILL.md",
            "frontmatter": {"name": name},
            "resources": [{"uri": f"skill://{name}/SKILL.md", "size": 10}],
        }

    pages = {
        None: {"skills": [_entry(f"s-{i}") for i in range(99)], "nextCursor": "p2"},
        "p2": {
            "skills": [
                {
                    "uri": "skill://live/SKILL.md",
                    "frontmatter": {"name": "live"},
                    "resources": "dynamic",
                },
                {
                    "uri": "skill://odd/SKILL.md",
                    "frontmatter": {"name": "odd"},
                    "resources": [None, {"uri": "skill://odd/big.md", "size": 200_000}],
                },
            ]
        },
    }

    transport = _FakeSkillsTransport(
        capabilities=caps,
        handler=lambda _method, params: pages[(params or {}).get("cursor")],
    )
    check = await check_skill_catalog(transport)
    assert transport.requests == [("skills/list", {}), ("skills/list", {"cursor": "p2"})]
    assert check.skill_count == 101
    assert [(f.rule, f.skill) for f in check.findings] == [
        ("claude-code-file-size", "odd"),
        ("claude-code-skill-count", "odd"),
    ]
    assert check.warning is not None
    assert "1 skills/list entries or manifest files have no uri" in check.warning

    looping = _FakeSkillsTransport(
        capabilities=caps,
        handler=lambda _method, _params: {"skills": [], "nextCursor": "again"},
    )
    res_loop = await check_skill_catalog(looping)
    assert res_loop.findings == []
    assert res_loop.warning is not None
    assert "did not end within" in res_loop.warning


@pytest.mark.asyncio
async def test_suppressions_by_rule_and_rule_skill() -> None:
    transport = MockTransport()
    transport.capabilities = {"extensions": {SKILLS_EXTENSION_ID: {}}}
    transport.add_mock_request_response(
        "skills/list",
        {
            "skills": [
                {
                    "uri": "skill://big-reference/SKILL.md",
                    "frontmatter": {"name": "big-reference"},
                    "resources": [
                        {"uri": "skill://big-reference/SKILL.md", "size": 100},
                        {"uri": "skill://big-reference/a.md", "size": 150_000},
                    ],
                }
            ]
        },
    )

    for suppression in ("claude-code-file-size", "claude-code-file-size:big-reference"):
        check = await check_skill_catalog(transport, [suppression])
        assert [f.suppressed for f in check.findings] == [True]

    other = await check_skill_catalog(transport, ["claude-code-file-size:other"])
    assert [f.suppressed for f in other.findings] == [False]


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _serve_live_http(server: Any):
    import uvicorn

    port = _free_port()
    app = server.streamable_http_app(stateless_http=True, json_response=True)
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    uvi = uvicorn.Server(config)
    thread = threading.Thread(target=uvi.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while not uvi.started:
        if time.monotonic() >= deadline:
            uvi.should_exit = True
            raise RuntimeError("uvicorn server did not start in time")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        uvi.should_exit = True
        server.stop_tasks()
        thread.join(timeout=5.0)


def test_cli_validate_surface_against_live_python_server_with_oversized_skill() -> None:
    pytest.importorskip("mcp")
    pytest.importorskip("uvicorn")

    from afd.server import Skill, SkillCatalog, create_server

    class PingInput(BaseModel):
        pass

    class PingOutput(BaseModel):
        pong: bool

    catalog = SkillCatalog(
        [
            Skill(path="small", files={"SKILL.md": _skill_md("small")}),
            Skill(
                path="acme/big-reference",
                files={
                    "SKILL.md": _skill_md("big-reference"),
                    "references/api.md": "x" * 150_000,
                },
            ),
        ]
    )
    server = create_server("skills-demo", skills=catalog, tool_strategy="individual")

    @server.command(
        name="ping-send",
        description="Send a ping request to verify server availability",
        category="system",
        input_schema=PingInput,
        output_schema=PingOutput,
        expose=ExposeOptions(mcp=True),
    )
    async def ping_send(_input: PingInput):
        return success(PingOutput(pong=True))

    runner = CliRunner()
    with _serve_live_http(server) as url:
        # 1. Default mode: prints warning, exits 0
        res = runner.invoke(cli, ["validate", "--surface", "-s", url])
        assert res.exit_code == 0, res.output
        assert "claude-code-file-size" in res.output
        assert "big-reference" in res.output
        assert "references/api.md" in res.output
        assert "Claude Code" in res.output

        # 2. --json mode: includes skills findings and exits 0 without --strict
        res_json = runner.invoke(cli, ["--json", "validate", "--surface", "-s", url])
        assert res_json.exit_code == 0, res_json.output
        data = json.loads(res_json.output)["data"]
        assert data["valid"] is True
        assert data["skills"]["skillCount"] == 2
        assert len(data["skills"]["findings"]) == 1
        assert data["skills"]["findings"][0]["rule"] == "claude-code-file-size"
        assert data["skills"]["findings"][0]["skill"] == "big-reference"
        assert data["skills"]["findings"][0]["file"] == "references/api.md"
        assert data["skills"]["findings"][0]["suppressed"] is False
        assert data["summary"]["warningCount"] >= 1

        # 3. --strict mode: fails with exit 1 on skill warning
        res_strict = runner.invoke(cli, ["validate", "--surface", "--strict", "-s", url])
        assert res_strict.exit_code == 1, res_strict.output
        assert "claude-code-file-size" in res_strict.output

        # 4. --strict --suppress rule:skill: suppresses the warning and passes
        res_suppressed = runner.invoke(
            cli,
            [
                "--json",
                "validate",
                "--surface",
                "--strict",
                "--suppress",
                "claude-code-file-size:big-reference",
                "-s",
                url,
            ],
        )
        assert res_suppressed.exit_code == 0, res_suppressed.output
        suppressed_data = json.loads(res_suppressed.output)["data"]
        assert suppressed_data["valid"] is True
        assert suppressed_data["skills"]["findings"][0]["suppressed"] is True
        assert suppressed_data["summary"]["suppressedCount"] >= 1


@pytest.mark.asyncio
async def test_check_skill_catalog_warns_when_transport_lacks_send_request() -> None:
    class _NoSendRequest:
        capabilities = {"extensions": {SKILLS_EXTENSION_ID: {}}}

    result = await check_skill_catalog(_NoSendRequest())
    assert result.skill_count is None
    assert result.findings == []
    assert result.warning is not None
    assert "cannot send skills/list" in result.warning


@pytest.mark.asyncio
async def test_mock_transport_send_request_handlers_and_reset() -> None:
    transport = MockTransport()
    transport.capabilities = {"extensions": {SKILLS_EXTENSION_ID: {}}}
    with pytest.raises(JsonRpcError) as exc_info:
        await transport.send_request("skills/list", {})
    assert exc_info.value.code == -32601

    transport.add_mock_request_response("sync-op", lambda params: {"echo": params})

    async def _async_op(params: dict[str, Any]) -> dict[str, Any]:
        return {"asyncEcho": params}

    transport.add_mock_request_response("async-op", _async_op)
    assert await transport.send_request("sync-op", {"k": 1}) == {"echo": {"k": 1}}
    assert await transport.send_request("async-op", {"k": 2}) == {"asyncEcho": {"k": 2}}

    transport.reset()
    assert transport.capabilities is None
    with pytest.raises(JsonRpcError):
        await transport.send_request("sync-op", {})


@pytest.mark.asyncio
async def test_http_transport_capabilities_and_send_request() -> None:
    from unittest.mock import AsyncMock, MagicMock

    from afd.transports.http import HttpTransport

    transport = HttpTransport("http://127.0.0.1:9999/message")
    fake_client = MagicMock()
    fake_client.get = AsyncMock(return_value=MagicMock(is_success=True, status_code=200))

    def _make_resp(result_body: dict[str, Any]) -> MagicMock:
        resp = MagicMock(is_success=True, status_code=200)
        resp.json.return_value = {"jsonrpc": "2.0", "id": 1, "result": result_body}
        return resp

    fake_client.post = AsyncMock(
        side_effect=[
            _make_resp(
                {
                    "serverInfo": {"name": "demo", "version": "1.0"},
                    "capabilities": {"extensions": {SKILLS_EXTENSION_ID: {}}},
                }
            ),
            _make_resp({"skills": []}),
        ]
    )
    transport._client = fake_client
    await transport._initialize()
    assert transport.capabilities == {"extensions": {SKILLS_EXTENSION_ID: {}}}
    listed = await transport.send_request("skills/list", {})
    assert listed == {"skills": []}


@pytest.mark.asyncio
async def test_sse_transport_send_request_on_client_session() -> None:
    from unittest.mock import AsyncMock

    from afd.transports.sse import SseTransport

    transport = SseTransport("http://127.0.0.1:9999/sse")
    fake_result = type(
        "_Result",
        (),
        {"model_dump": lambda self, **_: {"skills": [{"uri": "skill://a/SKILL.md"}]}},
    )()

    class _FakeClientSession:
        send_request = AsyncMock(return_value=fake_result)

    transport._session = _FakeClientSession()
    listed = await transport.send_request("skills/list", {"cursor": "p1"})
    assert listed == {"skills": [{"uri": "skill://a/SKILL.md"}]}
    assert _FakeClientSession.send_request.await_count == 1
    sent_request = _FakeClientSession.send_request.await_args.args[0]
    assert sent_request.method == "skills/list"
    assert sent_request.params.model_dump(exclude_none=True) == {"cursor": "p1"}


def test_json_validate_surface_exits_1_on_invalid_command_only_surface() -> None:
    import sys
    from unittest.mock import AsyncMock, MagicMock, patch

    from afd.transports.base import ToolInfo

    cli_main = sys.modules["afd.cli.main"]

    transport = MagicMock()
    transport.capabilities = {"tools": {}}
    transport.connect = AsyncMock()
    transport.disconnect = AsyncMock()
    transport.list_tools = AsyncMock(
        return_value=[
            ToolInfo(
                name="badName",
                description="Creates a new item in the workspace",
                input_schema={"type": "object", "properties": {}},
                meta={"category": "items"},
            )
        ]
    )

    runner = CliRunner()
    with patch.object(cli_main, "_get_transport", return_value=transport):
        res = runner.invoke(cli, ["--json", "validate", "--surface", "-s", "mock"])

    assert res.exit_code == 1, res.output
    data = json.loads(res.output)["error"]["details"]
    assert data["valid"] is False
    assert "skills" not in data
