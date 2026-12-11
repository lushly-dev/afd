"""Host validation capacity measurement, available-memory budgeting and live slot capping
(lushly-dev/afd#3485, #3595, #3596)."""

from __future__ import annotations

from pathlib import PurePath

import pytest
from test_lane import entry_of, run_steps

from botcore_factory.capacity import (
    MACHINE_DROP_MARGIN,
    MACHINE_DROP_WINDOW,
    MACHINE_OVERHEAD_GB,
    MAX_SUGGESTED_SLOTS,
    publish_measurement,
    suggest_slots,
    update_measurement,
)
from botcore_factory.commands import POLICIES
from botcore_factory.fixture_parts import FixtureGit, FixtureMachine
from botcore_factory.lane import Step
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


@pytest.mark.parametrize(
    ("cores", "memory_gb", "available_memory_gb", "min_free_gb", "peak_memory_gb", "expected"),
    [
        # HERO (63.6 GB) with ~20 GB resident (43.6 GB available): (43.6 - 8) // 12 -> 2 slots.
        (32, 63.6, 43.6, 8.0, 10.0, 2),
        # HERO with 45 GB available: (45 - 8) // 12 -> 3 slots; heavier peak (18 GB) -> 2 slots.
        (32, 63.6, 45.0, 8.0, 10.0, 3),
        (32, 63.6, 45.0, 8.0, 18.0, 2),
        # HERO under heavier resident load (25 GB available): (25 - 8) // 12 -> 1 slot.
        (32, 63.6, 25.0, 8.0, 4.0, 1),
        # HERO with light resident load (56 GB available): (56 - 8) // 12 -> 4 slots.
        (32, 63.6, 56.0, 8.0, 10.0, 4),
        # Available memory above physical RAM is clamped to total memory_gb.
        (32, 32.0, 50.0, 8.0, 4.0, 2),
        # At or below min_free_gb (or negative) never drops below 1.
        (32, 63.6, 8.0, 8.0, 4.0, 1),
        (32, 63.6, 5.0, 8.0, 4.0, 1),
        (32, 63.6, -4.0, 8.0, 4.0, 1),
    ],
)
def test_suggest_slots_budgets_from_available_memory(
    cores, memory_gb, available_memory_gb, min_free_gb, peak_memory_gb, expected
):
    assert (
        suggest_slots(
            cores=cores,
            memory_gb=memory_gb,
            min_free_gb=min_free_gb,
            peak_memory_gb=peak_memory_gb,
            available_memory_gb=available_memory_gb,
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

    # Available memory at start was 45.0 GiB: (45.0 - 8.0) // 12.0 = 3 slots.
    assert "measured host capacity: suggestedSlots=3" in actions
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert validated[-1]["peakMemoryGb"] == 10.0
    assert validated[-1]["availableMemoryGb"] == 45.0

    # Internal memory-tracking keys are popped once validation finishes.
    entry = entry_of(run, "feat/export-csv")
    assert "baselineFreeMemoryGb" not in entry
    assert "minFreeMemoryGb" not in entry
    assert "validationConcurrent" not in entry

    measurement = run.state()["lane"]["hostMeasurement"]
    assert measurement["validations"] == 1
    assert measurement["peakMemoryGb"] == 10.0
    assert measurement["availableMemoryGb"] == 45.0
    assert measurement["suggestedSlots"] == 3

    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (True, 3)

    # Now dial-set lane.slots 2 succeeds.
    opened = await run.call("dial_set", key="lane.slots", value=2)
    assert opened.success and opened.data["value"] == 2


def test_a_runner_job_beside_a_slot_validation_leaves_it_unmeasured(make_run):
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 45.0},
    )
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    # A runner job takes 20 GiB beside the slot process (lushly-dev/afd#4804): its peak would
    # ratchet the slot budget up for good, so the run measures nothing.
    run.change_world(host={"freeMemoryGb": 25.0, "runnerJobs": 1})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 42.0, "runnerJobs": 0},
        outcomes={"validate": {"feat/export-csv": "pass"}},
    )
    actions = run_steps(run, 1)
    assert not any("measured host capacity" in action for action in actions)
    assert "hostMeasurement" not in run.state()["lane"]
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert "peakMemoryGb" not in validated[-1]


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
    # First solo validation: 45 GiB available, 10 GiB dip -> suggestedSlots=3.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 35.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0},
        outcomes={"validate": {"feat/export-csv": "pass", "fix/retry-backoff": "running"}},
    )
    run_steps(run, 1)
    # Raise lane.slots to 3, then run fix/retry-backoff solo (after feat/export-csv merges).
    assert (await run.call("dial_set", key="lane.slots", value=3)).success

    while not any(
        e["branch"] == "fix/retry-backoff" and e.get("state") == "validating"
        for e in run.state()["queue"]
    ):
        run_steps(run, 1)
    # Only fix/retry-backoff is validating, so this run is solo despite lane.slots=3.
    run.change_world(host={"freeMemoryGb": 27.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 45.0}, outcomes={"validate": {"fix/retry-backoff": "pass"}}
    )
    actions = run_steps(run, 1)

    assert "measured host capacity: suggestedSlots=2" in actions
    assert "lane.slots (3) exceeds measured suggestedSlots (2)" in actions
    measurement = run.state()["lane"]["hostMeasurement"]
    assert (
        measurement["validations"],
        measurement["peakMemoryGb"],
        measurement["availableMemoryGb"],
        measurement["suggestedSlots"],
    ) == (2, 18.0, 45.0, 2)
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert machines_list[0]["suggestedSlots"] == 2
    slots = (await run.call("lane_status")).data["slots"]
    assert slots["total"] == 2 and slots["configured"] == 3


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
    assert "measured host capacity: suggestedSlots=3" in actions
    machines_list = (await run.call("lane_host_list")).data["machines"]
    assert (machines_list[0]["measured"], machines_list[0]["suggestedSlots"]) == (True, 3)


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
    assert validated[-1]["availableMemoryGb"] == 45.0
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
    assert all("peakMemoryGb" not in r and "availableMemoryGb" not in r for r in validated)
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
    assert all("peakMemoryGb" not in r and "availableMemoryGb" not in r for r in validated)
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
    assert measurement["suggestedSlots"] == 3
    assert measurement["availableMemoryGb"] == 45.0

    # Once network recovers, lane-host-probe applies the local measurement.
    monkeypatch.undo()
    probed = (await run.call("lane_host_probe")).data["record"]
    assert (probed["measured"], probed["suggestedSlots"]) == (True, 3)


