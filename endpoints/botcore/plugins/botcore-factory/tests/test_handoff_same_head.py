"""#4865: a same-head hand-off records waits on failed reads and drops missing issues."""

from __future__ import annotations

from test_commands import (
    _accepted_issue,
    _base_files,
    _inbox,
    _inbox_request,
    _ingest_tick,
    _outside_issue,
    _trusting_example_owner,
)

from botcore_factory import handoff, handoff_intake


def _waiting_run(
    make_run,
    target,
    *,
    issues: list[dict],
    queued_issues: list[int],
    entry_state: str = "queued",
    outcomes: dict | None = None,
):
    """A lane host whose queue already holds feat/same at a*40, as after a #4673 recovery."""
    head = "a" * 40
    return make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=issues,
        outcomes=outcomes or {},
        cells=[
            {
                "branch": "feat/same",
                "issues": list(queued_issues),
                "plan": "session",
                "route": "session",
                "session": True,
                "machine": "laptop",
                "state": entry_state,
            }
        ],
        queue=[
            {
                "branch": "feat/same",
                "head": head,
                "state": entry_state,
                "attempt": 1,
                "issues": list(queued_issues),
            }
        ],
    )


async def test_same_head_hand_off_records_issue_read_wait_and_clears_on_recovery(
    make_run, tmp_path
):
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _accepted_issue(43)],
        queued_issues=[42],
        outcomes={"getIssue": {"43": "fail: the gateway timed out"}},
    )
    run.change_world(**_inbox(_inbox_request("req-same", "feat/same", [42, 43])))
    ticks = handoff_intake.HANDOFF_WAIT_EVENT_TICKS

    for tick in range(ticks + 1):
        ingested, _ = _ingest_tick(run, target, f"2030-01-01T12:{tick + 1:02d}:00Z")
        assert ingested == 0
        waiting_events = [e for e in run.state()["events"] if e["type"] == "handoff-waiting"]
        assert len(waiting_events) == (1 if tick + 1 >= ticks else 0), tick

    status = (await run.call("lane_status", host=run.host(target=target))).data
    assert [
        {k: row[k] for k in ("id", "branch", "machine", "issue", "ticks")}
        for row in status["handoffsWaiting"]
    ] == [
        {
            "id": "req-same",
            "branch": "feat/same",
            "machine": "laptop",
            "issue": 43,
            "ticks": ticks + 1,
        }
    ]
    assert "the gateway timed out" in status["handoffsWaiting"][0]["reason"]
    [event] = [e for e in run.state()["events"] if e["type"] == "handoff-waiting"]
    assert event["open"] and event["reason"] == "issue-read-failed"
    assert "#43" in event["detail"] and "the gateway timed out" in event["detail"]
    assert "req-same" in run.world_data()["handoffInbox"]

    # Read recovers: #43 joins the queued entry, the wait clears, and the event closes now.
    run.change_world(outcomes={"getIssue": {"43": "ok"}})
    _ingest_tick(run, target, "2030-01-01T13:00:00Z")
    state = run.state()
    assert state["queue"][0]["issues"] == [42, 43]
    assert state["cells"][0]["issues"] == [42, 43]
    assert not handoff.waiting_handoffs(state["lane"])
    assert not next(e for e in state["events"] if e["id"] == event["id"])["open"]
    assert not run.world_data().get("handoffInbox")


async def test_same_head_hand_off_records_base_list_wait_and_clears_on_recovery(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _accepted_issue(43)],
        queued_issues=[42],
        outcomes={"fetch": "fail: origin unreachable"},
    )
    run.change_world(**_inbox(_inbox_request("req-base", "feat/same", [42, 43])))
    ticks = handoff_intake.HANDOFF_WAIT_EVENT_TICKS

    for tick in range(ticks):
        _ingest_tick(run, target, f"2030-01-01T12:{tick + 1:02d}:00Z")

    status = (await run.call("lane_status", host=run.host(target=target))).data
    [row] = status["handoffsWaiting"]
    assert (row["id"], row["branch"], row["issue"], row["ticks"]) == (
        "req-base",
        "feat/same",
        None,
        ticks,
    )
    assert "origin unreachable" in row["reason"]
    [event] = [e for e in run.state()["events"] if e["type"] == "handoff-waiting"]
    assert event["open"] and event["reason"] == "base-read-failed"
    assert "trusted-author list" in event["detail"]

    run.change_world(outcomes={"fetch": "ok"})
    _ingest_tick(run, target, "2030-01-01T13:00:00Z")
    state = run.state()
    assert state["queue"][0]["issues"] == [42, 43]
    assert not handoff.waiting_handoffs(state["lane"])
    assert not next(e for e in state["events"] if e["id"] == event["id"])["open"]
    assert not run.world_data().get("handoffInbox")


