"""Remote-machine hand-off (Phase 3 / Job 13): commands, refusals, lane ingestion and git refs."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from conftest import NO_OP
from handoff_failure_helper import fail_with_branch_failure

from botcore_factory import handoff
from botcore_factory.events import is_open, view
from botcore_factory.lane import step
from botcore_factory.lane_process import resume
from botcore_factory.real_world import CliGit, make_runner
from botcore_factory.world import WorldError


def _clean_git_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)


def _publish_as_lane(run, lane_host: str = "workstation") -> None:
    """Publish the fixture's own state as the lane's status, as the lane host would (#3966)."""
    state = run.store.read()
    snap = handoff.build_status_snapshot(
        run.factory(), state, "2030-01-01T00:00:00Z", lane_host=lane_host
    )
    snap["events"] = [view(event) for event in state["events"] if is_open(event)]
    run.change_world(handoffStatus=snap)


async def test_factory_cell_host_serves_all_four_handoff_commands(make_run):
    run = make_run("running", thisMachine="laptop")
    cell_host = run.host("factory-cell")
    names = set(cell_host.list_command_names())
    assert {
        "lane_handoff",
        "lane_handoff_status",
        "lane_handoff_watch",
        "lane_handoff_sync",
    } <= names
    status_res = await run.call("lane_handoff_status", cell_host)
    assert status_res.success
    assert status_res.data["host"] == {
        "id": "laptop",
        "isLaneHost": False,
        "laneHost": "workstation",
    }
    # #3966: with nothing published, this machine's own store is not shown as the lane's.
    assert status_res.data["statusPublished"] is False
    assert status_res.data["queue"] == [] and status_res.data["cells"] == []
    assert status_res.data["cellsActive"] is None and status_res.data["running"] is None


async def test_an_unpublished_status_still_lists_no_waiting_hand_offs(make_run):
    """#4166: a sender iterating handoffsWaiting gets an empty list before the lane publishes."""
    run = make_run("running", thisMachine="laptop")
    res = await run.call("lane_handoff_status", run.host("factory-cell"))
    assert res.success, res.error
    assert res.data["statusPublished"] is False
    assert res.data["handoffsWaiting"] == []


async def test_lane_handoff_queues_branch_from_remote_machine_and_records_machine(make_run):
    """#3966: with no published status, nothing is read from or admitted into this machine's
    store: a session's request stays on origin for the lane host, and a fleet cell's refuses."""
    run = make_run(
        "running",
        thisMachine="laptop",
        worktrees={
            "wt/parser": {
                "branch": "fix/parser-empty-input",
                "clean": True,
                "head": "a1b2c3d",
                "review": {"head": "a1b2c3d"},
                "prequeue": {"lint": "pass"},
                "gatePathsChanged": [],
                "files": {"pr-body.md": "Summary."},
            },
            "wt/session": {
                "branch": "feat/remote-session",
                "clean": True,
                "head": "d" * 40,
                "review": {"head": "d" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "gatePathsChanged": [],
            },
        },
    )
    cell_host = run.host("factory-cell")
    local_before = run.store.read()
    res = await run.call(
        "lane_handoff", worktree="wt/session", title="feat: remote session", session=True
    )
    assert res.success, res.error
    data = res.data
    assert data["state"] == "sent"
    assert data["position"] is None
    assert data["statusPublished"] is False
    assert data["head"] == "d" * 40
    assert data["handedOff"] is True
    assert data["machine"] == "laptop"
    assert data["laneHost"] == "workstation"
    assert "position is unknown" in res.reasoning
    # Queue ref and the request are on origin; this machine's store admitted nothing.
    refs = {r["branch"]: r["head"] for r in run.world_data()["originQueueRefs"]}
    assert refs["feat/remote-session"] == "d" * 40
    inbox = run.world_data()["handoffInbox"]
    assert [req["branch"] for req in inbox.values()] == ["feat/remote-session"]
    after = run.store.read()
    assert after["queue"] == local_before["queue"]
    assert after["held"] == local_before["held"]
    assert after["cells"] == local_before["cells"]

    # Nor does it hand back this machine's own events as the lane's.
    with run.store.update("stale local event") as state:
        state["events"].append(
            {
                "id": "ev-stale",
                "type": "ejected",
                "branch": "feat/remote-session",
                "machine": "laptop",
                "reason": "final-failed",
                "open": True,
            }
        )
    watched = await run.call("lane_handoff_watch", cell_host, consumer="laptop", timeout_ms=0)
    assert watched.success, watched.error
    assert watched.data == {"events": [], "timedOut": True}

    # The lane host, with its own store, ingests the request on its next step.
    lane_run = make_run("running", thisMachine="workstation")
    lane_run.change_world(handoffInbox=inbox, originQueueRefs=run.world_data()["originQueueRefs"])
    actions = step(lane_run.factory())
    assert any("ingested handoff feat/remote-session from laptop" in a for a in actions)
    entry = next(e for e in lane_run.store.read()["queue"] if e["branch"] == "feat/remote-session")
    assert entry["head"] == "d" * 40 and entry["machine"] == "laptop"


async def test_a_fleet_handoff_without_a_published_status_refuses_and_writes_nothing(make_run):
    """#3966/#3937 review: a fleet cell is registered on the lane host, so with nothing published
    this machine's own (stale) cell is never taken as the lane's."""
    run = make_run("running", thisMachine="laptop")
    before = run.snapshot()
    fleet = await run.call(
        "lane_handoff", run.host("factory-cell"), worktree="wt/parser", body_file="pr-body.md"
    )
    assert fleet.error.code == "STATUS_NOT_PUBLISHED"
    assert "statusPublished" in fleet.error.suggestion
    assert run.snapshot() == before


async def test_lane_handoff_delegates_on_lane_host_and_refuses_when_no_host_set(make_run):
    on_host = make_run("running", thisMachine="workstation")
    res = await on_host.call(
        "lane_handoff",
        worktree="wt/parser",
        title="On host",
        body_file="pr-body.md",
    )
    assert res.success, res.error
    assert res.data["state"] == "queued"
    assert res.data["position"] == 3

    no_host = make_run("running", thisMachine="laptop", laneHost=None)
    before = no_host.snapshot()
    refused = await no_host.call("lane_handoff", worktree="wt/parser")
    assert not refused.success
    assert refused.error.code == "HOST_NOT_SET"
    assert "lane-host-set" in refused.error.suggestion
    assert no_host.snapshot() == before


@pytest.mark.parametrize(
    "fixture,overrides,worktree,code",
    [
        ("running", {"thisMachine": "laptop"}, "wt/none", "NOT_FOUND"),
        ("running", {"thisMachine": "laptop"}, "wt/stray", "NOT_FOUND"),
        ("running", {"thisMachine": "laptop"}, "wt/half-done", "DIRTY_WORKTREE"),
        ("running", {"thisMachine": "laptop"}, "wt/unreviewed", "REVIEW_MISSING"),
        ("ejected", {"thisMachine": "laptop"}, "wt/type-slip", "PREQUEUE_FAILED"),
        ("ejected", {"thisMachine": "laptop"}, "wt/loosened", "GATE_EDIT_IN_REPAIR"),
    ],
)
async def test_lane_handoff_refuses_before_writing_anything(
    make_run, fixture, overrides, worktree, code
):
    run = make_run(fixture, **overrides)
    _publish_as_lane(run)
    before = run.snapshot()
    res = await run.call("lane_handoff", worktree=worktree)
    assert not res.success
    assert res.error.code == code
    assert run.snapshot() == before


async def test_lane_handoff_refuses_write_failed_when_inbox_push_fails(make_run):
    run = make_run(
        "running",
        thisMachine="laptop",
        outcomes={"handoffInbox": {"fix/parser-empty-input": "fail: network down"}},
    )
    _publish_as_lane(run)
    before = run.snapshot()
    res = await run.call("lane_handoff", worktree="wt/parser", title="t", body_file="pr-body.md")
    assert not res.success
    assert res.error.code == "WRITE_FAILED"
    assert "lane-handoff" in res.error.suggestion
    assert run.snapshot() == before


async def test_lane_handoff_watch_filters_to_this_machine_and_delivers_once(make_run):
    # On the lane host the watch reads the lane's own store (off it, the published status).
    run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="laptop",
        events=[
            {
                "id": "ev-20",
                "type": "ejected",
                "branch": "fix/remote-docs",
                "machine": "laptop",
                "reason": "final-failed",
                "detail": "FAIL docs links",
                "logPath": "attempts/fix-remote-docs-1.log",
                "deliveredTo": [],
                "open": True,
            },
            {
                "id": "ev-21",
                "type": "ejected",
                "branch": "fix/other-machine",
                "machine": "mini",
                "reason": "final-failed",
                "detail": "FAIL other",
                "logPath": "attempts/fix-other-machine-1.log",
                "deliveredTo": [],
                "open": True,
            },
        ],
    )
    first = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert first.success
    assert [e["id"] for e in first.data["events"]] == ["ev-20"]
    assert first.data["events"][0]["machine"] == "laptop"

    second = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert second.success
    assert second.data == {"events": [], "timedOut": True}

    bad_consumer = await run.call("lane_handoff_watch", consumer="   ", timeout_ms=0)
    assert not bad_consumer.success and bad_consumer.error.code == "VALIDATION_ERROR"
    bad_timeout = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=-5)
    assert not bad_timeout.success and bad_timeout.error.code == "VALIDATION_ERROR"


async def test_lane_handoff_sync_refuses_unknown_branch_and_sanitizes_unsafe_log_path(make_run):
    run = make_run("running", thisMachine="laptop")
    missing = await run.call("lane_handoff_sync", worktree="wt/parser")
    assert not missing.success
    assert missing.error.code == "NOT_FOUND"
    assert "lane-handoff-status" in missing.error.suggestion

    # Crafted traversal logPath from remote ref must be sanitized inside store attempts/.
    run.change_world(
        handoffEjected={
            "fix/parser-empty-input": {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "laneHead": "lane1234",
                "attempt": 2,
                "cause": "final-failed",
                "detail": "FAIL test_x",
                "logPath": "../../etc/passwd",
                "logText": "FAIL test_x\n",
                "laneRef": "refs/factory/lane/fix/parser-empty-input",
            }
        }
    )
    synced = await run.call("lane_handoff_sync", worktree="wt/parser")
    assert synced.success, synced.error
    assert synced.data["head"] == "lane1234"
    assert synced.data["logPath"] == "attempts/fix-parser-empty-input-2.log"
    assert synced.data["laneRef"] == "refs/factory/lane/fix/parser-empty-input"
    written = run.store.root / "attempts" / "fix-parser-empty-input-2.log"
    assert written.read_text(encoding="utf-8") == "FAIL test_x\n"


async def test_two_machine_snapshot_inbox_ingestion_body_text_and_ejection_sync(make_run):
    """Simulate a lane host and remote machine communicating only through origin refs."""
    lane_run = make_run(
        "running",
        thisMachine="workstation",
        outcomes={"validate": {"fix/parser-empty-input": "fail: FAIL parser edge case"}},
    )
    # 1. Lane host runs a step and publishes public-safe status snapshot to origin.
    lane_factory = lane_run.factory()
    with lane_run.store.update("publish") as state:
        assert handoff.maybe_publish_status(lane_factory, state, "2030-01-01T00:00:00Z", force=True)
        # Calling again with identical state is a no-op (digest-gated).
        assert not handoff.maybe_publish_status(lane_factory, state, "2030-01-01T00:01:00Z")
    published = lane_run.world_data()["handoffStatus"]
    assert published["cellsActive"] == 5
    assert len(published["queue"]) == 2
    # Public repo privacy: no thread ids or worktree paths leak into origin status snapshot.
    for cell in published["cells"]:
        assert "thread" not in cell
        assert "worktree" not in cell

    # 2. Remote machine (its own empty StateStore!) reads status snapshot and hands off branch.
    remote_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=published,
        worktrees={
            "wt/parser": {
                "branch": "fix/parser-empty-input",
                "clean": True,
                "head": "a1b2c3d",
                "review": {"head": "a1b2c3d"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "gatePathsChanged": [],
                "files": {"pr-body.md": "Summary from laptop worktree."},
            }
        },
    )
    remote_status = await remote_run.call("lane_handoff_status")
    assert remote_status.success
    assert remote_status.data["cellsActive"] == 5
    assert len(remote_status.data["queue"]) == 2

    handed = await remote_run.call(
        "lane_handoff",
        worktree="wt/parser",
        title="Accept empty parser input",
        body_file="pr-body.md",
    )
    assert handed.success, handed.error
    assert handed.data["handedOff"] is True
    assert handed.data["state"] == "queued"
    assert handed.data["position"] == 3
    inbox = remote_run.world_data()["handoffInbox"]
    assert len(inbox) == 1
    req = next(iter(inbox.values()))
    assert req["branch"] == "fix/parser-empty-input"
    assert req["machine"] == "laptop"
    assert req["body"] == "Summary from laptop worktree."

    # 3. Transfer origin inbox ref to lane host and step: lane ingests it, preserves bodyText,
    #    deletes the inbox ref, runs validation, ejects and publishes artifacts + status.
    lane_run.change_world(handoffInbox=inbox)
    actions = step(lane_run.factory())
    assert any("ingested handoff fix/parser-empty-input from laptop" in a for a in actions)
    assert lane_run.world_data()["handoffInbox"] == {}
    ingested_entry = next(
        e for e in lane_run.store.read()["queue"] if e["branch"] == "fix/parser-empty-input"
    )
    assert ingested_entry["bodyText"] == "Summary from laptop worktree."
    assert ingested_entry["machine"] == "laptop"

    # Eject the ingested branch directly through StepBase.eject via a failed validation step.
    with lane_run.store.update("drop-ahead") as state:
        state["queue"] = [e for e in state["queue"] if e["branch"] == "fix/parser-empty-input"]
    step(lane_run.factory())  # start validation
    step(lane_run.factory())  # poll validation -> ejects + publishes handoffEjected + status

    ejected_map = lane_run.world_data()["handoffEjected"]
    assert "fix/parser-empty-input" in ejected_map
    assert ejected_map["fix/parser-empty-input"]["cause"] == "final-failed"

    # 4. Remote machine watches events from published status snapshot and syncs the ejection.
    remote_run.change_world(
        handoffStatus=lane_run.world_data()["handoffStatus"],
        handoffEjected=ejected_map,
    )
    watched = await remote_run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert watched.success, watched.error
    assert any(
        e["type"] == "ejected" and e["branch"] == "fix/parser-empty-input"
        for e in watched.data["events"]
    )
    # Second watch for same consumer sees nothing new (tracked locally in handoffDelivered).
    again = await remote_run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert again.success and again.data == {"events": [], "timedOut": True}

    synced = await remote_run.call("lane_handoff_sync", worktree="wt/parser")
    assert synced.success, synced.error
    assert synced.data["branch"] == "fix/parser-empty-input"
    assert synced.data["cause"] == "final-failed"
    assert synced.data["logPath"].startswith("attempts/")


