"""G3 event-driven gateway wakes, late-merge claim release, and lane/foreman wiring (#3471)."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.server
import json
import logging
import os
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import REPO_ROOT
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from pydantic import ValidationError

from botcore_factory import wake as lane_wake
from botcore_factory.gateway import GatewayConfig, records, service_merge
from botcore_factory.gateway.claims import RELEASE, claim_body
from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable, fake_world
from botcore_factory.gateway.github_app import GitHubApp
from botcore_factory.gateway.harness import _CONFIG_KEYS as CONFIG_KEYS
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.state import GatewayState
from botcore_factory.gateway.wake import (
    CONFIG_FILE,
    EVENT_HEADER,
    KIND,
    SIGNATURE_HEADER,
    GatewayWake,
    _default_post,
    read_webhook_config,
)
from botcore_factory.lane import step
from botcore_factory.real_github import GhGitHub
from botcore_factory.world import WorldError

OWNER_REPLIES_CONSUMER = "lane-owner-replies"

FIXTURES = REPO_ROOT / "docs/features/active/factory-gateway/scenarios/fixtures"
REPO = "example-org/example-repo"
REPO_B = "example-org/other-repo"
SECRET = "gateway-wake-test-secret-0123456789"
WEBHOOK_URL = "https://t3.example.test/webhooks/foreman?token=secret-url-token"


class Clock:
    def __init__(self, start: datetime | None = None) -> None:
        self.at = start or datetime(2030, 2, 3, 10, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.at

    def advance(self, seconds: float) -> None:
        self.at += timedelta(seconds=seconds)


def _write_webhook_json(data_dir: Path, payload: dict[str, Any], *, mode: int = 0o600) -> Path:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / CONFIG_FILE
    path.write_text(json.dumps(payload), encoding="utf-8")
    if os.name != "nt":
        os.chmod(path, mode)
    return path


def _make_gateway(
    tmp_path: Path,
    *,
    wake_enabled: bool = True,
    coalesce_seconds: float = 30.0,
    route: str = "lane",
    repositories: list[str] | None = None,
    world_overrides: dict[str, Any] | None = None,
) -> tuple[Gateway, FakeGitHub, Path, Clock, Path]:
    fixture = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    cfg_data = {
        k: v
        for k, v in fixture.items()
        if k in CONFIG_KEYS and not (k == "journal" and isinstance(v, list))
    }
    if repositories is not None:
        cfg_data["repositories"] = repositories
    cfg_data["wake"] = {
        "enabled": wake_enabled,
        "coalesceSeconds": coalesce_seconds,
        "pollSeconds": 30,
    }
    config = GatewayConfig(**cfg_data)
    world = fake_world(fixture, REPO)
    if world_overrides:
        world.update(world_overrides)
    github_file = tmp_path / "github.json"
    github_file.write_text(json.dumps(world), encoding="utf-8")
    clock = Clock()
    data_dir = tmp_path / "data"
    state = GatewayState(data_dir)
    github = FakeGitHub(github_file, bot=config.bot)
    gw = Gateway(github, config, state, route, clock=clock)
    return gw, github, data_dir, clock, github_file


def _add_owner_comment(
    github: FakeGitHub, comment_id: int, issue: int, at: str, owner: str
) -> None:
    comments = github._data.setdefault("issueComments", [])
    comments.append(
        {
            "id": comment_id,
            "target": f"issue#{issue}",
            "by": owner,
            "at": at,
        }
    )


def _independent_hmac(secret: str, raw_body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()


# ── Build 2: Coalesced T3 Code wakes ────────────────────────────────────


def test_gateway_wake_coalesces_burst_signs_body_and_does_not_starve(tmp_path):
    """#3471: fifteen owner comments arriving within coalesceSeconds produce one HMAC-signed
    wake post, flush at firstSeenAt + coalesceSeconds without starvation, keep delivered cursors
    private from gateway-wait, and reject empty wake.kinds."""
    fixture = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    bad_cfg = {
        k: v
        for k, v in fixture.items()
        if k in CONFIG_KEYS and not (k == "journal" and isinstance(v, list))
    }
    bad_cfg["wake"] = {"enabled": True, "kinds": []}
    with pytest.raises(ValidationError):
        GatewayConfig(**bad_cfg)

    gw, github, data_dir, clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=True,
        coalesce_seconds=30.0,
        world_overrides={"pullRequests": [], "issueComments": [], "issueEvents": []},
    )
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET})
    posts: list[tuple[str, bytes, dict[str, str], float]] = []

    def poster(url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        posts.append((url, body, headers, timeout))
        return 200

    wake = GatewayWake(gw, data_dir, poster=poster)

    # Burst: 10 owner comments at t=0, then 5 more at t=15s inside the 30s coalesce window.
    for i in range(1, 11):
        _add_owner_comment(github, 1000 + i, 101, "2030-02-03T10:00:00Z", gw.config.owner)
    assert wake.tick() == []
    assert posts == []
    assert wake.summary()["pending"] == 10

    clock.advance(15)
    for i in range(11, 16):
        _add_owner_comment(github, 1000 + i, 101, "2030-02-03T10:00:15Z", gw.config.owner)
    assert wake.tick() == []
    assert posts == []  # Still inside firstSeenAt + 30s.
    assert wake.summary()["pending"] == 15

    # Advance 15s (t=30s from firstSeenAt, though last arrival was 15s ago -> no starvation).
    clock.advance(15)
    lines = wake.tick()
    assert len(posts) == 1
    assert any("15 event(s)" in line for line in lines)

    url, raw_body, headers, _timeout = posts[0]
    assert url == WEBHOOK_URL
    assert headers[EVENT_HEADER] == KIND
    # Verify HMAC-SHA256 independently without calling production sign_body().
    assert headers[SIGNATURE_HEADER] == _independent_hmac(SECRET, raw_body)
    payload = json.loads(raw_body.decode("utf-8"))
    assert payload["kind"] == KIND
    assert payload["repository"] == REPO
    assert payload["coalesced"] is True
    assert payload["count"] == 15
    assert payload["kinds"] == ["owner-commented"]
    assert all(ev["sharedAccount"] is True for ev in payload["events"])
    assert payload["eventId"].startswith("gw-wake-")

    # Delivered cursor stays private inside wake state, not gateway-wait's delivered map.
    assert "gateway-wake" not in gw.state.get("delivered", {})
    assert len(gw.state.get("wake", {}).get("deliveredByRepo", {}).get(REPO, [])) == 15

    # Neither URL nor secret leaks to state.json or summary().
    state_text = (data_dir / "state.json").read_text(encoding="utf-8")
    summary_text = json.dumps(wake.summary())
    assert SECRET not in state_text and WEBHOOK_URL not in state_text
    assert SECRET not in summary_text and WEBHOOK_URL not in summary_text

    # Re-running tick after delivery produces zero duplicate posts.
    clock.advance(60)
    assert wake.tick() == []
    assert len(posts) == 1

    # Event arriving mid-post is preserved in a fresh coalesce window.
    _add_owner_comment(github, 2001, 101, "2030-02-03T10:01:30Z", gw.config.owner)
    assert wake.tick() == []
    clock.advance(30)

    def mid_post_poster(url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        posts.append((url, body, headers, timeout))
        wake._buffer(
            REPO,
            [
                {
                    "id": "owner-commented:101:2002",
                    "kind": "owner-commented",
                    "target": "issue#101",
                    "at": "2030-02-03T10:02:00Z",
                    "sharedAccount": True,
                }
            ],
        )
        return 200

    wake._post = mid_post_poster
    wake.tick()
    assert len(posts) == 2
    assert wake.summary()["pending"] == 1  # Event 2002 survived into a new window.
    clock.advance(30)
    wake._post = poster
    wake.tick()
    assert len(posts) == 3
    last_payload = json.loads(posts[-1][1].decode("utf-8"))
    assert [e["id"] for e in last_payload["events"]] == ["owner-commented:101:2002"]


def test_gateway_wake_multi_repo_cursors_do_not_suppress_same_pr_number(tmp_path):
    """#3471: delivered wake cursors are repository-scoped so pr-merged:45 in repo A never
    suppresses pr-merged:45 in repo B."""
    gw, github, data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=True,
        coalesce_seconds=0.0,
        repositories=[REPO, REPO_B],
        world_overrides={"pullRequests": [], "issueComments": [], "issueEvents": []},
    )
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET})

    # Allow FakeGitHub to serve both repositories with the same merged PR #45.
    merged_45 = [
        {
            "number": 45,
            "state": "merged",
            "mergedAt": "2030-02-03T10:00:00Z",
            "branch": "feat/shared",
            "head": "a" * 40,
            "closes": [],
        }
    ]
    github._check = lambda _repo: {  # type: ignore[method-assign]
        "pullRequests": merged_45,
        "issueComments": [],
        "issueEvents": [],
        "issues": [],
    }
    posted_repos: list[str] = []

    def poster(_url: str, body: bytes, _headers: dict[str, str], _timeout: float) -> int:
        posted_repos.append(json.loads(body.decode("utf-8"))["repository"])
        return 200

    wake = GatewayWake(gw, data_dir, poster=poster)
    wake.tick()
    assert posted_repos == [REPO, REPO_B]


def test_gateway_wake_retries_with_backoff_and_keeps_replay_key_immutable(tmp_path):
    """#3471: failed posts back off exponentially and preserve the exact persisted inflight
    eventId even when newer events arrive during retry backoff."""
    gw, github, data_dir, clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=True,
        coalesce_seconds=0.0,
        world_overrides={"pullRequests": [], "issueComments": [], "issueEvents": []},
    )
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET})
    _add_owner_comment(github, 3001, 101, "2030-02-03T10:00:00Z", gw.config.owner)

    statuses: list[int | Exception] = [502, RuntimeError("connection reset"), 200, 200]
    sent: list[dict[str, Any]] = []

    def flaky_poster(_url: str, body: bytes, _headers: dict[str, str], _timeout: float) -> int:
        sent.append(json.loads(body.decode("utf-8")))
        outcome = statuses.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    wake = GatewayWake(gw, data_dir, poster=flaky_poster)
    first = wake.tick()
    assert any("HTTP 502" in line for line in first)
    assert wake.summary()["failing"] == [REPO]

    # A new owner comment arrives DURING retry backoff: must queue separately, not mutate inflight.
    _add_owner_comment(github, 3002, 101, "2030-02-03T10:00:10Z", gw.config.owner)
    clock.advance(29)
    assert wake.tick() == []
    assert len(sent) == 1

    # At 30s -> retry fails with RuntimeError -> exact same eventId and 1-event batch!
    clock.advance(1)
    second = wake.tick()
    assert any("RuntimeError" in line for line in second)
    assert len(sent) == 2
    assert sent[1]["eventId"] == sent[0]["eventId"]
    assert sent[1]["count"] == 1

    # At +60s -> third attempt succeeds with the exact same eventId!
    clock.advance(59)
    assert wake.tick() == []
    clock.advance(1)
    third = wake.tick()
    assert any("wake posted" in line for line in third)
    assert len(sent) == 3
    assert len({s["eventId"] for s in sent}) == 1
    assert wake.summary()["failing"] == []
    # Next tick delivers the separately queued event 3002.
    wake.tick()
    assert len(sent) == 4
    assert [e["id"] for e in sent[3]["events"]] == ["owner-commented:3002"]
    assert sent[3]["eventId"] != sent[0]["eventId"]
    assert wake.summary()["pending"] == 0


def test_gateway_wake_flushes_due_batch_during_github_outage(tmp_path):
    """#3471: a GitHub read failure during discovery must not suppress flushing an already-due
    buffered batch (such as a stall or owner reply observed right before GitHub went down)."""
    gw, github, data_dir, clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=True,
        coalesce_seconds=30.0,
        world_overrides={"pullRequests": [], "issueComments": [], "issueEvents": []},
    )
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET})
    _add_owner_comment(github, 4001, 101, "2030-02-03T10:00:00Z", gw.config.owner)
    posts: list[bytes] = []
    wake = GatewayWake(gw, data_dir, poster=lambda _u, b, _h, _t: posts.append(b) or 200)

    assert wake.tick() == []
    assert wake.summary()["pending"] == 1

    # GitHub goes down before the coalesce window closes.
    def fail_feed(_repo: str) -> list[dict[str, Any]]:
        raise GitHubUnavailable("503 outage", sent=False)

    github.comment_feed = fail_feed  # type: ignore[method-assign]
    clock.advance(30)
    lines = wake.tick()
    assert any("wake poll failed" in line for line in lines)
    assert len(posts) == 1
    assert json.loads(posts[0].decode("utf-8"))["count"] == 1
    assert wake.summary()["pending"] == 0


def test_gateway_wake_default_post_keeps_url_token_out_of_info_logs(caplog):
    """#3471: _default_post reuses HttpWebhook so INFO logs never record a token-bearing URL."""
    received: list[bytes] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            received.append(self.rfile.read(length))
            self.send_response(200)
            self.end_headers()

        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

    server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        token = "super-secret-webhook-token-98765"
        url = f"http://127.0.0.1:{server.server_port}/hook?token={token}"
        with caplog.at_level(logging.INFO):
            code = _default_post(url, b'{"ok":true}', {"Content-Type": "application/json"}, 5.0)
        assert code == 200
        assert received == [b'{"ok":true}']
        assert token not in caplog.text
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits, symlinks, and FIFOs")
def test_webhook_config_refuses_symlinks_fifos_and_group_or_world_readable_files(tmp_path):
    """#3471: webhook.json refuses symlinks, FIFOs (without blocking), and group/other
    permissions without leaking secrets."""
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    assert "not in the gateway data directory" in str(read_webhook_config(data_dir))

    # Group/other readable refused.
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET}, mode=0o644)
    problem = read_webhook_config(data_dir)
    assert isinstance(problem, str) and "chmod 600" in problem
    assert SECRET not in problem and WEBHOOK_URL not in problem

    # Symlink refused.
    real_target = tmp_path / "outside.json"
    real_target.write_text(json.dumps({"url": WEBHOOK_URL, "secret": SECRET}), encoding="utf-8")
    os.chmod(real_target, 0o600)
    (data_dir / CONFIG_FILE).unlink()
    (data_dir / CONFIG_FILE).symlink_to(real_target)
    sym_problem = read_webhook_config(data_dir)
    assert isinstance(sym_problem, str) and "symlink" in sym_problem

    # FIFO refused promptly via O_NONBLOCK without hanging.
    (data_dir / CONFIG_FILE).unlink()
    os.mkfifo(data_dir / CONFIG_FILE, 0o600)
    fifo_out: list[Any] = []
    worker = threading.Thread(
        target=lambda: fifo_out.append(read_webhook_config(data_dir)), daemon=True
    )
    worker.start()
    worker.join(timeout=1.0)
    assert not worker.is_alive(), "read_webhook_config blocked opening a FIFO"
    fifo_problem = fifo_out[0]
    assert isinstance(fifo_problem, str) and "regular file" in fifo_problem

    # Regular 0600 file loads and redacts repr.
    (data_dir / CONFIG_FILE).unlink()
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET}, mode=0o600)
    cfg = read_webhook_config(data_dir)
    assert not isinstance(cfg, str)
    assert SECRET not in repr(cfg) and WEBHOOK_URL not in repr(cfg)