def test_same_head_hand_off_drops_when_an_added_issue_does_not_exist(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42)],
        queued_issues=[42],
        # Even beside a transient error on an earlier issue, a missing issue drops now.
        outcomes={"getIssue": {"42": "fail: the gateway timed out"}},
    )
    run.change_world(**_inbox(_inbox_request("req-gone", "feat/same", [42, 999])))

    ingested, actions = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert ingested == 0
    assert any("dequeued feat/same" in a and "#999 not found" in a for a in actions), actions
    assert "dropped handoff req-gone: issue #999 not found" in actions
    state = run.state()
    assert state["queue"] == []
    assert state["cells"][0]["state"] == "working"
    assert not run.world_data().get("handoffInbox")
    assert run.world_data()["originQueueRefs"] == []
    assert not handoff.waiting_handoffs(state["lane"])
    [event] = [e for e in state["events"] if e["type"] == "handoff-dropped"]
    assert (event["branch"], event["machine"], event["reason"]) == (
        "feat/same",
        "laptop",
        "issue-not-found",
    )
    assert "req-gone" in event["detail"] and "#999 does not exist" in event["detail"]


def test_same_head_missing_issue_waits_while_running_and_clears_stale_read_wait(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42)],
        queued_issues=[42],
        entry_state="validating",
        outcomes={"getIssue": {"999": "fail: the gateway is down"}},
    )
    run.change_world(**_inbox(_inbox_request("req-run", "feat/same", [42, 999])))
    _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert [row["id"] for row in handoff.waiting_handoffs(run.state()["lane"])] == ["req-run"]

    # Gateway returns NOT_FOUND while the branch is already validating: keep the request,
    # leave the running entry alone, and clear the stale gateway-down wait.
    run.change_world(outcomes={"getIssue": {"999": "ok"}})
    _, actions = _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    assert any("kept the refused hand-off req-run while feat/same runs" in a for a in actions)
    state = run.state()
    assert [e["branch"] for e in state["queue"]] == ["feat/same"]
    assert "req-run" in run.world_data()["handoffInbox"]
    assert not handoff.waiting_handoffs(state["lane"])
    assert not [e for e in state["events"] if e["type"] == "handoff-dropped"]


def test_same_head_refused_outside_work_emits_handoff_dropped(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _outside_issue(44, ["status:triage"])],
        queued_issues=[42],
    )
    run.change_world(**_inbox(_inbox_request("req-out", "feat/same", [42, 44])))

    _, actions = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert any("dropped handoff req-out:" in a for a in actions), actions
    state = run.state()
    assert state["queue"] == []
    assert run.world_data()["originQueueRefs"] == []
    assert not run.world_data().get("handoffInbox")
    [event] = [e for e in state["events"] if e["type"] == "handoff-dropped"]
    assert (event["branch"], event["machine"], event["reason"]) == (
        "feat/same",
        "laptop",
        "not-dispatchable",
    )
    assert "outside account" in event["detail"]


def test_same_head_wait_holds_queued_entry_from_starting_validation(make_run, tmp_path):
    """A recovered queued entry must not start validating while its same-head request waits on
    an unresolved trust read, lest it advance before an outside issue can dequeue it."""
    from botcore_factory import lane

    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _outside_issue(44, ["status:triage"])],
        queued_issues=[42],
        outcomes={"getIssue": {"44": "fail: the gateway timed out"}},
    )
    run.change_world(**_inbox(_inbox_request("req-hold", "feat/same", [42, 44])))

    lane.step(run.factory(target))
    state = run.state()
    assert state["queue"][0]["state"] == "queued"
    assert [row["id"] for row in handoff.waiting_handoffs(state["lane"])] == ["req-hold"]

    # Once the gateway answers, the outside issue dequeues the entry before it ever validates.
    run.change_world(outcomes={"getIssue": {"44": "ok"}})
    lane.step(run.factory(target))
    state = run.state()
    assert state["queue"] == []
    assert not run.world_data().get("handoffInbox")
    assert [e["reason"] for e in state["events"] if e["type"] == "handoff-dropped"] == [
        "not-dispatchable"
    ]


