"""Serving hosts over HTTP: tokens, routes, refusals, uploads, the client and the bind guard."""

from __future__ import annotations

import json
import os
import socket
import stat
import threading
import time

import pytest
from afd import error, success
from click.testing import CliRunner

from botcore.context import ExecutionContext, current_call
from botcore.host import CommandHost, CommandPolicy
from botcore.host_client import HostClient, create_remote_cli
from botcore.host_tokens import TokenStore
from tests.windows_acl import assert_private

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from starlette.testclient import TestClient  # noqa: E402

from botcore.host_http import check_bind_address, create_host_http_app  # noqa: E402


async def who_am_i(note: str = "") -> object:
    """Say who called.

    Args:
        note: Echoed back.
    """
    actor = current_call().actor
    return success(
        {"kind": actor.kind, "id": actor.id, "onBehalfOf": actor.on_behalf_of, "note": note}
    )


async def refuse_always() -> object:
    """Always refuse."""
    return error("NOPE", "refused", suggestion="Do something else")


def make_host(tmp_path, name: str) -> CommandHost:
    host = CommandHost(name, ExecutionContext(tmp_path, profile="remote-caller"))
    host.register("who-am-i", who_am_i, CommandPolicy(("inspect",)))
    host.register("refuse-always", refuse_always, CommandPolicy(("inspect",)))
    host.docs = {"guide": "# Guide"}
    return host


async def keep_upload(route, actor, data: bytes, params: dict):
    return success({"route": route, "by": actor.id, "bytes": len(data), "params": params})


@pytest.fixture
def served(tmp_path):
    tokens = TokenStore(tmp_path / "tokens.json")
    hosts = {"lane": make_host(tmp_path, "gateway-lane"), "cell": make_host(tmp_path, "gw-cell")}
    app = create_host_http_app(hosts, tokens, uploads=keep_upload, max_upload_bytes=1024)
    _, lane = tokens.issue("lane", "service", "lane@random", "The lane")
    _, cell = tokens.issue("cell", "agent", "cell-3")
    return TestClient(app), tokens, {"lane": lane, "cell": cell}


def auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


# ── Tokens ──────────────────────────────────────────────────────────────


def test_the_store_keeps_digests_only_and_is_private(tmp_path):
    store = TokenStore(tmp_path / "tokens.json")
    record, secret = store.issue("lane", "service", "lane@random")
    text = (tmp_path / "tokens.json").read_text()
    assert secret not in text and record.id in text
    if os.name == "nt":
        assert_private(tmp_path / "tokens.json")
    else:
        assert stat.S_IMODE((tmp_path / "tokens.json").stat().st_mode) == 0o600
    assert store.verify(secret) == record
    assert store.verify("bct_wrong") is None and store.verify(None) is None


def test_a_revocation_by_another_process_takes_effect_on_the_next_call(tmp_path):
    server = TokenStore(tmp_path / "tokens.json")
    record, secret = server.issue("lane", "service", "lane@random")
    assert server.verify(secret) is not None
    time.sleep(0.01)  # A distinct modification time for the operator's write.
    assert TokenStore(tmp_path / "tokens.json").revoke(record.id).revoked_at
    assert server.verify(secret) is None
    assert TokenStore(tmp_path / "tokens.json").revoke("missing") is None


def test_a_token_needs_a_known_kind(tmp_path):
    with pytest.raises(ValueError, match="kind"):
        TokenStore(tmp_path / "t.json").issue("lane", "robot", "x")


# ── Routes ──────────────────────────────────────────────────────────────


def test_a_call_runs_as_the_token_s_actor(served):
    client, _, tokens = served
    response = client.post(
        "/lane/call",
        headers=auth(tokens["lane"]),
        json={"command": "who-am-i", "arguments": {"note": "hi"}, "onBehalfOf": "cell-3"},
    )
    assert response.status_code == 200
    assert response.json()["data"] == {
        "kind": "service",
        "id": "lane@random",
        "onBehalfOf": "cell-3",
        "note": "hi",
    }


@pytest.mark.parametrize(
    ("headers", "status", "code"),
    [({}, 401, "UNAUTHORIZED"), ({"Authorization": "Bearer bct_forged"}, 401, "UNAUTHORIZED")],
)
def test_a_call_without_a_valid_token_is_refused(served, headers, status, code):
    client, _, _ = served
    response = client.post("/lane/call", headers=headers, json={"command": "who-am-i"})
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert response.json()["error"]["suggestion"]


def test_a_token_opens_only_its_own_route(served):
    client, _, tokens = served
    response = client.post("/lane/call", headers=auth(tokens["cell"]), json={"command": "x"})
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "FORBIDDEN"
    assert "/cell" in response.json()["error"]["suggestion"]


def test_an_unknown_route_is_forbidden_and_names_no_route_without_a_token(served):
    client, _, tokens = served
    response = client.post("/owner/call", headers=auth(tokens["lane"]), json={"command": "x"})
    assert response.status_code == 403 and response.json()["error"]["code"] == "FORBIDDEN"
    anonymous = client.get("/nowhere/catalog")
    assert anonymous.status_code == 401
    assert "/lane" not in json.dumps(anonymous.json()) and "/cell" not in json.dumps(
        anonymous.json()
    )


def test_a_call_body_over_the_limit_is_refused_even_when_chunked(served):
    client, _, tokens = served

    def chunks():
        for _ in range(1100):
            yield b"x" * 1024

    response = client.post("/lane/call", headers=auth(tokens["lane"]), content=chunks())
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


def test_on_behalf_of_is_capped(served):
    client, _, tokens = served
    response = client.post(
        "/lane/call",
        headers=auth(tokens["lane"]),
        json={"command": "who-am-i", "onBehalfOf": "c" * 1000},
    )
    assert len(response.json()["data"]["onBehalfOf"]) == 200


def test_a_command_s_own_refusal_is_a_200_with_its_result(served):
    client, _, tokens = served
    response = client.post(
        "/lane/call", headers=auth(tokens["lane"]), json={"command": "refuse-always"}
    )
    assert response.status_code == 200 and response.json()["error"]["code"] == "NOPE"
    missing = client.post("/lane/call", headers=auth(tokens["lane"]), json={"command": "whoami"})
    assert missing.json()["error"]["code"] == "COMMAND_NOT_FOUND"


def test_a_body_without_a_command_is_a_validation_error(served):
    client, _, tokens = served
    response = client.post("/lane/call", headers=auth(tokens["lane"]), content=b"not json")
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_the_catalog_and_docs_are_served_behind_the_token(served):
    client, _, tokens = served
    catalog = client.get("/lane/catalog", headers=auth(tokens["lane"])).json()
    assert catalog["name"] == "gateway-lane" and catalog["profile"] == "remote-caller"
    assert {c["name"] for c in catalog["commands"]} == {"who-am-i", "refuse-always"}
    assert client.get("/lane/catalog").status_code == 401
    guide = client.get("/lane/docs/guide", headers=auth(tokens["lane"])).json()
    assert guide == {"topic": "guide", "text": "# Guide"}
    assert client.get("/lane/docs/none", headers=auth(tokens["lane"])).status_code == 404


def test_an_upload_reaches_the_handler_with_the_caller(served):
    client, _, tokens = served
    response = client.post(
        "/cell/uploads?repo=example-org/example-repo",
        headers=auth(tokens["cell"]),
        content=b"x" * 100,
    )
    assert response.json()["data"] == {
        "route": "cell",
        "by": "cell-3",
        "bytes": 100,
        "params": {"repo": "example-org/example-repo"},
    }


def test_an_upload_over_the_limit_is_refused(served):
    client, _, tokens = served
    response = client.post("/cell/uploads", headers=auth(tokens["cell"]), content=b"x" * 2048)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


