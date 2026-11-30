"""Measuring the lane host's capacity from one validation at a time (lushly-dev/afd#3498)."""

from __future__ import annotations

import pytest
from test_lane import run_steps

from botcore_factory.lane_measure import MAX_SUGGESTED_SLOTS, suggested_slots
from botcore_factory.real_system import cpu_busy

FRONT, BEHIND = "feat/export-csv", "fix/retry-backoff"
#: This machine, the lane host, before anything measured it: 16 cores, 64 GB.
UNMEASURED = {
    "id": "workstation",
    "name": "Workstation",
    "cores": 16,
    "memoryGb": 64,
    "freeDiskGb": 2800,
    "missing": [],
    "measured": False,
    "suggestedSlots": 1,
}


@pytest.fixture
def lane(make_run):
    """The running fixture on an unmeasured host: 24 GB in use and 2 cores busy at rest."""
    run = make_run("running")
    run.change_world(machines=[UNMEASURED], host={"freeMemoryGb": 40, "cpuBusyCores": 2})
    return run


def record(run) -> dict:
    return next(m for m in run.world_data()["machines"] if m["id"] == "workstation")


def validated(run) -> list[dict]:
    return [r for r in run.store.read_records() if r["kind"] == "validated"]


def seed(run, *peaks: tuple[float, float]) -> None:
    """Validations the lane measured before, as (peak memory GB, peak CPU cores)."""
    with run.store.update("measured before") as state:
        state["lane"]["hostMeasurements"] = [
            {"branch": f"b{n}", "attempt": 1, "at": "x", "peakMemoryGb": m, "peakCpuCores": c}
            for n, (m, c) in enumerate(peaks)
        ]


def validate_front(run, *, free_gb: float = 34, cpu: float = 5) -> list[str]:
    """Start the front branch's validation, then step once while it uses ``64 - free_gb - 24``
    GB more and ``cpu`` cores, the step that finds it passed."""
    run_steps(run)
    run.change_world(host={"freeMemoryGb": free_gb, "cpuBusyCores": cpu})
    return run_steps(run)


def test_one_validation_measured_puts_its_peaks_on_its_record_but_leaves_the_host_at_1(lane):
    validate_front(lane)
    [front] = validated(lane)
    assert (front["branch"], front["peakMemoryGb"], front["peakCpuCores"]) == (FRONT, 6.0, 5.0)
    assert (record(lane)["measured"], record(lane)["suggestedSlots"]) == (False, 1)
    assert len(lane.state()["lane"]["hostMeasurements"]) == 1


async def test_the_third_measured_validation_publishes_the_computed_suggested_slots(lane):
    seed(lane, (4, 3), (5, 4))
    actions = validate_front(lane)
    # The largest peaks kept: 6 GB and 5 cores. floor(0.8 * 64 / 6) = 8, floor(16 / 5) = 3.
    said = "measured workstation: suggestedSlots 3 (peaks 6.0 GB, 5.0 cores over 3 validations)"
    assert said in actions
    published = record(lane)
    assert (published["measured"], published["suggestedSlots"]) == (True, 3)
    assert (published["peakMemoryGb"], published["peakCpuCores"]) == (6.0, 5.0)
    assert published["measuredValidations"] == 3
    assert published["measuredAt"] == "2030-01-01T00:00:00Z"
    status = (await lane.call("lane_status")).data["slots"]["capacity"]
    assert status["measured"] and status["suggestedSlots"] == 3
    assert status["peakMemoryGb"] == 6.0 and status["validationsMeasured"] == 3
    # dial-set now allows what was measured, and still names suggestedSlots past it.
    too_many = await lane.call("dial_set", key="lane.slots", value=4)
    assert too_many.error.code == "DIAL_OUT_OF_RANGE"
    assert "workstation's suggestedSlots is 3" in too_many.error.message
    assert (await lane.call("dial_set", key="lane.slots", value=3)).success
    # A probe carries the measurement over.
    probed = (await lane.call("lane_host_probe")).data["record"]
    assert (probed["measured"], probed["suggestedSlots"], probed["peakCpuCores"]) == (True, 3, 5.0)


