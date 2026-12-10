"""A rerun on a moved main that carries steps from the attempt's last full pass (#4789).

The lane keeps that pass as the entry's anchor when it requeues the branch for a moved main, runs
the adapter's ``revalidate`` command with the anchor's head and the files the new head differs
in, and hands the anchor's verify record to the push's verify-record check as ``--prior``.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from test_lane_machine import FakeLoamOsHost, _advance_clock, _machine_factory

from botcore_factory.adapter import FactoryConfig
from botcore_factory.lane import step
from botcore_factory.lane_advance import ANCHOR_MAX_MINUTES, MAIN_CHANGES_LIMIT
from botcore_factory.world import HostCallResult

#: A Loam OS run-start step's argument limit (endpoints/loam-os/schemas/run-start.input.json).
MAX_STEP_ARGS = 256
REVALIDATE = ["pnpm", "verify", "--carry-from", "{carry_from}", "--moved", "{moved}"]
BRANCH = "feat/export-csv"
FIRST = "b2c3d4e+main-0"
SECOND = "b2c3d4e+main-1"


class Recording:
    """The world's processes, keeping each verify-record check's arguments."""

    def __init__(self, inner: Any, checks: list[list[str]]) -> None:
        self.inner = inner
        self.checks = checks

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    def run(self, args: Any, *rest: Any, **kwargs: Any) -> Any:
        if kwargs.get("label") == "verify-record-check":
            self.checks.append(list(args))
        return self.inner.run(args, *rest, **kwargs)


def _step(run, host, checks: list[list[str]], *, advance: int = 0, **overrides) -> list[str]:
    if advance:
        _advance_clock(run, advance)
    factory = _machine_factory(run, host, **{"revalidate_command": REVALIDATE, **overrides})
    world = factory.world
    factory.world = dataclasses.replace(world, processes=Recording(world.processes, checks))
    return step(factory)


def _entry(run) -> dict[str, Any]:
    return next(e for e in run.state()["queue"] if e["branch"] == BRANCH)


def _validate_steps(host: FakeLoamOsHost) -> list[dict[str, Any]]:
    starts = [call for name, call in host.calls if name == "run-start"]
    return [next(s for s in start["steps"] if s["label"] == "validate") for start in starts]


def _validate_args(host: FakeLoamOsHost) -> list[list[str]]:
    return [step["args"] for step in _validate_steps(host)]


def _mark_partial(host: FakeLoamOsHost, run_id: str) -> None:
    """Make ``run_id``'s verify record the schema 2 record of a rerun that carried steps."""
    output = host.runs[run_id]["outputs"][0]
    path = Path(output["location"]["path"])
    record = json.loads(path.read_text(encoding="utf-8"))
    record.update(
        schema=2, priorHead=FIRST, moved=["a.ts"], carried=[{"name": "x", "workflow": "x.yml"}]
    )
    path.write_text(json.dumps(record), encoding="utf-8")
    output["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()


def _moved_twice(run, host, checks, *, moved: list[str], **overrides) -> None:
    """Validate the branch, let main move under its pass, and start its rerun."""
    _step(run, host, checks, **overrides)
    run.change_world(
        main={"head": "main-1", "changes": {SECOND: moved}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    _step(run, host, checks, advance=15, **overrides)


def test_a_main_moved_rerun_carries_from_the_full_pass_and_binds_it_at_the_push(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _moved_twice(run, host, checks, moved=["endpoints/loam/a.ts", "shared.ts"])
    entry = _entry(run)
    assert (
        entry["anchor"]["head"] == FIRST
        and entry["anchor"]["base"] == "main-0"
        and entry["anchor"]["run"] == "run-1"
    )
    assert entry["carryFrom"] == FIRST and entry["carryRun"] == "run-1"
    assert _validate_args(host) == [
        ["pnpm", "verify"],
        ["pnpm", "verify", "--carry-from", FIRST, "--moved", "endpoints/loam/a.ts", "shared.ts"],
    ]
    assert _validate_steps(host)[0].get("env") is None
    assert _validate_steps(host)[1].get("env") == {"BOTCORE_CARRY_BASE": "main-0"}
    started = [r for r in run.store.read_records() if r["kind"] == "validation-started"][-1]
    assert started["carryFrom"] == FIRST and started["moved"] == 2

    _step(run, host, checks, advance=15)
    prior = str(tmp_path / "run-1-verify-record.json")
    # Main moved before the first push, so this push's check is the only one, bound to run-1.
    assert len(checks) == 1 and checks[0][-4:] == ["--prior", prior, "--prior-head", FIRST]
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"][-1]
    assert validated["command"] == ["pnpm", "verify", "--carry-from", FIRST, "--moved"]
    summary = run.world_data()["verifications"][SECOND]["summary"]
    assert f"full validation passed on {FIRST}" in summary
    assert "verify-record check read: accepted" in summary


def test_a_second_move_after_a_partial_pass_still_carries_from_the_full_one(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _moved_twice(run, host, checks, moved=["a.ts"])
    _mark_partial(host, "run-2")
    run.change_world(
        main={"head": "main-2", "changes": {"b2c3d4e+main-2": ["a.ts", "b.ts"]}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    _step(run, host, checks, advance=15)
    entry = _entry(run)
    assert entry["anchor"]["run"] == "run-1"
    assert entry["carryFrom"] == FIRST and entry["machineRun"] == "run-3"
    assert _validate_args(host)[-1][-3:] == ["--moved", "a.ts", "b.ts"]


def test_anchor_keeps_validated_base_after_disjoint_base_advance(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    adapter = {"units": ["units"], "shared_paths": ["shared.ts"]}
    _step(run, host, checks, **adapter)
    # First move is disjoint while validating: advances to main-1 (validatedBase stays main-0)
    # and opens the PR with a pending check.
    run.change_world(
        main={"head": "main-1", "changes": {"main-1": ["packages/b/y.ts"]}},
        units={"packages/b/": ["package:b"]},
        outcomes={"checks": {BRANCH: "pending"}},
    )
    _step(run, host, checks, advance=15, **adapter)
    entry = _entry(run)
    assert entry["state"] == "merging"
    assert entry["validatedBase"] == "main-0" and entry["base"] == "main-1"

    # Second move touches a shared input before merge: anchor keeps main-0, not main-1.
    run.change_world(
        main={
            "head": "main-2",
            "changes": {"main-2": ["shared.ts"], "b2c3d4e+main-2": ["shared.ts"]},
        },
        outcomes={"baseChanged": ["shared.ts"], "checks": {BRANCH: "success"}},
    )
    _step(run, host, checks, advance=15, **adapter)
    entry = _entry(run)
    assert entry["anchor"]["base"] == "main-0"
    assert _validate_steps(host)[-1].get("env") == {"BOTCORE_CARRY_BASE": "main-0"}


def test_a_rerun_that_carried_nothing_is_the_next_anchor(make_run, tmp_path: Path):
    # Its verify record is schema 1 (a moved lockfile ran everything), so later moves carry
    # from it rather than from the older pass the lockfile came after.
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _moved_twice(run, host, checks, moved=["pnpm-lock.yaml"])
    run.change_world(
        main={"head": "main-2", "changes": {"b2c3d4e+main-2": ["a.ts"]}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    _step(run, host, checks, advance=15)
    entry = _entry(run)
    assert (
        entry["anchor"]["run"] == "run-2"
        and entry["anchor"]["head"] == SECOND
        and entry["anchor"]["base"] == "main-1"
    )
    assert _validate_args(host)[-1][-4:] == ["--carry-from", SECOND, "--moved", "a.ts"]
    assert _validate_steps(host)[-1].get("env") == {"BOTCORE_CARRY_BASE": "main-1"}


def test_without_revalidate_a_rerun_is_the_full_validation(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _moved_twice(run, host, checks, moved=["a.ts"], revalidate_command=None)
    entry = _entry(run)
    assert "anchor" not in entry and "carryFrom" not in entry
    assert _validate_args(host) == [["pnpm", "verify"], ["pnpm", "verify"]]


@pytest.mark.parametrize("why", ["old", "requeued-head", "too-many", "too-many-args"])
def test_a_stale_foreign_or_wide_anchor_validates_in_full(make_run, tmp_path: Path, why: str):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _step(run, host, checks)
    moved = {
        "too-many": [f"f{n}.ts" for n in range(MAIN_CHANGES_LIMIT + 1)],
        # Within MAIN_CHANGES_LIMIT, but more arguments than a Loam OS step takes.
        "too-many-args": [f"f{n}.ts" for n in range(MAX_STEP_ARGS)],
    }.get(why, ["a.ts"])
    run.change_world(
        main={"head": "main-1", "changes": {SECOND: moved}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    _advance_clock(run, 15)
    factory = _machine_factory(run, host, revalidate_command=REVALIDATE)
    # The step that requeues also starts the rerun, so the anchor is changed by stopping the
    # host from starting it, then aged or re-pointed, then started.
    host.start_queue.append(
        HostCallResult(success=False, error_code="HOST_FULL", error_message="busy")
    )
    step(factory)
    assert "anchor" in _entry(run)
    if why == "old":
        _advance_clock(run, (ANCHOR_MAX_MINUTES + 1) * 60)
    with run.store.update("test") as state:
        entry = next(e for e in state["queue"] if e["branch"] == BRANCH)
        entry.pop("machineHoldSince", None)  # The host came back: no hold timed out.
        if why == "requeued-head":
            entry["anchor"]["queuedHead"] = "other"
    _step(run, host, checks, advance=60)
    assert _validate_args(host)[-1] == ["pnpm", "verify"]
    assert "carryFrom" not in _entry(run)


@pytest.mark.parametrize(
    "refusal", ["check", "checker-error", "prior-missing", "prior-not-passed", "prior-other-head"]
)
def test_a_carry_that_does_not_stand_drops_the_anchor_and_validates_in_full(
    make_run, tmp_path: Path, refusal: str
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _moved_twice(run, host, checks, moved=["a.ts"])
    if refusal == "check":
        run.change_world(outcomes={"verifyRecord": "refuse: a.ts reaches rust.yml"})
    elif refusal == "checker-error":
        run.change_world(outcomes={"verifyRecord": "fail: unknown argument: --prior"})
    elif refusal == "prior-missing":
        host.runs.pop("run-1")
    elif refusal == "prior-not-passed":
        host.runs["run-1"]["state"] = "failed"
    else:
        host.runs["run-1"]["head"] = "elsewhere"
    actions = _step(run, host, checks, advance=15)
    assert any(f"rerun {BRANCH} (verify-mismatch)" in a for a in actions), actions
    rerun = [r for r in run.store.read_records() if r["kind"] == "rerun"][-1]
    assert rerun["reason"] == "verify-mismatch"
    assert rerun["detail"].startswith("carried steps")
    entry = _entry(run)
    assert "anchor" not in entry
    assert not any(e.get("kind") == "ejected" for e in run.store.read_records())
    if refusal not in ("check", "checker-error"):
        assert checks == []  # The anchor did not stand, so no check ran.
    assert _validate_args(host)[-1] == ["pnpm", "verify"]


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"validate_in": "slot"}, "needs validate_in = 'machine'"),
        ({"revalidate": ["pnpm", "verify", "--moved", "{moved}"]}, "{carry_from} once"),
        ({"revalidate": ["pnpm", "verify", "{carry_from}", "{moved}", "x"]}, "end with {moved}"),
        (
            {"revalidate": ["pnpm", "{moved}", "{carry_from}", "{moved}"]},
            "only as its last argument",
        ),
    ],
)
def test_revalidate_needs_a_machine_and_its_two_placeholders(overrides, message):
    config: dict[str, Any] = {
        "validate": ["pnpm", "verify"],
        "validate_in": "machine",
        "revalidate": REVALIDATE,
        **overrides,
    }
    with pytest.raises(ValueError, match=message.replace("{", r"\{").replace("}", r"\}")):
        FactoryConfig.model_validate(config)
    accepted = FactoryConfig.model_validate(
        {"validate": ["pnpm", "verify"], "validate_in": "machine", "revalidate": REVALIDATE}
    )
    assert accepted.revalidate_command == REVALIDATE


def test_a_move_after_the_push_carries_from_the_pass_that_was_pushed(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    checks: list[list[str]] = []
    _step(run, host, checks)
    actions = _step(run, host, checks, advance=15)
    assert any(f"opened PR 600 for {BRANCH}" in a for a in actions)
    assert checks and "--prior" not in checks[0]
    run.change_world(
        main={"head": "main-1", "changes": {SECOND: ["a.ts"]}},
        outcomes={"baseChanged": ["shared.ts"]},
    )
    _step(run, host, checks, advance=15)
    entry = _entry(run)
    assert entry["anchor"]["run"] == "run-1" and entry["carryFrom"] == FIRST
    assert _validate_args(host)[-1][-4:] == ["--carry-from", FIRST, "--moved", "a.ts"]


def test_a_carried_rerun_adds_no_drop_to_the_slot_budget(make_run, tmp_path: Path):
    run = make_run("running", host={"freeMemoryGb": 50.0})
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    checks: list[list[str]] = []
    _step(run, host, checks)
    # The full run takes 10 GB from the host.
    run.change_world(host={"freeMemoryGb": 40.0})
    _moved_twice(run, host, checks, moved=["a.ts"])
    assert _entry(run)["carryFrom"] == FIRST
    # The rerun runs only what main's changes reach and takes 4 GB: it must not age the full
    # run's drop out of the window (lushly-dev/afd#4804).
    run.change_world(host={"freeMemoryGb": 36.0})
    _step(run, host, checks, advance=15)
    validated = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert [v.get("hostMemoryDropGb") for v in validated] == [10.0, 4.0]
    assert run.state()["lane"]["hostMeasurement"]["hostMemoryDrops"] == [10.0]
