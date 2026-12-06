"""A lane-host move run off the lane host points a drain at that host (#3937)."""

from __future__ import annotations


async def test_a_busy_lane_elsewhere_points_the_drain_at_its_host(make_run):
    """A busy refusal off the lane host must not offer a drain input that refuses again."""
    run = make_run(
        thisMachine="laptop",
        laneHost="workstation",
        originQueueRefs=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    busy = await run.call("lane_host_set", id="mini")
    assert busy.error.code == "LANE_BUSY"
    assert "run on workstation" in busy.error.suggestion
    assert busy.error.recovery.kind == "external"
