"""Tests for the AFD CLI module."""

import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from click.testing import CliRunner

# Import to ensure module is loaded
import afd.cli.main  # noqa: F401
from afd.cli.main import _load_state, _save_state, cli
from afd.cli.output import (
    _create_confidence_bar,
    print_result,
    print_tools,
)
from afd.transports import ToolInfo

# Get the actual module from sys.modules (avoids shadowing by __init__.py)
_cli_main_module = sys.modules["afd.cli.main"]


# ==============================================================================
# Fixtures
# ==============================================================================


@pytest.fixture
def runner():
    """Create a CLI test runner."""
    return CliRunner()


@pytest.fixture
def temp_state_file(tmp_path, monkeypatch):
    """Use a temporary state file."""
    state_file = tmp_path / ".afd" / "state.json"
    # Use sys.modules to get the actual module object
    monkeypatch.setattr(_cli_main_module, "STATE_FILE", state_file)
    return state_file


@pytest.fixture
def mock_transport():
    """Create a mock transport."""
    transport = MagicMock()
    transport.connect = AsyncMock()
    transport.disconnect = AsyncMock()
    transport.list_tools = AsyncMock(
        return_value=[
            ToolInfo(name="user-create", description="Create a user"),
            ToolInfo(name="user-list", description="List users"),
            ToolInfo(name="doc-get", description="Get a document"),
        ]
    )
    transport.call_tool = AsyncMock(
        return_value={
            "success": True,
            "data": {"id": "123", "name": "Test"},
        }
    )
    return transport


# ==============================================================================
# State Management Tests
# ==============================================================================


class TestStateManagement:
    """Tests for CLI state persistence."""

    def test_load_state_empty(self, temp_state_file):
        """Should return empty dict when no state file exists."""
        state = _load_state()
        assert state == {}

    def test_save_and_load_state(self, temp_state_file):
        """Should persist state to disk."""
        _save_state({"server": "test-server"})
        state = _load_state()
        assert state == {"server": "test-server"}

    def test_load_state_invalid_json(self, temp_state_file):
        """Should return empty dict for invalid JSON."""
        temp_state_file.parent.mkdir(parents=True, exist_ok=True)
        temp_state_file.write_text("not valid json")
        state = _load_state()
        assert state == {}


# ==============================================================================
# CLI Command Tests
# ==============================================================================


class TestConnectCommand:
    """Tests for the connect command."""

    def test_connect_mock_server(self, runner, temp_state_file):
        """Should connect to mock server."""
        result = runner.invoke(cli, ["connect", "mock"])
        assert result.exit_code == 0
        assert "Connected" in result.output

    def test_connect_saves_state(self, runner, temp_state_file):
        """Should save server to state file."""
        runner.invoke(cli, ["connect", "mock"])
        state = _load_state()
        assert state.get("server") == "mock"

    def test_connect_quiet_mode(self, runner, temp_state_file):
        """Should suppress output in quiet mode."""
        result = runner.invoke(cli, ["-q", "connect", "mock"])
        assert result.exit_code == 0
        assert result.output == ""

    def test_connect_url_uses_sse_transport(self, runner, temp_state_file):
        """Should use the real SSE transport for URL-based servers."""
        sse_transport = MagicMock()
        sse_transport.connect = AsyncMock()
        sse_transport.disconnect = AsyncMock()
        sse_transport.list_tools = AsyncMock(return_value=[])

        with (
            patch.object(_cli_main_module, "SseTransport", return_value=sse_transport) as sse_ctor,
        ):
            result = runner.invoke(cli, ["connect", "http://example.com/sse"])

        assert result.exit_code == 0
        sse_ctor.assert_called_once_with("http://example.com/sse", timeout=30.0)
        sse_transport.connect.assert_called_once()

    @pytest.mark.parametrize(
        "target", ["my-server", "todo-app", "localhost:3100", "ftp://host/sse"]
    )
    def test_connect_rejects_a_target_that_is_not_a_url(self, runner, temp_state_file, target):
        """A name used to report "Connected" against an empty in-process server."""
        result = runner.invoke(cli, ["connect", target])

        assert result.exit_code == 1
        assert "is not a server URL" in result.output
        assert "Connected" not in result.output
        assert not temp_state_file.exists()

    def test_saved_name_from_an_older_version_is_rejected(self, runner, temp_state_file):
        _save_state({"server": "my-server"})

        result = runner.invoke(cli, ["tools"])

        assert result.exit_code == 1
        assert "is not a server URL" in result.output

    def test_tools_url_uses_remote_transport(self, runner, temp_state_file):
        """Should use a remote transport when a URL is supplied to server options."""
        sse_transport = MagicMock()
        sse_transport.connect = AsyncMock()
        sse_transport.disconnect = AsyncMock()
        sse_transport.list_tools = AsyncMock(return_value=[])

        with (
            patch.object(_cli_main_module, "SseTransport", return_value=sse_transport),
        ):
            result = runner.invoke(cli, ["tools", "-s", "http://example.com/sse"])

        assert result.exit_code == 0
        sse_transport.connect.assert_called_once()


