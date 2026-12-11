"""#4164: the lane host reads the base once per tick and waits on it by no issue."""

from __future__ import annotations

from test_commands import (
    _base_files,
    _inbox,
    _inbox_request,
    _outside_issue,
    _trusting_example_owner,
)


def test_the_lane_host_reads_the_base_s_list_once_per_tick(make_run, tmp_path):
    """Two hand-offs in one tick cost one read of the base, and both wait on it (#4164)."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(43, ["status:triage"]), _outside_issue(44, ["status:triage"])],
    )
    run.change_world(
        **_inbox(_inbox_request("req-a", "feat/a", [43]), _inbox_request("req-b", "feat/b", [44])),
        outcomes={"fetch": "fail: origin unreachable"},
    )
    factory = run.factory(target)
    reads = []
    read_base = factory.base_trust

    def counted():
        reads.append(1)
        return read_base()

    factory.base_trust = counted  # type: ignore[method-assign]
    with run.store.update("ingest-twice") as state:
        assert handoff.ingest_inbox(factory, state, "2030-01-01T12:02:00Z", []) == 0
    assert len(reads) == 1
    assert sorted(run.state()["lane"]["handoffsWaiting"]) == ["req-a", "req-b"]
    # They wait on the base's list, not on an issue read that never happened.
    assert [e["issue"] for e in run.state()["lane"]["handoffsWaiting"].values()] == [None, None]