async def test_an_unmeasured_host_stays_at_1_and_dial_set_names_suggested_slots(lane):
    refused = await lane.call("dial_set", key="lane.slots", value=2)
    assert refused.error.code == "DIAL_OUT_OF_RANGE"
    assert "workstation's suggestedSlots is 1" in refused.error.message
    capacity = (await lane.call("lane_status")).data["slots"]["capacity"]
    assert capacity == {
        "host": "workstation",
        "measured": False,
        "suggestedSlots": 1,
        "validationsMeasured": 0,
    }


def test_the_lane_keeps_the_last_measurements_and_publishes_from_them(lane):
    seed(lane, (40, 12), (1, 1), (1, 1), (1, 1), (1, 1))
    validate_front(lane, free_gb=39, cpu=1)
    kept = lane.state()["lane"]["hostMeasurements"]
    assert len(kept) == 5 and kept[0]["peakMemoryGb"] == 1  # The oldest (40 GB) went.
    # 1 GB, 1 core: the cap.
    assert record(lane)["suggestedSlots"] == MAX_SUGGESTED_SLOTS


def test_a_validation_overlapping_another_is_not_sampled(lane):
    seed(lane, (4, 3), (5, 4))
    with lane.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run_steps(lane)  # Both start: the first is measured until the second overlaps it.
    lane.change_world(host={"freeMemoryGb": 20, "cpuBusyCores": 14})
    run_steps(lane)
    assert sorted(r["branch"] for r in validated(lane)) == [FRONT, BEHIND]
    assert all("peakMemoryGb" not in r for r in validated(lane))
    assert len(lane.state()["lane"]["hostMeasurements"]) == 2
    assert record(lane)["measured"] is False


def test_a_validation_alongside_coverage_is_not_sampled(lane):
    run_steps(lane)
    with lane.store.update("coverage") as state:
        state["lane"]["coverage"] = {"run": "cov-1", "base": "main-0"}
    lane.change_world(host={"freeMemoryGb": 34, "cpuBusyCores": 5})
    run_steps(lane)
    [front, *_] = validated(lane)
    assert front["branch"] == FRONT and "peakMemoryGb" not in front


@pytest.mark.parametrize(
    ("host", "error"),
    [
        ({"cpuBusyCores": "sensor unavailable"}, "WorldError: sensor unavailable"),
        ({"cpuBusyCores": None}, "TypeError"),
    ],
)
async def test_a_failed_sample_never_fails_the_lane_step(lane, host, error):
    run_steps(lane)
    lane.change_world(host=host)
    actions = run_steps(lane)
    assert actions[0] == f"validated {FRONT}"
    assert not any("lane-error" in action for action in actions)
    assert "peakMemoryGb" not in validated(lane)[0]
    capacity = (await lane.call("lane_status")).data["slots"]["capacity"]
    # The sample failed, and so did the next branch's baseline, read in the same step.
    assert error in capacity["measureError"]["error"]
    assert lane.state()["lane"].get("paused") is not True


def test_a_failed_baseline_leaves_the_validation_unmeasured(make_run):
    run = make_run("running")  # The fixture says nothing of the CPU.
    assert run_steps(run) == [f"validating {FRONT} in slot 1"]
    assert "measure" not in run.state()["queue"][0]
    assert "baseline" in run.state()["lane"]["hostMeasureError"]["error"]


def test_a_publish_that_fails_is_kept_for_the_next_validation(lane):
    seed(lane, (4, 3), (5, 4))
    # No record of this machine to update.
    lane.change_world(machines=[], host={"freeDiskGb": 2800})
    validate_front(lane)
    assert len(lane.state()["lane"]["hostMeasurements"]) == 3
    assert "has none yet" in lane.state()["lane"]["hostPublishError"]["error"]


def state_lines(run) -> int:
    return sum(1 for line in run.store.read_log() if line.get("kind") == "state")