def test_a_server_without_an_upload_handler_takes_no_uploads(tmp_path):
    tokens = TokenStore(tmp_path / "t.json")
    _, secret = tokens.issue("lane", "service", "lane")
    client = TestClient(create_host_http_app({"lane": make_host(tmp_path, "h")}, tokens))
    response = client.post("/lane/uploads", headers=auth(secret), content=b"x")
    assert response.status_code == 404


def test_a_route_not_named_for_uploads_is_refused_without_reaching_the_handler(tmp_path):
    tokens = TokenStore(tmp_path / "t.json")
    hosts = {"lane": make_host(tmp_path, "gw-lane"), "cell": make_host(tmp_path, "gw-cell")}
    received: list[str] = []

    async def record(route, actor, data, params):
        received.append(route)
        return success({})

    app = create_host_http_app(hosts, tokens, uploads=record, upload_routes=frozenset({"cell"}))
    _, lane = tokens.issue("lane", "service", "lane")
    _, cell = tokens.issue("cell", "agent", "cell-3")
    client = TestClient(app)

    response = client.post("/lane/uploads", headers=auth(lane), content=b"x")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert client.post("/cell/uploads", headers=auth(cell), content=b"x").json()["success"]
    assert received == ["cell"]


# ── Binding ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("address", ["127.0.0.1", "::1", "100.127.255.254", "fd7a:115c:a1e0::5"])
def test_loopback_and_tailnet_addresses_may_be_bound(address):
    check_bind_address(address)


@pytest.mark.parametrize("address", ["0.0.0.0", "::", "192.168.1.20", "8.8.8.8", "random"])
def test_wildcard_lan_public_and_names_are_refused(address):
    with pytest.raises(ValueError):
        check_bind_address(address)
    check_bind_address(address, allow_any=True)


# ── The client against a live server ────────────────────────────────────


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@pytest.fixture
def live(tmp_path):
    import uvicorn

    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app({"lane": make_host(tmp_path, "gateway-lane")}, tokens)
    _, secret = tokens.issue("lane", "service", "lane@random")
    port = free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(200):
        if server.started:
            break
        time.sleep(0.01)
    yield f"http://127.0.0.1:{port}", secret
    server.should_exit = True
    thread.join(timeout=5)


def test_the_client_calls_and_reads_the_catalog(live):
    url, secret = live
    client = HostClient(url, "lane", secret)
    assert client.call("who-am-i", {"note": "x"})["data"]["id"] == "lane@random"
    assert client.catalog()["name"] == "gateway-lane"
    refused = HostClient(url, "lane", "bct_wrong").call("who-am-i")
    assert refused["error"]["code"] == "UNAUTHORIZED"


def test_an_unreachable_server_is_its_own_error_never_an_exception():
    client = HostClient(
        f"http://127.0.0.1:{free_port()}", "lane", "bct_x", unavailable_code="GATEWAY_UNAVAILABLE"
    )
    result = client.call("who-am-i")
    assert result["success"] is False
    assert result["error"]["code"] == "GATEWAY_UNAVAILABLE"
    assert "retry" in result["error"]["suggestion"].lower()


def test_the_remote_cli_exits_by_outcome(live, monkeypatch):
    url, secret = live
    cli = create_remote_cli("gw", env_prefix="GW", unavailable_code="GATEWAY_UNAVAILABLE")
    runner = CliRunner()
    monkeypatch.setenv("GW_URL", url)
    monkeypatch.setenv("GW_ROUTE", "lane")
    monkeypatch.setenv("GW_TOKEN", secret)
    ok = runner.invoke(cli, ["call", "who-am-i", "--args", '{"note": "cli"}'])
    assert ok.exit_code == 0 and json.loads(ok.output)["data"]["note"] == "cli"
    refused = runner.invoke(cli, ["call", "refuse-always"])
    assert refused.exit_code == 1
    down = runner.invoke(cli, ["call", "who-am-i", "--url", f"http://127.0.0.1:{free_port()}"])
    assert down.exit_code == 2
    assert json.loads(down.output)["error"]["code"] == "GATEWAY_UNAVAILABLE"


def test_the_operator_cli_issues_lists_and_revokes(tmp_path):
    from botcore.cli import cli

    store = str(tmp_path / "tokens.json")
    runner = CliRunner()
    issued = runner.invoke(
        cli,
        [
            "host-token",
            "issue",
            "--store",
            store,
            "--route",
            "lane",
            "--kind",
            "service",
            "--actor",
            "lane@random",
        ],
    )
    assert issued.exit_code == 0, issued.output
    record = json.loads(issued.output)
    assert record["token"].startswith("bct_") and record["route"] == "lane"
    listed = json.loads(runner.invoke(cli, ["host-token", "list", "--store", store]).output)
    assert [row["id"] for row in listed] == [record["id"]] and "token" not in listed[0]
    revoked = runner.invoke(cli, ["host-token", "revoke", "--store", store, record["id"]])
    assert revoked.exit_code == 0 and json.loads(revoked.output)["revokedAt"]
    assert runner.invoke(cli, ["host-token", "revoke", "--store", store, "nope"]).exit_code == 1