# lushly-dev/afd#3596: slot memory budget uses available memory, not total RAM


def _queue_branch(run, branch: str, head: str) -> None:
    """Seed a reviewed cell and queued entry for ``branch`` into the fixture world."""
    wt = f"wt/{branch.replace('/', '-')}"
    with run.store.update(f"queue {branch}") as state:
        state["cells"].append(
            {
                "branch": branch,
                "issues": [],
                "thread": f"thread-{branch}",
                "plan": "plan-a",
                "route": "sol/high",
                "state": "queued",
                "ejections": 0,
                "worktree": wt,
            }
        )
        state["queue"].append({"branch": branch, "head": head, "state": "queued", "attempt": 1})
    run.change_world(
        worktrees={wt: {"branch": branch, "clean": True, "head": head, "review": {"head": head}}}
    )


async def test_available_memory_well_below_total_caps_suggested_slots_and_recovers(
    make_run,
):
    """On a 63.6 GiB host with ~20 GiB resident (43.6 GiB free), available-memory budgeting allows
    2 slots, not the 4 total RAM would imply, lowers under heavier resident load, and recovers when
    a later solo validation starts with more free memory."""
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        host={"freeMemoryGb": 43.6},
        queue=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    # Solo 1: starts at 43.6 GiB free, 10 GiB dip -> (43.6 - 8) // 12 = 2 slots.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 33.6})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 43.6},
        outcomes={"validate": {"feat/export-csv": "pass"}},
    )
    actions = run_steps(run, 1)
    assert "measured host capacity: suggestedSlots=2" in actions
    assert run.state()["lane"]["hostMeasurement"]["availableMemoryGb"] == 43.6
    assert run.state()["lane"]["hostMeasurement"]["suggestedSlots"] == 2

    # Solo 2: starts under heavier resident load (26.0 GiB free), 6 GiB dip -> (26 - 8) // 12 = 1.
    run_steps(run, 2)  # Finish merging feat/export-csv.
    _queue_branch(run, "fix/retry-backoff", "c3d4e5f")
    run.change_world(
        host={"freeMemoryGb": 26.0},
        outcomes={"validate": {"fix/retry-backoff": "running"}},
    )
    run_steps(run, 1)
    assert entry_of(run, "fix/retry-backoff")["state"] == "validating"
    run.change_world(host={"freeMemoryGb": 20.0})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 26.0}, outcomes={"validate": {"fix/retry-backoff": "pass"}}
    )
    actions = run_steps(run, 1)
    assert "measured host capacity: suggestedSlots=1" in actions
    measurement = run.state()["lane"]["hostMeasurement"]
    assert (measurement["availableMemoryGb"], measurement["suggestedSlots"]) == (26.0, 1)

    # lane-host-probe respects the recorded availableMemoryGb while host load is high.
    probed = (await run.call("lane_host_probe")).data["record"]
    assert (probed["measured"], probed["suggestedSlots"]) == (True, 1)

    # Solo 3: starts with 52.0 GiB free; latest availableMemoryGb replaces 26.0 so
    # (52 - 8) // 12 = 3 (peak stays 10.0; capacity recovers instead of ratcheting to 1).
    run_steps(run, 2)  # Finish merging fix/retry-backoff.
    _queue_branch(run, "feat/third", "d4e5f6a")
    run.change_world(host={"freeMemoryGb": 52.0}, outcomes={"validate": {"feat/third": "pass"}})
    run_steps(run, 2)
    assert any(
        r["kind"] == "validated" and r["branch"] == "feat/third" for r in run.store.read_records()
    )
    measurement = run.state()["lane"]["hostMeasurement"]
    assert (
        measurement["peakMemoryGb"],
        measurement["availableMemoryGb"],
        measurement["suggestedSlots"],
    ) == (10.0, 52.0, 3)
    assert (await run.call("lane_host_list")).data["machines"][0]["suggestedSlots"] == 3


