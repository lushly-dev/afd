"""How cells and sessions come to write with their own writer tokens (#4365, step 1b).

The gateway's side (``writer-issue`` and the bindings) is in ``test_gateway_writers.py``. Here:
``cell-attach`` writing the cell's writer into its worktree, ``factory-cell`` preferring it to
the host's ``cell.token`` (``WRITER_MISSING`` when it has neither), a session issuing its own
lazily at its first review record, queue push or inbox hand-off, the revocations, and the
audit's report of writes made without a writer.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from botcore.host_tokens import TokenStore
from gateway_test_helper import FakeGatewayHarness
from test_real_world import FakeRun

from botcore_factory import cell_env, cells, real_github, session_writer
from botcore_factory.real_gateway import GatewayBridge
from botcore_factory.real_github import GhGitHub
from botcore_factory.state import StateStore
from botcore_factory.world import GatewayError, WorldError

REPO = "o/r"
BRANCH = "fix/parser"
HEAD = "a" * 40
LANES = [
    {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"},
    {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"},
]


# ── cell-attach ─────────────────────────────────────────────────────────


def attached(tmp_path: Path, github: SimpleNamespace) -> tuple[dict, Path]:
    from botcore_factory.real_system import OsProcesses, SystemClock

    worktree = tmp_path / "wt"
    worktree.mkdir(exist_ok=True)
    store = StateStore(tmp_path / "state", OsProcesses(), SystemClock())
    with store.update("seed") as state:
        state["cells"] = [{"branch": BRANCH, "issues": [9], "threads": [], "state": "registered"}]
    factory = SimpleNamespace(store=store, world=SimpleNamespace(github=github))
    return cells.attach(factory, BRANCH, "thread-1", worktree=str(worktree)), worktree


def test_an_attach_the_gateway_issues_no_writer_for_still_attaches(tmp_path):
    def refuse(branch):
        raise GatewayError("NOT_HOLDER", f"{branch} is held by another token's claim")

    worktree = tmp_path / "wt"
    (worktree / ".factory").mkdir(parents=True)
    stale = worktree / cell_env.CELL_WRITER_RELPATH
    stale.write_text("bct_old\n", encoding="utf-8")
    cell, _ = attached(tmp_path, SimpleNamespace(issue_writer=refuse))
    assert cell["state"] == "working" and "writer" not in cell
    assert cell["writerRefused"].startswith("NOT_HOLDER")
    assert not stale.exists()  # A writer that is no longer its own is never presented.


def test_attaching_again_replaces_the_cell_s_writer_file(tmp_path):
    tokens = iter(["bct_first", "bct_second"])
    issue = SimpleNamespace(issue_writer=lambda branch: {"id": "tok", "token": next(tokens)})
    attached(tmp_path, issue)
    _, worktree = attached(tmp_path, issue)
    assert (worktree / cell_env.CELL_WRITER_RELPATH).read_text() == "bct_second\n"


# ── factory-cell's token ────────────────────────────────────────────────


def private(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)
    return path


def test_a_cell_prefers_its_own_writer_to_the_host_s_cell_token(tmp_path):
    host = private(tmp_path / "home" / "cell.token", "bct_host\n")
    writer = private(tmp_path / "wt" / cell_env.CELL_WRITER_RELPATH, "bct_writer\n")
    env = {
        "FACTORY_GATEWAY_CELL_TOKEN_FILE": str(host),
        "FACTORY_GATEWAY_ROUTE": "cell",
        "FACTORY_GATEWAY_TOKEN_FILE": str(host),
    }
    cell_env.bind_cell_gateway_env(env, cell=True, worktree=tmp_path / "wt")
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(writer)
    assert env[cell_env.WRITER_FILE_ENV] == str(writer)


def test_a_cell_with_no_writer_yet_keeps_the_host_s_cell_token(tmp_path):
    host = private(tmp_path / "home" / "cell.token", "bct_host\n")
    env = {"FACTORY_GATEWAY_CELL_TOKEN_FILE": str(host)}
    cell_env.bind_cell_gateway_env(env, cell=True, worktree=tmp_path / "wt")
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(host)


def test_a_session_s_own_call_keeps_its_route_and_token(tmp_path):
    private(tmp_path / "wt" / cell_env.CELL_WRITER_RELPATH, "bct_writer\n")
    env = {"FACTORY_GATEWAY_ROUTE": "session", "FACTORY_GATEWAY_TOKEN_FILE": "/s.token"}
    cell_env.bind_cell_gateway_env(env, session_call=True, worktree=tmp_path / "wt")
    assert env == {"FACTORY_GATEWAY_ROUTE": "session", "FACTORY_GATEWAY_TOKEN_FILE": "/s.token"}


def test_a_cell_with_neither_token_is_refused_writer_missing(tmp_path, monkeypatch):
    env = {
        "FACTORY_GATEWAY_CELL_TOKEN_FILE": str(tmp_path / "home" / "cell.token"),
        "FACTORY_GATEWAY_URL": "http://127.0.0.1:9",
    }
    cell_env.bind_cell_gateway_env(env, cell=True, worktree=tmp_path / "wt")
    for key in ("FACTORY_GATEWAY_TOKEN", "FACTORY_GATEWAY_URL", "FACTORY_GATEWAY_ROUTE"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(GatewayError) as missing:
        GatewayBridge().call("gateway-status")
    assert missing.value.code == "WRITER_MISSING"
    assert "cell-attach" in missing.value.suggestion


# ── a session's own writer ──────────────────────────────────────────────


class Unauthorized:
    def call(self, command, arguments=None, **_):
        return {"success": False, "error": {"code": "UNAUTHORIZED", "message": "revoked"}}

    def upload(self, data, params=None):
        return self.call("upload")


@pytest.fixture
def session(tmp_path, monkeypatch):
    """A session's ``GhGitHub`` on the fake gateway, whose writer clients present the token."""
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    store = TokenStore(gw.data_dir / "tokens.json")
    issued: list[str] = []

    def writer_client(token: str):
        issued.append(token)
        record = store.verify(token)
        # Botcore's HTTP host answers a revoked or lapsed token UNAUTHORIZED.
        return gw.client("session", record) if record is not None else Unauthorized()

    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    monkeypatch.setattr(real_github, "_session_client", writer_client)
    run = FakeRun({"gh repo view": json.dumps({"nameWithOwner": REPO})})
    github = GhGitHub(run, gateway=GatewayBridge(gw.client("session")))
    worktree = tmp_path / "wt"
    worktree.mkdir()
    return SimpleNamespace(gw=gw, github=github, worktree=worktree, issued=issued, store=store)