def test_gateway_server_lifespan_survives_errors_exposes_status_and_waits_on_shutdown(tmp_path):
    """#3471: wake_lifespan catches OSError with redacted diagnostics, surfaces wake summary in
    gateway-status without secrets, and waits for an in-flight tick on shutdown."""
    pytest.importorskip("starlette")
    from starlette.testclient import TestClient

    from botcore_factory.gateway.server import build_gateway_app, token_store

    fixture = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    cfg_data = {
        k: v
        for k, v in fixture.items()
        if k in CONFIG_KEYS and not (k == "journal" and isinstance(v, list))
    }
    cfg_data["wake"] = {"enabled": True, "coalesceSeconds": 0, "pollSeconds": 0.03}
    config = GatewayConfig(**cfg_data)
    github_file = tmp_path / "github.json"
    world = fake_world(fixture, REPO)
    world["pullRequests"] = []
    world["issueEvents"] = []
    world["issueComments"] = [
        {"id": 9001, "target": "issue#101", "by": config.owner, "at": "2030-02-03T10:00:00Z"}
    ]
    github_file.write_text(json.dumps(world), encoding="utf-8")
    data_dir = tmp_path / "data"
    _write_webhook_json(data_dir, {"url": WEBHOOK_URL, "secret": SECRET})

    posts: list[bytes] = []
    tick_started = threading.Event()
    tick_finished = threading.Event()
    calls = {"n": 0}

    def poster(_url: str, body: bytes, _headers: dict[str, str], _timeout: float) -> int:
        posts.append(body)
        return 200

    app = build_gateway_app(
        data_dir,
        config,
        FakeGitHub(github_file, bot=config.bot),
        clock=Clock(),
        wake_poster=poster,
    )
    wake = app.state.gateway_wake
    assert wake is not None
    real_tick = wake.tick

    def wrapped_tick() -> list[str]:
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError("disk momentarily full")
        tick_started.set()
        try:
            time.sleep(0.05)
            return real_tick()
        finally:
            tick_finished.set()

    wake.tick = wrapped_tick  # type: ignore[method-assign]
    _, token = token_store(data_dir).issue("owner", "human", "owner")

    with TestClient(app) as client:
        assert tick_started.wait(timeout=3.0)
        # Check gateway-status exposes wake summary without URL/secret.
        resp = client.post(
            "/owner/call",
            headers={"Authorization": f"Bearer {token}"},
            json={"command": "gateway-status", "arguments": {}},
        ).json()
        assert resp["success"] and resp["data"]["wake"]["enabled"] is True
        assert resp["data"]["wake"]["configured"] is True
        status_text = json.dumps(resp)
        assert SECRET not in status_text and WEBHOOK_URL not in status_text
    # Lifespan exit waited for the active tick to finish cleanly.
    assert tick_finished.is_set()
    assert len(posts) == 1
    assert json.loads(posts[0].decode("utf-8"))["count"] == 1


