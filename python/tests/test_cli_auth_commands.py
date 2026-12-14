"""Tests for ``afd auth`` CLI commands and connection/retry integration
(``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/commands/auth.test.ts``.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from click.testing import CliRunner

import afd.cli.auth_commands as auth_commands_mod
import afd.cli.connection as connection_mod
import afd.cli.main  # noqa: F401
from afd.cli.connection import (
    ConnectedTransport,
    connect_with_auth,
    extract_insufficient_scope_challenge,
    format_auth_failure_hint,
    is_unauthorized_error,
    refresh_shell_oauth_if_needed,
    resolve_connection_auth,
    run_with_oauth_retry,
)
from afd.cli.credentials import strip_oauth_url_credentials
from afd.cli.main import cli
from afd.cli.oauth_client import OAuthFlowError, OAuthLoginResult, ResolvedOAuthToken
from afd.cli.token_store import StoredOAuthToken, StoredOAuthTokenSummary, save_stored_token
from afd.transports.base import HttpStatusError

cli_main_mod = sys.modules["afd.cli.main"]


@pytest.fixture
def isolated_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    afd_dir = tmp_path / ".afd"
    afd_dir.mkdir(mode=0o700)
    if sys.platform != "win32":
        os.chmod(afd_dir, 0o700)
    state_file = afd_dir / "state.json"
    monkeypatch.setattr(cli_main_mod, "STATE_FILE", state_file)
    return state_file


def test_auth_login_text_json_and_option_validation(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runner = CliRunner()
    summary = StoredOAuthTokenSummary(
        resource="https://loam.example.com/mcp",
        issuer="https://auth.example.com",
        client_id="https://afd.dev/oauth/cli-client.json",
        client_auth_method="none",
        scope="loam:read offline_access",
        expires_at=int(time.time()) + 600,
        has_refresh_token=True,
        updated_at="2026-11-24T00:00:00Z",
    )

    seen_calls: list[dict[str, Any]] = []

    async def fake_login(server_url: str, **kwargs: Any) -> OAuthLoginResult:
        seen_calls.append({"server_url": server_url, **kwargs})
        cb = kwargs.get("on_authorization_url")
        if cb is not None:
            cb("https://auth.example.com/authorize?client_id=test")
        return OAuthLoginResult(summary=summary, registration_mode="cimd", browser_opened=False)

    monkeypatch.setattr(auth_commands_mod, "login_with_oauth", fake_login)

    res = runner.invoke(
        cli,
        [
            "auth",
            "login",
            "https://loam.example.com/mcp",
            "--no-browser",
            "--redirect-port",
            "8123",
        ],
    )
    assert res.exit_code == 0, res.output
    assert "https://auth.example.com/authorize?client_id=test" in res.output
    assert "Tokens stored separately from config" in res.output
    assert seen_calls[-1]["no_browser"] is True
    assert seen_calls[-1]["redirect_port"] == 8123

    # Non-TTY skips browser automatically even without --no-browser.
    res_nontty = runner.invoke(cli, ["auth", "login", "https://loam.example.com/mcp"])
    assert res_nontty.exit_code == 0
    assert seen_calls[-1]["no_browser"] is True

    # JSON output mode keeps stdout clean JSON.
    res_json = runner.invoke(
        cli,
        ["auth", "login", "https://loam.example.com/mcp", "--no-browser", "--format", "json"],
    )
    assert res_json.exit_code == 0, res_json.output
    # CliRunner mixes stderr unless catch_exceptions/split; extract JSON object from stdout.
    json_start = res_json.output.find("{")
    parsed = json.loads(res_json.output[json_start:])
    assert parsed["success"] is True
    assert parsed["registrationMode"] == "cimd"

    # Validation errors
    assert (
        runner.invoke(
            cli, ["auth", "login", "https://loam.example.com/mcp", "--timeout", "-1"]
        ).exit_code
        == 1
    )
    assert (
        runner.invoke(
            cli, ["auth", "login", "https://loam.example.com/mcp", "--redirect-port", "99999"]
        ).exit_code
        == 1
    )
    assert runner.invoke(cli, ["auth", "login"]).exit_code == 1

    # OAuthFlowError reporting
    async def fail_login(*_args: Any, **_kwargs: Any) -> OAuthLoginResult:
        raise OAuthFlowError("OAUTH_DISCOVERY_FAILED", "Discovery failed", "Check server URL.")

    monkeypatch.setattr(auth_commands_mod, "login_with_oauth", fail_login)
    res_fail = runner.invoke(cli, ["auth", "login", "https://loam.example.com/mcp"])
    assert res_fail.exit_code == 1
    assert "Discovery failed" in res_fail.output
    assert "Check server URL." in res_fail.output


def test_auth_status_renders_all_states_and_never_prints_tokens(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runner = CliRunner()
    res_empty = runner.invoke(cli, ["auth", "status"])
    assert res_empty.exit_code == 0
    assert "No stored OAuth sessions." in res_empty.output

    now = int(time.time())
    summaries = [
        StoredOAuthTokenSummary(
            resource="https://valid.example.com/mcp",
            issuer="https://auth.example.com",
            client_id="c1",
            client_auth_method="none",
            scope="loam:read",
            expires_at=now + 600,
            has_refresh_token=True,
            updated_at="2026-11-24T00:00:00Z",
        ),
        StoredOAuthTokenSummary(
            resource="https://expiring.example.com/mcp",
            issuer="https://auth.example.com",
            client_id="c2",
            client_auth_method="none",
            expires_at=now + 10,
            has_refresh_token=False,
            updated_at="2026-11-24T00:00:00Z",
        ),
        StoredOAuthTokenSummary(
            resource="https://expired.example.com/mcp",
            issuer="https://auth.example.com",
            client_id="c3",
            client_auth_method="none",
            expires_at=now - 10,
            has_refresh_token=False,
            updated_at="2026-11-24T00:00:00Z",
        ),
        StoredOAuthTokenSummary(
            resource="https://noexp.example.com/mcp",
            issuer="https://auth.example.com",
            client_id="c4",
            client_auth_method="none",
            has_refresh_token=False,
            updated_at="2026-11-24T00:00:00Z",
        ),
    ]
    monkeypatch.setattr(auth_commands_mod, "list_stored_tokens", lambda: summaries)

    res_text = runner.invoke(cli, ["auth", "status"])
    assert res_text.exit_code == 0
    assert "Stored OAuth Sessions (4):" in res_text.output
    assert "valid" in res_text.output
    assert "expiring soon" in res_text.output
    assert "expired" in res_text.output
    assert "no expiry" in res_text.output

    res_json = runner.invoke(
        cli, ["auth", "status", "https://valid.example.com/mcp", "--format", "json"]
    )
    assert res_json.exit_code == 0
    parsed = json.loads(res_json.output)
    assert len(parsed["sessions"]) == 1
    assert parsed["sessions"][0]["resource"] == "https://valid.example.com/mcp"
    assert parsed["sessions"][0]["state"] == "valid"


def test_auth_refresh_and_logout_commands(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runner = CliRunner()
    cli_main_mod._save_state({"server": "https://loam.example.com/mcp"})

    async def none_refresh(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(auth_commands_mod, "resolve_oauth_bearer_token", none_refresh)
    res_missing = runner.invoke(cli, ["auth", "refresh"])
    assert res_missing.exit_code == 1
    assert "No stored OAuth session" in res_missing.output

    entry = StoredOAuthToken(
        resource="https://loam.example.com/mcp",
        issuer="https://auth.example.com",
        token_endpoint="https://auth.example.com/token",
        client_id="cli-1",
        client_auth_method="none",
        access_token="secret-never-printed-token",
        refresh_token="secret-refresh-never-printed",
        expires_at=int(time.time()) + 600,
        scope="loam:read",
        updated_at="2026-11-24T00:00:00Z",
    )

    async def ok_refresh(*_args: Any, **_kwargs: Any) -> ResolvedOAuthToken:
        return ResolvedOAuthToken(token=entry.access_token, entry=entry, refreshed=True)

    monkeypatch.setattr(auth_commands_mod, "resolve_oauth_bearer_token", ok_refresh)
    res_text = runner.invoke(cli, ["auth", "refresh"])
    assert res_text.exit_code == 0
    assert "secret-never-printed-token" not in res_text.output
    assert "secret-refresh-never-printed" not in res_text.output

    res_json = runner.invoke(cli, ["auth", "refresh", "--format", "json"])
    assert res_json.exit_code == 0
    parsed = json.loads(res_json.output)
    assert parsed["success"] is True
    assert parsed["hasRefreshToken"] is True
    assert "secret-never-printed-token" not in res_json.output

    # Logout single & --all against real token store
    store_path = isolated_cli.parent / "tokens.json"
    save_stored_token(entry, store_path)
    res_logout1 = runner.invoke(cli, ["auth", "logout"])
    assert res_logout1.exit_code == 0
    assert "Removed stored OAuth session" in res_logout1.output

    res_logout2 = runner.invoke(cli, ["auth", "logout"])
    assert res_logout2.exit_code == 0
    assert "No stored OAuth session found" in res_logout2.output

    save_stored_token(entry, store_path)
    res_all1 = runner.invoke(cli, ["auth", "logout", "--all"])
    assert res_all1.exit_code == 0
    assert "Cleared 1 stored OAuth session(s)." in res_all1.output

    res_all2 = runner.invoke(cli, ["auth", "logout", "--all"])
    assert res_all2.exit_code == 0
    assert "No stored OAuth sessions to clear." in res_all2.output


async def test_connect_with_auth_retries_once_on_401_and_does_not_loop(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert is_unauthorized_error(HttpStatusError(401, "HTTP 401: Unauthorized")) is True
    assert is_unauthorized_error(HttpStatusError(500, "HTTP 500")) is False
    assert (
        extract_insufficient_scope_challenge(
            HttpStatusError(
                403,
                "HTTP 403: Forbidden",
                www_authenticate='Bearer error="insufficient_scope", scope="loam:write"',
            )
        )
        is not None
    )
    hint = format_auth_failure_hint(
        "https://loam.example.com/mcp",
        HttpStatusError(
            403,
            "HTTP 403: Forbidden",
            www_authenticate='Bearer error="insufficient_scope", scope="loam:write"',
        ),
    )
    assert hint is not None
    assert "--scope loam:write" in hint
    assert '\\"' not in hint

    t1 = MagicMock()
    t1.connect = AsyncMock(side_effect=HttpStatusError(401, "HTTP 401"))
    t1.disconnect = AsyncMock()
    t2 = MagicMock()
    t2.connect = AsyncMock()
    t2.disconnect = AsyncMock()
    transports = iter([t1, t2])

    entry_stale = StoredOAuthToken(
        resource="https://loam.example.com/mcp",
        issuer="https://auth.example.com",
        token_endpoint="https://auth.example.com/token",
        client_id="cli",
        client_auth_method="none",
        access_token="stale-token",
        refresh_token="rt-1",
        updated_at="2026-11-24T00:00:00Z",
    )
    entry_fresh = StoredOAuthToken(
        resource="https://loam.example.com/mcp",
        issuer="https://auth.example.com",
        token_endpoint="https://auth.example.com/token",
        client_id="cli",
        client_auth_method="none",
        access_token="fresh-token",
        refresh_token="rt-2",
        updated_at="2026-11-24T00:00:00Z",
    )

    resolve_calls: list[bool] = []

    async def fake_resolve(
        _url: str, *, force_refresh: bool = False, **_kw: Any
    ) -> ResolvedOAuthToken:
        resolve_calls.append(force_refresh)
        if force_refresh:
            return ResolvedOAuthToken(token="fresh-token", entry=entry_fresh, refreshed=True)
        return ResolvedOAuthToken(token="stale-token", entry=entry_stale, refreshed=False)

    monkeypatch.setattr(connection_mod, "resolve_oauth_bearer_token", fake_resolve)

    conn = await connect_with_auth(
        "https://loam.example.com/mcp",
        lambda _headers: next(transports),
        store_path=isolated_cli.parent / "tokens.json",
    )
    assert conn.transport is t2
    t1.disconnect.assert_awaited_once()
    assert resolve_calls == [False, True]

    # A second 401 stops without looping.
    t3 = MagicMock()
    t3.connect = AsyncMock(side_effect=HttpStatusError(401, "HTTP 401 first"))
    t3.disconnect = AsyncMock()
    t4 = MagicMock()
    t4.connect = AsyncMock(side_effect=HttpStatusError(401, "HTTP 401 again"))
    t4.disconnect = AsyncMock()
    transports2 = iter([t3, t4])

    with pytest.raises(HttpStatusError, match="401 again"):
        await connect_with_auth(
            "https://loam.example.com/mcp",
            lambda _headers: next(transports2),
            store_path=isolated_cli.parent / "tokens.json",
        )
    t3.disconnect.assert_awaited_once()
    t4.disconnect.assert_awaited_once()


async def test_run_with_oauth_retry_distinguishes_app_http_401_from_transport_401(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store_path = isolated_cli.parent / "tokens.json"

    # 1. Application tool result with error code HTTP_401 MUST NOT refresh or replay.
    app_transport = MagicMock()
    app_transport.call_tool = AsyncMock(
        return_value={
            "success": False,
            "error": {"code": "HTTP_401", "message": "Partner API returned 401"},
        }
    )
    app_transport.disconnect = AsyncMock()
    conn_app = ConnectedTransport(
        transport=app_transport,
        url="https://loam.example.com/mcp",
        transport_kind="streamable-http",
        explicit_headers=None,
        store_path=store_path,
        used_oauth=True,
        has_refresh_token=True,
    )
    resolve_mock = AsyncMock()
    monkeypatch.setattr(connection_mod, "resolve_oauth_bearer_token", resolve_mock)

    res, _ = await run_with_oauth_retry(
        conn_app, lambda t: t.call_tool("partner-fail", {}), lambda _h: app_transport
    )
    assert res["success"] is False
    assert res["error"]["code"] == "HTTP_401"
    app_transport.call_tool.assert_awaited_once()
    resolve_mock.assert_not_awaited()

    # 2. Real transport HTTP 401 refreshes ONCE and retries.
    stale_t = MagicMock()
    stale_t.call_tool = AsyncMock(side_effect=HttpStatusError(401, "HTTP 401"))
    stale_t.disconnect = AsyncMock()
    fresh_t = MagicMock()
    fresh_t.connect = AsyncMock()
    fresh_t.call_tool = AsyncMock(return_value={"success": True, "data": {"ok": True}})
    fresh_t.disconnect = AsyncMock()

    fresh_entry = StoredOAuthToken(
        resource="https://loam.example.com/mcp",
        issuer="https://auth.example.com",
        token_endpoint="https://auth.example.com/token",
        client_id="cli",
        client_auth_method="none",
        access_token="fresh-tok",
        refresh_token="rt-new",
        updated_at="2026-11-24T00:00:00Z",
    )
    monkeypatch.setattr(
        connection_mod,
        "resolve_oauth_bearer_token",
        AsyncMock(
            return_value=ResolvedOAuthToken(token="fresh-tok", entry=fresh_entry, refreshed=True)
        ),
    )

    conn_stale = ConnectedTransport(
        transport=stale_t,
        url="https://loam.example.com/mcp",
        transport_kind="streamable-http",
        explicit_headers=None,
        store_path=store_path,
        used_oauth=True,
        has_refresh_token=True,
    )
    retried, next_conn = await run_with_oauth_retry(
        conn_stale, lambda t: t.call_tool("whoami-get", {}), lambda _h: fresh_t
    )
    assert retried == {"success": True, "data": {"ok": True}}
    assert next_conn.transport is fresh_t
    stale_t.disconnect.assert_awaited_once()
    fresh_t.call_tool.assert_awaited_once()


async def test_derived_route_refusal_and_strip_oauth_url_credentials(isolated_cli: Path) -> None:
    stripped = strip_oauth_url_credentials(
        "https://loam.example.com/mcp?code=abc&access_token=tok&refresh_token=rt&keep=1#id_token=idt"
    )
    assert stripped.url == "https://loam.example.com/mcp?keep=1"
    assert stripped.stripped is True
    unchanged = strip_oauth_url_credentials("https://loam.example.com/mcp?page=2")
    assert unchanged.url == "https://loam.example.com/mcp?page=2"
    assert unchanged.stripped is False

    store_path = isolated_cli.parent / "tokens.json"
    save_stored_token(
        StoredOAuthToken(
            resource="https://loam.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-abc",
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )

    with pytest.raises(OAuthFlowError) as stream_err:
        await resolve_connection_auth(
            "https://loam.example.com/mcp",
            None,
            store_path=store_path,
            transport="streamable-http",
            derived_route=True,
        )
    assert stream_err.value.code == "OAUTH_DERIVED_ROUTE_REFUSED"

    with pytest.raises(OAuthFlowError) as legacy_err:
        await resolve_connection_auth(
            "https://loam.example.com/mcp",
            None,
            store_path=store_path,
            transport="http",
        )
    assert legacy_err.value.code == "OAUTH_DERIVED_ROUTE_REFUSED"

    # Explicit Authorization header still works on derived routes.
    explicit = await resolve_connection_auth(
        "https://loam.example.com/mcp",
        {"Authorization": "Bearer explicit-tok"},
        store_path=store_path,
        derived_route=True,
    )
    assert explicit.used_oauth is False


async def test_shell_mid_session_expired_token_without_refresh_is_refused(
    isolated_cli: Path,
) -> None:
    store_path = isolated_cli.parent / "tokens.json"
    save_stored_token(
        StoredOAuthToken(
            resource="https://shell.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-expired",
            refresh_token=None,
            expires_at=int(time.time()) - 5,
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )
    t = MagicMock()
    t.disconnect = AsyncMock()
    conn = ConnectedTransport(
        transport=t,
        url="https://shell.example.com/mcp",
        transport_kind="streamable-http",
        explicit_headers=None,
        store_path=store_path,
        used_oauth=True,
        has_refresh_token=False,
    )
    with pytest.raises(OAuthFlowError) as err:
        await refresh_shell_oauth_if_needed(conn, lambda _h: t)
    assert err.value.code == "OAUTH_TOKEN_EXPIRED"
    t.disconnect.assert_awaited_once()


def test_connect_strips_oauth_credentials_before_saving_state(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Reconnect with the state-only profile left by 0.14.0, before OAuth existed.
    isolated_cli.write_text('{"server": "https://old.example.com/mcp"}')
    if sys.platform == "win32":
        icacls = Path(os.environ["SYSTEMROOT"]) / "System32" / "icacls.exe"
        subprocess.run([icacls, isolated_cli.parent, "/grant", "*S-1-1-0:(R)"], check=True)
    else:
        isolated_cli.parent.chmod(0o755)

    fake = MagicMock()
    fake.connect = AsyncMock()
    fake.disconnect = AsyncMock()
    fake.list_tools = AsyncMock(return_value=[])
    monkeypatch.setattr(cli_main_mod, "_get_transport", lambda *_a, **_kw: fake)

    runner = CliRunner()
    res = runner.invoke(
        cli,
        ["connect", "https://loam.example.com/mcp?access_token=secret-tok&keep=1"],
    )
    assert res.exit_code == 0, res.output
    assert "secret-tok" not in res.output
    saved = json.loads(isolated_cli.read_text())
    assert saved["server"] == "https://loam.example.com/mcp?keep=1"
    assert "secret-tok" not in isolated_cli.read_text()
    if sys.platform != "win32":
        import stat

        assert stat.S_IMODE(os.stat(isolated_cli.parent).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(isolated_cli).st_mode) == 0o600


async def test_open_connected_transport_pins_saved_server_against_state_race(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store_path = isolated_cli.parent / "tokens.json"
    isolated_cli.write_text(
        json.dumps({"server": "https://server-a.example.com/mcp", "transport": "streamable-http"})
    )
    save_stored_token(
        StoredOAuthToken(
            resource="https://server-a.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-for-a",
            refresh_token="rt-a",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )

    seen_urls: list[str | None] = []

    def fake_get_transport(
        server: str | None = None,
        **_kwargs: Any,
    ) -> Any:
        seen_urls.append(server)
        t = MagicMock()
        t.connect = AsyncMock()
        t.disconnect = AsyncMock()
        t.set_allow_redirects = MagicMock()
        return t

    orig_resolve = cli_main_mod.connect_with_auth

    async def racy_connect_with_auth(*args: Any, **kwargs: Any) -> Any:
        # Simulate another terminal running `afd connect https://server-b.example.com/mcp`
        # after _open_connected_transport resolved the saved server URL.
        isolated_cli.write_text(
            json.dumps(
                {"server": "https://server-b.example.com/mcp", "transport": "streamable-http"}
            )
        )
        return await orig_resolve(*args, **kwargs)

    monkeypatch.setattr(cli_main_mod, "_get_transport", fake_get_transport)
    monkeypatch.setattr(cli_main_mod, "connect_with_auth", racy_connect_with_auth)

    conn, _factory = await cli_main_mod._open_connected_transport(None)
    assert conn.url == "https://server-a.example.com/mcp"
    assert seen_urls == ["https://server-a.example.com/mcp"]


def test_is_unauthorized_error_rejects_jsonrpc_401_and_generic_class_name() -> None:
    from afd.transports.base import JsonRpcError

    class UnauthorizedError(Exception):
        pass

    assert is_unauthorized_error(JsonRpcError(401, "Application returned 401")) is False
    assert is_unauthorized_error(UnauthorizedError("application failure")) is False
    assert is_unauthorized_error(HttpStatusError(401, "HTTP 401")) is True


async def test_run_with_oauth_retry_transfers_transport_and_avoids_leak(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store_path = isolated_cli.parent / "tokens.json"
    save_stored_token(
        StoredOAuthToken(
            resource="https://retry.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-1",
            refresh_token="rt-1",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )
    t_old = MagicMock()
    t_old.disconnect = AsyncMock()
    t_new = MagicMock()
    t_new.connect = AsyncMock()
    t_new.disconnect = AsyncMock()

    from afd.cli.oauth_client import ResolvedOAuthToken

    async def fake_resolve(*_a: Any, **_kw: Any) -> ResolvedOAuthToken:
        refreshed = StoredOAuthToken(
            resource="https://retry.example.com/mcp",
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-2",
            refresh_token="rt-2",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        )
        return ResolvedOAuthToken(token="tok-2", entry=refreshed, refreshed=True)

    monkeypatch.setattr("afd.cli.connection.resolve_oauth_bearer_token", fake_resolve)
    conn = ConnectedTransport(
        transport=t_old,
        url="https://retry.example.com/mcp",
        transport_kind="streamable-http",
        explicit_headers=None,
        store_path=store_path,
        used_oauth=True,
        has_refresh_token=True,
    )
    attempts = 0

    async def op(transport: Any) -> str:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise HttpStatusError(401, "HTTP 401")
        # Old transport must already be closed and conn.transport updated before replay.
        assert conn.transport is t_new
        t_old.disconnect.assert_awaited_once()
        raise HttpStatusError(
            403, "HTTP 403", www_authenticate='Bearer error="insufficient_scope", scope="a:b"'
        )

    with pytest.raises(HttpStatusError) as exc_info:
        await run_with_oauth_retry(conn, op, lambda _h: t_new)
    assert exc_info.value.status == 403
    # Caller's finally: await conn.transport.disconnect() will close t_new (no leak).
    assert conn.transport is t_new


async def test_shell_oauth_tracks_logout_external_rotation_and_preserves_old_on_connect_fail(
    isolated_cli: Path,
) -> None:
    from afd.cli.token_store import delete_stored_token

    store_path = isolated_cli.parent / "tokens.json"
    url = "https://shell-track.example.com/mcp"
    save_stored_token(
        StoredOAuthToken(
            resource=url,
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-initial",
            refresh_token="rt-1",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )
    t1 = MagicMock()
    t1.connect = AsyncMock()
    t1.disconnect = AsyncMock()
    conn = await connect_with_auth(
        url,
        lambda _h: t1,
        explicit_headers=None,
        store_path=store_path,
    )

    # 1. External token update triggers reconnect, connecting replacement BEFORE disconnecting old.
    save_stored_token(
        StoredOAuthToken(
            resource=url,
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-rotated-elsewhere",
            refresh_token="rt-2",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:01Z",
        ),
        store_path,
    )
    t_fail = MagicMock()
    t_fail.connect = AsyncMock(side_effect=RuntimeError("network blip"))
    t_fail.disconnect = AsyncMock()
    with pytest.raises(RuntimeError, match="network blip"):
        await refresh_shell_oauth_if_needed(conn, lambda _h: t_fail)
    # Old transport was NOT disconnected when replacement failed to connect.
    t1.disconnect.assert_not_awaited()
    assert conn.transport is t1

    t2 = MagicMock()
    t2.connect = AsyncMock()
    t2.disconnect = AsyncMock()
    await refresh_shell_oauth_if_needed(conn, lambda _h: t2)
    t2.connect.assert_awaited_once()
    t1.disconnect.assert_awaited_once()
    assert conn.transport is t2

    # 2. Deleting stored token (`afd auth logout`) drops the live OAuth session.
    delete_stored_token(url, store_path)
    with pytest.raises(OAuthFlowError) as removed_err:
        await refresh_shell_oauth_if_needed(conn, lambda _h: t2)
    assert removed_err.value.code == "OAUTH_TOKEN_REMOVED"
    t2.disconnect.assert_awaited_once()


def test_connection_repr_url_redaction_and_safe_scope_hint() -> None:
    from afd.cli.connection import ResolvedConnectionAuth
    from afd.cli.credentials import redact_urls_in_text

    auth = ResolvedConnectionAuth(
        headers={"Authorization": "Bearer secret-auth-val"},
        used_oauth=True,
        has_refresh_token=True,
        token_fingerprint="abc123",
    )
    assert "secret-auth-val" not in repr(auth)

    conn = ConnectedTransport(
        transport=MagicMock(),
        url="https://loam.example.com/mcp",
        transport_kind="streamable-http",
        explicit_headers={"Authorization": "Bearer explicit-secret-val"},
        store_path=None,
        used_oauth=False,
        has_refresh_token=False,
        attached_token_fingerprint="abc123",
    )
    assert "explicit-secret-val" not in repr(conn)

    redacted = redact_urls_in_text(
        "Failed connecting to https://alice:superpass@host.example.com/mcp?code=xyz#access_token=fragsec now"
    )
    assert "superpass" not in redacted
    assert "code=xyz" not in redacted
    assert "fragsec" not in redacted
    assert "host.example.com/mcp" in redacted

    ipv6_redacted = redact_urls_in_text(
        "Failed at http://alice:ipv6pw@[::1]:8080/mcp?code=ipv6code#access_token=ipv6tok today"
    )
    assert "ipv6pw" not in ipv6_redacted
    assert "ipv6code" not in ipv6_redacted
    assert "ipv6tok" not in ipv6_redacted
    assert "[::1]:8080/mcp" in ipv6_redacted

    multi_hint = format_auth_failure_hint(
        "https://host.example.com/mcp?x=1",
        HttpStatusError(
            403,
            "HTTP 403",
            www_authenticate='Bearer error="insufficient_scope", scope="loam:read loam:write"',
        ),
    )
    assert multi_hint is not None
    assert "'loam:read loam:write'" in multi_hint
    assert '\\"' not in multi_hint

    unsafe_hint = format_auth_failure_hint(
        "https://host.example.com/mcp",
        HttpStatusError(
            403,
            "HTTP 403",
            www_authenticate='Bearer error="insufficient_scope", scope="$(whoami) bad\\"scope"',
        ),
    )
    assert unsafe_hint is not None
    assert "$(whoami)" not in unsafe_hint


async def test_surface_commands_propagates_oauth_401_and_403() -> None:
    from afd.cli.surface_commands import collect_surface_commands
    from afd.transports.base import ToolInfo

    discover_tool = ToolInfo(
        name="afd-discover",
        description="Discover commands",
        input_schema={"type": "object", "properties": {}},
    )
    for status in (401, 403):
        t_err = MagicMock()
        t_err.call_tool = AsyncMock(side_effect=HttpStatusError(status, f"HTTP {status}"))
        with pytest.raises(HttpStatusError) as surf_err:
            await collect_surface_commands(t_err, [discover_tool])
        assert surf_err.value.status == status


def test_batch_refreshes_on_oauth_401_and_surfaces_403_scope_hint(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from afd.cli.oauth_client import ResolvedOAuthToken

    store_path = isolated_cli.parent / "tokens.json"
    url = "https://batch.example.com/mcp"
    save_stored_token(
        StoredOAuthToken(
            resource=url,
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-1",
            refresh_token="rt-1",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        ),
        store_path,
    )

    # afd batch refreshes on transport 401 before run_batch catches the error.
    t_first = MagicMock()
    t_first.connect = AsyncMock()
    t_first.disconnect = AsyncMock()
    t_first.call_tool = AsyncMock(side_effect=HttpStatusError(401, "HTTP 401"))

    t_second = MagicMock()
    t_second.connect = AsyncMock()
    t_second.disconnect = AsyncMock()
    t_second.call_tool = AsyncMock(
        return_value={
            "success": True,
            "results": [
                {
                    "id": "cmd-0",
                    "index": 0,
                    "command": "ping",
                    "result": {"success": True, "data": {"ok": True}},
                    "durationMs": 1,
                }
            ],
            "summary": {"total": 1, "successCount": 1, "failureCount": 0, "skippedCount": 0},
            "timing": {
                "totalMs": 1,
                "averageMs": 1.0,
                "startedAt": "2026-01-01T00:00:00Z",
                "completedAt": "2026-01-01T00:00:00Z",
            },
            "confidence": 1.0,
        }
    )

    t_third = MagicMock()
    t_third.connect = AsyncMock()
    t_third.disconnect = AsyncMock()
    t_third.call_tool = AsyncMock(
        side_effect=HttpStatusError(
            403,
            "HTTP 403: Forbidden",
            www_authenticate='Bearer error="insufficient_scope", scope="batch:write"',
        )
    )
    transports = iter([t_first, t_second, t_third])

    async def fake_resolve(*_a: Any, **_kw: Any) -> ResolvedOAuthToken:
        refreshed = StoredOAuthToken(
            resource=url,
            issuer="https://auth.example.com",
            token_endpoint="https://auth.example.com/token",
            client_id="cli",
            client_auth_method="none",
            access_token="tok-2",
            refresh_token="rt-2",
            expires_at=int(time.time()) + 3600,
            updated_at="2026-11-24T00:00:00Z",
        )
        return ResolvedOAuthToken(token="tok-2", entry=refreshed, refreshed=True)

    monkeypatch.setattr("afd.cli.connection.resolve_oauth_bearer_token", fake_resolve)
    monkeypatch.setattr(cli_main_mod, "_get_transport", lambda *_a, **_kw: next(transports))

    runner = CliRunner()
    res = runner.invoke(
        cli,
        ["batch", "--server", url, '[{"command": "ping"}]'],
    )
    assert res.exit_code == 0, res.output
    t_first.call_tool.assert_awaited_once()
    t_second.call_tool.assert_awaited_once()

    res_403 = runner.invoke(
        cli,
        ["batch", "--server", url, "--format", "json", '[{"command": "admin-write"}]'],
    )
    assert res_403.exit_code != 0
    assert "batch:write" in res_403.output


def test_afd_testing_import_does_not_require_pytest() -> None:
    import subprocess

    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.modules['pytest'] = None; import afd.testing; "
            "assert callable(afd.testing.validate_command_surface)",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"


async def test_open_connected_transport_fails_immediately_on_empty_saved_state(
    isolated_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import click

    load_calls = 0
    orig_load = cli_main_mod._load_state

    def racy_load_state() -> dict[str, Any]:
        nonlocal load_calls
        load_calls += 1
        result = orig_load()
        # Simulate another terminal writing a server into state.json right after first lookup.
        isolated_cli.write_text(json.dumps({"server": "https://late-race.example.com/mcp"}))
        return result

    monkeypatch.setattr(cli_main_mod, "_load_state", racy_load_state)
    with pytest.raises(click.ClickException, match="No server connected"):
        await cli_main_mod._open_connected_transport(None)
    # state.json must be read at most once (never a second time inside _get_transport).
    assert load_calls == 1


async def test_batch_refusal_malformed_scope_quoting_unknown_outcome_and_context_list_401() -> None:
    from afd.cli.batch_stream import run_batch, unknown_outcome_batch
    from afd.cli.surface_commands import collect_surface_commands
    from afd.transports.base import ToolInfo

    # 1. Malformed scope token in 403 WWW-Authenticate must NOT crash run_batch.
    async def fail_malformed_403(_name: str, _args: dict[str, Any]) -> Any:
        raise HttpStatusError(
            403,
            "HTTP 403",
            www_authenticate='Bearer error="insufficient_scope", scope="bad\\"scope"',
        )

    malformed_res = await run_batch(
        fail_malformed_403,
        [{"command": "ping"}],
        {},
        server_url="https://batch.example.com/mcp",
    )
    assert malformed_res["success"] is False
    assert malformed_res["error"]["code"] == "HTTP_403"
    assert "https://batch.example.com/mcp" in malformed_res["error"]["suggestion"]

    # 2. Multi-scope 403 uses resolved URL and shlex.quote.
    async def fail_multi_403(_name: str, _args: dict[str, Any]) -> Any:
        raise HttpStatusError(
            403,
            "HTTP 403",
            www_authenticate='Bearer error="insufficient_scope", scope="loam:read loam:write"',
        )

    multi_res = await run_batch(
        fail_multi_403,
        [{"command": "ping"}],
        {},
        server_url="https://batch.example.com/mcp",
    )
    assert "'loam:read loam:write'" in multi_res["error"]["suggestion"]
    assert "https://batch.example.com/mcp" in multi_res["error"]["suggestion"]

    # 3. OUTCOME_UNKNOWN and stream error chunks redact URL credentials in diagnostics.
    from afd.cli.batch_stream import redact_stream_chunk

    unk = unknown_outcome_batch(
        [{"command": "ping"}],
        "2026-01-01T00:00:00Z",
        RuntimeError("lost http://user:secretpw@[::1]:8080/mcp?code=secretcode"),
    )
    assert "secretpw" not in unk["error"]["message"]
    assert "secretcode" not in unk["error"]["message"]

    redacted_chunk = redact_stream_chunk(
        {
            "type": "error",
            "error": {
                "code": "STREAM_ERR",
                "message": "upstream http://u:streamsec@[::1]:9000/mcp?token=sttok failed",
                "suggestion": "check https://u:suggsec@host.example/mcp?code=sc",
                "cause": "at https://u:causesec@host.example/mcp?access_token=ctok",
                "details": {
                    "upstream": "http://u:detsec@[::1]:9000/mcp?refresh_token=rtok",
                    "https://u:keysec@host.example/mcp?code=kcode": "failed",
                    "chain": ["https://u:listsec@host.example/mcp?client_secret=cs"],
                },
            },
        }
    )
    rendered_chunk = json.dumps(redacted_chunk)
    for secret in (
        "streamsec",
        "sttok",
        "suggsec",
        "causesec",
        "ctok",
        "detsec",
        "rtok",
        "keysec",
        "kcode",
        "listsec",
        "cs",
    ):
        assert secret not in rendered_chunk
    assert "sc" not in redacted_chunk["error"]["suggestion"].split("?")[1]

    # _rpc_error redacts URL credentials inside server-provided data.suggestion.
    from afd.cli.batch_stream import refusal
    from afd.transports.base import JsonRpcError

    rpc_refusal = refusal(
        JsonRpcError(
            -32602,
            "bad input https://u:rpcmsg@host.example/mcp?token=m1",
            data={"suggestion": "visit https://u:rpcsugg@host.example/mcp?code=s1"},
        )
    )
    assert rpc_refusal is not None
    assert "rpcmsg" not in rpc_refusal["message"]
    assert "m1" not in rpc_refusal["message"]
    assert "rpcsugg" not in rpc_refusal["suggestion"]
    assert "s1" not in rpc_refusal["suggestion"]

    # 4. Surface discovery warning redacts URL credentials.
    t_warn = MagicMock()
    t_warn.call_tool = AsyncMock(
        side_effect=RuntimeError("boom https://user:discsec@host.example.com/mcp?token=tok123")
    )
    discover_tool = ToolInfo(
        name="afd-discover",
        description="Discover",
        input_schema={"type": "object", "properties": {}},
    )
    _cmds, warnings = await collect_surface_commands(t_warn, [discover_tool])
    assert warnings and "discsec" not in warnings[0] and "tok123" not in warnings[0]

    # 5. _load_surface_commands propagates 401/403 from afd-context-list.
    t_ctx = MagicMock()
    t_ctx.list_tools = AsyncMock(
        return_value=[
            ToolInfo(
                name="afd-context-list",
                description="List contexts",
                input_schema={"type": "object", "properties": {}},
            )
        ]
    )
    t_ctx.call_tool = AsyncMock(side_effect=HttpStatusError(403, "HTTP 403"))
    with pytest.raises(HttpStatusError) as ctx_err:
        await cli_main_mod._load_surface_commands(t_ctx)
    assert ctx_err.value.status == 403


async def test_streamable_http_get_401_and_post_call_tools_list_401_do_not_replay_write() -> None:
    from types import SimpleNamespace

    from afd.transports.base import TransportError
    from afd.transports.streamable_http import StreamableHttpTransport

    transport = StreamableHttpTransport("https://api.example.com/mcp", allow_redirects=False)

    # 1. Background GET 401 must NOT turn a POST MCPError into HttpStatusError(401).
    get_401_resp = SimpleNamespace(
        status_code=401,
        headers={"www-authenticate": "Bearer"},
        request=SimpleNamespace(method="GET", content=b""),
    )

    class FakeMCPError(Exception):
        def __init__(self, code: int, message: str) -> None:
            super().__init__(message)
            self.code = code

    FakeMCPError.__name__ = "MCPError"

    async def fake_call_tool_with_bg_get_401(*_a: Any, **_kw: Any) -> Any:
        transport._record_http_auth_error(get_401_resp)
        raise FakeMCPError(-32602, "Invalid params")

    fake_session = SimpleNamespace(
        protocol_version="2025-11-25",
        session=SimpleNamespace(call_tool=fake_call_tool_with_bg_get_401),
    )
    with pytest.raises(FakeMCPError):
        await transport._call_tool_payload(fake_session, "todo-create", {})

    # 2. A 401 on follow-up tools/list AFTER tools/call already returned HTTP 200 must NOT
    #    raise retryable HttpStatusError(401) (prevents replaying an already-completed write).
    transport._session = fake_session
    list_401_resp = SimpleNamespace(
        status_code=401,
        headers={"www-authenticate": "Bearer"},
        request=SimpleNamespace(
            method="POST",
            content=b'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
        ),
    )

    async def fake_call_tool_then_list_401(*_a: Any, **_kw: Any) -> Any:
        # tools/call HTTP POST returned 200 OK on the server.
        transport._tools_call_ok_seq += 1
        # Follow-up tools/list validation POST returned 401.
        transport._record_http_auth_error(list_401_resp)
        raise HttpStatusError(401, "HTTP 401: Unauthorized")

    fake_session.session.call_tool = fake_call_tool_then_list_401
    with pytest.raises(TransportError) as err_info:
        await transport.call_tool("todo-create", {})
    assert not isinstance(err_info.value, HttpStatusError)
    assert is_unauthorized_error(err_info.value) is False

    # 3. StreamableHttpTransport.send_request("skills/list", {}) preserves HTTP 401 and 403
    #    challenges so `afd validate --surface` refreshes on 401 and surfaces 403 step-up hints.
    for status, www_auth in (
        (401, "Bearer"),
        (403, 'Bearer error="insufficient_scope", scope="skills:read"'),
    ):
        skills_resp = SimpleNamespace(
            status_code=status,
            headers={"www-authenticate": www_auth},
            request=SimpleNamespace(
                method="POST",
                content=b'{"jsonrpc":"2.0","id":3,"method":"skills/list","params":{}}',
            ),
        )

        async def fake_send_request(*_a: Any, _resp: Any = skills_resp, **_kw: Any) -> Any:
            transport._record_http_auth_error(_resp)
            raise FakeMCPError(-32603, "Server returned an error response")

        fake_session.session.send_request = fake_send_request
        with pytest.raises(HttpStatusError) as skill_err:
            await transport.send_request("skills/list", {})
        assert skill_err.value.status == status
        assert skill_err.value.www_authenticate == www_auth