def test_a_session_records_its_review_with_its_own_writer_and_keeps_it(session):
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    got = session.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert got["writer"]["kind"] == "session" and got["writer"]["branch"] == BRANCH
    kept = session.worktree / ".factory" / session_writer.TOKEN_NAME
    assert os.name == "nt" or kept.stat().st_mode & 0o777 == 0o600  # No mode bits on Windows.
    meta = json.loads((session.worktree / ".factory" / session_writer.META_NAME).read_text())
    assert (meta["repo"], meta["branch"]) == (REPO, BRANCH)
    assert kept.read_text().strip() not in json.dumps(meta)


def test_a_session_reuses_its_kept_writer_and_issues_again_on_another_branch(session):
    for branch in (BRANCH, BRANCH, "fix/lexer"):
        session.github.use_session_writer(str(session.worktree), branch)
        session.github.record_review(branch, HEAD if branch == BRANCH else "b" * 40, LANES)
    assert len(set(session.issued)) == 2
    listed = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    assert sorted(row["branch"] for row in listed) == ["fix/lexer", BRANCH]


def test_a_session_issues_again_when_its_kept_writer_was_revoked(session):
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    [first] = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    session.gw.call("lane", "writer-revoke", {"writer_id": first["id"]})
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    got = session.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert got["writer"]["id"] != first["id"]


def test_a_session_whose_gateway_issues_no_writer_records_with_its_own_token(session, monkeypatch):
    def unserved(self, command, arguments=None):
        if command == "writer-issue":
            raise GatewayError("COMMAND_NOT_FOUND", "No writer-issue on this gateway")
        return original(self, command, arguments)

    original = GatewayBridge.call
    monkeypatch.setattr(GatewayBridge, "call", unserved)
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    got = session.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert "writer" not in got and session.issued == []


def test_off_the_session_route_no_writer_is_issued(session, monkeypatch):
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "cell")
    session.github.use_session_writer(str(session.worktree), BRANCH)
    assert session.github._gateway._writer is None


