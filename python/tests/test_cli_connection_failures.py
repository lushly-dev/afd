"""Isolated tests for CLI connection failure unwrapping and redaction (#5273)."""

from __future__ import annotations

import asyncio
import json
from urllib.parse import urlsplit, urlunsplit

import click
import pytest

from afd.cli.failures import _call_failure, _connection_failure, _fail_with_hint
from afd.cli.oauth_client import OAuthFlowError
from afd.cli.token_store import TokenStoreError
from afd.transports.base import HttpStatusError, TransportError
from tests.test_cli_agent_contract import afd, closed_port_url

SECRETS = ("hunter2", "s3cret")


def _with_credentials(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(parts._replace(netloc=f"user:hunter2@{parts.netloc}", query="api_key=s3cret"))


def _redacted(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(parts._replace(netloc=f"***@{parts.netloc}", query="api_key=***"))


def _assert_no_secrets(*outputs: str) -> None:
    for output in outputs:
        for secret in SECRETS:
            assert secret not in output, output


def _assert_cause_detail(message: str, shown_url: str) -> str:
    prefix = f"Could not connect to {shown_url}"
    assert message.startswith(prefix), message
    detail = message.removeprefix(prefix).lstrip(": ").strip()
    assert detail, message
    assert "TaskGroup" not in message, message
    return detail


def test_connection_failure_unwraps_nested_exception_groups_and_redacts_cause() -> None:
    raw_url = "http://127.0.0.1:9999/mcp"
    url = _with_credentials(raw_url)
    shown = _redacted(raw_url)

    # Single-level ExceptionGroup.
    single_group = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [ConnectionRefusedError("Connection refused")],
    )
    failure = _connection_failure(single_group, url)
    assert failure.kind == "not_connected"
    assert failure.error["code"] == "CONNECTION_ERROR"
    assert failure.error["retryable"] is True
    assert _assert_cause_detail(failure.error["message"], shown) == "Connection refused"
    _assert_no_secrets(failure.error["message"], failure.error["suggestion"])

    # Nested ExceptionGroups wrapped inside TransportError, with credentials in the leaf message.
    leaf = ConnectionRefusedError(
        "Connect failed for http://user:hunter2@127.0.0.1:9999/mcp?api_key=s3cret "
        "(Connection refused)"
    )
    nested_group = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [ExceptionGroup("inner task group", [ExceptionGroup("deepest", [leaf])])],
    )
    wrapped = TransportError(str(nested_group), cause=nested_group)
    wrapped_failure = _connection_failure(wrapped, url)
    assert wrapped_failure.error["code"] == "CONNECTION_ERROR"
    assert wrapped_failure.error["retryable"] is True
    detail = _assert_cause_detail(wrapped_failure.error["message"], shown)
    assert "Connection refused" in detail
    assert "http://***@127.0.0.1:9999/mcp?api_key=***" in detail
    _assert_no_secrets(wrapped_failure.error["message"], wrapped_failure.error["suggestion"])

    # Skips CancelledError and empty-message siblings to surface the real cause.
    cancelled_group = BaseExceptionGroup(
        "unhandled errors in a TaskGroup",
        [
            asyncio.CancelledError("Cancelled via cancel scope"),
            OSError(),
            ConnectionRefusedError("Connection refused"),
        ],
    )
    cancelled_wrapped = TransportError(str(cancelled_group), cause=cancelled_group)
    assert (
        _assert_cause_detail(_connection_failure(cancelled_wrapped, url).error["message"], shown)
        == "Connection refused"
    )

    # Falls back to the leaf exception type name when every leaf has an empty message.
    empty_group = ExceptionGroup("unhandled errors in a TaskGroup", [TimeoutError()])
    assert (
        _assert_cause_detail(_connection_failure(empty_group, url).error["message"], shown)
        == "TimeoutError"
    )

    # Cycle protection: self-referential cause chain terminates cleanly.
    cyclic = TransportError("")
    cyclic.cause = cyclic
    assert _assert_cause_detail(_connection_failure(cyclic, url).error["message"], shown) == (
        "TransportError"
    )