def test_a_long_validation_keeps_its_largest_peaks_and_writes_no_state_while_steady(lane):
    lane.change_world(outcomes={"validate": {FRONT: "running"}})
    run_steps(lane)
    lane.change_world(host={"freeMemoryGb": 30, "cpuBusyCores": 3})
    run_steps(lane)  # 10 GB and 3 cores.
    lines = state_lines(lane)
    run_steps(lane, 3)  # Steady: nothing changes, so nothing is written.
    assert state_lines(lane) == lines
    lane.change_world(host={"freeMemoryGb": 36, "cpuBusyCores": 7})
    run_steps(lane)  # Less memory and more CPU: each peak is the largest seen.
    lane.change_world(outcomes={"validate": {FRONT: "pass"}})
    run_steps(lane)
    [front] = validated(lane)
    assert (front["peakMemoryGb"], front["peakCpuCores"]) == (10.0, 7.0)


def test_a_validation_overlapped_after_good_samples_is_not_counted(lane):
    with lane.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
        # Only the front at first: the branch behind waits, held for the owner.
        held = [dict(entry, state="held", holdReason="gate-change") for entry in state["queue"][1:]]
        state["held"], state["queue"] = held, state["queue"][:1]
    lane.change_world(outcomes={"validate": {FRONT: "running", BEHIND: "running"}})
    run_steps(lane)
    lane.change_world(host={"freeMemoryGb": 34, "cpuBusyCores": 5})
    run_steps(lane)
    assert lane.state()["queue"][0]["measure"]["sampled"] is True
    with lane.store.update("the second arrives") as state:
        state["queue"] += [
            {k: v for k, v in dict(entry, state="queued").items() if k != "holdReason"}
            for entry in state["held"]
        ]
        state["held"] = []
    run_steps(lane)  # The second starts: the first is spoiled at once.
    front = next(e for e in lane.state()["queue"] if e["branch"] == FRONT)
    assert front["measure"]["overlapped"] is True
    lane.change_world(outcomes={"validate": {FRONT: "pass", BEHIND: "pass"}})
    run_steps(lane)
    assert all("peakMemoryGb" not in r for r in validated(lane))
    assert "hostMeasurements" not in lane.state()["lane"]


def test_a_failed_validation_is_not_counted(lane):
    lane.change_world(outcomes={"validate": {FRONT: "fail: 1 test failed"}})
    validate_front(lane)
    [front] = validated(lane)
    assert front["outcome"] == "failed" and "peakMemoryGb" not in front
    assert "hostMeasurements" not in lane.state()["lane"]


def test_a_failed_sample_after_good_ones_leaves_the_validation_uncounted(lane):
    lane.change_world(outcomes={"validate": {FRONT: "running"}})
    run_steps(lane)
    lane.change_world(host={"freeMemoryGb": 39, "cpuBusyCores": 1})
    run_steps(lane)
    lane.change_world(host={"cpuBusyCores": "sensor unavailable"})
    run_steps(lane)  # The peak may have been here.
    lane.change_world(host={"cpuBusyCores": 1}, outcomes={"validate": {FRONT: "pass"}})
    run_steps(lane)
    assert "peakMemoryGb" not in validated(lane)[0]
    assert "hostMeasurements" not in lane.state()["lane"]


def test_a_good_reading_clears_an_earlier_failure(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {FRONT: "running"}})
    run_steps(run)  # The fixture says nothing of the CPU: the baseline fails.
    assert "hostMeasureError" in run.state()["lane"]
    run.change_world(
        machines=[UNMEASURED],
        host={"freeMemoryGb": 40, "cpuBusyCores": 2},
        outcomes={"validate": {FRONT: "pass"}},
    )
    run_steps(run)  # The next branch's baseline reads.
    assert "hostMeasureError" not in run.state()["lane"]


