"""The CLI's agent contract (#4198, parity with the TypeScript CLI's #1751).

``AFD_FORMAT=json|text`` sets the default output format and turns on the exit codes
0 success, 1 command failure, 2 usage, 3 not connected and 4 ``OUTCOME_UNKNOWN``, with
every failure a ``CommandResult`` failure carrying a ``code`` and a ``suggestion``.
Without it the CLI keeps its earlier output and exit codes.

The live tests run the CLI in a subprocess against a real server
(``fixtures/agent_contract_server.py``, and ``fixtures/stream_server.py`` for ``stream``).
"""

import asyncio
import json
import os
import socket
import sys
from pathlib import Path

import httpx
import pytest
from click.testing import CliRunner

import afd.cli.main  # noqa: F401
from afd.cli.agent_contract import (
    EXIT_CODES,
    FORMAT_ENV,
    CliFailure,
    default_format,
    opted_in,
    requested_json,
    result_kind,
)
from afd.cli.batch_stream import batch_exit_code, failure_cause
from afd.cli.failures import is_read_only_listed_tool, retryable_if_read_only
from afd.cli.main import cli
from afd.transports.base import ToolInfo, TransportError

_cli_main = sys.modules["afd.cli.main"]
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def isolated_state(tmp_path, monkeypatch):
    """No saved connection, and no AFD_FORMAT from the environment running the tests."""
    monkeypatch.setattr(_cli_main, "STATE_FILE", tmp_path / ".afd" / "state.json")
    monkeypatch.delenv(FORMAT_ENV, raising=False)


# ── The contract's parts ──────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("value", "chosen", "is_opted_in"),
    [
        (None, "text", False),
        ("json", "json", True),
        (" TEXT ", "text", True),
        ("xml", "text", False),
    ],
)
def test_afd_format_sets_the_default_and_opts_in(monkeypatch, value, chosen, is_opted_in):
    if value is not None:
        monkeypatch.setenv(FORMAT_ENV, value)
    assert default_format() == chosen
    assert opted_in() is is_opted_in


def test_the_exit_codes_match_the_typescript_cli():
    assert dict(EXIT_CODES) == {
        "success": 0,
        "failure": 1,
        "usage": 2,
        "not_connected": 3,
        "outcome_unknown": 4,
    }


@pytest.mark.parametrize(
    ("result", "kind"),
    [
        ({"success": True}, "success"),
        ({"success": False, "error": {"code": "NOT_FOUND"}}, "failure"),
        ({"success": False, "error": {"code": "OUTCOME_UNKNOWN"}}, "outcome_unknown"),
        ({"success": False, "error": {"code": "NOT_CONNECTED"}}, "not_connected"),
        ({"success": False}, "failure"),
        # A tool's content that is no AFD result came from a call that did not fail.
        ({"value": 42}, "success"),
        ("plain text", "success"),
        (None, "success"),
        ({"steps": [{"status": "success"}], "metadata": {}}, "success"),
        ({"steps": [{"status": "failure"}], "metadata": {}}, "failure"),
    ],
)
def test_a_results_exit_kind_follows_its_error_code(result, kind):
    assert result_kind(result) == kind


@pytest.mark.parametrize(
    ("args", "env", "json_output"),
    [
        (["call", "x"], None, False),
        (["call", "x"], "json", True),
        (["--json", "call", "x"], "text", True),
        (["batch", "[]", "-f", "json"], None, True),
        (["batch", "[]", "--format=json"], None, True),
        (["stream", "x", "-fjson"], None, True),
        (["stream", "x", "-f", "text"], "json", False),
        (["auth", "login", "-f", "json"], None, True),
        # On `tools`, -f is --filter.
        (["tools", "-f", "json"], None, False),
        (["call", "x", "--", "--json"], None, False),
        # The global --json wins over a command's --format, as the command itself decides.
        (["--json", "stream", "x", "--format", "text"], None, True),
    ],
)
def test_a_failure_before_the_command_runs_uses_the_format_asked_for(
    monkeypatch, args, env, json_output
):
    if env is not None:
        monkeypatch.setenv(FORMAT_ENV, env)
    assert requested_json(args) is json_output