# ── Build 1 & 3: Conditional pull_rest & authorized late-merge release ───


def test_late_merge_reconciles_only_queued_prs_under_lock_and_preserves_reopened_claims(tmp_path):
    """#3471: gateway-wait never writes to GitHub; pr-merge records the queued PR, head and
    exact claim identity, and the authorized reconciler releases only that exact claim under
    gw.state.lock — preserving any newer claim on a reopened issue and ignoring unqueued PRs."""
    head = "a" * 40
    old_at = datetime(2030, 2, 3, 9, 0, tzinfo=UTC)
    old_claim_body = claim_body(
        {"branch": "feat/g3-auto", "machine": "cell-1"},
        datetime(2030, 2, 3, 14, 0, tzinfo=UTC),
    )
    gw, github, _data_dir, clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 101,
                    "state": "open",
                    "labels": ["status:in-progress", "priority:p1"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T09:00:00Z",
                            "body": old_claim_body,
                        }
                    ],
                },
                {
                    "number": 102,
                    "state": "open",
                    "labels": ["status:in-progress", "priority:p1"],
                    "comments": [
                        {
                            "id": 2,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T09:00:00Z",
                            "body": old_claim_body,
                        }
                    ],
                },
            ],
            "pullRequests": [
                {
                    "number": 45,
                    "state": "open",
                    "branch": "feat/g3-auto",
                    "head": head,
                    "closes": [101],
                    "mergeable": "UNKNOWN",
                    "autoMerge": False,
                },
                {
                    "number": 46,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:00:00Z",
                    "branch": "feat/g3-auto",
                    "head": "b" * 40,
                    "closes": [102],
                    "autoMerge": False,
                },
            ],
        },
    )
    for iss in github._data["issues"]:
        iss["comments"][0]["author"] = gw.config.bot
    # Record passed validation through the gateway's own API so pr_merge queues auto-merge.
    ver = gw.verification_record(REPO, head, "passed", "ok")
    assert ver.success
    gw.state.put(
        "claimMakers",
        {f"{REPO}#101": {"feat/g3-auto\ncell-1": {"actor": "cell@h1", "route": "cell"}}},
    )

    # 1. Foreman gateway-wait on merged unqueued PR #46 performs ZERO GitHub writes!
    foreman_gw = Gateway(github, gw.config, gw.state, "foreman", clock=clock)
    comments_before = len(github._data["issues"][1]["comments"])
    wait_res = asyncio.run(records.gateway_wait(foreman_gw, REPO, "foreman", ["pr-merged"], 0))
    assert wait_res.success
    assert len(github._data["issues"][1]["comments"]) == comments_before
    assert "status:in-progress" in github._data["issues"][1]["labels"]
    # Non-privileged route cannot reconcile pending merges either.
    assert service_merge.reconcile_pending_merges(foreman_gw, REPO) == []

    # 2. Lane pr-merge queues auto-merge on PR #45 -> records pendingMerges with exact claim.
    queued_res = service_merge.pr_merge(gw, REPO, 45, head, cancel=False)
    assert queued_res.success and queued_res.data["state"] == "queued"
    pending = gw.state.get("pendingMerges", {})
    assert f"{REPO}#45" in pending
    assert pending[f"{REPO}#45"]["claims"]["101"]["at"] == old_at.strftime("%Y-%m-%dT%H:%M:%SZ")

    # 3. GitHub merges PR #45 asynchronously and closes #101.
    github._data["pullRequests"][0]["state"] = "merged"
    github._data["pullRequests"][0]["mergedAt"] = "2030-02-03T10:05:00Z"
    github._data["issues"][0]["state"] = "closed"

    # First reconcile hits transient GitHub outage -> leaves pendingMerges intact for retry.
    orig_add = github.add_comment
    state_lock_held: list[bool] = []
    fail_once = {"fail": True}

    def checked_add(repo: str, number: int, body: str) -> dict[str, Any]:
        # Verify gw.state.lock is held by this thread during GitHub release writes.
        state_lock_held.append(gw.state.lock._is_owned())  # type: ignore[attr-defined]
        if fail_once["fail"]:
            fail_once["fail"] = False
            raise GitHubUnavailable("transient 502", sent=False)
        return orig_add(repo, number, body)

    github.add_comment = checked_add  # type: ignore[method-assign]
    assert service_merge.reconcile_pending_merges_safe(gw, REPO) == []
    assert f"{REPO}#45" in gw.state.get("pendingMerges", {})

    # Second reconcile succeeds under gw.state.lock, releases #101, forgets claimMaker, drops key.
    assert service_merge.reconcile_pending_merges_safe(gw, REPO) == [45]
    assert state_lock_held == [True, True]
    assert f"{REPO}#45" not in gw.state.get("pendingMerges", {})
    assert f"{REPO}#45" in gw.state.get("releasedMerges", {})
    assert f"{REPO}#101" not in gw.state.get("claimMakers", {})
    issue_101 = github._data["issues"][0]
    assert "status:in-progress" not in issue_101["labels"]
    assert "status:planned" not in issue_101["labels"]
    assert sum(1 for c in issue_101["comments"] if RELEASE in c["body"]) == 1

    # 4. Reopened issue with a NEWER claim on the same branch is NOT released by a late merge.
    newer_body = claim_body(
        {"branch": "feat/g3-reopened", "machine": "cell-1"},
        datetime(2030, 2, 3, 18, 0, tzinfo=UTC),
    )
    github._data["issues"].append(
        {
            "number": 103,
            "state": "open",
            "lastClosedAt": "2030-02-03T10:10:00Z",
            "labels": ["status:in-progress"],
            "comments": [
                {
                    "id": 10,
                    "author": gw.config.bot,
                    "at": "2030-02-03T10:15:00Z",
                    "body": newer_body,
                }
            ],
        }
    )
    github._data["pullRequests"].append(
        {
            "number": 47,
            "state": "merged",
            "mergedAt": "2030-02-03T10:10:00Z",
            "branch": "feat/g3-reopened",
            "head": "c" * 40,
            "closes": [103],
        }
    )
    gw.state.put(
        "pendingMerges",
        {
            f"{REPO}#47": {
                "repo": REPO,
                "number": 47,
                "head": "c" * 40,
                "branch": "feat/g3-reopened",
                "closes": [103],
                "claims": {
                    "103": {
                        "branch": "feat/g3-reopened",
                        "machine": "cell-1",
                        "at": "2030-02-03T09:00:00Z",
                    }
                },
            }
        },
    )
    github.add_comment = orig_add  # type: ignore[method-assign]
    assert service_merge.reconcile_pending_merges_safe(gw, REPO) == [47]
    issue_103 = next(i for i in github._data["issues"] if i["number"] == 103)
    assert "status:in-progress" in issue_103["labels"]
    assert not any(RELEASE in c["body"] for c in issue_103["comments"])


