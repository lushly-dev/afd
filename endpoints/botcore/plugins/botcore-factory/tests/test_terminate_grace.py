"""``OsProcesses.terminate`` with a grace asks the process to end before it kills it.

lushly-dev/afd#4627: ``lane-stop`` killed an idle lane with SIGKILL, so systemd marked the lane's
unit failed. These start real processes, so they run on POSIX only.
"""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

import pytest

from botcore_factory.real_system import OsProcesses

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="SIGTERM is POSIX")

#: Notes SIGTERM in a file and exits 0, or ignores it, as told; prints once it is listening.
CHILD = """
import signal, sys, time
marker = sys.argv[1]
def on_term(signum, frame):
    open(marker, "w").write("term")
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term if sys.argv[2] != "ignore" else signal.SIG_IGN)
if sys.argv[2] == "parent":  # A step in a session of its own, as the lane's jobs run.
    import subprocess
    step = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(120)"], start_new_session=True
    )
    print(step.pid, flush=True)
print("ready", flush=True)
time.sleep(120)
"""


def _start(tmp_path: Path, mode: str) -> tuple[subprocess.Popen[str], Path]:
    marker = tmp_path / "marker"
    child = subprocess.Popen(
        [sys.executable, "-c", CHILD, str(marker), mode],
        stdout=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    assert child.stdout is not None
    if mode == "parent":
        child.step = int(child.stdout.readline())  # type: ignore[attr-defined]
    assert child.stdout.readline().strip() == "ready"
    return child, marker


def test_a_process_that_ends_on_sigterm_is_never_killed(tmp_path: Path) -> None:
    processes = OsProcesses()
    child, marker = _start(tmp_path, "obey")
    started = processes.start_time(child.pid)
    begun = time.monotonic()
    assert processes.terminate(child.pid, started, grace=30) is True
    assert time.monotonic() - begun < 10, "returns once the process ends, not after the grace"
    assert marker.read_text() == "term"
    assert not processes.alive(child.pid, started)


def test_a_process_that_ignores_sigterm_is_killed_after_the_grace(tmp_path: Path) -> None:
    processes = OsProcesses()
    child, marker = _start(tmp_path, "ignore")
    started = processes.start_time(child.pid)
    begun = time.monotonic()
    assert processes.terminate(child.pid, started, grace=0.5) is True
    assert time.monotonic() - begun >= 0.5, "killed only once the grace has passed"
    child.wait(timeout=10)
    assert child.returncode == -9 and not marker.exists()


def test_a_step_in_its_own_session_is_killed_after_its_parent_ends_cleanly(tmp_path: Path) -> None:
    """Read before SIGTERM: once the parent ends, the step is reparented and no longer under it."""
    processes = OsProcesses()
    child, marker = _start(tmp_path, "parent")
    step = child.step  # type: ignore[attr-defined]
    step_started = processes.start_time(step)
    assert processes.alive(step, step_started)
    assert processes.terminate(child.pid, processes.start_time(child.pid), grace=30) is True
    assert marker.read_text() == "term"
    deadline = time.monotonic() + 10
    while processes.alive(step, step_started) and time.monotonic() < deadline:
        time.sleep(0.05)  # Killed, then reaped by init.
    assert not processes.alive(step, step_started)


def test_a_pid_whose_start_time_changed_is_never_killed(tmp_path: Path) -> None:
    """At the deadline a pid that no longer starts when it did is another process: left alone."""
    from botcore_factory.real_system import _term_then_kill

    child, _ = _start(tmp_path, "ignore")
    started = OsProcesses().start_time(child.pid)
    assert started is not None
    try:
        _term_then_kill(child.pid, started, 0.3, lambda pid: started + 100)  # Reused, it seems.
        assert child.poll() is None, "still running: not killed"
    finally:
        child.kill()
        child.wait(timeout=10)