def test_concurrent_operator_commands_lose_no_token(tmp_path):
    import subprocess
    import sys

    store = str(tmp_path / "tokens.json")
    runs = [
        subprocess.Popen(
            [
                sys.executable,
                "-m",
                "botcore",
                "host-token",
                "issue",
                "--store",
                store,
                "--route",
                "lane",
                "--kind",
                "service",
                "--actor",
                f"lane-{index}",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for index in range(6)
    ]
    try:
        outputs = [run.communicate(timeout=60) for run in runs]
    finally:
        for run in runs:
            if run.poll() is None:
                run.kill()
                run.communicate(timeout=5)
    for run, (stdout, stderr) in zip(runs, outputs, strict=True):
        assert run.returncode == 0, (
            f"exit={run.returncode}\nstdout={stdout.decode(errors='replace')}"
            f"\nstderr={stderr.decode(errors='replace')}"
        )
    issued = [json.loads(stdout) for stdout, _ in outputs]
    stored = {record.id for record in TokenStore(tmp_path / "tokens.json").list()}
    assert stored == {record["id"] for record in issued}
    leftovers = [
        p.name for p in tmp_path.iterdir() if p.name not in ("tokens.json", "tokens.json.lock")
    ]
    assert leftovers == []


def test_a_created_store_directory_is_private(tmp_path):
    TokenStore(tmp_path / "private" / "tokens.json").issue("lane", "service", "lane")
    if os.name == "nt":
        assert_private(tmp_path / "private")
    else:
        assert stat.S_IMODE((tmp_path / "private").stat().st_mode) == 0o700


def test_one_upload_at_a_time_beyond_the_limit_is_rate_limited(tmp_path):
    import asyncio

    import uvicorn

    started, release = threading.Event(), threading.Event()

    async def slow_upload(route, actor, data, params):
        started.set()
        await asyncio.to_thread(release.wait, 10)
        return success({"bytes": len(data)})

    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(
        {"cell": make_host(tmp_path, "gw-cell")},
        tokens,
        uploads=slow_upload,
        max_concurrent_uploads=1,
    )
    _, secret = tokens.issue("cell", "agent", "cell-3")
    port = free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    while not server.started:
        time.sleep(0.01)
    client = HostClient(f"http://127.0.0.1:{port}", "cell", secret)
    first: dict = {}
    worker = threading.Thread(target=lambda: first.update(client.upload(b"a")))
    worker.start()
    assert started.wait(10)
    second = client.upload(b"b")
    release.set()
    worker.join(10)
    server.should_exit = True
    thread.join(5)
    assert second["error"]["code"] == "RATE_LIMITED"
    assert first["success"] is True


_TEST_SERVER_POLL_INTERVAL = 0.01


class _Recorder:
    """Plain HTTP servers: one that redirects, one that records and one that stalls."""

    def __init__(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        self.seen: list[dict] = []
        self.redirect_status = 307
        self._release = threading.Event()
        recorder = self

        class Target(BaseHTTPRequestHandler):
            def _record(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                recorder.seen.append(dict(self.headers))
                body = b'{"success": true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):  # noqa: N802
                self._record()

            def do_GET(self):  # noqa: N802
                self._record()

            def log_message(self, *args):
                pass

        self.target = ThreadingHTTPServer(("127.0.0.1", 0), Target)
        target_url = f"http://127.0.0.1:{self.target.server_address[1]}"

        class Redirector(BaseHTTPRequestHandler):
            def _redirect(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                self.send_response(recorder.redirect_status)
                self.send_header("Location", target_url + self.path)
                self.end_headers()

            def do_POST(self):  # noqa: N802
                self._redirect()

            def do_GET(self):  # noqa: N802
                self._redirect()

            def log_message(self, *args):
                pass

        class Staller(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                recorder._release.wait(10)

            def log_message(self, *args):
                pass

        self.redirector = ThreadingHTTPServer(("127.0.0.1", 0), Redirector)
        self.staller = ThreadingHTTPServer(("127.0.0.1", 0), Staller)
        self._threads: list[threading.Thread] = []
        for server in (self.target, self.redirector, self.staller):
            thread = threading.Thread(
                target=server.serve_forever,
                kwargs={"poll_interval": _TEST_SERVER_POLL_INTERVAL},
                daemon=True,
            )
            thread.start()
            self._threads.append(thread)

    def url(self, server) -> str:
        return f"http://127.0.0.1:{server.server_address[1]}"

    def close(self) -> None:
        self._release.set()
        for server in (self.target, self.redirector, self.staller):
            server.shutdown()
            server.server_close()
        for thread in self._threads:
            thread.join(timeout=5)


def test_the_client_never_follows_a_redirect_with_its_token():
    servers = _Recorder()
    try:
        client = HostClient(servers.url(servers.redirector), "lane", "bct_secret")
        for status in (307, 302):
            servers.redirect_status = status
            for send in (
                lambda: client.call("x"),
                lambda: client.upload(b"x"),
                client.catalog,
                lambda: client.docs("guide"),
            ):
                result = send()
                assert servers.seen == []
                assert result["success"] is False
                assert result["error"]["code"] == "HOST_UNAVAILABLE"
                assert f"HTTP {status}" in result["error"]["message"]
                assert result["error"]["details"]["outcomeKnown"] is False
                assert "bct_secret" not in json.dumps(result)
    finally:
        servers.close()


def test_a_timeout_reports_an_unknown_outcome_and_a_refused_connection_a_known_one():
    servers = _Recorder()
    try:
        stalled = HostClient(servers.url(servers.staller), "lane", "bct_x", timeout=0.3).call("x")
    finally:
        servers.close()
    assert stalled["error"]["details"]["outcomeKnown"] is False
    assert "may or may not" in stalled["error"]["suggestion"]
    refused = HostClient(f"http://127.0.0.1:{free_port()}", "lane", "bct_x").call("x")
    assert refused["error"]["details"]["outcomeKnown"] is True
    assert "Nothing was sent" in refused["error"]["suggestion"]


def _serve(app):
    import uvicorn

    port = free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    while not server.started:
        time.sleep(0.01)
    return server, thread, port


def test_one_token_runs_one_upload_at_a_time(tmp_path):
    import asyncio

    started, release = threading.Event(), threading.Event()

    async def slow_upload(route, actor, data, params):
        started.set()
        await asyncio.to_thread(release.wait, 10)
        return success({"by": actor.id})

    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(
        {"cell": make_host(tmp_path, "gw-cell")},
        tokens,
        uploads=slow_upload,
        max_concurrent_uploads=4,
    )
    _, first_token = tokens.issue("cell", "agent", "cell-3")
    _, other_token = tokens.issue("cell", "agent", "cell-4")
    server, thread, port = _serve(app)
    url = f"http://127.0.0.1:{port}"
    first: dict = {}
    worker = threading.Thread(
        target=lambda: first.update(HostClient(url, "cell", first_token).upload(b"a"))
    )
    worker.start()
    assert started.wait(10)
    again = HostClient(url, "cell", first_token).upload(b"b")
    release.set()
    other = HostClient(url, "cell", other_token).upload(b"c")
    worker.join(10)
    server.should_exit = True
    thread.join(5)
    assert again["error"]["code"] == "RATE_LIMITED"
    assert first["success"] and other["success"]


def test_an_upload_body_that_dribbles_in_is_refused_and_frees_its_slot(tmp_path):
    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(
        {"cell": make_host(tmp_path, "gw-cell")},
        tokens,
        uploads=keep_upload,
        max_concurrent_uploads=1,
        upload_read_seconds=0.3,
    )
    _, secret = tokens.issue("cell", "agent", "cell-3")
    server, thread, port = _serve(app)
    with socket.create_connection(("127.0.0.1", port)) as slow:
        slow.sendall(
            f"POST /cell/uploads HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {secret}\r\n"
            "Content-Length: 1000\r\n\r\nabc".encode()
        )
        slow.settimeout(5)
        answer = ""
        while "}" not in answer:  # The headers can arrive before the body.
            chunk = slow.recv(65536).decode()
            if not chunk:
                break
            answer += chunk
    after = HostClient(f"http://127.0.0.1:{port}", "cell", secret).upload(b"ok")
    server.should_exit = True
    thread.join(5)
    assert " 408 " in answer.splitlines()[0] and "TIMEOUT" in answer
    assert after["success"] is True


# ── MCP routes & stdio proxy ────────────────────────────────────────────


def _mcp_headers(token: str | None = None, **extra: str) -> dict[str, str]:
    headers = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    headers.update(extra)
    return headers


def _mcp_post(
    client: TestClient,
    route: str,
    method: str,
    params: dict | None = None,
    *,
    token: str | None = None,
    req_id: int = 1,
    extra_headers: dict[str, str] | None = None,
):
    payload: dict = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        payload["params"] = params
    return client.post(
        f"/{route}/mcp",
        headers=_mcp_headers(token, **(extra_headers or {})),
        json=payload,
    )


def _make_route_hosts(tmp_path) -> dict[str, CommandHost]:
    lane = make_host(tmp_path, "gateway-lane")

    async def lane_only() -> object:
        """Only on lane."""
        return success({"from": "lane", "actor": current_call().actor.id})

    lane.register("lane-only", lane_only, CommandPolicy(("service",)))

    cell = make_host(tmp_path, "gw-cell")

    async def cell_only() -> object:
        """Only on cell."""
        return success({"from": "cell", "actor": current_call().actor.id})

    cell.register("cell-only", cell_only, CommandPolicy(("inspect",)))
    return {"lane": lane, "cell": cell}


def test_mcp_routes_enforce_auth_origin_size_and_tailnet_host(tmp_path):
    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(_make_route_hosts(tmp_path), tokens, max_call_bytes=512)
    lane_rec, lane_tok = tokens.issue("lane", "service", "lane@random", "The lane")
    _, cell_tok = tokens.issue("cell", "agent", "cell-3")

    with TestClient(app) as client:
        # Missing, forged and unknown-route unauthenticated requests all return 401 UNAUTHORIZED.
        for route, tok in (("lane", None), ("lane", "bct_wrong"), ("unknown", None)):
            res = _mcp_post(client, route, "tools/list", {}, token=tok)
            assert res.status_code == 401, (route, res.status_code, res.text)
            assert res.json()["error"]["code"] == "UNAUTHORIZED"

        # Wrong-route and unknown-route tokens are refused 403 FORBIDDEN.
        for route in ("lane", "unknown"):
            res = _mcp_post(client, route, "tools/list", {}, token=cell_tok)
            assert res.status_code == 403
            assert res.json()["error"]["code"] == "FORBIDDEN"

        # Browser Origin headers (including empty Origin) are refused 403 FORBIDDEN.
        for origin in ("https://evil.example", "null", ""):
            res = _mcp_post(
                client,
                "lane",
                "tools/list",
                {},
                token=lane_tok,
                extra_headers={"Origin": origin},
            )
            assert res.status_code == 403, origin
            assert res.json()["error"]["code"] == "FORBIDDEN"

        # Bodies over max_call_bytes are refused 413 PAYLOAD_TOO_LARGE.
        big = _mcp_post(
            client,
            "lane",
            "tools/call",
            {"name": "who-am-i", "arguments": {"note": "x" * 1024}},
            token=lane_tok,
        )
        assert big.status_code == 413
        assert big.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"

        # Tailnet Host headers (IPv4 and IPv6) succeed; localhost-only Host check is off.
        for host_header in ("100.64.0.1:8787", "[fd7a:115c:a1e0::5]:8787"):
            res = _mcp_post(
                client,
                "lane",
                "tools/list",
                {},
                token=lane_tok,
                extra_headers={"Host": host_header},
            )
            assert res.status_code == 200, (host_header, res.text)
            assert "result" in res.json()

        # Revoking the token takes effect immediately on the next MCP call.
        time.sleep(0.01)
        tokens.revoke(lane_rec.id)
        revoked = _mcp_post(client, "lane", "tools/list", {}, token=lane_tok)
        assert revoked.status_code == 401
        assert revoked.json()["error"]["code"] == "UNAUTHORIZED"


def test_mcp_routes_isolate_tools_and_bind_actor_from_token(tmp_path):
    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(_make_route_hosts(tmp_path), tokens)
    _, lane_tok = tokens.issue("lane", "service", "lane@random", "The lane")
    _, cell_tok = tokens.issue("cell", "agent", "cell-3")

    with TestClient(app) as client:
        lane_tools = {
            t["name"]: t
            for t in _mcp_post(client, "lane", "tools/list", {}, token=lane_tok).json()["result"][
                "tools"
            ]
        }
        cell_tools = {
            t["name"]: t
            for t in _mcp_post(client, "cell", "tools/list", {}, token=cell_tok).json()["result"][
                "tools"
            ]
        }
        assert "lane-only" in lane_tools and "cell-only" not in lane_tools
        assert "cell-only" in cell_tools and "lane-only" not in cell_tools
        assert lane_tools["lane-only"]["annotations"]["readOnlyHint"] is False
        assert cell_tools["cell-only"]["annotations"]["readOnlyHint"] is True

        # Calling a tool on /lane/mcp runs as the verified lane token's actor.
        called = _mcp_post(
            client,
            "lane",
            "tools/call",
            {"name": "who-am-i", "arguments": {"note": "from-mcp"}},
            token=lane_tok,
        )
        assert called.status_code == 200
        payload = called.json()["result"]["structuredContent"]
        assert payload["success"] is True
        assert payload["data"] == {
            "kind": "service",
            "id": "lane@random",
            "onBehalfOf": None,
            "note": "from-mcp",
        }

        # Calling a lane-only command through /cell/mcp (direct or via afd-call) is refused
        # specifically as COMMAND_NOT_FOUND (not a generic hook error).
        for tool_name, args in (
            ("lane-only", {}),
            ("afd-call", {"command": "lane-only", "input": {}}),
        ):
            res = _mcp_post(
                client,
                "cell",
                "tools/call",
                {"name": tool_name, "arguments": args},
                token=cell_tok,
            )
            assert res.status_code == 200
            result = res.json()["result"]
            assert result.get("isError") is True
            assert result["structuredContent"]["error"]["code"] == "COMMAND_NOT_FOUND"

        # Caller-sent _meta.actor and onBehalfOf cannot spoof the verified token's actor.
        spoofed = _mcp_post(
            client,
            "lane",
            "tools/call",
            {
                "name": "who-am-i",
                "arguments": {"note": "spoof"},
                "_meta": {"actor": {"kind": "human", "id": "owner"}, "onBehalfOf": "owner"},
            },
            token=lane_tok,
        )
        assert spoofed.status_code == 200
        assert spoofed.json()["result"]["structuredContent"]["data"] == {
            "kind": "service",
            "id": "lane@random",
            "onBehalfOf": None,
            "note": "spoof",
        }


def test_mcp_app_opt_out_and_uninitialized_lifespan_return_command_results(tmp_path):
    tokens = TokenStore(tmp_path / "tokens.json")
    _, lane_tok = tokens.issue("lane", "service", "lane@random")

    # Calling /mcp when the ASGI lifespan has not started returns 503 CommandResult, not 500.
    app = create_host_http_app(_make_route_hosts(tmp_path), tokens)
    unstarted = TestClient(app)
    res = _mcp_post(unstarted, "lane", "tools/list", {}, token=lane_tok)
    assert res.status_code == 503
    assert res.json()["error"]["code"] == "SERVICE_UNAVAILABLE"

    # mcp=False disables /<route>/mcp cleanly with 404 NOT_FOUND while /call keeps working.
    no_mcp = create_host_http_app(_make_route_hosts(tmp_path), tokens, mcp=False)
    with TestClient(no_mcp) as client:
        disabled = _mcp_post(client, "lane", "tools/list", {}, token=lane_tok)
        assert disabled.status_code == 404
        assert disabled.json()["error"]["code"] == "NOT_FOUND"
        ok = client.post(
            "/lane/call",
            headers=auth(lane_tok),
            json={"command": "who-am-i", "arguments": {"note": "http-only"}},
        )
        assert ok.status_code == 200 and ok.json()["data"]["note"] == "http-only"


def test_mcp_concurrent_tokens_keep_isolated_actors_on_legacy_and_modern_paths(tmp_path):
    import concurrent.futures

    from botcore.host_mcp_proxy import StdioMcpProxy

    tokens = TokenStore(tmp_path / "tokens.json")
    app = create_host_http_app(_make_route_hosts(tmp_path), tokens)
    _, tok_a = tokens.issue("lane", "service", "lane-a")
    _, tok_b = tokens.issue("lane", "agent", "lane-b")

    server, thread, port = _serve(app)
    try:
        url = f"http://127.0.0.1:{port}"
        proxy_a = StdioMcpProxy(HostClient(url, "lane", tok_a))
        proxy_b = StdioMcpProxy(HostClient(url, "lane", tok_b))

        def one_call(idx: int) -> None:
            proxy = proxy_a if idx % 2 == 0 else proxy_b
            expected_id = "lane-a" if idx % 2 == 0 else "lane-b"
            params: dict = {"name": "who-am-i", "arguments": {"note": f"n-{idx}"}}
            if idx >= 10:
                params["_meta"] = {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                }
            reply = proxy.send_rpc(
                {"jsonrpc": "2.0", "id": idx, "method": "tools/call", "params": params}
            )
            assert reply is not None and "result" in reply, reply
            data = reply["result"]["structuredContent"]["data"]
            assert data["id"] == expected_id and data["note"] == f"n-{idx}"

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(one_call, i) for i in range(20)]
            for fut in futures:
                fut.result()
    finally:
        server.should_exit = True
        thread.join(5)


def test_stdio_mcp_proxy_and_cli_round_trip_and_refusals(live):
    import io

    from botcore.host_mcp_proxy import StdioMcpProxy, check_mcp_route

    url, secret = live
    client = HostClient(url, "lane", secret, unavailable_code="GATEWAY_UNAVAILABLE")

    # check_mcp_route succeeds against a live server.
    checked = check_mcp_route(client)
    assert checked["success"] is True, checked
    assert checked["data"]["route"] == "lane"
    assert "who-am-i" in checked["data"]["tools"]

    # StdioMcpProxy forwards initialize, notification (no reply), tools/list and tools/call.
    proxy = StdioMcpProxy(client)
    stdin = io.StringIO(
        "\n".join(
            [
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": {"name": "test", "version": "1.0.0"},
                        },
                    }
                ),
                json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {"name": "who-am-i", "arguments": {"note": "stdio"}},
                    }
                ),
            ]
        )
        + "\n"
    )
    stdout = io.StringIO()
    assert proxy.serve(stdin=stdin, stdout=stdout) == 0
    replies = [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]
    assert replies[0]["id"] == 1
    by_id = {r["id"]: r for r in replies}
    assert set(by_id) == {1, 2, 3}
    assert any(t["name"] == "who-am-i" for t in by_id[2]["result"]["tools"])
    assert by_id[3]["result"]["structuredContent"]["data"] == {
        "kind": "service",
        "id": "lane@random",
        "onBehalfOf": None,
        "note": "stdio",
    }
    assert secret not in stdout.getvalue()

    # Unreachable gateway produces GATEWAY_UNAVAILABLE with suggestion, never an exception.
    down_client = HostClient(
        f"http://127.0.0.1:{free_port()}", "lane", secret, unavailable_code="GATEWAY_UNAVAILABLE"
    )
    down_proxy = StdioMcpProxy(down_client)
    down_call = down_proxy.send_rpc(
        {
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {"name": "who-am-i", "arguments": {}},
        }
    )
    assert down_call is not None and down_call["result"]["isError"] is True
    err_body = down_call["result"]["structuredContent"]["error"]
    assert err_body["code"] == "GATEWAY_UNAVAILABLE"
    assert err_body["suggestion"]
    assert secret not in json.dumps(down_call)

    down_list = down_proxy.send_rpc({"jsonrpc": "2.0", "id": 10, "method": "tools/list"})
    assert down_list is not None and down_list["error"]["code"] == -32000
    assert down_list["error"]["data"]["error"]["code"] == "GATEWAY_UNAVAILABLE"
    assert secret not in json.dumps(down_list)