def test_batch_exit_codes_with_afd_format(monkeypatch):
    monkeypatch.setenv(FORMAT_ENV, "json")
    partial = {"success": True, "summary": {"failureCount": 1}}
    unknown = {"success": False, "error": {"code": "OUTCOME_UNKNOWN"}, "summary": {}}
    failed = {"success": False, "error": {"code": "BATCH_ERROR"}, "summary": {}}
    assert batch_exit_code(partial) == 1
    assert batch_exit_code(unknown) == 4
    assert batch_exit_code(failed) == 1
    assert batch_exit_code({"success": True, "summary": {"failureCount": 0}}) == 0


def test_batch_exit_codes_without_afd_format():
    assert batch_exit_code({"success": True, "summary": {"failureCount": 1}}) == 2
    assert batch_exit_code({"success": False, "error": {"code": "OUTCOME_UNKNOWN"}}) == 1


@pytest.mark.parametrize(
    ("tool", "expected"),
    [
        (ToolInfo(name="todo-list", description="", meta={"mutation": False}), True),
        (ToolInfo(name="todo-list", description="", annotations={"readOnlyHint": True}), True),
        (ToolInfo(name="todo-list", description="", meta={"mutation": True}), False),
        (
            ToolInfo(
                name="todo-list",
                description="",
                meta={"mutation": False, "destructive": True},
            ),
            False,
        ),
        (
            ToolInfo(
                name="todo-list",
                description="",
                meta={"mutation": False},
                annotations={"destructiveHint": True},
            ),
            False,
        ),
        (
            ToolInfo(
                name="todo-list",
                description="",
                meta={"mutation": False},
                annotations={"readOnlyHint": False},
            ),
            False,
        ),
        (
            ToolInfo(
                name="todo-list",
                description="",
                meta={"mutation": True},
                annotations={"readOnlyHint": True},
            ),
            False,
        ),
        (
            ToolInfo(
                name="todo-list",
                description="",
                meta={"destructive": True},
                annotations={"readOnlyHint": True},
            ),
            False,
        ),
        (
            ToolInfo(
                name="todo-list",
                description="",
                annotations={"readOnlyHint": True, "destructiveHint": True},
            ),
            False,
        ),
        (ToolInfo(name="todo-list", description=""), False),
    ],
)
def test_is_read_only_listed_tool_matches_typescript_rules(tool, expected):
    assert is_read_only_listed_tool([tool], "todo-list") is expected
    assert is_read_only_listed_tool([tool], "other-tool") is False


async def test_retryable_if_read_only_reports_transport_error_for_read_only_tools():
    read_only = [ToolInfo(name="todo-list", description="", meta={"mutation": False})]

    async def list_tools():
        return read_only

    for cause in ("TIMEOUT", {"code": "TIMEOUT", "message": "timed out"}):
        lost = CliFailure(
            "outcome_unknown",
            "OUTCOME_UNKNOWN",
            "No result was received for todo-list (timed out). The server may have run it.",
            "Check whether the call took effect before repeating it",
            details={"cause": cause},
        )
        result = await retryable_if_read_only(list_tools, "todo-list", lost)
        assert result.kind == "failure"
        assert result.error["code"] == "TIMEOUT"
        assert result.error["retryable"] is True
        assert result.error["message"] == "No result was received for todo-list (timed out)."
        assert result.error["suggestion"] == "todo-list is read-only, so repeating the call is safe"
        assert result.error["details"] == {"cause": cause}


async def test_retryable_if_read_only_keeps_outcome_unknown_when_unsafe_or_unlisted():
    listed_calls = 0

    async def list_write():
        return [ToolInfo(name="todo-list", description="", meta={"mutation": True})]

    async def list_read_only():
        nonlocal listed_calls
        listed_calls += 1
        return [ToolInfo(name="todo-list", description="", meta={"mutation": False})]

    async def list_failing():
        raise RuntimeError("closed")

    lost = CliFailure(
        "outcome_unknown",
        "OUTCOME_UNKNOWN",
        "No result was received for todo-list (timed out). The server may have run it.",
        "Check whether the call took effect",
        details={"cause": "TIMEOUT"},
    )
    assert (await retryable_if_read_only(list_write, "todo-list", lost)).error[
        "code"
    ] == "OUTCOME_UNKNOWN"
    assert (await retryable_if_read_only(list_failing, "todo-list", lost)).error[
        "code"
    ] == "OUTCOME_UNKNOWN"

    # Without details.cause, the server itself answered OUTCOME_UNKNOWN: do not list tools.
    no_cause = CliFailure(
        "outcome_unknown",
        "OUTCOME_UNKNOWN",
        "Unknown",
        "Check before repeating",
    )
    assert (await retryable_if_read_only(list_read_only, "todo-list", no_cause)).error[
        "code"
    ] == "OUTCOME_UNKNOWN"
    assert listed_calls == 0

    # Non-OUTCOME_UNKNOWN failures are returned unchanged without listing tools.
    other = CliFailure("failure", "NOT_FOUND", "Missing", "List first")
    assert await retryable_if_read_only(list_read_only, "todo-list", other) is other
    assert listed_calls == 0