def test_real_cli_git_handoff_refs_round_trip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Exercise CliGit's real refs/factory/inbox/* and refs/factory/handoff/* round-trip."""
    _clean_git_env(monkeypatch)
    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)
    origin = tmp_path / "origin.git"
    lane_repo = tmp_path / "lane"
    cell_repo = tmp_path / "cell"

    init_run = make_runner(str(tmp_path))
    init_run(["git", "init", "--bare", "--initial-branch=main", str(origin)])

    lane_repo.mkdir()
    lane_run = make_runner(str(lane_repo))
    lane_run(["git", "init", "--initial-branch=main"])
    lane_run(["git", "config", "user.name", "Owner"])
    lane_run(["git", "config", "user.email", "owner@example.com"])
    (lane_repo / "README.md").write_text("base\n", encoding="utf-8")
    lane_run(["git", "add", "README.md"])
    lane_run(["git", "commit", "-m", "initial"])
    lane_run(["git", "remote", "add", "origin", str(origin)])
    lane_run(["git", "push", "origin", "main"])

    init_run(["git", "clone", str(origin), str(cell_repo)])
    cell_run = make_runner(str(cell_repo))
    cell_run(["git", "config", "user.name", "Owner"])
    cell_run(["git", "config", "user.email", "owner@example.com"])
    cell_run(["git", "checkout", "-b", "fix/remote-branch"])
    (cell_repo / "fix.txt").write_text("fixed\n", encoding="utf-8")
    cell_run(["git", "add", "fix.txt"])
    cell_run(["git", "commit", "-m", "fix: remote change"])
    head = cell_run(["git", "rev-parse", "HEAD"]).strip()

    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin)
    lane_git = CliGit(lane_run, str(lane_repo), gateway=gw.client("lane"), repository=gw.repo)
    cell_git = CliGit(cell_run, str(cell_repo), gateway=gw.client("cell"), repository=gw.repo)

    # Empty state before anything is published.
    assert lane_git.handoff_inbox() == []
    assert cell_git.handoff_status() is None
    assert cell_git.fetch_handoff_sync(str(cell_repo), "fix/remote-branch") is None

    # 1. Lane publishes status snapshot; remote reads it.
    snapshot = {
        "laneHost": "host-lane",
        "running": True,
        "cellsActive": 1,
        "queue": [],
        "cells": [],
    }
    lane_git.publish_handoff_status(snapshot)
    assert cell_git.handoff_status() == snapshot

    # 2. Remote pushes handoff inbox + queue ref; lane reads and deletes it.
    # The gateway stamps the authenticated route into the published request.json.
    payload = {"id": "req-1", "branch": "fix/remote-branch", "head": head, "machine": "host-cell"}
    cell_git.push_handoff_inbox(str(cell_repo), "req-1", "fix/remote-branch", head, payload)
    inbox = lane_git.handoff_inbox()
    assert inbox == [{**payload, "gatewayRoute": "cell"}]
    assert lane_git.queue_refs() == [{"branch": "fix/remote-branch", "head": head}]
    lane_git.delete_handoff_inbox("req-1")
    assert lane_git.handoff_inbox() == []

    # 3. Lane publishes ejection metadata + log + branch commit; remote syncs it safely.
    slot_path = lane_git.prepare_slot("1", "fix/remote-branch", head)
    lane_git.publish_handoff_ejection(
        "fix/remote-branch",
        head,
        {
            "branch": "fix/remote-branch",
            "head": head,
            "attempt": 1,
            "cause": "final-failed",
            "detail": "FAIL unit",
            "logPath": "attempts/fix-remote-branch-1.log",
        },
        "FAIL unit\nline 2\n",
        slot_path=slot_path,
    )
    synced = cell_git.fetch_handoff_sync(str(cell_repo), "fix/remote-branch")
    assert synced is not None
    assert synced["laneHead"] == head
    assert synced["laneRef"] == "refs/factory/lane/fix/remote-branch"
    assert synced["logText"] == "FAIL unit\nline 2\n"
    assert cell_run(["git", "rev-parse", "refs/factory/lane/fix/remote-branch"]).strip() == head

    # 4. Unsafe ref components are refused before invoking git.
    for bad in ("../escape", "-flag", "a..b", "has space", "a/.hidden", "a/b.", "a/b.lock"):
        with pytest.raises(WorldError, match="Invalid factory ref component"):
            cell_git.delete_handoff_inbox(bad)
    with pytest.raises(WorldError, match="Invalid factory ref component"):
        cell_git.push_handoff_inbox(str(cell_repo), "a/b", "fix/remote-branch", head, payload)
    with pytest.raises(WorldError, match="Invalid commit SHA"):
        cell_git.push_handoff_inbox(str(cell_repo), "req-2", "fix/remote-branch", "-bad", payload)

    # 5. Deleting ejection refs removes both ejected and branch refs on origin.
    lane_git.delete_handoff_ejection("fix/remote-branch")
    assert cell_git.fetch_handoff_sync(str(cell_repo), "fix/remote-branch") is None


async def test_step_publishes_initial_status_snapshot_without_force(make_run):
    """A plain lane step on the lane host publishes refs/factory/handoff/status (no force)."""
    lane_run = make_run("running", thisMachine="workstation")
    step(lane_run.factory())
    published = lane_run.world_data().get("handoffStatus")
    assert isinstance(published, dict)
    assert published["cellsActive"] == 5

    # A fresh remote machine with an empty local store can immediately read status and hand off.
    remote_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=published,
        worktrees={
            "wt/parser": {
                "branch": "fix/parser-empty-input",
                "clean": True,
                "head": "a1b2c3d",
                "review": {"head": "a1b2c3d"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "gatePathsChanged": [],
                "files": {"pr-body.md": "Body"},
            }
        },
    )
    handed = await remote_run.call(
        "lane_handoff", worktree="wt/parser", title="Parser", body_file="pr-body.md"
    )
    assert handed.success, handed.error
    assert handed.data["handedOff"] is True


def test_public_refs_redact_home_paths_and_tokens_and_exclude_local_events(make_run):
    """Public refs never leak local-host events, home paths, tokens, or local plan stems."""
    home = str(Path.home())
    secret = "ghp_1234567890abcdef1234567890"
    lane_run = make_run(
        "running",
        thisMachine="workstation",
        events=[
            {
                "id": "ev-local",
                "type": "ejected",
                "branch": "fix/parser-empty-input",
                "machine": "workstation",
                "reason": "review-unverified",
                "detail": f"Worktree {home}/secret/wt is gone",
                "lines": [f"token {secret}"],
                "open": True,
                "deliveredTo": [],
            },
            {
                "id": "ev-remote",
                "type": "ejected",
                "branch": "fix/remote-cell",
                "machine": "laptop",
                "reason": "final-failed",
                "detail": f"Failed under {home}/work with Bearer topsecret123",
                "lines": [f"see {home}/logs and {secret}"],
                "open": True,
                "deliveredTo": [],
            },
        ],
    )
    with lane_run.store.update("cell-meta") as state:
        state["cells"][0]["improvement"] = True
        state["cells"][0]["gateChangeApproved"] = {"head": "a1b2c3d"}
        snap = handoff.build_status_snapshot(lane_run.factory(), state, "2030-01-01T00:00:00Z")
    # Local event excluded; remote event kept and redacted.
    assert [e["id"] for e in snap["events"]] == ["ev-remote"]
    ev = snap["events"][0]
    assert home not in ev["detail"] and "topsecret123" not in ev["detail"]
    assert "<home>" in ev["detail"] and "Bearer <redacted>" in ev["detail"]
    assert home not in ev["lines"][0] and secret not in ev["lines"][0]
    # Cell snapshot drops local plan stem and keeps improvement + gateChangeApproved.
    cell0 = snap["cells"][0]
    assert "plan" not in cell0
    assert cell0["improvement"] is True
    assert cell0["gateChangeApproved"] == {"head": "a1b2c3d"}

    # Remote ejection publishes redacted fallback_text when no log file exists on disk.
    handoff.publish_remote_ejection(
        lane_run.factory(),
        {"branch": "fix/remote-cell", "head": "a1b2c3d", "attempt": 1},
        {"branch": "fix/remote-cell", "machine": "laptop"},
        cause="conflict",
        detail=f"Conflict at {home}/repo ({secret})",
        log_rel=None,
        at="2030-01-01T00:00:00Z",
        fallback_text=f"CONFLICT {home}/repo Authorization: Bearer tok999\n",
    )
    ej = lane_run.world_data()["handoffEjected"]["fix/remote-cell"]
    assert home not in ej["detail"] and secret not in ej["detail"]
    assert home not in ej["logText"] and "tok999" not in ej["logText"]
    assert "<home>" in ej["logText"] and "<redacted>" in ej["logText"]


async def test_handoff_watch_uses_remote_poll_interval_and_avoids_lock_writes_when_seen(
    make_run, monkeypatch
):
    """Snapshot-mode watch polls at >= 5 s and skips state.lock writes for already-seen events."""
    snap = {
        "laneHost": "workstation",
        "running": True,
        "cellsActive": 1,
        "queue": [],
        "cells": [],
        "events": [
            {
                "id": "ev-99",
                "type": "ejected",
                "branch": "fix/remote-docs",
                "machine": "laptop",
                "reason": "final-failed",
                "open": True,
            }
        ],
    }
    remote_run = make_run("fresh", thisMachine="laptop", laneHost="workstation", handoffStatus=snap)
    first = await remote_run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert first.success and [e["id"] for e in first.data["events"]] == ["ev-99"]

    sleeps: list[float] = []
    updates = 0
    real_update = remote_run.store.update

    def counting_update(*args, **kwargs):
        nonlocal updates
        updates += 1
        return real_update(*args, **kwargs)

    now_box = [0.0]

    def fake_monotonic() -> float:
        return now_box[0]

    def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        now_box[0] += seconds

    monkeypatch.setattr(remote_run.store, "update", counting_update)
    monkeypatch.setattr(handoff.time, "monotonic", fake_monotonic)
    monkeypatch.setattr(handoff.time, "sleep", fake_sleep)

    factory = remote_run.factory()
    res = handoff.lane_handoff_watch(factory, "laptop", timeout_ms=6000)
    assert res == {"events": [], "timedOut": True}
    assert updates == 0
    assert sleeps and sleeps[0] >= handoff.REMOTE_POLL_SECONDS


def test_ingest_inbox_ordering_bad_sha_malformed_and_retry_idempotency(
    make_run, tmp_path, monkeypatch
):
    """Inbox ingestion sorts by requestedAt, drops malformed/bad SHAs and is idempotent."""
    lane_run = make_run("running", thisMachine="workstation")
    # Lexicographically ffff1111 > 00002222, but 00002222 is newer: 00002222 must win.
    lane_run.change_world(
        handoffInbox={
            "bad-json": {"id": "bad-json", "_malformed": "invalid JSON"},
            "bad-sha": {
                "id": "bad-sha",
                "branch": "fix/parser-empty-input",
                "head": "-flag-inject",
                "machine": "laptop",
                "requestedAt": "2030-01-01T00:00:01Z",
            },
            "req-older": {
                "id": "req-older",
                "branch": "fix/parser-empty-input",
                "head": "ffff1111",
                "machine": "laptop",
                "requestedAt": "2030-01-01T00:00:02Z",
            },
            "req-newer": {
                "id": "req-newer",
                "branch": "fix/parser-empty-input",
                "head": "00002222",
                "machine": "laptop",
                "requestedAt": "2030-01-01T00:00:03Z",
            },
        }
    )
    with lane_run.store.update("ingest") as state:
        actions: list[str] = []
        count = handoff.ingest_inbox(lane_run.factory(), state, "2030-01-01T00:00:05Z", actions)
    assert count == 1
    entry = next(
        e for e in lane_run.store.read()["queue"] if e["branch"] == "fix/parser-empty-input"
    )
    assert entry["head"] == "00002222"
    assert lane_run.world_data()["handoffInbox"] == {}

    # If delete_handoff_inbox fails and the same req-newer remains, next tick does NOT re-admit.
    lane_run.change_world(
        handoffInbox={
            "req-newer": {
                "id": "req-newer",
                "branch": "fix/parser-empty-input",
                "head": "00002222",
                "machine": "laptop",
                "requestedAt": "2030-01-01T00:00:03Z",
            }
        }
    )
    with lane_run.store.update("re-ingest") as state:
        entry = next(e for e in state["queue"] if e["branch"] == "fix/parser-empty-input")
        entry["state"] = "validating"
        actions = []
        assert handoff.ingest_inbox(lane_run.factory(), state, "2030-01-01T00:00:10Z", actions) == 0
        assert entry["state"] == "validating"
        assert entry["attempt"] == 1

    # Real CliGit isolates a corrupt inbox ref and overrides spoofed JSON id with the ref name.
    _clean_git_env(monkeypatch)
    origin, repo = tmp_path / "o.git", tmp_path / "r"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    repo.mkdir()
    run = make_runner(str(repo))
    run(["git", "init", "--initial-branch=main"])
    run(["git", "config", "user.name", "Owner"])
    run(["git", "config", "user.email", "owner@example.com"])
    run(["git", "commit", "--allow-empty", "-m", "init"])
    head = run(["git", "rev-parse", "HEAD"]).strip()
    run(["git", "remote", "add", "origin", str(origin)])
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin)
    git = CliGit(run, str(repo), gateway=gw.client("cell"), repository=gw.repo)
    git.push_handoff_inbox(
        str(repo), "real-id", "fix/ok", head, {"id": "spoofed-id", "branch": "fix/ok", "head": head}
    )
    bad_blob = run(["git", "-C", str(repo), "hash-object", "-w", "--stdin"], "[1, 2, 3]").strip()
    bad_tree = run(
        ["git", "-C", str(repo), "mktree"], f"100644 blob {bad_blob}\trequest.json\n"
    ).strip()
    bad_commit = run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=botcore-factory",
            "-c",
            "user.email=factory@localhost",
            "commit-tree",
            bad_tree,
            "-m",
            "corrupt",
        ]
    ).strip()
    run(["git", "push", "--force", "--quiet", "origin", f"{bad_commit}:refs/factory/inbox/bad-ref"])
    inbox = git.handoff_inbox()
    by_id = {item["id"]: item for item in inbox}
    assert "real-id" in by_id and by_id["real-id"]["branch"] == "fix/ok"
    assert "bad-ref" in by_id and "_malformed" in by_id["bad-ref"]


def test_remote_review_verified_handles_stale_worktree_missing_record_and_trouble(make_run):
    """Remote review verification ignores stale local worktrees and separates LaneTrouble."""
    lane_run = make_run("running", thisMachine="workstation")
    # Put a stale local worktree AND stale cell reviewRecord on the cell, then queue a remote
    # handoff entry with NO reviewRecord: must eject review-unverified (not inherit stale data).
    with lane_run.store.update("seed-missing") as state:
        cell = next(c for c in state["cells"] if c["branch"] == "fix/parser-empty-input")
        cell["worktree"] = "wt/parser"
        cell["reviewRecord"] = '{"head": "a1b2c3d"}'
        state["queue"] = [
            {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "state": "queued",
                "attempt": 1,
                "handoff": True,
                "issues": [101],
            }
        ]
    step(lane_run.factory())
    ejected = [e for e in lane_run.store.read()["events"] if e.get("type") == "ejected"]
    assert ejected and ejected[-1]["reason"] == "review-unverified"

    # Transient prepare_slot error must pause the lane (LaneTrouble), NOT eject the branch.
    trouble_run = make_run(
        "running",
        thisMachine="workstation",
        outcomes={"prepare": {"fix/parser-empty-input": "fail: network timeout"}},
    )
    with trouble_run.store.update("seed-trouble") as state:
        state["queue"] = [
            {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "state": "queued",
                "attempt": 1,
                "handoff": True,
                "reviewRecord": '{"head": "a1b2c3d"}',
                "issues": [101],
            }
        ]
    step(trouble_run.factory())
    assert trouble_run.store.read()["lane"]["paused"] is True
    assert not [e for e in trouble_run.store.read()["events"] if e.get("type") == "ejected"]

    # BAD_REVISION error from prepare_slot ejects as review-unverified without pausing.
    bad_rev_run = make_run(
        "running",
        thisMachine="workstation",
        outcomes={"prepare": {"fix/parser-empty-input": "fail: bad object a1b2c3d"}},
    )
    with bad_rev_run.store.update("seed-bad-rev") as state:
        state["queue"] = [
            {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "state": "queued",
                "attempt": 1,
                "handoff": True,
                "reviewRecord": '{"head": "a1b2c3d"}',
                "issues": [101],
            }
        ]
    step(bad_rev_run.factory())
    assert bad_rev_run.store.read()["lane"]["paused"] is False
    ejected = [e for e in bad_rev_run.store.read()["events"] if e.get("type") == "ejected"]
    assert ejected and ejected[-1]["reason"] == "review-unverified"