def test_remote_cli_mcp_check_and_unconfigured_stdio_stub(live, tmp_path, monkeypatch):
    url, secret = live
    # CLI mcp --check and missing/unreadable config refusals.
    cli = create_remote_cli(
        "gw",
        env_prefix="GW",
        unavailable_code="GATEWAY_UNAVAILABLE",
        setup_doc="docs/operations/factory-gateway.md",
    )
    runner = CliRunner()
    for var in ("GW_URL", "GW_ROUTE", "GW_TOKEN", "GW_TOKEN_FILE"):
        monkeypatch.delenv(var, raising=False)

    missing_check = runner.invoke(cli, ["mcp", "--check"])
    assert missing_check.exit_code == 1
    missing_payload = json.loads(missing_check.output)
    assert missing_payload["error"]["code"] == "MISSING_CONFIG"
    assert "docs/operations/factory-gateway.md" in missing_payload["error"]["suggestion"]
    assert missing_payload["error"]["details"]["missing"] == [
        "GW_URL",
        "GW_ROUTE",
        "GW_TOKEN_FILE",
        "GW_TOKEN",
    ]

    # Missing config in stdio mode serves the unconfigured MCP stub (instructions + setup tool)
    # so the agent reads the refusal and suggestion instead of seeing a closed connection.
    stub_in = "\n".join(
        [
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {"protocolVersion": "2025-03-26"},
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "server/discover",
                    "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
                }
            ),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {"name": "gw-setup", "arguments": {}},
                }
            ),
        ]
    )
    missing_stdio = runner.invoke(cli, ["mcp"], input=stub_in + "\n")
    assert missing_stdio.exit_code == 0, missing_stdio.output
    stub_replies = [json.loads(line) for line in missing_stdio.stdout.splitlines() if line.strip()]
    assert [r["id"] for r in stub_replies] == [1, 2, 3, 4]
    assert "MISSING_CONFIG" in stub_replies[0]["result"]["instructions"]
    assert "docs/operations/factory-gateway.md" in stub_replies[0]["result"]["instructions"]

    import mcp.types as mcp_types

    mcp_types.InitializeResult.model_validate(stub_replies[0]["result"])
    discover_model = mcp_types.DiscoverResult.model_validate(stub_replies[1]["result"])
    assert "2026-07-28" in discover_model.supported_versions
    assert discover_model.cache_scope == "private" and discover_model.ttl_ms == 0
    assert discover_model.result_type == "complete"
    list_model = mcp_types.ListToolsResult.model_validate(stub_replies[2]["result"])
    assert list_model.tools[0].name == "gw-setup"
    assert list_model.result_type == "complete"
    call_model = mcp_types.CallToolResult.model_validate(stub_replies[3]["result"])
    assert call_model.is_error is True and call_model.result_type == "complete"
    assert stub_replies[3]["result"]["structuredContent"]["error"]["code"] == "MISSING_CONFIG"

    # Unreadable and empty token files refuse cleanly without tracebacks.
    monkeypatch.setenv("GW_URL", url)
    monkeypatch.setenv("GW_ROUTE", "lane")
    monkeypatch.setenv("GW_TOKEN_FILE", str(tmp_path / "does-not-exist.token"))
    unreadable = runner.invoke(cli, ["mcp", "--check"])
    assert unreadable.exit_code == 1
    assert json.loads(unreadable.output)["error"]["code"] == "TOKEN_UNREADABLE"

    empty_file = tmp_path / "empty.token"
    empty_file.write_text("   \n", encoding="utf-8")
    monkeypatch.setenv("GW_TOKEN_FILE", str(empty_file))
    empty_res = runner.invoke(cli, ["mcp", "--check"])
    assert empty_res.exit_code == 1
    assert json.loads(empty_res.output)["error"]["code"] == "TOKEN_UNREADABLE"

    # Non-http, credential-bearing, malformed-authority, query, fragment, and trailing ?/# URLs
    # are refused cleanly with value-free errors.
    for bad in (
        "file:///etc/passwd",
        "http://user:topsecret@127.0.0.1:8787",
        "http://user:topsecret@bad[host]:99999",
        "http://127.0.0.1:8787?x=1",
        "http://127.0.0.1:8787#frag",
        "http://127.0.0.1:8787?",
        "http://127.0.0.1:8787#",
    ):
        monkeypatch.setenv("GW_URL", bad)
        monkeypatch.setenv("GW_TOKEN", secret)
        bad_url = runner.invoke(cli, ["mcp", "--check"])
        assert bad_url.exit_code == 1, bad
        assert json.loads(bad_url.output)["error"]["code"] == "INVALID_CONFIG"
        assert "topsecret" not in bad_url.output

    monkeypatch.setenv("GW_URL", url)
    monkeypatch.setenv("GW_TOKEN", "bct_bad\nsecret_line")
    bad_tok_cfg = runner.invoke(cli, ["mcp", "--check"])
    assert bad_tok_cfg.exit_code == 1
    assert json.loads(bad_tok_cfg.output)["error"]["code"] == "INVALID_CONFIG"
    assert "secret_line" not in bad_tok_cfg.output

    # Valid TOKEN_FILE passes --check, unreachable exits 2, wrong token exits 1.
    tok_file = tmp_path / "lane.token"
    tok_file.write_text(secret + "\n", encoding="utf-8")
    monkeypatch.setenv("GW_URL", url)
    monkeypatch.delenv("GW_TOKEN", raising=False)
    monkeypatch.setenv("GW_TOKEN_FILE", str(tok_file))
    ok = runner.invoke(cli, ["mcp", "--check"])
    assert ok.exit_code == 0, ok.output
    assert json.loads(ok.output)["success"] is True
    assert secret not in ok.output

    down_cli = runner.invoke(cli, ["mcp", "--check", "--url", f"http://127.0.0.1:{free_port()}"])
    assert down_cli.exit_code == 2
    assert json.loads(down_cli.output)["error"]["code"] == "GATEWAY_UNAVAILABLE"

    bad_tok = runner.invoke(cli, ["mcp", "--check", "--token", "bct_wrong"])
    assert bad_tok.exit_code == 1
    assert json.loads(bad_tok.output)["error"]["code"] == "UNAUTHORIZED"