class TestDisconnectCommand:
    """Tests for the disconnect command."""

    def test_disconnect_clears_state(self, runner, temp_state_file):
        """Should clear saved connection state."""
        _save_state({"server": "test-server"})
        result = runner.invoke(cli, ["disconnect"])
        assert result.exit_code == 0
        state = _load_state()
        assert state.get("server") is None

    def test_disconnect_no_connection(self, runner, temp_state_file):
        """Should handle no active connection gracefully."""
        result = runner.invoke(cli, ["disconnect"])
        assert result.exit_code == 0
        assert "No active connection" in result.output


class TestStatusCommand:
    """Tests for the status command."""

    def test_status_connected(self, runner, temp_state_file):
        """Should show the saved server once it answers."""
        _save_state({"server": "mock"})
        result = runner.invoke(cli, ["status"])
        assert result.exit_code == 0
        assert "Connected to: mock" in result.output

    def test_status_not_connected(self, runner, temp_state_file):
        """Should indicate no connection."""
        result = runner.invoke(cli, ["status"])
        assert result.exit_code == 0
        assert "Not connected" in result.output

    def test_status_json_output(self, runner, temp_state_file):
        """Should output a CommandResult when --json flag is used."""
        _save_state({"server": "mock"})
        result = runner.invoke(cli, ["--json", "status"])
        assert result.exit_code == 0
        assert json.loads(result.output) == {
            "success": True,
            "data": {"connected": True, "url": "mock"},
        }

    def test_status_reports_a_saved_target_it_cannot_use(self, runner, temp_state_file):
        """A saved target that is no URL is reported in data.error, exit 0, redacted."""
        _save_state({"server": "ws://user:hunter2@host/mcp"})
        result = runner.invoke(cli, ["status", "-f", "json"])
        assert result.exit_code == 0
        assert "hunter2" not in result.output
        data = json.loads(result.output)["data"]
        assert data["connected"] is False
        assert data["url"] == "ws://***@host/mcp"
        assert data["error"]["code"] == "INVALID_COMMAND_ARGS"
        assert data["error"]["suggestion"]

    def test_status_reports_an_unauthorized_server(self, runner, temp_state_file):
        """A saved server answering 401 is UNAUTHORIZED in data.error, not retryable."""
        from afd.transports.base import HttpStatusError

        async def refused(*args, **kwargs):
            raise HttpStatusError(401, "HTTP 401 Unauthorized")

        _save_state({"server": "http://host/mcp"})
        with patch.object(_cli_main_module, "_connect_transport", side_effect=refused):
            result = runner.invoke(cli, ["status", "-f", "json"])
        assert result.exit_code == 0, result.output
        error = json.loads(result.output)["data"]["error"]
        assert (error["code"], error["retryable"]) == ("UNAUTHORIZED", False)
        assert error["suggestion"]


class TestToolsCommand:
    """Tests for the tools command."""

    def test_tools_list(self, runner, temp_state_file):
        """Should list available tools."""
        _save_state({"server": "mock"})

        # Create a pre-configured mock transport with tools
        mock_transport = MagicMock()
        mock_transport.connect = AsyncMock()
        mock_transport.disconnect = AsyncMock()
        mock_transport.list_tools = AsyncMock(
            return_value=[
                ToolInfo(name="user-create", description="Create a user"),
                ToolInfo(name="user-list", description="List all users"),
            ]
        )

        with patch.object(_cli_main_module, "_get_transport", return_value=mock_transport):
            result = runner.invoke(cli, ["tools", "-s", "mock"])

        assert result.exit_code == 0
        assert "Available Tools" in result.output
        assert "user-create" in result.output

    def test_tools_no_connection(self, runner, temp_state_file):
        """Should error when not connected."""
        result = runner.invoke(cli, ["tools"])
        assert result.exit_code == 1
        assert "No server connected" in result.output


