"""Remote-machine hand-off (Phase 3 / Job 13): commands, refusals, lane ingestion and git refs."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from botcore_factory import handoff
from botcore_factory.lane import step
from botcore_factory.real_world import CliGit, make_runner
from botcore_factory.world import WorldError


def _clean_git_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)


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
    assert status_res.data["cellsActive"] == 5
    assert len(status_res.data["queue"]) == 2
    assert status_res.data["host"] == {
        "id": "laptop",
        "isLaneHost": False,
        "laneHost": "workstation",
    }


async def test_lane_handoff_queues_branch_from_remote_machine_and_records_machine(make_run):
    run = make_run("running", thisMachine="laptop")
    cell_host = run.host("factory-cell")
    res = await run.call(
        "lane_handoff",
        cell_host,
        worktree="wt/parser",
        title="Accept empty parser input",
        body_file="pr-body.md",
    )
    assert res.success, res.error
    data = res.data
    assert data["state"] == "queued"
    assert data["position"] == 3
    assert data["head"] == "a1b2c3d"
    assert data["handedOff"] is True
    assert data["machine"] == "laptop"
    assert data["laneHost"] == "workstation"
    # Queue ref pushed to origin and cell tagged with remote machine.
    refs = {r["branch"]: r["head"] for r in run.world_data()["originQueueRefs"]}
    assert refs["fix/parser-empty-input"] == "a1b2c3d"
    status_res = await run.call("lane_handoff_status", cell_host)
    assert status_res.success
    assert [c["branch"] for c in status_res.data["cells"]] == ["fix/parser-empty-input"]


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
    before = run.snapshot()
    res = await run.call("lane_handoff", worktree="wt/parser", title="t", body_file="pr-body.md")
    assert not res.success
    assert res.error.code == "WRITE_FAILED"
    assert "lane-handoff" in res.error.suggestion
    assert run.snapshot() == before


async def test_lane_handoff_watch_filters_to_this_machine_and_delivers_once(make_run):
    run = make_run(
        "running",
        thisMachine="laptop",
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
    origin = tmp_path / "origin.git"
    lane_repo = tmp_path / "lane"
    cell_repo = tmp_path / "cell"

    init_run = make_runner(str(tmp_path))
    init_run(["git", "init", "--bare", str(origin)])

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
    payload = {"id": "req-1", "branch": "fix/remote-branch", "head": head, "machine": "host-cell"}
    cell_git.push_handoff_inbox(str(cell_repo), "req-1", "fix/remote-branch", head, payload)
    inbox = lane_git.handoff_inbox()
    assert inbox == [payload]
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
    init(["git", "init", "--bare", str(origin)])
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
    bad_commit = git._commit_files({"request.json": "[1, 2, 3]"}, "corrupt", cwd=str(repo))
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

    # MERGE_QUEUED refusal in lane_handoff.
    mq_run = make_run("running", thisMachine="laptop")
    with mq_run.store.update("mq") as state:
        state["queue"].append(
            {
                "branch": "fix/parser-empty-input",
                "head": "a1b2c3d",
                "state": "merge-queued",
                "pr": 77,
            }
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