async def test_additional_concurrent_validation_waits_for_slot_headroom_without_blocking_slot_one(
    make_run,
):
    """When one validation is already running, a second concurrent slot waits until free memory can
    absorb another slot above host.minFreeGb (minFreeGb + max(12, peak)); slot 1 still starts so
    resident cells cannot deadlock the lane."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 6.0},
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success
    run.change_world(
        outcomes={"validate": {"feat/export-csv": "running", "fix/retry-backoff": "running"}}
    )

    actions = run_steps(run, 1)
    assert entry_of(run, "feat/export-csv")["state"] == "validating"
    assert entry_of(run, "feat/export-csv")["slot"] == "1"
    assert entry_of(run, "fix/retry-backoff")["state"] == "queued"
    assert any("waiting for free memory before validating fix/retry-backoff" in a for a in actions)

    # 15 GiB free is above host.minFreeGb (8 GiB), but still below 8 + 12 = 20 GiB for slot 2.
    run.change_world(host={"freeMemoryGb": 15.0})
    actions = run_steps(run, 1)
    assert entry_of(run, "fix/retry-backoff")["state"] == "queued"
    assert any("need 20 GB" in a for a in actions)

    # Once free memory reaches >= 20 GiB, slot 2 starts.
    run.change_world(host={"freeMemoryGb": 25.0})
    run_steps(run, 1)
    assert entry_of(run, "fix/retry-backoff")["state"] == "validating"
    assert entry_of(run, "fix/retry-backoff")["slot"] == "2"


async def test_machine_mode_skips_local_free_memory_guard_for_additional_slots(
    make_run, monkeypatch
):
    """In validate_in='machine' mode, validations run on the Loam OS host rather than locally, so
    low local lane-host free memory must not hold back additional concurrent slots."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 2.0},
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success
    started: list[tuple[str, str]] = []

    def fake_machine_start(self, entry, meta):
        entry.update(state="validating", slot=meta["slot"], machineRun={"id": f"m-{meta['slot']}"})
        started.append((entry["branch"], meta["slot"]))
        return True

    monkeypatch.setattr(Step, "_start_machine_validation", fake_machine_start)
    run_steps(run, 1, validate_in="machine")
    assert started == [("feat/export-csv", "1"), ("fix/retry-backoff", "2")]


# lushly-dev/afd#3595: a lowered suggestedSlots caps a running lane