def test_stdio_mcp_proxy_never_follows_redirects_with_token():
    from botcore.host_mcp_proxy import StdioMcpProxy

    servers = _Recorder()
    try:
        proxy = StdioMcpProxy(
            HostClient(servers.url(servers.redirector), "lane", "bct_secret_redirect")
        )
        for status in (307, 302):
            servers.redirect_status = status
            reply = proxy.send_rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            assert servers.seen == []
            assert reply is not None
            err = reply["error"]["data"]["error"]
            assert err["code"] == "HOST_UNAVAILABLE"
            assert f"HTTP {status}" in err["message"]
            assert "bct_secret_redirect" not in json.dumps(reply)
    finally:
        servers.close()


def test_stdio_mcp_proxy_modern_discover_and_protocol_errors(live):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from botcore.host_mcp_proxy import StdioMcpProxy, check_mcp_route

    # 1. Modern MCP 2026-07-28 server/discover succeeds through the proxy against a real server.
    url, secret = live
    proxy = StdioMcpProxy(HostClient(url, "lane", secret, unavailable_code="GATEWAY_UNAVAILABLE"))
    discovered = proxy.send_rpc(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "server/discover",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                }
            },
        }
    )
    assert discovered is not None and "result" in discovered, discovered
    assert proxy.protocol_version == "2026-07-28"

    # 2. Invalid {}, empty 200, HTTP 400 JSON-RPC pass-through, and IncompleteRead edge cases.
    mode = {"kind": "empty_obj"}

    class EdgeHandler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(length)
            kind = mode["kind"]
            if kind == "empty_obj":
                body = b"{}"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif kind == "empty_200":
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
            elif kind == "rpc_400":
                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 99,
                        "error": {"code": -32602, "message": "Invalid params"},
                    }
                ).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif kind == "truncated_400":
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "200")
                self.end_headers()
                self.wfile.write(b'{"partial":')

        def log_message(self, *args):
            pass

    edge_server = ThreadingHTTPServer(("127.0.0.1", 0), EdgeHandler)
    edge_thread = threading.Thread(
        target=edge_server.serve_forever,
        kwargs={"poll_interval": _TEST_SERVER_POLL_INTERVAL},
        daemon=True,
    )
    edge_thread.start()
    try:
        edge_url = f"http://127.0.0.1:{edge_server.server_address[1]}"
        edge_client = HostClient(
            edge_url, "lane", "bct_edge", unavailable_code="GATEWAY_UNAVAILABLE"
        )
        edge_proxy = StdioMcpProxy(edge_client)

        mode["kind"] = "empty_obj"
        bad_check = check_mcp_route(edge_client)
        assert bad_check["success"] is False
        assert bad_check["error"]["code"] == "GATEWAY_UNAVAILABLE"

        mode["kind"] = "empty_200"
        empty_reply = edge_proxy.send_rpc({"jsonrpc": "2.0", "id": 5, "method": "tools/list"})
        assert empty_reply is not None and empty_reply["error"]["code"] == -32000
        assert empty_reply["error"]["data"]["error"]["code"] == "GATEWAY_UNAVAILABLE"

        mode["kind"] = "rpc_400"
        rpc_400 = edge_proxy.send_rpc({"jsonrpc": "2.0", "id": 7, "method": "tools/list"})
        assert rpc_400 == {
            "jsonrpc": "2.0",
            "id": 7,
            "error": {"code": -32602, "message": "Invalid params"},
        }

        mode["kind"] = "truncated_400"
        trunc = edge_proxy.send_rpc({"jsonrpc": "2.0", "id": 8, "method": "tools/list"})
        assert trunc is not None and trunc["error"]["code"] == -32000
        assert trunc["error"]["data"]["error"]["code"] == "GATEWAY_UNAVAILABLE"
    finally:
        edge_server.shutdown()
        edge_server.server_close()
        edge_thread.join(timeout=5)


