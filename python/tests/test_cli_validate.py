"""Tests for per-command ``afd validate`` (parity with TypeScript ``mode: "commands"``)."""

from __future__ import annotations

import asyncio
import json
import socket
import sys
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import uvicorn
from click.testing import CliRunner

import afd.cli.main  # noqa: F401
from afd.cli.agent_contract import FORMAT_ENV
from afd.cli.command_validation import (
    get_execution_input,
    get_execution_skip_reason,
    matches_category,
    tool_category,
    validate_tool_listing,
    validate_tool_result,
)
from afd.cli.main import cli
from afd.core.result import success
from afd.transports.base import HttpStatusError, JsonRpcError, ToolExecutionError, ToolInfo
from tests.test_cli_agent_contract import afd

_cli_main = sys.modules["afd.cli.main"]


@pytest.fixture(autouse=True)
def isolated_cli_env(tmp_path, monkeypatch):
    monkeypatch.setattr(_cli_main, "STATE_FILE", tmp_path / ".afd" / "state.json")
    monkeypatch.delenv(FORMAT_ENV, raising=False)


def _tool(**overrides) -> ToolInfo:
    defaults = {
        "name": "todo-create",
        "description": "Create a todo item",
        "input_schema": {"type": "object", "properties": {"title": {"type": "string"}}},
        "meta": None,
        "annotations": None,
    }
    defaults.update(overrides)
    return ToolInfo(**defaults)


def _codes(result):
    return {
        "errors": [err.code for err in result.errors],
        "warnings": [warn.code for warn in result.warnings],
    }


# ── Category helpers (mirrors packages/cli/src/tool-category.test.ts) ─────────


class TestToolCategory:
    def test_uses_meta_category_when_advertised(self):
        assert tool_category(_tool(meta={"category": "tasks"})) == "tasks"

    def test_falls_back_to_kebab_domain_prefix(self):
        assert tool_category(_tool()) == "todo"
        assert tool_category(_tool(name="todo-create-batch")) == "todo"
        assert tool_category(_tool(meta={"category": ""})) == "todo"

    def test_uses_whole_name_without_domain_prefix(self):
        assert tool_category(_tool(name="ping")) == "ping"
        assert tool_category(_tool(name="-odd")) == "-odd"
        assert tool_category(_tool(name="todo.create")) == "todo.create"

    def test_matches_category_prefers_meta_then_prefix(self):
        assert matches_category(_tool(meta={"category": "todo"}), "todo") is True
        assert matches_category(_tool(name="todo-legacy"), "todo") is True
        assert matches_category(_tool(meta={"category": "tasks"}), "todo") is False
        assert matches_category(_tool(name="todo.create"), "todo") is False
        assert matches_category(_tool(name="todos-list"), "todo") is False


# ── Listing validation (mirrors packages/cli/src/commands/validate.test.ts) ───