def test_watched_pr_event_discovery_uses_conditional_pull_rest_etag(tmp_path):
    """#3471: watched pendingMerges PRs are probed via GitHubApp.pull_rest on records.events(),
    sending If-None-Match on the second poll and surfacing pr-merged on 200."""
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    reqs: list[httpx.Request] = []
    merged_flag = {"merged": False}

    def handler(req: httpx.Request) -> httpx.Response:
        reqs.append(req)
        if req.url.path.endswith("/access_tokens"):
            return httpx.Response(
                201, json={"token": "ghs_tok", "expires_at": "2030-03-17T18:33:20Z"}
            )
        if req.url.path == "/graphql":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "repository": {
                            "pullRequests": {"pageInfo": {"hasNextPage": False}, "nodes": []}
                        }
                    }
                },
            )
        if req.url.path == f"/repos/{REPO}/pulls/45":
            tag = '"pr45-merged"' if merged_flag["merged"] else '"pr45-open"'
            if req.headers.get("If-None-Match") == tag:
                return httpx.Response(304, headers={"ETag": tag})
            return httpx.Response(
                200,
                headers={"ETag": tag},
                json={
                    "number": 45,
                    "state": "closed" if merged_flag["merged"] else "open",
                    "merged": merged_flag["merged"],
                    "merged_at": "2030-02-03T10:05:00Z" if merged_flag["merged"] else None,
                    "head": {"sha": "a" * 40, "ref": "feat/g3"},
                    "draft": False,
                },
            )
        return httpx.Response(404, json={"message": "Not Found"})

    app = GitHubApp(
        app_id=5,
        installation_id=7,
        private_key=pem,
        bot="afd-factory[bot]",
        data_dir=tmp_path / "app",
        transport=httpx.MockTransport(handler),
        clock=lambda: 1_900_000_000.0,
        owner="owner",
    )
    fixture = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    cfg_data = {
        k: v
        for k, v in fixture.items()
        if k in CONFIG_KEYS and not (k == "journal" and isinstance(v, list))
    }
    config = GatewayConfig(**cfg_data)
    state = GatewayState(tmp_path / "state")
    state.put(
        "pendingMerges",
        {f"{REPO}#45": {"repo": REPO, "number": 45, "head": "a" * 40, "claims": {}}},
    )
    gw = Gateway(app, config, state, "lane", clock=Clock())

    assert records.events(gw, REPO, {"pr-merged"}) == []
    assert records.events(gw, REPO, {"pr-merged"}) == []
    merged_flag["merged"] = True
    found = records.events(gw, REPO, {"pr-merged"})
    assert [e["id"] for e in found] == ["pr-merged:45"]

    pr_reqs = [r for r in reqs if r.url.path == f"/repos/{REPO}/pulls/45"]
    assert len(pr_reqs) == 3
    assert "If-None-Match" not in pr_reqs[0].headers
    assert pr_reqs[1].headers["If-None-Match"] == '"pr45-open"'
    assert pr_reqs[2].headers["If-None-Match"] == '"pr45-open"'


def test_records_events_filters_scans_by_kinds_and_zero_timeout_skips_refresh(tmp_path):
    """#3471: records.events() skips unrelated scans for requested kinds, and gateway_wait with
    timeout_ms=0 never calls scans.refresh() or scans twice when empty."""
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        world_overrides={"pullRequests": [], "issueComments": [], "issueEvents": []},
    )
    calls = {"pulls": 0, "comments": 0, "refresh": 0}
    orig_pulls, orig_comments, orig_refresh = (
        github.pulls,
        github.comment_feed,
        gw.scans.refresh,
    )

    def count_pulls(repo: str) -> list[dict[str, Any]]:
        calls["pulls"] += 1
        return orig_pulls(repo)

    def count_comments(repo: str) -> list[dict[str, Any]]:
        calls["comments"] += 1
        return orig_comments(repo)

    def count_refresh(repo: str) -> None:
        calls["refresh"] += 1
        orig_refresh(repo)

    github.pulls = count_pulls  # type: ignore[method-assign]
    github.comment_feed = count_comments  # type: ignore[method-assign]
    gw.scans.refresh = count_refresh  # type: ignore[method-assign]

    res = asyncio.run(records.gateway_wait(gw, REPO, "lane-owner-replies", ["owner-commented"], 0))
    assert res.success and res.data["timedOut"] is True
    assert calls["pulls"] == 0
    assert calls["comments"] == 1
    assert calls["refresh"] == 0


# ── Build 4: Event-driven lane stall pause & foreman owner-replied ───────


