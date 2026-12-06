"""lane-prioritize: one branch to the front of the lane's queue, behind what is under way."""

from __future__ import annotations

import pytest
from conftest import FOREMAN
from test_lane import entry_of, reviewed, run_steps

from botcore_factory.gateway.commands import ROUTES
from botcore_factory.lane import Step

REASON = "The owner's exit check waits on it"
TARGET = "fix/half-done"


def entry(branch: str, head: str, state: str = "queued", **fields) -> dict:
    return {"branch": branch, "head": head, "state": state, **fields}


#: Every kind of queue entry, in the order the lane's own rules leave them: a merging front, a
#: validation running, a rerun after the base moved (queued, its PR open), a validated branch,
#: then the branches still waiting their turn, the target last.
MIXED = [
    entry("feat/export-csv", "b2c3d4e", "merging", pr=600),
    entry("fix/retry-backoff", "c3d4e5f", "validating", slot="1", run="pid:1"),
    entry("fix/parser-empty-input", "a1b2c3d", "queued", pr=601),
    entry("fix/unreviewed", "e5f6a7b", "validated", slot="2"),
    entry("fix/waiting-one", "f6a7b8c"),
    entry("fix/waiting-two", "a7b8c9d"),
    entry(TARGET, "d4e5f6a"),
]


def branches(rows: list[dict]) -> list[str]:
    return [row["branch"] for row in rows]


def prioritized(run) -> list[dict]:
    return [r for r in run.store.read_records() if r["kind"] == "prioritized"]


async def test_a_queued_branch_passes_the_waiting_ones_but_nothing_under_way(make_run):
    run = make_run("running", queue=[dict(e) for e in MIXED])
    before = {e["branch"]: dict(e) for e in run.state()["queue"]}
    result = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert result.success, result.error
    assert {k: result.data[k] for k in ("from", "to", "fromList", "toList", "by")} == {
        "from": 7,
        "to": 5,
        "fromList": "queue",
        "toList": "queue",
        "by": "owner",
    }
    queue = run.state()["queue"]
    assert branches(queue) == [
        "feat/export-csv",
        "fix/retry-backoff",
        "fix/parser-empty-input",
        "fix/unreviewed",
        TARGET,
        "fix/waiting-one",
        "fix/waiting-two",
    ]
    # Nothing under way changed: same state, slot, run and pull request.
    for row in queue[:4]:
        assert row == before[row["branch"]], row["branch"]


async def test_the_move_is_recorded_with_who_where_and_why(make_run):
    run = make_run("running", queue=[dict(e) for e in MIXED])
    await run.take_lane()
    assert (
        await run.call("lane_prioritize", branch=TARGET, reason=f"  {REASON} ", session=FOREMAN)
    ).success
    [record] = prioritized(run)
    assert {
        k: record[k] for k in ("branch", "by", "reason", "from", "to", "fromList", "toList")
    } == {
        "branch": TARGET,
        "by": FOREMAN,
        "reason": REASON,
        "from": 7,
        "to": 5,
        "fromList": "queue",
        "toList": "queue",
    }


async def test_a_running_validation_is_neither_stopped_nor_passed(make_run):
    """On the lane itself: the branch validating keeps its job and merges first; the
    prioritized branch is the next one validated, ahead of the branch queued before it."""
    run = make_run("running", queue=[entry("feat/export-csv", "b2c3d4e")])
    assert run_steps(run) == ["validating feat/export-csv in slot 1"]
    running = dict(entry_of(run, "feat/export-csv"))
    with run.store.update("test: two more branches") as state:
        state["queue"] += [entry("fix/retry-backoff", "c3d4e5f"), entry(TARGET, "d4e5f6a")]
        reviewed(run, state, TARGET, "d4e5f6a", "wt/half-done")
    assert (await run.call("lane_prioritize", branch=TARGET, reason=REASON)).success
    assert entry_of(run, "feat/export-csv") == running
    assert not run.world_data().get("processes", {}).get("killed")
    assert branches(run.state()["queue"]) == ["feat/export-csv", TARGET, "fix/retry-backoff"]
    actions = run_steps(run, 2)
    assert actions[0] == "validated feat/export-csv"
    assert f"validating {TARGET} in slot 1" in actions
    assert "validating fix/retry-backoff in slot 1" not in actions


async def test_a_held_branch_is_admitted_at_the_front_when_the_queue_has_room(make_run):
    run = make_run(
        "running",
        queue=[entry("feat/export-csv", "b2c3d4e", "validating", slot="1", run="pid:1")],
        held=[{"branch": TARGET, "head": "d4e5f6a", "holdReason": "queue-full"}],
    )
    with run.store.update("test: a waiting branch") as state:
        state["queue"].append(entry("fix/retry-backoff", "c3d4e5f"))
    result = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert result.success, result.error
    assert (result.data["fromList"], result.data["toList"], result.data["to"]) == (
        "held",
        "queue",
        2,
    )
    state = run.state()
    assert branches(state["queue"]) == ["feat/export-csv", TARGET, "fix/retry-backoff"]
    assert state["held"] == []
    admitted = entry_of(run, TARGET)
    assert admitted["state"] == "queued" and "holdReason" not in admitted
    assert next(c for c in state["cells"] if c["branch"] == TARGET)["state"] == "queued"
    kinds = [r["kind"] for r in run.store.read_records()]
    assert kinds[-2:] == ["queued", "prioritized"]


