"""Recording failing test names from factory-lane validations in AFD's `verify-runs` record
(lushly-dev/afd#3487)."""

from __future__ import annotations

import json
import multiprocessing
import sys
import uuid
from pathlib import Path

import pytest
from test_lane import run_steps

from botcore_factory import job
from botcore_factory.lane import step as lane_step
from botcore_factory.real_system import OsProcesses
from botcore_factory.verify_runs import (
    MAX_NAME_LEN,
    MAX_STEPS,
    MAX_TESTS,
    RECORD_FILE,
    RUN_ID_ENV,
    STATE_ENV,
    append_failures_line,
    build_failures_line,
    failures_by_step,
    runs_file,
)
from botcore_factory.world import WorldError

BRANCH = "feat/export-csv"
CANARY = "CANARY-RAW-LOG-LINE-NEVER-RECORDED"

VERIFY_FAILURE_LOG = "\n".join(
    [
        "[verify] check (ci.yml): 2 packages affected",
        f"  {CANARY}",
        "packages/core test: FAIL src/parser.test.ts > parses empty input",
        "[verify] botcore.yml: pytest tests/ -q",
        f"  AssertionError: {CANARY}",
        "FAILED tests/test_gate.py::test_rejects_empty - AssertionError: boom",
        "[verify] rust.yml: cargo test",
        "  test result: ok. 10 passed; 0 failed",
        "[verify] summary",
        "  FAIL  12s  check (ci.yml)",
        "  FAIL  8s  botcore.yml: pytest tests/ -q",
        "  pass  5s  rust.yml: cargo test",
    ]
)

# Real `pnpm verify --retry-failed` shape (scripts/verify-runs.mjs + scripts/verify-steps.mjs):
# attempt 1 fails an extra test that disappears on retry; retry sections use plain `[verify] <step>`
# headers after `botcore-factory-retries:`.
RETRIED_VERIFY_LOG = "\n".join(
    [
        "[verify] loam.yml: pnpm test",
        "FAIL src/flaky.test.ts > passes on retry",
        "[verify] violet.yml: pnpm test",
        "FAIL src/first-only.test.ts > disappears on retry",
        "FAIL src/broken.test.ts > always fails",
        'botcore-factory-retries: {"steps": ["loam.yml: pnpm test", "violet.yml: pnpm test"]}',
        "[verify] loam.yml: pnpm test",
        "all tests passed",
        "[verify] violet.yml: pnpm test",
        "FAIL src/broken.test.ts > always fails",
        "[verify] summary",
        "  pass  10s  loam.yml: pnpm test",
        "  FAIL  9s  violet.yml: pnpm test",
        "[verify] retried once: loam.yml: pnpm test: failed, then passed on its one retry",
        "[verify] retried once: violet.yml: pnpm test: failed again on its one retry",
        'botcore-factory-flaky: {"step": "loam.yml: pnpm test"}',
    ]
)


def test_runs_file_respects_env_platform_lazy_home_and_rejects_bad_repo_names(
    tmp_path, monkeypatch
):
    def no_home() -> Path:
        raise RuntimeError("home directory unavailable")

    monkeypatch.setattr(Path, "home", staticmethod(no_home))
    # Explicit state env / XDG_STATE_HOME / LOCALAPPDATA must not call Path.home().
    custom = runs_file("Lushly-Dev/AFD", env={STATE_ENV: str(tmp_path)})
    assert custom == tmp_path / "afd" / "verify-runs" / "lushly-dev" / "afd" / RECORD_FILE
    assert runs_file("lushly-dev/afd", env={"XDG_STATE_HOME": "/xdg"}, platform="linux") == Path(
        "/xdg/afd/verify-runs/lushly-dev/afd/runs.jsonl"
    )
    assert runs_file(
        "lushly-dev/afd", env={"LOCALAPPDATA": "/win/local"}, platform="win32"
    ) == Path("/win/local/afd/verify-runs/lushly-dev/afd/runs.jsonl")

    # Empty XDG_STATE_HOME / LOCALAPPDATA fall back to home, matching verify-runs.mjs.
    posix = runs_file(
        "lushly-dev/afd",
        env={"XDG_STATE_HOME": ""},
        platform="linux",
        home=Path("fixture-home"),
    )
    assert posix == Path("fixture-home/.local/state/afd/verify-runs/lushly-dev/afd/runs.jsonl")

    win = runs_file(
        "lushly-dev/afd",
        env={"LOCALAPPDATA": ""},
        platform="win32",
        home=Path("/win/home"),
    )
    assert win == Path("/win/home/AppData/Local/afd/verify-runs/lushly-dev/afd/runs.jsonl")

    assert runs_file("not-a-repo") is None
    assert runs_file("a/b/c") is None
    assert runs_file("con/afd") is None
    assert runs_file("../escape/afd") is None