def test_only_the_writes_a_writer_opens_go_through_it(session):
    session.github.use_session_writer(str(session.worktree), BRANCH)
    bridge = session.github._gateway
    assert bridge._writing("review-record", {}) is not None
    assert bridge._writing("ref-publish", {"ref": "refs/factory/inbox/req-1"}) is not None
    assert bridge._writing("ref-publish", {"ref": "refs/factory/hosts/desk-a"}) is None
    assert bridge._writing("issue-claim", {}) is None


# ── revoking ────────────────────────────────────────────────────────────


def test_the_lane_revokes_a_branch_s_writers_and_skips_another_issuer_s(tmp_path):
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    store = TokenStore(gw.data_dir / "tokens.json")
    foreman = store.issue("foreman", "agent", "foreman@desk-a")[0]
    other = store.issue("foreman", "agent", "foreman@desk-b")[0]
    mine = gw.call("foreman", "writer-issue", {"repo": REPO, "branch": BRANCH}, token=foreman)
    run = FakeRun({"gh repo view": json.dumps({"nameWithOwner": REPO})})
    # Another foreman's revocation skips the writer it did not issue (NOT_YOURS)...
    theirs = GhGitHub(run, gateway=GatewayBridge(gw.client("foreman", other)))
    assert theirs.revoke_writers(BRANCH) == []
    # ...and the lane revokes it.
    lane = GhGitHub(run, gateway=GatewayBridge(gw.client("lane")))
    assert lane.revoke_writers(BRANCH) == [mine["data"]["id"]]
    assert lane.revoke_writers(BRANCH) == []


def test_a_gateway_with_no_writers_revokes_none(tmp_path, monkeypatch):
    def unserved(self, command, arguments=None):
        raise GatewayError("COMMAND_NOT_FOUND", f"No {command}")

    monkeypatch.setattr(GatewayBridge, "call", unserved)
    run = FakeRun({"gh repo view": json.dumps({"nameWithOwner": REPO})})
    assert GhGitHub(run, gateway=GatewayBridge(object())).revoke_writers(BRANCH) == []


# ── the audit ───────────────────────────────────────────────────────────


def test_the_audit_counts_reviews_and_queue_pushes_made_without_a_writer(tmp_path):
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    store = TokenStore(gw.data_dir / "tokens.json")
    shared = store.issue("cell", "agent", "cell@desk-a")[0]
    foreman = store.issue("foreman", "agent", "foreman@desk-a")[0]
    issued = gw.call("foreman", "writer-issue", {"repo": REPO, "branch": BRANCH}, token=foreman)
    writer = store.verify(issued["data"]["token"])
    review = {"repo": REPO, "branch": BRANCH, "lanes": LANES}
    assert gw.call("cell", "review-record", {**review, "head": HEAD}, token=writer)["success"]
    assert gw.call("cell", "review-record", {**review, "head": "b" * 40}, token=shared)["success"]
    audit = gw.call("foreman", "gateway-audit", {"repo": REPO}, token=foreman)["data"]
    [row] = audit["withoutWriter"]
    assert {**row, "last": None} == {
        "actor": "cell@desk-a",
        "reviews": 1,
        "queuePushes": 0,
        "last": None,
    }


def writers_of(run) -> list[dict]:
    return run.world_data().get("writers", [])


def two_writers(branch: str) -> list[dict]:
    return [{"id": "tok_w1", "branch": branch}, {"id": "tok_w2", "branch": "other/branch"}]


async def test_dropping_a_cell_revokes_its_branch_s_writers(make_run):
    run = make_run("ejected")
    run.change_world(writers=two_writers("fix/parser-empty-input"))
    data = (await run.call("lane_drop", branch="fix/parser-empty-input", reason="Abandoned")).data
    assert data["writersRevoked"] == ["tok_w1"]
    assert [row.get("revoked", False) for row in writers_of(run)] == [True, False]


async def test_parking_a_cell_revokes_its_writers_and_a_gateway_failure_does_not_stop_it(
    make_run,
):
    run = make_run("running")
    run.change_world(
        writers=two_writers("feat/export-csv"),
        outcomes={"writerRevoke": "fail: gateway unreachable"},
    )
    parked = await run.call("cell_park", branch="feat/export-csv", question="Need product call")
    assert parked.success, parked.error
    assert "gateway unreachable" in parked.data["writersNotRevoked"]
    assert not any(row.get("revoked") for row in writers_of(run))


