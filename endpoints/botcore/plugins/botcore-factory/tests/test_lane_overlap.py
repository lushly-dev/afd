"""Overlapping main-moved refreshes and merging past a validating front (lushly-dev/afd#4817).

Validated entries behind the front refresh against a moved main as soon as a slot is free rather
than waiting serially behind queue[0], and a validated, up-to-date entry may merge ahead of a front
entry that is still queued, validating or waiting to refresh. Merging remains serial, every pass is
checked against the base before push and before merge, and neither the front nor first-time
validations can be starved.
"""

from __future__ import annotations

import dataclasses
from pathlib import Path
from typing import Any

from test_lane import entry_of, kinds, prs, queue, reviewed, run_steps
from test_lane_carry import REVALIDATE, _step, _validate_args
from test_lane_machine import FakeLoamOsHost

from botcore_factory import cells
from botcore_factory.lane import step
from botcore_factory.lane_process import resume
from botcore_factory.world import WorldError

ADAPTER: dict[str, Any] = {
    "units": ["units"],
    "shared_paths": ["pnpm-lock.yaml", ".nvmrc"],
    "revalidate_paths": ["pnpm-lock.yaml"],
}
UNITS: dict[str, list[str]] = {
    "packages/a/": ["package:a"],
    "packages/b/": ["package:b"],
    "packages/c/": ["package:c"],
    "docs/": [],
}
FRONT = "feat/export-csv"
SECOND = "fix/retry-backoff"
THIRD = "fix/parser-empty-input"


def _add_third(run, branch: str = THIRD, head: str = "a1b2c3d", wt: str = "wt/parser") -> None:
    with run.store.update(f"add {branch}") as state:
        state["queue"].append({"branch": branch, "head": head})
        reviewed(run, state, branch, head, wt)


def _advance_clock(run, minutes: int) -> None:
    data = run.world_data()
    # Fixture clock starts at 2030-01-01T00:00:00Z; step timestamps are ISO UTC.
    from datetime import timedelta

    from botcore_factory.claims import format_time, parse_time

    now = parse_time(data.get("now") or "2030-01-01T00:00:00Z")
    run.change_world(now=format_time(now + timedelta(minutes=minutes)))


def test_validated_entry_behind_validating_front_refreshes_in_its_own_slot(make_run):
    """While queue[0] is still validating in slot 1, a validated entry in slot 2 whose units main
    touched refreshes immediately in slot 2 so both validations overlap."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        outcomes={
            "validate": {FRONT: "running"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    # Step 1: both start validating in slots 1 and 2.
    run_steps(run, 1, **ADAPTER)
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validating")]
    # Main moves touching package:b while front is still validating; step 2 finishes second,
    # marks it mainMoved, and starts its refresh in slot 2 in the same step.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/other.ts"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"validated {SECOND}" in actions
    assert f"rerun {SECOND} (main-moved)" in actions
    assert f"validating {SECOND} in slot 2" in actions
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validating")]
    second = entry_of(run, SECOND)
    assert second["slot"] == "2"
    assert second["base"] == "main-1"
    assert second["baseReruns"] == 1
    assert prs(run) == {}


def test_two_validated_entries_refresh_in_parallel_while_front_is_merging(make_run):
    """While queue[0] holds the merge step, two waiting validated entries whose units were touched
    by an external move of main (and not by queue[0]) refresh concurrently in slots 1 and 2."""
    run = make_run("running")
    with run.store.update("two slots and third") as state:
        state["dials"]["lane.slots"] = 2
    _add_third(run)
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
                "a1b2c3d+main-0": ["packages/c/z.ts"],
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "changed": {
                FRONT: ["packages/a/x.ts"],
                SECOND: ["packages/b/y.ts"],
                THIRD: ["packages/c/z.ts"],
            },
        },
    )
    # Step 1: front & second validating. Step 2: front merging, second validated (slot 2),
    # third starts validating in slot 1. Step 3: third validated (slot 1).
    run_steps(run, 3, **ADAPTER)
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validated"), (THIRD, "validated")]
    assert {entry_of(run, SECOND)["slot"], entry_of(run, THIRD)["slot"]} == {"1", "2"}

    # External move on main touches package:b and package:c, not package:a (front's unit).
    _advance_clock(run, 2)
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/b2.ts", "packages/c/c2.ts"]}},
        outcomes={"validate": {SECOND: "running", THIRD: "running"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" in actions
    assert f"rerun {THIRD} (main-moved)" in actions
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validating"), (THIRD, "validating")]
    assert entry_of(run, SECOND)["base"] == "main-1"
    assert entry_of(run, THIRD)["base"] == "main-1"
    assert entry_of(run, SECOND)["baseReruns"] == 1
    assert entry_of(run, THIRD)["baseReruns"] == 1


def test_waiting_entry_skips_wasted_refresh_for_merging_overlap_and_refreshes_on_eject(make_run):
    """When the merging entry's own changes reach a waiting entry, refreshing now would be wasted,
    so note_moved skips it without poisoning baseSeen; if the merging entry is then ejected, the
    waiting entry refreshes immediately on the same moved main."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/a/y.ts"],
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/a/y.ts"]},
        },
    )
    run_steps(run, 2, **ADAPTER)
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validated")]

    # Main moves touching package:a while front (which also touches package:a) is merging.
    _advance_clock(run, 2)
    run.change_world(main={"head": "main-1", "changes": {"main-1": ["packages/a/ext.ts"]}})
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" not in actions
    second = entry_of(run, SECOND)
    assert second["state"] == "validated"
    assert not second.get("mainMoved")
    assert second.get("baseSeen") != "main-1"

    # Now front fails CI and is ejected; main is still main-1. Second must refresh next step.
    run.change_world(
        outcomes={"checks": {FRONT: "failure"}, "validate": {SECOND: "running"}},
    )
    run_steps(run, 1, **ADAPTER)  # Front ejected.
    actions = run_steps(run, 1, **ADAPTER)  # Second checked on main-1 and refreshed.
    assert f"rerun {SECOND} (main-moved)" in actions
    assert entry_of(run, SECOND)["state"] == "validating"
    assert entry_of(run, SECOND)["base"] == "main-1"