def test_failure_cause_maps_sdk_synthetic_mcp_errors():
    class MCPError(Exception):
        def __init__(self, code: int):
            super().__init__(f"mcp {code}")
            self.code = code

    assert failure_cause(TransportError("closed", cause=MCPError(-32000))) == {
        "cause": "CONNECTION_ERROR"
    }
    assert failure_cause(TransportError("timed out", cause=MCPError(408))) == {"cause": "TIMEOUT"}


# ── In process ────────────────────────────────────────────────────────────────


def invoke(args, fmt=None):
    env = {FORMAT_ENV: fmt} if fmt else {}
    return CliRunner().invoke(cli, args, env=env)


def failure_line(outcome):
    lines = outcome.stdout.strip().splitlines()
    assert len(lines) == 1, outcome.stdout
    result = json.loads(lines[0])
    assert result["success"] is False
    assert result["error"]["suggestion"]
    return result["error"]


def test_an_unknown_option_is_a_usage_failure_on_stdout():
    outcome = invoke(["call", "x", "--nope"], "json")
    assert outcome.exit_code == 2
    error = failure_line(outcome)
    assert error["code"] == "INVALID_COMMAND_ARGS"
    assert "--nope" in error["message"]
    assert (
        error["suggestion"] == 'Run "cli call --help" to see its arguments, options and subcommands'
    )