class _FakeGatewayClient:
    def __init__(self, answers: dict[str, Any]) -> None:
        self.answers = answers
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def call(self, command: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((command, arguments))
        ans = self.answers[command]
        data = ans(arguments) if callable(ans) else ans
        return {"success": True, "data": data}


def test_real_github_check_status_surfaces_stalled_and_caps_stall_details():
    """#3471: GhGitHub.check_status returns 'stalled' before queued check runs, supports
    peek/ack_ids on gateway_events, and caps _stall_details memory."""
    head = "d" * 40
    gw = _FakeGatewayClient(
        {
            "pr-status": lambda args: {
                "head": f"{args['number']:040x}" if args["number"] != 45 else head,
                "checks": [{"name": "ci-ok", "status": "queued", "conclusion": ""}],
                "requiredCheck": {
                    "name": "ci-ok",
                    "state": "stalled",
                    "stalledMinutes": 25,
                    "cause": "GitHub status: Actions runs delayed",
                },
            },
            "gateway-wait": {
                "events": [
                    {
                        "id": "owner-commented:101:55",
                        "kind": "owner-commented",
                        "target": "issue#101",
                        "sharedAccount": True,
                    }
                ]
            },
        }
    )
    gh = GhGitHub(lambda *_a, **_k: "", repository=REPO, gateway=gw)
    assert gh.check_status(45, "ci-ok", head) == "stalled"
    assert gh.check_stall_detail(45, head) == {
        "name": "ci-ok",
        "state": "stalled",
        "stalledMinutes": 25,
        "cause": "GitHub status: Actions runs delayed",
    }
    events = gh.gateway_events(
        OWNER_REPLIES_CONSUMER, ("owner-commented",), timeout_ms=0, peek=True
    )
    assert len(events) == 1
    assert gw.calls[-1][1]["peek"] is True
    assert gw.calls[-1][1]["consumer"] == OWNER_REPLIES_CONSUMER

    # Cap check: > 260 distinct stalled heads never grow _stall_details past 256.
    for n in range(100, 370):
        gh.check_status(n, "ci-ok", f"{n:040x}")
    assert len(gh._stall_details) <= 256


def test_gateway_emits_merge_group_stall_and_lane_queue_lands_merged_first(tmp_path, make_run):
    """#3471: gateway emits checks-stalled for a stalled merge-group SHA even when the PR head
    passed; await_queue lands already-merged PRs first, ignores stale PR-head stalls, and pauses
    without ejecting when the active merge-group SHA stalls."""
    pr_head = "e" * 40
    group_head = "f" * 40
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        world_overrides={
            "pullRequests": [
                {
                    "number": 45,
                    "state": "open",
                    "branch": "feat/mq",
                    "head": pr_head,
                    "mergeQueue": {"required": True, "queued": True, "groupHead": group_head},
                }
            ],
            "checkRuns": {
                pr_head: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}],
                group_head: [
                    {"name": "ci-ok", "status": "queued", "queuedAt": "2030-02-03T09:00:00Z"}
                ],
            },
            "issueComments": [],
            "issueEvents": [],
        },
    )
    ev = records.events(gw, REPO, {"checks-stalled"})
    assert len(ev) == 1
    assert ev[0]["id"] == f"checks-stalled:45:{group_head}"
    assert ev[0]["detail"]["mergeGroup"] is True
    assert ev[0]["detail"]["head"] == group_head

    # Lane await_queue: ignores stale PR-head stall, then pauses on matching merge-group SHA.
    run = make_run("running")
    run.change_world(mergeQueue={"required": True, "outcomes": {"feat/export-csv": "wait"}})
    step(run.factory())
    step(run.factory())
    step(run.factory())  # Enters merge queue with groupHead == "group@600".
    assert run.state()["queue"][0]["mergeQueue"]["groupHead"] == "group@600"

    # Stale PR-head stall does NOT pause a merge-queued entry on group@600.
    run.change_world(
        gatewayEvents=[
            {
                "id": "checks-stalled:600:b2c3d4e+main-0",
                "kind": "checks-stalled",
                "target": "pr#600",
                "detail": {"name": "ci-ok", "stalledMinutes": 20},
            }
        ]
    )
    step(run.factory())
    assert not run.state()["lane"].get("paused")

    # Matching merge-group stall pauses WITHOUT ejecting.
    run.change_world(
        gatewayEvents=[
            {
                "id": "checks-stalled:600:group@600",
                "kind": "checks-stalled",
                "target": "pr#600",
                "detail": {"name": "ci-ok", "stalledMinutes": 30, "head": "group@600"},
            }
        ]
    )
    step(run.factory())
    state = run.state()
    assert state["lane"]["paused"] is True
    assert state["queue"][0]["branch"] == "feat/export-csv"
    assert not any(e["type"] == "ejected" for e in state["events"])

    # Terminal MERGED PR lands immediately even if a checks-stalled event is also present.
    run2 = make_run("running")
    run2.change_world(mergeQueue={"required": True, "outcomes": {"feat/export-csv": "wait"}})
    step(run2.factory())
    step(run2.factory())
    step(run2.factory())
    run2.change_world(
        mergeQueue={"required": True, "outcomes": {"feat/export-csv": "merge"}},
        gatewayEvents=[
            {
                "id": "checks-stalled:600:group@600",
                "kind": "checks-stalled",
                "target": "pr#600",
                "detail": {"name": "ci-ok", "stalledMinutes": 30, "head": "group@600"},
            }
        ],
    )
    step(run2.factory())
    assert not run2.state()["lane"].get("paused")
    assert any(e["type"] == "merged" for e in run2.state()["events"])


def test_lane_event_driven_ci_wait_skips_idle_reads_until_event_or_reconcile(make_run):
    """#3471: in gatewayDriven mode, await_check skips redundant merge_progress/check_status reads
    on idle ticks until a matching gateway event arrives or the reconciliation interval elapses."""
    run = make_run("running")
    run.change_world(
        gatewayDriven=True,
        outcomes={"checks": {"feat/export-csv": "pending"}},
    )
    step(run.factory())
    step(run.factory())  # Opens PR 600.

    # Tick 1: first check reads status once and records lastStatusCheckAt.
    f1 = run.factory()
    reads = {"progress": 0, "status": 0}
    orig_progress, orig_status = f1.world.github.merge_progress, f1.world.github.check_status

    def wrap(factory: Any) -> None:
        p, s = factory.world.github.merge_progress, factory.world.github.check_status

        def mp(pr: int) -> Any:
            reads["progress"] += 1
            return p(pr)

        def cs(pr: int, name: str, head: str) -> str:
            reads["status"] += 1
            return s(pr, name, head)

        factory.world.github.merge_progress = mp
        factory.world.github.check_status = cs

    _ = (orig_progress, orig_status)
    wrap(f1)
    step(f1)
    assert reads == {"progress": 1, "status": 1}

    # Tick 2 (10s later, no gateway events): ZERO GitHub status reads!
    run.change_world(now="2030-01-01T00:00:10Z")
    f2 = run.factory()
    wrap(f2)
    step(f2)
    assert reads == {"progress": 1, "status": 1}

    # Tick 3 (20s later, checks-passed event arrives): immediately reads status and merges!
    run.change_world(
        now="2030-01-01T00:00:20Z",
        outcomes={"checks": {"feat/export-csv": "success"}},
        gatewayEvents=[
            {
                "id": "checks-passed:600:b2c3d4e+main-0",
                "kind": "checks-passed",
                "target": "pr#600",
            }
        ],
    )
    f3 = run.factory()
    wrap(f3)
    step(f3)
    assert reads == {"progress": 3, "status": 2}
    assert any(e["type"] == "merged" for e in run.state()["events"])

    # Bounded reconciliation interval: with no events, a read runs again after >= 60s.
    run_rec = make_run("running")
    run_rec.change_world(
        gatewayDriven=True,
        outcomes={"checks": {"feat/export-csv": "pending"}},
    )
    step(run_rec.factory())
    step(run_rec.factory())
    reads_rec = {"status": 0}

    def wrap_rec(factory: Any) -> None:
        s = factory.world.github.check_status

        def cs(pr: int, name: str, head: str) -> str:
            reads_rec["status"] += 1
            return s(pr, name, head)

        factory.world.github.check_status = cs

    f_a = run_rec.factory()
    wrap_rec(f_a)
    step(f_a)
    assert reads_rec["status"] == 1
    run_rec.change_world(now="2030-01-01T00:00:30Z")
    f_b = run_rec.factory()
    wrap_rec(f_b)
    step(f_b)
    assert reads_rec["status"] == 1
    run_rec.change_world(now="2030-01-01T00:01:05Z")
    f_c = run_rec.factory()
    wrap_rec(f_c)
    step(f_c)
    assert reads_rec["status"] == 2


def test_lane_pauses_without_ejecting_on_gateway_checks_stalled_and_status_stalled(make_run):
    """#3471: Actions stall pauses the lane with a clear lane-error and leaves the branch queued."""
    run = make_run("running")
    run.change_world(
        gatewayEvents=[
            {
                "id": "checks-stalled:600:b2c3d4e+main-0",
                "kind": "checks-stalled",
                "target": "pr#600",
                "at": "2030-01-01T00:30:00Z",
                "detail": {
                    "name": "ci-ok",
                    "stalledMinutes": 22,
                    "cause": "GitHub status: Actions degraded",
                },
            }
        ],
        outcomes={"checks": {"feat/export-csv": "pending"}},
    )
    step(run.factory())
    step(run.factory())
    step(run.factory())
    state = run.state()
    assert state["lane"]["paused"] is True
    assert state["queue"][0]["branch"] == "feat/export-csv"
    assert state["queue"][0]["state"] == "merging"
    errs = [e for e in state["events"] if e["type"] == "lane-error"]
    assert errs and "stalled" in errs[-1]["detail"] and "22m" in errs[-1]["detail"]
    assert "GitHub status: Actions degraded" in errs[-1]["detail"]
    assert not any(e["type"] == "ejected" for e in state["events"])

    # Direct check_status == "stalled" without a gateway event also pauses without ejecting.
    run2 = make_run("running")
    run2.change_world(outcomes={"checks": {"feat/export-csv": "stalled"}})
    step(run2.factory())
    step(run2.factory())
    step(run2.factory())
    state2 = run2.state()
    assert state2["lane"]["paused"] is True
    assert state2["queue"][0]["branch"] == "feat/export-csv"
    assert not any(e["type"] == "ejected" for e in state2["events"])