async def test_handoff_drop_cleanup_sync_hardening_and_merge_queued(make_run):
    """lane-drop clears ejection refs; sync handles NUL/bad attempt/huge logs; MERGE_QUEUED."""
    run = make_run(
        "running",
        thisMachine="laptop",
        handoffEjected={
            "fix/parser-empty-input": {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "laneHead": "a1b2c3d",
                "attempt": "not-a-number",
                "cause": "final-failed",
                "detail": "FAIL",
                "logPath": "attempts/bad\x00name.log",
                "logText": "x" * (handoff.MAX_HANDOFF_LOG_BYTES + 1024),
            }
        },
    )
    synced = await run.call("lane_handoff_sync", worktree="wt/parser")
    assert synced.success, synced.error
    assert synced.data["logPath"] == "attempts/fix-parser-empty-input-1.log"
    saved = run.store.root / "attempts" / "fix-parser-empty-input-1.log"
    assert len(saved.read_bytes()) <= handoff.MAX_HANDOFF_LOG_BYTES

    dropped = await run.call("lane_drop", branch="fix/parser-empty-input", reason="Done")
    assert dropped.success
    assert "fix/parser-empty-input" not in run.world_data().get("handoffEjected", {})

    # MERGE_QUEUED refusal in lane_handoff, read from the lane's published status.
    mq_run = make_run(
        "running",
        thisMachine="laptop",
        handoffStatus={
            "laneHost": "workstation",
            "queue": [
                {"branch": "fix/parser-empty-input", "head": "a1b2c3d", "state": "merge-queued"}
            ],
            "cells": [{"branch": "fix/parser-empty-input", "issues": [101], "machine": "laptop"}],
        },
    )
    refused = await mq_run.call("lane_handoff", worktree="wt/parser")
    assert not refused.success and refused.error.code == "MERGE_QUEUED"


def test_maybe_publish_status_skips_github_on_unchanged_ticks(make_run):
    """Unchanged ticks check the digest before calling get_variable (zero gh calls)."""
    lane_run = make_run("running", thisMachine="workstation")
    factory = lane_run.factory()
    calls = 0
    real_get_var = factory.world.github.get_variable

    def counting_get_var(name: str):
        nonlocal calls
        calls += 1
        return real_get_var(name)

    factory.world.github.get_variable = counting_get_var  # type: ignore[method-assign]
    with lane_run.store.update("pub-1") as state:
        assert handoff.maybe_publish_status(factory, state, "2030-01-01T00:00:00Z") is True
    assert calls == 1  # Exactly one variable read on actual publish (never two).
    with lane_run.store.update("pub-2") as state:
        assert handoff.maybe_publish_status(factory, state, "2030-01-01T00:00:05Z") is False
    assert calls == 1  # Zero GitHub reads when digest is unchanged.


def test_run_loop_polls_handoff_inbox_every_sixth_tick(make_run, monkeypatch):
    """lane_process.run_loop polls the remote hand-off inbox on ticks 0 and 6 only."""
    from botcore_factory import lane_process
    from botcore_factory.fixture_world import FIXTURE_LANE_PID
    from botcore_factory.lock import HostLock

    run = make_run("running", lane={"running": False})
    HostLock(run.store.root.parent / "lane.lock", run.factory().world.processes).release(
        FIXTURE_LANE_PID
    )
    seen: list[bool] = []

    def record_step(factory, *, poll_inbox: bool = True):
        seen.append(poll_inbox)
        return []

    monkeypatch.setattr(lane_process, "step", record_step)
    lane_process.run_loop(run.factory(), steps=7, sleep=lambda _: None, poll=0)
    assert seen == [True, False, False, False, False, False, True]


def test_read_only_cell_handoff_and_queue_cleanup_never_run_git_push(tmp_path, monkeypatch):
    """lushly-dev/afd#3608: a read-only cell/session with zero git push permission hands off
    its branch and inbox entry through the gateway, and the lane/foreman publish status,
    ejection refs, and delete inbox/ejection/queue refs without ever invoking git push."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.world import GatewayError, GatewayUnavailable

    _clean_git_env(monkeypatch)
    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)
    origin = tmp_path / "origin.git"
    lane_repo = tmp_path / "lane"
    cell_repo = tmp_path / "cell"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])

    seed = tmp_path / "seed"
    init(["git", "clone", str(origin), str(seed)])
    seed_run = make_runner(str(seed))
    seed_run(["git", "config", "user.name", "Owner"])
    seed_run(["git", "config", "user.email", "owner@example.com"])
    (seed / "README.md").write_text("base\n", encoding="utf-8")
    seed_run(["git", "add", "."])
    seed_run(["git", "commit", "-m", "chore: base"])
    seed_run(["git", "branch", "-M", "main"])
    seed_run(["git", "push", "-u", "origin", "main"])

    init(["git", "clone", str(origin), str(lane_repo)])
    init(["git", "clone", str(origin), str(cell_repo)])
    cell_raw = make_runner(str(cell_repo))
    cell_raw(["git", "config", "user.name", "Owner"])
    cell_raw(["git", "config", "user.email", "owner@example.com"])
    cell_raw(["git", "checkout", "-b", "fix/ro-cell"])
    (cell_repo / "work.txt").write_text("feature\n", encoding="utf-8")
    cell_raw(["git", "add", "work.txt"])
    cell_raw(["git", "commit", "-m", "feat: read-only cell change"])
    head = cell_raw(["git", "rev-parse", "HEAD"]).strip()

    def block_git_push(inner):
        def guarded(args, stdin=None, check=True):
            if args and args[0] == "git" and "push" in args:
                raise AssertionError(f"Direct git push must not run under #3608: {args}")
            return inner(args, stdin, check)

        return guarded

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    cell_git = CliGit(
        block_git_push(cell_raw), str(cell_repo), gateway=gw.client("cell"), repository=gw.repo
    )
    session_git = CliGit(
        block_git_push(cell_raw), str(cell_repo), gateway=gw.client("session"), repository=gw.repo
    )
    lane_raw = make_runner(str(lane_repo))
    lane_git = CliGit(
        block_git_push(lane_raw), str(lane_repo), gateway=gw.client("lane"), repository=gw.repo
    )
    foreman_git = CliGit(
        block_git_push(lane_raw), str(lane_repo), gateway=gw.client("foreman"), repository=gw.repo
    )

    # Cell and session both hand off cleanly with direct git push blocked.
    payload = {"branch": "fix/ro-cell", "head": head, "machine": "laptop"}
    cell_git.push_handoff_inbox(str(cell_repo), "req-cell", "fix/ro-cell", head, payload)
    session_git.push_handoff_inbox(str(cell_repo), "req-session", "fix/ro-cell", head, payload)

    inbox = lane_git.handoff_inbox()
    assert {item["id"] for item in inbox} == {"req-cell", "req-session"}
    lane_git.delete_handoff_inbox("req-cell")
    lane_git.delete_handoff_inbox("req-session")
    assert lane_git.handoff_inbox() == []

    # Lane publishes status and ejection (including branch commit) through the gateway.
    lane_git.publish_handoff_status({"laneHost": "mac-mini", "queue": []})
    assert lane_git.handoff_status() == {"laneHost": "mac-mini", "queue": []}

    lane_git.publish_handoff_ejection(
        "fix/ro-cell",
        head,
        {"branch": "fix/ro-cell", "cause": "tests-failed"},
        "pytest failed\n",
        slot_path=str(cell_repo),
    )
    # Verify the handoff branch ref itself was pushed directly to origin (not only queue fallback).
    assert (
        init(
            [
                "git",
                "--git-dir",
                str(origin),
                "rev-parse",
                "refs/factory/handoff/branches/fix/ro-cell",
            ]
        ).strip()
        == head
    )
    synced = cell_git.fetch_handoff_sync(str(cell_repo), "fix/ro-cell")
    assert synced is not None
    assert synced["cause"] == "tests-failed"
    assert synced["laneHead"] == head
    assert synced["logText"] == "pytest failed\n"

    # Foreman cleans up ejection and leased queue ref without running git push.
    foreman_git.delete_handoff_ejection("fix/ro-cell")
    assert cell_git.fetch_handoff_sync(str(cell_repo), "fix/ro-cell") is None
    assert (
        init(
            [
                "git",
                "--git-dir",
                str(origin),
                "for-each-ref",
                "refs/factory/handoff/branches/fix/ro-cell",
            ]
        ).strip()
        == ""
    )

    with pytest.raises(GatewayError) as stale:
        foreman_git.delete_queue_ref("fix/ro-cell", "0" * 40)
    assert stale.value.code == "HEAD_MOVED"
    foreman_git.delete_queue_ref("fix/ro-cell", head)
    assert lane_git.queue_refs() == []

    # Missing gateway configuration fails closed with GatewayUnavailable.
    unconfigured = CliGit(block_git_push(cell_raw), str(cell_repo), repository=gw.repo)
    with pytest.raises(GatewayUnavailable):
        unconfigured.push_handoff_inbox(str(cell_repo), "req-down", "fix/ro-cell", head, payload)


def test_publish_remote_ejection_redacts_gateway_secret_patterns(make_run, tmp_path, monkeypatch):
    """Opus Pass 1 B1 (#3608): redact_public redacts gateway built-in secret patterns (private
    keys, AWS keys, Slack tokens) so publish_remote_ejection succeeds through ref-publish."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    lane_run_fixture = make_run("running", thisMachine="workstation")
    base_factory = lane_run_fixture.factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    log_rel = "attempts/fix-sec-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text(
        "fixture output:\n"
        "-----BEGIN PRIVATE KEY-----\n"
        "AKIAIOSFODNN7EXAMPLE\n"
        "xoxb-1234567890-secretvalue\n",
        encoding="utf-8",
    )
    entry = {"branch": "fix/sec", "head": "a" * 40, "attempt": 1}
    cell = {"branch": "fix/sec", "machine": "laptop", "handoff": True}
    handoff.publish_remote_ejection(
        factory,
        entry,
        cell,
        cause="tests-failed",
        detail="saw -----BEGIN RSA PRIVATE KEY----- in test fixture",
        log_rel=log_rel,
        at="2030-01-01T12:00:00Z",
    )
    ref_sha = gw.raw_github.ref(gw.repo, "refs/factory/handoff/ejected/fix/sec")
    assert ref_sha is not None
    shown_log = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/sec:attempt.log",
        ]
    )
    assert "BEGIN PRIVATE KEY" not in shown_log
    assert "AKIAIOSFODNN7EXAMPLE" not in shown_log
    assert "xoxb-1234567890" not in shown_log
    assert "<redacted>" in shown_log


def test_cligit_no_longer_exposes_dead_commit_files_helper():
    """Opus Pass 1 I3 (#3608): dead production _commit_files helper is removed from handoff_git."""
    assert not hasattr(CliGit, "_commit_files")


def test_publish_remote_ejection_redacts_entire_multiline_pem_block(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 2 B1 (#3608): multiline PEM private-key blocks are redacted in full (not just
    the BEGIN line) so key body lines are never published in attempt.log."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    base_factory = make_run("running", thisMachine="workstation").factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    log_rel = "attempts/fix-pem-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text(
        "before-key-line\n"
        "-----BEGIN PRIVATE KEY-----\n"
        "FAKEKEYBODYLINE0123456789\n"
        "SECONDFAKEBODYLINE987654321\n"
        "-----END PRIVATE KEY-----\n"
        "after-key-line\n",
        encoding="utf-8",
    )
    entry = {"branch": "fix/pem", "head": "a" * 40, "attempt": 1}
    cell = {"branch": "fix/pem", "machine": "laptop", "handoff": True}
    handoff.publish_remote_ejection(
        factory,
        entry,
        cell,
        cause="tests-failed",
        detail="pem fixture failure",
        log_rel=log_rel,
        at="2030-01-01T12:00:00Z",
    )
    shown_log = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/pem:attempt.log",
        ]
    )
    assert "before-key-line" in shown_log
    assert "after-key-line" in shown_log
    assert "FAKEKEYBODYLINE0123456789" not in shown_log
    assert "SECONDFAKEBODYLINE987654321" not in shown_log
    assert "BEGIN PRIVATE KEY" not in shown_log


def test_publish_remote_ejection_retries_with_bounded_tail_on_body_too_large(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 2 B2 (#3608): when an attempt log exceeds the gateway's default 64 KiB
    bodyMaxBytes, publish_remote_ejection retries with a bounded log tail instead of dropping the
    entire ejection record."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    base_factory = make_run("running", thisMachine="workstation").factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    log_rel = "attempts/fix-biglog-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text(("x" * 70_000) + "\nTAIL_FAILURE_LINE\n", encoding="utf-8")
    entry = {"branch": "fix/biglog", "head": "a" * 40, "attempt": 1}
    cell = {"branch": "fix/biglog", "machine": "laptop", "handoff": True}
    handoff.publish_remote_ejection(
        factory,
        entry,
        cell,
        cause="tests-failed",
        detail="large log failure",
        log_rel=log_rel,
        at="2030-01-01T12:00:00Z",
    )
    assert gw.raw_github.ref(gw.repo, "refs/factory/handoff/ejected/fix/biglog") is not None
    shown_log = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/biglog:attempt.log",
        ]
    )
    assert "TAIL_FAILURE_LINE" in shown_log
    assert len(shown_log.encode("utf-8")) <= 64 * 1024


def test_step_eject_redacts_multiline_pem_from_both_ejection_json_and_attempt_log(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 3 B1 (#3608): StepBase.eject derives ejection.json's public detail from the
    redacted full log so a failing line inside a multiline PEM private key cannot leak into
    ejection.json after its BEGIN header is discarded."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.lane_base import StepBase

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    lane_fixture = make_run("running", thisMachine="workstation")
    base_factory = lane_fixture.factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    pem_output = (
        "setup ok\n"
        "-----BEGIN PRIVATE KEY-----\n"
        "Error: FAKEKEYBODYLINE0123456789\n"
        "SECONDFAKEBODYLINE987654321\n"
        "-----END PRIVATE KEY-----\n"
        "teardown ok\n"
    )
    log_rel = "attempts/fix-step-pem-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text(pem_output, encoding="utf-8")

    entry = {"branch": "fix/step-pem", "head": "b" * 40, "attempt": 1, "state": "queued"}
    cell = {"branch": "fix/step-pem", "machine": "laptop", "handoff": True, "state": "queued"}
    with factory.store.update("eject-pem-test") as state:
        state["queue"].append(entry)
        state["cells"].append(cell)
        StepBase(factory, state).eject(entry, "tests-failed", pem_output, log=log_rel)

    shown_meta = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/step-pem:ejection.json",
        ]
    )
    shown_log = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/step-pem:attempt.log",
        ]
    )
    for published in (shown_meta, shown_log):
        assert "FAKEKEYBODYLINE0123456789" not in published
        assert "SECONDFAKEBODYLINE987654321" not in published
        assert "BEGIN PRIVATE KEY" not in published


