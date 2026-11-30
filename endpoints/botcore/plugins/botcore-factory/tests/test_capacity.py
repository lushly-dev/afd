"""Host validation capacity measurement and suggestedSlots updates (lushly-dev/afd#3485)."""

from __future__ import annotations

import pytest
from test_lane import entry_of, run_steps

from botcore_factory.capacity import MAX_SUGGESTED_SLOTS, publish_measurement, suggest_slots
from botcore_factory.fixture_parts import FixtureGit, FixtureMachine
from botcore_factory.world import WorldError

HERO_UNMEASURED = {
    "id": "host-5a3b5793",
    "name": "HERO",
    "cores": 32,
    "memoryGb": 63.6,
    "freeDiskGb": 2500.0,
    "missing": [],
    "measured": False,
    "suggestedSlots": 1,
    "probedAt": "2030-01-01T00:00:00Z",
}

MINI_UNMEASURED = {
    "id": "host-8312d7a8",
    "name": "Mac mini",
    "cores": 10,
    "memoryGb": 24.0,
    "freeDiskGb": 500.0,
    "missing": [],
    "measured": False,
    "suggestedSlots": 1,
    "probedAt": "2030-01-01T00:00:00Z",
}


@pytest.mark.parametrize(
    ("cores", "memory_gb", "min_free_gb", "peak_memory_gb", "expected"),
    [
        # Mac mini / MacBook Air (10 cores, 24 GB): always 1 slot.
        (10, 24.0, 8.0, 4.0, 1),
        (10, 24.0, 8.0, 0.0, 1),
        # 16 cores, 32 GB: 24 GB usable / 12 GB floor -> 2 slots.
        (16, 32.0, 8.0, 4.0, 2),
        # 16 cores, 64 GB workstation: 56 GB / 12 GB = 4, 16 / 4 = 4 -> 4 slots.
        (16, 64.0, 8.0, 6.0, 4),
        # 32 cores, 63.6 GB workstation (HERO): scales down with observed peak memory.
        (32, 63.6, 8.0, 4.0, 4),
        (32, 63.6, 8.0, 12.0, 4),
        (32, 63.6, 8.0, 18.0, 3),
        (32, 63.6, 8.0, 24.0, 2),
        (32, 63.6, 8.0, 30.0, 1),
        # Capped at MAX_SUGGESTED_SLOTS even on huge hardware.
        (128, 512.0, 8.0, 4.0, MAX_SUGGESTED_SLOTS),
        # Edge cases never drop below 1.
        (0, 64.0, 8.0, 4.0, 1),
        (32, 8.0, 8.0, 4.0, 1),
        (32, 63.6, 8.0, -5.0, 4),
    ],
)
def test_suggest_slots_sizing(cores, memory_gb, min_free_gb, peak_memory_gb, expected):
    assert (
        suggest_slots(
            cores=cores,
            memory_gb=memory_gb,
            min_free_gb=min_free_gb,
            peak_memory_gb=peak_memory_gb,
        )
        == expected
    )


async def test_solo_validation_measures_host_and_unlocks_lane_slots(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    # Before any measured validation, lane.slots 2 is refused.
    refused = await run.call("dial_set", key="lane.slots", value=2)
    assert not refused.success and refused.error.code == "DIAL_OUT_OF_RANGE"

    # Keep validation running for one tick so we can simulate a 10 GiB memory dip mid-run.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 35.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 42.0}, outcomes={"validate": {"feat/export-csv": "pass"}}
    )
    actions = run_steps(run, 1)

    assert "measured host capacity: suggestedSlots=4" in actions
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert validated[-1]["peakMemoryGb"] == 10.0

    # Internal memory-tracking keys are popped once validation finishes.
    entry = entry_of(run, "feat/export-csv")
    assert "baselineFreeMemoryGb" not in entry
    assert "minFreeMemoryGb" not in entry
    assert "validationConcurrent" not in entry

    measurement = run.state()["lane"]["hostMeasurement"]
    assert measurement["validations"] == 1
    assert measurement["peakMemoryGb"] == 10.0
    assert measurement["suggestedSlots"] == 4

    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (True, 4)

    # Now dial-set lane.slots 2 succeeds.
    opened = await run.call("dial_set", key="lane.slots", value=2)
    assert opened.success and opened.data["value"] == 2