def test_main_moved_entry_keeps_validated_pass_until_a_slot_is_free(make_run):
    """A validated entry behind a validating front whose base moved stays state='validated'
    (marked mainMoved, zero reruns recorded) while no slot is free, and refreshes once one opens."""
    run = make_run("running")
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    # Step 1: front validates. Step 2: front merging, second validates in slot 1.
    run_steps(run, 2, **ADAPTER)
    # Main moves touching package:a and package:b; front fails follow_base, takes slot 1 (parking
    # second into kept-*).
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/a/a2.ts", "packages/b/b2.ts"]}},
        outcomes={"checks": {FRONT: "success"}, "validate": {FRONT: "running"}},
    )
    run_steps(run, 1, **ADAPTER)
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validated")]
    assert "slot" not in entry_of(run, SECOND)

    # Next step: merge_next marks second mainMoved, but slot 1 is busy with front, so second keeps
    # its validated state and does not count a rerun yet.
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" not in actions
    second = entry_of(run, SECOND)
    assert second["state"] == "validated"
    assert second.get("mainMoved")
    assert second.get("baseReruns", 0) == 0

    # Once front finishes and pushes (freeing slot 1), second refreshes immediately.
    run.change_world(
        outcomes={"validate": {FRONT: "pass", SECOND: "running"}, "checks": {FRONT: "pending"}}
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" in actions
    assert entry_of(run, SECOND)["state"] == "validating"
    assert entry_of(run, SECOND)["baseReruns"] == 1


def test_validated_entry_advances_and_merges_past_validating_front_recording_merged_past(make_run):
    """A validated entry behind a validating front advances past a disjoint move of main, merges
    ahead of the front, records mergedPast, and leaves the front validating undisturbed."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        outcomes={
            "validate": {FRONT: "running"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    run_steps(run, 1, **ADAPTER)  # Both start validating.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["docs/guide.md"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"advanced {SECOND} to main-1" in actions
    assert f"{SECOND} merges past {FRONT}" in actions
    assert queue(run) == [(SECOND, "merging"), (FRONT, "validating")]
    assert entry_of(run, SECOND)["mergedPast"] == [FRONT]
    # Next step: second lands; front is still validating in slot 1.
    actions = run_steps(run, 1, **ADAPTER)
    assert f"merged {SECOND} (PR 600)" in actions
    assert queue(run) == [(FRONT, "validating")]
    [merged] = [r for r in run.store.read_records() if r["kind"] == "merged"]
    assert merged["branch"] == SECOND
    assert merged["mergedPast"] == [FRONT]
    assert merged["advanced"] is True


def test_entry_that_merged_past_still_revalidates_if_main_moves_incompatibly_before_merge(make_run):
    """Guarantee 1: nothing merges without a pass valid for the base it lands on, even after
    merging past a validating front."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        outcomes={
            "validate": {FRONT: "running"},
            "checks": {SECOND: "pending"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    run_steps(run, 2, **ADAPTER)
    assert queue(run) == [(SECOND, "merging"), (FRONT, "validating")]

    # While second's check ran, main moved touching package:b.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/conflict.ts"]}},
        outcomes={"checks": {SECOND: "success"}, "validate": {FRONT: "running", SECOND: "running"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" in actions
    assert "merged" not in kinds(run)
    assert queue(run) == [(SECOND, "validating"), (FRONT, "validating")]
    assert entry_of(run, SECOND)["mergedPast"] == [FRONT]

    # Once second passes on main-1 and lands ahead of front, mergedPast is preserved on merged.
    run.change_world(outcomes={"validate": {FRONT: "running", SECOND: "pass"}})
    run_steps(run, 2, **ADAPTER)
    [merged] = [r for r in run.store.read_records() if r["kind"] == "merged"]
    assert merged["branch"] == SECOND
    assert merged["mergedPast"] == [FRONT]


def test_refresh_never_starts_duplicate_validation_or_merge(make_run):
    """Guarantee 2: an entry is never validated or merged twice at once across repeated steps."""
    run = make_run("running")
    with run.store.update("two slots and third") as state:
        state["dials"]["lane.slots"] = 2
    _add_third(run)
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
                "a1b2c3d+main-0": ["packages/c/z.ts"],
            }
        },
        outcomes={
            "validate": {FRONT: "running"},
            "checks": {SECOND: "pending"},
            "changed": {
                FRONT: ["packages/a/x.ts"],
                SECOND: ["packages/b/y.ts"],
                THIRD: ["packages/c/z.ts"],
            },
        },
    )
    # Step 1: front & second validate. Step 2: second merges past front, third validates in slot 2.
    # Step 3: third finishes validating; second is still merging.
    run_steps(run, 3, **ADAPTER)
    assert queue(run) == [(SECOND, "merging"), (FRONT, "validating"), (THIRD, "validated")]

    # External move on main triggers a refresh of third; running several more steps while third
    # is validating and second is merging never starts a second validation or second PR.
    _advance_clock(run, 2)
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/c/c2.ts"]}},
        outcomes={"validate": {FRONT: "running", THIRD: "running"}},
    )
    run_steps(run, 1, **ADAPTER)
    started_before = [
        r
        for r in run.store.read_records()
        if r["kind"] == "validation-started" and r["branch"] == THIRD
    ]
    assert len(started_before) == 2  # Initial + one refresh.
    _advance_clock(run, 2)
    run_steps(run, 2, **ADAPTER)
    started_after = [
        r
        for r in run.store.read_records()
        if r["kind"] == "validation-started" and r["branch"] == THIRD
    ]
    assert len(started_after) == 2
    assert list(prs(run)) == ["600"]