def test_failures_by_step_uses_core_matching_and_handles_real_retries():
    grouped = failures_by_step(VERIFY_FAILURE_LOG)
    assert grouped == {
        "check (ci.yml)": ("packages/core/src/parser.test.ts > parses empty input",),
        "botcore.yml: pytest tests/ -q": ("tests/test_gate.py::test_rejects_empty",),
    }
    assert CANARY not in json.dumps(grouped)

    # Matches botcore.failures.other_failures: bare space or colon without space does not open step.
    strict_log = "\n".join(
        [
            "[verify] test extra",
            "FAILED tests/test_wrong.py::test_nope",
            "[verify] test:nospace",
            "FAILED tests/test_wrong2.py::test_nope",
            "[verify] test: real header",
            "FAILED tests/test_ok.py::test_yes",
            "[verify] summary",
            "  FAIL  1s  test",
        ]
    )
    assert failures_by_step(strict_log) == {"test": ("tests/test_ok.py::test_yes",)}

    # Passed through job.final_attempts, just as the lane does: attempt-1-only failures drop out.
    final = job.final_attempts(RETRIED_VERIFY_LOG)
    assert failures_by_step(final) == {
        "violet.yml: pnpm test": ("src/broken.test.ts > always fails",),
    }

    assert failures_by_step("plain output with no verify summary") == {}


def test_build_failures_line_sanitizes_merges_collisions_and_caps_total_by_step():
    run_id = "123E4567-E89B-12D3-A456-426614174000"
    assert build_failures_line("not-a-uuid", ["t1"], at="2026-11-30T08:00:00Z") is None
    assert build_failures_line(run_id, ["", "  \n\t "], at="2026-11-30T08:00:00Z") is None

    # Unicode line breaks (\x85, \u2028, \u2029) are stripped so Python .splitlines() never splits.
    unicode_line = build_failures_line(
        run_id,
        ["pkg/a.test.ts > one\u2028two\u2029three\x85four"],
        by_step={
            "step\na": ["s/one.test.ts > first"],
            "step\ta": ["s/two.test.ts > second", "s/one.test.ts > first"],
        },
        at="2026-11-30T08:00:00Z",
    )
    assert unicode_line is not None
    assert unicode_line["tests"][0] == "pkg/a.test.ts > one two three four"
    assert unicode_line["by_step"] == {
        "step a": ["s/one.test.ts > first", "s/two.test.ts > second"],
    }
    encoded = json.dumps(unicode_line, ensure_ascii=False)
    assert len(encoded.splitlines()) == 1

    # Total cap across all by_step entries is MAX_TESTS, while total counts every unique test
    # including steps past MAX_STEPS.
    long_name = "x" * (MAX_NAME_LEN + 40)
    wide_steps = {
        f"step-{i}": [f"step-{i}/t-{j}.test.ts" for j in range(10)] for i in range(MAX_STEPS + 5)
    }
    capped = build_failures_line(
        run_id,
        ["a\nb\x00c", "a\nb\x00c", long_name],
        by_step=wide_steps,
        at="2026-11-30T08:00:00Z",
    )
    assert capped is not None
    assert capped["v"] == 1
    assert capped["kind"] == "failures"
    assert capped["run"] == run_id.lower()
    assert capped["tests"][0] == "a b c"
    assert len(capped["tests"][1]) == MAX_NAME_LEN
    assert len(capped["tests"]) == MAX_TESTS
    assert sum(len(v) for v in capped["by_step"].values()) == MAX_TESTS
    assert capped["total"] == 2 + (MAX_STEPS + 5) * 10