async def test_small_host_flips_measured_true_at_one_slot_and_skips_unchanged_republish(
    make_run, monkeypatch
):
    run = make_run(
        "running",
        thisMachine="host-8312d7a8",
        laneHost="host-8312d7a8",
        machines=[MINI_UNMEASURED],
        host={"freeMemoryGb": 16.0},
    )
    published_calls = []
    real_publish = FixtureGit.publish_host_record

    def spy_publish(self, record):
        published_calls.append((record.id, record.measured, record.suggested_slots))
        return real_publish(self, record)

    monkeypatch.setattr(FixtureGit, "publish_host_record", spy_publish)

    # First solo validation flips measured False -> True with suggestedSlots staying 1.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 12.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 16.0},
        outcomes={"validate": {"feat/export-csv": "pass", "fix/retry-backoff": "running"}},
    )
    actions = run_steps(run, 1)
    assert "measured host capacity: suggestedSlots=1" in actions
    assert published_calls == [("host-8312d7a8", True, 1)]

    # Second solo validation with unchanged suggestedSlots=1 does not republish.
    while not any(
        e["branch"] == "fix/retry-backoff" and e.get("state") == "validating"
        for e in run.state()["queue"]
    ):
        run_steps(run, 1)
    run.change_world(outcomes={"validate": {"fix/retry-backoff": "pass"}})
    actions = run_steps(run, 1)
    assert not any("measured host capacity" in a for a in actions)
    assert len(published_calls) == 1


async def test_heavier_second_solo_validation_tightens_republishes_and_warns_above_dial(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    # First solo validation: 10 GiB dip -> suggestedSlots=4.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 35.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0},
        outcomes={"validate": {"feat/export-csv": "pass", "fix/retry-backoff": "running"}},
    )
    run_steps(run, 1)
    # Raise lane.slots to 4, then run fix/retry-backoff solo (after feat/export-csv merges).
    assert (await run.call("dial_set", key="lane.slots", value=4)).success

    while not any(
        e["branch"] == "fix/retry-backoff" and e.get("state") == "validating"
        for e in run.state()["queue"]
    ):
        run_steps(run, 1)
    # Only fix/retry-backoff is validating, so this run is solo despite lane.slots=4.
    run.change_world(host={"freeMemoryGb": 27.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0}, outcomes={"validate": {"fix/retry-backoff": "pass"}}
    )
    actions = run_steps(run, 1)

    assert "measured host capacity: suggestedSlots=3" in actions
    assert "lane.slots (4) exceeds measured suggestedSlots (3)" in actions
    measurement = run.state()["lane"]["hostMeasurement"]
    assert (
        measurement["validations"],
        measurement["peakMemoryGb"],
        measurement["suggestedSlots"],
    ) == (2, 18.0, 3)
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert machines_list[0]["suggestedSlots"] == 3


async def test_republishes_when_remote_record_resets_to_unmeasured(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    run.change_world(outcomes={"validate": {"feat/export-csv": "pass"}})
    run_steps(run, 2)
    assert (await run.call("lane_host_list")).data["machines"][0]["measured"] is True

    # Simulate another checkout probing without local hostMeasurement and resetting the record.
    run.change_world(
        machines=[HERO_UNMEASURED], outcomes={"validate": {"fix/retry-backoff": "pass"}}
    )
    actions = run_steps(run, 3)
    assert "measured host capacity: suggestedSlots=4" in actions
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (True, 4)


async def test_failed_solo_validation_records_peak_without_marking_unmeasured_host(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 39.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0}, outcomes={"validate": {"feat/export-csv": "fail"}}
    )
    run_steps(run, 1)

    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert validated[-1]["outcome"] == "failed"
    assert validated[-1]["peakMemoryGb"] == 6.0
    assert "hostMeasurement" not in run.state()["lane"]
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (False, 1)


