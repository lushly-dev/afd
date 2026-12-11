"""#4166: a hand-off the lane host drops as outside work tells its sender why."""

from __future__ import annotations

from test_commands import (
    _base_files,
    _inbox,
    _inbox_request,
    _outside_issue,
    _trusting_example_owner,
)

from botcore_factory import handoff


def test_a_hand_off_dropped_as_outside_work_raises_handoff_dropped(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"])],
    )
    run.change_world(**_inbox(_inbox_request("req-a", "feat/outside", [42])))
    actions: list[str] = []
    with run.store.update("ingest-outside") as state:
        handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions)
    assert any("dropped handoff req-a" in a for a in actions), actions
    dropped = [e for e in run.state()["events"] if e["type"] == "handoff-dropped"]
    assert [(e["reason"], e["machine"]) for e in dropped] == [("not-dispatchable", "laptop")]
    assert "outside account" in dropped[0]["detail"] and "owner" in dropped[0]["detail"]


def test_a_hand_off_closing_a_missing_issue_waits_until_its_queue_ref_is_gone(make_run, tmp_path):
    """As for outside work, the request goes only once its head's queue ref is deleted (#4673):
    until then a replacement host's recovery reads its issues there."""
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[],
        outcomes={"deleteQueue": {"feat/gone": "fail: gateway refused"}},
    )
    run.change_world(**_inbox(_inbox_request("req-gone", "feat/gone", [999])))
    actions: list[str] = []
    with run.store.update("ingest-missing-kept") as state:
        assert (
            handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions) == 0
        )
    assert any("kept the refused hand-off for feat/gone" in a for a in actions), actions
    assert list(run.world_data()["handoffInbox"]) == ["req-gone"]
    assert not [e for e in run.state()["events"] if e["type"] == "handoff-dropped"]