def test_append_failures_line_terminates_incomplete_prior_line(tmp_path):
    target = tmp_path / "runs.jsonl"
    target.write_bytes(b'{"partial":true')
    line = build_failures_line(
        str(uuid.uuid4()), ["src/a.test.ts > fails"], at="2026-11-30T08:00:00Z"
    )
    assert line is not None
    append_failures_line(target, line)
    raw = target.read_bytes()
    assert b"\r\n" not in raw
    lines = raw.decode("utf-8").splitlines()
    assert len(lines) == 2
    assert json.loads(lines[1]) == line


def _append_worker(target_str: str, worker_id: int) -> None:
    target = Path(target_str)
    for idx in range(5):
        line = build_failures_line(
            str(uuid.uuid4()),
            [f"worker-{worker_id}/case-{idx}.test.ts > fails"],
            at="2026-11-30T08:00:00Z",
        )
        assert line is not None
        append_failures_line(target, line)


def test_append_failures_line_keeps_lines_whole_under_concurrent_writers(tmp_path):
    target = tmp_path / "runs.jsonl"
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_append_worker, args=(str(target), w)) for w in range(4)]
    for proc in procs:
        proc.start()
    for proc in procs:
        proc.join(timeout=30)
        assert proc.exitcode == 0
    rows = [json.loads(raw) for raw in target.read_text(encoding="utf-8").splitlines()]
    assert len(rows) == 20


@pytest.mark.skipif(
    sys.platform != "win32", reason="Windows-only FILE_APPEND_DATA concurrency check"
)
def test_append_failures_line_windows_concurrent_writers(tmp_path):
    test_append_failures_line_keeps_lines_whole_under_concurrent_writers(tmp_path)


def test_os_processes_record_verify_failures_writes_and_suppresses_oserror_and_runtime_error(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(STATE_ENV, str(tmp_path))
    procs = OsProcesses()
    run_id = str(uuid.uuid4())
    procs.record_verify_failures(
        "lushly-dev/afd",
        run_id,
        ["src/a.test.ts > fails"],
        [("check (ci.yml)", ("src/a.test.ts > fails",))],
        "2026-11-30T08:00:00Z",
    )
    path = tmp_path / "afd" / "verify-runs" / "lushly-dev" / "afd" / RECORD_FILE
    rows = [json.loads(raw) for raw in path.read_text(encoding="utf-8").splitlines()]
    assert len(rows) == 1
    assert rows[0]["kind"] == "failures"
    assert rows[0]["run"] == run_id
    assert rows[0]["by_step"] == {"check (ci.yml)": ["src/a.test.ts > fails"]}

    # Unwritable path (file where directory is expected) must not raise.
    blocker = tmp_path / "not-a-dir"
    blocker.write_text("x", encoding="utf-8")
    monkeypatch.setenv(STATE_ENV, str(blocker))
    procs.record_verify_failures(
        "lushly-dev/afd", run_id, ["src/a.test.ts > fails"], [], "2026-11-30T08:00:00Z"
    )

    # Missing home directory raising RuntimeError must also be suppressed.
    monkeypatch.delenv(STATE_ENV, raising=False)
    monkeypatch.delenv("XDG_STATE_HOME", raising=False)
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    monkeypatch.setattr(
        Path, "home", staticmethod(lambda: (_ for _ in ()).throw(RuntimeError("no home")))
    )
    procs.record_verify_failures(
        "lushly-dev/afd", run_id, ["src/a.test.ts > fails"], [], "2026-11-30T08:00:00Z"
    )


def test_os_processes_poll_populates_step_failures_from_real_job_log(tmp_path):
    script = tmp_path / "emit_fail.py"
    script.write_text(
        f"import sys\nprint({VERIFY_FAILURE_LOG!r})\nsys.exit(1)\n",
        encoding="utf-8",
    )
    procs = OsProcesses()
    log = tmp_path / "job.log"
    handle = procs.start_job(
        [{"label": "validate", "args": [sys.executable, str(script)]}],
        cwd=str(tmp_path),
        log=str(log),
        label="validate",
    )
    done = None
    for _ in range(200):
        done = procs.poll(handle)
        if done is not None:
            break
        import time

        time.sleep(0.05)
    assert done is not None
    assert done.returncode == 1
    assert done.failures == (
        "packages/core/src/parser.test.ts > parses empty input",
        "tests/test_gate.py::test_rejects_empty",
    )
    assert done.step_failures == (
        ("check (ci.yml)", ("packages/core/src/parser.test.ts > parses empty input",)),
        ("botcore.yml: pytest tests/ -q", ("tests/test_gate.py::test_rejects_empty",)),
    )


def test_lane_sets_run_id_on_validate_step_and_records_failures_without_raw_log(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"fail: {VERIFY_FAILURE_LOG}"}})
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"install": ["pnpm", "install"]})
    # Step 1 starts validation; step 2 polls completion and ejects.
    lane_step(factory)
    running = run.world_data()["processes"]["running"]
    [job_spec] = list(running.values())
    steps = {step["label"]: step for step in job_spec["steps"]}
    assert RUN_ID_ENV not in steps["install"]["env"]
    run_id = steps["validate"]["env"][RUN_ID_ENV]
    assert uuid.UUID(run_id)

    lane_step(factory)
    assert any(
        e["type"] == "ejected" and e["reason"] == "final-failed" for e in run.state()["events"]
    )
    recorded = run.world_data().get("verifyFailures", [])
    assert len(recorded) == 1
    entry = recorded[0]
    assert entry["run"] == run_id
    assert entry["kind"] == "failures"
    assert entry["tests"] == [
        "packages/core/src/parser.test.ts > parses empty input",
        "tests/test_gate.py::test_rejects_empty",
    ]
    assert entry["by_step"] == {
        "check (ci.yml)": ["packages/core/src/parser.test.ts > parses empty input"],
        "botcore.yml: pytest tests/ -q": ["tests/test_gate.py::test_rejects_empty"],
    }
    assert CANARY not in json.dumps(entry)