class TestValidateToolListing:
    def test_accepts_well_formed_listing_entry(self):
        result = validate_tool_listing(
            _tool(meta={"examples": [{"title": "Basic", "input": {"title": "Buy milk"}}]})
        )
        assert result.valid is True
        assert result.errors == []
        assert result.warnings == []

    def test_reports_missing_name_description_and_invalid_schema(self):
        result = validate_tool_listing(
            ToolInfo(name=" ", description="", input_schema={"type": "array"})
        )
        assert result.valid is False
        assert _codes(result)["errors"] == [
            "MISSING_NAME",
            "MISSING_DESCRIPTION",
            "INVALID_INPUT_SCHEMA",
        ]

    def test_warns_about_short_description_and_rejects_missing_input_schema(self):
        result = validate_tool_listing(_tool(description="Create", input_schema=None))
        assert _codes(result) == {
            "errors": ["INVALID_INPUT_SCHEMA"],
            "warnings": ["SHORT_DESCRIPTION"],
        }

    def test_checks_advertised_examples_shape(self):
        not_array = _tool(meta={"examples": "none"})
        assert _codes(validate_tool_listing(not_array))["errors"] == ["INVALID_EXAMPLES"]

        null_examples = _tool(meta={"examples": None})
        assert _codes(validate_tool_listing(null_examples))["errors"] == ["INVALID_EXAMPLES"]

        bad_input = _tool(
            meta={
                "examples": [
                    {"title": "ok", "input": {}},
                    {"title": "bad", "input": "text"},
                ]
            }
        )
        result = validate_tool_listing(bad_input)
        assert _codes(result)["errors"] == ["INVALID_EXAMPLE_INPUT"]
        assert result.errors[0].path == "_meta.examples[1].input"

    def test_warns_about_missing_approval_policy_on_mutations_and_grouped_actions(self):
        mutating = validate_tool_listing(_tool(meta={"mutation": True}))
        assert mutating.valid is True
        assert [w.code for w in mutating.warnings] == ["MISSING_APPROVAL_POLICY"]
        assert mutating.warnings[0].path == "_meta.approval"
        assert mutating.warnings[0].message.startswith("Mutating command")

        destructive = validate_tool_listing(_tool(meta={"destructive": True}))
        assert destructive.warnings[0].message.startswith("Destructive command")

        for approval in ("required", "not-required", "conditional"):
            declared = _tool(meta={"mutation": True, "destructive": True, "approval": approval})
            assert _codes(validate_tool_listing(declared))["warnings"] == []

        grouped = _tool(
            name="todo",
            meta={
                "actions": [
                    {
                        "action": "delete",
                        "command": "todo-delete",
                        "mutation": True,
                        "approval": "required",
                    },
                    {"action": "purge", "command": "todo-purge", "destructive": True},
                    {"action": "list", "command": "todo-list", "mutation": False},
                ]
            },
        )
        assert [(w.code, w.path) for w in validate_tool_listing(grouped).warnings] == [
            ("MISSING_APPROVAL_POLICY", "_meta.actions[1].approval")
        ]

    def test_ignores_non_mapping_meta_without_crashing(self):
        result = validate_tool_listing(_tool(meta=["not-an-object"]))  # type: ignore[arg-type]
        assert result.valid is True
        assert result.errors == []
        assert result.warnings == []

    def test_validate_tool_result_rejects_explicit_null_confidence(self):
        result = validate_tool_result({"success": True, "data": 1, "confidence": None})
        assert result.valid is False
        assert _codes(result) == {"errors": ["INVALID_CONFIDENCE_TYPE"], "warnings": []}


# ── --execute safety (mirrors packages/cli/src/commands/validate.test.ts) ─────


class TestExecuteSafety:
    def test_skips_mutation_destructive_and_non_read_only(self):
        assert get_execution_skip_reason(_tool(meta={"mutation": True})) == "mutation: true"
        assert get_execution_skip_reason(_tool(meta={"destructive": True})) == "destructive: true"
        assert (
            get_execution_skip_reason(_tool(annotations={"destructiveHint": True}))
            == "destructiveHint: true"
        )
        assert (
            get_execution_skip_reason(_tool(annotations={"readOnlyHint": False}))
            == "readOnlyHint: false"
        )

    def test_skips_unannotated_tools(self):
        assert get_execution_skip_reason(_tool()) == "not marked read-only"
        assert get_execution_skip_reason(_tool(meta={})) == "not marked read-only"
        assert get_execution_skip_reason(_tool(annotations={})) == "not marked read-only"

    def test_executes_only_tools_positively_marked_read_only(self):
        assert get_execution_skip_reason(_tool(meta={"mutation": False})) is None
        assert get_execution_skip_reason(_tool(annotations={"readOnlyHint": True})) is None
        assert (
            get_execution_skip_reason(
                _tool(meta={"mutation": False}, annotations={"readOnlyHint": True})
            )
            is None
        )

    def test_fails_closed_when_markers_contradict_read_only(self):
        assert (
            get_execution_skip_reason(
                _tool(meta={"mutation": True}, annotations={"readOnlyHint": True})
            )
            == "mutation: true"
        )
        assert (
            get_execution_skip_reason(
                _tool(
                    meta={"mutation": False, "destructive": True},
                    annotations={"readOnlyHint": True},
                )
            )
            == "destructive: true"
        )
        assert (
            get_execution_skip_reason(
                _tool(meta={"mutation": False}, annotations={"destructiveHint": True})
            )
            == "destructiveHint: true"
        )
        assert (
            get_execution_skip_reason(
                _tool(meta={"mutation": False}, annotations={"readOnlyHint": False})
            )
            == "readOnlyHint: false"
        )

    def test_uses_first_example_input_falling_back_to_empty_object(self):
        examples = [
            {"title": "First", "input": {"title": "Buy milk"}},
            {"title": "Second", "input": {"title": "Ignored"}},
        ]
        assert get_execution_input(_tool(meta={"examples": examples})) == {"title": "Buy milk"}
        assert get_execution_input(_tool()) == {}
        assert get_execution_input(_tool(meta={"examples": [{"title": "x", "input": [1]}]})) == {}