def test_publish_remote_ejection_survives_small_body_max_with_long_detail(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 3 B2 (#3608): with a small bodyMaxBytes (e.g. 1024 or 320) and a long failure
    line, publish_remote_ejection falls all the way back to empty detail and log so the ejection
    record still publishes whenever its required fields fit."""
    import json
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    for limit in (1024, 320):
        case_dir = tmp_path / f"limit-{limit}"
        origin = case_dir / "origin.git"
        repo = case_dir / "lane"
        case_dir.mkdir(parents=True)
        init = make_runner(str(case_dir))
        init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
        init(["git", "clone", str(origin), str(repo)])
        lane_run = make_runner(str(repo))
        gw = FakeGatewayHarness(
            case_dir / "gw",
            origin=origin,
            owner_emails=["owner@example.com"],
            config_extra={"body_max_bytes": limit},
        )
        real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

        base_factory = make_run("running", thisMachine="workstation").factory()
        factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

        long_failure = "Error: " + ("X" * 3_000)
        log_rel = "attempts/fix-tiny-1.log"
        log_path_full = factory.store.root / log_rel
        log_path_full.parent.mkdir(parents=True, exist_ok=True)
        log_path_full.write_text(long_failure + "\n", encoding="utf-8")

        entry = {"branch": "fix/tiny", "head": "c" * 40, "attempt": 1}
        cell = {"branch": "fix/tiny", "machine": "laptop", "handoff": True}
        handoff.publish_remote_ejection(
            factory,
            entry,
            cell,
            cause="tests-failed",
            detail=long_failure,
            log_rel=log_rel,
            at="2030-01-01T12:00:00Z",
        )
        assert gw.raw_github.ref(gw.repo, "refs/factory/handoff/ejected/fix/tiny") is not None
        meta = json.loads(
            init(
                [
                    "git",
                    "--git-dir",
                    str(origin),
                    "show",
                    "refs/factory/handoff/ejected/fix/tiny:ejection.json",
                ]
            )
        )
        assert meta["branch"] == "fix/tiny"
        assert meta["cause"] == "tests-failed"
        if limit == 320:
            assert meta["detail"] == ""


def test_publish_handoff_ejection_uploads_branch_bundle_once_across_size_retries(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 3 I1 (#3608): when ref-publish retries after BODY_TOO_LARGE, the lane branch
    bundle is uploaded once rather than rebuilt and uploaded on every retry."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    slot = tmp_path / "slot"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    lane_run(["git", "config", "user.name", "Owner"])
    lane_run(["git", "config", "user.email", "owner@example.com"])
    (repo / "README.md").write_text("base\n", encoding="utf-8")
    lane_run(["git", "add", "README.md"])
    lane_run(["git", "commit", "-m", "base"])
    lane_run(["git", "branch", "-M", "main"])
    lane_run(["git", "push", "-u", "origin", "main"])

    init(["git", "clone", str(origin), str(slot)])
    slot_run = make_runner(str(slot))
    slot_run(["git", "config", "user.name", "Owner"])
    slot_run(["git", "config", "user.email", "owner@example.com"])
    slot_run(["git", "checkout", "-b", "fix/retry-once"])
    (slot / "change.txt").write_text("work\n", encoding="utf-8")
    slot_run(["git", "add", "change.txt"])
    slot_run(["git", "commit", "-m", "slot commit"])
    slot_head = slot_run(["git", "rev-parse", "HEAD"]).strip()

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=origin,
        owner_emails=["owner@example.com"],
        config_extra={"body_max_bytes": 1024},
    )
    # Seed main into the gateway's bare mirror so bundle validation sees the base commit.
    lane_git_seed = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)
    assert lane_git_seed is not None
    gw_mirror = gw.data_dir / "mirrors" / (gw.repo.replace("/", "__") + ".git")
    gw_mirror.parent.mkdir(parents=True, exist_ok=True)
    init(["git", "clone", "--bare", str(origin), str(gw_mirror)])

    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)
    base_factory = make_run("running", thisMachine="workstation").factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    log_rel = "attempts/fix-retry-once-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text(("y" * 70_000) + "\nTAIL_ONCE\n", encoding="utf-8")

    entry = {"branch": "fix/retry-once", "head": slot_head, "attempt": 1, "path": str(slot)}
    cell = {"branch": "fix/retry-once", "machine": "laptop", "handoff": True}
    handoff.publish_remote_ejection(
        factory,
        entry,
        cell,
        cause="tests-failed",
        detail="retry once detail",
        log_rel=log_rel,
        at="2030-01-01T12:00:00Z",
    )
    assert gw.raw_github.ref(gw.repo, "refs/factory/handoff/ejected/fix/retry-once") is not None
    assert gw.raw_github.ref(gw.repo, "refs/factory/handoff/branches/fix/retry-once") == slot_head
    branch_pushes = [c for c in gw.calls if c[1] == "branch-push"]
    ref_publishes = [c for c in gw.calls if c[1] == "ref-publish"]
    assert len(gw.uploads_log) == 1
    assert len(branch_pushes) == 1
    assert len(ref_publishes) > 1


def test_publish_remote_ejection_uses_compact_json_at_tight_body_max_boundary(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 4 B1 (#3608): when indented empty-detail JSON exceeds bodyMaxBytes (e.g. 270 B
    vs 237 B) but compact UTF-8 JSON without trailing newline fits (236 B), the final retry
    publishes compact JSON instead of dropping the ejection record."""
    import json
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))

    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=origin,
        owner_emails=["owner@example.com"],
        config_extra={"body_max_bytes": 237},
    )
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)
    base_factory = make_run("running", thisMachine="workstation").factory()
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    entry = {"branch": "fix/tiny", "head": "c" * 40, "attempt": 1}
    cell = {"branch": "fix/tiny", "machine": "laptop", "handoff": True}
    handoff.publish_remote_ejection(
        factory,
        entry,
        cell,
        cause="tests-failed",
        detail="Error: " + ("X" * 3_000),
        log_rel=None,
        at="2030-01-01T12:00:00Z",
        fallback_text="Error: " + ("X" * 3_000) + "\n",
    )
    assert gw.raw_github.ref(gw.repo, "refs/factory/handoff/ejected/fix/tiny") is not None
    raw_meta = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "refs/factory/handoff/ejected/fix/tiny:ejection.json",
        ]
    )
    assert not raw_meta.endswith("\n")
    assert len(raw_meta.encode("utf-8")) <= 237
    meta = json.loads(raw_meta)
    assert meta["branch"] == "fix/tiny"
    assert meta["cause"] == "tests-failed"
    assert meta["detail"] == ""


def test_verifier_eject_publishes_redacted_diagnostic_not_earlier_passing_log(
    make_run, tmp_path, monkeypatch
):
    """Astra Pass 4 B2 (#3608): when the pre-push verifier ejects with a new failure reason and
    an earlier passing validation log, ejection.json carries the redacted verifier diagnostic
    rather than a line from the earlier passing log."""
    import json
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory import lane_machine, loam_os
    from botcore_factory.lane import Step

    _clean_git_env(monkeypatch)
    origin = tmp_path / "origin.git"
    repo = tmp_path / "lane"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(repo)])
    lane_run = make_runner(str(repo))
    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin, owner_emails=["owner@example.com"])
    real_git = CliGit(lane_run, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    base_factory = make_run("running", thisMachine="workstation").factory()
    # Keep prepare_slot from FixtureGit while routing remote ejection publication through CliGit.
    monkeypatch.setattr(real_git, "prepare_slot", lambda *_a, **_kw: str(repo))
    factory = replace(base_factory, world=replace(base_factory.world, git=real_git))

    log_rel = "attempts/fix-verify-1.log"
    log_path_full = factory.store.root / log_rel
    log_path_full.parent.mkdir(parents=True, exist_ok=True)
    log_path_full.write_text("Validation passed\n", encoding="utf-8")

    secret = "ghp_" + "V" * 40
    verdict_reason = f"verify-record missing digest for run r-1 ({secret})"
    monkeypatch.setattr(lane_machine, "require_host", lambda _world: object())
    monkeypatch.setattr(
        loam_os,
        "verify_machine_push",
        lambda *_a, **_kw: loam_os.PushVerification(False, verdict_reason, "eject"),
    )

    entry = {
        "branch": "fix/verify",
        "head": "d" * 40,
        "base": "e" * 40,
        "validatedBase": "e" * 40,
        "attempt": 1,
        "state": "validating",
        "path": str(repo),
        "logPath": log_rel,
        "machineRun": "r-1",
    }
    cell = {"branch": "fix/verify", "machine": "laptop", "handoff": True, "state": "queued"}
    with factory.store.update("verifier-eject-test") as state:
        state["queue"].append(entry)
        state["cells"].append(cell)
        ok = Step(factory, state)._verify_machine_before_push(entry, cell, "fix/verify", "d" * 40)
    assert ok is False

    meta = json.loads(
        init(
            [
                "git",
                "--git-dir",
                str(origin),
                "show",
                "refs/factory/handoff/ejected/fix/verify:ejection.json",
            ]
        )
    )
    assert "verify-record missing digest for run r-1" in meta["detail"]
    assert "Validation passed" not in meta["detail"]
    assert secret not in meta["detail"]
    assert "<redacted>" in meta["detail"]


def test_interactive_session_handoff_through_session_route_lands_behind_merge_queue(
    make_run, tmp_path, monkeypatch
):
    """#3467: An interactive session (no pre-registered fleet cell) hands off via /session
    (branch-push to refs/factory/queue/* + ref-publish to refs/factory/inbox/*), is ingested as an
    unseated session entry (cellsActive stays 0), validates, opens its PR with Closes #42 inferred
    from body_file, enqueues via pr-merge(enqueue_only=True) behind GitHub's merge queue, and
    lands cleanly while recording lastMergeAt."""
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.cells import seated
    from botcore_factory.lane import step
    from botcore_factory.runtime import Refusal

    _clean_git_env(monkeypatch)
    origin, session_wt, lane_wt = (
        tmp_path / "origin.git",
        tmp_path / "session-wt",
        tmp_path / "lane-wt",
    )
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(session_wt)])
    session_run = make_runner(str(session_wt))
    session_run(["git", "config", "user.name", "Jason Falk"])
    session_run(["git", "config", "user.email", "owner@example.com"])
    review_script = Path(__file__).resolve().parents[5] / "scripts" / "review-record.mjs"
    (session_wt / "scripts").mkdir(parents=True, exist_ok=True)
    (session_wt / "scripts" / "review-record.mjs").write_bytes(review_script.read_bytes())
    (session_wt / "README.md").write_text("base\n", encoding="utf-8")
    session_run(["git", "add", "README.md", "scripts/review-record.mjs"])
    session_run(["git", "commit", "-m", "base"])
    session_run(["git", "branch", "-M", "main"])
    session_run(["git", "push", "-u", "origin", "main"])
    session_run(["git", "checkout", "-b", "feat/session-handoff"])
    (session_wt / "feature.txt").write_text("interactive session work\n", encoding="utf-8")
    (session_wt / "pr-body.md").write_text(
        "## Summary\n\nInteractive session change.\n\nCloses #42\n", encoding="utf-8"
    )
    session_run(["git", "add", "feature.txt", "pr-body.md"])
    session_run(["git", "commit", "-m", "feat: interactive session change"])
    session_head = session_run(["git", "rev-parse", "HEAD"]).strip()
    session_run(
        [
            "node",
            "scripts/review-record.mjs",
            "write",
            "--lanes",
            '[{"lane":"general","model":"fixture","effort":"high","verdict":"pass"}]',
        ]
    )

    init(["git", "clone", str(origin), str(lane_wt)])
    lane_run_cmd = make_runner(str(lane_wt))
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=origin,
        owner_emails=["owner@example.com"],
        fixture={"issues": [{"number": 42, "title": "Session issue", "state": "open"}]},
    )
    gw_mirror = gw.data_dir / "mirrors" / (gw.repo.replace("/", "__") + ".git")
    gw_mirror.parent.mkdir(parents=True, exist_ok=True)
    init(["git", "clone", "--bare", str(origin), str(gw_mirror)])

    # Session uses /session gateway client ONLY (cannot write refs/heads/* or call pr-open).
    session_git = CliGit(
        session_run, str(session_wt), gateway=gw.client("session"), repository=gw.repo
    )
    lane_git = CliGit(lane_run_cmd, str(lane_wt), gateway=gw.client("lane"), repository=gw.repo)

    # Publish initial status snapshot from lane host so session runs in remote snapshot mode.
    lane_fixture = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        mergeQueue={"required": True},
        issues=[{"number": 42, "title": "Session issue", "state": "open", "labels": []}],
    )
    lane_base_factory = lane_fixture.factory()
    lane_fixture_git = lane_base_factory.world.git
    for name in (
        "handoff_inbox",
        "delete_handoff_inbox",
        "publish_handoff_status",
        "handoff_status",
    ):
        monkeypatch.setattr(lane_fixture_git, name, getattr(lane_git, name))

    def gateway_queue_refs():
        # The queue ref the session published through the gateway, as origin holds it.
        head = gw.raw_github.ref(gw.repo, "refs/factory/queue/feat/session-handoff")
        return [{"branch": "feat/session-handoff", "head": head}] if head else []

    monkeypatch.setattr(lane_fixture_git, "queue_refs", gateway_queue_refs)
    lane_git.publish_handoff_status(
        handoff.build_status_snapshot(
            lane_base_factory, lane_fixture.state(), "2030-01-01T12:00:00Z", lane_host="workstation"
        )
    )
    remote_fixture = make_run(
        laneHost="workstation",
        thisMachine="laptop",
        worktrees={
            str(session_wt): {
                "branch": "feat/session-handoff",
                "head": session_head,
                "review": {"head": session_head},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            }
        },
        issues=[{"number": 42, "title": "Session issue", "state": "open", "labels": []}],
    )
    remote_factory = replace(
        remote_fixture.factory(),
        world=replace(remote_fixture.factory().world, git=session_git),
    )

    with pytest.raises(Refusal) as refused_plain:
        handoff.lane_handoff(
            remote_factory, str(session_wt), title="Session PR", body_file="pr-body.md"
        )
    assert refused_plain.value.code == "NOT_FOUND"

    handed = handoff.lane_handoff(
        remote_factory,
        str(session_wt),
        title="feat: interactive session change",
        body_file="pr-body.md",
        session=True,
    )
    assert handed["handedOff"] is True and handed["session"] is True
    assert handed["branch"] == "feat/session-handoff" and handed["head"] == session_head
    assert any(r == "session" and cmd == "branch-push" for r, cmd, _ in gw.calls)
    assert any(r == "session" and cmd == "ref-publish" for r, cmd, _ in gw.calls)
    assert gw.raw_github.ref(gw.repo, "refs/factory/queue/feat/session-handoff") == session_head

    with lane_fixture.store.update("ingest-session") as state:
        ingested = handoff.ingest_inbox(lane_base_factory, state, "2030-01-01T12:01:00Z", [])
    assert ingested == 1
    lane_state = lane_fixture.state()
    assert seated(lane_state) == []
    session_cell = next(c for c in lane_state["cells"] if c["branch"] == "feat/session-handoff")
    assert session_cell["session"] is True and session_cell["route"] == "session"
    assert session_cell["issues"] == [42] and lane_state["queue"][0]["issues"] == [42]

    lane_base_factory.world.github.store.data["outcomes"] = {
        "validate": {"feat/session-handoff": "pass"},
        "checks": {"feat/session-handoff": "success"},
    }
    lane_base_factory.world.github.store.save()
    for _ in range(3):
        step(lane_base_factory)
    queued_entry = lane_fixture.state()["queue"][0]
    assert queued_entry["state"] == "merge-queued"
    pr_entry = lane_base_factory.world.github.store.data["prs"][str(queued_entry["pr"])]
    pr_entry["state"] = "MERGED"
    pr_entry["queue"] = None
    lane_base_factory.world.github.store.save()
    step(lane_base_factory)
    final_state = lane_fixture.state()
    assert final_state["queue"] == [] and not any(
        c["branch"] == "feat/session-handoff" for c in final_state["cells"]
    )
    assert final_state["lane"].get("lastMergeAt") is not None
    assert any(
        e["type"] == "merged"
        and e.get("branch") == "feat/session-handoff"
        and e.get("machine") == "laptop"
        for e in final_state["events"]
    )