def test_restart_recovers_main_moved_entry_and_merge_past_in_progress(make_run):
    """Guarantee 3: restarting part-way keeps a merge-past entry at the head, requeues validating
    work behind it, and preserves mainMoved on a waiting validated entry until a slot frees."""
    run = make_run("running")
    with run.store.update("two slots and third") as state:
        state["dials"]["lane.slots"] = 2
    _add_third(run)
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
                "a1b2c3d+main-0": ["packages/c/z.ts"],
            }
        },
        outcomes={
            "validate": {FRONT: "running"},
            "checks": {SECOND: "pending"},
            "changed": {
                FRONT: ["packages/a/x.ts"],
                SECOND: ["packages/b/y.ts"],
                THIRD: ["packages/c/z.ts"],
            },
        },
    )
    run_steps(run, 3, **ADAPTER)
    assert queue(run) == [(SECOND, "merging"), (FRONT, "validating"), (THIRD, "validated")]
    # Mark third as mainMoved while lane.slots temporarily drops to 1 so it stays waiting.
    with run.store.update("one slot and mark third mainMoved") as state:
        state["dials"]["lane.slots"] = 1
        next(e for e in state["queue"] if e["branch"] == THIRD)["mainMoved"] = (
            "main's changes affect its units: package:c"
        )

    # Simulate restart via resume().
    resume_actions = resume(run.factory())
    assert f"rerun {FRONT} (restart)" in resume_actions
    assert queue(run) == [(SECOND, "merging"), (FRONT, "queued"), (THIRD, "validated")]
    assert entry_of(run, THIRD)["mainMoved"] == "main's changes affect its units: package:c"

    # After restart, second finishes merging, and with 2 slots restored both front and third run.
    with run.store.update("restore two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        outcomes={
            "checks": {SECOND: "success"},
            "validate": {FRONT: "running", THIRD: "running"},
        }
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"merged {SECOND} (PR 600)" in actions
    assert f"rerun {THIRD} (main-moved)" in actions
    assert queue(run) == [(FRONT, "validating"), (THIRD, "validating")]