# ── CLI integration (in-process via CliRunner) ────────────────────────────────


def _mock_transport(tools: list[ToolInfo], call_tool=None) -> MagicMock:
    transport = MagicMock()
    transport.connect = AsyncMock()
    transport.disconnect = AsyncMock()
    transport.list_tools = AsyncMock(return_value=tools)
    transport.call_tool = AsyncMock(
        side_effect=call_tool if call_tool is not None else AssertionError("must not call tools")
    )
    return transport


class TestValidateCliInProcess:
    def test_surface_and_execute_conflict_is_usage_error(self):
        runner = CliRunner()
        with patch.object(
            _cli_main, "_get_transport", side_effect=AssertionError("must not connect")
        ):
            res_json = runner.invoke(
                cli, ["validate", "--surface", "--execute"], env={FORMAT_ENV: "json"}
            )
            assert res_json.exit_code == 2
            err = json.loads(res_json.stdout)["error"]
            assert err["code"] == "INVALID_COMMAND_ARGS"
            assert err["message"] == "--surface and --execute cannot be used together"
            assert "--surface" in err["suggestion"] and "--execute" in err["suggestion"]

            res_text = runner.invoke(
                cli, ["validate", "--surface", "--execute"], env={FORMAT_ENV: "text"}
            )
            assert res_text.exit_code == 2
            assert res_text.stdout == ""
            assert "--surface and --execute cannot be used together" in res_text.stderr

            res_legacy_json = runner.invoke(
                cli, ["validate", "--surface", "--execute", "-f", "json"]
            )
            assert res_legacy_json.exit_code == 1
            assert json.loads(res_legacy_json.stdout)["error"]["code"] == "INVALID_COMMAND_ARGS"

            res_legacy_text = runner.invoke(cli, ["validate", "--surface", "--execute"])
            assert res_legacy_text.exit_code == 1
            assert "--surface and --execute cannot be used together" in res_legacy_text.stderr
            assert "Suggestion:" in res_legacy_text.stderr

    def test_category_filters_and_sets_report_field(self):
        tools = [
            _tool(name="todo-list", description="List todo items", meta={"mutation": False}),
            _tool(
                name="misc-op",
                description="Custom categorized command",
                meta={"category": "custom", "mutation": False},
            ),
        ]
        transport = _mock_transport(tools)
        runner = CliRunner()

        with patch.object(_cli_main, "_get_transport", return_value=transport):
            all_res = runner.invoke(cli, ["validate", "-s", "mock", "-f", "json"])
            custom_res = runner.invoke(
                cli, ["validate", "-s", "mock", "--category", "custom", "-f", "json"]
            )
            misc_res = runner.invoke(cli, ["validate", "-s", "mock", "-c", "misc", "-f", "json"])

        assert all_res.exit_code == 0
        all_report = json.loads(all_res.stdout)["data"]
        assert "category" not in all_report
        assert all_report["summary"] == {
            "total": 2,
            "passed": 2,
            "warnings": 0,
            "failed": 0,
            "skipped": 0,
        }

        assert custom_res.exit_code == 0
        custom_report = json.loads(custom_res.stdout)["data"]
        assert custom_report["category"] == "custom"
        assert [entry["name"] for entry in custom_report["results"]] == ["misc-op"]

        assert misc_res.exit_code == 0
        misc_report = json.loads(misc_res.stdout)["data"]
        assert misc_report["category"] == "misc"
        assert misc_report["results"] == []
        assert misc_report["summary"]["total"] == 0

    def test_execute_calls_only_read_only_tools_and_records_skips_warnings_and_errors(self):
        called: list[tuple[str, dict]] = []

        async def _call(name: str, args: dict):
            called.append((name, args))
            if name == "todo-list":
                return success({"items": []})
            if name == "todo-ping":
                return {"success": True}
            if name == "todo-raw":
                return {"plain": 123}
            if name == "todo-warn":
                return {"success": False, "error": {"code": "EMPTY", "message": "Nothing found"}}
            if name == "todo-bad":
                return {"success": False}
            if name == "todo-iserror":
                raise ToolExecutionError("missing required filter")
            if name == "todo-boom":
                raise RuntimeError("boom at http://user:hunter2@host/mcp")
            raise AssertionError(f"Unexpected call to {name}")

        tools = [
            _tool(
                name="todo-list",
                description="List all todo items",
                meta={"mutation": False, "examples": [{"title": "Top", "input": {"limit": 3}}]},
            ),
            _tool(
                name="todo-ping",
                description="Ping the todo service",
                annotations={"readOnlyHint": True},
            ),
            _tool(name="todo-raw", description="Return plain JSON", meta={"mutation": False}),
            _tool(
                name="todo-warn",
                description="Return incomplete CommandError",
                meta={"mutation": False},
            ),
            _tool(
                name="todo-bad",
                description="Return invalid CommandResult",
                meta={"mutation": False},
            ),
            _tool(
                name="todo-iserror",
                description="Non-AFD tool returning MCP isError text",
                annotations={"readOnlyHint": True},
            ),
            _tool(
                name="todo-boom",
                description="Raise an exception when called",
                meta={"mutation": False},
            ),
            _tool(name="todo-create", description="Create a todo item", meta={"mutation": True}),
            _tool(
                name="todo-delete",
                description="Delete a todo item",
                meta={"destructive": True, "approval": "required"},
            ),
            _tool(name="todo-unmarked", description="Unmarked tool may mutate"),
        ]
        transport = _mock_transport(tools, call_tool=_call)
        runner = CliRunner()

        with patch.object(_cli_main, "_get_transport", return_value=transport):
            res = runner.invoke(cli, ["validate", "-s", "mock", "--execute", "-f", "json"])
            strict = runner.invoke(
                cli, ["validate", "-s", "mock", "--execute", "--strict", "-f", "json"]
            )

        # Never executed any mutation, destructive, or unmarked tool.
        expected_calls = [
            ("todo-list", {"limit": 3}),
            ("todo-ping", {}),
            ("todo-raw", {}),
            ("todo-warn", {}),
            ("todo-bad", {}),
            ("todo-iserror", {}),
            ("todo-boom", {}),
        ]
        assert called == expected_calls * 2
        assert "hunter2" not in res.stdout

        assert res.exit_code == 1
        err = json.loads(res.stdout)["error"]
        assert err["code"] == "VALIDATION_FAILED"
        assert err["message"] == "Validation failed: 2 failed, 3 warnings"
        report = err["details"]
        assert report["mode"] == "commands"
        assert report["executed"] is True
        assert report["strict"] is False
        assert report["summary"] == {
            "total": 10,
            "passed": 3,
            "warnings": 3,
            "failed": 2,
            "skipped": 3,
        }
        by_name = {entry["name"]: entry for entry in report["results"]}
        assert by_name["todo-list"]["valid"] is True
        assert by_name["todo-ping"]["valid"] is True
        assert by_name["todo-raw"]["valid"] is True
        assert [w["code"] for w in by_name["todo-warn"]["warnings"]] == [
            "MISSING_SUGGESTION",
            "MISSING_RETRYABLE",
        ]
        assert [e["code"] for e in by_name["todo-bad"]["errors"]] == ["MISSING_ERROR"]
        assert by_name["todo-iserror"]["valid"] is True
        assert "error" not in by_name["todo-iserror"]
        assert [w["code"] for w in by_name["todo-iserror"]["warnings"]] == ["MISSING_RETRYABLE"]
        assert by_name["todo-boom"]["valid"] is False
        assert by_name["todo-boom"]["error"] == "boom at http://***@host/mcp"
        assert by_name["todo-create"]["skipped"] == "mutation: true"
        assert by_name["todo-create"]["valid"] is True
        assert [w["code"] for w in by_name["todo-create"]["warnings"]] == [
            "MISSING_APPROVAL_POLICY"
        ]
        assert by_name["todo-delete"]["skipped"] == "destructive: true"
        assert by_name["todo-unmarked"]["skipped"] == "not marked read-only"

        # Under --strict, the three warned tools (todo-warn, todo-iserror, todo-create) fail.
        assert strict.exit_code == 1
        strict_err = json.loads(strict.stdout)["error"]
        assert strict_err["message"] == "Validation failed: 5 failed"
        strict_report = strict_err["details"]
        assert strict_report["summary"] == {
            "total": 10,
            "passed": 3,
            "warnings": 0,
            "failed": 5,
            "skipped": 3,
        }
        strict_by_name = {entry["name"]: entry for entry in strict_report["results"]}
        assert strict_by_name["todo-create"]["valid"] is False
        assert strict_by_name["todo-iserror"]["valid"] is False
        assert strict_by_name["todo-warn"]["valid"] is False

    def test_execute_classifies_jsonrpc_http_and_timeout_errors_like_mcp_client(self):
        async def _call(name: str, args: dict):
            if name == "todo-rpc":
                raise JsonRpcError(-32602, "missing required argument")
            if name == "todo-http":
                raise HttpStatusError(500, "HTTP 500: boom")
            if name == "todo-timeout":
                raise TimeoutError("request timed out")
            raise AssertionError(f"Unexpected call to {name}")

        tools = [
            _tool(
                name="todo-rpc",
                description="Non-AFD tool rejecting empty args with -32602",
                annotations={"readOnlyHint": True},
            ),
            _tool(
                name="todo-http",
                description="Read-only tool whose HTTP call fails with 500",
                meta={"mutation": False},
            ),
            _tool(
                name="todo-timeout",
                description="Read-only tool whose request times out",
                meta={"mutation": False},
            ),
        ]
        transport = _mock_transport(tools, call_tool=_call)
        runner = CliRunner()

        with patch.object(_cli_main, "_get_transport", return_value=transport):
            res = runner.invoke(cli, ["validate", "-s", "mock", "--execute", "-f", "json"])

        assert res.exit_code == 0, res.stdout
        report = json.loads(res.stdout)["data"]
        assert report["mode"] == "commands"
        assert report["valid"] is True
        assert report["summary"] == {
            "total": 3,
            "passed": 3,
            "warnings": 0,
            "failed": 0,
            "skipped": 0,
        }
        assert all(
            entry["valid"] is True and "error" not in entry and entry["errors"] == []
            for entry in report["results"]
        )

    def test_text_output_sanitizes_server_escapes_and_markup(self):
        esc = "\x1b"

        async def _call(name: str, args: dict):
            raise RuntimeError(f"network {esc}[2Adown [bold]x[/bold]")

        tools = [
            _tool(
                name=f"evil{esc}]0;pwned\x07-tool",
                description="A tool with an evil name",
                meta={"mutation": False},
            ),
            _tool(
                name="bad-desc",
                description="Short",
                meta={"mutation": True},
            ),
        ]
        transport = _mock_transport(tools, call_tool=_call)
        runner = CliRunner()

        with patch.object(_cli_main, "_get_transport", return_value=transport):
            res = runner.invoke(
                cli, ["validate", "-s", "mock", "--execute", "--verbose"], env={"NO_COLOR": "1"}
            )

        assert res.exit_code == 1
        assert esc not in res.stdout
        assert "evil-tool" in res.stdout
        assert "Error: network down [bold]x[/bold]" in res.stdout
        assert "bad-desc skipped (mutation: true)" in res.stdout
        assert "_meta.approval:" in res.stdout
        assert "not executed (mutation, destructive, or not marked read-only)" in res.stdout