class TestCallCommand:
    """Tests for the call command."""

    def test_call_with_server(self, runner, temp_state_file, mock_transport):
        """Should call tool on specified server."""
        with patch.object(_cli_main_module, "_get_transport", return_value=mock_transport):
            result = runner.invoke(cli, ["call", "user-create", '{"name": "Alice"}', "-s", "mock"])
            assert result.exit_code == 0
            mock_transport.call_tool.assert_called_once()

    @pytest.mark.parametrize(
        ("raw", "reason"),
        [
            ("{not json", "Expecting property name"),
            ("not json", 'Expected key=value, got "not"'),
            ('{"a": NaN}', "NaN is not JSON"),
        ],
    )
    def test_call_invalid_args(self, runner, temp_state_file, raw, reason):
        """Should error on arguments that are neither a JSON object nor key=value pairs."""
        _save_state({"server": "mock"})
        result = runner.invoke(cli, ["call", "user-create", raw])
        assert result.exit_code == 1
        assert "Invalid arguments (" in result.output
        assert reason in result.output
        assert "Use a JSON object or key=value pairs." in result.output

    def test_call_default_empty_args(self, runner, temp_state_file, mock_transport):
        """Should use empty object for missing args."""
        with patch.object(_cli_main_module, "_get_transport", return_value=mock_transport):
            result = runner.invoke(cli, ["call", "user-list", "-s", "mock"])
            assert result.exit_code == 0
            mock_transport.call_tool.assert_called_once_with("user-list", {})