async def test_session_handoff_guards_base_branch_and_fleet_cells(make_run):
    """#3467: session=True refuses targeting the base branch or hijacking a registered fleet cell,
    both in lane_handoff/lane_enqueue and in ingest_inbox."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        worktrees={
            "wt/main": {"branch": "main", "head": "a" * 40},
            "wt/fleet": {"branch": "fix/fleet-owned", "head": "b" * 40},
            "wt/session": {
                "branch": "feat/local-session",
                "head": "c" * 40,
                "review": {"head": "c" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            },
        },
        issues=[{"number": 99, "title": "Local session issue", "state": "open", "labels": []}],
        cells=[
            {
                "branch": "fix/fleet-owned",
                "issues": [10],
                "route": "codex:gpt-6",
                "state": "working",
            }
        ],
    )
    res_base = await run.call("lane_handoff", worktree="wt/main", session=True)
    assert not res_base.success and res_base.error.code == "VALIDATION_ERROR"

    res_fleet = await run.call("lane_handoff", worktree="wt/fleet", session=True)
    assert not res_fleet.success and res_fleet.error.code == "ALREADY_EXISTS"

    # Local lane-host session=True delegates to queue.enqueue cleanly without taking a fleet seat.
    res_ok = await run.call(
        "lane_handoff",
        worktree="wt/session",
        title="feat: local session",
        session=True,
        issues=[99],
    )
    assert res_ok.success, res_ok.error
    assert res_ok.data["session"] is True
    assert res_ok.data["branch"] == "feat/local-session"
    from botcore_factory.cells import seated

    assert [c["branch"] for c in seated(run.state())] == ["fix/fleet-owned"]

    # Legacy session=False on an existing session branch returns NOT_FOUND (never strips session).
    res_legacy = await run.call("lane_handoff", worktree="wt/session", session=False)
    assert not res_legacy.success and res_legacy.error.code == "NOT_FOUND"

    # Crafted inbox requests with session=True targeting base branch or a fleet cell are dropped.
    run.change_world(
        handoffInbox={
            "bad-base": {
                "id": "bad-base",
                "branch": "main",
                "head": "a" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:00Z",
            },
            "bad-fleet": {
                "id": "bad-fleet",
                "branch": "fix/fleet-owned",
                "head": "b" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:01Z",
            },
        }
    )
    with run.store.update("ingest-guards") as state:
        actions: list[str] = []
        ingested = handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:02:00Z", actions)
    assert ingested == 0
    assert any("disallowed session branch main" in a for a in actions)
    assert any("belongs to a fleet cell" in a for a in actions)


async def test_session_repair_preserves_explicit_issues_without_closes_lines(make_run):
    """Opus Pass 1 B2 / Astra Pass 1 B7 (#3467): repairing an ejected session whose inherited
    non-empty PR body has no Closes #N lines preserves the prior explicit issues list."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        worktrees={
            "wt/sess": {
                "branch": "feat/repair-issues",
                "head": "a" * 40,
                "review": {"head": "a" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "files": {"pr-body.md": "## Summary\n\nFix without closing line.\n"},
            }
        },
        issues=[{"number": 42, "title": "Track me", "state": "open", "labels": []}],
    )
    first = await run.call(
        "lane_handoff",
        worktree="wt/sess",
        title="feat: fix",
        body_file="pr-body.md",
        session=True,
        issues=[42],
    )
    assert first.success, first.error
    with run.store.update("eject-session") as state:
        state["queue"].clear()
        state["cells"][0]["state"] = "ejected"
    repaired = await run.call("lane_handoff", worktree="wt/sess", session=True)
    assert repaired.success, repaired.error
    assert run.state()["cells"][0]["issues"] == [42]
    assert run.state()["queue"][0]["issues"] == [42]


def test_session_rejects_direct_merge_when_merge_queue_disabled(make_run):
    """Astra Pass 1 B1 (#3467): interactive session entries require GitHub's merge queue and
    eject with merge-failed instead of direct-merging when queue_required is false."""
    from botcore_factory.lane import step

    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        mergeQueue={"required": False},
        outcomes={
            "validate": {"feat/session-no-mq": "pass"},
            "checks": {"feat/session-no-mq": "success"},
        },
        cells=[
            {
                "branch": "feat/session-no-mq",
                "issues": [],
                "route": "session",
                "plan": "session",
                "session": True,
                "machine": "workstation",
                "state": "queued",
                "ejections": 0,
                "excused": 0,
            }
        ],
        queue=[
            {
                "branch": "feat/session-no-mq",
                "head": "a" * 40,
                "base": "main-0",
                "validatedHead": "a" * 40,
                "pushedHead": "a" * 40,
                "pr": 55,
                "attempt": 1,
                "state": "merging",
                "title": "feat: session no mq",
                "issues": [],
                "session": True,
            }
        ],
        prs={"55": {"branch": "feat/session-no-mq", "head": "a" * 40, "state": "OPEN"}},
    )
    step(run.factory())
    assert run.state()["queue"] == []
    assert run.state()["cells"][0]["state"] == "ejected"
    prs = run.world_data().get("prs", {})
    assert all(p.get("state") != "MERGED" for p in prs.values())
    assert any(
        e["type"] == "ejected"
        and e.get("branch") == "feat/session-no-mq"
        and e.get("reason") == "merge-failed"
        for e in run.state()["events"]
    )


def test_ingest_inbox_hardening_for_session_requests(make_run, monkeypatch):
    """Astra Pass 1 B2/B3/B4/B5/B10 (#3467): ingest_inbox validates unhashable issues without
    crashing, checks eligibility before superseding valid fleet handoffs, enforces ignore_branches,
    requires authenticated session gatewayRoute, and never mutates cell['issues'] on deferred
    MERGE_QUEUED or same-head duplicates."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[
            {
                "branch": "fix/fleet-owned",
                "issues": [10],
                "route": "codex:gpt-6",
                "plan": "p1",
                "machine": "laptop",
                "state": "working",
            },
            {
                "branch": "feat/queued-session",
                "issues": [42],
                "route": "session",
                "plan": "session",
                "session": True,
                "machine": "laptop",
                "state": "queued",
            },
        ],
        queue=[
            {
                "branch": "feat/queued-session",
                "head": "d" * 40,
                "attempt": 1,
                "state": "merge-queued",
                "issues": [42],
                "session": True,
                "pr": 700,
            }
        ],
        handoffInbox={
            "bad-unhashable": {
                "id": "bad-unhashable",
                "branch": "feat/unhashable",
                "head": "1" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [{"bad": 1}],
                "requestedAt": "2030-01-01T12:00:00Z",
            },
            "bad-ignored": {
                "id": "bad-ignored",
                "branch": "changeset-release/main",
                "head": "2" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:01Z",
            },
            "bad-unauth-route": {
                "id": "bad-unauth-route",
                "branch": "feat/spoofed",
                "head": "3" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "cell",
                "requestedAt": "2030-01-01T12:00:02Z",
            },
            "fleet-valid-older": {
                "id": "fleet-valid-older",
                "branch": "fix/fleet-owned",
                "head": "4" * 40,
                "machine": "laptop",
                "gatewayRoute": "cell",
                "requestedAt": "2030-01-01T12:00:03Z",
            },
            "session-collision-newer": {
                "id": "session-collision-newer",
                "branch": "fix/fleet-owned",
                "head": "5" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:04Z",
            },
            "deferred-mq-mutation": {
                "id": "deferred-mq-mutation",
                "branch": "feat/queued-session",
                "head": "6" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [999],
                "requestedAt": "2030-01-01T12:00:05Z",
            },
        },
    )
    factory = run.factory()
    monkeypatch.setattr(factory.config, "ignore_branches", ("changeset-release/*",))
    with run.store.update("ingest-hardening") as state:
        actions: list[str] = []
        ingested = handoff.ingest_inbox(factory, state, "2030-01-01T12:05:00Z", actions)
    assert ingested == 1
    # Valid older fleet handoff survived the newer colliding session request and was ingested.
    assert any(
        e["branch"] == "fix/fleet-owned" and e["head"] == "4" * 40 for e in run.state()["queue"]
    )
    # Ineligible session requests were dropped cleanly.
    assert any("malformed issues" in a for a in actions)
    assert any("disallowed session branch changeset-release/main" in a for a in actions)
    assert any("unauthenticated session route" in a for a in actions)
    assert any("belongs to a fleet cell" in a for a in actions)
    # Deferred MERGE_QUEUED request did not mutate cell['issues'].
    sess_cell = next(c for c in run.state()["cells"] if c["branch"] == "feat/queued-session")
    assert sess_cell["issues"] == [42]


async def test_session_drop_skips_claim_release_and_unblocks_cross_machine_drop(
    make_run, monkeypatch
):
    """Astra Pass 1 B6 (#3467): dropping a remote session entry on the lane host dequeues and
    forgets it without trying to release the session's own /session issue claims."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[
            {
                "branch": "feat/remote-sess",
                "issues": [42],
                "route": "session",
                "plan": "session",
                "session": True,
                "machine": "laptop",
                "claimMachine": "laptop",
                "state": "queued",
            }
        ],
        queue=[
            {
                "branch": "feat/remote-sess",
                "head": "a" * 40,
                "attempt": 1,
                "state": "queued",
                "issues": [42],
                "session": True,
            }
        ],
    )
    from botcore_factory.world import GatewayError

    def refuse_release(*_a, **_kw):
        raise GatewayError("NOT_HOLDER", "held by laptop")

    factory = run.factory()
    monkeypatch.setattr(factory.world.github, "release_issue", refuse_release)
    from botcore_factory import cells

    dropped = cells.drop(factory, "feat/remote-sess", "session abandoned")
    assert dropped["released"] == []
    assert run.state()["queue"] == []
    assert run.state()["cells"] == []


async def test_session_commands_reject_bool_zero_over_limit_and_cell_route(make_run, monkeypatch):
    """Astra Pass 1 B8 / B2 (#3467): public lane_enqueue/lane_handoff reject bools in issues,
    #0, >50 issues (explicit and inferred from body), and session=True under /cell."""
    many_closes = "\n".join(f"Closes #{i}" for i in range(1, 52)) + "\n"
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        worktrees={
            "wt/s": {
                "branch": "feat/strict-issues",
                "head": "a" * 40,
                "review": {"head": "a" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "files": {"zero.md": "Closes #0\n", "many.md": many_closes},
            }
        },
    )
    res_bool = await run.call("lane_handoff", worktree="wt/s", session=True, issues=[True])
    assert not res_bool.success
    res_zero = await run.call("lane_enqueue", worktree="wt/s", session=True, issues=[0])
    assert not res_zero.success and res_zero.error.code == "VALIDATION_ERROR"
    res_many = await run.call(
        "lane_enqueue", worktree="wt/s", session=True, issues=list(range(1, 52))
    )
    assert not res_many.success and res_many.error.code == "VALIDATION_ERROR"
    res_body_zero = await run.call(
        "lane_handoff", worktree="wt/s", body_file="zero.md", session=True
    )
    assert not res_body_zero.success and res_body_zero.error.code == "VALIDATION_ERROR"
    res_body_many = await run.call(
        "lane_handoff", worktree="wt/s", body_file="many.md", session=True
    )
    assert not res_body_many.success and res_body_many.error.code == "VALIDATION_ERROR"

    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "cell")
    res_cell_route = await run.call("lane_handoff", worktree="wt/s", session=True)
    assert not res_cell_route.success and res_cell_route.error.code == "FORBIDDEN"