def test_the_lane_revokes_a_branch_s_writers_when_it_lands(make_run):
    from test_lane import run_steps

    lane = make_run("running")
    lane.change_world(writers=two_writers("feat/export-csv"))
    assert "merged feat/export-csv (PR 600)" in run_steps(lane, 3)
    assert [row.get("revoked", False) for row in writers_of(lane)] == [True, False]


def test_a_queue_push_goes_through_the_writer_with_its_upload_and_a_handoff_branch_does_not():
    pushed = []
    writer = SimpleNamespace(push_bundle=lambda *args, **kwargs: pushed.append(args[3]) or {})
    bridge = GatewayBridge(object())
    bridge.use_writer(lambda renew: writer)
    bridge.push_bundle(None, "wt", REPO, f"refs/factory/queue/{BRANCH}", HEAD)
    assert pushed == [f"refs/factory/queue/{BRANCH}"]

    def no_git(*_args, **_kwargs):
        raise WorldError("no git here")

    with pytest.raises(WorldError, match="no git here"):  # Bundled by the bridge's own token.
        bridge.push_bundle(no_git, "wt", REPO, f"refs/factory/handoff/branches/{BRANCH}", HEAD)
    assert pushed == [f"refs/factory/queue/{BRANCH}"]


# ── review round 1 ──────────────────────────────────────────────────────


def test_a_lapsed_cell_writer_is_never_presented(tmp_path):
    from datetime import UTC, datetime

    worktree = tmp_path / "wt"
    worktree.mkdir()
    cell_env.write_cell_writer(worktree, "bct_writer", "2030-01-01T00:00:00Z")
    before = datetime(2029, 12, 31, tzinfo=UTC)
    after = datetime(2030, 1, 2, tzinfo=UTC)
    assert cell_env.cell_writer_file(worktree, before) == worktree / cell_env.CELL_WRITER_RELPATH
    assert cell_env.cell_writer_file(worktree, after) is None


@pytest.mark.parametrize("command", ["cell_park", "lane_drop"])
async def test_parking_or_dropping_a_cell_removes_its_writer_file(make_run, tmp_path, command):
    run = make_run("running")
    worktree = tmp_path / "attached"
    worktree.mkdir()
    cell_env.write_cell_writer(worktree, "bct_writer", "2099-01-01T00:00:00Z")
    with run.store.update("the cell was attached with this worktree") as state:
        next(c for c in state["cells"] if c["branch"] == "feat/export-csv")["worktree"] = str(
            worktree
        )
    arguments = {"question": "Need product call"} if command == "cell_park" else {"reason": "x"}
    done = await run.call(command, branch="feat/export-csv", **arguments)
    assert done.success, done.error
    assert cell_env.cell_writer_file(worktree) is None
    assert not (worktree / cell_env.CELL_WRITER_META_RELPATH).exists()


def test_an_attach_during_an_outage_keeps_the_cell_s_writer_file(tmp_path):
    from botcore_factory.world import GatewayUnavailable

    def down(branch):
        raise GatewayUnavailable("connection refused")

    worktree = tmp_path / "wt"
    worktree.mkdir()
    cell_env.write_cell_writer(worktree, "bct_still_valid", "2099-01-01T00:00:00Z")
    cell, _ = attached(tmp_path, SimpleNamespace(issue_writer=down))
    assert cell["writerRefused"].startswith("GATEWAY_UNAVAILABLE")
    assert cell_env.cell_writer_file(worktree) is not None


def test_a_renewal_that_issues_no_writer_writes_with_the_session_s_own_token(session, monkeypatch):
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    [first] = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    session.gw.call("lane", "writer-revoke", {"writer_id": first["id"]})
    original = GatewayBridge.call

    def unserved(self, command, arguments=None):  # A gateway rolled back to before writer-*.
        if command == "writer-issue":
            raise GatewayError("COMMAND_NOT_FOUND", "No writer-issue on this gateway")
        return original(self, command, arguments)

    monkeypatch.setattr(GatewayBridge, "call", unserved)
    session.github.use_session_writer(str(session.worktree), BRANCH)
    recorded = session.github.record_review(BRANCH, "b" * 40, LANES)
    assert "writer" not in recorded


