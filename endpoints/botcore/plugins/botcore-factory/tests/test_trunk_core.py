"""Unit tests for Local Trunk T1 Job 01: ChangeStore, check-plan, change-get, lane-status,
lane-enqueue conflict refusal and compare-and-swap landing.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from conftest import REPO_ROOT, Run
from pydantic import ValidationError

from botcore_factory.adapter import FactoryConfig
from botcore_factory.changes import ChangeStore, ChangeSubmission
from botcore_factory.fixture_world import load_fixture

LOCAL_TRUNK_FIXTURES = REPO_ROOT / "docs/features/active/local-trunk/scenarios/fixtures"


def _trunk_run(tmp_path: Path, example_repo: Path, name: str = "conflict", **overrides) -> Run:
    data = load_fixture(LOCAL_TRUNK_FIXTURES / f"{name}.json", "trunk.json", overrides or None)
    return Run(tmp_path / "run", data, example_repo)


def test_factory_config_defaults_to_github_and_validates_trunk_repo() -> None:
    default = FactoryConfig()
    assert default.landing == "github"
    assert default.trunk_repo is None

    with pytest.raises(ValidationError, match="trunk_repo"):
        FactoryConfig(landing="trunk")

    trunk_cfg = FactoryConfig(landing="trunk", trunk_repo="/tmp/example.git")
    assert trunk_cfg.landing == "trunk"
    assert trunk_cfg.trunk_repo == "/tmp/example.git"


def test_change_store_indexes_by_id_branch_issue_commit_and_pr(tmp_path: Path) -> None:
    store = ChangeStore(tmp_path)
    at = "2030-03-04T10:00:00Z"
    c1 = store.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="fix/one",
            state="queued",
            head="a" * 40,
            base="0" * 40,
            issues=[201],
            title="First attempt",
            body="## Summary\nFirst\n",
            at=at,
        )
    )
    assert c1["change"] == "c-1"
    store.record_ejection("c-1", attempt=1, cause="conflict", detail="a.ts", at=at)
    reused = store.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="fix/one",
            state="queued",
            head="b" * 40,
            base="1" * 40,
            issues=[201],
            title=None,
            body=None,
            at=at,
        )
    )
    assert reused["change"] == "c-1"
    assert reused["title"] == "First attempt"
    assert len(reused["ejections"]) == 1

    landed_sha = "c" * 40
    store.record_landing("c-1", commit=landed_sha, at="2030-03-04T10:05:00Z")
    # After landing, a new hand-over on the same branch mints a fresh change id.
    c2 = store.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="fix/one",
            state="queued",
            head="d" * 40,
            base=landed_sha,
            issues=[201],
            title="Follow-up",
            at="2030-03-04T10:10:00Z",
        )
    )
    assert c2["change"] == "c-2"

    assert store.get("c-1")["state"] == "landed"  # type: ignore[index]
    assert [r["change"] for r in store.find_by_branch("fix/one")] == ["c-2", "c-1"]
    assert [r["change"] for r in store.find_by_issue(201)] == ["c-2", "c-1"]
    assert [r["change"] for r in store.find_by_commit(landed_sha)] == ["c-1"]
    # Stored in one SQLite file beside state.json, never git refs.
    assert store.db_path.name == "changes.sqlite3"
    assert store.db_path.exists()


async def test_check_plan_and_lane_status_in_trunk_vs_github_mode(
    tmp_path: Path, example_repo: Path, make_run
) -> None:
    # GitHub-queue repository has no trunk block in lane-status and refuses check-plan.
    gh_run = make_run("fresh")
    gh_status = await gh_run.call("lane_status")
    assert gh_status.success and "trunk" not in gh_status.data
    gh_plan = await gh_run.call("check_plan", worktree="wt/any")
    assert gh_plan.success is False and gh_plan.error.code == "NOT_CONFIGURED"
    assert gh_plan.error.suggestion

    # Trunk repository reports trunk {main, green} and check-plan works for cells too.
    run = _trunk_run(tmp_path, example_repo)
    status = await run.call("lane_status")
    assert status.success
    assert status.data["trunk"] == {
        "main": "0000000000000000000000000000000000000100",
        "green": "0000000000000000000000000000000000000100",
        "greenLag": {"changes": 0},
    }

    cell_host = run.host("factory-cell")
    stale_plan = await run.call("check_plan", cell_host, worktree="wt/stale")
    assert stale_plan.success
    assert stale_plan.data["mergeable"] is False
    assert stale_plan.data["tip"].endswith("0100")
    assert stale_plan.data["conflicts"] == ["packages/parser/src/read.ts"]

    clean_plan = await run.call("check_plan", cell_host, worktree="wt/exporter-quote")
    assert clean_plan.success
    assert clean_plan.data["mergeable"] is True
    assert clean_plan.data["conflicts"] == []

    missing = await run.call("check_plan", cell_host, worktree="wt/does-not-exist")
    assert missing.success is False and missing.error.code == "NOT_FOUND"
    assert missing.error.suggestion


async def test_check_plan_refuses_dirty_worktree(tmp_path: Path, example_repo: Path) -> None:
    run = _trunk_run(
        tmp_path,
        example_repo,
        worktrees={
            "wt/dirty": {
                "branch": "fix/dirty",
                "head": "0" * 39 + "5",
                "clean": False,
                "uncommitted": ["src/a.ts"],
            }
        },
    )
    res = await run.call("check_plan", worktree="wt/dirty")
    assert res.success is False
    assert res.error.code == "DIRTY_WORKTREE"
    assert res.error.suggestion


async def test_enqueue_conflict_refusal_has_files_tip_and_suggestion(
    tmp_path: Path, example_repo: Path
) -> None:
    run = _trunk_run(tmp_path, example_repo)
    res = await run.call(
        "lane_enqueue",
        worktree="wt/stale",
        title="Trim trailing space",
        body_file="change-body.md",
    )
    assert res.success is False
    assert res.error.code == "CONFLICT"
    assert "packages/parser/src/read.ts" in res.error.message
    assert "check-plan" in res.error.suggestion
    assert res.error.details["tip"].endswith("0100")
    assert res.error.recovery.kind == "external"


async def test_trunk_landing_rebuilds_on_cas_loss_and_raises_no_event(
    tmp_path: Path, example_repo: Path
) -> None:
    moved_sha = "0000000000000000000000000000000000000105"
    run = _trunk_run(
        tmp_path,
        example_repo,
        changes=[],
        cells=[
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            }
        ],
        outcomes={"trunkCas": [f"moved:{moved_sha}"]},
    )
    enq = await run.call("lane_enqueue", worktree="wt/exporter-quote", title="Fix exporter quote")
    assert enq.success, enq.error
    change_id = enq.data["change"]
    assert change_id.startswith("c-")

    ran = await run.call("lane_run", steps=3)
    assert ran.success, ran.error

    # Landed cleanly after CAS loss rebuild, raised no event, freed cell seat.
    got = await run.call("change_get", change=change_id)
    assert got.success, got.error
    assert got.data["state"] == "landed"
    landed_commit = got.data["landed"]["commit"]
    assert landed_commit != moved_sha

    status = await run.call("lane_status")
    assert status.data["trunk"]["main"] == landed_commit
    assert status.data["queue"] == []
    assert status.data["openEvents"] == []


async def test_change_get_selectors_validation_and_body_opt_in(
    tmp_path: Path, example_repo: Path
) -> None:
    run = _trunk_run(tmp_path, example_repo, name="records")
    # By issue returns newest (c-80) and older in others (c-66).
    by_issue = await run.call("change_get", issue=204)
    assert by_issue.success, by_issue.error
    assert by_issue.data["change"] == "c-80"
    assert by_issue.data["landed"]["commit"].endswith("0100")
    assert "body" not in by_issue.data
    assert by_issue.data["others"] == [{"change": "c-66", "state": "ejected"}]

    # By commit returns the same record.
    by_commit = await run.call("change_get", commit="0000000000000000000000000000000000000100")
    assert by_commit.success and by_commit.data["change"] == "c-80"

    # Body returned only when asked for.
    with_body = await run.call("change_get", change="c-80", include=["body"])
    assert with_body.success and "afd-findings" in with_body.data["body"]["text"]

    # Validation & not found refusals carry suggestions.
    empty = await run.call("change_get")
    assert empty.success is False and empty.error.code == "VALIDATION_ERROR"
    assert empty.error.suggestion

    both = await run.call("change_get", change="c-80", branch="fix/parser-empty-input")
    assert both.success is False and both.error.code == "VALIDATION_ERROR"

    missing = await run.call("change_get", branch="feat/never-queued")
    assert missing.success is False and missing.error.code == "NOT_FOUND"
    assert missing.error.suggestion


def test_change_store_never_overwrites_terminal_record_even_when_change_id_passed(
    tmp_path: Path,
) -> None:
    store = ChangeStore(tmp_path)
    at = "2030-03-04T10:00:00Z"
    first = store.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="fix/immutable",
            state="queued",
            head="a" * 40,
            base="0" * 40,
            issues=[301],
            title="Landed change",
            at=at,
        )
    )
    landed_sha = "1" * 40
    store.record_landing(first["change"], commit=landed_sha, at="2030-03-04T10:05:00Z")

    # Explicitly passing the landed change_id must NOT overwrite it; a fresh id is minted.
    second = store.create_or_reuse_for_branch(
        ChangeSubmission(
            branch="fix/immutable",
            state="queued",
            head="b" * 40,
            base=landed_sha,
            issues=[301],
            title="Second change",
            at="2030-03-04T10:10:00Z",
            change_id=first["change"],
        )
    )
    assert second["change"] != first["change"]
    preserved = store.get(first["change"])
    assert preserved is not None
    assert preserved["state"] == "landed"
    assert preserved["landed"]["commit"] == landed_sha
    assert [r["change"] for r in store.find_by_commit(landed_sha)] == [first["change"]]


async def test_re_enqueue_after_landing_mints_new_change_and_preserves_landed_record(
    tmp_path: Path, example_repo: Path
) -> None:
    run = _trunk_run(
        tmp_path,
        example_repo,
        changes=[],
        cells=[
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            }
        ],
    )
    first = await run.call("lane_enqueue", worktree="wt/exporter-quote", title="First landing")
    assert first.success, first.error
    c1 = first.data["change"]
    assert (await run.call("lane_run", steps=3)).success
    landed_commit = (await run.call("change_get", change=c1)).data["landed"]["commit"]

    # Handing over again on the same branch preserves c1 and mints a fresh change id.
    second = await run.call("lane_enqueue", worktree="wt/exporter-quote", title="Follow-up")
    assert second.success, second.error
    c2 = second.data["change"]
    assert c2 != c1
    preserved = await run.call("change_get", change=c1)
    assert preserved.success
    assert preserved.data["state"] == "landed"
    assert preserved.data["landed"]["commit"] == landed_commit


async def test_ready_cell_stays_seated_until_landed(tmp_path: Path, example_repo: Path) -> None:
    from botcore_factory.cells import holding_seats

    run = _trunk_run(
        tmp_path,
        example_repo,
        changes=[],
        cells=[
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            }
        ],
    )
    assert (
        await run.call("lane_enqueue", worktree="wt/exporter-quote", title="Ready test")
    ).success
    # After 2 steps the change is in state "ready" and must still hold its seat.
    assert (await run.call("lane_run", steps=2)).success
    mid_state = run.state()
    assert mid_state["cells"][0]["state"] == "ready"
    assert [c["branch"] for c in holding_seats(mid_state)] == ["fix/exporter-quote"]

    # After the 3rd step it lands and frees its seat.
    assert (await run.call("lane_run", steps=1)).success
    end_state = run.state()
    assert end_state["cells"][0]["state"] == "landed"
    assert holding_seats(end_state) == []


async def test_step_ready_is_idempotent_when_candidate_already_landed_on_main(
    tmp_path: Path, example_repo: Path
) -> None:
    run = _trunk_run(
        tmp_path,
        example_repo,
        changes=[],
        cells=[
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            }
        ],
    )
    enq = await run.call("lane_enqueue", worktree="wt/exporter-quote", title="Crash recovery")
    assert enq.success, enq.error
    change_id = enq.data["change"]
    assert (await run.call("lane_run", steps=2)).success

    # Simulate a crash right after CAS moved main to candidate before state.json was persisted.
    candidate = run.state()["queue"][0]["candidate"]
    run.change_world(trunk={"main": candidate})

    # The retry step recognizes candidate is already on main and records landing without rebuilding.
    res = await run.call("lane_run", steps=1)
    assert res.success, res.error
    got = await run.call("change_get", change=change_id)
    assert got.success
    assert got.data["state"] == "landed"
    assert got.data["landed"]["commit"] == candidate
    assert (await run.call("lane_status")).data["trunk"]["main"] == candidate


async def test_queue_held_updates_change_store_to_queued(
    tmp_path: Path, example_repo: Path
) -> None:
    run = _trunk_run(
        tmp_path,
        example_repo,
        dials={"lane.queueMax": 1},
        changes=[
            {
                "change": "c-50",
                "branch": "fix/other",
                "issues": [201],
                "state": "queued",
                "head": "0" * 39 + "a",
                "base": "0000000000000000000000000000000000000100",
                "units": [],
            }
        ],
        cells=[
            {
                "branch": "fix/other",
                "issues": [201],
                "thread": "thread-1",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "queued",
                "ejections": 0,
                "worktree": "wt/stale",
            },
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            },
        ],
    )
    enq = await run.call("lane_enqueue", worktree="wt/exporter-quote", title="Held then queued")
    assert enq.success and enq.data["state"] == "held"
    c_held = enq.data["change"]
    assert (await run.call("change_get", change=c_held)).data["state"] == "held"

    # Raise queueMax and run one step: queue_held promotes it and updates ChangeStore to queued.
    with run.store.update("raise queueMax") as state:
        state["dials"]["lane.queueMax"] = 5
    # Remove c-50's conflict / let c-50 step to validating while c_held moves from held to queued.
    assert (await run.call("lane_run", steps=1)).success
    assert (await run.call("change_get", change=c_held)).data["state"] == "queued"


async def test_trunk_enqueue_does_not_swallow_gateway_unavailable(
    tmp_path: Path, example_repo: Path
) -> None:
    from botcore_factory.fixture_world import FixtureGitHub, FixtureWorld
    from botcore_factory.world import GatewayUnavailable

    run = _trunk_run(
        tmp_path,
        example_repo,
        changes=[],
        cells=[
            {
                "branch": "fix/exporter-quote",
                "issues": [203],
                "thread": "thread-3",
                "plan": "plan-a",
                "route": "opus/high",
                "state": "working",
                "ejections": 0,
                "worktree": "wt/exporter-quote",
            }
        ],
    )

    class DownGatewayGitHub(FixtureGitHub):
        def get_issue(self, number: int):
            raise GatewayUnavailable("gateway unreachable")

    host = run.host(github=DownGatewayGitHub(FixtureWorld(run.world_path)))
    res = await run.call("lane_enqueue", host, worktree="wt/exporter-quote", title="Outage check")
    assert res.success is False
    assert res.error.code == "GATEWAY_UNAVAILABLE"