async def test_with_the_queue_full_it_goes_first_among_the_held_never_past_the_cap(make_run):
    owner_hold = {"branch": "fix/gate", "head": "0a1b2c3", "holdReason": "gate-change"}
    full = [entry("feat/export-csv", "b2c3d4e"), entry("fix/retry-backoff", "c3d4e5f")]
    run = make_run(
        "running",
        dials={"lane.queueMax": 2},
        queue=full,
        held=[
            owner_hold,
            {"branch": "fix/unreviewed", "head": "e5f6a7b", "holdReason": "queue-full"},
            {"branch": TARGET, "head": "d4e5f6a", "holdReason": "queue-full"},
        ],
    )
    result = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert result.success, result.error
    assert (result.data["from"], result.data["to"], result.data["toList"]) == (3, 1, "held")
    state = run.state()
    assert len(state["queue"]) == 2
    assert branches(state["held"]) == [TARGET, "fix/gate", "fix/unreviewed"]
    assert state["held"][0]["prioritized"] is True
    again = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert again.error.code == "ALREADY_AT_FRONT" and "lane-status" in again.error.suggestion

    # Room opens: the lane admits it first, ahead of the branch still waiting, not at the back.
    with run.store.update("test: room opens") as state:
        state["dials"]["lane.queueMax"] = 4
        state["queue"][0].update(state="validating", slot="1", run="pid:1")
        Step(run.factory(), state).queue_held()
    state = run.state()
    assert branches(state["queue"]) == [
        "feat/export-csv",
        TARGET,
        "fix/retry-backoff",
        "fix/unreviewed",
    ]
    assert "prioritized" not in entry_of(run, TARGET)
    assert branches(state["held"]) == ["fix/gate"]  # The owner's hold stays held.


@pytest.mark.parametrize(
    ("row", "code"),
    [
        (entry(TARGET, "d4e5f6a", "merging", pr=600), "ENTRY_MERGING"),
        (entry(TARGET, "d4e5f6a", "merge-queued", pr=600), "ENTRY_MERGING"),
        (entry(TARGET, "d4e5f6a", "validating", slot="1", run="pid:1"), "ENTRY_UNDER_WAY"),
        (entry(TARGET, "d4e5f6a", "validated", slot="1"), "ENTRY_UNDER_WAY"),
        (entry(TARGET, "d4e5f6a"), "ALREADY_AT_FRONT"),
    ],
)
async def test_what_cannot_move_is_refused_with_a_suggestion(make_run, row, code):
    run = make_run("running", queue=[row, entry("fix/retry-backoff", "c3d4e5f")])
    before = run.snapshot()
    refused = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert refused.error.code == code
    assert "lane-status" in refused.error.suggestion
    assert run.snapshot() == before


async def test_a_branch_behind_only_branches_under_way_is_already_at_the_front(make_run):
    run = make_run(
        "running",
        queue=[
            entry("feat/export-csv", "b2c3d4e", "validating", slot="1", run="pid:1"),
            entry(TARGET, "d4e5f6a"),
            entry("fix/retry-backoff", "c3d4e5f"),
        ],
    )
    refused = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert refused.error.code == "ALREADY_AT_FRONT"


async def test_unknown_owner_held_and_reasonless_calls_are_refused(make_run):
    run = make_run(
        "running",
        held=[{"branch": TARGET, "head": "d4e5f6a", "holdReason": "gate-change"}],
    )
    before = run.snapshot()
    unknown = await run.call("lane_prioritize", branch="no-such-branch", reason="Typo")
    assert unknown.error.code == "NOT_FOUND" and "lane-status" in unknown.error.suggestion
    owner = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert owner.error.code == "HELD_FOR_OWNER" and "measure-approve" in owner.error.suggestion
    empty = await run.call("lane_prioritize", branch="feat/export-csv", reason="  ")
    assert empty.error.code == "VALIDATION_ERROR" and empty.error.suggestion
    assert run.snapshot() == before