def test_paused_and_stopping_lane_start_no_refreshes_and_drop_clears_main_moved(make_run):
    """Guarantee 4: pause, stopRequested, hold and drop keep their exact behavior."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    run_steps(run, 2, **ADAPTER)
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validated")]

    # Paused lane: main moves touching package:b, but nothing refreshes or merges.
    with run.store.update("pause") as state:
        state["lane"]["paused"] = True
    _advance_clock(run, 2)
    run.change_world(main={"head": "main-1", "changes": {"main-1": ["packages/b/b2.ts"]}})
    assert run_steps(run, 1, **ADAPTER) == []
    assert entry_of(run, SECOND)["state"] == "validated"
    assert not entry_of(run, SECOND).get("mainMoved")

    # Unpaused but stopRequested: still starts no refresh and does not run note_moved.
    with run.store.update("stopping") as state:
        state["lane"]["paused"] = False
        state["lane"]["stopRequested"] = "after-validation"
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" not in actions
    assert entry_of(run, SECOND)["state"] == "validated"
    assert not entry_of(run, SECOND).get("mainMoved")

    # Dropping a waiting entry marked mainMoved removes it cleanly.
    with run.store.update("mark mainMoved") as state:
        state["lane"]["stopRequested"] = None
        next(e for e in state["queue"] if e["branch"] == SECOND)["mainMoved"] = "moved"
    cells.drop(run.factory(), SECOND, "no longer needed")
    assert queue(run) == [(FRONT, "merging")]


def test_front_not_starved_revalidate_path_cannot_pass_after_max_base_reruns(make_run):
    """Guarantee 5a: once an entry ahead has reached lane.maxBaseReruns, a validated entry behind
    it that touches revalidate_paths cannot merge past it (and yields its slot to queued work
    behind it while keeping its pass), while a disjoint entry without revalidate_paths can pass."""
    run = make_run("running")
    with run.store.update("two slots, maxBaseReruns=1, third branch") as state:
        state["dials"]["lane.slots"] = 2
        state["dials"]["lane.maxBaseReruns"] = 1
    _add_third(run)
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "c3d4e5f+main-0": ["pnpm-lock.yaml"],
                "a1b2c3d+main-0": ["packages/c/z.ts"],
            }
        },
        outcomes={
            "validate": {FRONT: "running", THIRD: "running"},
            "changed": {
                FRONT: ["packages/a/x.ts"],
                SECOND: ["pnpm-lock.yaml"],
                THIRD: ["packages/c/z.ts"],
            },
        },
    )
    run_steps(run, 1, **ADAPTER)  # Front & second start validating.
    with run.store.update("front spent its reruns") as state:
        next(e for e in state["queue"] if e["branch"] == FRONT)["baseReruns"] = 1

    # Step 2: second finishes validating (touches pnpm-lock.yaml, a revalidate_path!).
    # Because front spent its reruns, would_strand blocks second from merging past front;
    # third (queued) borrows slot 2 from stranded second, which keeps its pass in kept-*.
    actions = run_steps(run, 1, **ADAPTER)
    assert f"{SECOND} merges past {FRONT}" not in actions
    assert f"released slot 2 from {SECOND}; its validation is kept" in actions
    assert f"validating {THIRD} in slot 2" in actions
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validated"), (THIRD, "validating")]
    assert prs(run) == {}

    # Step 3: third finishes validating (touches only packages/c/z.ts, NOT a revalidate_path).
    # Third CAN merge past front and second, because front's required check stands in for it.
    run.change_world(outcomes={"validate": {FRONT: "running", THIRD: "pass"}})
    actions = run_steps(run, 1, **ADAPTER)
    assert f"{THIRD} merges past {FRONT}, {SECOND}" in actions
    assert queue(run) == [(THIRD, "merging"), (FRONT, "validating"), (SECOND, "validated")]


def test_first_validations_not_starved_by_waiting_entry_past_max_base_reruns(make_run):
    """Guarantee 5b: a non-front waiting entry that already reached lane.maxBaseReruns yields
    slot priority (and its held slot, keeping its pass) to a queued first validation behind it,
    while the front entry itself is never demoted."""
    run = make_run("running")
    with run.store.update("two slots, maxBaseReruns=1, third branch") as state:
        state["dials"]["lane.slots"] = 2
        state["dials"]["lane.maxBaseReruns"] = 1
    _add_third(run)
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        outcomes={
            "validate": {FRONT: "running", THIRD: "running"},
            "changed": {
                FRONT: ["packages/a/x.ts"],
                SECOND: ["packages/b/y.ts"],
                THIRD: ["packages/c/z.ts"],
            },
        },
    )
    run_steps(run, 1, **ADAPTER)  # Front (slot 1) & second (slot 2) validating.
    with run.store.update("second already spent its reruns") as state:
        next(e for e in state["queue"] if e["branch"] == SECOND)["baseReruns"] = 1

    # Main moves on pnpm-lock.yaml (revalidate_path, so check_stands_in is False even at limit).
    # Second finishes validating, is marked mainMoved, and because it is not first and spent its
    # reruns, third (queued first validation) goes ahead of it and borrows slot 2.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["pnpm-lock.yaml"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass", THIRD: "running"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"released slot 2 from {SECOND}; its validation is kept" in actions
    assert f"validating {THIRD} in slot 2" in actions
    assert f"rerun {SECOND} (main-moved)" not in actions
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validated"), (THIRD, "validating")]
    assert entry_of(run, SECOND).get("mainMoved")


def test_waiting_refresh_in_machine_mode_reuses_warm_machine_and_carries_anchor(
    make_run, tmp_path: Path
):
    """In Loam OS machine mode, a validated entry refreshed behind a validating front reuses its
    warm machine and carries unreached steps from its full pass via revalidate_command."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []

    # Step 1: both front (slot 1) and second (slot 2) start validating in Loam OS machines.
    _step(run, host, checks)
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validating")]
    front_run = entry_of(run, FRONT)["machineRun"]
    second_machine = entry_of(run, SECOND)["machineId"]
    # Keep front's machine run in progress while second's finishes.
    host.runs[front_run]["status"] = "running"

    # Main moves while front is still running; step 2 finishes second, marks it mainMoved,
    # and starts its carried rerun on the SAME warm machine.
    run.change_world(
        main={"head": "main-1", "changes": {"c3d4e5f+main-1": ["packages/b/y.ts"]}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    actions = _step(run, host, checks, advance=15)
    assert f"rerun {SECOND} (main-moved)" in actions
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validating")]
    second = entry_of(run, SECOND)
    assert second["machineId"] == second_machine
    assert second["carryFrom"] == "c3d4e5f+main-0"
    assert second["baseReruns"] == 1
    args = _validate_args(host)
    assert any(cmd[:4] == REVALIDATE[:3] + ["c3d4e5f+main-0"] for cmd in args)


def test_transient_main_read_error_in_note_moved_does_not_pause_lane(make_run):
    """A transient failure fetching main while checking waiting entries is logged and retried,
    never pausing the lane."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        outcomes={"checks": {FRONT: "pending"}},
    )
    run_steps(run, 2, **ADAPTER)
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validated")]

    _advance_clock(run, 2)
    factory = run.factory()
    factory.config = factory.config.model_copy(update=ADAPTER)
    real_git = factory.world.git

    class FlakyFetch:
        def __getattr__(self, name: str) -> Any:
            return getattr(real_git, name)

        def fetch_base(self, branch: str) -> str:
            raise WorldError("network hiccup")

    factory.world = dataclasses.replace(factory.world, git=FlakyFetch())
    actions = step(factory)
    assert any("could not read main for the waiting branches" in a for a in actions)
    assert run.state()["lane"]["paused"] is False


def test_already_marked_main_moved_skips_refresh_when_overlapping_entry_opens_pr(make_run):
    """When merge_next marks an entry mainMoved and opens an overlapping PR behind it in the same
    tick, start_validations does not launch a refresh that the active PR will invalidate."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/b/x.ts"],
                "c3d4e5f+main-1": ["packages/b/y.ts"],
            }
        },
        outcomes={
            "checks": {SECOND: "pending"},
            "validate": {FRONT: "pass", SECOND: "running"},
            "changed": {FRONT: ["packages/b/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    # Step 1: front validates on main-0; main moves to main-1 before second starts.
    with run.store.update("second stays queued until main moves") as state:
        second_entry = state["queue"].pop()
    run_steps(run, 1, **ADAPTER)  # Front validates in slot 1 on main-0.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/ext.ts"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass"}},
    )
    with run.store.update("front validated on main-0, second validated on main-1") as state:
        state["queue"][0].update(
            state="validated",
            slot="1",
            base="main-0",
            validatedHead="b2c3d4e+main-0",
            path="slots/1",
            changed=["packages/b/x.ts"],
        )
        second_entry.update(
            state="validated",
            slot="2",
            base="main-1",
            validatedHead="c3d4e5f+main-1",
            path="slots/2",
            changed=["packages/b/y.ts"],
        )
        state["queue"].append(second_entry)
    run.change_world(
        checkouts={
            "1": {"branch": FRONT, "head": "b2c3d4e+main-0"},
            "2": {"branch": SECOND, "head": "c3d4e5f+main-1"},
        }
    )

    actions = run_steps(run, 1, **ADAPTER)
    assert f"{SECOND} merges past {FRONT}" in actions
    assert f"rerun {FRONT} (main-moved)" not in actions
    assert queue(run) == [(SECOND, "merging"), (FRONT, "validated")]
    assert entry_of(run, FRONT).get("mainMoved")


def test_stranded_stale_entry_still_refreshes_in_its_free_slot(make_run):
    """would_strand blocks pushing a revalidate_paths entry past a rerun-spent front, but still
    checks staleness so a stale entry refreshes in its free slot instead of idling."""
    run = make_run("running")
    with run.store.update("two slots and maxBaseReruns=1") as state:
        state["dials"]["lane.slots"] = 2
        state["dials"]["lane.maxBaseReruns"] = 1
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["pnpm-lock.yaml"]}},
        outcomes={
            "validate": {FRONT: "running"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["pnpm-lock.yaml"]},
        },
    )
    run_steps(run, 1, **ADAPTER)  # Both validating in slots 1 and 2.
    with run.store.update("front spent its reruns") as state:
        next(e for e in state["queue"] if e["branch"] == FRONT)["baseReruns"] = 1

    # Main moves touching pnpm-lock.yaml; second finishes on main-0 while front is still running.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["pnpm-lock.yaml"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"{SECOND} merges past {FRONT}" not in actions
    assert f"rerun {SECOND} (main-moved)" in actions
    assert f"validating {SECOND} in slot 2" in actions
    assert queue(run) == [(FRONT, "validating"), (SECOND, "validating")]
    assert entry_of(run, SECOND)["base"] == "main-1"