def test_stdio_mcp_proxy_sse_bounds_reset_and_concurrency(tmp_path):
    import http.client
    import io
    import urllib.error

    from botcore import host_client as hc_mod
    from botcore import host_mcp_proxy as proxy_mod
    from botcore.host_mcp_proxy import (
        MAX_RESPONSE_BYTES,
        StdioMcpProxy,
        _parse_mcp_body,
        _read_bounded,
        _ResponseTooLarge,
    )

    # 3. Multiline SSE with server notification selects the matching reply and rejects non-dicts.
    sse = (
        b'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
        b'event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":42,"result":{"ok":true}}\n\n'
    )
    assert _parse_mcp_body(sse, "text/event-stream", 42) == {
        "jsonrpc": "2.0",
        "id": 42,
        "result": {"ok": True},
    }
    with pytest.raises(ValueError):
        _parse_mcp_body(b"data: [1, 2, 3]\n\n", "text/event-stream", 42)

    # 4. Bounded read rejects payloads over MAX_RESPONSE_BYTES.
    with pytest.raises(_ResponseTooLarge):
        _read_bounded(io.BytesIO(b"x" * 10), limit=5)
    assert MAX_RESPONSE_BYTES == 16 * 1024 * 1024

    # 5. URLError wrapping ConnectionResetError reports outcomeKnown=False in both clients.
    class _ResetOpener:
        def open(self, *_args, **_kwargs):
            raise urllib.error.URLError(ConnectionResetError("reset by peer"))

    orig_hc_opener = hc_mod._OPENER
    orig_proxy_opener = proxy_mod._OPENER
    hc_mod._OPENER = _ResetOpener()  # type: ignore[assignment]
    proxy_mod._OPENER = _ResetOpener()  # type: ignore[assignment]
    try:
        reset_http = HostClient("http://127.0.0.1:8787", "lane", "bct_x").call("who-am-i")
        assert reset_http["error"]["details"]["outcomeKnown"] is False
        reset_mcp = StdioMcpProxy(HostClient("http://127.0.0.1:8787", "lane", "bct_x")).send_rpc(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "who-am-i"}}
        )
        assert reset_mcp is not None
        assert reset_mcp["result"]["structuredContent"]["error"]["details"]["outcomeKnown"] is False
    finally:
        hc_mod._OPENER = orig_hc_opener
        proxy_mod._OPENER = orig_proxy_opener

    # 6. Concurrent stdio dispatch: a fast request finishes while a slow tools/call waits.
    slow_started = threading.Event()
    slow_release = threading.Event()

    async def slow_cmd() -> object:
        import asyncio

        slow_started.set()
        await asyncio.to_thread(slow_release.wait, 10)
        return success({"done": "slow"})

    tokens = TokenStore(tmp_path / "conc_tokens.json")
    host = make_host(tmp_path, "gw-conc")
    host.register("slow-cmd", slow_cmd, CommandPolicy(("inspect",)))
    app = create_host_http_app({"lane": host}, tokens)
    _, conc_tok = tokens.issue("lane", "service", "lane@conc")
    server, thread, port = _serve(app)
    try:
        conc_proxy = StdioMcpProxy(HostClient(f"http://127.0.0.1:{port}", "lane", conc_tok))
        replies: list[dict] = []
        fast_done = threading.Event()

        class _LiveStdout(io.StringIO):
            def write(self, s: str) -> int:
                for part in s.splitlines():
                    if part.strip():
                        msg = json.loads(part)
                        replies.append(msg)
                        if msg.get("id") == 2:
                            fast_done.set()
                            slow_release.set()
                return super().write(s)

        stdin = io.StringIO(
            "\n".join(
                [
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/call",
                            "params": {"name": "slow-cmd", "arguments": {}},
                        }
                    ),
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "tools/call",
                            "params": {"name": "who-am-i", "arguments": {"note": "fast"}},
                        }
                    ),
                ]
            )
            + "\n"
        )
        assert conc_proxy.serve(stdin=stdin, stdout=_LiveStdout()) == 0
        assert fast_done.is_set()
        assert replies[0]["id"] == 2
        assert replies[1]["id"] == 1
        assert http.client.IncompleteRead is not None
    finally:
        slow_release.set()
        server.should_exit = True
        thread.join(5)