def test_lane_owner_replies_paused_cursor_isolation_post_commit_ack_and_no_double_wake(make_run):
    """#3471: owner replies are ingested even while paused, use dedicated lane-owner-replies
    cursor with post-commit ack (never touching foreman's cursor), coalesce bursts into one open
    event, and do not trigger duplicate lane webhook POSTs when the gateway wake is active."""
    run = make_run("running")
    # Pause the lane and enable both lane foreman.webhook and gatewayWakeActive.
    with run.store.update("pause and enable webhook") as st:
        st["lane"]["paused"] = True
        st["dials"]["foreman.webhook"] = True
        for ev in st["events"]:
            ev["open"] = False
    _write_webhook_json(run.store.root, {"url": WEBHOOK_URL, "secret": SECRET})
    burst = [
        {
            "id": f"owner-commented:104:{i}",
            "kind": "owner-commented",
            "target": "issue#104",
            "at": f"2030-01-01T00:05:{i:02d}Z",
            "sharedAccount": True,
        }
        for i in range(1, 16)
    ]
    run.change_world(gatewayEvents=burst, gatewayWakeActive=True)

    # Simulate a crash before local commit: peeking leaves gatewayDelivered untouched!
    f_peek = run.factory()
    peeked = f_peek.world.github.gateway_events(
        OWNER_REPLIES_CONSUMER, ("owner-commented",), timeout_ms=0, peek=True
    )
    assert len(peeked) == 15
    assert OWNER_REPLIES_CONSUMER not in run.world_data().get("gatewayDelivered", {})

    # Now run a normal step while PAUSED: ingests all 15 comments into ONE owner-replied event
    # and acknowledges lane-owner-replies AFTER commit without touching foreman's cursor.
    step(run.factory())
    state = run.state()
    replies = [e for e in state["events"] if e["type"] == "owner-replied"]
    assert len(replies) == 1
    assert replies[0]["count"] == 15
    assert replies[0]["target"] == "issue#104"
    assert replies[0]["sharedAccount"] is True
    assert replies[0]["gatewayWakes"] is True

    delivered = run.world_data().get("gatewayDelivered", {})
    assert len(delivered.get(OWNER_REPLIES_CONSUMER, [])) == 15
    assert "foreman" not in delivered

    # Lane webhook delivers ZERO duplicate POSTs for owner-replied when gatewayWakeActive=True.
    f_hook = run.factory()
    assert lane_wake.deliver(f_hook, lambda: {}) == []
    assert run.world_data().get("webhookPosts", []) == []

    # When gatewayWakeActive=False, a burst still coalesces into ONE lane webhook POST (not 15).
    run2 = make_run("running")
    with run2.store.update("enable lane webhook only") as st:
        st["lane"]["paused"] = True
        st["dials"]["foreman.webhook"] = True
        for ev in st["events"]:
            ev["open"] = False
    _write_webhook_json(run2.store.root, {"url": WEBHOOK_URL, "secret": SECRET})
    run2.change_world(gatewayEvents=burst, gatewayWakeActive=False)
    step(run2.factory())
    assert len([e for e in run2.state()["events"] if e["type"] == "owner-replied"]) == 1
    lane_wake.deliver(run2.factory(), lambda: {})
    assert len(run2.world_data().get("webhookPosts", [])) == 1

    # Transient WorldError on lane-owner-replies does not pause an unpaused lane.
    run3 = make_run("running")
    f3 = run3.factory()
    orig = f3.world.github.gateway_events

    def fail_owner(consumer: str, kinds: Any, **kwargs: Any) -> list[dict[str, Any]]:
        if consumer == OWNER_REPLIES_CONSUMER:
            raise WorldError("gateway unreachable")
        return orig(consumer, kinds, **kwargs)

    f3.world.github.gateway_events = fail_owner  # type: ignore[method-assign]
    step(f3)
    assert not run3.state()["lane"].get("paused")


# ── Pass 3 regression tests (#3471) ─────────────────────────────────────


def test_pr_merge_on_merged_pr_honors_released_marker_and_exact_claim_snapshot(tmp_path):
    """#3471: lane calling pr-merge on an already-merged PR shares the exact-claim finalizer and
    releasedMerges completion marker so it never releases a newer claim on a reopened issue."""
    head = "a" * 40
    newer_body = claim_body(
        {"branch": "feat/reopened", "machine": "cell-1"},
        datetime(2030, 2, 3, 18, 0, tzinfo=UTC),
    )
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 103,
                    "state": "open",
                    "lastClosedAt": "2030-02-03T10:10:00Z",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 10,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T10:15:00Z",
                            "body": newer_body,
                        }
                    ],
                },
                {
                    "number": 104,
                    "state": "open",
                    "lastClosedAt": "2030-02-03T10:10:00Z",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 11,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T10:15:00Z",
                            "body": newer_body,
                        }
                    ],
                },
            ],
            "pullRequests": [
                {
                    "number": 47,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:10:00Z",
                    "branch": "feat/reopened",
                    "head": head,
                    "closes": [103],
                },
                {
                    "number": 48,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:10:00Z",
                    "branch": "feat/reopened",
                    "head": head,
                    "closes": [104],
                },
            ],
        },
    )
    for iss in github._data["issues"]:
        iss["comments"][0]["author"] = gw.config.bot

    # Case A: worker already finalized PR #47 -> lane calling pr-merge must NOT release #103.
    gw.state.put("releasedMerges", {f"{REPO}#47": True})
    res_a = service_merge.pr_merge(gw, REPO, 47, head, cancel=False)
    assert res_a.success and res_a.data["changed"] is False
    issue_103 = next(i for i in github._data["issues"] if i["number"] == 103)
    assert "status:in-progress" in issue_103["labels"]
    assert not any(RELEASE in c["body"] for c in issue_103["comments"])

    # Case B: pendingMerges holds old claim snapshot -> lane pr-merge preserves newer claim on #104.
    gw.state.put(
        "pendingMerges",
        {
            f"{REPO}#48": {
                "repo": REPO,
                "number": 48,
                "head": head,
                "branch": "feat/reopened",
                "closes": [104],
                "claims": {
                    "104": {
                        "branch": "feat/reopened",
                        "machine": "cell-1",
                        "at": "2030-02-03T09:00:00Z",
                    }
                },
            }
        },
    )
    res_b = service_merge.pr_merge(gw, REPO, 48, head, cancel=False)
    assert res_b.success and res_b.data["changed"] is False
    issue_104 = next(i for i in github._data["issues"] if i["number"] == 104)
    assert "status:in-progress" in issue_104["labels"]
    assert not any(RELEASE in c["body"] for c in issue_104["comments"])


def test_pr_merge_persists_pending_merge_before_enqueue_surviving_post_read_failure(tmp_path):
    """#3471: claim snapshot and pendingMerges entry are persisted BEFORE mutating GitHub so a
    failed post-enqueue read cannot lose the watched PR."""
    head = "a" * 40
    body = claim_body(
        {"branch": "feat/mq-loss", "machine": "cell-1"},
        datetime(2030, 2, 3, 14, 0, tzinfo=UTC),
    )
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 101,
                    "state": "open",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 1,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T09:00:00Z",
                            "body": body,
                        }
                    ],
                }
            ],
            "pullRequests": [
                {
                    "number": 45,
                    "state": "open",
                    "branch": "feat/mq-loss",
                    "head": head,
                    "closes": [101],
                    "mergeable": "MERGEABLE",
                    "mergeQueue": {"required": True, "queued": False},
                }
            ],
            "checkRuns": {
                head: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}]
            },
        },
    )
    github._data["issues"][0]["comments"][0]["author"] = gw.config.bot
    assert gw.verification_record(REPO, head, "passed", "ok").success

    # Fail the second pull() read (immediately after enqueue_pull succeeds).
    orig_pull = github.pull
    pull_calls = {"n": 0}

    def fail_after_enqueue(repo: str, number: int) -> dict[str, Any] | None:
        pull_calls["n"] += 1
        if pull_calls["n"] >= 2:
            raise GitHubUnavailable("post-enqueue read timeout", sent=True)
        return orig_pull(repo, number)

    github.pull = fail_after_enqueue  # type: ignore[method-assign]
    with pytest.raises(GitHubUnavailable):
        service_merge.pr_merge(gw, REPO, 45, head, cancel=False, enqueue_only=True)

    # Pending merge watch and claim snapshot survived the post-enqueue read failure.
    pending = gw.state.get("pendingMerges", {})
    assert f"{REPO}#45" in pending
    assert pending[f"{REPO}#45"]["claims"]["101"]["at"] == "2030-02-03T09:00:00Z"