def test_losing_host_lock_race_keeps_validated_pass_and_zero_reruns(make_run):
    """If another lane wins try_acquire after the preflight check passes, start_validations neither
    evicts a reserved slot nor discards the waiting entry's validated pass or increments
    baseReruns."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={"changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        outcomes={
            "validate": {FRONT: "running"},
            "changed": {FRONT: ["packages/a/x.ts"], SECOND: ["packages/b/y.ts"]},
        },
    )
    run_steps(run, 1, **ADAPTER)
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/ext.ts"]}},
        outcomes={"validate": {FRONT: "running", SECOND: "pass"}},
    )
    factory = run.factory()
    factory.config = factory.config.model_copy(update=ADAPTER)

    class RacingLock:
        def check_available(self, repo: str, pid: int, *, register_waiter: bool = False):
            return None  # Preflight sees lock free.

        def try_acquire(self, hold_id: str, repo: str, pid: int):
            return {"lane": "lushly-merge-lane", "repository": "lushly-dev/lushly"}

        def reconcile(self, repo: str, pid: int, active: list[str]) -> None:
            pass

        def withdraw_waiter(self, repo: str, pid: int) -> None:
            pass

        def release(self, hold_id: str, repo: str, pid: int) -> None:
            pass

    factory.world = dataclasses.replace(factory.world, validation_lock=RacingLock())
    actions = step(factory)
    assert any("waiting on host validation lock" in a for a in actions)
    assert f"rerun {SECOND} (main-moved)" not in actions
    second = entry_of(run, SECOND)
    assert second["state"] == "validated"
    assert second["slot"] == "2"
    assert second["validatedHead"] == "c3d4e5f+main-0"
    assert second.get("baseReruns", 0) == 0


def test_would_wait_for_merge_honors_main_changes_limit_and_post_refresh_limit(make_run):
    """would_wait_for_merge defers for a >MAIN_CHANGES_LIMIT merge (even disjoint), and does not
    defer when the refresh itself reaches lane.maxBaseReruns and the active PR touches no
    revalidate_paths."""
    from botcore_factory.lane_advance import MAIN_CHANGES_LIMIT

    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
    run.change_world(
        units=UNITS,
        main={
            "changes": {
                "b2c3d4e+main-0": ["packages/a/x.ts"],
                "c3d4e5f+main-0": ["packages/b/y.ts"],
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "changed": {
                FRONT: [f"packages/a/f{i}.ts" for i in range(MAIN_CHANGES_LIMIT + 1)],
                SECOND: ["packages/b/y.ts"],
            },
        },
    )
    run_steps(run, 2, **ADAPTER)
    assert queue(run) == [(FRONT, "merging"), (SECOND, "validated")]

    # Part 1: front touches 401 disjoint files (>MAIN_CHANGES_LIMIT), so second defers refresh.
    _advance_clock(run, 2)
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/ext.ts"]}},
        outcomes={"validate": {SECOND: "running"}},
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" not in actions
    assert entry_of(run, SECOND)["state"] == "validated"

    # Part 2: once second is 1 rerun away from lane.maxBaseReruns (baseReruns + 1 >= limit) and
    # front touches no revalidate_paths, second DOES refresh because check_stands_in will cover it.
    with run.store.update("maxBaseReruns=1") as state:
        state["dials"]["lane.maxBaseReruns"] = 1
    _advance_clock(run, 2)
    actions = run_steps(run, 1, **ADAPTER)
    assert f"rerun {SECOND} (main-moved)" in actions
    assert entry_of(run, SECOND)["state"] == "validating"
    assert entry_of(run, SECOND)["baseReruns"] == 1


def test_demoted_entry_still_borrows_slot_behind_it_when_queued_entry_cannot(make_run):
    """When a queued entry behind a validated entry cannot borrow a slot, start_validations
    continues to a demoted mainMoved entry ahead of that validated entry so the slot is used."""
    run = make_run("running")
    with run.store.update("two slots, maxBaseReruns=1, four entries") as state:
        state["dials"]["lane.slots"] = 2
        state["dials"]["lane.maxBaseReruns"] = 1
        state["queue"] = [
            {
                "branch": FRONT,
                "head": "b2c3d4e",
                "state": "merging",
                "pr": 600,
                "base": "main-0",
                "pushedHead": "b2c3d4e+main-0",
                "validatedHead": "b2c3d4e+main-0",
                "changed": ["packages/a/x.ts"],
            },
            {
                "branch": "fix/half-done",
                "head": "e5f6a7b",
                "state": "validating",
                "slot": "1",
                "run": "pid:1",
                "base": "main-0",
                "validatedHead": "e5f6a7b+main-0",
            },
            {
                "branch": SECOND,
                "head": "c3d4e5f",
                "state": "validated",
                "base": "main-0",
                "validatedHead": "c3d4e5f+main-0",
                "path": "slots/kept-second",
                "changed": ["packages/b/y.ts"],
                "baseReruns": 1,
                "mainMoved": "main changed a shared input: pnpm-lock.yaml",
            },
            {
                "branch": THIRD,
                "head": "a1b2c3d",
                "state": "validated",
                "slot": "2",
                "base": "main-1",
                "validatedHead": "a1b2c3d+main-1",
                "path": "slots/2",
                "changed": ["packages/c/z.ts"],
            },
            {"branch": "fix/unreviewed", "head": "f6a7b8c", "state": "queued"},
        ]
        reviewed(run, state, SECOND, "c3d4e5f", "wt/retry-backoff")
        reviewed(run, state, "fix/unreviewed", "f6a7b8c", "wt/unreviewed")
    run.change_world(
        units=UNITS,
        main={"head": "main-1", "changes": {"c3d4e5f+main-0": ["packages/b/y.ts"]}},
        prs={"600": {"branch": FRONT, "head": "b2c3d4e+main-0", "state": "OPEN"}},
        checkouts={"2": {"branch": THIRD, "head": "a1b2c3d+main-1"}},
        processes={
            "running": {
                "pid:1": {
                    "label": "validate",
                    "branch": "fix/half-done",
                    "steps": [{"label": "validate", "branch": "fix/half-done"}],
                }
            }
        },
        outcomes={
            "checks": {FRONT: "pending"},
            "validate": {"fix/half-done": "running", SECOND: "running"},
        },
    )
    actions = run_steps(run, 1, **ADAPTER)
    assert f"released slot 2 from {THIRD}; its validation is kept" in actions
    assert f"rerun {SECOND} (main-moved)" in actions
    assert entry_of(run, SECOND)["state"] == "validating"
    assert entry_of(run, SECOND)["slot"] == "2"
    assert entry_of(run, "fix/unreviewed")["state"] == "queued"


def test_deferred_main_moved_reuses_cached_merging_units_across_ticks(make_run):
    """While an already-marked mainMoved entry waits behind an overlapping merging PR, subsequent
    ticks reuse the cached units on both entries instead of running the units subprocess again."""
    run = make_run("running")
    with run.store.update("two slots") as state:
        state["dials"]["lane.slots"] = 2
        state["queue"] = [
            {
                "branch": SECOND,
                "head": "c3d4e5f",
                "state": "merging",
                "pr": 600,
                "base": "main-1",
                "pushedHead": "c3d4e5f+main-1",
                "validatedHead": "c3d4e5f+main-1",
                "changed": ["packages/b/y.ts"],
            },
            {
                "branch": FRONT,
                "head": "b2c3d4e",
                "state": "validated",
                "slot": "1",
                "base": "main-0",
                "validatedHead": "b2c3d4e+main-0",
                "path": "slots/1",
                "changed": ["packages/b/x.ts"],
                "mainMoved": "main's changes affect its units: package:b",
            },
        ]
    run.change_world(
        units=UNITS,
        main={
            "head": "main-1",
            "changes": {
                "b2c3d4e+main-0": ["packages/b/x.ts"],
                "c3d4e5f+main-1": ["packages/b/y.ts"],
            },
        },
        prs={"600": {"branch": SECOND, "head": "c3d4e5f+main-1", "state": "OPEN"}},
        outcomes={"checks": {SECOND: "pending"}},
    )
    # First tick computes and caches units on both entries.
    run_steps(run, 1, **ADAPTER)
    assert entry_of(run, SECOND)["units"] == ["package:b"]
    assert entry_of(run, FRONT)["units"] == ["package:b"]

    # Second tick must not spawn the units subprocess or prepare the units slot again.
    factory = run.factory()
    factory.config = factory.config.model_copy(update=ADAPTER)
    real_procs = factory.world.processes

    class NoUnitsProcess:
        def __getattr__(self, name: str) -> Any:
            return getattr(real_procs, name)

        def run(self, args: Any, *rest: Any, **kwargs: Any) -> Any:
            if kwargs.get("label") == "units":
                raise AssertionError("units subprocess should not re-run when cached")
            return real_procs.run(args, *rest, **kwargs)

    factory.world = dataclasses.replace(factory.world, processes=NoUnitsProcess())
    step(factory)
    assert entry_of(run, FRONT)["state"] == "validated"