def test_same_tick_second_request_cannot_requeue_dropped_same_head(make_run, tmp_path):
    """Deleting a dropped head's queue ref invalidates the tick's ref snapshot so a later
    same-head request in the same tick is dropped as stale instead of requeueing the head."""
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42)],
        queued_issues=[42],
    )
    first = _inbox_request("req-1", "feat/same", [42, 999])
    second = {
        **_inbox_request("req-2", "feat/same", [42]),
        "requestedAt": "2030-01-01T12:00:01Z",
    }
    run.change_world(**_inbox(first, second))

    ingested, actions = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert ingested == 0
    assert run.state()["queue"] == []
    assert run.world_data()["originQueueRefs"] == []
    assert not run.world_data().get("handoffInbox")
    assert any("dropped handoff req-1: issue #999 not found" in a for a in actions), actions
    assert any("dropped handoff req-2" in a and "no longer names" in a for a in actions), actions


def test_missing_same_head_clears_prior_read_wait_even_when_ref_delete_fails(make_run, tmp_path):
    """Once GitHub answers NOT_FOUND, the stale read-failure wait clears immediately even if
    deleting the queue ref fails and keeps the request for retry."""
    target = _trusting_example_owner(tmp_path)
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42)],
        queued_issues=[42],
        outcomes={"getIssue": {"999": "fail: the gateway is down"}},
    )
    run.change_world(**_inbox(_inbox_request("req-gone", "feat/same", [42, 999])))
    _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert [row["id"] for row in handoff.waiting_handoffs(run.state()["lane"])] == ["req-gone"]

    run.change_world(
        outcomes={
            "getIssue": {"999": "ok"},
            "deleteQueue": {"feat/same": "fail: gateway refused"},
        }
    )
    _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    state = run.state()
    assert state["queue"] == []
    assert "req-gone" in run.world_data()["handoffInbox"]
    assert not handoff.waiting_handoffs(state["lane"])


def test_same_tick_second_request_blocked_when_ref_is_kept(make_run, tmp_path):
    """When a refused/missing request stays in the inbox because _forget_refused_head returned
    False (either an older entry waits or delete_queue_ref fails), a second same-head request in
    the same tick must not bypass the refusal and admit that head."""
    target = _trusting_example_owner(tmp_path)
    # Case 1: older entry waits on the branch while two requests arrive for a newer refused head.
    run = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _outside_issue(44, ["status:triage"])],
        queued_issues=[42],
    )
    new_head = "b" * 40
    req1 = {**_inbox_request("req-1", "feat/same", [42, 44]), "head": new_head}
    req2 = {
        **_inbox_request("req-2", "feat/same", [42]),
        "head": new_head,
        "requestedAt": "2030-01-01T12:00:01Z",
    }
    run.change_world(**_inbox(req1, req2))
    ingested, _ = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert ingested == 0
    assert [e["head"] for e in run.state()["queue"]] == ["a" * 40]
    assert sorted(run.world_data()["handoffInbox"]) == ["req-1", "req-2"]

    # Case 2: same-head entry is dequeued, delete_queue_ref fails, second request cannot requeue.
    run2 = _waiting_run(
        make_run,
        target,
        issues=[_accepted_issue(42), _outside_issue(44, ["status:triage"])],
        queued_issues=[42],
        outcomes={"deleteQueue": {"feat/same": "fail: gateway refused"}},
    )
    s1 = _inbox_request("req-s1", "feat/same", [42, 44])
    s2 = {
        **_inbox_request("req-s2", "feat/same", [42]),
        "requestedAt": "2030-01-01T12:00:01Z",
    }
    run2.change_world(**_inbox(s1, s2))
    ingested2, _ = _ingest_tick(run2, target, "2030-01-01T12:01:00Z")
    assert ingested2 == 0
    assert run2.state()["queue"] == []
    assert sorted(run2.world_data()["handoffInbox"]) == ["req-s1", "req-s2"]


def test_stale_drop_clears_prior_read_wait_same_tick(make_run, tmp_path):
    """Dropping a previously waiting session request as stale clears handoffsWaiting in the same
    tick so a newer head admitted in that tick is not held back from starting validation."""
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_accepted_issue(42), _accepted_issue(43)],
        outcomes={"getIssue": {"43": "fail: the gateway timed out"}},
    )
    old_req = _inbox_request("req-old", "feat/same", [43])
    run.change_world(**_inbox(old_req))
    _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert [row["id"] for row in handoff.waiting_handoffs(run.state()["lane"])] == ["req-old"]

    # A newer head replaces the queue ref and arrives in the same tick; req-old drops as stale.
    new_req = {
        **_inbox_request("req-new", "feat/same", [42]),
        "head": "b" * 40,
        "requestedAt": "2030-01-01T12:01:30Z",
    }
    run.change_world(
        handoffInbox={"req-old": old_req, "req-new": new_req},
        originQueueRefs=[{"branch": "feat/same", "head": "b" * 40}],
    )
    ingested, _ = _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    assert ingested == 1
    assert not handoff.waiting_handoffs(run.state()["lane"])