class TestValidateCommand:
    """Tests for the validate command."""

    def test_validate_json_reports_a_failed_tool_listing(
        self, runner, temp_state_file, mock_transport
    ):
        """Connected, then tools/list failed: a CommandResult failure on stdout, exit 1."""
        mock_transport.list_tools = AsyncMock(side_effect=RuntimeError("listing broke"))
        with patch.object(_cli_main_module, "_get_transport", return_value=mock_transport):
            result = runner.invoke(cli, ["validate", "-s", "mock", "-f", "json"])
        assert result.exit_code == 1
        error = json.loads(result.output)["error"]
        assert error["code"] == "COMMAND_EXECUTION_ERROR"
        assert "listing broke" in error["message"]
        assert error["suggestion"]

    def test_validate_mock_server(self, runner, temp_state_file):
        """Should validate mock server connection."""
        _save_state({"server": "mock"})
        result = runner.invoke(cli, ["validate", "-s", "mock"])
        assert result.exit_code == 0
        assert "OK" in result.output or "passed" in result.output

    def test_validate_surface_uses_bootstrap_commands(self, runner, temp_state_file):
        """Surface validation should prefer afd-help/afd-schema when available."""
        transport = MagicMock()
        transport.connect = AsyncMock()
        transport.disconnect = AsyncMock()
        transport.list_tools = AsyncMock(
            return_value=[
                ToolInfo(name="afd-help", description="Help"),
                ToolInfo(name="afd-schema", description="Schema"),
                ToolInfo(name="afd-context-list", description="Contexts"),
            ]
        )

        async def _call_tool(name, arguments):
            if name == "afd-help":
                return {
                    "data": {
                        "commands": [
                            {
                                "name": "session-open",
                                "description": "Open a user session",
                                "category": "session",
                            },
                            {
                                "name": "user-create",
                                "description": "Creates a new user account in the system",
                                "category": "users",
                                "requires": ["session-open"],
                                "contexts": ["editing"],
                            },
                        ]
                    }
                }
            if name == "afd-schema":
                return {
                    "data": {
                        "schemas": [
                            {
                                "name": "session-open",
                                "input_schema": {"type": "object", "properties": {}},
                                "output_schema": {
                                    "type": "object",
                                    "properties": {"sessionId": {"type": "string"}},
                                },
                            },
                            {
                                "name": "user-create",
                                "input_schema": {"type": "object", "properties": {}},
                                "output_schema": {
                                    "type": "object",
                                    "properties": {"id": {"type": "string"}},
                                },
                            },
                        ]
                    }
                }
            if name == "afd-context-list":
                return {"data": {"contexts": [{"name": "editing"}]}}
            raise AssertionError(f"Unexpected tool call: {name}")

        transport.call_tool = AsyncMock(side_effect=_call_tool)

        with patch.object(_cli_main_module, "_get_transport", return_value=transport):
            result = runner.invoke(cli, ["validate", "--surface", "-s", "mock"])

        assert result.exit_code == 0
        assert "Surface validation passed" in result.output
        called_tools = [call.args[0] for call in transport.call_tool.await_args_list]
        assert called_tools == ["afd-context-list", "afd-help", "afd-schema"]

    def test_validate_surface_fails_on_invalid_surface(self, runner, temp_state_file):
        """Surface validation should fail when bootstrap metadata reveals errors."""
        transport = MagicMock()
        transport.connect = AsyncMock()
        transport.disconnect = AsyncMock()
        transport.list_tools = AsyncMock(
            return_value=[
                ToolInfo(name="afd-help", description="Help"),
                ToolInfo(name="afd-schema", description="Schema"),
            ]
        )

        async def _call_tool(name, arguments):
            if name == "afd-help":
                return {
                    "data": {
                        "commands": [
                            {
                                "name": "badName",
                                "description": "Creates a new user account in the system",
                                "category": "users",
                            }
                        ]
                    }
                }
            if name == "afd-schema":
                return {
                    "data": {
                        "schemas": [
                            {
                                "name": "badName",
                                "input_schema": {"type": "object", "properties": {}},
                            }
                        ]
                    }
                }
            raise AssertionError(f"Unexpected tool call: {name}")

        transport.call_tool = AsyncMock(side_effect=_call_tool)

        with patch.object(_cli_main_module, "_get_transport", return_value=transport):
            result = runner.invoke(cli, ["validate", "--surface", "-s", "mock"])

        assert result.exit_code == 1
        assert "Surface validation failed" in result.output

    def test_validate_surface_passes_flags_to_surface_validator(self, runner, temp_state_file):
        """Surface validation should thread CLI flags into validation options."""
        transport = MagicMock()
        transport.connect = AsyncMock()
        transport.disconnect = AsyncMock()
        transport.list_tools = AsyncMock(
            return_value=[
                ToolInfo(
                    name="user-create",
                    description="Create a user account",
                    input_schema={"type": "object", "properties": {}},
                    meta={
                        "outputSchema": {
                            "type": "object",
                            "properties": {"id": {"type": "string"}},
                        },
                        "contexts": ["editing"],
                        "requires": ["session-open"],
                    },
                ),
            ]
        )
        transport.call_tool = AsyncMock(
            side_effect=AssertionError("Fallback bootstrap path should not be used")
        )

        captured = {}

        def _fake_validate(commands, options):
            captured["commands"] = commands
            captured["options"] = options
            return SimpleNamespace(
                valid=True,
                findings=[],
                summary=SimpleNamespace(
                    command_count=1,
                    error_count=0,
                    warning_count=0,
                    info_count=0,
                    suppressed_count=0,
                    rules_evaluated=["missing-output-schema", "missing-context"],
                    duration_ms=1.0,
                ),
            )

        with (
            patch.object(_cli_main_module, "_get_transport", return_value=transport),
            patch.object(_cli_main_module, "validate_command_surface", side_effect=_fake_validate),
        ):
            result = runner.invoke(
                cli,
                [
                    "validate",
                    "--surface",
                    "--similarity-threshold",
                    "0.9",
                    "--skip-category",
                    "users",
                    "--skip-category",
                    "admin",
                    "--suppress",
                    "missing-context",
                    "--strict",
                    "--verbose",
                    "-s",
                    "mock",
                ],
            )

        assert result.exit_code == 0
        assert "Surface validation passed" in result.output
        assert captured["commands"][0]["outputJsonSchema"]["properties"]["id"]["type"] == "string"
        assert captured["commands"][0]["contexts"] == ["editing"]
        assert captured["commands"][0]["requires"] == ["session-open"]
        assert captured["options"].similarity_threshold == 0.9
        assert captured["options"].skip_categories == ["users", "admin"]
        assert captured["options"].suppressions == ["missing-context"]
        assert captured["options"].strict is True

    def test_validate_surface_reports_findings_as_text_and_json(self, runner, temp_state_file):
        """The surface report prints every finding: verbose text, and the JSON payload."""
        from afd.cli.surface_skills import SkillCatalogCheck
        from afd.testing.surface.skill_limits import SkillLimitFinding

        transport = MagicMock()
        transport.connect = AsyncMock()
        transport.disconnect = AsyncMock()
        transport.list_tools = AsyncMock(
            return_value=[
                ToolInfo(
                    name="user-create",
                    description="Create a user account",
                    input_schema={"type": "object", "properties": {}},
                ),
            ]
        )

        def _finding(rule, severity, message, *, suppressed=False):
            return SimpleNamespace(
                rule=rule,
                severity=severity,
                message=message,
                commands=["user-create"],
                suggestion=f"fix {rule}",
                suppressed=suppressed,
                evidence={"rule": rule},
            )

        surface = SimpleNamespace(
            valid=True,
            findings=[
                _finding("naming-convention", "warning", "name is odd"),
                _finding("missing-context", "info", "no context"),
                _finding("hidden-rule", "warning", "suppressed one", suppressed=True),
            ],
            summary=SimpleNamespace(
                command_count=1,
                error_count=0,
                warning_count=1,
                info_count=1,
                suppressed_count=1,
                rules_evaluated=["naming-convention"],
                duration_ms=1.0,
            ),
        )
        skills = SkillCatalogCheck(
            skill_count=2,
            findings=[
                SkillLimitFinding(
                    rule="claude-code-file-size",
                    severity="warning",
                    skill="big",
                    source="skills/list",
                    message="big is too large",
                    suggestion="split big",
                    evidence={"bytes": 150000},
                    file="references/api.md",
                ),
            ],
        )

        async def _skills(_transport, _suppress=()):
            return skills

        def _run(args):
            with (
                patch.object(_cli_main_module, "_get_transport", return_value=transport),
                patch.object(_cli_main_module, "validate_command_surface", return_value=surface),
                patch("afd.cli.surface_skills.check_skill_catalog", side_effect=_skills),
            ):
                return runner.invoke(cli, args)

        text = _run(["validate", "--surface", "--verbose", "-s", "mock"])
        assert text.exit_code == 0, text.output
        for line in (
            "Surface validation analyzed 1 commands",
            "1 warning finding(s)",
            "[warning] naming-convention: name is odd",
            "Commands: user-create",
            "Fix: fix naming-convention",
            'Evidence: {"rule": "naming-convention"}',
            "1 info finding(s)",
            "[info] missing-context: no context",
            "Skill catalog: 2 skill(s) checked against Claude Code's limits",
            "1 skill warning finding(s)",
            "[warning] claude-code-file-size: big is too large",
            "Fix: split big",
            'Evidence: {"bytes": 150000}',
            "1 finding(s) suppressed",
            "Surface validation passed with warnings",
        ):
            assert line in text.output, line
        assert "suppressed one" not in text.output

        strict = _run(["validate", "--surface", "--strict", "-s", "mock"])
        assert strict.exit_code == 1, strict.output
        assert "Surface validation failed" in strict.output

        as_json = _run(["--json", "validate", "--surface", "-s", "mock"])
        assert as_json.exit_code == 0, as_json.output
        result = json.loads(as_json.output)
        assert result["success"] is True
        payload = result["data"]
        assert payload["mode"] == "surface"
        assert payload["valid"] is True
        assert payload["warnings"] == []
        assert [f["rule"] for f in payload["findings"]] == [
            "naming-convention",
            "missing-context",
            "hidden-rule",
        ]
        assert payload["summary"] == {
            "commandCount": 1,
            "errorCount": 0,
            "warningCount": 2,
            "infoCount": 1,
            "suppressedCount": 1,
            "rulesEvaluated": ["naming-convention"],
            "durationMs": 1.0,
        }
        assert payload["skills"] == {
            "findings": [
                {
                    "rule": "claude-code-file-size",
                    "severity": "warning",
                    "skill": "big",
                    "file": "references/api.md",
                    "source": "skills/list",
                    "message": "big is too large",
                    "suggestion": "split big",
                    "suppressed": False,
                    "evidence": {"bytes": 150000},
                }
            ],
            "skillCount": 2,
        }

    def test_validate_surface_reports_warnings_and_error_findings(self, runner, temp_state_file):
        """Source and skill-catalog warnings, and an error finding, in text and in JSON."""
        from afd.cli.surface_skills import SkillCatalogCheck

        transport = MagicMock()
        transport.connect = AsyncMock()
        transport.disconnect = AsyncMock()

        error = SimpleNamespace(
            rule="schema-conflict",
            severity="error",
            message="schemas disagree",
            commands=["user-create", "user-update"],
            suggestion="align the schemas",
            suppressed=False,
            evidence={"field": "id"},
        )
        surface = SimpleNamespace(
            valid=False,
            findings=[error],
            summary=SimpleNamespace(
                command_count=2,
                error_count=1,
                warning_count=0,
                info_count=0,
                suppressed_count=0,
                rules_evaluated=["schema-conflict"],
                duration_ms=2.0,
            ),
        )
        skills = SkillCatalogCheck(warning="skills/list could not be read")

        async def _load(_transport):
            return [{"name": "user-create"}], [], ["afd-schema fell back to tools/list"]

        async def _skills(_transport, _suppress=()):
            return skills

        def _run(args):
            with (
                patch.object(_cli_main_module, "_get_transport", return_value=transport),
                patch.object(_cli_main_module, "_load_surface_commands", side_effect=_load),
                patch.object(_cli_main_module, "validate_command_surface", return_value=surface),
                patch("afd.cli.surface_skills.check_skill_catalog", side_effect=_skills),
            ):
                return runner.invoke(cli, args)

        text = _run(["validate", "--surface", "-s", "mock"])
        assert text.exit_code == 1, text.output
        for line in (
            "afd-schema fell back to tools/list",
            "Surface validation analyzed 2 commands",
            "1 error finding(s)",
            "[error] schema-conflict: schemas disagree",
            "skills/list could not be read",
            "Surface validation failed",
        ):
            assert line in text.output, line
        assert "Fix: align the schemas" not in text.output
        assert "Skill catalog:" not in text.output

        as_json = _run(["--json", "validate", "--surface", "-s", "mock"])
        assert as_json.exit_code == 1, as_json.output
        error = json.loads(as_json.output)["error"]
        assert error["code"] == "VALIDATION_FAILED"
        assert error["suggestion"]
        payload = error["details"]
        assert payload["valid"] is False
        assert payload["warnings"] == [
            "afd-schema fell back to tools/list",
            "skills/list could not be read",
        ]
        assert payload["findings"] == [
            {
                "rule": "schema-conflict",
                "severity": "error",
                "message": "schemas disagree",
                "commands": ["user-create", "user-update"],
                "suggestion": "align the schemas",
                "suppressed": False,
                "evidence": {"field": "id"},
            }
        ]
        assert payload["summary"]["warningCount"] == 1
        assert payload["skills"] == {"findings": [], "warning": "skills/list could not be read"}