def test_stdio_mcp_proxy_envelope_validation_modern_refusal_and_control_pool(tmp_path):
    import io
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import mcp.types as mcp_types

    from botcore.host_mcp_proxy import (
        MAX_CONCURRENT_REQUESTS,
        StdioMcpProxy,
        _parse_mcp_body,
        check_mcp_route,
    )

    # 1. Reply validator rejects error=None and both result+error; normalizes HTTP 200 -32700 id.
    for bad in (
        b'{"jsonrpc":"2.0","id":1,"error":null}',
        b'{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"both"}}',
    ):
        with pytest.raises(ValueError):
            _parse_mcp_body(bad, "application/json", 1)

    parse_err_200 = b'{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}'
    assert _parse_mcp_body(parse_err_200, "application/json", 77) == {
        "jsonrpc": "2.0",
        "id": 77,
        "error": {"code": -32700, "message": "Parse error"},
    }

    # 2. check_mcp_route refuses error=null without AttributeError and refuses tools lacking
    #    inputSchema.
    scenario = {"kind": "error_null"}

    class CheckEdgeHandler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            if scenario["kind"] == "error_null":
                body = json.dumps({"jsonrpc": "2.0", "id": req["id"], "error": None}).encode()
            elif req.get("method") == "initialize":
                body = json.dumps(
                    {"jsonrpc": "2.0", "id": req["id"], "result": {"protocolVersion": "2025-03-26"}}
                ).encode()
            elif req.get("method") == "notifications/initialized":
                self.send_response(202)
                self.end_headers()
                return
            elif scenario["kind"] == "dual_400":
                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {"ok": True},
                        "error": {"code": -32602, "message": "ambiguous"},
                    }
                ).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            else:
                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {"tools": [{"name": "no-schema"}]},
                    }
                ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    edge = ThreadingHTTPServer(("127.0.0.1", 0), CheckEdgeHandler)
    edge_t = threading.Thread(
        target=edge.serve_forever,
        kwargs={"poll_interval": _TEST_SERVER_POLL_INTERVAL},
        daemon=True,
    )
    edge_t.start()
    try:
        edge_client = HostClient(
            f"http://127.0.0.1:{edge.server_address[1]}",
            "lane",
            "bct_check",
            unavailable_code="GATEWAY_UNAVAILABLE",
        )
        assert check_mcp_route(edge_client)["success"] is False
        scenario["kind"] = "missing_schema"
        missing_schema = check_mcp_route(edge_client)
        assert missing_schema["success"] is False
        assert missing_schema["error"]["code"] == "GATEWAY_UNAVAILABLE"
        scenario["kind"] = "dual_400"
        dual_reply = StdioMcpProxy(edge_client).send_rpc(
            {"jsonrpc": "2.0", "id": 12, "method": "tools/list", "params": {}}
        )
        assert dual_reply is not None and dual_reply["error"]["code"] == -32000
        assert dual_reply["error"]["data"]["error"]["code"] == "GATEWAY_UNAVAILABLE"
    finally:
        edge.shutdown()
        edge.server_close()
        edge_t.join(timeout=5)

    # 3. Modern 2026-07-28 tools/call refusal on unreachable gateway emits resultType='complete'.
    down = StdioMcpProxy(
        HostClient(
            f"http://127.0.0.1:{free_port()}",
            "lane",
            "bct_down",
            unavailable_code="GATEWAY_UNAVAILABLE",
        )
    )
    modern_refusal = down.send_rpc(
        {
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "who-am-i",
                "arguments": {},
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                },
            },
        }
    )
    assert modern_refusal is not None
    call_res = mcp_types.CallToolResult.model_validate(modern_refusal["result"])
    assert call_res.is_error is True and call_res.result_type == "complete"

    # 4. Control pool stays free even when all MAX_CONCURRENT_REQUESTS call workers are blocked.
    release = threading.Event()
    started_count = 0
    started_lock = threading.Lock()
    all_blocked = threading.Event()

    async def block_call() -> object:
        import asyncio

        nonlocal started_count
        with started_lock:
            started_count += 1
            if started_count == MAX_CONCURRENT_REQUESTS:
                all_blocked.set()
        await asyncio.to_thread(release.wait, 10)
        return success({"ok": True})

    tokens = TokenStore(tmp_path / "pool_tokens.json")
    host = make_host(tmp_path, "gw-pool")
    host.register("block-call", block_call, CommandPolicy(("inspect",)))
    app = create_host_http_app({"lane": host}, tokens)
    _, pool_tok = tokens.issue("lane", "service", "lane@pool")
    server, thread, port = _serve(app)
    try:
        pool_proxy = StdioMcpProxy(HostClient(f"http://127.0.0.1:{port}", "lane", pool_tok))
        ctrl_done = threading.Event()
        ctrl_reply: dict = {}

        class _CtrlStdout(io.StringIO):
            def write(self, s: str) -> int:
                for part in s.splitlines():
                    if part.strip():
                        msg = json.loads(part)
                        if msg.get("id") == 999:
                            ctrl_reply.update(msg)
                            ctrl_done.set()
                return super().write(s)

        def _feed_lines():
            for i in range(MAX_CONCURRENT_REQUESTS):
                yield (
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": i + 1,
                            "method": "tools/call",
                            "params": {"name": "block-call", "arguments": {}},
                        }
                    )
                    + "\n"
                )
            assert all_blocked.wait(5), "all call workers did not enter block-call"
            yield (
                json.dumps({"jsonrpc": "2.0", "id": 999, "method": "tools/list", "params": {}})
                + "\n"
            )
            assert ctrl_done.wait(3), "tools/list did not finish while call workers were blocked"
            assert not release.is_set()
            release.set()

        assert pool_proxy.serve(stdin=_feed_lines(), stdout=_CtrlStdout()) == 0
        assert any(t["name"] == "block-call" for t in ctrl_reply["result"]["tools"])
    finally:
        release.set()
        server.should_exit = True
        thread.join(5)


def test_a_command_reads_the_call_s_verified_token(tmp_path):
    """A host that issues scoped tokens reads the scope of the token behind the call (#4365)."""
    from botcore.host_http import current_token

    async def scope_of() -> object:
        """Say the call's token scope."""
        record = current_token()
        return success({"scope": record.scope if record is not None else None})

    host = CommandHost("gw-cell", ExecutionContext(tmp_path, profile="remote-caller"))
    host.register("scope-of", scope_of, CommandPolicy(("inspect",)))
    tokens = TokenStore(tmp_path / "tokens.json")
    client = TestClient(create_host_http_app({"cell": host}, tokens))
    _, scoped = tokens.issue("cell", "agent", "cell:b@h", scope={"branch": "b"})
    _, plain = tokens.issue("cell", "agent", "cell@h")
    answer = client.post("/cell/call", headers=auth(scoped), json={"command": "scope-of"})
    assert answer.json()["data"] == {"scope": {"branch": "b"}}
    answer = client.post("/cell/call", headers=auth(plain), json={"command": "scope-of"})
    assert answer.json()["data"] == {"scope": None}
    assert current_token() is None  # Nothing outlives the call.


