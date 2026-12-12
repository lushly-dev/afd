"""Push-lease survival across ``lane-drop`` and re-register (lushly-dev/afd#4864)."""

from __future__ import annotations

import json
from typing import Any

import pytest
from test_lane import events, prs, run_steps

from botcore_factory import cells, loam_os
from botcore_factory import queue as lane_queue
from botcore_factory.lane import Step

BRANCH = "feat/export-csv"
ISSUE = 104
WORKTREE = "wt/export-csv"


@pytest.fixture
def lane(make_run):
    run = make_run("running")
    with run.store.update("focus on feat/export-csv") as state:
        state["queue"] = [e for e in state["queue"] if e["branch"] == BRANCH]
        state["cells"] = [c for c in state["cells"] if c["branch"] == BRANCH]
    return run


def _saved_head(run, branch: str) -> str | None:
    entry = (run.state()["lane"].get("pushedHeads") or {}).get(branch)
    return entry["head"] if isinstance(entry, dict) else entry


def _push_open_pr_then_drop(run) -> str:
    """Validate and push attempt 1 to open PR 600, eject on CI failure, then lane-drop."""
    run.change_world(outcomes={"checks": {BRANCH: "failure"}})
    run_steps(run, 3)
    [ejected] = events(run, "ejected")
    assert ejected["reason"] == "ci-failed"
    open_pr = prs(run)["600"]
    assert open_pr["state"] == "OPEN"
    first_head = str(open_pr["head"])
    assert first_head
    dropped = cells.drop(run.factory(), BRANCH, "reordering queue")
    assert dropped["dropped"] is True
    assert all(c["branch"] != BRANCH for c in run.state()["cells"])
    return first_head


def _reregister_and_enqueue_new_fold(run, new_commit: str = "d4e5f6a", new_main: str = "main-1"):
    """Re-register the dropped branch, advance main, and enqueue a new commit."""
    cells.register(run.factory(), [ISSUE], BRANCH, "opus/medium", "thread-2")
    run.change_world(
        main={"head": new_main},
        worktrees={
            WORKTREE: {
                "branch": BRANCH,
                "clean": True,
                "head": new_commit,
                "review": {"head": new_commit},
            }
        },
        outcomes={"checks": {BRANCH: "success"}},
    )
    lane_queue.enqueue(run.factory(), WORKTREE, "Export CSV", None)


def test_drop_and_reregister_keeps_push_lease_for_open_pr(lane):
    first_head = _push_open_pr_then_drop(lane)
    assert _saved_head(lane, BRANCH) == first_head

    _reregister_and_enqueue_new_fold(lane)
    run_steps(lane, 3)

    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["600"]["state"] == "MERGED"
    assert prs(lane)["600"]["head"] == "d4e5f6a+main-1"
    assert BRANCH not in (lane.state()["lane"].get("pushedHeads") or {})


def test_reregister_rebuilds_push_lease_from_open_pr_without_saved_lease(lane):
    _push_open_pr_then_drop(lane)
    # Simulate a branch dropped before this fix deployed, or state recovered on a new host.
    with lane.store.update("clear saved pushedHeads") as state:
        state["lane"].pop("pushedHeads", None)

    _reregister_and_enqueue_new_fold(lane)
    run_steps(lane, 3)

    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["600"]["state"] == "MERGED"
    assert prs(lane)["600"]["head"] == "d4e5f6a+main-1"


def test_preserved_drop_lease_refuses_external_commit_on_open_pr(lane):
    first_head = _push_open_pr_then_drop(lane)
    # Another actor pushes a commit directly onto the open PR after lane-drop.
    lane.change_world(
        pushed={BRANCH: "external-human-head"},
        prs={"600": {"head": "external-human-head"}},
    )

    _reregister_and_enqueue_new_fold(lane)
    run_steps(lane, 3)

    push_ejections = [e for e in events(lane, "ejected") if e["reason"] == "push-failed"]
    assert len(push_ejections) == 1
    assert "stale info" in push_ejections[0]["detail"]
    assert "external-human-head" in push_ejections[0]["detail"]
    # The external commit was not overwritten and the saved lease remains intact for retries.
    assert lane.world_data()["pushed"][BRANCH] == "external-human-head"
    assert _saved_head(lane, BRANCH) == first_head


