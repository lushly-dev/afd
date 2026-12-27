"""The test effectiveness plan's jobs for the gate outcome commands, run through AFD's
TypeScript scenario runner.

`tests/scenarios/gate_outcome/run.mjs` runs each scenario file, where the plan keeps it, over a
prepared repository, recorded invented GitHub answers and a temporary record (the harness and
its worlds are beside it). It needs Node and the built runner (`pnpm -F
"@lushly-dev/afd-testing..." build`), as the factory plugin's jobs do.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
PLAN = ROOT / "docs/features/complete/test-effectiveness/scenarios"
RUNNER = Path(__file__).resolve().parent / "scenarios" / "gate_outcome" / "run.mjs"
JOBS = (
    "01-see-what-ran-and-what-failed", "02-see-the-fix-commits", "03-never-a-silent-zero",
    "04-follow-a-finding-to-a-check", "05-decline-a-check-with-a-reason",
    "06-count-a-catch-only-on-evidence", "07-replay-a-narrower-trigger",
    "08-see-whether-a-change-worked", "09-compare-two-periods",
    "10-weigh-a-check-against-review", "11-find-where-a-check-would-help",
)  # fmt: skip
#: Steps (by index) a later piece builds, with that piece. Each must fail until it is built,
#: and this test fails once one passes, so the entry is removed with the piece that builds it.
WAITING: dict[str, dict[int, str]] = {}


@pytest.fixture(scope="module")
def results() -> dict:
    node = shutil.which("node")
    assert node, "Node is required to run the jobs through AFD's TypeScript scenario runner"
    files = [str(PLAN / f"{name}.scenario.yaml") for name in JOBS]
    done = subprocess.run(  # noqa: S603 - an argument list, no shell
        [node, str(RUNNER), *files],
        cwd=ROOT,
        env={**os.environ, "GATE_OUTCOME_PYTHON": sys.executable},
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=600,
        check=False,
    )
    assert done.returncode in (0, 1), done.stderr or done.stdout
    return {Path(s["file"]).name.split(".")[0]: s for s in json.loads(done.stdout)["scenarios"]}


def test_every_job_of_the_built_pieces_runs() -> None:
    names = {path.name.split(".")[0] for path in PLAN.glob("*.scenario.yaml")}
    assert set(JOBS) <= names


@pytest.mark.parametrize("job", JOBS)
def test_job(results: dict, job: str) -> None:
    scenario = results[job]
    assert not scenario.get("error"), scenario["error"]
    waiting = WAITING.get(job, {})
    problems = [
        (
            step["index"],
            step["command"],
            step.get("error"),
            [f["description"] for f in step["failed"]],
        )
        for step in scenario["steps"]
        if step["outcome"] != "pass" and step["index"] not in waiting
    ]
    assert not problems, problems
    built = [
        f"step {step['index']} passes: remove it from WAITING ({waiting[step['index']]})"
        for step in scenario["steps"]
        if step["outcome"] == "pass" and step["index"] in waiting
    ]
    assert not built, built
    assert len(scenario["steps"]) > max(waiting, default=-1)


def test_harness_call_does_not_import_botcore_cli(tmp_path: Path) -> None:
    """`harness.call` serializes AFD CommandResults locally without importing `botcore.cli`."""
    (tmp_path / "github.json").write_text(
        json.dumps({"now": "2026-03-12T18:00:00Z", "github": None}),
        encoding="utf-8",
    )
    script = textwrap.dedent("""\
        import json, sys
        from pathlib import Path
        sys.path.insert(0, sys.argv[1])
        import harness
        result = harness.call("unknown-command", {}, Path(sys.argv[2]))
        print(json.dumps({
            "result": result,
            "cli_imported": "botcore.cli" in sys.modules,
            "click_imported": "click" in sys.modules,
        }))
    """)
    done = subprocess.run(  # noqa: S603 - fixed argument list, no shell
        [sys.executable, "-c", script, str(RUNNER.parent), str(tmp_path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=True,
    )
    payload = json.loads(done.stdout)
    assert payload["cli_imported"] is False
    assert payload["click_imported"] is False
    result = payload["result"]
    assert result["success"] is False
    assert result["error"]["code"] == "UNKNOWN_COMMAND"
    assert result["error"]["suggestion"]
    assert all(value is not None for value in result.values())


def test_runner_runs_scenarios_concurrently_in_input_order(tmp_path: Path) -> None:
    """`run.mjs` prepares and executes up to four scenarios concurrently, each in its own
    folder, while preserving input order even when earlier scenarios finish after later ones."""
    node = shutil.which("node")
    assert node, "Node is required to run the jobs through AFD's TypeScript scenario runner"
    avail = int(
        subprocess.run(  # noqa: S603 - fixed probe
            [node, "-e", "process.stdout.write(String(require('node:os').availableParallelism()))"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
    )
    expected_workers = max(1, min(avail, 4))
    scenario_count = expected_workers + 2
    scenario_files = []
    for idx in range(1, scenario_count + 1):
        name = f"{idx:02d}-concurrent.scenario.yaml"
        path = tmp_path / name
        path.write_text(
            textwrap.dedent(f"""\
                name: Scenario {idx:02d}
                description: Concurrency and ordering check
                job: scenario-{idx:02d}
                steps:
                  - command: gate-outcome-report
                    expect:
                      success: true
            """),
            encoding="utf-8",
        )
        scenario_files.append(path)

    state = tmp_path / "state"
    for sub in (
        "prep_active",
        "prep_peaks",
        "prep_dirs",
        "call_active",
        "call_peaks",
        "call_dirs",
        "call_done",
    ):
        (state / sub).mkdir(parents=True)

    fake_harness = tmp_path / "fake_harness.py"
    fake_harness.write_text(
        textwrap.dedent(f"""\
            import json, os, sys, time
            from pathlib import Path

            STATE = Path({str(state)!r})
            EXPECTED = {expected_workers}
            FIRST_BATCH = {{f"{{i:02d}}-concurrent.scenario.yaml" for i in range(1, EXPECTED + 1)}}

            def sample(active_dir: Path, peaks_dir: Path, scenario: str) -> int:
                count = len(list(active_dir.iterdir()))
                (peaks_dir / f"{{scenario}}.{{count}}").touch()
                return count

            cmd = sys.argv[1]
            if cmd == "prepare":
                run_dir = Path(sys.argv[2])
                scenario = sys.argv[3]
                (run_dir / "repository").mkdir(parents=True, exist_ok=True)
                (run_dir / "scenario.txt").write_text(scenario, encoding="utf-8")
                (STATE / "prep_dirs" / f"{{scenario}}.txt").write_text(
                    str(run_dir), encoding="utf-8"
                )
                marker = STATE / "prep_active" / scenario
                marker.touch()
                try:
                    sample(STATE / "prep_active", STATE / "prep_peaks", scenario)
                    if EXPECTED >= 2 and scenario in FIRST_BATCH:
                        deadline = time.monotonic() + 10.0
                        reached = STATE / "prep_reached"
                        timed_out = STATE / "prep_timeout"
                        while not reached.exists() and not timed_out.exists():
                            if sample(STATE / "prep_active", STATE / "prep_peaks", scenario) >= 2:
                                reached.touch()
                                break
                            if time.monotonic() >= deadline:
                                timed_out.touch()
                                break
                            time.sleep(0.01)
                finally:
                    marker.unlink(missing_ok=True)
            elif cmd == "call":
                run_dir = Path(os.environ["GATE_OUTCOME_RUN"])
                scenario = (run_dir / "scenario.txt").read_text(encoding="utf-8")
                assert Path.cwd().resolve() == (run_dir / "repository").resolve()
                (STATE / "call_dirs" / f"{{scenario}}.txt").write_text(
                    str(run_dir), encoding="utf-8"
                )
                marker = STATE / "call_active" / scenario
                marker.touch()
                try:
                    sample(STATE / "call_active", STATE / "call_peaks", scenario)
                    saw_second_done = False
                    reached = STATE / "call_reached"
                    timed_out = STATE / "call_timeout"
                    if EXPECTED >= 2 and scenario in FIRST_BATCH:
                        deadline = time.monotonic() + 10.0
                        while not reached.exists() and not timed_out.exists():
                            sample(STATE / "call_active", STATE / "call_peaks", scenario)
                            active_names = {{p.name for p in (STATE / "call_active").iterdir()}}
                            if FIRST_BATCH <= active_names:
                                reached.touch()
                                break
                            if time.monotonic() >= deadline:
                                timed_out.touch()
                                break
                            time.sleep(0.01)
                        if reached.exists():
                            hold_until = time.monotonic() + 0.15
                            while time.monotonic() < hold_until:
                                sample(STATE / "call_active", STATE / "call_peaks", scenario)
                                time.sleep(0.01)
                            if scenario == "01-concurrent.scenario.yaml":
                                wait_until = time.monotonic() + 10.0
                                second = STATE / "call_done" / "02-concurrent.scenario.yaml"
                                while not second.exists() and time.monotonic() < wait_until:
                                    sample(STATE / "call_active", STATE / "call_peaks", scenario)
                                    time.sleep(0.01)
                                saw_second_done = second.exists()
                    else:
                        if EXPECTED >= 2:
                            deadline = time.monotonic() + 10.0
                            while (
                                not reached.exists()
                                and not timed_out.exists()
                                and time.monotonic() < deadline
                            ):
                                sample(STATE / "call_active", STATE / "call_peaks", scenario)
                                time.sleep(0.01)
                        hold_until = time.monotonic() + 0.05
                        while time.monotonic() < hold_until:
                            sample(STATE / "call_active", STATE / "call_peaks", scenario)
                            time.sleep(0.01)
                    (STATE / "call_done" / scenario).write_text(
                        json.dumps({{"saw_second_done": saw_second_done}}), encoding="utf-8"
                    )
                    print(json.dumps({{"success": True, "data": {{"scenario": scenario}}}}))
                finally:
                    marker.unlink(missing_ok=True)
            else:
                sys.stderr.write(f"unexpected command: {{cmd}}\\n")
                sys.exit(2)
        """),
        encoding="utf-8",
    )

    done = subprocess.run(  # noqa: S603 - fixed argument list, no shell
        [node, str(RUNNER), *(str(path) for path in scenario_files)],
        cwd=ROOT,
        env={
            **os.environ,
            "GATE_OUTCOME_PYTHON": sys.executable,
            "GATE_OUTCOME_HARNESS": str(fake_harness),
        },
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=90,
        check=False,
    )
    assert done.returncode == 0, done.stderr or done.stdout
    payload = json.loads(done.stdout)
    expected_names = [path.name for path in scenario_files]
    assert [Path(item["file"]).name for item in payload["scenarios"]] == expected_names
    assert all(item["outcome"] == "pass" for item in payload["scenarios"])

    prep_dirs = {
        name: (state / "prep_dirs" / f"{name}.txt").read_text(encoding="utf-8")
        for name in expected_names
    }
    call_dirs = {
        name: (state / "call_dirs" / f"{name}.txt").read_text(encoding="utf-8")
        for name in expected_names
    }
    assert len(set(prep_dirs.values())) == scenario_count
    assert call_dirs == prep_dirs
    assert all(not Path(run_dir).exists() for run_dir in prep_dirs.values())

    prep_peak = max(int(p.name.rsplit(".", 1)[1]) for p in (state / "prep_peaks").iterdir())
    call_peak = max(int(p.name.rsplit(".", 1)[1]) for p in (state / "call_peaks").iterdir())
    assert prep_peak <= 4
    assert call_peak <= 4
    if expected_workers >= 2:
        assert prep_peak >= 2
        assert call_peak == expected_workers
        first_done = json.loads(
            (state / "call_done" / "01-concurrent.scenario.yaml").read_text(encoding="utf-8")
        )
        assert first_done["saw_second_done"] is True