def test_connection_failure_preserves_plain_errors_and_auth_classification() -> None:
    raw_url = "http://127.0.0.1:9999/mcp"
    url = _with_credentials(raw_url)
    shown = _redacted(raw_url)

    # Plain error keeps its redacted message.
    plain = RuntimeError(
        "TLS handshake failed for http://user:hunter2@127.0.0.1:9999/mcp?api_key=s3cret"
    )
    plain_failure = _connection_failure(plain, url)
    assert plain_failure.kind == "not_connected"
    assert plain_failure.error["code"] == "CONNECTION_ERROR"
    assert plain_failure.error["retryable"] is True
    assert (
        _assert_cause_detail(plain_failure.error["message"], shown)
        == f"TLS handshake failed for {shown}"
    )
    _assert_no_secrets(plain_failure.error["message"], plain_failure.error["suggestion"])

    # Meaningful outer TransportError message is kept even when cause is an empty TimeoutError.
    timed_out = TransportError("MCP SSE connection timed out", cause=TimeoutError())
    assert (
        _assert_cause_detail(_connection_failure(timed_out, url).error["message"], shown)
        == "MCP SSE connection timed out"
    )

    # Empty plain error falls back to its class name.
    assert (
        _assert_cause_detail(_connection_failure(TimeoutError(), url).error["message"], shown)
        == "TimeoutError"
    )

    # OAuthFlowError and TokenStoreError stay UNAUTHORIZED (non-retryable) with their suggestions.
    oauth_err = OAuthFlowError(
        "OAUTH_TOKEN_EXPIRED",
        f"Token expired for {url}",
        f"Run afd auth login {url}",
    )
    oauth_failure = _connection_failure(oauth_err, url)
    assert oauth_failure.kind == "not_connected"
    assert oauth_failure.error["code"] == "UNAUTHORIZED"
    assert oauth_failure.error["retryable"] is False
    assert (
        _assert_cause_detail(oauth_failure.error["message"], shown) == f"Token expired for {shown}"
    )
    assert shown in oauth_failure.error["suggestion"]
    _assert_no_secrets(oauth_failure.error["message"], oauth_failure.error["suggestion"])

    store_err = TokenStoreError("Token file unreadable", "Check permissions")
    store_failure = _connection_failure(store_err, url)
    assert store_failure.error["code"] == "UNAUTHORIZED"
    assert store_failure.error["retryable"] is False
    assert store_failure.error["suggestion"] == "Check permissions"

    # HTTP 401 inside an ExceptionGroup keeps UNAUTHORIZED classification and unwraps the cause.
    auth_group = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [HttpStatusError(401, "HTTP 401: Unauthorized")],
    )
    auth_failure = _connection_failure(TransportError(str(auth_group), cause=auth_group), url)
    assert auth_failure.kind == "not_connected"
    assert auth_failure.error["code"] == "UNAUTHORIZED"
    assert auth_failure.error["retryable"] is False
    assert _assert_cause_detail(auth_failure.error["message"], shown) == "HTTP 401: Unauthorized"
    assert "afd auth login" in auth_failure.error["suggestion"]
    _assert_no_secrets(auth_failure.error["message"], auth_failure.error["suggestion"])

    # HTTP 403 insufficient_scope inside an ExceptionGroup keeps step-up hint and unwraps cause.
    scope_group = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [
            HttpStatusError(
                403,
                "HTTP 403: Forbidden",
                www_authenticate='Bearer error="insufficient_scope", scope="write:docs"',
            )
        ],
    )
    scope_failure = _connection_failure(TransportError(str(scope_group), cause=scope_group), url)
    assert scope_failure.kind == "not_connected"
    assert scope_failure.error["code"] == "CONNECTION_ERROR"
    assert scope_failure.error["retryable"] is True
    assert _assert_cause_detail(scope_failure.error["message"], shown) == "HTTP 403: Forbidden"
    assert "write:docs" in scope_failure.error["suggestion"]
    _assert_no_secrets(scope_failure.error["message"], scope_failure.error["suggestion"])