def test_resolve_remote_client_default_route_token_fallback_and_overrides(
    live, tmp_path, monkeypatch
):
    """Non-owner routes fall back to ~/.config/<name>/<route>.token when inline/file env vars
    are unset; explicit overrides win and bad default files fail closed (#5237)."""
    import os

    from botcore.host_client import resolve_remote_client

    url, secret = live
    home = tmp_path / "home"
    cfg_dir = home / ".config" / "gw"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "lane.token").write_text(f"{secret}\n", encoding="utf-8")
    (cfg_dir / "session.token").write_text("   \n", encoding="utf-8")
    (cfg_dir / "dirroute.token").mkdir()
    (cfg_dir / "badchars.token").write_text("bct_bad\nsecret_line\n", encoding="utf-8")
    if os.name != "nt":
        (cfg_dir / "dangling.token").symlink_to(tmp_path / "nonexistent-target.token")

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for var in ("GW_URL", "GW_ROUTE", "GW_TOKEN", "GW_TOKEN_FILE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("GW_URL", url)
    monkeypatch.setenv("GW_ROUTE", "lane")

    # 1. Default route token resolves and authenticates against the served host.
    resolved = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(resolved, HostClient)
    assert resolved.route == "lane" and resolved.token == secret
    call_res = resolved.call("who-am-i", {"note": "default-file"})
    assert call_res["success"] is True and call_res["data"]["note"] == "default-file"

    # 2. Explicit inline/file overrides win over defaults; missing explicit file fails closed.
    monkeypatch.setenv("GW_TOKEN", "bct_inline_override")
    inline_res = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(inline_res, HostClient) and inline_res.token == "bct_inline_override"
    monkeypatch.delenv("GW_TOKEN", raising=False)

    explicit_file = tmp_path / "explicit.token"
    explicit_file.write_text("bct_explicit_file\n", encoding="utf-8")
    monkeypatch.setenv("GW_TOKEN_FILE", str(explicit_file))
    file_res = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(file_res, HostClient) and file_res.token == "bct_explicit_file"

    monkeypatch.setenv("GW_TOKEN_FILE", str(tmp_path / "missing.token"))
    missing_explicit = resolve_remote_client(
        "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
    )
    assert isinstance(missing_explicit, dict)
    assert missing_explicit["error"]["code"] == "TOKEN_UNREADABLE"
    monkeypatch.delenv("GW_TOKEN_FILE", raising=False)

    # 3. Missing default -> MISSING_CONFIG; empty, non-regular, dangling, or unsafe -> fail closed.
    monkeypatch.setenv("GW_ROUTE", "foreman")
    missing_default = resolve_remote_client(
        "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
    )
    assert (
        isinstance(missing_default, dict) and missing_default["error"]["code"] == "MISSING_CONFIG"
    )

    monkeypatch.setenv("GW_ROUTE", "session")
    empty_res = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(empty_res, dict) and empty_res["error"]["code"] == "TOKEN_UNREADABLE"
    assert "~/.config/gw/session.token" in empty_res["error"]["message"]
    assert str(home) not in empty_res["error"]["message"]

    monkeypatch.setenv("GW_ROUTE", "dirroute")
    dir_res = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(dir_res, dict) and dir_res["error"]["code"] == "TOKEN_UNREADABLE"
    assert "not a regular file" in dir_res["error"]["message"]

    if os.name != "nt":
        monkeypatch.setenv("GW_ROUTE", "dangling")
        dangling_res = resolve_remote_client(
            "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
        )
        assert isinstance(dangling_res, dict)
        assert dangling_res["error"]["code"] == "TOKEN_UNREADABLE"

    monkeypatch.setenv("GW_ROUTE", "badchars")
    bad_chars_res = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(bad_chars_res, dict) and bad_chars_res["error"]["code"] == "INVALID_CONFIG"
    assert "secret_line" not in json.dumps(bad_chars_res)


def test_resolve_remote_client_owner_exclusion_and_route_validation(tmp_path, monkeypatch):
    """Owner routes never touch disk, and invalid/control-char routes fail before lookup (#5237)."""
    import os

    from botcore.host_client import resolve_remote_client

    home = tmp_path / "home"
    cfg_dir = home / ".config" / "gw"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "owner.token").write_text("bct_owner_disk_must_not_load\n", encoding="utf-8")
    explicit_file = tmp_path / "explicit.token"
    explicit_file.write_text("bct_explicit_owner\n", encoding="utf-8")

    url = "http://127.0.0.1:8787"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for var in ("GW_URL", "GW_ROUTE", "GW_TOKEN", "GW_TOKEN_FILE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("GW_URL", url)

    lstat_calls: list[object] = []
    real_lstat = os.lstat

    def spy_lstat(path, *args, **kwargs):
        lstat_calls.append(path)
        return real_lstat(path, *args, **kwargs)

    # 1. Owner route (any case) never touches disk; explicit file still works.
    with monkeypatch.context() as owner_patch:
        owner_patch.setattr(os, "lstat", spy_lstat)
        for owner_route in ("owner", "OWNER", "Owner"):
            owner_patch.setenv("GW_ROUTE", owner_route)
            owner_res = resolve_remote_client(
                "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
            )
            assert isinstance(owner_res, dict), owner_route
            assert owner_res["error"]["code"] == "MISSING_CONFIG", owner_route
            assert "bct_owner_disk_must_not_load" not in json.dumps(owner_res)
    assert lstat_calls == []

    monkeypatch.setenv("GW_ROUTE", "owner")
    monkeypatch.setenv("GW_TOKEN_FILE", str(explicit_file))
    owner_explicit = resolve_remote_client(
        "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
    )
    assert isinstance(owner_explicit, HostClient)
    assert owner_explicit.route == "owner" and owner_explicit.token == "bct_explicit_owner"
    monkeypatch.delenv("GW_TOKEN_FILE", raising=False)

    # 2. Traversal, whitespace (incl. NBSP), and control-char routes fail INVALID_CONFIG.
    with monkeypatch.context() as bad_patch:
        bad_patch.setattr(os, "lstat", spy_lstat)
        for bad_route in ("../lane", "..\\lane", "a/b", ".", "..", "lane\u00a0x", "lane\x00"):
            bad_res = resolve_remote_client(
                "gw", "GW", "GATEWAY_UNAVAILABLE", None, url, bad_route, None
            )
            assert isinstance(bad_res, dict), repr(bad_route)
            assert bad_res["error"]["code"] == "INVALID_CONFIG", repr(bad_route)
    assert lstat_calls == []


def test_resolve_remote_client_uses_platform_native_home(tmp_path, monkeypatch):
    """Default token lookup uses platform-native Path.home() and degrades cleanly when home is
    unresolvable (#5237)."""
    import os
    from pathlib import Path

    from botcore.host_client import resolve_remote_client

    home = tmp_path / "home"
    cfg_dir = home / ".config" / "gw"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "lane.token").write_text("bct_lane_from_fixture\n", encoding="utf-8")

    for var in ("GW_URL", "GW_ROUTE", "GW_TOKEN", "GW_TOKEN_FILE"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("GW_URL", "http://127.0.0.1:8787")
    monkeypatch.setenv("GW_ROUTE", "lane")

    # Resolves from the active platform-native home directory.
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    from_home = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(from_home, HostClient) and from_home.token == "bct_lane_from_fixture"

    # On POSIX, USERPROFILE alone is not treated as HOME (matches Node os.homedir()).
    if os.name != "nt":
        with monkeypatch.context() as posix_patch:
            posix_patch.delenv("HOME", raising=False)
            posix_patch.setenv("USERPROFILE", str(home))
            posix_res = resolve_remote_client(
                "gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None
            )
            assert not (
                isinstance(posix_res, HostClient) and posix_res.token == "bct_lane_from_fixture"
            )

    # Unresolvable home degrades cleanly to MISSING_CONFIG without crashing.
    monkeypatch.delenv("HOME", raising=False)
    monkeypatch.delenv("USERPROFILE", raising=False)
    monkeypatch.setattr(
        Path,
        "home",
        classmethod(lambda cls: (_ for _ in ()).throw(RuntimeError("no home"))),
    )
    no_home = resolve_remote_client("gw", "GW", "GATEWAY_UNAVAILABLE", None, None, None, None)
    assert isinstance(no_home, dict) and no_home["error"]["code"] == "MISSING_CONFIG"
