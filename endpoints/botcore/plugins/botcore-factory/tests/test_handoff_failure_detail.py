"""The session hand-off test's failure names the tool and directory, and nothing private (#5393)."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

# The failing tests a child pytest runs, so what is checked is what pytest really prints.
FAILING = """
import socket
from pathlib import Path

from handoff_failure_helper import fail_with_branch_failure

from botcore_factory.events import emit


def test_ejected(make_run, tmp_path, monkeypatch):
    monkeypatch.setattr(socket, "gethostname", lambda: "private-host.example")
    factory = make_run("running").factory()
    detail = " ".join(
        [
            "\\u00d7 No package.json found",
            *(f"searched-{n:03d}" for n in range(200)),
            "token ghp_" + "A1" * 18,
            f"on private-host.example and PRIVATE-HOST, home {Path.home() / 'notes'}",
            f"state {factory.store.root} upper {str(Path.home()).upper()}",
            f"tool=pnpm cwd={(tmp_path / 'lane-wt').as_posix()}/packages/demo",
        ]
    )
    with factory.store.update("synthetic failure") as state:
        state["lane"]["pauseReason"] = "raw-state-sentinel"
        emit(state, "t", "ejected", branch="feat/other", detail="other-branch-sentinel")
        emit(state, "t", "ejected", branch="feat/e2e", reason="final-failed", detail=detail,
             lines=[detail, "second line"])
    fail_with_branch_failure(factory, "feat/e2e", tmp_path, "the lane opened no pull request")


def test_still_running(make_run, tmp_path):
    factory = make_run("running").factory()
    with factory.store.update("slow validation") as state:
        state["queue"].append({"branch": "feat/slow", "state": "validating", "attempt": 2,
                               "path": "raw-entry-sentinel"})
    fail_with_branch_failure(factory, "feat/slow", tmp_path, "the lane opened no pull request")
"""


def _run_failing(tmp_path: Path, name: str) -> str:
    """What pytest prints for the failing test ``name``, checked to hold nothing private."""
    (tmp_path / "test_child.py").write_text(FAILING, encoding="utf-8")
    tests = str(Path(__file__).parent)
    path = os.pathsep.join(filter(None, (tests, os.environ.get("PYTHONPATH"))))
    command = [sys.executable, "-m", "pytest", "-q", "-p", "conftest", "-p", "no:cacheprovider"]
    command += ["-o", "asyncio_default_fixture_loop_scope=function"]  # Unset, it warns with a path.
    child = subprocess.run(
        [*command, "--basetemp", str(tmp_path / "child"), f"test_child.py::{name}"],
        cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": path, "PYTHONUTF8": "1", "PYTEST_ADDOPTS": ""},
        capture_output=True,
        encoding="utf-8",
        timeout=120,
    )
    shown = child.stdout + child.stderr
    assert child.returncode == 1, shown
    private = ("ghp_", "private-host", str(Path.home()), str(tmp_path), tmp_path.as_posix())
    for text in (*private, "sentinel", "pauseReason", "deliveredTo"):
        assert text.lower() not in shown.lower(), text
    return shown


def test_a_lane_failure_is_printed_whole_and_redacted(tmp_path):
    shown = _run_failing(tmp_path, "test_ejected")
    searched = " ".join(f"searched-{n:03d}" for n in range(200))
    assert f"ejected (final-failed): \u00d7 No package.json found {searched} token " in shown
    assert "token <redacted> on <host> and <host>, home <home>" in shown
    assert "tool=pnpm cwd=<tmp>/lane-wt/packages/demo\nsecond line\n" in shown


def test_a_branch_with_no_event_shows_where_it_stands(tmp_path):
    shown = _run_failing(tmp_path, "test_still_running")
    assert "no event is open for it\nin the queue: validating, attempt 2\n" in shown