def test_closed_pr_after_drop_pushes_without_stale_lease(lane):
    first_head = _push_open_pr_then_drop(lane)
    assert _saved_head(lane, BRANCH) == first_head
    # Human closes the old PR and deletes the remote branch before re-registering.
    lane.change_world(prs={"600": {"state": "CLOSED"}})
    data = lane.world_data()
    data["pushed"].pop(BRANCH, None)
    lane.world_path.write_text(json.dumps(data), encoding="utf-8")

    _reregister_and_enqueue_new_fold(lane)
    run_steps(lane, 3)

    # FixtureGit now rejects a nonempty lease against a missing ref (matching gateway HEAD_MOVED).
    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["601"]["state"] == "MERGED"
    assert BRANCH not in (lane.state()["lane"].get("pushedHeads") or {})


def test_live_cell_repair_after_closed_pr_and_deleted_branch_sends_no_stale_lease(
    lane, monkeypatch
):
    # Push attempt 1 to open PR 600, then close PR 600 and delete the remote branch without drop.
    lane.change_world(outcomes={"checks": {BRANCH: "pending"}})
    run_steps(lane, 2)
    lane.change_world(prs={"600": {"state": "CLOSED"}})
    data = lane.world_data()
    data["pushed"].pop(BRANCH, None)
    lane.world_path.write_text(json.dumps(data), encoding="utf-8")
    run_steps(lane, 1)
    assert [e for e in events(lane, "ejected") if e["reason"] == "pr-closed"]
    cell = next(c for c in lane.state()["cells"] if c["branch"] == BRANCH)
    assert cell["pushedHead"]  # Live cell still carries its attempt-1 pushedHead.

    # Repair on the live cell: both _verify_machine_before_push and push_head must receive None.
    lane.change_world(
        main={"head": "main-1"},
        worktrees={
            WORKTREE: {
                "branch": BRANCH,
                "clean": True,
                "head": "d4e5f6a",
                "review": {"head": "d4e5f6a"},
            }
        },
        outcomes={"checks": {BRANCH: "success"}},
    )
    lane_queue.enqueue(lane.factory(), WORKTREE, "Export CSV", None)
    run_steps(lane, 1)
    with lane.store.update("mark validated in machine") as state:
        entry = state["queue"][0]
        entry["state"] = "validated"
        entry["validatedBase"] = entry["base"]
        entry["tree"] = f"tree-{entry['validatedHead']}"
        entry["machineRun"] = "r-closed-pr-test"
        entry.pop("run", None)

    seen_targets: list[loam_os.PushTarget] = []

    def fake_verify(host: Any, config: Any, git: Any, processes: Any, target: loam_os.PushTarget):
        seen_targets.append(target)
        return loam_os.PushVerification(True, "accepted")

    monkeypatch.setattr(loam_os, "verify_machine_push", fake_verify)
    monkeypatch.setattr("botcore_factory.lane_machine.require_host", lambda _world: object())
    monkeypatch.setattr(
        "botcore_factory.lane_machine.destroy_machine", lambda *_args, **_kwargs: None
    )

    factory = lane.factory()
    factory.config = factory.config.model_copy(
        update={"validate_in": "machine", "machine_verify_record": True}
    )
    with factory.store.update("push live repair after closed PR") as state:
        Step(factory, state).run()

    assert len(seen_targets) == 1
    assert seen_targets[0].lease is None
    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["601"]["state"] == "OPEN"
    assert prs(lane)["601"]["head"] == "d4e5f6a+main-1"


def test_live_cell_repair_after_pr_failed_keeps_push_lease(lane):
    # Push succeeds (setting pushedHead and prUnopened) then open_pr fails with PR_REFUSED.
    lane.change_world(outcomes={"pr": {BRANCH: "fail: Validation Failed: transient body error"}})
    run_steps(lane, 2)
    [ejected] = events(lane, "ejected")
    assert ejected["reason"] == "pr-failed"
    assert prs(lane) == {}
    cell = next(c for c in lane.state()["cells"] if c["branch"] == BRANCH)
    assert cell["pushedHead"] == "b2c3d4e+main-0"
    assert cell["prUnopened"] is True

    # Repair on a new fold: leased replacement succeeds even though no PR was opened yet.
    lane.change_world(
        main={"head": "main-1"},
        worktrees={
            WORKTREE: {
                "branch": BRANCH,
                "clean": True,
                "head": "d4e5f6a",
                "review": {"head": "d4e5f6a"},
            }
        },
        outcomes={"pr": {BRANCH: "ok"}, "checks": {BRANCH: "success"}},
    )
    lane_queue.enqueue(lane.factory(), WORKTREE, "Export CSV", None)
    run_steps(lane, 3)

    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["600"]["state"] == "MERGED"
    assert prs(lane)["600"]["head"] == "d4e5f6a+main-1"