def test_an_unknown_command_is_a_usage_failure():
    outcome = invoke(["frobnicate"], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_with_text_a_usage_failure_goes_to_stderr():
    outcome = invoke(["call", "x", "{bad"], "text")
    assert outcome.exit_code == 2
    assert outcome.stdout == ""
    assert "✗ Error:" in outcome.stderr
    assert "Suggestion: Pass the arguments as a JSON object" in outcome.stderr


def test_help_and_version_still_exit_0():
    assert invoke(["--help"], "json").exit_code == 0
    assert invoke(["call", "--help"], "json").exit_code == 0
    assert invoke(["--version"], "json").exit_code == 0


def test_the_help_describes_the_contract():
    outcome = invoke(["--help"])
    assert "AFD_FORMAT=json" in outcome.stdout
    assert "OUTCOME_UNKNOWN" in outcome.stdout


@pytest.mark.parametrize(
    "args",
    [
        ["call", "x"],
        ["tools"],
        ["batch", '[{"command":"a"}]'],
        ["stream", "x"],
        ["validate"],
        ["shell"],
    ],
)
def test_no_saved_server_is_not_connected(args):
    outcome = invoke(args, "json")
    assert outcome.exit_code == 3, outcome.output
    error = failure_line(outcome)
    assert error["code"] == "NOT_CONNECTED"
    assert "afd connect" in error["suggestion"]


def test_a_malformed_header_is_a_usage_failure():
    outcome = invoke(["call", "x", "--server", "mock", "-H", "no colon"], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_a_target_that_is_not_a_url_is_a_usage_failure():
    outcome = invoke(["connect", "my-server"], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_a_missing_tool_is_a_command_failure():
    outcome = invoke(["tools", "--server", "mock", "--detail", "nope"], "json")
    assert outcome.exit_code == 1
    assert failure_line(outcome)["code"] == "COMMAND_NOT_FOUND"


def test_stream_refuses_the_mock_transport_as_usage():
    outcome = invoke(["stream", "x", "--server", "mock"], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_invalid_batch_commands_are_a_usage_failure():
    outcome = invoke(["batch", '{"command":"a"}'], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


@pytest.mark.parametrize(
    "args",
    [
        ["auth", "login", "http://x/mcp", "--timeout", "0"],
        ["auth", "login", "http://x/mcp", "--redirect-port", "70000"],
        ["auth", "refresh"],
    ],
)
def test_auth_usage_failures(args):
    outcome = invoke(args, "json")
    assert outcome.exit_code == 2, outcome.output
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_auth_refresh_without_a_session_is_a_command_failure(tmp_path, monkeypatch):
    monkeypatch.setenv("AFD_TOKEN_STORE", str(tmp_path / "tokens"))
    monkeypatch.setattr(
        "afd.cli.auth_commands.resolve_oauth_bearer_token",
        lambda *args, **kwargs: _none(),
    )
    outcome = invoke(["auth", "refresh", "http://x/mcp"], "json")
    assert outcome.exit_code == 1, outcome.output
    error = failure_line(outcome)
    assert error["code"] == "NOT_FOUND"
    assert error["suggestion"] == 'Run "afd auth login http://x/mcp" first'


async def _none():
    return None


def test_a_json_failure_redacts_url_credentials():
    # The refusal quotes the argument, URL and all.
    outcome = invoke(["call", "x", "http://user:hunter2@host/", "--server", "mock"], "json")
    assert outcome.exit_code == 2
    error = failure_line(outcome)
    assert "hunter2" not in outcome.stdout
    assert error["code"] == "INVALID_COMMAND_ARGS"


@pytest.mark.parametrize(("args", "path"), [([], "cli"), (["auth"], "cli auth")])
def test_a_group_without_a_subcommand_says_so_briefly(args, path):
    outcome = invoke(args, "json")
    assert outcome.exit_code == 2
    error = failure_line(outcome)
    assert error["message"] == f'"{path}" needs a subcommand'


@pytest.mark.parametrize(
    ("raised", "code", "exit_code"),
    [(KeyboardInterrupt(), "CANCELLED", 1), (RuntimeError("boom"), "INTERNAL_ERROR", 1)],
)
def test_an_abort_or_an_unexpected_exception_is_a_failure_result(
    monkeypatch, raised, code, exit_code
):
    def load_state():
        raise raised

    monkeypatch.setattr(_cli_main, "_load_state", load_state)
    outcome = invoke(["status"], "json")
    assert outcome.exit_code == exit_code
    assert failure_line(outcome)["code"] == code


def test_a_url_python_cannot_parse_is_a_usage_failure():
    outcome = invoke(["connect", "http://["], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"
    legacy = invoke(["connect", "http://["])
    assert legacy.exit_code == 1
    assert "is not a server URL" in legacy.output


def test_arguments_json_cannot_carry_are_refused_before_sending():
    outcome = invoke(["call", "x", '{"n": 1e999}', "--server", "mock"], "json")
    assert outcome.exit_code == 2
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


@pytest.mark.parametrize(
    "args",
    [
        ["call", "x", "a=1", "--server", "mock", "--meta", "n=1e999"],
        ["stream", "x", "a=1", "--server", "http://127.0.0.1:9/mcp", "--meta", "n=1e999"],
        ["batch", '[{"command":"x","input":{"n":1e999}}]', "--server", "mock"],
    ],
)
def test_meta_and_batch_inputs_json_cannot_carry_are_refused(args):
    outcome = invoke(args, "json")
    assert outcome.exit_code == 2, outcome.output
    assert failure_line(outcome)["code"] == "INVALID_COMMAND_ARGS"


def test_connect_with_json_warns_of_a_saved_credential_in_warnings(monkeypatch):
    from afd.cli.connection import ConnectedTransport
    from afd.transports import MockTransport

    async def connected(server, **kwargs):
        conn = ConnectedTransport(
            transport=MockTransport(),
            url=server,
            transport_kind=None,
            explicit_headers=None,
            store_path=None,
            used_oauth=False,
            has_refresh_token=False,
        )
        return conn, lambda headers: MockTransport()

    monkeypatch.setattr(_cli_main, "_open_connected_transport", connected)
    outcome = invoke(["connect", "http://user:hunter2@host/mcp"], "json")
    assert outcome.exit_code == 0, outcome.output
    result = json.loads(outcome.stdout)
    assert result["data"]["url"] == "http://***@host/mcp"
    assert [warning["code"] for warning in result["warnings"]] == ["URL_CONTAINS_CREDENTIALS"]
    assert "The URL contains credentials and is saved" in result["warnings"][0]["message"]
    assert outcome.stderr == ""


def test_connect_reports_stripped_oauth_credentials_in_warnings(monkeypatch):
    from afd.cli.connection import ConnectedTransport
    from afd.transports import MockTransport

    async def connected(server, **kwargs):
        conn = ConnectedTransport(
            transport=MockTransport(),
            url=server,
            transport_kind="streamable-http",
            explicit_headers=None,
            store_path=None,
            used_oauth=False,
            has_refresh_token=False,
        )
        return conn, lambda headers: MockTransport()

    monkeypatch.setattr(_cli_main, "_open_connected_transport", connected)
    outcome = invoke(["connect", "http://host/mcp?access_token=hunter2"], "json")
    assert outcome.exit_code == 0, outcome.output
    assert "hunter2" not in outcome.output
    result = json.loads(outcome.stdout)
    assert result["data"] == {
        "connected": True,
        "url": "http://host/mcp",
        "transport": "streamable-http",
    }
    assert [w["code"] for w in result["warnings"]] == ["OAUTH_CREDENTIALS_STRIPPED"]


def test_connect_prints_only_a_json_result():
    outcome = invoke(["connect", "mock"], "json")
    assert outcome.exit_code == 0, outcome.output
    assert json.loads(outcome.stdout) == {
        "success": True,
        "data": {"connected": True, "url": "mock"},
    }


def test_a_tools_content_that_is_no_afd_result_is_a_success(monkeypatch):
    from afd.transports import MockTransport

    transport = MockTransport()
    transport.add_mock_response("raw-tool", {"value": 42})
    monkeypatch.setattr(_cli_main, "_get_transport", lambda *args, **kwargs: transport)
    outcome = invoke(["call", "raw-tool", "--server", "mock"], "json")
    assert outcome.exit_code == 0, outcome.output
    assert json.loads(outcome.stdout) == {"success": True, "data": {"value": 42}}
    # Without AFD_FORMAT the content is printed as it came.
    legacy = invoke(["--json", "call", "raw-tool", "--server", "mock"])
    assert json.loads(legacy.stdout) == {"value": 42}


@pytest.mark.parametrize(
    ("args", "code"),
    [
        (["call", "x", "{bad"], 1),
        (["call", "x"], 1),
        (["frobnicate"], 2),
        (["batch", '{"command":"a"}'], 1),
        (["auth", "refresh"], 1),
    ],
)
def test_without_afd_format_the_exit_codes_stay_as_they_were(args, code):
    outcome = invoke(args)
    assert outcome.exit_code == code, outcome.output
    assert '"success": false' not in outcome.stdout


# ── Against a real server ─────────────────────────────────────────────────────


def protocol_server(*args, **kwargs):
    pytest.importorskip("mcp.client.streamable_http")
    from tests.test_mcp_protocol_live import protocol_server as serve

    return serve(*args, **kwargs)


async def afd(*args, home, fmt="json"):
    """Run the CLI in a subprocess; return (exit code, stdout, stderr)."""
    env = dict(
        os.environ,
        PYTHONPATH=str(ROOT / "src"),
        HOME=str(home),
        USERPROFILE=str(home),
        NO_COLOR="1",
    )
    env.pop(FORMAT_ENV, None)
    if fmt is not None:
        env[FORMAT_ENV] = fmt
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "from afd.cli.main import main; main()",
        *args,
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(process.communicate(), 60)
    return process.returncode, stdout.decode(), stderr.decode()


def closed_port_url():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    return f"http://127.0.0.1:{port}/mcp"


def one_failure(stdout):
    lines = stdout.strip().splitlines()
    assert len(lines) == 1, stdout
    result = json.loads(lines[0])
    assert result["success"] is False and result["error"]["suggestion"]
    return result["error"]


async def test_each_exit_code_against_a_real_server(tmp_path):
    async with protocol_server(
        "individual", "streamable-http", fixture="agent_contract_server.py"
    ) as url:
        # 0: JSON is the default with AFD_FORMAT=json.
        code, out, err = await afd("call", "contract-ok", "--server", url, home=tmp_path)
        assert code == 0, out + err
        assert json.loads(out)["data"] == {"ok": True}

        # 1: the command failed.
        code, out, err = await afd("call", "contract-fail", "--server", url, home=tmp_path)
        assert code == 1, out + err
        assert json.loads(out)["error"]["code"] == "NOT_FOUND"

        # 1: a batch with a failed command.
        commands = json.dumps([{"command": "contract-ok"}, {"command": "contract-fail"}])
        code, out, err = await afd("batch", commands, "--server", url, home=tmp_path)
        assert code == 1, out + err
        assert json.loads(out)["summary"]["failureCount"] == 1

        # 2: usage, refused before anything is sent.
        code, out, _ = await afd("call", "contract-ok", "{bad", "--server", url, home=tmp_path)
        assert code == 2
        assert one_failure(out)["code"] == "INVALID_COMMAND_ARGS"

        # 3: no saved server, and a server that does not answer.
        code, out, _ = await afd("call", "contract-ok", home=tmp_path)
        assert code == 3
        assert one_failure(out)["code"] == "NOT_CONNECTED"
        code, out, _ = await afd(
            "call", "contract-ok", "--server", closed_port_url(), home=tmp_path
        )
        assert code == 3
        error = one_failure(out)
        assert error["code"] == "CONNECTION_ERROR"
        assert error["retryable"] is True

        # 4: the server reports OUTCOME_UNKNOWN.
        code, out, err = await afd("call", "contract-unknown", "--server", url, home=tmp_path)
        assert code == 4, out + err
        assert json.loads(out)["error"]["code"] == "OUTCOME_UNKNOWN"

        # Text with AFD_FORMAT=text, and the same codes.
        code, out, err = await afd(
            "call", "contract-fail", "--server", url, home=tmp_path, fmt="text"
        )
        assert code == 1
        assert "NOT_FOUND" in out + err and not out.lstrip().startswith("{")

        # Without AFD_FORMAT: text, and a failed result exits 0 as before.
        code, out, err = await afd(
            "call", "contract-fail", "--server", url, home=tmp_path, fmt=None
        )
        assert code == 0, out + err
        assert not out.lstrip().startswith("{")

        # 1: a lost result of a read-only tool is retryable once tools/list confirms it (#4561).
        code, out, err = await afd("call", "contract-read-lost", "--server", url, home=tmp_path)
        assert code == 1, out + err
        error = one_failure(out)
        assert error["code"] == "INTERNAL_ERROR"
        assert error["retryable"] is True
        assert "read-only" in error["suggestion"]
        assert "The server may have run it." not in error["message"]

        # 4: a lost result of a write tool stays OUTCOME_UNKNOWN even when tools/list succeeds.
        code, out, err = await afd("call", "contract-write-lost", "--server", url, home=tmp_path)
        assert code == 4, out + err
        error = one_failure(out)
        assert error["code"] == "OUTCOME_UNKNOWN"
        assert error["retryable"] is False
        assert error["details"]["cause"] == "INTERNAL_ERROR"

        # 4: the server ends mid-call, so the answer is lost.
        code, out, err = await afd("call", "contract-crash", "--server", url, home=tmp_path)
        assert code == 4, out + err
        error = one_failure(out)
        assert error["code"] == "OUTCOME_UNKNOWN"
        assert "--idempotency-key" in error["suggestion"]


async def test_lost_read_only_call_stays_outcome_unknown_when_tools_cannot_be_listed(tmp_path):
    async with protocol_server(
        "individual", "streamable-http", fixture="agent_contract_server.py"
    ) as url:
        code, out, err = await afd("call", "contract-read-crash", "--server", url, home=tmp_path)
        assert code == 4, out + err
        error = one_failure(out)
        assert error["code"] == "OUTCOME_UNKNOWN"
        assert error["retryable"] is False


async def test_stream_exit_codes_against_a_stream_endpoint(tmp_path):
    async with protocol_server("individual", "streamable-http", fixture="stream_server.py") as url:
        code, out, _ = await afd("stream", "export-run", "--server", url, home=tmp_path)
        assert code == 0, out
        assert json.loads(out.splitlines()[-1])["type"] == "complete"
        # A one-shot stream sends no tools/list.
        async with httpx.AsyncClient() as http:
            counted = await http.get(url.removesuffix("/mcp") + "/tools-list-count")
        assert counted.json() == {"count": 0}

        code, out, _ = await afd("stream", "fail-run", "--server", url, home=tmp_path)
        assert code == 1, out
        assert json.loads(out.splitlines()[-1])["error"]["code"] == "EXPORT_FAILED"

        code, out, _ = await afd("stream", "unknown-run", "--server", url, home=tmp_path)
        assert code == 4, out
        assert json.loads(out.splitlines()[-1])["error"]["code"] == "OUTCOME_UNKNOWN"

        code, out, _ = await afd(
            "stream", "export-run", "--server", closed_port_url(), home=tmp_path
        )
        assert code == 3, out
        assert one_failure(out)["code"] == "CONNECTION_ERROR"
