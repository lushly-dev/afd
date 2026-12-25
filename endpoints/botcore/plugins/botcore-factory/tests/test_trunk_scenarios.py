"""The Local Trunk proposal's jobs, run through AFD's TypeScript scenario runner.

Runs each built Local Trunk scenario with ``scenarios/run.mjs`` against the ``factory`` host
and its fixture world, as ``test_scenarios.py`` and ``test_gateway_scenarios.py`` do.
Add a job to ``JOBS`` when the commands and behavior it exercises land.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import REPO_ROOT

# One worker runs this file (#5954): its tests read one shared run, which each worker would repeat.
pytestmark = pytest.mark.xdist_group("trunk-scenarios")

RUNNER = Path(__file__).resolve().parents[1] / "scenarios" / "run.mjs"
TRUNK_SCENARIOS = REPO_ROOT / "docs/features/active/local-trunk/scenarios"

JOBS = [
    "01-hear-of-a-conflict-at-once",
    "02-eject-on-a-failing-check",
    "03-undo-what-the-full-suite-rejects",
]


def run_trunk_jobs(names: list[str]) -> dict:
    node = shutil.which("node")
    assert node, "Node is required to run the jobs through AFD's TypeScript scenario runner"
    files = [str(TRUNK_SCENARIOS / f"{name}.scenario.yaml") for name in names]
    done = subprocess.run(  # noqa: S603 - an argument list, no shell
        [node, str(RUNNER), *files],
        cwd=REPO_ROOT,
        env={**os.environ, "FACTORY_PYTHON": sys.executable},
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=600,
        check=False,
    )
    assert done.returncode in (0, 1), done.stderr or done.stdout
    return {Path(s["file"]).name.split(".")[0]: s for s in json.loads(done.stdout)["scenarios"]}


@pytest.fixture(scope="module")
def results() -> dict:
    return run_trunk_jobs(JOBS)


@pytest.mark.parametrize("job", JOBS)
def test_trunk_job(results, job):
    scenario = results[job]
    assert not scenario.get("error"), scenario["error"]
    problems = [
        (
            step["index"],
            step["command"],
            step.get("error"),
            step.get("commandError"),
            [f["description"] for f in step["failed"]],
        )
        for step in scenario["steps"]
        if step["outcome"] != "pass"
    ]
    assert not problems, problems
    assert scenario["outcome"] == "pass"