def test_double_drop_before_push_preserves_earlier_lease(lane):
    first_head = _push_open_pr_then_drop(lane)
    cells.register(lane.factory(), [ISSUE], BRANCH, "opus/medium", "thread-2")
    cells.drop(lane.factory(), BRANCH, "dropped again before pushing")
    assert _saved_head(lane, BRANCH) == first_head

    _reregister_and_enqueue_new_fold(lane)
    run_steps(lane, 3)

    assert [e for e in events(lane, "ejected") if e["reason"] == "push-failed"] == []
    assert prs(lane)["600"]["state"] == "MERGED"


def test_dropped_lease_eviction_preserves_open_prs_and_prunes_oldest_closed_across_persistence(
    lane,
):
    # Seed MAX_DROPPED_PUSHED_HEADS entries persisted through StateStore (sort_keys=True):
    # - `a/open-pr` sorts first alphabetically and has a still-open PR (must NOT be evicted).
    # - `z/oldest-closed` sorts last alphabetically but has the oldest timestamp (must be evicted).
    # - `m/newer-closed` has a newer timestamp than `z/oldest-closed` (must stay).
    seeded: dict[str, dict[str, str]] = {
        "a/open-pr": {"head": "open-head-1", "at": "2029-12-01T00:00:00Z"},
        "z/oldest-closed": {"head": "closed-head-oldest", "at": "2029-12-02T00:00:00Z"},
        "m/newer-closed": {"head": "closed-head-newer", "at": "2029-12-30T00:00:00Z"},
    }
    for i in range(cells.MAX_DROPPED_PUSHED_HEADS - len(seeded)):
        seeded[f"b/filler-{i:02d}"] = {
            "head": f"filler-head-{i}",
            "at": f"2029-12-{3 + (i % 25):02d}T{i % 24:02d}:00:00Z",
        }
    with lane.store.update("seed dropped leases") as state:
        state["lane"]["pushedHeads"] = seeded
    lane.change_world(
        pullRequests=[{"number": 700, "branch": "a/open-pr", "closes": [999]}],
    )

    # Dropping feat/export-csv adds the 51st entry after reloading sorted state.json.
    first_head = _push_open_pr_then_drop(lane)

    saved = lane.state()["lane"]["pushedHeads"]
    assert len(saved) == cells.MAX_DROPPED_PUSHED_HEADS
    assert _saved_head(lane, "a/open-pr") == "open-head-1"
    assert _saved_head(lane, BRANCH) == first_head
    assert _saved_head(lane, "m/newer-closed") == "closed-head-newer"
    assert "z/oldest-closed" not in saved


def test_machine_mode_verify_receives_preserved_push_lease(lane, monkeypatch):
    first_head = _push_open_pr_then_drop(lane)
    _reregister_and_enqueue_new_fold(lane)
    # Run step 1 (prepares slot & folds head), then mark validated in machine mode
    # right before push_and_open to confirm PushTarget.lease gets the preserved lease.
    run_steps(lane, 1)
    with lane.store.update("mark validated in machine") as state:
        entry = state["queue"][0]
        entry["state"] = "validated"
        entry["validatedBase"] = entry["base"]
        entry["tree"] = f"tree-{entry['validatedHead']}"
        entry["machineRun"] = "r-lease-test"
        entry.pop("run", None)

    seen_targets: list[loam_os.PushTarget] = []

    def fake_verify(host: Any, config: Any, git: Any, processes: Any, target: loam_os.PushTarget):
        seen_targets.append(target)
        return loam_os.PushVerification(True, "accepted")

    monkeypatch.setattr(loam_os, "verify_machine_push", fake_verify)
    monkeypatch.setattr("botcore_factory.lane_machine.require_host", lambda _world: object())
    monkeypatch.setattr(
        "botcore_factory.lane_machine.destroy_machine", lambda *_args, **_kwargs: None
    )

    factory = lane.factory()
    factory.config = factory.config.model_copy(
        update={"validate_in": "machine", "machine_verify_record": True}
    )
    with factory.store.update("push machine entry") as state:
        Step(factory, state).run()

    assert len(seen_targets) == 1
    assert seen_targets[0].lease == first_head
    assert prs(lane)["600"]["head"] == "d4e5f6a+main-1"