def test_a_write_whose_branch_another_token_s_writer_holds_fails_with_writer_active(session):
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    [first] = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    session.gw.call("lane", "writer-revoke", {"writer_id": first["id"]})
    foreman = session.store.issue("foreman", "agent", "foreman@desk-b")[0]
    taken = session.gw.call(
        "foreman", "writer-issue", {"repo": REPO, "branch": BRANCH}, token=foreman
    )
    assert taken["success"], taken
    session.github.use_session_writer(str(session.worktree), BRANCH)
    with pytest.raises(GatewayError) as refused:
        session.github.record_review(BRANCH, "b" * 40, LANES)
    assert refused.value.code == "WRITER_ACTIVE"  # Reported, never written with its own token.


def test_a_renewal_takes_the_writer_another_call_kept_instead_of_issuing(session):
    first = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    # Another factory-cell call in this worktree found the first refused and kept a new one.
    session_writer.forget(session.worktree)
    second = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    again = session_writer.writer_token(
        session.github._gateway, session.worktree, REPO, BRANCH, stale=first
    )
    assert again == second != first
    listed = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    assert len(listed) == 2  # No third writer was issued to replace the kept one.


def test_a_session_lists_and_revokes_its_own_writers(tmp_path):
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    issued = gw.call("session", "writer-issue", {"repo": REPO, "branch": BRANCH})
    run = FakeRun({"gh repo view": json.dumps({"nameWithOwner": REPO})})
    mine = GhGitHub(run, gateway=GatewayBridge(gw.client("session")))
    assert mine.revoke_writers(BRANCH) == [issued["data"]["id"]]


def bound_target(run_, tmp_path: Path) -> Path:
    from test_gateway_reviews import gateway_target

    target = gateway_target(run_, tmp_path)
    toml = target / "botcore.toml"
    text = toml.read_text(encoding="utf-8")
    toml.write_text(
        text.replace("[plugins.factory]\n", '[plugins.factory]\nreview_writer = "bound"\n', 1),
        encoding="utf-8",
    )
    return target


async def test_with_review_writer_bound_lane_enqueue_refuses_a_record_no_writer_made(
    make_run, tmp_path
):
    from test_gateway_reviews import record

    run_ = make_run("running")
    run_.change_world(reviews={"a1b2c3d": record("a1b2c3d")})
    result = await run_.call(
        "lane_enqueue", run_.host(target=bound_target(run_, tmp_path)), worktree="wt/parser"
    )
    assert result.error.code == "REVIEW_MISSING"
    assert "own writer token" in result.error.suggestion


async def test_lane_enqueue_and_a_remote_hand_off_write_with_the_session_s_writer(
    make_run, tmp_path
):
    from test_gateway_reviews import gateway_target, record

    from botcore_factory.handoff import build_status_snapshot

    run_ = make_run("running")
    run_.change_world(reviews={"a1b2c3d": record("a1b2c3d")})
    queued = await run_.call(
        "lane_enqueue", run_.host(target=gateway_target(run_, tmp_path)), worktree="wt/parser"
    )
    assert queued.success, queued.error
    assert [row["worktree"] for row in session_writers(run_)] == ["wt/parser"]

    away = make_run("running", thisMachine="laptop", laneHost="workstation")
    status = build_status_snapshot(
        away.factory(), away.store.read(), "2030-01-01T00:00:00Z", lane_host="workstation"
    )
    away.change_world(reviews={"a1b2c3d": record("a1b2c3d")}, handoffStatus=status)
    handed = await away.call(
        "lane_handoff",
        away.host("factory-cell", target=gateway_target(away, tmp_path / "away")),
        worktree="wt/parser",
        title="Accept empty parser input",
        body_file="pr-body.md",
    )
    assert handed.success, handed.error
    assert [row["worktree"] for row in session_writers(away)] == ["wt/parser"]


def session_writers(run_) -> list[dict]:
    return json.loads(run_.world_path.with_name("session-writers.json").read_text())


def test_a_queue_push_whose_writer_was_revoked_renews_it_with_its_upload():
    pushes = []

    def refused(*args, **kwargs):
        raise GatewayError("UNAUTHORIZED", "revoked")

    stale = SimpleNamespace(push_bundle=refused)
    fresh = SimpleNamespace(push_bundle=lambda *args, **kwargs: pushes.append(args[3]) or {})
    bridge = GatewayBridge(object())
    bridge.use_writer(lambda renew: fresh if renew else stale)
    bridge.push_bundle(None, "wt", REPO, f"refs/factory/queue/{BRANCH}", HEAD)
    assert pushes == [f"refs/factory/queue/{BRANCH}"]


# ── review round 2 ──────────────────────────────────────────────────────