async def test_lane_handoff_watch_reads_local_events_on_lane_host(make_run):
    """Astra Pass 1 B11 (#3467): on the lane host, lane_handoff_watch reads local events even
    when a published handoffStatus snapshot exists (which omits host-local events)."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        handoffStatus={
            "laneHost": "workstation",
            "running": True,
            "queue": [],
            "cells": [],
            "events": [],
        },
        events=[
            {
                "id": "ev-local-1",
                "type": "merged",
                "branch": "feat/local-session",
                "machine": "workstation",
                "detail": "PR 88, through the merge queue",
                "open": True,
                "at": "2030-01-01T12:00:00Z",
            }
        ],
    )
    watched = await run.call("lane_handoff_watch", consumer="workstation", timeout_ms=0)
    assert watched.success, watched.error
    assert [e["id"] for e in watched.data["events"]] == ["ev-local-1"]


def test_session_ejection_merge_and_recovery_keep_sessions_unseated(make_run):
    """Opus Pass 1 I1 / I2 / Astra Pass 1 I3 (#3467): session ejections skip ejection-limit and
    waits_on_owner, session merges skip queue-room, and host recovery keeps session=True."""
    from botcore_factory import cells, machines
    from botcore_factory.lane_base import StepBase
    from botcore_factory.lane_merge import Merging

    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        dials={"cells.max": 1, "cells.maxEjections": 1},
        cells=[
            {"branch": "fix/fleet-1", "issues": [1], "route": "r", "state": "working"},
            {
                "branch": "feat/sess-ej",
                "issues": [],
                "route": "session",
                "plan": "session",
                "session": True,
                "machine": "workstation",
                "state": "queued",
                "ejections": 0,
                "excused": 0,
            },
        ],
        queue=[
            {
                "branch": "feat/sess-ej",
                "head": "a" * 40,
                "attempt": 1,
                "state": "queued",
                "issues": [],
                "session": True,
            }
        ],
    )
    with run.store.update("eject-session-limit") as state:
        StepBase(run.factory(), state).eject(state["queue"][0], "final-failed", "test failed\n")
    st = run.state()
    sess = next(c for c in st["cells"] if c["branch"] == "feat/sess-ej")
    assert cells.waits_on_owner(sess, st["dials"]) is False
    assert not any(e["type"] in ("ejection-limit", "queue-room") for e in st["events"])

    # Session merge at full cells.max emits no queue-room.
    run2 = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        dials={"cells.max": 1},
        cells=[
            {"branch": "fix/fleet-1", "issues": [1], "route": "r", "state": "working"},
            {
                "branch": "feat/sess-land",
                "issues": [],
                "route": "session",
                "plan": "session",
                "session": True,
                "machine": "workstation",
                "state": "queued",
            },
        ],
        queue=[
            {
                "branch": "feat/sess-land",
                "head": "a" * 40,
                "pushedHead": "a" * 40,
                "attempt": 1,
                "pr": 101,
                "state": "merge-queued",
                "issues": [],
                "session": True,
            }
        ],
        prs={"101": {"branch": "feat/sess-land", "head": "a" * 40, "state": "MERGED"}},
    )
    with run2.store.update("land-session") as state:
        Merging(run2.factory(), state).land(state["queue"][0], merged_head="a" * 40)
    assert not any(e["type"] == "queue-room" for e in run2.state()["events"])

    # _recover preserves session=True from handoff_status so recovered sessions stay unseated.
    run3 = make_run("host-offline", laneHost="workstation", thisMachine="workstation")
    recovered_branch = run3.factory().world.git.queue_refs()[0]["branch"]
    run3.change_world(
        handoffStatus={
            "cells": [{"branch": recovered_branch, "session": True, "machine": "laptop"}]
        }
    )
    with run3.store.update("recover-session") as state:
        state["cells"] = []
        machines._recover(run3.factory(), state)
    rec = next(c for c in run3.state()["cells"] if c["branch"] == recovered_branch)
    assert rec["session"] is True
    assert all(c["branch"] != recovered_branch for c in cells.seated(run3.state()))


def _setup_e2e_session_repos(tmp_path: Path) -> tuple[Path, Path, Path, str]:
    """Create bare origin + session_wt (with AFD's real review-record.mjs and two owner-authored
    commits) + lane_wt for full real-step() session gateway tests."""
    origin, session_wt, lane_wt = (
        tmp_path / "origin.git",
        tmp_path / "session-wt",
        tmp_path / "lane-wt",
    )
    review_script = Path(__file__).resolve().parents[5] / "scripts" / "review-record.mjs"
    init = make_runner(str(tmp_path))
    init(["git", "init", "--bare", "--initial-branch=main", str(origin)])
    init(["git", "clone", str(origin), str(session_wt)])
    session_run = make_runner(str(session_wt))
    session_run(["git", "config", "user.name", "Jason Falk"])
    session_run(["git", "config", "user.email", "owner@example.com"])
    (session_wt / "scripts").mkdir(parents=True, exist_ok=True)
    (session_wt / "scripts" / "review-record.mjs").write_bytes(review_script.read_bytes())
    (session_wt / "README.md").write_text("base\n", encoding="utf-8")
    session_run(["git", "add", "README.md", "scripts/review-record.mjs"])
    session_run(["git", "commit", "-m", "base"])
    session_run(["git", "branch", "-M", "main"])
    session_run(["git", "push", "-u", "origin", "main"])

    session_run(["git", "checkout", "-b", "feat/e2e-session"])
    (session_wt / "work.txt").write_text("session work\n", encoding="utf-8")
    session_run(["git", "add", "work.txt"])
    session_run(["git", "commit", "-m", "feat: e2e session work"])
    (session_wt / "pr-body.md").write_text(
        "## Summary\n\nSession e2e work.\n\nCloses #42\n", encoding="utf-8"
    )
    session_run(["git", "add", "pr-body.md"])
    session_run(["git", "commit", "-m", "docs: add pr body"])
    head = session_run(["git", "rev-parse", "HEAD"]).strip()
    session_run(
        [
            "node",
            "scripts/review-record.mjs",
            "write",
            "--lanes",
            '[{"lane":"general","model":"fixture","effort":"high","verdict":"pass"}]',
        ]
    )

    init(["git", "clone", str(origin), str(lane_wt)])
    lane_run = make_runner(str(lane_wt))
    lane_run(["git", "config", "user.name", "Lane Host"])
    lane_run(["git", "config", "user.email", "lane@localhost"])
    return origin, session_wt, lane_wt, head


def test_session_end_to_end_gateway_pr_open_and_enqueue_only_merge(make_run, tmp_path, monkeypatch):
    """Astra Pass 1 B14 / Pass 2 B4 (#3467): full lane step() end-to-end with AFD's real
    scripts/review-record.mjs writer & verifier, real CliGit, real GhGitHub, real OsProcesses, and
    FakeGatewayHarness. /session calls lane_handoff; the lane ingests, verifies the review record
    against origin/main, folds with owner authorship, pushes via /lane branch-push, opens the PR
    via /lane pr-open, enqueues via /lane pr-merge(enqueue_only=True), and lands on merge."""
    import time
    from dataclasses import replace

    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.real_github import GhGitHub
    from botcore_factory.real_system import OsProcesses

    _clean_git_env(monkeypatch)
    init = make_runner(str(tmp_path))
    origin, session_wt, lane_wt, head = _setup_e2e_session_repos(tmp_path)
    session_run = make_runner(str(session_wt))
    lane_run = make_runner(str(lane_wt))
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=origin,
        owner_emails=["owner@example.com"],
        fixture={
            "mergeQueue": {"required": True},
            "issues": [{"number": 42, "title": "E2E session", "state": "open"}],
        },
    )
    gw_mirror = gw.data_dir / "mirrors" / (gw.repo.replace("/", "__") + ".git")
    gw_mirror.parent.mkdir(parents=True, exist_ok=True)
    init(["git", "clone", "--bare", str(origin), str(gw_mirror)])

    session_git = CliGit(
        session_run, str(session_wt), gateway=gw.client("session"), repository=gw.repo
    )
    lane_git = CliGit(
        lane_run,
        str(lane_wt),
        gateway=gw.client("lane"),
        repository=gw.repo,
    )
    lane_gh = GhGitHub(lane_run, gateway=gw.client("lane"), repository=gw.repo)
    session_gh = GhGitHub(session_run, gateway=gw.client("session"), repository=gw.repo)
    # Stub only the read-only gh-CLI methods (no live GitHub remote in tmp_path); all writes and
    # gateway reads (open_pr, record_verification, check_status, enqueue_pr, merge_progress,
    # get_issue) run through real GhGitHub -> FakeGatewayHarness.
    for gh in (lane_gh, session_gh):
        monkeypatch.setattr(
            gh, "get_variable", lambda name: "workstation" if name == "FACTORY_LANE_HOST" else None
        )
        monkeypatch.setattr(gh, "open_pull_requests", lambda: [])
        monkeypatch.setattr(gh, "_open_pr_info", lambda _branch, _base: None)
        monkeypatch.setattr(gh, "merge_commit", lambda _pr: None)
    real_procs = OsProcesses()

    # 1. Lane publishes initial status snapshot so remote session runs in snapshot mode.
    lane_fixture = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        mergeQueue={"required": True},
        issues=[{"number": 42, "title": "E2E session", "state": "open"}],
    )
    lane_config = lane_fixture.factory().config.model_copy(
        update={
            "review_evidence": [
                "node",
                "scripts/review-record.mjs",
                "verify",
                "--head",
                "{head}",
                "--worktree",
                "{worktree}",
            ],
            "validate_command": NO_OP,
            "prequeue": [],
            "body_check": [],
            "test_changes": [],
            "required_check": "ci-ok",
        }
    )
    lane_factory = replace(
        lane_fixture.factory(),
        config=lane_config,
        world=replace(
            lane_fixture.factory().world,
            git=lane_git,
            github=lane_gh,
            processes=real_procs,
        ),
    )
    lane_git.publish_handoff_status(
        handoff.build_status_snapshot(
            lane_factory, lane_fixture.state(), "2030-01-01T12:00:00Z", lane_host="workstation"
        )
    )

    # 2. Remote /session calls lane_handoff -> pushes queue ref + inbox request with real review.
    remote_fixture = make_run(laneHost="workstation", thisMachine="laptop")
    remote_factory = replace(
        remote_fixture.factory(),
        config=lane_config,
        world=replace(
            remote_fixture.factory().world,
            git=session_git,
            github=session_gh,
            processes=real_procs,
        ),
    )
    handed = handoff.lane_handoff(
        remote_factory,
        str(session_wt),
        title="feat: e2e session work",
        body_file="pr-body.md",
        session=True,
    )
    assert handed["handedOff"] is True and handed["session"] is True
    assert any(r == "session" and cmd == "branch-push" for r, cmd, _ in gw.calls)
    assert any(r == "session" and cmd == "ref-publish" for r, cmd, _ in gw.calls)

    # 3. Drive the real lane through step(): ingest -> verify real review -> validate -> fold ->
    #    push owner-authored commit via /lane branch-push -> open PR via /lane pr-open.
    step(lane_factory)
    opened_entry = None
    for _ in range(40):
        step(lane_factory)
        q = lane_factory.store.read()["queue"]
        if q and q[0].get("state") == "merging":
            opened_entry = q[0]
            break
        time.sleep(0.05)
    if opened_entry is None:
        fail_with_branch_failure(
            lane_factory, "feat/e2e-session", tmp_path, "the lane opened no pull request"
        )
    pr_num = opened_entry["pr"]
    folded_head = opened_entry["pushedHead"]
    assert isinstance(pr_num, int) and isinstance(folded_head, str) and len(folded_head) == 40
    assert folded_head != head  # Two session commits were folded into a new owner-authored head.

    # 4. CI goes green and mergeQueue.required is True -> next step() enqueues via enqueue_only.
    def _green_checks(data):
        for pr in data.get("pullRequests", []):
            if pr["number"] == pr_num:
                pr["mergeQueue"] = {"required": True}
                pr["checks"] = [{"name": "ci-ok", "status": "completed", "conclusion": "success"}]

    gw.edit_world(_green_checks)
    step(lane_factory)
    assert lane_factory.store.read()["queue"][0]["state"] == "merge-queued"

    # Verify gateway calls and owner authorship on the folded head pushed to origin.
    assert any(
        r == "lane"
        and cmd == "branch-push"
        and args["ref"] == "refs/heads/feat/e2e-session"
        and args["head"] == folded_head
        for r, cmd, args in gw.calls
    )
    assert any(
        r == "lane" and cmd == "pr-open" and args["closes"] == [42] for r, cmd, args in gw.calls
    )
    assert any(
        r == "lane"
        and cmd == "pr-merge"
        and args["number"] == pr_num
        and args["head"] == folded_head
        and args.get("enqueue_only") is True
        for r, cmd, args in gw.calls
    )
    author = init(
        [
            "git",
            "--git-dir",
            str(origin),
            "show",
            "-s",
            "--format=%an <%ae>",
            "refs/heads/feat/e2e-session",
        ]
    ).strip()
    assert author == "Jason Falk <owner@example.com>"
    assert (
        init(["git", "--git-dir", str(origin), "rev-parse", "refs/heads/feat/e2e-session"]).strip()
        == folded_head
    )

    # 5. Merge queue lands the PR -> next step() removes session cell and records lastMergeAt.
    def _mark_merged(data):
        for pr in data.get("pullRequests", []):
            if pr["number"] == pr_num:
                pr["state"] = "merged"
                pr["merged"] = True
                pr["mergeQueueEntry"] = None

    gw.edit_world(_mark_merged)
    step(lane_factory)
    final_state = lane_factory.store.read()
    assert final_state["queue"] == []
    assert not any(c["branch"] == "feat/e2e-session" for c in final_state["cells"])
    assert final_state["lane"].get("lastMergeAt") is not None
    assert any(
        e["type"] == "merged"
        and e.get("branch") == "feat/e2e-session"
        and e.get("machine") == "laptop"
        for e in final_state["events"]
    )


def test_remote_session_repair_clears_issues_when_empty_list_explicit(make_run):
    """Astra Pass 2 B1 (#3467): remote session repair with explicit issues=[] clears prior issues
    on the session cell and queue entry, while omitting issues preserves prior issues."""
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[
            {
                "branch": "feat/sess-clear",
                "issues": [42],
                "plan": "session",
                "route": "session",
                "session": True,
                "machine": "laptop",
                "state": "ejected",
                "ejections": 1,
            }
        ],
    )

    # 1. Omitted issues preserves [42].
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-clear", "head": "1" * 40}],
        handoffInbox={
            "req-keep-1": {
                "id": "req-keep-1",
                "branch": "feat/sess-clear",
                "head": "1" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        },
    )
    with run.store.update("ingest-keep") as state:
        assert handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:00:01Z", []) == 1
    assert run.state()["cells"][0]["issues"] == [42]
    assert run.state()["queue"][0]["issues"] == [42]

    # 2. Explicit issues=[] clears [42] on both the cell and the new queue entry.
    with run.store.update("eject-again") as state:
        state["queue"] = []
        state["cells"][0]["state"] = "ejected"
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-clear", "head": "2" * 40}],
        handoffInbox={
            "req-clear-2": {
                "id": "req-clear-2",
                "branch": "feat/sess-clear",
                "head": "2" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [],
                "requestedAt": "2030-01-01T12:01:00Z",
            }
        },
    )
    with run.store.update("ingest-clear") as state:
        assert handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:01:01Z", []) == 1
    assert run.state()["cells"][0]["issues"] == []
    assert run.state()["queue"][0]["issues"] == []


def test_recover_refuses_when_handoff_status_read_fails(make_run, monkeypatch):
    """Astra Pass 2 B2 (#3467): a transient handoff_status read failure during recovery refuses
    with READ_FAILED before changing FACTORY_LANE_HOST or converting sessions into fleet cells."""
    from botcore_factory import machines
    from botcore_factory.runtime import Refusal

    run = make_run("host-offline", thisMachine="mini")
    factory = run.factory()
    before_host = factory.world.github.get_variable("FACTORY_LANE_HOST")
    before_state = run.state()

    def boom():
        raise WorldError("origin unreachable")

    monkeypatch.setattr(factory.world.git, "handoff_status", boom)
    with pytest.raises(Refusal) as exc:
        machines.host_set(factory, "mini", drain=False, recover=True)
    assert exc.value.code == "READ_FAILED"
    assert factory.world.github.get_variable("FACTORY_LANE_HOST") == before_host
    assert run.state()["cells"] == before_state["cells"]
    assert run.state()["queue"] == before_state["queue"]


def test_recover_rebuilds_unclaimed_session_and_routes_rehandoff_ejection(make_run):
    """Astra Pass 2 B3 (#3467): recovery rebuilds queued sessions from the status snapshot even
    when they hold no GitHub issue claim, keeps them unseated, and delivers a re-handoff ejection
    to the originating machine instead of dropping them with no cell."""
    from botcore_factory import cells, machines

    run = make_run(
        "host-offline",
        thisMachine="mini",
        issues=[],
        claims=[],
    )
    run.change_world(
        originQueueRefs=[{"branch": "feat/unclaimed-session", "head": "c" * 40}],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/unclaimed-session",
                    "session": True,
                    "route": "session",
                    "machine": "laptop",
                    "issues": [],
                    "title": "feat: unclaimed session",
                }
            ]
        },
    )
    with run.store.update("clear-before-recover") as state:
        state["cells"] = []
        state["queue"] = []
    factory = run.factory()
    machines.host_set(factory, "mini", drain=False, recover=True)

    recovered = run.state()
    rec_cell = next(
        (c for c in recovered["cells"] if c["branch"] == "feat/unclaimed-session"), None
    )
    assert rec_cell is not None
    assert rec_cell["session"] is True and rec_cell["route"] == "session"
    assert rec_cell["machine"] == "laptop" and rec_cell["recovered"] is True
    assert cells.seated(recovered) == []
    assert recovered["queue"][0]["session"] is True
    assert recovered["queue"][0]["handoff"] is True
    assert recovered["queue"][0]["machine"] == "laptop"

    # Stepping the recovered lane ejects with an explicit re-handoff message routed to "laptop".
    step(factory)
    after = run.state()
    ejected = [
        e
        for e in after["events"]
        if e["type"] == "ejected" and e.get("branch") == "feat/unclaimed-session"
    ]
    assert len(ejected) == 1
    assert ejected[0]["machine"] == "laptop"
    assert "lane-handoff" in ejected[0]["detail"]
    assert "No worktree is recorded" not in ejected[0]["detail"]


def test_remote_repair_omitted_issues_does_not_overwrite_lane_with_stale_snapshot(make_run):
    """Astra Pass 3 B1 (#3467): omitting issues on remote repair without body Closes lines must
    not copy stale snapshot issues into the inbox request and overwrite the lane's newer list."""
    remote = make_run(
        laneHost="workstation",
        thisMachine="laptop",
        issues=[{"number": 42, "title": "Old issue", "state": "open"}],
        worktrees={
            "wt/sess": {
                "branch": "feat/sess-stale",
                "head": "a" * 40,
                "review": {"head": "a" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "files": {"body.md": "## Summary\n\nNo closing line.\n"},
            }
        },
        handoffStatus={
            "laneHost": "workstation",
            "cells": [
                {
                    "branch": "feat/sess-stale",
                    "session": True,
                    "route": "session",
                    "machine": "laptop",
                    "issues": [42],
                    "state": "ejected",
                }
            ],
            "events": [],
        },
    )
    remote_factory = remote.factory()
    handoff.lane_handoff(
        remote_factory,
        "wt/sess",
        title="repair",
        body_file="body.md",
        session=True,
    )
    inbox_reqs = remote_factory.world.git.handoff_inbox()
    assert len(inbox_reqs) == 1
    assert "issues" not in inbox_reqs[0]

    # Lane host currently has [84]; ingesting the omitted-issues request preserves [84].
    lane = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[
            {
                "branch": "feat/sess-stale",
                "issues": [84],
                "plan": "session",
                "route": "session",
                "session": True,
                "machine": "laptop",
                "state": "ejected",
                "ejections": 1,
            }
        ],
    )
    lane.change_world(
        handoffInbox={inbox_reqs[0]["id"]: inbox_reqs[0]},
        originQueueRefs=remote.world_data()["originQueueRefs"],
    )
    with lane.store.update("ingest-omitted") as state:
        assert handoff.ingest_inbox(lane.factory(), state, "2030-01-01T12:00:01Z", []) == 1
    assert lane.state()["cells"][0]["issues"] == [84]
    assert lane.state()["queue"][0]["issues"] == [84]


def test_recover_preserves_session_machine_and_issues_over_overlapping_claim(make_run):
    """Astra Pass 3 B3a (#3467): when a session snapshot names laptop and [104, 108] while an
    overlapping claim for #104 is held by workstation, recovery restores laptop and [104, 108]
    and retains the claim holder separately."""
    from botcore_factory import machines

    run = make_run(
        "host-offline",
        thisMachine="mini",
        issues=[
            {"number": 104, "title": "First", "state": "OPEN", "labels": ["status:in-progress"]},
            {"number": 108, "title": "Second", "state": "OPEN"},
        ],
        claims=[
            {
                "number": 104,
                "branch": "feat/sess-overlap",
                "machine": "workstation",
                "leaseUntil": "2099-01-01T00:00:00Z",
            }
        ],
    )
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-overlap", "head": "b" * 40}],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/sess-overlap",
                    "session": True,
                    "route": "session",
                    "machine": "laptop",
                    "issues": [104, 108],
                }
            ]
        },
    )
    with run.store.update("clear") as state:
        state["cells"] = []
        state["queue"] = []
    factory = run.factory()
    machines.host_set(factory, "mini", drain=False, recover=True)

    rec = next(c for c in run.state()["cells"] if c["branch"] == "feat/sess-overlap")
    assert rec["machine"] == "laptop"
    assert rec["claimMachine"] == "workstation"
    assert rec["issues"] == [104, 108]
    assert run.state()["queue"][0]["machine"] == "laptop"
    assert run.state()["queue"][0]["issues"] == [104, 108]

    step(factory)
    ejected = [
        e
        for e in run.state()["events"]
        if e["type"] == "ejected" and e.get("branch") == "feat/sess-overlap"
    ]
    assert len(ejected) == 1 and ejected[0]["machine"] == "laptop"


def test_recover_reconciles_existing_parked_fleet_cell_with_published_session(make_run):
    """Astra Pass 3 B3b (#3467): if the recovery host already holds a parked fleet cell for the
    same branch, _recover reconciles it with the published session so it stays unseated and routes
    ejections to the session's machine."""
    from botcore_factory import cells, machines

    run = make_run(
        "host-offline",
        thisMachine="mini",
        issues=[],
        claims=[],
    )
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-reconcile", "head": "c" * 40}],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/sess-reconcile",
                    "session": True,
                    "route": "session",
                    "machine": "laptop",
                    "issues": [42],
                }
            ]
        },
    )
    with run.store.update("seed-parked") as state:
        state["cells"] = [
            {
                "branch": "feat/sess-reconcile",
                "issues": [99],
                "plan": "claude",
                "machine": "old-fleet",
                "state": "parked",
                "ejections": 0,
            }
        ]
        state["queue"] = []
    factory = run.factory()
    machines.host_set(factory, "mini", drain=False, recover=True)

    rec = next(c for c in run.state()["cells"] if c["branch"] == "feat/sess-reconcile")
    assert rec["session"] is True and rec["machine"] == "laptop" and rec["issues"] == [42]
    assert cells.seated(run.state()) == []

    step(factory)
    ejected = [
        e
        for e in run.state()["events"]
        if e["type"] == "ejected" and e.get("branch") == "feat/sess-reconcile"
    ]
    assert len(ejected) == 1 and ejected[0]["machine"] == "laptop"
    assert cells.seated(run.state()) == []