def test_connection_failure_preserves_timeout_error_caused_by_cancelled_error() -> None:
    raw_url = "http://127.0.0.1:9999/mcp"
    url = _with_credentials(raw_url)
    shown = _redacted(raw_url)

    # asyncio.wait_for raises TimeoutError() chained from CancelledError().
    wait_for_timeout = TimeoutError()
    wait_for_timeout.__cause__ = asyncio.CancelledError()
    assert (
        _assert_cause_detail(_connection_failure(wait_for_timeout, url).error["message"], shown)
        == "TimeoutError"
    )
    timeout_group = ExceptionGroup("unhandled errors in a TaskGroup", [wait_for_timeout])
    assert (
        _assert_cause_detail(_connection_failure(timeout_group, url).error["message"], shown)
        == "TimeoutError"
    )


def test_fail_with_hint_and_call_failure_unwrap_exception_groups(
    capsys: pytest.CaptureFixture[str],
) -> None:
    raw_url = "http://127.0.0.1:9999/mcp"
    url = _with_credentials(raw_url)
    shown = _redacted(raw_url)
    eg = ExceptionGroup(
        "unhandled errors in a TaskGroup",
        [ConnectionRefusedError(f"Connection refused for {url}")],
    )
    wrapped = TransportError(str(eg), cause=eg)

    _fail_with_hint(wrapped, url=url, prefix="Validation failed")
    captured = capsys.readouterr()
    assert "TaskGroup" not in captured.err
    assert f"Validation failed: Connection refused for {shown}" in click.unstyle(captured.err)
    _assert_no_secrets(captured.out, captured.err)

    call_failure = _call_failure(wrapped, "todo-list", url)
    assert call_failure.kind == "outcome_unknown"
    assert call_failure.error["code"] == "OUTCOME_UNKNOWN"
    assert "TaskGroup" not in call_failure.error["message"]
    assert f"Connection refused for {shown}" in call_failure.error["message"]
    _assert_no_secrets(call_failure.error["message"], call_failure.error["suggestion"])


async def test_closed_port_connect_status_and_validate_report_redacted_cause(tmp_path) -> None:
    raw_url = closed_port_url()
    target = _with_credentials(raw_url)
    shown = _redacted(raw_url)

    # connect and validate with AFD_FORMAT=json (exit 3) and -f json without AFD_FORMAT (exit 1).
    for args in (["connect", target], ["validate", "--server", target]):
        code, out, err = await afd(*args, home=tmp_path)
        assert code == 3, out + err
        payload = json.loads(out)
        assert payload["success"] is False
        error = payload["error"]
        assert error["code"] == "CONNECTION_ERROR"
        assert error["retryable"] is True
        assert error["suggestion"]
        _assert_cause_detail(error["message"], shown)
        _assert_no_secrets(out, err)

        code, out, err = await afd(*args, "-f", "json", home=tmp_path, fmt=None)
        assert code == 1, out + err
        error = json.loads(out)["error"]
        assert error["code"] == "CONNECTION_ERROR"
        assert error["retryable"] is True
        _assert_cause_detail(error["message"], shown)
        _assert_no_secrets(out, err)

        # Legacy text mode (no AFD_FORMAT) also hides TaskGroup and redacts secrets.
        code, out, err = await afd(*args, home=tmp_path, fmt=None)
        assert code == 1, out + err
        assert "TaskGroup" not in err, err
        assert "✗ Error:" in err, err
        _assert_no_secrets(out, err)

    # status against a saved closed port exits 0 and puts the redacted cause in data.error.message.
    state_dir = tmp_path / ".afd"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "state.json").write_text(json.dumps({"server": target}), encoding="utf-8")

    code, out, err = await afd("status", home=tmp_path)
    assert code == 0, out + err
    result = json.loads(out)
    assert result["success"] is True
    data = result["data"]
    assert data["connected"] is False
    assert data["url"] == shown
    assert data["transport"] == "streamable-http"
    error = data["error"]
    assert error["code"] == "CONNECTION_ERROR"
    assert error["retryable"] is True
    assert shown in error["suggestion"]
    _assert_cause_detail(error["message"], shown)
    _assert_no_secrets(out, err)