# ==============================================================================
# Output Formatting Tests
# ==============================================================================


class TestOutputFormatting:
    """Tests for Rich output formatting."""

    def test_confidence_bar_high(self):
        """Should show green for high confidence."""
        bar = _create_confidence_bar(0.9)
        assert "green" in bar
        assert "█" in bar

    def test_confidence_bar_medium(self):
        """Should show yellow for medium confidence."""
        bar = _create_confidence_bar(0.6)
        assert "yellow" in bar

    def test_confidence_bar_low(self):
        """Should show red for low confidence."""
        bar = _create_confidence_bar(0.3)
        assert "red" in bar

    def test_print_tools_empty(self, capsys):
        """Should handle empty tool list."""
        # This test just ensures no crash
        print_tools([])
        # Output goes to Rich console, not stdout


class TestPrintResult:
    """Tests for print_result function."""

    def test_print_success_result(self, capsys):
        """Should print successful result."""
        result = {
            "success": True,
            "data": {"id": "123"},
        }
        print_result(result)
        # Rich output - just verify no crash

    def test_print_error_result(self, capsys):
        """Should print error result."""
        result = {
            "success": False,
            "error": {
                "code": "NOT_FOUND",
                "message": "Item not found",
                "suggestion": "Check the ID",
            },
        }
        print_result(result)
        # Rich output - just verify no crash

    def test_print_result_json_mode(self, capsys):
        """Should output raw JSON in json mode."""
        result = {
            "success": True,
            "data": {"id": "123"},
        }
        print_result(result, json_output=True)
        # JSON output goes to console


