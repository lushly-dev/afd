"""An off-host watch waiting for the lane's first status backs off its reads of origin (#3966)."""

from __future__ import annotations

import pytest

from botcore_factory import handoff


class _Stop(Exception):
    pass


def test_an_off_host_watch_without_a_status_polls_origin_at_the_remote_interval(
    make_run, monkeypatch
):
    run = make_run("running", thisMachine="laptop")
    assert run.world_data().get("handoffStatus") is None
    slept: list[float] = []

    def sleep(seconds: float) -> None:
        slept.append(seconds)
        if len(slept) == 3:
            raise _Stop

    monkeypatch.setattr(handoff.time, "sleep", sleep)
    with pytest.raises(_Stop):
        handoff.lane_handoff_watch(run.factory(), "laptop", timeout_ms=3_600_000)
    first = handoff.REMOTE_POLL_SECONDS
    assert slept == [first, first * 1.5, min(handoff.MAX_REMOTE_POLL_SECONDS, first * 2.25)]