def test_reconcile_pending_merges_safe_isolates_per_pr_errors(tmp_path):
    """#3471: a GitHub failure probing PR #45 must not block reconciliation of merged PR #46."""
    body = claim_body(
        {"branch": "feat/pr46", "machine": "cell-1"},
        datetime(2030, 2, 3, 14, 0, tzinfo=UTC),
    )
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 202,
                    "state": "closed",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 2,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T09:00:00Z",
                            "body": body,
                        }
                    ],
                }
            ],
            "pullRequests": [
                {
                    "number": 45,
                    "state": "open",
                    "branch": "feat/pr45",
                    "head": "a" * 40,
                    "closes": [],
                },
                {
                    "number": 46,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:00:00Z",
                    "branch": "feat/pr46",
                    "head": "b" * 40,
                    "closes": [202],
                },
            ],
        },
    )
    github._data["issues"][0]["comments"][0]["author"] = gw.config.bot
    gw.state.put(
        "pendingMerges",
        {
            f"{REPO}#45": {
                "repo": REPO,
                "number": 45,
                "head": "a" * 40,
                "branch": "feat/pr45",
                "closes": [],
                "claims": {},
            },
            f"{REPO}#46": {
                "repo": REPO,
                "number": 46,
                "head": "b" * 40,
                "branch": "feat/pr46",
                "closes": [202],
                "claims": {
                    "202": {
                        "branch": "feat/pr46",
                        "machine": "cell-1",
                        "at": "2030-02-03T09:00:00Z",
                    }
                },
            },
        },
    )

    orig_pull_rest = github.pull_rest

    def flaky_pull_rest(repo: str, number: int) -> dict[str, Any] | None:
        if number == 45:
            raise GitHubUnavailable("PR 45 read failed", sent=False)
        return orig_pull_rest(repo, number)

    github.pull_rest = flaky_pull_rest  # type: ignore[method-assign]
    finalized = service_merge.reconcile_pending_merges_safe(gw, REPO)
    assert finalized == [46]
    assert f"{REPO}#45" in gw.state.get("pendingMerges", {})
    assert f"{REPO}#46" not in gw.state.get("pendingMerges", {})
    assert "status:in-progress" not in github._data["issues"][0]["labels"]


def test_owner_replied_does_not_fold_second_burst_into_delivered_event(make_run):
    """#3471: once an owner-replied event is delivered via lane-wait or posted via webhook, a
    later burst emits a fresh event ID so the foreman is woken for the new reply."""
    from botcore_factory.events import lane_wait

    run = make_run("running")
    with run.store.update("enable lane webhook") as st:
        st["lane"]["paused"] = True
        st["dials"]["foreman.webhook"] = True
        for ev in st["events"]:
            ev["open"] = False
    _write_webhook_json(run.store.root, {"url": WEBHOOK_URL, "secret": SECRET})

    # Burst 1 -> delivered to foreman and posted by lane webhook.
    run.change_world(
        gatewayEvents=[
            {
                "id": "owner-commented:104:1",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:05:00Z",
                "sharedAccount": True,
            }
        ],
        gatewayWakeActive=False,
    )
    step(run.factory())
    first_wait = lane_wait(run.factory(), "foreman", 0, lambda: {})
    assert len(first_wait["events"]) == 1
    first_id = first_wait["events"][0]["id"]
    lane_wake.deliver(run.factory(), lambda: {})
    assert len(run.world_data().get("webhookPosts", [])) == 1

    # Burst 2 arrives later -> must create a fresh event ID delivered to both lane-wait & webhook.
    run.change_world(
        gatewayEvents=[
            {
                "id": "owner-commented:104:1",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:05:00Z",
                "sharedAccount": True,
            },
            {
                "id": "owner-commented:104:2",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:10:00Z",
                "sharedAccount": True,
            },
        ]
    )
    step(run.factory())
    second_wait = lane_wait(run.factory(), "foreman", 0, lambda: {})
    assert len(second_wait["events"]) == 1
    assert second_wait["events"][0]["id"] != first_id
    lane_wake.deliver(run.factory(), lambda: {})
    assert len(run.world_data().get("webhookPosts", [])) == 2


def test_real_github_gateway_wake_active_requires_owner_commented_in_wake_kinds():
    """#3471: GhGitHub.gateway_wake_active() checks wake.kinds from gateway-status so disabling
    owner-commented on the gateway never suppresses lane owner-replied webhook posts."""
    gw_no_owner = _FakeGatewayClient(
        {"gateway-status": {"wake": {"enabled": True, "configured": True, "kinds": ["pr-merged"]}}}
    )
    gh_no = GhGitHub(lambda *_a, **_k: "", repository=REPO, gateway=gw_no_owner)
    assert gh_no.gateway_wake_active() is False

    gw_with_owner = _FakeGatewayClient(
        {
            "gateway-status": {
                "wake": {
                    "enabled": True,
                    "configured": True,
                    "kinds": ["pr-merged", "owner-commented"],
                }
            }
        }
    )
    gh_yes = GhGitHub(lambda *_a, **_k: "", repository=REPO, gateway=gw_with_owner)
    assert gh_yes.gateway_wake_active() is True


def test_await_check_handles_merge_group_stall_during_queue_adoption(make_run):
    """#3471: when await_check adopts an already-queued PR, any active merge-group checks-stalled
    event consumed on that poll pauses the lane immediately rather than being silently dropped."""
    run = make_run("running")
    step(run.factory())
    step(run.factory())  # Opens PR 600 (state == "merging", not yet in mergeQueue).
    assert "mergeQueue" not in run.state()["queue"][0]

    # GitHub already has PR 600 in the merge queue at group@600, and its group check stalled.
    prs = run.world_data()["prs"]
    prs["600"]["queue"] = {"state": "QUEUED", "position": 1, "groupHead": "group@600"}
    run.change_world(
        prs=prs,
        mergeQueue={"required": True, "outcomes": {"feat/export-csv": "wait"}},
        gatewayEvents=[
            {
                "id": "checks-stalled:600:group@600",
                "kind": "checks-stalled",
                "target": "pr#600",
                "detail": {"name": "ci-ok", "stalledMinutes": 24, "head": "group@600"},
            }
        ],
    )
    step(run.factory())
    state = run.state()
    assert state["lane"]["paused"] is True
    assert state["queue"][0]["state"] == "merge-queued"
    assert not any(e["type"] == "ejected" for e in state["events"])


def test_gateway_wait_target_filters_before_check_reads_and_cursor_updates(tmp_path):
    """#3471: passing target='pr#45' to gateway-wait skips check_runs for unrelated open PR #46
    and never records PR #46's event IDs in lane-pr-45's cursor."""
    head_45 = "a" * 40
    head_46 = "b" * 40
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        world_overrides={
            "pullRequests": [
                {"number": 45, "state": "open", "branch": "feat/45", "head": head_45},
                {"number": 46, "state": "open", "branch": "feat/46", "head": head_46},
            ],
            "checkRuns": {
                head_45: [
                    {"name": "ci-ok", "status": "queued", "queuedAt": "2030-02-03T09:59:00Z"}
                ],
                head_46: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}],
            },
            "issueComments": [],
            "issueEvents": [],
        },
    )
    checked_heads: list[str] = []
    orig_checks = github.check_runs

    def track_checks(repo: str, head: str) -> list[dict[str, Any]]:
        checked_heads.append(head)
        return orig_checks(repo, head)

    github.check_runs = track_checks  # type: ignore[method-assign]
    res = asyncio.run(
        records.gateway_wait(
            gw,
            REPO,
            "lane-pr-45",
            ["checks-passed", "checks-failed", "checks-stalled"],
            0,
            target="pr#45",
        )
    )
    assert res.success and res.data["timedOut"] is True
    assert checked_heads == [head_45]
    assert gw.state.get("delivered", {}).get("lane-pr-45", []) == []