# ── End-to-end against a real synthetic mixed MCP HTTP server ─────────────────


async def test_live_mixed_catalog_commands_mode_and_surface_preserved(tmp_path):
    """Run ``afd validate`` in a subprocess against a real mixed-catalog HTTP server."""
    call_log: list[tuple[str, dict]] = []
    tools_wire = [
        {
            "name": "todo-list",
            "description": "List all todo items in the workspace",
            "inputSchema": {"type": "object", "properties": {"limit": {"type": "integer"}}},
            "_meta": {
                "mutation": False,
                "examples": [{"title": "Top", "input": {"limit": 5}}],
            },
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "todo-create",
            "description": "Create a new todo item in the workspace",
            "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}}},
            "_meta": {"mutation": True},
        },
        {
            "name": "notes-short",
            "description": "Short",
            "inputSchema": {"type": "object", "properties": {}},
            "_meta": {"category": "notes", "mutation": False},
        },
        {
            "name": "notes-bad",
            "description": "",
            "inputSchema": {"type": "object", "properties": {}},
            "_meta": {"category": "notes", "mutation": False},
        },
    ]

    async def app(scope, receive, send):
        if scope["type"] != "http":
            return
        chunks = []
        more = True
        while more:
            msg = await receive()
            chunks.append(msg.get("body", b""))
            more = msg.get("more_body", False)
        body = json.loads(b"".join(chunks) or b"{}")
        method = body.get("method")
        req_id = body.get("id")
        params = body.get("params") or {}

        async def reply(payload: dict):
            await send(
                {
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"mcp-protocol-version", b"2026-07-28"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": json.dumps(payload).encode()})

        if method == "server/discover":
            await reply(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2026-07-28",
                        "serverInfo": {"name": "mixed-catalog", "version": "1.0.0"},
                        "capabilities": {"tools": {}},
                    },
                }
            )
            return
        if method == "initialize":
            await reply(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "serverInfo": {"name": "mixed-catalog", "version": "1.0.0"},
                        "capabilities": {"tools": {}},
                    },
                }
            )
            return
        if method == "notifications/initialized":
            await send({"type": "http.response.start", "status": 202, "headers": []})
            await send({"type": "http.response.body", "body": b""})
            return
        if method == "tools/list":
            await reply({"jsonrpc": "2.0", "id": req_id, "result": {"tools": tools_wire}})
            return
        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments") or {}
            call_log.append((name, arguments))
            result_body = {"success": True, "data": {"called": name, "args": arguments}}
            await reply(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(result_body)}],
                        "isError": False,
                    },
                }
            )
            return
        await reply(
            {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "not found"}}
        )

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}/mcp"

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    task = asyncio.create_task(server.serve())
    while not server.started:
        if task.done():
            task.result()
        await asyncio.sleep(0.02)

    try:
        # Listing-only validation fails on notes-bad and never calls any tool.
        code, out, err = await afd("validate", "--server", url, home=tmp_path)
        assert code == 1, out + err
        assert call_log == []
        report = json.loads(out)["error"]["details"]
        assert report["mode"] == "commands"
        assert report["executed"] is False
        assert report["summary"] == {
            "total": 4,
            "passed": 1,
            "warnings": 2,
            "failed": 1,
            "skipped": 0,
        }

        # Category filter narrows to todo: passes non-strict, fails strict, executes only todo-list.
        code, out, err = await afd(
            "validate", "--server", url, "--category", "todo", "--execute", home=tmp_path
        )
        assert code == 0, out + err
        assert call_log == [("todo-list", {"limit": 5})]
        todo_report = json.loads(out)["data"]
        assert todo_report["mode"] == "commands"
        assert todo_report["category"] == "todo"
        assert todo_report["executed"] is True
        assert todo_report["summary"] == {
            "total": 2,
            "passed": 1,
            "warnings": 1,
            "failed": 0,
            "skipped": 1,
        }

        code, out, err = await afd(
            "validate",
            "--server",
            url,
            "--category",
            "todo",
            "--execute",
            "--strict",
            home=tmp_path,
        )
        assert code == 1, out + err
        strict_todo = json.loads(out)["error"]["details"]
        assert strict_todo["mode"] == "commands"
        assert strict_todo["strict"] is True
        assert strict_todo["summary"] == {
            "total": 2,
            "passed": 1,
            "warnings": 0,
            "failed": 1,
            "skipped": 1,
        }

        # --surface remains preserved.
        code, out, err = await afd("validate", "--server", url, "--surface", home=tmp_path)
        assert code == 0, out + err
        parsed = json.loads(out)
        assert parsed["success"] is True
        surface_report = parsed["data"]
        assert surface_report["mode"] == "surface"
        assert surface_report["valid"] is True
        assert surface_report["summary"]["commandCount"] == 4
        assert surface_report["summary"]["errorCount"] == 0
        assert surface_report["summary"]["warningCount"] == 4
        assert surface_report["summary"]["infoCount"] == 9
        assert {f["rule"] for f in surface_report["findings"]} == {
            "missing-category",
            "description-quality",
            "schema-complexity",
            "missing-output-schema",
            "missing-idempotency",
        }
    finally:
        server.should_exit = True
        await task