async def test_only_the_foreman_and_the_owner_may_reorder(make_run):
    """As lane-drop: the factory host only (never factory-cell), no gateway route, and only
    the session holding the lane's lease or the owner, who names none."""
    run = make_run("running", queue=[dict(e) for e in MIXED])
    assert "lane_prioritize" not in run.host("factory-cell").list_command_names()
    cell = await run.call("lane_prioritize", run.host("factory-cell"), branch=TARGET, reason="x")
    assert not cell.success
    assert all("lane-prioritize" not in served for served in ROUTES.values())
    assert all("lane-drop" not in served for served in ROUTES.values())

    await run.take_lane()
    before = run.snapshot()
    busy = await run.call("lane_prioritize", branch=TARGET, reason=REASON, session="thread-b")
    assert busy.error.code == "FOREMAN_BUSY" and busy.error.suggestion
    assert run.snapshot() == before
    assert (await run.call("foreman_handoff", session=FOREMAN)).success
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    stale = await run.call("lane_prioritize", branch=TARGET, reason=REASON, session=FOREMAN)
    assert stale.error.code == "FOREMAN_STALE"
    assert branches(run.state()["queue"])[-1] == TARGET
    # The owner's call, naming no session, moves it while a foreman holds the lane.
    owner = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert owner.success and owner.data["by"] == "owner"


async def test_a_prioritized_held_branch_takes_the_room_the_front_s_merge_frees(make_run):
    """The same step that lands the front admits the prioritized branch before it starts a
    validation, so the branch queued before it does not take the slot first."""
    run = make_run(
        "running", dials={"lane.queueMax": 2}, queue=[entry("feat/export-csv", "b2c3d4e")]
    )
    run_steps(run, 2)
    assert entry_of(run, "feat/export-csv")["state"] == "merging"
    with run.store.update("test: a waiting branch and a held one") as state:
        state["queue"].append(entry("fix/retry-backoff", "c3d4e5f"))
        reviewed(run, state, "fix/retry-backoff", "c3d4e5f", "wt/retry-backoff")
        state["held"].append({"branch": TARGET, "head": "d4e5f6a", "holdReason": "queue-full"})
        reviewed(run, state, TARGET, "d4e5f6a", "wt/half-done")
    assert (await run.call("lane_prioritize", branch=TARGET, reason=REASON)).data[
        "toList"
    ] == "held"
    actions = run_steps(run)
    assert any(a.startswith("merged feat/export-csv") for a in actions), actions
    assert f"validating {TARGET} in slot 1" in actions
    assert "validating fix/retry-backoff in slot 1" not in actions


async def test_branches_prioritized_while_held_are_admitted_in_their_held_order(make_run):
    full = [entry("feat/export-csv", "b2c3d4e"), entry("fix/retry-backoff", "c3d4e5f")]
    held = [
        {"branch": "fix/first", "head": "1a2b3c4", "holdReason": "queue-full"},
        {"branch": "fix/second", "head": "2b3c4d5", "holdReason": "queue-full"},
    ]
    run = make_run("running", dials={"lane.queueMax": 2}, queue=full, held=held)
    for branch in ("fix/first", "fix/second"):  # The second asked for goes first.
        assert (await run.call("lane_prioritize", branch=branch, reason=REASON)).success
    assert branches(run.state()["held"]) == ["fix/second", "fix/first"]
    with run.store.update("test: room for both") as state:
        state["dials"]["lane.queueMax"] = 4
        Step(run.factory(), state).queue_held()
    assert branches(run.state()["queue"]) == [
        "fix/second",
        "fix/first",
        "feat/export-csv",
        "fix/retry-backoff",
    ]


async def test_a_queued_branch_with_its_pull_request_open_is_already_under_way(make_run):
    """A repair or rerun the lane sent to the front keeps its place, even ahead of a
    validation: it is never moved, so nothing passes what is under way."""
    run = make_run(
        "running",
        queue=[
            entry("fix/parser-empty-input", "a1b2c3d", pr=601),
            entry(TARGET, "d4e5f6a", pr=602),
            entry("feat/export-csv", "b2c3d4e", "validating", slot="1", run="pid:1"),
        ],
    )
    before = run.snapshot()
    refused = await run.call("lane_prioritize", branch=TARGET, reason=REASON)
    assert refused.error.code == "ENTRY_UNDER_WAY" and "lane-status" in refused.error.suggestion
    assert run.snapshot() == before


def test_the_pass_after_the_merge_takes_only_prioritized_branches_up_to_the_cap(make_run):
    full = [entry("feat/export-csv", "b2c3d4e"), entry("fix/retry-backoff", "c3d4e5f")]
    held = [
        {"branch": "fix/ordinary", "head": "0a1b2c3", "holdReason": "queue-full"},
        {"branch": "fix/first", "head": "1a2b3c4", "holdReason": "queue-full", "prioritized": True},
        {
            "branch": "fix/second",
            "head": "2b3c4d5",
            "holdReason": "queue-full",
            "prioritized": True,
        },
    ]
    run = make_run("running", dials={"lane.queueMax": 3}, queue=full, held=held)
    with run.store.update("test: room for one") as state:
        Step(run.factory(), state).queue_held(prioritized_only=True)
    state = run.state()
    assert branches(state["queue"]) == ["fix/first", "feat/export-csv", "fix/retry-backoff"]
    assert branches(state["held"]) == ["fix/ordinary", "fix/second"]
    assert state["held"][1]["prioritized"] is True