# ── Pass 4 regression tests (#3471) ─────────────────────────────────────


def test_pr_merge_fallback_after_eviction_preserves_claim_created_after_merge(tmp_path):
    """#3471: even after releasedMerges evicts an older merged PR, retrying pr-merge must not
    release a newer same-branch claim placed after mergedAt on a reopened issue."""
    head = "a" * 40
    newer_body = claim_body(
        {"branch": "feat/reopened-old", "machine": "cell-1"},
        datetime(2030, 2, 3, 18, 0, tzinfo=UTC),
    )
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 301,
                    "state": "open",
                    "lastClosedAt": "2030-02-03T10:10:00Z",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 20,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T10:15:00Z",
                            "body": newer_body,
                        }
                    ],
                }
            ],
            "pullRequests": [
                {
                    "number": 49,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:10:00Z",
                    "branch": "feat/reopened-old",
                    "head": head,
                    "closes": [301],
                }
            ],
        },
    )
    github._data["issues"][0]["comments"][0]["author"] = gw.config.bot
    # Both pendingMerges and releasedMerges are empty (simulating >500-merge eviction).
    res = service_merge.pr_merge(gw, REPO, 49, head, cancel=False)
    assert res.success and res.data["changed"] is False
    issue = github._data["issues"][0]
    assert "status:in-progress" in issue["labels"]
    assert not any(RELEASE in c["body"] for c in issue["comments"])


def test_owner_replied_does_not_coalesce_across_changed_wake_route(make_run):
    """#3471: if the gateway stops handling owner-commented between two replies, the second reply
    creates a fresh event without gatewayWakes so the lane webhook delivers it."""
    run = make_run("running")
    with run.store.update("enable lane webhook") as st:
        st["lane"]["paused"] = True
        st["dials"]["foreman.webhook"] = True
        for ev in st["events"]:
            ev["open"] = False
    _write_webhook_json(run.store.root, {"url": WEBHOOK_URL, "secret": SECRET})

    # Reply 1 while gateway owns owner-commented wakes -> marked gatewayWakes=True.
    run.change_world(
        gatewayEvents=[
            {
                "id": "owner-commented:104:10",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:05:00Z",
                "sharedAccount": True,
            }
        ],
        gatewayWakeActive=True,
    )
    step(run.factory())
    assert lane_wake.deliver(run.factory(), lambda: {}) == []

    # Gateway stops handling owner-commented -> Reply 2 must NOT fold into the gatewayWakes event!
    run.change_world(
        gatewayEvents=[
            {
                "id": "owner-commented:104:10",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:05:00Z",
                "sharedAccount": True,
            },
            {
                "id": "owner-commented:104:11",
                "kind": "owner-commented",
                "target": "issue#104",
                "at": "2030-01-01T00:06:00Z",
                "sharedAccount": True,
            },
        ],
        gatewayWakeActive=False,
    )
    step(run.factory())
    replies = [e for e in run.state()["events"] if e["type"] == "owner-replied"]
    assert len(replies) == 2
    assert replies[0].get("gatewayWakes") is True
    assert not replies[1].get("gatewayWakes")
    lane_wake.deliver(run.factory(), lambda: {})
    assert len(run.world_data().get("webhookPosts", [])) == 1


def test_already_mergeable_head_moved_drops_pending_merge_watch(tmp_path):
    """#3471: when AlreadyMergeable falls back to _merge_now and GitHub refuses HEAD_MOVED,
    pendingMerges drops the watch so the worker does not probe a refused PR forever."""
    from botcore_factory.gateway.github import AlreadyMergeable, HeadMoved
    from botcore_factory.gateway.service import Refusal

    head = "a" * 40
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [],
            "pullRequests": [
                {
                    "number": 52,
                    "state": "open",
                    "branch": "feat/moved",
                    "head": head,
                    "closes": [],
                    "mergeable": "UNKNOWN",
                    "autoMerge": False,
                }
            ],
        },
    )
    assert gw.verification_record(REPO, head, "passed", "ok").success
    github.enable_auto_merge = lambda *_a, **_k: (_ for _ in ()).throw(AlreadyMergeable())  # type: ignore[method-assign]
    github.merge_pull = lambda *_a, **_k: (_ for _ in ()).throw(HeadMoved("b" * 40))  # type: ignore[method-assign]

    with pytest.raises(Refusal) as exc:
        service_merge.pr_merge(gw, REPO, 52, head, cancel=False)
    assert exc.value.result.error and exc.value.result.error.code == "HEAD_MOVED"
    assert f"{REPO}#52" not in gw.state.get("pendingMerges", {})


def test_gateway_wait_issue_target_skips_pull_scans_and_pending_merge_probes(tmp_path):
    """#3471: waiting on target='issue#101' with default kinds skips all pull scans, check reads,
    and pending-merge pull_rest probes."""
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        world_overrides={
            "pullRequests": [
                {"number": 45, "state": "open", "branch": "feat/45", "head": "a" * 40},
                {"number": 46, "state": "open", "branch": "feat/46", "head": "b" * 40},
            ],
            "issueComments": [],
            "issueEvents": [],
        },
    )
    gw.state.put(
        "pendingMerges",
        {f"{REPO}#45": {"repo": REPO, "number": 45, "head": "a" * 40, "claims": {}}},
    )
    calls = {"pulls": 0, "checks": 0, "pull_rest": 0}
    orig_pulls, orig_checks, orig_rest = github.pulls, github.check_runs, github.pull_rest
    github.pulls = lambda repo: calls.__setitem__("pulls", calls["pulls"] + 1) or orig_pulls(repo)  # type: ignore[method-assign]
    github.check_runs = lambda repo, h: (  # type: ignore[method-assign]
        calls.__setitem__("checks", calls["checks"] + 1) or orig_checks(repo, h)
    )
    github.pull_rest = lambda repo, n: (  # type: ignore[method-assign]
        calls.__setitem__("pull_rest", calls["pull_rest"] + 1) or orig_rest(repo, n)
    )

    res = asyncio.run(records.gateway_wait(gw, REPO, "issue-watcher", None, 0, target="issue#101"))
    assert res.success and res.data["timedOut"] is True
    assert calls == {"pulls": 0, "checks": 0, "pull_rest": 0}


def test_pr_merge_retry_after_partial_cleanup_removes_in_progress_label(tmp_path):
    """#3471: when this PR's own release comment landed after mergedAt before label removal
    failed, retrying pr-merge finishes removing status:in-progress while ignoring unrelated later
    releases."""
    from botcore_factory.gateway.claims import release_body

    head = "a" * 40
    own_rel = release_body({"branch": "feat/partial", "machine": "cell-1"}, "merged in #55")
    other_rel = release_body({"branch": "feat/partial", "machine": "cell-1"}, "merged in #99")
    gw, github, _data_dir, _clock, _github_file = _make_gateway(
        tmp_path,
        wake_enabled=False,
        route="lane",
        world_overrides={
            "issues": [
                {
                    "number": 401,
                    "state": "closed",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 30,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T10:10:01Z",
                            "body": own_rel,
                        }
                    ],
                },
                {
                    "number": 402,
                    "state": "closed",
                    "labels": ["status:in-progress"],
                    "comments": [
                        {
                            "id": 31,
                            "author": "afd-factory[bot]",
                            "at": "2030-02-03T10:10:01Z",
                            "body": other_rel,
                        }
                    ],
                },
            ],
            "pullRequests": [
                {
                    "number": 55,
                    "state": "merged",
                    "mergedAt": "2030-02-03T10:10:00Z",
                    "branch": "feat/partial",
                    "head": head,
                    "closes": [401, 402],
                }
            ],
        },
    )
    for iss in github._data["issues"]:
        iss["comments"][0]["author"] = gw.config.bot

    res = service_merge.pr_merge(gw, REPO, 55, head, cancel=False)
    assert res.success and res.data["changed"] is True
    assert "status:in-progress" not in github._data["issues"][0]["labels"]
    assert "status:in-progress" in github._data["issues"][1]["labels"]