async def test_lane_host_list_names_the_peaks_and_when_the_host_was_measured(lane):
    seed(lane, (4, 3), (5, 4))
    validate_front(lane)
    [host] = (await lane.call("lane_host_list")).data["machines"]
    assert {k: host[k] for k in ("measured", "suggestedSlots", "peakMemoryGb", "peakCpuCores")} == {
        "measured": True,
        "suggestedSlots": 3,
        "peakMemoryGb": 6.0,
        "peakCpuCores": 5.0,
    }
    assert host["measuredAt"] == "2030-01-01T00:00:00Z" and host["measuredValidations"] == 3


@pytest.mark.parametrize(
    ("malformed", "error"),
    [(dict(UNMEASURED, suggestedSlots="many"), "ValueError"), ("not an object", "AttributeError")],
)
async def test_a_malformed_host_record_is_refused_with_a_way_forward(lane, malformed, error):
    lane.change_world(machines=[malformed])
    status = await lane.call("lane_status")
    assert status.success
    unavailable = status.data["slots"]["capacity"]["unavailable"]
    assert unavailable.startswith(f"A host record on origin cannot be read: {error}")
    refused = await lane.call("dial_set", key="lane.slots", value=2)
    assert refused.error.code == "READ_FAILED" and "cannot be read" in refused.error.message
    assert "lane-host-probe" in refused.error.suggestion


def test_a_reading_failure_never_hides_a_publish_failure(lane):
    seed(lane, (4, 3), (5, 4))
    lane.change_world(machines=[], host={"freeDiskGb": 2800})
    validate_front(lane)  # Not published; the next branch's baseline reads fine.
    kept = lane.state()["lane"]
    assert "hostMeasureError" not in kept and "has none yet" in kept["hostPublishError"]["error"]
    lane.change_world(outcomes={"validate": {BEHIND: "running"}}, host={"cpuBusyCores": "x"})
    run_steps(lane)  # A failed reading is kept beside the publish failure, not over it.
    kept = lane.state()["lane"]
    assert "x" in kept["hostMeasureError"]["error"]
    assert "has none yet" in kept["hostPublishError"]["error"]


def test_a_failed_publish_clears_once_a_publish_works(lane):
    seed(lane, (4, 3), (5, 4))
    lane.change_world(machines=[], host={"freeDiskGb": 2800})
    validate_front(lane)
    lane.change_world(machines=[UNMEASURED], outcomes={"validate": {BEHIND: "pass"}})
    lane.change_world(host={"freeMemoryGb": 33})
    run_steps(lane)  # The next counted validation publishes.
    assert "hostPublishError" not in lane.state()["lane"]
    assert record(lane)["measured"] is True


def test_coverage_starting_spoils_the_measurement_under_way(lane):
    with lane.store.update("every merge") as state:
        state["dials"]["lane.coverageEvery"] = 1
    lane.change_world(outcomes={"validate": {BEHIND: "running"}})
    actions = run_steps(lane, 3)
    assert actions[-1] == "coverage on main@600"
    behind = next(e for e in lane.state()["queue"] if e["branch"] == BEHIND)
    assert behind["measure"]["overlapped"] is True


@pytest.mark.parametrize(
    ("memory", "cores", "peak_memory", "peak_cpu", "slots"),
    [
        (63.6, 32, 12, 6, 4),  # floor(4.24) = 4, floor(5.33) = 5, the cap 4.
        (63.6, 32, 20, 6, 2),  # Memory: floor(2.544).
        (24, 10, 4, 6, 1),  # CPU: floor(1.67).
        (24, 10, 30, 12, 1),  # Never below 1.
        (64, 16, 0, 0, MAX_SUGGESTED_SLOTS),  # A peak of nothing does not limit.
    ],
)
def test_suggested_slots_follows_the_formula(memory, cores, peak_memory, peak_cpu, slots):
    assert suggested_slots(memory, cores, peak_memory, peak_cpu) == slots


def test_windows_cpu_busy_is_the_share_of_time_not_idle_in_cores():
    # 1000 units of every core's time, 250 idle: 75 % of 8 cores.
    assert cpu_busy((100, 1000), (350, 2000), 8) == 6.0
    assert cpu_busy((100, 1000), (100, 1000), 8) == 0.0  # No time passed.
