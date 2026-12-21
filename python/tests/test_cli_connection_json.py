"""Piped JSON from ``connect``, ``disconnect``, ``status`` and ``validate`` (#5028).

Each runs the CLI in a subprocess, its stdout a pipe, against a real server
(``fixtures/agent_contract_server.py``). The shapes are the TypeScript CLI's
(``packages/cli/README.md``, Output Formats / JSON), and no output carries the URL's
credentials.
"""

import json
from urllib.parse import urlsplit, urlunsplit

from tests.test_cli_agent_contract import afd, closed_port_url, protocol_server

SECRETS = ("hunter2", "s3cret")


def with_credentials(url: str) -> str:
    """``url`` with a password and an ``api_key`` query value, both to be redacted."""
    parts = urlsplit(url)
    return urlunsplit(parts._replace(netloc=f"user:hunter2@{parts.netloc}", query="api_key=s3cret"))


def redacted(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(parts._replace(netloc=f"***@{parts.netloc}", query="api_key=***"))


def no_secret(*outputs: str) -> None:
    for output in outputs:
        for secret in SECRETS:
            assert secret not in output, output


SERVER_INFO = {"name": "agent-contract-fixture", "version": "1.0.0"}


async def test_each_command_prints_a_redacted_command_result(tmp_path):
    async with protocol_server(
        "individual", "streamable-http", fixture="agent_contract_server.py"
    ) as url:
        target = with_credentials(url)
        shown = redacted(url)

        code, out, err = await afd("status", home=tmp_path)
        assert (code, json.loads(out)) == (0, {"success": True, "data": {"connected": False}})

        code, out, err = await afd("connect", target, "-H", "X-Trace: 1", home=tmp_path)
        assert code == 0, out + err
        result = json.loads(out)
        assert result["data"] == {
            "connected": True,
            "url": shown,
            "transport": "streamable-http",
            "serverInfo": SERVER_INFO,
        }
        assert [w["code"] for w in result["warnings"]] == [
            "URL_CONTAINS_CREDENTIALS",
            "HEADERS_NOT_SAVED",
        ]
        no_secret(out, err)

        code, out, err = await afd("status", home=tmp_path)
        assert code == 0, out + err
        assert json.loads(out) == {
            "success": True,
            "data": {
                "connected": True,
                "url": shown,
                "transport": "streamable-http",
                "serverInfo": SERVER_INFO,
            },
        }
        no_secret(out, err)

        code, out, err = await afd("validate", home=tmp_path)
        assert code == 0, out + err
        report = json.loads(out)["data"]
        assert {key: report[key] for key in ("mode", "valid", "executed", "strict")} == {
            "mode": "commands",
            "valid": True,
            "executed": False,
            "strict": False,
        }
        assert report["summary"]["total"] > 0
        assert report["summary"]["failed"] == 0
        assert report["summary"]["skipped"] == 0
        approval_warned = [
            entry["name"]
            for entry in report["results"]
            if any(w["code"] == "MISSING_APPROVAL_POLICY" for w in entry["warnings"])
        ]
        assert approval_warned == ["contract-write-lost"]

        code, out, err = await afd("validate", "--strict", home=tmp_path)
        assert code == 1, out + err
        error = json.loads(out)["error"]
        assert error["code"] == "VALIDATION_FAILED"
        assert error["suggestion"] and error["retryable"] is False
        assert (
            error["details"]["mode"] == "commands"
            and error["details"]["valid"] is False
            and error["details"]["strict"] is True
        )

        code, out, err = await afd("validate", "--surface", home=tmp_path)
        assert code == 0, out + err
        report = json.loads(out)["data"]
        assert (report["mode"], report["valid"], report["strict"]) == ("surface", True, False)
        assert report["summary"]["commandCount"] > 0

        # -f json without AFD_FORMAT asks for the same result.
        code, out, err = await afd("status", "-f", "json", home=tmp_path, fmt=None)
        assert code == 0, out + err
        assert json.loads(out)["data"]["connected"] is True

    # The saved server has stopped: status reports it, exit 0, with the recovery step.
    code, out, err = await afd("status", home=tmp_path)
    assert code == 0, out + err
    result = json.loads(out)
    assert result["success"] is True
    data = result["data"]
    assert {key: data[key] for key in ("connected", "url", "transport")} == {
        "connected": False,
        "url": shown,
        "transport": "streamable-http",
    }
    assert set(data["error"]) == {"code", "message", "suggestion", "retryable"}
    assert data["error"]["code"] == "CONNECTION_ERROR"
    assert data["error"]["retryable"] is True
    assert data["error"]["message"].startswith(f"Could not connect to {shown}")
    assert shown in data["error"]["suggestion"]
    no_secret(out, err)

    code, out, err = await afd("disconnect", home=tmp_path)
    assert code == 0, out + err
    assert json.loads(out) == {"success": True, "data": {"disconnected": True, "url": shown}}
    no_secret(out, err)

    code, out, err = await afd("disconnect", home=tmp_path)
    assert (code, json.loads(out)) == (0, {"success": True, "data": {"disconnected": False}})


async def test_a_failed_connection_redacts_the_url(tmp_path):
    target = with_credentials(closed_port_url())
    for args in (["connect", target], ["validate", "--server", target]):
        code, out, err = await afd(*args, home=tmp_path)
        assert code == 3, out + err
        error = json.loads(out)["error"]
        assert error["code"] == "CONNECTION_ERROR"
        assert "***@" in error["message"]
        no_secret(out, err)

        # -f json without AFD_FORMAT: the same failure as JSON, with the old exit 1.
        code, out, err = await afd(*args, "-f", "json", home=tmp_path, fmt=None)
        assert code == 1, out + err
        error = json.loads(out)["error"]
        assert error["code"] == "CONNECTION_ERROR" and error["suggestion"]
        no_secret(out, err)