# ==============================================================================
# Integration Tests
# ==============================================================================


class TestCLIIntegration:
    """Integration tests for CLI workflows."""

    def test_full_workflow(self, runner, temp_state_file):
        """Should support full connect->tools->disconnect workflow."""
        # Connect
        result = runner.invoke(cli, ["connect", "mock"])
        assert result.exit_code == 0

        # Check status
        result = runner.invoke(cli, ["status"])
        assert "mock" in result.output

        # List tools
        result = runner.invoke(cli, ["tools", "-s", "mock"])
        assert result.exit_code == 0

        # Disconnect
        result = runner.invoke(cli, ["disconnect"])
        assert result.exit_code == 0

        # Status should show disconnected
        result = runner.invoke(cli, ["status"])
        assert "Not connected" in result.output

    def test_version_flag(self, runner):
        """Should show version."""
        result = runner.invoke(cli, ["--version"])
        assert result.exit_code == 0
        assert "0.1.0" in result.output or "version" in result.output.lower()

    def test_help_flag(self, runner):
        """Should show help."""
        result = runner.invoke(cli, ["--help"])
        assert result.exit_code == 0
        assert "AFD" in result.output
        assert "connect" in result.output
        assert "tools" in result.output
        assert "call" in result.output


class TestCLIErrorHandling:
    """Tests for CLI error handling."""

    def test_call_without_connection(self, runner, temp_state_file):
        """Should error when calling without connection."""
        result = runner.invoke(cli, ["call", "user-create", "{}"])
        assert result.exit_code == 1
        assert "No server connected" in result.output

    def test_unknown_command(self, runner):
        """Should error on unknown command."""
        result = runner.invoke(cli, ["unknown"])
        assert result.exit_code == 2  # Click's "no such command" code