def test_recover_preserves_check_failed_through_rehandoff_ejection(make_run):
    """Astra Pass 3 B3c (#3467): recovery preserves checkFailed from the published session snapshot
    so queue.repair_since() still recognizes the failing check after the recovery ejection."""
    from botcore_factory import machines, queue

    run = make_run("host-offline", thisMachine="mini", issues=[], claims=[])
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-cf", "head": "d" * 40}],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/sess-cf",
                    "session": True,
                    "route": "session",
                    "machine": "laptop",
                    "issues": [],
                    "checkFailed": {"head": "d" * 40, "cause": "ci-failed", "attempt": 2},
                }
            ]
        },
    )
    with run.store.update("clear") as state:
        state["cells"] = []
        state["queue"] = []
    factory = run.factory()
    machines.host_set(factory, "mini", drain=False, recover=True)
    step(factory)

    after = run.state()
    rec = next(c for c in after["cells"] if c["branch"] == "feat/sess-cf")
    assert rec.get("checkFailed") == {"head": "d" * 40, "cause": "ci-failed", "attempt": 2}
    assert queue.repair_since(factory, "feat/sess-cf", rec, after, "e" * 40) == (
        "ci-failed",
        "d" * 40,
    )


def test_recover_restores_published_ejected_session_without_queue_ref_or_claim(make_run):
    """Astra Pass 4 B1 (#3467): recovery restores published ejected sessions even when an ordinary
    ejection already deleted their queue ref and they hold no GitHub claim, reconciling any parked
    fleet cell and preserving issues and checkFailed for the incoming repair."""
    from botcore_factory import cells, machines, queue

    # 1. Empty recovery host: ejected session is restored so a subsequent repair preserves #42 and
    #    checkFailed.
    run1 = make_run("host-offline", thisMachine="mini", issues=[], claims=[])
    run1.change_world(
        originQueueRefs=[],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/ejected-no-ref",
                    "session": True,
                    "route": "session",
                    "state": "ejected",
                    "machine": "laptop",
                    "issues": [42],
                    "checkFailed": {"head": "a" * 40, "cause": "ci-failed", "attempt": 1},
                }
            ]
        },
    )
    with run1.store.update("clear") as state:
        state["cells"] = []
        state["queue"] = []
    f1 = run1.factory()
    machines.host_set(f1, "mini", drain=False, recover=True)
    rec1 = next((c for c in run1.state()["cells"] if c["branch"] == "feat/ejected-no-ref"), None)
    assert rec1 is not None and rec1["state"] == "ejected" and rec1["issues"] == [42]
    assert cells.seated(run1.state()) == []

    run1.change_world(
        originQueueRefs=[{"branch": "feat/ejected-no-ref", "head": "b" * 40}],
        handoffInbox={
            "rep-1": {
                "id": "rep-1",
                "branch": "feat/ejected-no-ref",
                "head": "b" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        },
    )
    with run1.store.update("ingest-repair") as state:
        assert handoff.ingest_inbox(run1.factory(), state, "2030-01-01T12:00:01Z", []) == 1
    after1 = run1.state()
    assert after1["queue"][0]["issues"] == [42]
    assert queue.repair_since(f1, "feat/ejected-no-ref", after1["cells"][0], after1, "b" * 40) == (
        "ci-failed",
        "a" * 40,
    )

    # 2. Recovery host with a parked fleet cell of the same branch reconciles it to the session.
    run2 = make_run("host-offline", thisMachine="mini", issues=[], claims=[])
    run2.change_world(
        originQueueRefs=[],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/ejected-no-ref",
                    "session": True,
                    "route": "session",
                    "state": "ejected",
                    "machine": "laptop",
                    "issues": [42],
                }
            ]
        },
    )
    with run2.store.update("seed-parked") as state:
        state["cells"] = [
            {
                "branch": "feat/ejected-no-ref",
                "issues": [99],
                "plan": "claude",
                "machine": "old-fleet",
                "state": "parked",
                "ejections": 0,
            }
        ]
        state["queue"] = []
    machines.host_set(run2.factory(), "mini", drain=False, recover=True)
    run2.change_world(
        originQueueRefs=[{"branch": "feat/ejected-no-ref", "head": "c" * 40}],
        handoffInbox={
            "rep-2": {
                "id": "rep-2",
                "branch": "feat/ejected-no-ref",
                "head": "c" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "requestedAt": "2030-01-01T12:01:00Z",
            }
        },
    )
    with run2.store.update("ingest-repair-2") as state:
        assert handoff.ingest_inbox(run2.factory(), state, "2030-01-01T12:01:01Z", []) == 1
    assert run2.state()["queue"][0]["issues"] == [42]


def test_recover_preserves_session_excused_and_last_ejection_history(make_run):
    """Astra Pass 4 B2 / Pass 5 B1 (#3467): rebuilding/reconciling a session cell preserves
    excused count and the full lastEjection record (including excusedAt from ejection_excuse) so
    status reports the original countedEjections and history."""
    from botcore_factory import cells, machines, status

    # 1. Manual ejection_excuse -> build_status_snapshot -> recover onto empty host preserves full
    #    lastEjection record including excusedAt.
    src = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        now="2030-01-02T12:00:00Z",
        cells=[
            {
                "branch": "feat/sess-excused",
                "session": True,
                "route": "session",
                "plan": "session",
                "state": "ejected",
                "machine": "laptop",
                "issues": [],
                "ejections": 1,
                "excused": 0,
                "lastEjection": {
                    "attempt": 1,
                    "cause": "ci-failed",
                    "at": "2030-01-02T11:00:00Z",
                    "excused": None,
                },
            }
        ],
    )
    cells.ejection_excuse(src.factory(), "feat/sess-excused", "transient flake")
    snap = handoff.build_status_snapshot(
        src.factory(), src.state(), "2030-01-02T12:00:00Z", lane_host="workstation"
    )
    snap_cell = next(c for c in snap["cells"] if c["branch"] == "feat/sess-excused")
    expected_last_ej = snap_cell["lastEjection"]
    assert expected_last_ej["excusedAt"] == "2030-01-02T12:00:00Z"

    dst = make_run("host-offline", thisMachine="mini", issues=[], claims=[])
    dst.change_world(originQueueRefs=[], handoffStatus=snap)
    with dst.store.update("clear-dst") as state:
        state["cells"] = []
        state["queue"] = []
    machines.host_set(dst.factory(), "mini", drain=False, recover=True)
    rec_dst = next(c for c in dst.state()["cells"] if c["branch"] == "feat/sess-excused")
    assert rec_dst["lastEjection"] == expected_last_ej
    dst_view = status._cell_view(rec_dst)
    assert dst_view["countedEjections"] == 0 and dst_view["lastEjection"] == expected_last_ej

    # 2. Reconciling an existing local queued session preserves 3 ejections / 2 excused.
    last_ej = {
        "attempt": 3,
        "cause": "conflict",
        "at": "2030-01-01T11:00:00Z",
        "excused": "main moved",
    }
    run = make_run("host-offline", thisMachine="mini", issues=[], claims=[])
    run.change_world(
        originQueueRefs=[{"branch": "feat/sess-hist", "head": "e" * 40}],
        handoffStatus={
            "cells": [
                {
                    "branch": "feat/sess-hist",
                    "session": True,
                    "route": "session",
                    "state": "queued",
                    "machine": "laptop",
                    "issues": [],
                    "ejections": 3,
                    "excused": 2,
                    "lastEjection": last_ej,
                }
            ]
        },
    )
    with run.store.update("seed-local") as state:
        state["cells"] = [
            {
                "branch": "feat/sess-hist",
                "session": True,
                "route": "session",
                "plan": "session",
                "state": "queued",
                "machine": "laptop",
                "issues": [],
                "ejections": 3,
                "excused": 2,
                "lastEjection": last_ej,
            }
        ]
        state["queue"] = []
    factory = run.factory()
    machines.host_set(factory, "mini", drain=False, recover=True)

    rec = next(c for c in run.state()["cells"] if c["branch"] == "feat/sess-hist")
    assert rec["ejections"] == 3 and rec["excused"] == 2
    assert rec["lastEjection"] == last_ej
    view = status._cell_view(rec)
    assert view["countedEjections"] == 1 and view["lastEjection"] == last_ej


VARIABLE_403 = (
    "gh variable get failed: failed to get variable FACTORY_LANE_HOST: HTTP 403: "
    "Resource not accessible by personal access token"
)


def _without_variables(run, monkeypatch, message: str = VARIABLE_403) -> None:
    from botcore_factory.fixture_parts import FixtureGitHub

    def refuse(self, name):
        raise WorldError(message)

    monkeypatch.setattr(FixtureGitHub, "get_variable", refuse)


