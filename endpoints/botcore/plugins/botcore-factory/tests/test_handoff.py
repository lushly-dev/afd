"""Phase 3 remote handoff: status, handoff, watch, sync, inbox ingestion, and real-git refs."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

from botcore_factory import handoff
from botcore_factory.lane import Step
from botcore_factory.lane import step as lane_step
from botcore_factory.real_world import CliGit, make_runner
from botcore_factory.world import WorldError

# ---------------------------------------------------------------------------
# lane-handoff-status
# ---------------------------------------------------------------------------


async def test_handoff_status_filters_cells_to_this_machine_and_keeps_global_count(make_run):
    run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="workstation",
        cells=[
            {"branch": "fix/local", "issues": [101], "state": "working", "machine": "workstation"},
            {"branch": "fix/remote", "issues": [102], "state": "working", "machine": "laptop"},
            {"branch": "fix/parked", "issues": [103], "state": "parked", "machine": "laptop"},
        ],
    )
    res = await run.call("lane_handoff_status")
    assert res.success, res.error
    data = res.data
    assert data["host"] == {"id": "laptop", "isLaneHost": False, "laneHost": "workstation"}
    assert data["cellsActive"] == 2  # seated cells across ALL machines, excluding parked
    assert [c["branch"] for c in data["cells"]] == ["fix/remote"]


async def test_handoff_status_reads_remote_origin_snapshot_when_local_state_is_empty(make_run):
    remote_snapshot = {
        "updatedAt": "2030-01-01T10:00:00Z",
        "laneHost": "host-lane1234",
        "cellsActive": 3,
        "queue": [{"branch": "fix/a", "head": "aaa1111", "state": "validating", "attempt": 1}],
        "held": [],
        "cells": [
            {"branch": "fix/a", "issues": [1], "state": "validating", "machine": "host-lane1234"},
            {"branch": "fix/b", "issues": [2], "state": "working", "machine": "host-cell5678"},
            {"branch": "fix/c", "issues": [3], "state": "working", "machine": "host-other999"},
        ],
        "events": [],
    }
    run = make_run(
        "fresh",
        thisMachine="laptop-hostname",
        machineAlias="host-cell5678",
        laneHost="host-lane1234",
        handoffStatus=remote_snapshot,
    )
    res = await run.call("lane_handoff_status")
    assert res.success, res.error
    assert res.data["host"] == {
        "id": "host-cell5678",
        "isLaneHost": False,
        "laneHost": "host-lane1234",
    }
    assert res.data["cellsActive"] == 3
    assert [c["branch"] for c in res.data["cells"]] == ["fix/b"]
    assert [q["branch"] for q in res.data["queue"]] == ["fix/a"]


async def test_former_lane_host_reads_origin_instead_of_stale_local_state(make_run):
    run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="workstation",
        cells=[
            {"branch": "stale/local", "issues": [101], "state": "working", "machine": "laptop"},
        ],
        handoffStatus={
            "laneHost": "workstation",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [
                {"branch": "fresh/remote", "issues": [202], "state": "working", "machine": "laptop"}
            ],
            "events": [],
        },
        worktrees={
            "wt/stale": {
                "branch": "stale/local",
                "head": "aaa1111",
                "review": {"head": "aaa1111"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            }
        },
    )
    status = await run.call("lane_handoff_status")
    assert status.success, status.error
    assert [c["branch"] for c in status.data["cells"]] == ["fresh/remote"]

    # Handing off a branch that only exists in stale local state is refused NOT_FOUND,
    # never silently written into the abandoned local store.
    stale_handoff = await run.call("lane_handoff", worktree="wt/stale")
    assert not stale_handoff.success and stale_handoff.error.code == "NOT_FOUND"


async def test_handoff_status_refuses_read_failed_when_origin_status_cannot_be_read(make_run):
    run = make_run("fresh", thisMachine="laptop", laneHost="workstation")
    failing_git = run.factory().world.git

    def boom() -> dict[str, Any] | None:
        raise WorldError("network down")

    failing_git.read_handoff_status = boom  # type: ignore[method-assign]
    res = await run.call("lane_handoff_status", run.host(git=failing_git))
    assert not res.success and res.error.code == "READ_FAILED"


async def test_handoff_status_paginates_lists(make_run):
    run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="workstation",
        cells=[
            {"branch": f"fix/r{i}", "issues": [i], "state": "working", "machine": "laptop"}
            for i in range(1, 5)
        ],
    )
    page1 = await run.call("lane_handoff_status", limit=2)
    assert page1.success and len(page1.data["cells"]) == 2 and page1.data["nextCursor"]
    page2 = await run.call("lane_handoff_status", limit=2, cursor=page1.data["nextCursor"])
    assert page2.success and len(page2.data["cells"]) == 2
    assert [c["branch"] for c in page1.data["cells"] + page2.data["cells"]] == [
        "fix/r1",
        "fix/r2",
        "fix/r3",
        "fix/r4",
    ]


# ---------------------------------------------------------------------------
# End-to-end remote cell lifecycle: register -> publish -> handoff -> ingest -> review_verified
# ---------------------------------------------------------------------------


async def test_remote_cell_register_handoff_ingest_and_validates_through_review_verified(make_run):
    # 1. Foreman on the lane host registers a cell assigned to a probed remote host ("laptop").
    run = make_run("fresh", thisMachine="workstation", laneHost="workstation")
    session = await run.take_lane()

    unknown = await run.call(
        "cell_register",
        issues=[101],
        branch="fleet/101-bad",
        route="opus/medium",
        session=session,
        machine="nonexistent-host",
    )
    assert not unknown.success and unknown.error.code == "NOT_FOUND"

    empty_machine = await run.call(
        "cell_register",
        issues=[101],
        branch="fleet/101-bad",
        route="opus/medium",
        session=session,
        machine="   ",
    )
    assert not empty_machine.success and empty_machine.error.code == "VALIDATION_ERROR"

    reg = await run.call(
        "cell_register",
        issues=[101],
        branch="fleet/101-remote",
        route="opus/medium",
        session=session,
        machine="laptop",
    )
    assert reg.success, reg.error
    assert reg.data["cell"]["machine"] == "laptop"

    # Registration immediately published refs/factory/handoff/status with the remote cell.
    published = run.world_data().get("handoffStatus")
    assert published is not None
    assert any(
        c["branch"] == "fleet/101-remote" and c["machine"] == "laptop" for c in published["cells"]
    )

    # 2. Remote machine hands off the branch, shipping reviewRecord + inline body in inbox.
    body_text = "Remote fix summary.\n\nCloses #101\n"
    run.change_world(
        thisMachine="laptop",
        worktrees={
            "wt/101": {
                "branch": "fleet/101-remote",
                "head": "deadbeef",
                "review": {"head": "deadbeef"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "files": {"pr-body.md": body_text},
            }
        },
    )
    handed = await run.call(
        "lane_handoff", worktree="wt/101", title="Remote fix", body_file="pr-body.md"
    )
    assert handed.success, handed.error
    assert handed.data["handedOff"] is True
    inbox_item = run.world_data()["originInbox"]["fleet/101-remote"]
    assert json.loads(inbox_item["reviewRecord"]) == {"head": "deadbeef"}
    assert inbox_item["body"] == body_text

    # 3. Back on the lane host, ONE lane_step() ingests the inbox item, passes the base's
    # review_verified check via slots/review-remote, and starts validation on the same step!
    run.change_world(thisMachine="workstation")
    actions = lane_step(run.factory())
    assert any("ingested fleet/101-remote" in a for a in actions)
    assert run.world_data().get("originInbox", {}) == {}
    q_entry = next(e for e in run.state()["queue"] if e["branch"] == "fleet/101-remote")
    assert q_entry["state"] == "validating", f"Expected validating, got {q_entry}"
    assert q_entry["inlineBody"] == body_text

    # 4. A tampered/mismatched reviewRecord is ejected as review-unverified by the base verifier.
    bad_run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {
                "branch": "fleet/bad-review",
                "issues": [102],
                "state": "working",
                "machine": "laptop",
                "plan": "claude-1",
                "route": "opus/medium",
            }
        ],
        queue=[],
        held=[],
        originQueueRefs=[{"branch": "fleet/bad-review", "head": "1111111"}],
        originInbox={
            "fleet/bad-review": {
                "branch": "fleet/bad-review",
                "head": "1111111",
                "machine": "laptop",
                "reviewRecord": json.dumps({"head": "wronghead"}),
            }
        },
    )
    bad_actions = lane_step(bad_run.factory())
    assert any("ejected fleet/bad-review (review-unverified)" in a for a in bad_actions)


# ---------------------------------------------------------------------------
# lane-handoff (shared state + separate machine remote inbox + guardrails)
# ---------------------------------------------------------------------------


async def test_handoff_in_shared_state_enqueues_from_non_lane_host(make_run):
    run = make_run("running", thisMachine="laptop", laneHost="workstation")
    # lane-enqueue refuses NOT_LANE_HOST and points to lane-handoff.
    refused = await run.call("lane_enqueue", worktree="wt/parser")
    assert not refused.success and refused.error.code == "NOT_LANE_HOST"
    assert "lane-handoff" in refused.error.suggestion

    # lane-handoff succeeds on the same non-lane host.
    res = await run.call(
        "lane_handoff", worktree="wt/parser", title="Parser fix", body_file="pr-body.md"
    )
    assert res.success, res.error
    assert res.data["branch"] == "fix/parser-empty-input"
    assert res.data["state"] == "queued"
    assert run.state()["queue"][-1]["branch"] == "fix/parser-empty-input"


async def test_handoff_on_separate_machine_pushes_queue_and_inbox_with_alias_and_inline_body(
    make_run,
):
    body_text = "Summary of remote fix.\n\nCloses #201\n"
    run = make_run(
        "fresh",
        thisMachine="secret-laptop-hostname",
        machineAlias="host-cell5678",
        laneHost="host-lane1234",
        handoffStatus={
            "laneHost": "host-lane1234",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [
                {
                    "branch": "fleet/201-remote",
                    "issues": [201],
                    "state": "working",
                    "machine": "host-cell5678",
                    "title": "Fix remote parser",
                    "bodyFile": "pr-body.md",
                }
            ],
            "events": [],
        },
        worktrees={
            "wt/201": {
                "branch": "fleet/201-remote",
                "head": "deadbeef",
                "review": {"head": "deadbeef"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
                "uncommitted": [],
                "files": {"pr-body.md": body_text},
            }
        },
    )
    res = await run.call("lane_handoff", worktree="wt/201")
    assert res.success, res.error
    assert res.data["handedOff"] is True
    assert res.data["branch"] == "fleet/201-remote"
    assert res.data["head"] == "deadbeef"
    world = run.world_data()
    # Pushed both the queue ref and the inbox metadata ref with alias (never raw hostname).
    assert {"branch": "fleet/201-remote", "head": "deadbeef"} in world["originQueueRefs"]
    inbox = world["originInbox"]["fleet/201-remote"]
    assert inbox["branch"] == "fleet/201-remote"
    assert inbox["head"] == "deadbeef"
    assert inbox["machine"] == "host-cell5678"
    assert "secret-laptop-hostname" not in str(inbox)
    assert inbox["body"] == body_text
    assert inbox["title"] == "Fix remote parser"


async def test_handoff_on_separate_machine_refuses_wrong_machine_merge_queued_dirty_gate_and_moved(
    make_run,
):
    remote_status = {
        "laneHost": "host-lane1234",
        "cellsActive": 2,
        "queue": [
            {
                "branch": "fleet/202-mq",
                "head": "aaa1111",
                "state": "merge-queued",
                "attempt": 1,
                "pr": 77,
            }
        ],
        "held": [],
        "cells": [
            {
                "branch": "fleet/201-remote",
                "issues": [201],
                "state": "working",
                "machine": "laptop",
            },
            {
                "branch": "fleet/202-mq",
                "issues": [202],
                "state": "queued",
                "machine": "laptop",
            },
            {
                "branch": "fleet/203-other",
                "issues": [203],
                "state": "working",
                "machine": "mini",
            },
            {
                "branch": "fleet/204-repaired",
                "issues": [204],
                "state": "ejected",
                "machine": "laptop",
                "checkFailed": {"head": "old1111", "cause": "final-failed", "attempt": 1},
            },
        ],
        "events": [],
    }
    # 1. Wrong machine -> WRONG_MACHINE
    wrong = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=remote_status,
        worktrees={"wt/other": {"branch": "fleet/203-other", "head": "1111111"}},
    )
    res_wrong = await wrong.call("lane_handoff", worktree="wt/other")
    assert not res_wrong.success and res_wrong.error.code == "WRONG_MACHINE"

    # 2. MERGE_QUEUED -> refused, nothing pushed
    mq_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=remote_status,
        worktrees={"wt/mq": {"branch": "fleet/202-mq", "head": "bbb2222"}},
    )
    res_mq = await mq_run.call("lane_handoff", worktree="wt/mq")
    assert not res_mq.success and res_mq.error.code == "MERGE_QUEUED"
    assert mq_run.world_data().get("originInbox", {}) == {}

    # 3. GATE_EDIT_IN_REPAIR -> refused early on remote machine
    gate_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=remote_status,
        worktrees={
            "wt/204": {
                "branch": "fleet/204-repaired",
                "head": "ccc3333",
                "review": {"head": "ccc3333"},
                "gatePathsChanged": ["scripts/check-file-size.mjs"],
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            }
        },
    )
    res_gate = await gate_run.call("lane_handoff", worktree="wt/204")
    assert not res_gate.success and res_gate.error.code == "GATE_EDIT_IN_REPAIR"
    assert gate_run.world_data().get("originInbox", {}) == {}

    # 4. Dirty worktree -> DIRTY_WORKTREE, nothing pushed
    dirty_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=remote_status,
        worktrees={
            "wt/201": {
                "branch": "fleet/201-remote",
                "head": "deadbeef",
                "uncommitted": ["src/a.py"],
            }
        },
    )
    dirty = await dirty_run.call("lane_handoff", worktree="wt/201")
    assert not dirty.success and dirty.error.code == "DIRTY_WORKTREE"
    assert dirty_run.world_data().get("originInbox", {}) == {}

    # 5. Head moves during prequeue -> HEAD_MOVED, nothing pushed
    moved_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus=remote_status,
        worktrees={
            "wt/201": {
                "branch": "fleet/201-remote",
                "head": "deadbeef",
                "review": {"head": "deadbeef"},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            }
        },
    )
    orig_prequeue = handoff.queue._prequeue

    def mutate_head(factory, worktree):
        stages = orig_prequeue(factory, worktree)
        factory.world.git.store.data["worktrees"][worktree]["head"] = "cafebabe"
        return stages

    moved_run_monkey = pytest.MonkeyPatch()
    moved_run_monkey.setattr(handoff.queue, "_prequeue", mutate_head)
    try:
        moved = await moved_run.call("lane_handoff", worktree="wt/201")
    finally:
        moved_run_monkey.undo()
    assert not moved.success and moved.error.code == "HEAD_MOVED"
    assert moved_run.world_data().get("originInbox", {}) == {}


# ---------------------------------------------------------------------------
# Privacy, resilience, deduplication, and slot safety on the lane host
# ---------------------------------------------------------------------------


async def test_public_status_snapshot_never_leaks_local_events_lane_error_or_detail_lines(make_run):
    run = make_run(
        "running",
        thisMachine="secret-lane-hostname",
        machineAlias="host-lane1234",
        laneHost="host-lane1234",
        cells=[
            {
                "branch": "fleet/local",
                "issues": [101],
                "state": "working",
                "machine": "secret-lane-hostname",
                "worktree": "/private/local/path",
                "thread": "secret-thread-id",
            },
            {
                "branch": "fleet/remote",
                "issues": [102],
                "state": "ejected",
                "machine": "host-cell5678",
            },
        ],
        events=[
            {
                "id": "ev-err",
                "type": "lane-error",
                "detail": "git failed at /home/secret/slot/1",
                "lines": ["fatal: /home/secret/slot/1"],
                "at": "2030-01-01T10:00:00Z",
                "open": True,
            },
            {
                "id": "ev-local",
                "type": "ejected",
                "branch": "fleet/local",
                "machine": "secret-lane-hostname",
                "reason": "review-unverified",
                "detail": "Its worktree /private/local/path is gone",
                "lines": ["/private/local/path"],
                "at": "2030-01-01T10:01:00Z",
                "open": True,
            },
            {
                "id": "ev-remote",
                "type": "ejected",
                "branch": "fleet/remote",
                "machine": "host-cell5678",
                "reason": "tests-failed",
                "detail": "FAIL /lane/secret/build/test.ts",
                "lines": ["FAIL /lane/secret/build/test.ts"],
                "suspects": [{"pr": 9, "branch": "x"}],
                "logPath": "attempts/fleet-remote-1.log",
                "at": "2030-01-01T10:02:00Z",
                "open": True,
            },
        ],
    )
    snap = handoff.public_status_snapshot(run.factory(), run.state())
    serialized = json.dumps(snap)
    assert "secret-lane-hostname" not in serialized
    assert "/private/local/path" not in serialized
    assert "secret-thread-id" not in serialized
    assert "/home/secret/slot/1" not in serialized
    assert "/lane/secret/build" not in serialized
    assert "suspects" not in serialized
    assert [e["id"] for e in snap["events"]] == ["ev-remote"]
    ev = snap["events"][0]
    assert "detail" not in ev and "lines" not in ev
    assert ev["logPath"] == "attempts/fleet-remote-1.log"
    assert ev["reason"] == "tests-failed"


async def test_corrupt_inbox_hijack_traversal_and_status_push_failure_never_pause_lane(make_run):
    run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {
                "branch": "fleet/remote",
                "issues": [102],
                "state": "working",
                "machine": "laptop",
                "plan": "claude-1",
                "route": "opus/medium",
            }
        ],
        queue=[],
        held=[],
        originQueueRefs=[{"branch": "fleet/remote", "head": "abc1234"}],
        originInbox={
            "fleet/corrupt": "not-a-dict",
            "fleet/mismatch": {"branch": "fleet/other", "head": "9999999", "machine": "laptop"},
            "fleet/remote": {
                "branch": "fleet/remote",
                "head": "abc1234",
                "machine": "attacker-machine",
                "bodyFile": "../../etc/passwd",
            },
        },
    )
    # Fail status publish too -> must NEVER pause the lane.
    run.change_world(outcomes={"publishHandoffStatus": "fail: origin timeout"})
    lane_step(run.factory())
    assert not run.state()["lane"].get("paused")
    # Cell ownership was NOT hijacked and corrupt/invalid inbox items were cleaned up.
    cell = next(c for c in run.state()["cells"] if c["branch"] == "fleet/remote")
    assert cell["machine"] == "laptop"
    assert run.state()["queue"] == []
    assert run.world_data().get("originInbox", {}) == {}


async def test_single_host_never_publishes_and_remote_deduplicates_unchanged_digest(make_run):
    # Single-host fleet: zero handoffStatus pushes.
    local_run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {"branch": "fix/local", "issues": [101], "state": "working", "machine": "workstation"}
        ],
        queue=[],
        held=[],
    )
    lane_step(local_run.factory())
    assert local_run.world_data().get("handoffStatus") is None

    # Remote cell present -> publishes ONCE outside the state lock; a second step with an
    # unchanged snapshot digest (even with an action or ticking clock) does NOT republish.
    remote_run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[{"branch": "fix/remote", "issues": [101], "state": "working", "machine": "laptop"}],
        queue=[],
        held=[],
    )
    publishes: list[dict[str, Any]] = []
    factory = remote_run.factory()
    orig_publish = factory.world.git.publish_handoff_status

    def counting_publish(payload: dict[str, Any]) -> None:
        # Must run outside factory.store.update's state lock.
        assert not (factory.store.root / "state.lock").exists()
        publishes.append(payload)
        orig_publish(payload)

    factory.world.git.publish_handoff_status = counting_publish  # type: ignore[method-assign]
    lane_step(factory)
    assert len(publishes) == 1
    assert remote_run.state()["lane"].get("handoffPublished") is True
    assert remote_run.state()["lane"].get("handoffDigest")

    # Even when a step has actions (e.g., an inbox read skipped), an unchanged snapshot digest
    # must not force-push a duplicate status commit.
    orig_inbox = factory.world.git.inbox_items
    factory.world.git.inbox_items = lambda: (_ for _ in ()).throw(WorldError("transient"))  # type: ignore[method-assign]
    try:
        actions2 = lane_step(factory)
    finally:
        factory.world.git.inbox_items = orig_inbox  # type: ignore[method-assign]
    assert actions2  # non-empty self.actions would have republished without digest deduplication
    assert len(publishes) == 1

    # Drop the remote cell -> publishes cleared snapshot once and resets handoffPublished.
    drop = await remote_run.call("lane_drop", branch="fix/remote", reason="done")
    assert drop.success, drop.error
    assert remote_run.world_data()["handoffStatus"]["cells"] == []
    assert remote_run.state()["lane"].get("handoffPublished") is False

    # Subsequent steps do not publish again.
    remote_run.change_world(handoffStatus=None)
    lane_step(remote_run.factory())
    assert remote_run.world_data().get("handoffStatus") is None


async def test_ingest_inbox_defers_delete_kills_validating_slot_and_preserves_merge_queued(
    make_run,
):
    # 1. MERGE_QUEUED branch is not overwritten; redundant inbox item is scheduled for delete.
    mq_run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {
                "branch": "fleet/mq",
                "issues": [101],
                "state": "queued",
                "machine": "laptop",
                "plan": "claude-1",
                "route": "claude-sonnet",
            }
        ],
        queue=[
            {
                "branch": "fleet/mq",
                "head": "aaa1111",
                "state": "merge-queued",
                "attempt": 1,
                "pr": 55,
            }
        ],
        held=[],
        originQueueRefs=[{"branch": "fleet/mq", "head": "bbb2222"}],
        originInbox={
            "fleet/mq": {"branch": "fleet/mq", "head": "bbb2222", "machine": "laptop"},
        },
    )
    actions, deletes = handoff.ingest_inbox(mq_run.factory(), mq_run.state())
    assert actions == []
    assert deletes == [("fleet/mq", "bbb2222")]
    # Inbox ref is NOT deleted yet before state commit.
    assert "fleet/mq" in mq_run.world_data()["originInbox"]
    handoff.flush_inbox_deletes(mq_run.factory(), deletes)
    assert mq_run.world_data()["originInbox"] == {}

    # 2. Replacing a currently validating entry kills its process and releases its slot lock.
    killed: list[str] = []
    released_slots: list[str] = []
    val_run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {
                "branch": "fleet/val",
                "issues": [102],
                "state": "validating",
                "machine": "laptop",
                "plan": "claude-1",
                "route": "claude-sonnet",
            }
        ],
        queue=[
            {
                "branch": "fleet/val",
                "head": "old1111",
                "state": "validating",
                "slot": "1",
                "run": "run-proc-1",
                "attempt": 1,
            }
        ],
        held=[],
        originQueueRefs=[{"branch": "fleet/val", "head": "new2222"}],
        originInbox={
            "fleet/val": {"branch": "fleet/val", "head": "new2222", "machine": "laptop"},
        },
    )
    val_factory = val_run.factory()
    val_factory.world.processes.kill = lambda handle: killed.append(handle)  # type: ignore[method-assign]
    val_state = val_run.state()
    val_actions, val_deletes = handoff.ingest_inbox(
        val_factory, val_state, release_slot_lock=released_slots.append
    )
    assert any("ingested fleet/val" in a for a in val_actions)
    assert killed == ["run-proc-1"]
    assert released_slots == ["1"]
    assert val_deletes == [("fleet/val", "new2222")]
    assert val_state["queue"][0]["state"] == "queued"

    # 3. Merging.pr_body prefers entry["inlineBody"] without needing a local worktree path.
    body_text = "Remote body text\n\nCloses #102\n"
    step_obj = Step(mq_run.factory(), mq_run.state())
    entry = {
        "branch": "fleet/mq",
        "head": "aaa1111",
        "validatedHead": "aaa1111",
        "base": "base123",
        "tree": "tree456",
        "issues": [102],
        "attempt": 1,
        "bodyFile": "pr-body.md",
        "inlineBody": body_text,
    }
    rendered = step_obj.pr_body(entry)
    assert "Remote body text" in rendered and "Closes #102" in rendered


# ---------------------------------------------------------------------------
# lane-handoff-watch
# ---------------------------------------------------------------------------


async def test_handoff_watch_filters_to_this_machine_delivers_once_and_validates(make_run):
    run = make_run(
        "ejected",
        thisMachine="laptop",
        laneHost="workstation",
        cells=[
            {"branch": "fix/local", "issues": [1], "state": "ejected", "machine": "workstation"},
            {"branch": "fix/remote", "issues": [2], "state": "ejected", "machine": "laptop"},
        ],
        events=[
            {
                "id": "ev-local",
                "type": "ejected",
                "branch": "fix/local",
                "machine": "workstation",
                "reason": "tests-failed",
                "detail": "local fail",
                "at": "2030-01-01T10:00:00Z",
                "deliveredTo": [],
            },
            {
                "id": "ev-remote",
                "type": "ejected",
                "branch": "fix/remote",
                "machine": "laptop",
                "reason": "tests-failed",
                "detail": "remote fail",
                "at": "2030-01-01T10:01:00Z",
                "deliveredTo": [],
            },
        ],
    )
    bad_consumer = await run.call("lane_handoff_watch", consumer="   ")
    assert not bad_consumer.success and bad_consumer.error.code == "VALIDATION_ERROR"
    bad_timeout = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=-1)
    assert not bad_timeout.success and bad_timeout.error.code == "VALIDATION_ERROR"

    first = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert first.success
    assert [e["id"] for e in first.data["events"]] == ["ev-remote"]

    second = await run.call("lane_handoff_watch", consumer="laptop", timeout_ms=0)
    assert second.success
    assert second.data == {"events": [], "timedOut": True}


async def test_handoff_watch_remote_poll_interval_pruning_empty_id_and_merged_events(make_run):
    assert handoff.REMOTE_POLL_SECONDS >= 5.0
    run = make_run(
        "fresh",
        thisMachine="laptop-host",
        machineAlias="host-cell5678",
        laneHost="host-lane1234",
        handoffStatus={
            "laneHost": "host-lane1234",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [
                {
                    "branch": "fix/merged",
                    "issues": [5],
                    "state": "working",
                    "machine": "host-cell5678",
                }
            ],
            "events": [
                {
                    "id": "",
                    "type": "ejected",
                    "branch": "fix/no-id",
                    "machine": "host-cell5678",
                    "reason": "tests-failed",
                },
                {
                    "id": "ev-other",
                    "type": "ejected",
                    "branch": "fix/other",
                    "machine": "host-other999",
                    "reason": "conflict",
                },
                {
                    "id": "ev-1",
                    "type": "merged",
                    "branch": "fix/merged",
                    "at": "2030-01-01T10:00:00Z",
                    "open": True,
                },
            ],
        },
    )
    first = await run.call("lane_handoff_watch", consumer="cell-watch", timeout_ms=0)
    assert first.success
    # Empty id skipped; merged event matched via remote cells lookup!
    assert [e["id"] for e in first.data["events"]] == ["ev-1"]
    assert run.state()["handoffDelivered"]["cell-watch"] == [
        "host-lane1234:ev-1:2030-01-01T10:00:00Z"
    ]

    second = await run.call("lane_handoff_watch", consumer="cell-watch", timeout_ms=0)
    assert second.success and second.data == {"events": [], "timedOut": True}

    # Same lane host resets and reuses ev-1 with a new timestamp -> delivered & old key pruned!
    run.change_world(
        handoffStatus={
            "laneHost": "host-lane1234",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [],
            "events": [
                {
                    "id": "ev-1",
                    "type": "ejected",
                    "branch": "fix/new",
                    "machine": "host-cell5678",
                    "reason": "tests-failed",
                    "at": "2030-01-02T10:00:00Z",
                    "open": True,
                }
            ],
        }
    )
    third = await run.call("lane_handoff_watch", consumer="cell-watch", timeout_ms=0)
    assert third.success
    assert [e["id"] for e in third.data["events"]] == ["ev-1"]
    assert run.state()["handoffDelivered"]["cell-watch"] == [
        "host-lane1234:ev-1:2030-01-02T10:00:00Z"
    ]


async def test_recheck_hardening_empty_machine_watch_blip_gate_allowed_policy_and_oserror(
    make_run, tmp_path: Path
):
    from botcore_factory.commands import GIT, POLICIES

    # 1. POLICIES["cell_register"] declares GIT capabilities.
    assert POLICIES["cell_register"].capabilities == GIT

    # 2. _ingest_one rejects inbox item with missing/empty machine when cell is registered.
    run = make_run(
        "running",
        thisMachine="workstation",
        laneHost="workstation",
        cells=[
            {
                "branch": "fleet/empty-m",
                "issues": [101],
                "state": "working",
                "machine": "laptop",
                "plan": "claude-1",
                "route": "opus/medium",
                "gateAllowed": {
                    "head": "abc1234",
                    "reason": "private-foreman-diagnosis-text",
                    "at": "2030-01-01T00:00:00Z",
                },
            }
        ],
        queue=[],
        held=[],
        originQueueRefs=[{"branch": "fleet/empty-m", "head": "abc1234"}],
        originInbox={
            "fleet/empty-m": {"branch": "fleet/empty-m", "head": "abc1234", "machine": ""},
        },
    )
    actions, deletes = handoff.ingest_inbox(run.factory(), run.state())
    assert any("rejected mismatched-machine" in a for a in actions)
    assert deletes == [("fleet/empty-m", "abc1234")]
    assert run.state()["queue"] == []

    # 3. public_status_snapshot projects only gateAllowed["head"], never its free-form reason.
    snap = handoff.public_status_snapshot(run.factory(), run.state())
    assert "private-foreman-diagnosis-text" not in json.dumps(snap)
    cell_row = next(c for c in snap["cells"] if c["branch"] == "fleet/empty-m")
    assert cell_row["gateAllowed"] == {"head": "abc1234"}

    # 4. handoff_watch does not fall back to stale local events on transient origin WorldError.
    blip_run = make_run(
        "ejected",
        thisMachine="laptop",
        laneHost="workstation",
        cells=[{"branch": "fix/stale", "issues": [1], "state": "ejected", "machine": "laptop"}],
        events=[
            {
                "id": "ev-stale",
                "type": "ejected",
                "branch": "fix/stale",
                "machine": "laptop",
                "at": "2030-01-01T00:00:00Z",
                "deliveredTo": [],
            }
        ],
    )
    failing_git = blip_run.factory().world.git

    def blip() -> dict[str, Any] | None:
        raise WorldError("transient network blip")

    failing_git.read_handoff_status = blip  # type: ignore[method-assign]
    watched = await blip_run.call(
        "lane_handoff_watch", blip_run.host(git=failing_git), consumer="laptop", timeout_ms=0
    )
    assert watched.success and watched.data == {"events": [], "timedOut": True}

    # 5. CliGit.write_review_record wraps OSError in WorldError and leaves no .tmp behind.
    bad_target = tmp_path / "blocker-file"
    bad_target.write_text("x", encoding="utf-8")
    impossible_path = str(bad_target / "nested" / "afd-review-record.json")
    git = CliGit(lambda args, stdin=None, check=True: impossible_path)
    with pytest.raises(WorldError, match="Writing review record"):
        git.write_review_record(str(tmp_path), "{}")


# ---------------------------------------------------------------------------
# lane-handoff-sync
# ---------------------------------------------------------------------------


async def test_handoff_sync_reports_status_marks_excerpt_and_blocks_unsafe_log_path(make_run):
    run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus={
            "laneHost": "workstation",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [
                {"branch": "fix/remote", "issues": [2], "state": "ejected", "machine": "laptop"}
            ],
            "events": [
                {
                    "id": "ev-1",
                    "type": "ejected",
                    "branch": "fix/remote",
                    "machine": "laptop",
                    "reason": "tests-failed",
                    "detail": "AssertionError: boom",
                    "logPath": "attempts/fix-remote-1.log",
                    "lines": ["FAIL test_a.py", "AssertionError: boom"],
                }
            ],
        },
        worktrees={"wt/remote": {"branch": "fix/remote", "head": "old1111"}},
        originQueueRefs=[{"branch": "fix/remote", "head": "new2222"}],
    )
    res = await run.call("lane_handoff_sync", worktree="wt/remote")
    assert res.success, res.error
    assert res.data["branch"] == "fix/remote"
    assert res.data["head"] == "new2222"
    assert res.data["worktreeHead"] == "new2222"
    assert res.data["fastForwarded"] is True
    assert res.data["laneRef"] == "refs/factory/lane/fix/remote"
    assert res.data["logPath"] == "attempts/fix-remote-1.log"
    assert res.data["excerpt"] is True
    assert res.data["reason"] == "tests-failed"
    materialized = run.store.root / "attempts" / "fix-remote-1.log"
    assert materialized.exists()
    text = materialized.read_text(encoding="utf-8")
    assert text.startswith(handoff.EXCERPT_HEADER)
    assert "AssertionError: boom" in text

    # Unsafe logPath is never echoed back or written outside attempts/.
    unsafe_run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        handoffStatus={
            "laneHost": "workstation",
            "cellsActive": 1,
            "queue": [],
            "held": [],
            "cells": [
                {"branch": "fix/bad", "issues": [3], "state": "ejected", "machine": "laptop"}
            ],
            "events": [
                {
                    "id": "ev-bad",
                    "type": "ejected",
                    "branch": "fix/bad",
                    "machine": "laptop",
                    "reason": "tests-failed",
                    "logPath": "../evil.log",
                    "lines": ["pwned"],
                }
            ],
        },
        worktrees={"wt/bad": {"branch": "fix/bad", "head": "old1111", "uncommitted": ["wip.py"]}},
        originQueueRefs=[{"branch": "fix/bad", "head": "new2222"}],
    )
    unsafe_res = await unsafe_run.call("lane_handoff_sync", worktree="wt/bad")
    assert unsafe_res.success, unsafe_res.error
    assert unsafe_res.data["logPath"] is None
    assert unsafe_res.data["fastForwarded"] is False
    assert unsafe_res.data["worktreeHead"] == "old1111"
    assert not (unsafe_run.store.root.parent / "evil.log").exists()

    assert handoff._safe_attempts_log("../evil.log") is None
    assert handoff._safe_attempts_log("/etc/passwd") is None
    assert handoff._safe_attempts_log("C:attempts/evil.log") is None
    assert handoff._safe_attempts_log("other/file.log") is None
    assert handoff._safe_attempts_log("attempts/../evil.log") is None
    assert handoff._safe_attempts_log("attempts/ok-1.log") is not None


async def test_handoff_sync_refuses_not_found_and_sync_failed(make_run):
    run = make_run(
        "fresh",
        thisMachine="laptop",
        laneHost="workstation",
        worktrees={"wt/stray": {"branch": "fix/unknown", "head": "1111111"}},
    )
    missing = await run.call("lane_handoff_sync", worktree="wt/stray")
    assert not missing.success and missing.error.code == "NOT_FOUND"

    # Git error -> SYNC_FAILED
    fail_run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="workstation",
        worktrees={"wt/parser": {"branch": "fix/parser-empty-input", "head": "a1b2c3d"}},
    )
    failing_git = fail_run.factory().world.git

    def boom(worktree: str, branch: str):
        raise WorldError("origin unreachable")

    failing_git.sync_worktree = boom  # type: ignore[method-assign]
    failed = await fail_run.call(
        "lane_handoff_sync", fail_run.host(git=failing_git), worktree="wt/parser"
    )
    assert not failed.success and failed.error.code == "SYNC_FAILED"


# ---------------------------------------------------------------------------
# factory-cell host exposure
# ---------------------------------------------------------------------------


async def test_factory_cell_host_exposes_and_runs_all_four_handoff_commands(make_run):
    run = make_run("running", thisMachine="laptop", laneHost="workstation")
    host = run.host("factory-cell")
    names = set(host.list_command_names())
    assert {
        "lane_handoff_status",
        "lane_handoff",
        "lane_handoff_watch",
        "lane_handoff_sync",
    }.issubset(names)
    status = await run.call("lane_handoff_status", host)
    assert status.success, status.error


# ---------------------------------------------------------------------------
# Real git (CliGit against a local bare origin.git)
# ---------------------------------------------------------------------------


def _git(cwd: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return done.stdout.strip()


def test_real_git_handoff_status_inbox_review_record_and_sync_round_trip(tmp_path: Path):
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "--bare", str(origin)], check=True, capture_output=True)

    lane_repo = tmp_path / "lane"
    subprocess.run(["git", "clone", str(origin), str(lane_repo)], check=True, capture_output=True)
    _git(lane_repo, "config", "user.name", "Test")
    _git(lane_repo, "config", "user.email", "test@example.com")
    (lane_repo / "README.md").write_text("hello\n", encoding="utf-8")
    _git(lane_repo, "add", "README.md")
    _git(lane_repo, "commit", "-m", "init")
    _git(lane_repo, "push", "-u", "origin", "HEAD:main")

    cell_repo = tmp_path / "cell"
    subprocess.run(["git", "clone", str(origin), str(cell_repo)], check=True, capture_output=True)
    _git(cell_repo, "config", "user.name", "Test")
    _git(cell_repo, "config", "user.email", "test@example.com")
    _git(cell_repo, "checkout", "-b", "fleet/42-demo", "origin/main")

    lane_git = CliGit(make_runner(str(lane_repo)))
    cell_git = CliGit(make_runner(str(cell_repo)))

    # 1. Handoff status ref: None before publish, exact round-trip after publish.
    assert cell_git.read_handoff_status() is None
    snapshot = {"laneHost": "host-lane", "cellsActive": 1, "queue": [], "held": [], "cells": []}
    lane_git.publish_handoff_status(snapshot)
    assert cell_git.read_handoff_status() == snapshot

    # 2. Review record read/write stays in git-dir (working tree stays clean).
    assert cell_git.read_review_record(str(cell_repo)) is None
    record_json = json.dumps({"schema": 1, "head": "abc", "verdict": "pass"}) + "\n"
    cell_git.write_review_record(str(cell_repo), record_json)
    assert cell_git.read_review_record(str(cell_repo)) == record_json
    assert cell_git.uncommitted(str(cell_repo)) == []

    # 3. Inbox ref: publish, read (_refBranch), guard expected_head, handle corrupt ref, delete.
    (cell_repo / "a.txt").write_text("v1\n", encoding="utf-8")
    _git(cell_repo, "add", "a.txt")
    _git(cell_repo, "commit", "-m", "v1")
    head1 = _git(cell_repo, "rev-parse", "HEAD")

    cell_git.push_queue_ref(str(cell_repo), "fleet/42-demo", head1)
    cell_git.publish_inbox(
        "fleet/42-demo",
        {"branch": "fleet/42-demo", "head": head1, "machine": "host-cell", "body": "PR body"},
    )
    # Also push a corrupt ref with no handoff.json to prove inbox_items never crashes the lane.
    _git(cell_repo, "push", "origin", f"{head1}:refs/factory/inbox/fleet/corrupt")

    items = {item["_refBranch"]: item for item in lane_git.inbox_items()}
    assert items["fleet/42-demo"]["head"] == head1
    assert items["fleet/42-demo"]["body"] == "PR body"
    assert items["fleet/corrupt"].get("_corrupt") is True
    lane_git.delete_inbox("fleet/corrupt")

    # Wrong expected_head leaves the inbox item untouched.
    lane_git.delete_inbox("fleet/42-demo", expected_head="wronghead")
    assert len(lane_git.inbox_items()) == 1

    # Matching expected_head deletes it cleanly.
    lane_git.delete_inbox("fleet/42-demo", expected_head=head1)
    assert lane_git.inbox_items() == []

    # 4. sync_worktree prefers refs/heads/<branch> over refs/factory/queue/<branch> even when both
    # exist, fast-forwards clean worktrees, and preserves dirty worktrees with fast_forwarded=False.
    _git(lane_repo, "fetch", "origin", "+refs/factory/queue/fleet/42-demo:refs/heads/fleet/42-demo")
    _git(lane_repo, "checkout", "fleet/42-demo")
    (lane_repo / "b.txt").write_text("from lane\n", encoding="utf-8")
    _git(lane_repo, "add", "b.txt")
    _git(lane_repo, "commit", "-m", "lane update")
    head2 = _git(lane_repo, "rev-parse", "HEAD")
    # Leave refs/factory/queue/fleet/42-demo at head1 while refs/heads/fleet/42-demo is at head2!
    _git(lane_repo, "push", "--force", "origin", f"{head2}:refs/heads/fleet/42-demo")

    synced = cell_git.sync_worktree(str(cell_repo), "fleet/42-demo")
    assert synced.head == head2
    assert synced.worktree_head == head2
    assert synced.fast_forwarded is True
    assert synced.lane_ref == "refs/factory/lane/fleet/42-demo"
    assert _git(cell_repo, "rev-parse", "HEAD") == head2

    # Dirty worktree keeps uncommitted edits while still fetching refs/factory/lane/<branch>.
    (lane_repo / "c.txt").write_text("from lane 2\n", encoding="utf-8")
    _git(lane_repo, "add", "c.txt")
    _git(lane_repo, "commit", "-m", "lane update 2")
    head3 = _git(lane_repo, "rev-parse", "HEAD")
    _git(lane_repo, "push", "--force", "origin", f"{head3}:refs/heads/fleet/42-demo")

    (cell_repo / "wip.txt").write_text("keep me\n", encoding="utf-8")
    synced_dirty = cell_git.sync_worktree(str(cell_repo), "fleet/42-demo")
    assert synced_dirty.head == head3
    assert synced_dirty.worktree_head == head2
    assert synced_dirty.fast_forwarded is False
    assert synced_dirty.lane_ref == "refs/factory/lane/fleet/42-demo"
    assert _git(cell_repo, "rev-parse", "HEAD") == head2
    assert _git(cell_repo, "rev-parse", "refs/factory/lane/fleet/42-demo") == head3
    assert (cell_repo / "wip.txt").read_text(encoding="utf-8") == "keep me\n"