def test_a_lapse_with_no_zone_is_read_as_utc_and_never_crashes_a_call(tmp_path):
    from datetime import UTC, datetime

    worktree = tmp_path / "wt"
    worktree.mkdir()
    cell_env.write_cell_writer(worktree, "bct_writer", "2030-01-01T00:00:00")
    assert cell_env.cell_writer_file(worktree, datetime(2030, 1, 2, tzinfo=UTC)) is None


def test_a_kept_session_writer_with_no_lapse_it_can_read_is_issued_again(session):
    first = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    meta = session.worktree / ".factory" / session_writer.META_NAME
    meta.write_text(json.dumps({"repo": REPO, "branch": BRANCH, "expiresAt": ""}))
    again = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    assert again is not None and again != first


@pytest.mark.skipif(os.name == "nt", reason="Windows has no advisory lock; renewal recovers")
def test_two_calls_issuing_at_once_issue_one_writer(session, monkeypatch):
    import threading
    import time

    issue = GatewayBridge.call

    def slow(self, command, arguments=None):
        if command == "writer-issue":
            time.sleep(0.2)  # Both calls find nothing kept before either keeps one.
        return issue(self, command, arguments)

    monkeypatch.setattr(GatewayBridge, "call", slow)
    got: list[str | None] = []

    def take():
        got.append(
            session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
        )

    threads = [threading.Thread(target=take) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert got[0] == got[1] is not None
    listed = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    assert len(listed) == 1


def test_an_attach_another_issuer_holds_the_writer_for_keeps_the_cell_s_file(tmp_path):
    def held(branch):
        raise GatewayError("WRITER_ACTIVE", f"{branch} already has an active writer")

    worktree = tmp_path / "wt"
    worktree.mkdir()
    cell_env.write_cell_writer(worktree, "bct_still_valid", "2099-01-01T00:00:00Z")
    cell, _ = attached(tmp_path, SimpleNamespace(issue_writer=held))
    assert cell["writerRefused"].startswith("WRITER_ACTIVE")
    assert cell_env.cell_writer_file(worktree) is not None


def test_a_session_lists_only_the_writers_it_issued(tmp_path):
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    store = TokenStore(gw.data_dir / "tokens.json")
    foreman = store.issue("foreman", "agent", "foreman@desk-b")[0]
    gw.call("foreman", "writer-issue", {"repo": REPO, "branch": "fix/lexer"}, token=foreman)
    mine = gw.call("session", "writer-issue", {"repo": REPO, "branch": BRANCH})
    listed = gw.call("session", "writer-list", {"repo": REPO})["data"]["writers"]
    assert [row["id"] for row in listed] == [mine["data"]["id"]]
    assert len(gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]) == 2


def test_a_lock_file_that_is_a_link_is_never_followed_and_the_write_goes_on(session, tmp_path):
    outside = tmp_path / "outside" / "victim"
    outside.parent.mkdir()
    directory = session.worktree / ".factory"
    directory.mkdir()
    (directory / session_writer.LOCK_NAME).symlink_to(outside)
    token = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    assert token is not None
    assert not outside.exists()


def test_a_lock_the_file_system_refuses_lets_the_write_go_on(session, monkeypatch):
    import errno
    import os

    fcntl = pytest.importorskip("fcntl")

    flock = fcntl.flock
    lock = session.worktree / ".factory" / session_writer.LOCK_NAME

    def no_locks(fd, operation):
        if lock.exists() and os.path.samestat(os.fstat(fd), lock.stat()):
            raise OSError(errno.ENOLCK, "No locks available")
        return flock(fd, operation)

    monkeypatch.setattr(fcntl, "flock", no_locks)
    token = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    assert token is not None


def test_a_kept_lapse_at_the_earliest_time_is_issued_again(session):
    first = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    meta = session.worktree / ".factory" / session_writer.META_NAME
    meta.write_text(
        json.dumps({"repo": REPO, "branch": BRANCH, "expiresAt": "0001-01-01T00:00:00Z"})
    )
    again = session_writer.writer_token(session.github._gateway, session.worktree, REPO, BRANCH)
    assert again is not None and again != first


