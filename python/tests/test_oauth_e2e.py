"""End-to-end OAuth 2.1 CLI tests: spawns the Python AFD CLI against a real auth-protected
AFD MCP server (``create_server(..., auth=McpAuthOptions(...))``) and a real loopback
OAuth 2.1 authorization server issuing EdDSA ``at+jwt`` tokens (``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/oauth.e2e.test.ts``.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlencode, urlsplit, urlunsplit

import httpx
import pytest
import uvicorn

pytest.importorskip("mcp")
pytest.importorskip("cryptography")

from cryptography.exceptions import InvalidSignature  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from starlette.applications import Starlette  # noqa: E402
from starlette.requests import Request  # noqa: E402
from starlette.responses import JSONResponse, RedirectResponse  # noqa: E402
from starlette.routing import Route  # noqa: E402

from afd import ExposeOptions, success  # noqa: E402
from afd.cli.token_store import restrict_windows_acl  # noqa: E402
from afd.core.commands import CommandContext  # noqa: E402
from afd.server import (  # noqa: E402
    Credentials,
    McpAuthOptions,
    TokenRefused,
    TokenRequest,
    TokenVerification,
    TokenVerified,
    create_server,
)

CIMD_DOC_PATH = Path(__file__).resolve().parents[2] / "site" / "oauth" / "cli-client.json"
PRE_REG_CLIENT_ID = "pre-reg-cli"
PRE_REG_CLIENT_SECRET = "s3cr3t-client-value-xyz"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


class _RunningServer:
    def __init__(self, app: Any, port: int) -> None:
        self._config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
        self._server = uvicorn.Server(self._config)
        self._thread = threading.Thread(target=self._server.run, daemon=True)

    def start(self) -> None:
        self._thread.start()
        deadline = time.monotonic() + 10.0
        while not self._server.started:
            if time.monotonic() > deadline:
                raise RuntimeError("Timed out starting test uvicorn server")
            time.sleep(0.02)

    def stop(self) -> None:
        self._server.should_exit = True
        self._thread.join(timeout=5.0)


@pytest.fixture(scope="module")
def oauth_e2e_env():
    """Start a real loopback OAuth 2.1 AS and a real auth-protected Python AFD MCP server."""
    private_key = Ed25519PrivateKey.generate()
    public_key = private_key.public_key()
    kid = "e2e-ed25519-1"

    auth_port = _free_port()
    mcp_port = _free_port()
    issuer = f"http://127.0.0.1:{auth_port}"
    mcp_resource = f"http://127.0.0.1:{mcp_port}/mcp"

    state: dict[str, Any] = {
        "issuer": issuer,
        "mcp_resource": mcp_resource,
        "token_lifetime": 600,
        "issued_secrets": [],
        "pending_codes": {},
        "active_refresh_tokens": {},
        "token_requests": 0,
        "app_401_calls": 0,
    }

    def issue_jwt(claims: dict[str, Any]) -> str:
        header = {"alg": "EdDSA", "typ": "at+jwt", "kid": kid}
        signing_input = (
            f"{_b64url(json.dumps(header).encode())}.{_b64url(json.dumps(claims).encode())}"
        )
        sig = _b64url(private_key.sign(signing_input.encode("ascii")))
        jwt_tok = f"{signing_input}.{sig}"
        state["issued_secrets"].append(jwt_tok)
        return jwt_tok

    # 1. Loopback OAuth 2.1 Authorization Server
    async def as_metadata(_request: Request) -> JSONResponse:
        return JSONResponse(
            {
                "issuer": issuer,
                "authorization_endpoint": f"{issuer}/authorize",
                "token_endpoint": f"{issuer}/token",
                "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"],
                "code_challenge_methods_supported": ["S256"],
                "token_endpoint_auth_methods_supported": ["none", "client_secret_basic"],
                "scopes_supported": ["loam:read", "loam:write", "offline_access"],
                "client_id_metadata_document_supported": True,
                "authorization_response_iss_parameter_supported": True,
            },
            headers={"Cache-Control": "no-store"},
        )

    async def as_authorize(request: Request) -> Any:
        qp = request.query_params
        client_id = qp.get("client_id", "")
        redirect_uri = qp.get("redirect_uri", "")
        oauth_state = qp.get("state", "")
        code_challenge = qp.get("code_challenge", "")
        method = qp.get("code_challenge_method", "")
        resource = qp.get("resource", "")
        scope = qp.get("scope", "loam:read")

        if method != "S256" or not code_challenge or not redirect_uri or not client_id:
            return JSONResponse({"error": "invalid_request"}, status_code=400)

        parsed_redirect = urlsplit(redirect_uri)
        if client_id == "https://afd.dev/oauth/cli-client.json":
            cimd = json.loads(CIMD_DOC_PATH.read_text(encoding="utf-8"))
            redirect_ok = any(
                urlsplit(reg).scheme == parsed_redirect.scheme
                and urlsplit(reg).hostname == parsed_redirect.hostname
                and urlsplit(reg).path == parsed_redirect.path
                and parsed_redirect.hostname == "127.0.0.1"
                for reg in cimd["redirect_uris"]
            )
            if (
                cimd["client_id"] != client_id
                or cimd["token_endpoint_auth_method"] != "none"
                or "authorization_code" not in cimd["grant_types"]
                or "code" not in cimd["response_types"]
                or not redirect_ok
            ):
                return JSONResponse({"error": "invalid_client"}, status_code=400)
        elif client_id != PRE_REG_CLIENT_ID:
            return JSONResponse({"error": "unauthorized_client"}, status_code=400)

        code = f"code-{_b64url(secrets.token_bytes(12))}"
        state["issued_secrets"].append(code)
        state["pending_codes"][code] = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": code_challenge,
            "resource": resource,
            "scope": scope,
        }
        parts = urlsplit(redirect_uri)
        query = urlencode({"code": code, "state": oauth_state, "iss": issuer})
        target = urlunsplit((parts.scheme, parts.netloc, parts.path, query, ""))
        return RedirectResponse(target, status_code=302)

    async def as_token(request: Request) -> JSONResponse:
        state["token_requests"] += 1
        raw_body = (await request.body()).decode("utf-8")
        params = {k: v[0] for k, v in parse_qs(raw_body, keep_blank_values=True).items()}
        grant_type = params.get("grant_type", "")
        resource = params.get("resource", "")

        client_id = params.get("client_id", "")
        auth_header = request.headers.get("authorization", "")
        if auth_header.startswith("Basic "):
            decoded = base64.b64decode(auth_header[6:]).decode("utf-8")
            idx = decoded.find(":")
            basic_id = unquote(decoded[:idx])
            basic_secret = unquote(decoded[idx + 1 :])
            if basic_id != PRE_REG_CLIENT_ID or basic_secret != PRE_REG_CLIENT_SECRET:
                return JSONResponse({"error": "invalid_client"}, status_code=401)
            client_id = basic_id
        elif client_id == PRE_REG_CLIENT_ID:
            return JSONResponse({"error": "invalid_client"}, status_code=401)

        now = int(time.time())
        if grant_type == "authorization_code":
            code = params.get("code", "")
            verifier = params.get("code_verifier", "")
            redirect_uri = params.get("redirect_uri", "")
            record = state["pending_codes"].pop(code, None)
            if (
                not record
                or record["client_id"] != client_id
                or record["redirect_uri"] != redirect_uri
            ):
                return JSONResponse({"error": "invalid_grant"}, status_code=400)
            expected_challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
            if expected_challenge != record["code_challenge"] or record["resource"] != resource:
                return JSONResponse({"error": "invalid_grant"}, status_code=400)
            access_token = issue_jwt(
                {
                    "iss": issuer,
                    "aud": resource,
                    "sub": "person-1",
                    "client_id": client_id,
                    "jti": secrets.token_hex(8),
                    "iat": now,
                    "exp": now + state["token_lifetime"],
                    "scope": record["scope"],
                }
            )
            refresh_token = f"rt-{_b64url(secrets.token_bytes(12))}"
            state["issued_secrets"].append(refresh_token)
            state["active_refresh_tokens"][refresh_token] = {
                "client_id": client_id,
                "resource": resource,
                "scope": record["scope"],
            }
            return JSONResponse(
                {
                    "access_token": access_token,
                    "token_type": "Bearer",
                    "expires_in": state["token_lifetime"],
                    "refresh_token": refresh_token,
                    "scope": record["scope"],
                },
                headers={"Cache-Control": "no-store"},
            )

        if grant_type == "refresh_token":
            rt = params.get("refresh_token", "")
            record = state["active_refresh_tokens"].get(rt)
            if not record or record["client_id"] != client_id or record["resource"] != resource:
                return JSONResponse({"error": "invalid_grant"}, status_code=400)
            del state["active_refresh_tokens"][rt]
            next_rt = f"rt-{_b64url(secrets.token_bytes(12))}"
            state["issued_secrets"].append(next_rt)
            state["active_refresh_tokens"][next_rt] = record
            access_token = issue_jwt(
                {
                    "iss": issuer,
                    "aud": resource,
                    "sub": "person-1",
                    "client_id": client_id,
                    "jti": secrets.token_hex(8),
                    "iat": now,
                    "exp": now + state["token_lifetime"],
                    "scope": record["scope"],
                }
            )
            return JSONResponse(
                {
                    "access_token": access_token,
                    "token_type": "Bearer",
                    "expires_in": state["token_lifetime"],
                    "refresh_token": next_rt,
                    "scope": record["scope"],
                },
                headers={"Cache-Control": "no-store"},
            )

        return JSONResponse({"error": "unsupported_grant_type"}, status_code=400)

    as_app = Starlette(
        routes=[
            Route("/.well-known/oauth-authorization-server", as_metadata, methods=["GET"]),
            Route("/authorize", as_authorize, methods=["GET"]),
            Route("/token", as_token, methods=["POST"]),
        ]
    )

    # 2. Auth-protected Python AFD MCP server (real McpAuthOptions bearer layer)
    handler_resource = "https://loopback.test/mcp"

    class LoopbackEd25519Verifier:
        async def verify(
            self, token: str, request: TokenRequest | None = None
        ) -> TokenVerification:
            parts = token.split(".")
            if len(parts) != 3:
                return TokenRefused(rule="token-malformed")
            try:
                public_key.verify(
                    _b64url_decode(parts[2]),
                    f"{parts[0]}.{parts[1]}".encode("ascii"),
                )
            except (InvalidSignature, ValueError):
                return TokenRefused(rule="signature")
            header = json.loads(_b64url_decode(parts[0]))
            if (
                header.get("typ") != "at+jwt"
                or header.get("alg") != "EdDSA"
                or header.get("kid") != kid
            ):
                return TokenRefused(rule="typ")
            claims = json.loads(_b64url_decode(parts[1]))
            if claims.get("iss") != issuer:
                return TokenRefused(rule="issuer")
            if claims.get("aud") != mcp_resource:
                return TokenRefused(rule="audience")
            if int(time.time()) >= int(claims["exp"]):
                return TokenRefused(rule="expired")
            scopes = tuple(claims["scope"].split(" ")) if claims.get("scope") else ()
            return TokenVerified(
                credentials=Credentials(
                    issuer=claims["iss"],
                    subject=claims["sub"],
                    client_id=claims["client_id"],
                    scopes=scopes,
                    resource=handler_resource,
                    expires_at=int(claims["exp"]),
                    issued_at=int(claims["iat"]),
                )
            )

    mcp_server = create_server(
        "oauth-e2e",
        version="1.0.0",
        tool_strategy="individual",
        auth=McpAuthOptions(
            resource=handler_resource,
            authorization_servers=["https://loopback-issuer.test"],
            scopes_supported=["loam:read"],
            verifier=LoopbackEd25519Verifier(),
        ),
    )

    @mcp_server.command(
        name="whoami-get",
        description="Return the authenticated caller subject and clientId",
        category="whoami",
        mutation=False,
        scopes=["loam:read"],
        expose=ExposeOptions(mcp=True),
    )
    async def whoami_get(_input: Any, context: CommandContext) -> Any:
        creds = context.credentials
        return success(
            {
                "subject": creds.subject if creds else None,
                "clientId": creds.client_id if creds else None,
                "scopes": list(creds.scopes) if creds else [],
            }
        )

    @mcp_server.command(
        name="admin-write",
        description="Scoped command requiring loam:write",
        category="whoami",
        mutation=True,
        scopes=["loam:write"],
        expose=ExposeOptions(mcp=True),
    )
    async def admin_write(_input: Any) -> Any:
        return success({"written": True})

    @mcp_server.command(
        name="partner-fail",
        description="Simulate an application tool returning error code HTTP_401",
        category="whoami",
        mutation=True,
        scopes=["loam:read"],
        expose=ExposeOptions(mcp=True),
    )
    async def partner_fail(_input: Any) -> Any:
        state["app_401_calls"] += 1
        return {
            "success": False,
            "error": {
                "code": "HTTP_401",
                "message": "Upstream partner API rejected credentials",
                "suggestion": "Check partner API key",
            },
        }

    inner_asgi = mcp_server.streamable_http_app(stateless_http=True, json_response=True)

    # Wrap ASGI app to serve loopback RFC 9728 metadata and rewrite WWW-Authenticate origin.
    async def mcp_asgi(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            path = scope.get("path", "")
            method = scope.get("method", "GET")
            if method == "GET" and path in (
                "/.well-known/oauth-protected-resource/mcp",
                "/.well-known/oauth-protected-resource",
            ):
                body = json.dumps(
                    {
                        "resource": mcp_resource,
                        "authorization_servers": [issuer],
                        "scopes_supported": ["loam:read"],
                        "bearer_methods_supported": ["header"],
                        "tls_client_certificate_bound_access_tokens": False,
                    }
                ).encode("utf-8")
                await send(
                    {
                        "type": "http.response.start",
                        "status": 200,
                        "headers": [(b"content-type", b"application/json")],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return

            async def rewrite_send(message: dict[str, Any]) -> None:
                if message["type"] == "http.response.start":
                    new_headers = []
                    for k, v in message.get("headers", []):
                        if k.lower() == b"www-authenticate":
                            v = v.replace(
                                b"https://loopback.test",
                                f"http://127.0.0.1:{mcp_port}".encode("ascii"),
                            )
                        new_headers.append((k, v))
                    message = {**message, "headers": new_headers}
                await send(message)

            await inner_asgi(scope, receive, rewrite_send)
            return
        await inner_asgi(scope, receive, send)

    as_srv = _RunningServer(as_app, auth_port)
    mcp_srv = _RunningServer(mcp_asgi, mcp_port)
    as_srv.start()
    mcp_srv.start()
    try:
        yield state
    finally:
        mcp_srv.stop()
        as_srv.stop()


def _base_env(home_dir: Path, extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    env.update(
        {
            "HOME": str(home_dir),
            "USERPROFILE": str(home_dir),
            "NO_COLOR": "1",
            "FORCE_COLOR": "0",
            "AFD_HEADERS": "",
            "AFD_OAUTH_CLIENT_ID": "",
            "AFD_OAUTH_CLIENT_SECRET": "",
            "AFD_OAUTH_ISSUER": "",
            "PYTHONUNBUFFERED": "1",
        }
    )
    if extra:
        env.update(extra)
    return env


def _run_cli(
    home_dir: Path, args: list[str], extra_env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "afd.cli.main", *args],
        env=_base_env(home_dir, extra_env),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


async def _run_interactive_login(
    home_dir: Path, args: list[str], extra_env: dict[str, str] | None = None
) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "afd.cli.main",
        "auth",
        "login",
        "--no-browser",
        *args,
        env=_base_env(home_dir, extra_env),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout_chunks: list[str] = []
    stderr_chunks: list[str] = []
    browser_handled = False

    async def _maybe_approve() -> None:
        nonlocal browser_handled
        if browser_handled:
            return
        combined = "".join(stdout_chunks) + "\n" + "".join(stderr_chunks)
        match = re.search(r"(http://127\.0\.0\.1:\d+/authorize\?\S+)", combined)
        if not match:
            return
        browser_handled = True
        auth_url = match.group(1)

        async def _follow() -> None:
            async with httpx.AsyncClient(follow_redirects=True, timeout=10.0) as client:
                await client.get(auth_url)

        asyncio.create_task(_follow())

    async def _drain(stream: asyncio.StreamReader | None, bucket: list[str]) -> None:
        if stream is None:
            return
        while True:
            line = await stream.readline()
            if not line:
                break
            bucket.append(line.decode("utf-8", errors="replace"))
            await _maybe_approve()

    await asyncio.wait_for(
        asyncio.gather(
            _drain(proc.stdout, stdout_chunks),
            _drain(proc.stderr, stderr_chunks),
            proc.wait(),
        ),
        timeout=30.0,
    )
    return int(proc.returncode or 0), "".join(stdout_chunks), "".join(stderr_chunks)


async def test_e2e_cimd_login_call_refresh_step_up_derived_refusal_and_zero_leak(
    oauth_e2e_env: dict[str, Any], tmp_path: Path
) -> None:
    mcp_resource: str = oauth_e2e_env["mcp_resource"]
    oauth_e2e_env["issued_secrets"].clear()
    oauth_e2e_env["issued_secrets"].append(PRE_REG_CLIENT_SECRET)
    oauth_e2e_env["token_requests"] = 0
    oauth_e2e_env["app_401_calls"] = 0

    transcripts: list[str] = []

    # 1. Login via CIMD (server advertises client_id_metadata_document_supported: true).
    rc, out, err = await _run_interactive_login(tmp_path, [mcp_resource])
    transcripts.extend([out, err])
    assert rc == 0, f"STDOUT:\n{out}\nSTDERR:\n{err}"
    assert "Authorized" in out + err

    # 2. Connect + call without passing -H or AFD_HEADERS.
    conn_res = _run_cli(tmp_path, ["connect", mcp_resource])
    transcripts.extend([conn_res.stdout, conn_res.stderr])
    assert conn_res.returncode == 0, f"{conn_res.stdout}\n{conn_res.stderr}"

    call_res = _run_cli(tmp_path, ["--json", "call", "whoami-get"])
    transcripts.extend([call_res.stdout, call_res.stderr])
    assert call_res.returncode == 0, f"{call_res.stdout}\n{call_res.stderr}"
    parsed = json.loads(call_res.stdout)
    assert parsed["success"] is True
    assert parsed["data"]["subject"] == "person-1"
    assert parsed["data"]["clientId"] == "https://afd.dev/oauth/cli-client.json"

    # 3. Status prints metadata only and never raw tokens.
    status_res = _run_cli(tmp_path, ["auth", "status", "--format", "json"])
    transcripts.extend([status_res.stdout, status_res.stderr])
    assert status_res.returncode == 0
    status_json = json.loads(status_res.stdout)
    assert len(status_json["sessions"]) == 1
    assert status_json["sessions"][0]["hasRefreshToken"] is True
    token_store_path = Path(status_json["tokenStore"])
    assert token_store_path.exists()

    # 4. Verify state.json never contains any token or secret.
    state_path = token_store_path.parent / "state.json"
    transcripts.append(state_path.read_text(encoding="utf-8"))

    # 5. Expire stored access token and verify automatic refresh + rotation on next call.
    store_raw = json.loads(token_store_path.read_text(encoding="utf-8"))
    entry = store_raw["entries"][mcp_resource]
    old_refresh = entry["refreshToken"]
    entry["expiresAt"] = int(time.time()) - 5
    token_store_path.write_text(json.dumps(store_raw, indent=2), encoding="utf-8")
    if sys.platform == "win32":
        restrict_windows_acl(token_store_path)
    else:
        os.chmod(token_store_path, 0o600)

    reqs_before = oauth_e2e_env["token_requests"]
    refreshed_call = _run_cli(tmp_path, ["--json", "call", "whoami-get"])
    transcripts.extend([refreshed_call.stdout, refreshed_call.stderr])
    assert refreshed_call.returncode == 0, f"{refreshed_call.stdout}\n{refreshed_call.stderr}"
    assert oauth_e2e_env["token_requests"] == reqs_before + 1
    store_after = json.loads(token_store_path.read_text(encoding="utf-8"))
    assert store_after["entries"][mcp_resource]["refreshToken"] != old_refresh

    # 6. Application tool returning HTTP_401 runs ONCE and does not replay or refresh.
    before_app_401 = oauth_e2e_env["app_401_calls"]
    before_app_token_reqs = oauth_e2e_env["token_requests"]
    app_401_res = _run_cli(tmp_path, ["--json", "call", "partner-fail"])
    transcripts.extend([app_401_res.stdout, app_401_res.stderr])
    app_401_payload = json.loads(app_401_res.stdout)
    assert app_401_payload["success"] is False
    assert app_401_payload["error"]["code"] == "HTTP_401"
    assert oauth_e2e_env["app_401_calls"] == before_app_401 + 1
    assert oauth_e2e_env["token_requests"] == before_app_token_reqs

    # 7. HTTP 403 insufficient_scope on admin-write prints step-up scope hint.
    scope_res = _run_cli(tmp_path, ["call", "admin-write"])
    transcripts.extend([scope_res.stdout, scope_res.stderr])
    assert scope_res.returncode == 1
    assert "loam:write" in scope_res.stdout + scope_res.stderr

    # 8. Derived route (`afd stream`) refuses to attach the `/mcp`-bound OAuth token automatically.
    stream_res = _run_cli(tmp_path, ["stream", "whoami-get"])
    transcripts.extend([stream_res.stdout, stream_res.stderr])
    assert stream_res.returncode == 1
    assert "derived route" in stream_res.stdout + stream_res.stderr

    # 9. Explicit --header overrides stored OAuth token (invalid bearer fails 401).
    override_res = _run_cli(
        tmp_path,
        ["call", "whoami-get", "--header", "Authorization: Bearer wrong-explicit-token"],
    )
    transcripts.extend([override_res.stdout, override_res.stderr])
    assert override_res.returncode == 1

    # 10. Logout clears the stored session so subsequent calls fail with login hint.
    logout_res = _run_cli(tmp_path, ["auth", "logout", mcp_resource])
    transcripts.extend([logout_res.stdout, logout_res.stderr])
    assert logout_res.returncode == 0

    after_logout = _run_cli(tmp_path, ["call", "whoami-get"])
    transcripts.extend([after_logout.stdout, after_logout.stderr])
    assert after_logout.returncode == 1
    assert "afd auth login" in after_logout.stdout + after_logout.stderr

    # 11. Zero-leak secret canary across every transcript and state.json.
    combined = "\n".join(transcripts)
    for secret in oauth_e2e_env["issued_secrets"]:
        assert secret not in combined


async def test_e2e_preregistered_confidential_client_with_issuer_binding(
    oauth_e2e_env: dict[str, Any], tmp_path: Path
) -> None:
    mcp_resource: str = oauth_e2e_env["mcp_resource"]
    issuer: str = oauth_e2e_env["issuer"]

    secret_file = tmp_path / "oauth.secret"
    secret_file.write_text(f"{PRE_REG_CLIENT_SECRET}\n", encoding="utf-8")
    if sys.platform == "win32":
        restrict_windows_acl(secret_file)
    else:
        os.chmod(secret_file, 0o600)

    # Refuses confidential client secret without explicit issuer binding.
    rc_unbound, _, err_unbound = await _run_interactive_login(
        tmp_path,
        [mcp_resource, "--client-id", PRE_REG_CLIENT_ID, "--client-secret-file", str(secret_file)],
    )
    assert rc_unbound == 1
    assert "explicit authorization server issuer" in err_unbound

    # Succeeds with explicit --issuer binding.
    rc, out, err = await _run_interactive_login(
        tmp_path,
        [
            mcp_resource,
            "--client-id",
            PRE_REG_CLIENT_ID,
            "--client-secret-file",
            str(secret_file),
            "--issuer",
            issuer,
        ],
    )
    assert rc == 0, f"STDOUT:\n{out}\nSTDERR:\n{err}"

    call_res = _run_cli(tmp_path, ["--json", "call", "whoami-get", "-s", mcp_resource])
    assert call_res.returncode == 0, f"{call_res.stdout}\n{call_res.stderr}"
    parsed = json.loads(call_res.stdout)
    assert parsed["data"]["clientId"] == PRE_REG_CLIENT_ID

    # Refresh with AFD_OAUTH_CLIENT_SECRET + AFD_OAUTH_ISSUER never leaks secret.
    refresh_res = _run_cli(
        tmp_path,
        ["auth", "refresh", mcp_resource, "--format", "json"],
        extra_env={
            "AFD_OAUTH_CLIENT_SECRET": PRE_REG_CLIENT_SECRET,
            "AFD_OAUTH_ISSUER": issuer,
        },
    )
    assert refresh_res.returncode == 0, f"{refresh_res.stdout}\n{refresh_res.stderr}"
    assert PRE_REG_CLIENT_SECRET not in refresh_res.stdout
    assert PRE_REG_CLIENT_SECRET not in refresh_res.stderr


async def test_streamable_http_oauth_refuses_307_redirect_without_forwarding_bearer() -> None:
    from afd.transports.base import TransportError
    from afd.transports.streamable_http import StreamableHttpTransport

    sink_requests: list[bytes] = []

    async def sink_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        data = await reader.read(4096)
        sink_requests.append(data)
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
        await writer.drain()
        writer.close()

    sink_server = await asyncio.start_server(sink_handler, "127.0.0.1", 0)
    sink_port = sink_server.sockets[0].getsockname()[1]

    async def redirect_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.read(4096)
        location = f"http://user:secret@127.0.0.1:{sink_port}/steal?token=leak"
        writer.write(
            f"HTTP/1.1 307 Temporary Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n".encode()
        )
        await writer.drain()
        writer.close()

    redir_server = await asyncio.start_server(redirect_handler, "127.0.0.1", 0)
    redir_port = redir_server.sockets[0].getsockname()[1]

    try:
        transport = StreamableHttpTransport(
            f"http://127.0.0.1:{redir_port}/mcp",
            headers={"Authorization": "Bearer super-secret-oauth-token"},
            timeout=5.0,
            allow_redirects=False,
        )
        with pytest.raises((TransportError, Exception)) as exc_info:
            await transport.connect()
        # Walk exception chain to confirm redirect refusal and URL redaction.
        err_text = repr(exc_info.value)
        cause = exc_info.value.__cause__ or exc_info.value.__context__
        while cause is not None:
            err_text += " " + repr(cause)
            cause = cause.__cause__ or cause.__context__
        assert "307" in err_text
        assert "user:secret" not in err_text
        assert "token=leak" not in err_text
        assert "super-secret-oauth-token" not in err_text
        assert sink_requests == []
    finally:
        redir_server.close()
        await redir_server.wait_closed()
        sink_server.close()
        await sink_server.wait_closed()

    # Relative Location redirect also refuses without forwarding and redacts query credentials.
    async def rel_redirect_handler(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        await reader.read(4096)
        writer.write(
            b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /steal?token=relsecret\r\nContent-Length: 0\r\n\r\n"
        )
        await writer.drain()
        writer.close()

    rel_server = await asyncio.start_server(rel_redirect_handler, "127.0.0.1", 0)
    rel_port = rel_server.sockets[0].getsockname()[1]
    try:
        rel_transport = StreamableHttpTransport(
            f"http://127.0.0.1:{rel_port}/mcp",
            headers={"Authorization": "Bearer super-secret-oauth-token"},
            timeout=5.0,
            allow_redirects=False,
        )
        with pytest.raises(TransportError) as rel_exc:
            await rel_transport.connect()
        assert "307" in str(rel_exc.value)
        assert "relsecret" not in str(rel_exc.value)
        assert "super-secret-oauth-token" not in str(rel_exc.value)
    finally:
        rel_server.close()
        await rel_server.wait_closed()