class TestTransportSelection:
    """`afd connect <url>` picks the transport from the URL."""

    def test_urls_map_to_transports(self):
        from afd.transports import (
            HttpTransport,
            MockTransport,
            SseTransport,
            StreamableHttpTransport,
        )

        cases = {
            "http://localhost:3100/mcp": StreamableHttpTransport,
            "http://localhost:3100": StreamableHttpTransport,
            "http://localhost:3100/sse": SseTransport,
            "http://localhost:3100/message": HttpTransport,
            "http://localhost:3100/messages/": HttpTransport,
            "mock": MockTransport,
        }
        for url, expected in cases.items():
            assert type(_cli_main_module._get_transport(url)) is expected, url


class TestJsonOutputTerminalSafety:
    """JSON failures (``ensure_ascii=False``) escape DEL (0x7f) and C1 (0x80-0x9f) (#5124)."""

    _ALL_DEL_AND_C1 = "".join(chr(code) for code in range(0x7F, 0xA0))
    _HOSTILE = f"pre-{_ALL_DEL_AND_C1}-café-post"

    @staticmethod
    def _assert_safe(output: str) -> None:
        leaked = [f"0x{ord(ch):02x}" for ch in output if 0x7F <= ord(ch) <= 0x9F]
        assert leaked == [], f"Raw DEL/C1 leaked to stdout: {leaked[:8]}"

    def test_agent_contract_print_failure_json_escapes_del_and_c1(self, capsys):
        from afd.cli.agent_contract import print_failure

        error = {
            "code": "COMMAND_FAILED",
            "message": self._HOSTILE,
            "suggestion": self._HOSTILE,
            "retryable": False,
        }
        print_failure(error, json_output=True)
        captured = capsys.readouterr()
        assert captured.err == ""
        self._assert_safe(captured.out)
        lines = captured.out.splitlines()
        assert len(lines) == 1  # single-line failure framing preserved
        assert "café" in lines[0]  # ensure_ascii=False preserved
        assert json.loads(lines[0]) == {"success": False, "error": error}