def test_a_session_starting_two_calls_at_once_keeps_one_instance(tmp_path, monkeypatch):
    worktree = tmp_path / "wt"
    worktree.mkdir()
    first = session_writer.instance(worktree)
    path = worktree / ".factory" / session_writer.INSTANCE_NAME
    looked = session_writer._kept_instance
    calls = []

    def racing(found: Path) -> str | None:  # Looks before the other call's file is linked in.
        calls.append(found)
        return None if len(calls) == 1 else looked(found)

    monkeypatch.setattr(session_writer, "_kept_instance", racing)
    assert session_writer.instance(worktree) == first
    assert path.read_text(encoding="utf-8").strip() == first
    assert len(calls) == 2  # It read the other call's instance back after the link failed.
    assert sorted(p.name for p in path.parent.iterdir()) == [session_writer.INSTANCE_NAME]


@pytest.mark.parametrize(
    "kept",
    ["no", b"\xff\xfe", None],
    ids=["not-an-instance", "not-text", "a-directory"],
)
def test_an_instance_file_it_cannot_read_stops_the_write_before_any_writer_is_issued(
    tmp_path, kept
):
    worktree = tmp_path / "wt"
    path = worktree / ".factory" / session_writer.INSTANCE_NAME
    path.parent.mkdir(parents=True)
    if kept is None:
        path.mkdir()
    else:
        path.write_bytes(kept if isinstance(kept, bytes) else kept.encode())
    with pytest.raises(WorldError, match="remove it if no session"):
        session_writer.instance(worktree)


def test_an_instance_it_cannot_keep_stops_the_write(tmp_path, monkeypatch):
    worktree = tmp_path / "wt"
    worktree.mkdir()

    def no_links(*_args):
        raise OSError("this file system has no hard links")

    monkeypatch.setattr(session_writer.os, "link", no_links)
    with pytest.raises(WorldError, match="hard links"):
        session_writer.instance(worktree)
    assert sorted(p.name for p in (worktree / ".factory").iterdir()) == []


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_an_instance_reached_through_a_linked_factory_folder_is_never_read(tmp_path):
    shared = tmp_path / "shared"
    shared.mkdir()
    (shared / session_writer.INSTANCE_NAME).write_text("a" * 24 + "\n", encoding="utf-8")
    worktree = tmp_path / "wt"
    worktree.mkdir()
    (worktree / ".factory").symlink_to(shared, target_is_directory=True)
    with pytest.raises(WorldError, match="through a link"):
        session_writer.instance(worktree)


def test_a_second_session_on_the_machine_is_refused_the_branch_another_session_writes(
    session, tmp_path
):
    other = GhGitHub(
        FakeRun({"gh repo view": json.dumps({"nameWithOwner": REPO})}),
        gateway=GatewayBridge(session.gw.client("session")),  # The machine's one session token.
    )
    elsewhere = tmp_path / "wt2"
    elsewhere.mkdir()
    session.github.use_session_writer(str(session.worktree), BRANCH)
    session.github.record_review(BRANCH, HEAD, LANES)
    other.use_session_writer(str(elsewhere), BRANCH)
    with pytest.raises(GatewayError) as refused:
        other.record_review(BRANCH, "b" * 40, LANES)
    assert refused.value.code == "WRITER_ACTIVE"
    assert "another session on this machine" in str(refused.value)
    # The first session keeps its writer: the two never take turns replacing it (#4829).
    again = session.github.record_review(BRANCH, "c" * 40, LANES)
    [held] = session.gw.call("lane", "writer-list", {"repo": REPO})["data"]["writers"]
    assert again["writer"]["id"] == held["id"] and "revokedAt" not in held
    kept = (session.worktree / ".factory" / session_writer.INSTANCE_NAME).read_text().strip()
    assert held["instance"] == kept == session_writer.instance(session.worktree)


def test_a_gateway_older_than_instances_still_issues_the_session_s_writer(session, monkeypatch):
    original = GatewayBridge.call
    asked = []

    def older(self, command, arguments=None):
        if command == "writer-issue":
            asked.append("instance" in (arguments or {}))
        if command == "writer-issue" and "instance" in (arguments or {}):
            raise GatewayError(
                "VALIDATION_ERROR",
                "writer-issue does not take instance",
                details={"unexpectedFields": ["instance"]},
            )
        return original(self, command, arguments)

    monkeypatch.setattr(GatewayBridge, "call", older)
    session.github.use_session_writer(str(session.worktree), BRANCH)
    recorded = session.github.record_review(BRANCH, HEAD, LANES)
    assert recorded["writer"]["kind"] == "session"
    assert asked == [True, False]  # Refused with the instance, then issued without it.