def test_lane_records_only_final_attempt_failures_on_retried_validation(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"fail: {RETRIED_VERIFY_LOG}"}})
    run_steps(run, 2)
    recorded = run.world_data().get("verifyFailures", [])
    assert len(recorded) == 1
    entry = recorded[0]
    assert entry["tests"] == ["src/broken.test.ts > always fails"]
    assert entry["by_step"] == {"violet.yml: pnpm test": ["src/broken.test.ts > always fails"]}


def test_lane_requeue_clears_verify_run_id_and_mints_fresh_uuid_on_rerun(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: "fail: error: No space left on device"}})
    run_steps(run, 1)
    first_id = run.state()["queue"][0]["verifyRunId"]
    assert uuid.UUID(first_id)

    # Disk-full requeues the entry (clearing verifyRunId via VALIDATION_FIELDS) and pauses the lane.
    run_steps(run, 1)
    assert "verifyRunId" not in run.state()["queue"][0]

    # Resume and re-run: the next validation mints a fresh UUID.
    with run.store.update("resume") as state:
        state["lane"]["paused"] = False
    run.change_world(outcomes={"validate": {BRANCH: "running"}})
    run_steps(run, 1)
    second_id = run.state()["queue"][0]["verifyRunId"]
    assert uuid.UUID(second_id)
    assert second_id != first_id


def test_lane_records_no_failures_on_pass_or_install_failure(make_run):
    passing = make_run("running")
    run_steps(passing, 2)
    assert passing.world_data().get("verifyFailures", []) == []

    install_fail = make_run("running")
    install_fail.change_world(
        outcomes={"install": {BRANCH: "fail: FAILED tests/test_x.py::test_y"}}
    )
    factory = install_fail.factory()
    factory.config = factory.config.model_copy(update={"install": ["pnpm", "install"]})
    lane_step(factory)
    lane_step(factory)
    assert install_fail.world_data().get("verifyFailures", []) == []


def test_lane_still_ejects_when_recording_verify_failures_raises_world_error(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"fail: {VERIFY_FAILURE_LOG}"}})
    run_steps(run, 1)

    def boom(*_args, **_kwargs):
        raise WorldError("disk read-only")

    factory = run.factory()
    factory.world.processes.record_verify_failures = boom  # type: ignore[method-assign]
    lane_step(factory)
    assert any(
        e["type"] == "ejected" and e["reason"] == "final-failed" for e in run.state()["events"]
    )