async def test_a_cell_whose_token_cannot_read_variables_enqueues_on_the_lane_host(
    make_run, monkeypatch
):
    """#4006: the lane's published status names the host, so the cell needs no variables scope."""
    run = make_run("running", thisMachine="workstation")
    run.factory().world.git.publish_handoff_status({"laneHost": "workstation", "queue": []})
    _without_variables(run, monkeypatch)
    result = await run.call(
        "lane_enqueue",
        run.host("factory-cell"),
        worktree="wt/parser",
        title="Accept empty parser input",
        body_file="pr-body.md",
    )
    assert result.success, result.error


async def test_a_cell_whose_token_cannot_read_variables_hands_off_elsewhere(make_run, monkeypatch):
    run = make_run("running", thisMachine="laptop")
    run.factory().world.git.publish_handoff_status({"laneHost": "workstation", "queue": []})
    _without_variables(run, monkeypatch)
    status = await run.call("lane_handoff_status", run.host("factory-cell"))
    assert status.data["host"]["laneHost"] == "workstation"
    refused = await run.call(
        "lane_enqueue", run.host("factory-cell"), worktree="wt/parser", title="t"
    )
    assert refused.error.code == "NOT_LANE_HOST"


@pytest.mark.parametrize(
    ("message", "published"),
    [
        (VARIABLE_403, None),
        (VARIABLE_403, {"queue": []}),
        ("gh variable get failed: HTTP 502", {"laneHost": "workstation", "queue": []}),
    ],
    ids=["nothing-published", "no-host-published", "another-failure"],
)
async def test_the_lane_host_is_never_guessed(make_run, monkeypatch, message, published):
    run = make_run("running", thisMachine="workstation")
    if published is not None:
        run.factory().world.git.publish_handoff_status(published)
    _without_variables(run, monkeypatch, message)
    result = await run.call(
        "lane_enqueue", run.host("factory-cell"), worktree="wt/parser", title="t"
    )
    assert result.error.code == "READ_FAILED"
    assert message in result.error.message


@pytest.mark.parametrize(
    "lane", [{"running": False}, {"stopRequested": True}], ids=["stopped", "stopping"]
)
async def test_a_status_from_before_the_lane_moved_never_makes_this_machine_the_host(
    make_run, monkeypatch, lane
):
    """The variable names another host by now, so a branch queued here would never be taken."""
    run = make_run("running", thisMachine="workstation", lane=lane)
    run.factory().world.git.publish_handoff_status({"laneHost": "workstation", "queue": []})
    _without_variables(run, monkeypatch)
    result = await run.call(
        "lane_enqueue", run.host("factory-cell"), worktree="wt/parser", title="t"
    )
    assert result.error.code == "READ_FAILED"
    assert VARIABLE_403 in result.error.message


async def test_another_repositorys_lane_never_makes_this_machine_the_host(make_run, monkeypatch):
    """One lock serves the machine, and a lane that died leaves ``running`` set."""
    run = make_run("running", thisMachine="workstation")
    lock = run.store.root.parent / "lane.lock"
    holder = json.loads(lock.read_text(encoding="utf-8"))
    lock.write_text(json.dumps({**holder, "repository": "example-org/other"}), encoding="utf-8")
    run.factory().world.git.publish_handoff_status({"laneHost": "workstation", "queue": []})
    _without_variables(run, monkeypatch)
    result = await run.call(
        "lane_enqueue", run.host("factory-cell"), worktree="wt/parser", title="t"
    )
    assert result.error.code == "READ_FAILED"


def test_a_lane_that_starts_publishes_its_status_again(make_run):
    """Nothing changed here since it last published, but another host's status may stand now."""
    run = make_run("running", thisMachine="workstation")
    factory = run.factory()

    def publish() -> bool:
        with factory.store.update("test publish") as state:
            return handoff.maybe_publish_status(factory, state, "2030-01-01T00:00:00Z")

    publish()
    assert publish() is False
    factory.world.git.publish_handoff_status({"laneHost": "laptop", "queue": []})
    resume(factory)
    publish()
    assert factory.world.git.handoff_status()["laneHost"] == "workstation"


def test_remote_handoff_refuses_a_closing_keyword_in_the_prose_before_publishing(make_run):
    """#4034: a remote hand-off is refused BODY_INVALID before anything reaches the inbox, as
    lane-enqueue is, when the body's prose holds a closing keyword pr-open would refuse."""
    from botcore_factory.runtime import Refusal

    remote = make_run(
        laneHost="workstation",
        thisMachine="laptop",
        issues=[{"number": 42, "title": "Session issue", "state": "open"}],
        worktrees={
            "wt/sess": {
                "branch": "feat/sess-inline",
                "head": "a" * 40,
                "review": {"head": "a" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "files": {"body.md": "## Summary\n\nFixes #42 by accepting empty input.\n"},
            }
        },
    )
    remote_factory = remote.factory()
    with pytest.raises(Refusal) as refused:
        handoff.lane_handoff(
            remote_factory, "wt/sess", title="fix", body_file="body.md", session=True, issues=[42]
        )
    assert refused.value.code == "BODY_INVALID"
    assert '"Fixes #42"' in refused.value.message
    assert remote_factory.world.git.handoff_inbox() == []


def test_redact_public_hides_a_whole_stateless_installation_token(make_run):
    """GitHub's stateless installation tokens are JWTs of about 520 characters with dots and
    dashes; a pattern that stopped at the first dot published the rest of the token. An
    identifier with a token's prefix and no dots is not a token and stays."""
    token = "ghs_1234567_eyJ" + "A" * 60 + ".eyJ" + "b_" * 150 + "." + "c-d" * 45
    factory = make_run("running", thisMachine="workstation").factory()
    text = f"fatal: https://x-access-token:{token}@github.com/o/r.git denied."
    cleaned = handoff.redact_public(text, factory)
    assert cleaned == "fatal: https://x-access-token:<redacted>@github.com/o/r.git denied."
    classic = "ghp_" + "a1" * 18
    assert handoff.redact_public(f"token {classic}.", factory) == "token <redacted>."
    name = "ghp_build-and-release-notes-for-the-gateway-example"
    assert handoff.redact_public(f"see {name}.", factory) == f"see {name}."


def test_ingest_drops_a_session_request_its_queue_ref_no_longer_names(make_run):
    """#4673: a session's request whose branch's queue ref names another head, or none, is
    stale: a later hand-off replaced the ref, or a lane host deleted it on refusing the head
    (perhaps another host, whose record of the refusal this one cannot read). Ingesting it
    would queue a replaced or refused head."""
    session = {"session": True, "gatewayRoute": "session", "machine": "laptop"}
    cell = {
        "branch": "feat/s",
        "issues": [],
        "plan": "session",
        "route": "session",
        "session": True,
        "machine": "laptop",
        "state": "queued",
    }
    for refs, queue, head in (
        ([{"branch": "feat/s", "head": "2" * 40}], [{"head": "2" * 40}], "1" * 40),
        ([], [], "3" * 40),
    ):
        run = make_run(
            laneHost="workstation",
            thisMachine="workstation",
            cells=[cell],
            queue=[{"branch": "feat/s", "state": "queued", "attempt": 1, **e} for e in queue],
            originQueueRefs=refs,
            handoffInbox={
                "req-old": {
                    **session,
                    "id": "req-old",
                    "branch": "feat/s",
                    "head": head,
                    "issues": [],
                    "requestedAt": "2030-01-01T11:00:00Z",
                }
            },
        )
        actions: list[str] = []
        with run.store.update("ingest") as state:
            assert handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:00:00Z", actions) == 0
        assert [e["head"] for e in run.state()["queue"]] == [e["head"] for e in queue]
        assert run.world_data()["handoffInbox"] == {}
        assert any("no longer names" in a for a in actions), actions
    # Two in one read: the one its ref names is taken, though its sender's clock says older.
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[cell],
        originQueueRefs=[{"branch": "feat/s", "head": "5" * 40}],
        handoffInbox={
            req_id: {
                **session,
                "id": req_id,
                "branch": "feat/s",
                "head": head,
                "issues": [],
                "requestedAt": sent,
            }
            for req_id, head, sent in (
                ("req-a", "5" * 40, "2030-01-01T11:00:00Z"),
                ("req-b", "4" * 40, "2030-01-01T11:30:00Z"),
            )
        },
    )
    with run.store.update("ingest") as state:
        assert handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:00:00Z", []) == 1
    assert [e["head"] for e in run.state()["queue"]] == ["5" * 40]
    assert run.world_data()["handoffInbox"] == {}


def test_ingest_drops_a_fleet_hand_off_older_than_the_one_it_took(make_run):
    """#4673: a fleet hand-off delayed past a newer one's ingest does not replace the newer head
    on a later tick. Its queue ref cannot order it (a session may write that ref), so the cell
    keeps when the hand-off it took was sent."""
    fleet = {"machine": "laptop", "gatewayRoute": "cell", "branch": "fix/fleet"}
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        cells=[
            {
                "branch": "fix/fleet",
                "issues": [10],
                "route": "codex:gpt-6",
                "plan": "p1",
                "machine": "laptop",
                "state": "working",
            }
        ],
    )
    for req_id, head, sent in (
        ("req-new", "2" * 40, "2030-01-01T12:00:02Z"),
        ("req-old", "1" * 40, "2030-01-01T12:00:01Z"),
    ):
        run.change_world(
            handoffInbox={req_id: {**fleet, "id": req_id, "head": head, "requestedAt": sent}}
        )
        actions: list[str] = []
        with run.store.update("ingest") as state:
            handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:01:00Z", actions)
    assert [e["head"] for e in run.state()["queue"]] == ["2" * 40]
    assert run.world_data()["handoffInbox"] == {}
    assert any("before the hand-off taken at" in a for a in actions), actions
    # A head a recovery queued from its ref: its own request, settled as the same head, orders
    # the older one after it, whose time has a fraction the formatter leaves off a whole second.
    with run.store.update("recovered") as state:
        state["queue"] = [{"branch": "fix/fleet", "head": "3" * 40, "state": "queued"}]
        state["cells"][0].pop("handoffAt")
    for req_id, head, sent in (
        ("req-same", "3" * 40, "2030-01-01T12:00:05Z"),
        ("req-late", "1" * 40, "2030-01-01T12:00:04.500000Z"),
    ):
        run.change_world(
            handoffInbox={req_id: {**fleet, "id": req_id, "head": head, "requestedAt": sent}}
        )
        with run.store.update("ingest") as state:
            handoff.ingest_inbox(run.factory(), state, "2030-01-01T12:01:00Z", actions)
    assert [e["head"] for e in run.state()["queue"]] == ["3" * 40]
    assert run.world_data()["handoffInbox"] == {}


def test_lane_handoff_intake_of_a_newer_head_stops_validating_job(make_run):
    """#5960: ingesting a newer head for a validating branch stops its old job and releases its
    slot hold before another branch uses that slot."""
    from test_lane import entry_of, run_steps

    front, nxt = "feat/export-csv", "fix/retry-backoff"
    new_head = "e" * 40
    run = make_run("running")
    run.change_world(outcomes={"validate": {front: "running", nxt: "running"}})
    assert run_steps(run) == [f"validating {front} in slot 1"]
    job = entry_of(run, front)["run"]
    assert set(run.world_data()["processes"]["running"]) == {job}
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]

    run.change_world(
        handoffInbox={
            "req-newer": {
                "id": "req-newer",
                "branch": front,
                "head": new_head,
                "machine": "laptop",
                "gatewayRoute": "cell",
                "title": "t",
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        }
    )
    actions = run_steps(run)
    assert f"ingested handoff {front} from laptop" in actions
    assert f"validating {nxt} in slot 1" in actions
    assert entry_of(run, front)["head"] == new_head
    assert entry_of(run, front)["state"] == "queued"
    assert run.world_data()["handoffInbox"] == {}
    live = run.world_data()["processes"]["running"]
    assert job not in live, f"{job} still runs in slot 1 beside {sorted(set(live) - {job})}"


def test_lane_handoff_intake_of_a_newer_head_stops_validating_machine_run(make_run, tmp_path):
    """#5960: in machine mode, ingesting a newer head for a validating branch stops its Loam OS
    run, destroys its machine and releases its slot hold."""
    from test_lane import entry_of
    from test_lane_machine import FakeLoamOsHost, _step_machine

    front = "feat/export-csv"
    new_head = "e" * 40
    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    host.default_run_state = "running"
    _step_machine(run, host)
    assert entry_of(run, front)["machineRun"] == "run-1"

    run.change_world(
        handoffInbox={
            "req-newer": {
                "id": "req-newer",
                "branch": front,
                "head": new_head,
                "machine": "laptop",
                "gatewayRoute": "cell",
                "title": "t",
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        }
    )
    actions = _step_machine(run, host)
    assert f"ingested handoff {front} from laptop" in actions
    assert [run_id for run_id, _ in host.stopped] == ["run-1"], (host.stopped, host.destroyed)
    assert [machine for machine, *_ in host.destroyed] == ["mach-1"]
    assert entry_of(run, front)["head"] == new_head
    assert entry_of(run, front)["state"] == "queued"
    assert run.world_data()["handoffInbox"] == {}


@pytest.mark.parametrize("mode", ["slot", "machine"])
def test_lane_handoff_intake_holds_request_and_keeps_slot_when_stop_is_unconfirmed(
    make_run, tmp_path, mode
):
    """#5960: when ingesting a newer head cannot confirm the old validation stopped, the request
    stays in the inbox and the slot stays held so no other branch takes it."""
    from test_lane import entry_of, run_steps
    from test_lane_machine import FakeLoamOsHost, _step_machine

    from botcore_factory.world import HostCallResult

    front, nxt = "feat/export-csv", "fix/retry-backoff"
    new_head = "e" * 40
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    if mode == "slot":
        run.change_world(outcomes={"validate": {front: "running", nxt: "running"}})
        assert run_steps(run) == [f"validating {front} in slot 1"]
        job = entry_of(run, front)["run"]
        run.change_world(outcomes={"kill": {job: "fail: permission denied"}})
    else:
        host.default_run_state = "running"
        _step_machine(run, host)
        # Tick 1 ingest + tick 2 poll_validation + tick 2 ingest all see destroyed=False.
        host.destroy_queue.extend(
            [
                HostCallResult(success=True, data={"destroyed": False}),
                HostCallResult(success=True, data={"destroyed": False}),
                HostCallResult(success=True, data={"destroyed": False}),
            ]
        )

    run.change_world(
        handoffInbox={
            "req-newer": {
                "id": "req-newer",
                "branch": front,
                "head": new_head,
                "machine": "laptop",
                "gatewayRoute": "cell",
                "title": "t",
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        }
    )
    actions = run_steps(run) if mode == "slot" else _step_machine(run, host)
    assert f"ingested handoff {front} from laptop" not in actions
    assert any("held handoff req-newer" in a for a in actions), actions
    assert "req-newer" in run.world_data()["handoffInbox"]
    assert entry_of(run, front)["state"] == "validating"
    assert entry_of(run, front)["slot"] == "1"
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]
    assert not any(nxt in a and "validating" in a for a in actions), actions
    if mode == "machine":
        # Polling the cancelled run past MACHINE_POLL_SECONDS must keep the slot held too.
        actions2 = _step_machine(run, host, advance=20)
        assert not any(nxt in a and "validating" in a for a in actions2), actions2
        assert entry_of(run, front)["state"] == "validating"
        assert entry_of(run, front)["slot"] == "1"
        assert entry_of(run, front)["machineId"] == "mach-1"
        assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]