async def test_concurrent_validations_do_not_corrupt_solo_host_measurement(make_run):
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 4}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 45.0},
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success

    # Start both branches validating concurrently, with a steep combined 30 GiB memory dip.
    run.change_world(
        outcomes={
            "validate": {"feat/export-csv": "running", "fix/retry-backoff": "running"},
        }
    )
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 15.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0},
        outcomes={"validate": {"feat/export-csv": "pass", "fix/retry-backoff": "pass"}},
    )
    run_steps(run, 1)

    assert "hostMeasurement" not in run.state()["lane"]
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert all("peakMemoryGb" not in r for r in validated)
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert machines_list[0]["suggestedSlots"] == 4


async def test_validation_overlapping_coverage_does_not_corrupt_solo_measurement(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    # Mark gate coverage owed so Coverage.start_coverage starts alongside slot 1 validation.
    with run.store.update("seed coverage owed") as state:
        state["lane"]["gateOwed"] = [599]
    run.change_world(
        outcomes={
            "validate": {"feat/export-csv": "running"},
            "coverage": {"": "running"},
        }
    )
    run_steps(run, 1, coverage=["pnpm", "check:all"])
    assert run.state()["lane"].get("coverage") is not None
    assert entry_of(run, "feat/export-csv")["validationConcurrent"] is True

    # Steep combined 30 GiB dip while both coverage and validation run.
    run.change_world(host={"freeMemoryGb": 15.0})
    run_steps(run, 1, coverage=["pnpm", "check:all"])
    run.change_world(
        host={"freeMemoryGb": 45.0},
        outcomes={"validate": {"feat/export-csv": "pass"}, "coverage": {"": "pass"}},
    )
    run_steps(run, 1, coverage=["pnpm", "check:all"])

    assert "hostMeasurement" not in run.state()["lane"]
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert all("peakMemoryGb" not in r for r in validated)
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (False, 1)


async def test_platform_memory_read_error_does_not_orphan_validation_or_leak_stale_keys(
    make_run, monkeypatch
):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    # Plant stale baseline keys on the queued entry to ensure a failed read clears them.
    with run.store.update("plant stale tracking keys") as state:
        state["queue"][0]["baselineFreeMemoryGb"] = 50.0
        state["queue"][0]["minFreeMemoryGb"] = 40.0

    def fail_free_memory(_self):
        raise OSError("cannot read /proc/meminfo")

    monkeypatch.setattr(FixtureMachine, "free_memory_gb", fail_free_memory)
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)

    entry = entry_of(run, "feat/export-csv")
    assert entry["state"] == "validating" and entry.get("run") is not None
    assert "baselineFreeMemoryGb" not in entry
    assert "minFreeMemoryGb" not in entry


async def test_publish_measurement_reuses_passed_hardware_and_reports_no_record(
    make_run, monkeypatch
):
    # 1. Passing cores/memory_gb skips redundant machine.cores()/memory_gb() calls.
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
    )
    factory = run.factory()

    def forbid_read(_self):
        raise AssertionError("should reuse caller-supplied cores/memory_gb")

    monkeypatch.setattr(FixtureMachine, "cores", forbid_read)
    monkeypatch.setattr(FixtureMachine, "memory_gb", forbid_read)
    assert publish_measurement(factory, 4, cores=32, memory_gb=63.6) == "published"
    monkeypatch.undo()

    # 2. Missing host record logs a non-pausing action on solo pass.
    run_no_rec = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[],
        host={"freeMemoryGb": 45.0, "freeDiskGb": 500.0},
    )
    actions = run_steps(run_no_rec, 2)
    assert not run_no_rec.state()["lane"]["paused"]
    assert "host measurement not published yet: no readiness record for this host" in actions


async def test_publish_failure_does_not_pause_lane_and_probe_applies_local_measurement(
    make_run, monkeypatch
):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )

    def fail_publish(_self, _record):
        raise WorldError("network unreachable")

    monkeypatch.setattr(FixtureGit, "publish_host_record", fail_publish)
    actions = run_steps(run, 2)

    assert not run.state()["lane"]["paused"]
    assert any("host measurement not published yet: network unreachable" in a for a in actions)
    measurement = run.state()["lane"]["hostMeasurement"]
    assert measurement["suggestedSlots"] == 4

    # Once network recovers, lane-host-probe applies the local measurement.
    monkeypatch.undo()
    probed = (await run.call("lane_host_probe")).data["record"]
    assert (probed["measured"], probed["suggestedSlots"]) == (True, 4)