async def test_lowered_suggested_slots_caps_lane_from_two_to_one_and_reports_status(
    make_run,
):
    """Transition from lane.slots=2 to a measured suggestedSlots=1 caps new admissions to 1 and
    reports the effective slot count in lane-status."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 43.6},
        queue=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success
    before = (await run.call("lane_status")).data
    assert before["slots"] == {"total": 2, "busy": 0}

    # Solo validation with a 24 GiB dip lowers suggestedSlots from 2 to 1: (43.6 - 8) // 24 = 1.
    run.change_world(outcomes={"validate": {"feat/export-csv": "running"}})
    run_steps(run, 1)
    run.change_world(host={"freeMemoryGb": 19.6})
    run_steps(run, 1)
    run.change_world(
        host={"freeMemoryGb": 43.6},
        outcomes={"validate": {"feat/export-csv": "pass"}},
    )
    # Run until feat/export-csv finishes merging so the queue is clear for the two new branches.
    run_steps(run, 4)
    assert run.state()["lane"]["hostMeasurement"]["suggestedSlots"] == 1
    assert (await run.call("lane_host_list")).data["machines"][0]["suggestedSlots"] == 1

    # Queue two branches; even though lane.slots is still 2, only slot 1 is admitted.
    _queue_branch(run, "feat/one", "111aaaa")
    _queue_branch(run, "feat/two", "222bbbb")
    run.change_world(outcomes={"validate": {"feat/one": "running", "feat/two": "running"}})
    run_steps(run, 1)

    assert entry_of(run, "feat/one")["state"] == "validating"
    assert entry_of(run, "feat/one")["slot"] == "1"
    assert entry_of(run, "feat/two")["state"] == "queued"

    status = (await run.call("lane_status")).data
    assert status["slots"] == {"total": 1, "busy": 1, "configured": 2}
    assert status["dials"]["lane.slots"] == 2


async def test_lowered_suggested_slots_lets_running_jobs_finish_before_admitting(make_run):
    """When two validations are already running and suggestedSlots drops to 1, both running jobs
    finish cleanly and no third validation starts until active validations drop below 1."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 43.6},
    )
    _queue_branch(run, "feat/third", "d4e5f6a")
    run.change_world(
        outcomes={
            "validate": {
                "feat/export-csv": "running",
                "fix/retry-backoff": "running",
                "feat/third": "running",
            }
        }
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success
    run_steps(run, 1)
    assert entry_of(run, "feat/export-csv")["slot"] == "1"
    assert entry_of(run, "fix/retry-backoff")["slot"] == "2"
    assert entry_of(run, "feat/third")["state"] == "queued"

    # Host's published suggestedSlots drops to 1 while both slots are mid-validation.
    run.change_world(machines=[{**hero_two, "suggestedSlots": 1}])
    status = (await run.call("lane_status")).data
    assert status["slots"] == {"total": 1, "busy": 2, "configured": 2}

    # Slot 1 finishes and opens its PR (freeing slot 1) while slot 2 is still validating:
    # feat/third must NOT take slot 1 while active_validating (1) == effective (1).
    run.change_world(
        outcomes={
            "checks": {"feat/export-csv": "pending"},
            "validate": {
                "feat/export-csv": "pass",
                "fix/retry-backoff": "running",
                "feat/third": "running",
            },
        }
    )
    run_steps(run, 2)
    assert entry_of(run, "feat/export-csv")["state"] == "merging"
    assert entry_of(run, "fix/retry-backoff")["state"] == "validating"
    assert entry_of(run, "fix/retry-backoff")["slot"] == "2"
    assert entry_of(run, "feat/third")["state"] == "queued"

    # Once slot 2 finishes, active validations drop to 0 and feat/third is admitted into slot 1.
    run.change_world(
        outcomes={
            "checks": {"feat/export-csv": "pending"},
            "validate": {"fix/retry-backoff": "pass", "feat/third": "running"},
        }
    )
    run_steps(run, 1)
    assert entry_of(run, "fix/retry-backoff")["state"] == "validated"
    assert entry_of(run, "feat/third")["state"] == "validating"
    assert entry_of(run, "feat/third")["slot"] == "1"


async def test_local_lowered_measurement_caps_admissions_even_when_publish_fails(
    make_run, monkeypatch
):
    """If republishing the lowered suggestedSlots fails, local hostMeasurement still caps
    admissions, lane-status and dial-set immediately."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        host={"freeMemoryGb": 25.0},
        queue=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    assert (await run.call("dial_set", key="lane.slots", value=2)).success

    def fail_publish(_self, _record):
        raise WorldError("network unreachable")

    monkeypatch.setattr(FixtureGit, "publish_host_record", fail_publish)
    run.change_world(outcomes={"validate": {"feat/export-csv": "pass"}})
    run_steps(run, 4)

    # Published record is still stale at 2, but local hostMeasurement says 1.
    assert (await run.call("lane_host_list")).data["machines"][0]["suggestedSlots"] == 2
    assert run.state()["lane"]["hostMeasurement"]["suggestedSlots"] == 1
    assert (await run.call("lane_status")).data["slots"] == {
        "total": 1,
        "busy": 0,
        "configured": 2,
    }
    refused = await run.call("dial_set", key="lane.slots", value=2)
    assert not refused.success and refused.error.code == "DIAL_OUT_OF_RANGE"

    _queue_branch(run, "feat/one", "111aaaa")
    _queue_branch(run, "feat/two", "222bbbb")
    run.change_world(outcomes={"validate": {"feat/one": "running", "feat/two": "running"}})
    run_steps(run, 1)
    assert entry_of(run, "feat/one")["state"] == "validating"
    assert entry_of(run, "feat/two")["state"] == "queued"


def test_lowered_suggested_slots_still_sweeps_retired_slot_builds_before_coverage(make_run):
    """When effective slots drop below lane.slots, start_coverage still sweeps unoccupied retired
    slots up to lane.slots so stale CARGO_TARGET_DIR builds do not pause disk_short."""
    stale_1 = str(PurePath("slots/.build/1"))
    stale_2 = str(PurePath("slots/.build/2"))
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[{**HERO_UNMEASURED, "measured": True, "suggestedSlots": 1}],
        dials={"lane.slots": 2},
        queue=[],
        held=[],
        lane={
            "mergedSinceCoverage": [1, 2, 3, 4, 5],
            "slotBuilds": {
                "1": {"branch": "feat/old-1", "path": stale_1},
                "2": {"branch": "feat/old-2", "path": stale_2},
            },
        },
    )
    run_steps(run, 1, coverage=["pnpm", "test:coverage"])
    assert stale_1 in run.world_data()["removedBuilds"]
    assert stale_2 in run.world_data()["removedBuilds"]


async def test_host_records_error_falls_back_without_pausing_lane_or_breaking_status(
    make_run, monkeypatch
):
    """Transient WorldError from host_records() must not pause the lane or break lane-status when
    lane.slots > 1 and local suggestedSlots >= 2; dial-set stays fail-closed."""
    hero_three = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 3}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_three],
        host={"freeMemoryGb": 43.6},
        dials={"lane.slots": 3},
        lane={
            "running": True,
            "paused": False,
            "runId": "run-2",
            "hostMeasurement": {
                "validations": 1,
                "peakMemoryGb": 10.0,
                "availableMemoryGb": 43.6,
                "suggestedSlots": 2,
                "updatedAt": "2030-01-01T00:00:00Z",
            },
        },
    )
    _queue_branch(run, "feat/third", "d4e5f6a")
    run.change_world(
        outcomes={
            "validate": {
                "feat/export-csv": "running",
                "fix/retry-backoff": "running",
                "feat/third": "running",
            }
        }
    )

    def fail_host_records(_self):
        raise WorldError("origin unreachable")

    monkeypatch.setattr(FixtureGit, "host_records", fail_host_records)

    status = (await run.call("lane_status")).data
    assert status["slots"] == {"total": 2, "busy": 0, "configured": 3}

    # Lane steps cleanly without pausing, falling back to local measurement (2 slots, not 3).
    run_steps(run, 1)
    assert not run.state()["lane"]["paused"]
    assert entry_of(run, "feat/export-csv")["state"] == "validating"
    assert entry_of(run, "fix/retry-backoff")["state"] == "validating"
    assert entry_of(run, "feat/third")["state"] == "queued"

    # dial-set stays fail-closed when origin host records cannot be read.
    refused = await run.call("dial_set", key="lane.slots", value=2)
    assert not refused.success and refused.error.code == "READ_FAILED"


def test_reserved_slot_eviction_stays_within_effective_slots(make_run):
    """When effective slots drop to 1 while validated entries hold slots 1 and 2, front slot
    eviction steals slot 1 (within 1..effective), never retired slot 2."""
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[{**HERO_UNMEASURED, "measured": True, "suggestedSlots": 1}],
        dials={"lane.slots": 2},
        host={"freeMemoryGb": 43.6},
        queue=[
            {"branch": "feat/export-csv", "head": "b2c3d4e", "state": "queued", "attempt": 1},
            {
                "branch": "fix/retry-backoff",
                "head": "c3d4e5f",
                "state": "validated",
                "slot": "1",
                "base": "main-0",
                "validatedHead": "c3d4e5f+main-0",
                "attempt": 1,
            },
        ],
    )
    _queue_branch(run, "feat/third", "d4e5f6a")
    with run.store.update("mark third validated in slot 2") as state:
        state["queue"][-1].update(
            state="validated", slot="2", base="main-0", validatedHead="d4e5f6a+main-0"
        )
    run.change_world(
        main={"head": "main-human"},
        checkouts={
            "1": {"branch": "fix/retry-backoff", "head": "c3d4e5f+main-0"},
            "2": {"branch": "feat/third", "head": "d4e5f6a+main-0"},
        },
        outcomes={"validate": {"feat/export-csv": "running"}},
    )

    actions = run_steps(run, 1)
    assert "released slot 1 from fix/retry-backoff; its validation is kept" in actions
    assert entry_of(run, "feat/export-csv")["state"] == "validating"
    assert entry_of(run, "feat/export-csv")["slot"] == "1"
    assert entry_of(run, "feat/third")["slot"] == "2"


def test_start_validations_skips_host_records_when_all_configured_slots_are_validating(
    make_run, monkeypatch
):
    """Avoid fetching origin host records on every 5 s tick while every configured slot is already
    validating."""
    hero_two = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 2}
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[hero_two],
        dials={"lane.slots": 2},
        host={"freeMemoryGb": 43.6},
    )
    _queue_branch(run, "feat/third", "d4e5f6a")
    run.change_world(
        outcomes={
            "validate": {
                "feat/export-csv": "running",
                "fix/retry-backoff": "running",
                "feat/third": "running",
            }
        }
    )
    run_steps(run, 1)

    calls = 0
    real_host_records = FixtureGit.host_records

    def spy_host_records(self):
        nonlocal calls
        calls += 1
        return real_host_records(self)

    monkeypatch.setattr(FixtureGit, "host_records", spy_host_records)
    run_steps(run, 1)
    assert calls == 0


async def test_lowering_min_free_gb_and_probing_updates_effective_slots(make_run):
    """Lowering host.minFreeGb and re-probing raises suggestedSlots without a stale cached
    hostMeasurement.suggestedSlots blocking dial-set or lane-status."""
    run = make_run(
        "running",
        thisMachine="host-5a3b5793",
        laneHost="host-5a3b5793",
        machines=[HERO_UNMEASURED],
        dials={"host.minFreeGb": 16},
        host={"freeMemoryGb": 35.0},
        queue=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    run.change_world(outcomes={"validate": {"feat/export-csv": "pass"}})
    run_steps(run, 2)
    # (35.0 - 16.0) // 12.0 = 1 slot.
    assert run.state()["lane"]["hostMeasurement"]["suggestedSlots"] == 1

    # Lower host.minFreeGb to 8 and re-probe: (35.0 - 8.0) // 12.0 = 2 slots.
    assert (await run.call("dial_set", key="host.minFreeGb", value=8)).success
    probed = (await run.call("lane_host_probe")).data["record"]
    assert probed["suggestedSlots"] == 2
    assert (await run.call("dial_set", key="lane.slots", value=2)).success
    assert (await run.call("lane_status")).data["slots"] == {"total": 2, "busy": 0}


def test_lane_status_and_dial_set_declare_git_capability():
    """lane_status and dial_set read origin host records via git when lane.slots > 1."""
    assert "git" in POLICIES["lane_status"].capabilities
    assert "git" in POLICIES["dial_set"].capabilities


async def test_remote_lane_status_ignores_local_host_measurement(make_run):
    """A remote caller's own local hostMeasurement must not override the lane host's slots."""
    hero_three = {**HERO_UNMEASURED, "measured": True, "suggestedSlots": 3}
    run = make_run(
        "running",
        thisMachine="laptop",
        laneHost="host-5a3b5793",
        machines=[hero_three],
        dials={"lane.slots": 2},
        lane={
            "hostMeasurement": {
                "validations": 1,
                "peakMemoryGb": 20.0,
                "availableMemoryGb": 16.0,
                "suggestedSlots": 1,
                "updatedAt": "2030-01-01T00:00:00Z",
            }
        },
        queue=[],
    )
    status = (await run.call("lane_status")).data
    assert status["host"]["isLaneHost"] is False
    assert status["slots"] == {"total": 2, "busy": 0}


GHOSTWHEEL = {"cores": 24, "memory_gb": 60.5, "min_free_gb": 8.0}


def test_a_machine_reading_drops_a_stale_slot_mode_peak_and_count():
    lane = {
        "hostMeasurement": {
            "validations": 19,
            "peakMemoryGb": 21.79,
            "availableMemoryGb": 50.23,
            "suggestedSlots": 1,
            "updatedAt": "2026-12-05T02:57:00Z",
        }
    }
    suggested = update_measurement(lane, **GHOSTWHEEL, machine_memory_gb=16.0, at="now")
    # (min(60.5, 50.23) - 8) // (16 + 2) = 2 (lushly-dev/afd#4716).
    assert suggested == 2
    measurement = lane["hostMeasurement"]
    assert measurement["mode"] == "machine"
    assert measurement["validations"] == 1
    assert measurement["peakMemoryGb"] == 16.0 + MACHINE_OVERHEAD_GB
    assert measurement["availableMemoryGb"] == 50.23


def test_a_slot_reading_after_machine_readings_starts_its_peak_over():
    lane: dict = {}
    update_measurement(lane, **GHOSTWHEEL, machine_memory_gb=16.0, available_memory_gb=50.0, at="a")
    update_measurement(lane, **GHOSTWHEEL, machine_memory_gb=16.0, at="b")
    assert lane["hostMeasurement"]["validations"] == 2
    suggested = update_measurement(
        lane, **GHOSTWHEEL, peak_memory_gb=13.0, available_memory_gb=50.0, at="c"
    )
    measurement = lane["hostMeasurement"]
    assert (measurement["mode"], measurement["validations"]) == ("slot", 1)
    assert measurement["peakMemoryGb"] == 13.0
    assert "machineMemoryGb" not in measurement and "overheadGb" not in measurement
    assert suggested == 3


def test_slot_readings_still_ratchet_their_peak_up():
    lane: dict = {}
    update_measurement(lane, **GHOSTWHEEL, peak_memory_gb=14.0, available_memory_gb=50.0, at="a")
    update_measurement(lane, **GHOSTWHEEL, peak_memory_gb=9.0, available_memory_gb=50.0, at="b")
    assert lane["hostMeasurement"]["peakMemoryGb"] == 14.0
    assert lane["hostMeasurement"]["validations"] == 2


@pytest.mark.parametrize(
    ("limit", "available", "expected"),
    [
        (16.0, 50.23, 2),  # ghostwheel today
        (16.0, 30.0, 1),  # little free: host.minFreeGb still comes off first
        (8.0, 50.23, 3),  # a small size is floored at 12 GB per slot
    ],
)
def test_machine_slots_keep_min_free_and_the_slot_floor(limit, available, expected):
    lane: dict = {}
    suggested = update_measurement(
        lane, **GHOSTWHEEL, machine_memory_gb=limit, available_memory_gb=available, at="a"
    )
    assert suggested == expected


# Machine slots budgeted from the measured host drop (lushly-dev/afd#4761): ghostwheel's reading
# on 2026-12-09, with host.minFreeGb 12 and 42.15 GB free when the run started.
GHOSTWHEEL_NOW = {"cores": 24, "memory_gb": 60.5, "min_free_gb": 12.0}


def test_a_machine_slot_without_a_drop_reading_falls_back_to_limit_plus_overhead():
    lane: dict = {}
    suggested = update_measurement(
        lane, **GHOSTWHEEL_NOW, machine_memory_gb=16.0, available_memory_gb=42.15, at="a"
    )
    # (42.15 - 12) // 18 = 1: the budget #4716 left in force.
    assert suggested == 1
    measurement = lane["hostMeasurement"]
    assert measurement["peakMemoryGb"] == 16.0 + MACHINE_OVERHEAD_GB
    assert "hostMemoryDropGb" not in measurement


def test_one_drop_reading_budgets_a_machine_slot_from_it_with_a_margin():
    lane: dict = {}
    suggested = update_measurement(
        lane,
        **GHOSTWHEEL_NOW,
        machine_memory_gb=16.0,
        available_memory_gb=42.15,
        host_drop_gb=11.19,
        at="a",
    )
    # 11.19 * 1.25 = 13.99 per slot: (42.15 - 12) // 13.99 = 2.
    assert suggested == 2
    measurement = lane["hostMeasurement"]
    assert measurement["peakMemoryGb"] == round(11.19 * MACHINE_DROP_MARGIN, 2) == 13.99
    assert measurement["hostMemoryDropGb"] == 11.19
    assert (measurement["machineMemoryGb"], measurement["overheadGb"]) == (16.0, 2.0)


def test_a_zero_drop_is_no_reading():
    lane: dict = {}
    suggested = update_measurement(
        lane,
        **GHOSTWHEEL_NOW,
        machine_memory_gb=16.0,
        available_memory_gb=42.15,
        host_drop_gb=0.0,
        at="a",
    )
    assert (lane["hostMeasurement"]["peakMemoryGb"], suggested) == (18.0, 1)
    assert "hostMemoryDropGb" not in lane["hostMeasurement"]


def test_an_unrounded_limit_keeps_its_drop():
    lane: dict = {}
    reading = {"available_memory_gb": 42.15}
    update_measurement(
        lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=16.004, host_drop_gb=11.19, at="a"
    )
    update_measurement(lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=16.004, at="b")
    assert lane["hostMeasurement"]["hostMemoryDropGb"] == 11.19


def test_a_drop_reading_above_the_limit_plus_overhead_is_not_used():
    lane: dict = {}
    # Something else on the host took memory while the machine ran: the drop overstates it.
    suggested = update_measurement(
        lane,
        **GHOSTWHEEL_NOW,
        machine_memory_gb=16.0,
        available_memory_gb=42.15,
        host_drop_gb=30.23,
        at="a",
    )
    assert suggested == 1
    measurement = lane["hostMeasurement"]
    assert measurement["peakMemoryGb"] == 18.0
    assert "hostMemoryDropGb" not in measurement and "hostMemoryDrops" not in measurement


def test_the_drop_ratchets_up_and_survives_runs_without_a_reading():
    lane: dict = {}
    reading = {"machine_memory_gb": 16.0, "available_memory_gb": 42.15}
    update_measurement(lane, **GHOSTWHEEL_NOW, **reading, host_drop_gb=11.19, at="a")
    # A lower drop does not lower the budget, and an overlapping run (no drop) keeps it.
    update_measurement(lane, **GHOSTWHEEL_NOW, **reading, host_drop_gb=6.0, at="b")
    update_measurement(lane, **GHOSTWHEEL_NOW, machine_memory_gb=16.0, at="c")
    assert lane["hostMeasurement"]["hostMemoryDropGb"] == 11.19
    assert lane["hostMeasurement"]["peakMemoryGb"] == 13.99
    # A higher one raises it.
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **reading, host_drop_gb=13.0, at="d")
    assert lane["hostMeasurement"]["hostMemoryDropGb"] == 13.0
    assert lane["hostMeasurement"]["peakMemoryGb"] == 16.25
    assert (lane["hostMeasurement"]["validations"], suggested) == (4, 1)
    assert lane["hostMeasurement"]["hostMemoryDrops"] == [11.19, 6.0, 13.0]


def test_a_lower_limit_still_caps_a_machine_slot_below_its_drop_budget():
    lane: dict = {}
    reading = {"available_memory_gb": 42.15}
    update_measurement(
        lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=16.0, host_drop_gb=11.19, at="a"
    )
    # The limit is configuration: an 8 GB size budgets 10 GB, floored at 12 GB per slot.
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=8.0, at="b")
    assert lane["hostMeasurement"]["peakMemoryGb"] == 10.0
    assert suggested == 2


def test_a_raised_limit_starts_the_drop_over():
    lane: dict = {}
    reading = {"available_memory_gb": 42.15}
    update_measurement(
        lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=16.0, host_drop_gb=11.19, at="a"
    )
    # A 24 GB size may take far more than a 16 GB machine did: back to limit + overhead.
    update_measurement(lane, **GHOSTWHEEL_NOW, **reading, machine_memory_gb=24.0, at="b")
    assert "hostMemoryDropGb" not in lane["hostMeasurement"]
    assert lane["hostMeasurement"]["peakMemoryGb"] == 26.0


def test_a_slot_mode_reading_drops_the_machine_drop():
    lane: dict = {}
    update_measurement(
        lane,
        **GHOSTWHEEL_NOW,
        machine_memory_gb=16.0,
        available_memory_gb=42.15,
        host_drop_gb=11.19,
        at="a",
    )
    update_measurement(
        lane, **GHOSTWHEEL_NOW, peak_memory_gb=13.0, available_memory_gb=42.15, at="b"
    )
    assert "hostMemoryDropGb" not in lane["hostMeasurement"]
    # And a machine reading after it starts its drop over.
    update_measurement(lane, **GHOSTWHEEL_NOW, machine_memory_gb=16.0, at="c")
    assert lane["hostMeasurement"]["peakMemoryGb"] == 18.0


# A drop that counted other work on the host (lushly-dev/afd#4804): #4359's run on 2026-12-09 read
# 18.56 GB on a 16 GB machine while Lushly's merge-queue finals ran beside it.
SOLO = {"machine_memory_gb": 16.0, "available_memory_gb": 52.0}


def test_an_over_limit_reading_is_discarded_and_the_solo_budget_stands():
    lane: dict = {}
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at="a")
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=18.56, at="b")
    measurement = lane["hostMeasurement"]
    # 6.48 * 1.25 = 8.1, floored at 12: (52 - 12) // 12 = 3, as before 4359's run.
    assert (measurement["hostMemoryDropGb"], measurement["hostMemoryDrops"]) == (6.48, [6.48])
    assert (measurement["peakMemoryGb"], suggested) == (8.1, 3)


def test_a_reading_at_the_limit_plus_overhead_is_still_used():
    lane: dict = {}
    # The machine alone may take its limit and the overhead allowance: that much is believed.
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=18.0, at="a")
    assert lane["hostMeasurement"]["hostMemoryDropGb"] == 18.0
    assert lane["hostMeasurement"]["peakMemoryGb"] == 18.0


def test_a_kept_over_limit_reading_drops_out_on_the_next_measurement():
    # ghostwheel's stored measurement after 4359, from before the window was kept.
    lane: dict = {
        "hostMeasurement": {
            "mode": "machine",
            "validations": 4,
            "peakMemoryGb": 18.0,
            "machineMemoryGb": 16.0,
            "overheadGb": 2.0,
            "hostMemoryDropGb": 18.56,
            "availableMemoryGb": 52.0,
            "suggestedSlots": 2,
            "updatedAt": "a",
        }
    }
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at="b")
    assert lane["hostMeasurement"]["hostMemoryDrops"] == [6.48]
    assert suggested == 3
    # A run that overlapped other work (no drop of its own) clears it too, keeping the budget.
    lane["hostMeasurement"].pop("hostMemoryDrops")
    lane["hostMeasurement"]["hostMemoryDropGb"] = 18.56
    update_measurement(lane, **GHOSTWHEEL_NOW, machine_memory_gb=16.0, at="c")
    assert "hostMemoryDropGb" not in lane["hostMeasurement"]
    assert lane["hostMeasurement"]["peakMemoryGb"] == 18.0


def test_a_kept_single_drop_from_before_the_window_seeds_it():
    lane: dict = {
        "hostMeasurement": {
            "mode": "machine",
            "machineMemoryGb": 16.0,
            "hostMemoryDropGb": 11.19,
            "availableMemoryGb": 52.0,
        }
    }
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at="a")
    assert lane["hostMeasurement"]["hostMemoryDrops"] == [11.19, 6.48]
    assert lane["hostMeasurement"]["peakMemoryGb"] == 13.99


def test_the_highest_drop_decays_back_to_the_solo_drop_after_the_window():
    lane: dict = {}
    # A high reading the contention tests did not catch (under the limit plus overhead)...
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=14.4, at="a")
    assert (lane["hostMeasurement"]["peakMemoryGb"], lane["hostMeasurement"]["suggestedSlots"]) == (
        18.0,
        2,
    )
    # ...holds while it is among the latest readings, so a real high drop is never undercut...
    for i in range(MACHINE_DROP_WINDOW - 1):
        update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at=f"b{i}")
        assert lane["hostMeasurement"]["hostMemoryDropGb"] == 14.4
    # ...and runs without a reading of their own do not age it out.
    update_measurement(lane, **GHOSTWHEEL_NOW, machine_memory_gb=16.0, at="c")
    assert lane["hostMeasurement"]["hostMemoryDropGb"] == 14.4
    # The next solo reading pushes it out: the budget is back on the solo drop.
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at="d")
    measurement = lane["hostMeasurement"]
    assert measurement["hostMemoryDrops"] == [6.48] * MACHINE_DROP_WINDOW
    assert (measurement["hostMemoryDropGb"], measurement["peakMemoryGb"], suggested) == (
        6.48,
        8.1,
        3,
    )


def test_a_genuine_solo_increase_raises_the_budget_at_once():
    lane: dict = {}
    for i in range(MACHINE_DROP_WINDOW):
        update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.48, at=f"a{i}")
    assert lane["hostMeasurement"]["suggestedSlots"] == 3
    # A heavier branch takes 11.19 GB alone: the budget rises on that one reading.
    suggested = update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=11.19, at="b")
    measurement = lane["hostMeasurement"]
    assert (measurement["hostMemoryDropGb"], measurement["peakMemoryGb"]) == (11.19, 13.99)
    assert suggested == 2  # (52 - 12) // 13.99
    assert len(measurement["hostMemoryDrops"]) == MACHINE_DROP_WINDOW


def test_a_lowered_limit_drops_kept_readings_above_its_own_allowance():
    lane: dict = {}
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=14.0, at="a")
    update_measurement(lane, **GHOSTWHEEL_NOW, **SOLO, host_drop_gb=6.0, at="b")
    # An 8 GB machine cannot take 14 GB from the host: only the 6 GB reading carries over.
    update_measurement(lane, **GHOSTWHEEL_NOW, machine_memory_gb=8.0, at="c")
    assert lane["hostMeasurement"]["hostMemoryDrops"] == [6.0]
