"""A lane job: steps run in order in a slot, until one fails.

``python -m botcore_factory.job '<spec>'``, where the spec is JSON:
``{"steps": [{"label": "install", "args": [...], "timeout": 1800}, {"label": "validate", ...}]}``.
Each step is an argument list (never a shell string) whose output goes to this process's own
output, the job's log. A step's ``path`` (directories) goes before ``PATH`` for that step, so it
runs on the Node the checkout's ``.nvmrc`` names, and its ``env`` (names to values, such as the
slot's ``CARGO_TARGET_DIR``) is set over the inherited environment. A failed step ends the job
with one last line naming it::

    botcore-factory-job: {"failed": "install", "code": 1, "timedOut": false}

and the job exits with the step's code (124 when it timed out). After every step, passed or
failed, whatever is left of its session is killed, so nothing it started outlives it; a passed
step whose processes could not all be killed fails with 125. A descendant that started a session
of its own escapes this once the step's leader has exited (a timeout still kills it by parentage).

A step may report a suite that failed and then passed on its single retry with a line of its own,
which the lane records on the validation (``flaky``) so a retry is never a silent pass::

    botcore-factory-flaky: {"step": "loam.yml: pnpm test"}

The lane reads these from the whole log (lushly-dev/afd#2997). A step that retries prints a line
starting with ``botcore-factory-retries:`` once, before its retries, and the lane then reads
failing tests and a full disk only from what follows the last such line, the final attempts,
so a suite that passed on its retry is neither named in an ejection nor taken for the host's
trouble. AFD's ``pnpm verify --retry-failed`` prints both (``scripts/verify-steps.mjs``).
"""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import time
from typing import Any

from botcore_factory.real_run import path_env, resolve_program, run_process
from botcore_factory.real_system import kill_session, kill_tree, new_group
from botcore_factory.world import WorldError

MARKER = "botcore-factory-job: "
FLAKY_MARKER = "botcore-factory-flaky: "
RETRIES_MARKER = "botcore-factory-retries: "
TIMED_OUT = 124
NOT_FOUND = 127
UNCLEARED = 125  # A passed step whose processes could not all be killed.
REAP_SECONDS = 30.0  # How long a killed leader may take to exit.
POLL_SECONDS = 1.0  # The longest pause between two ps polls of a running leader.
PS_SECONDS = 60.0  # The longest one ps poll may take.


def run_step(step: dict[str, Any]) -> tuple[int, bool]:
    """Run one step; its exit code and whether it timed out."""
    env = path_env(step.get("path") or ())
    if step.get("env"):
        env = {**(env if env is not None else os.environ), **step["env"]}
    try:
        program = resolve_program(step["args"][0], env.get("PATH") if env else None)
    except WorldError as exc:
        print(str(exc), flush=True)
        return NOT_FOUND, False
    argv = [program, *step["args"][1:]]
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, env=env, **new_group())  # noqa: S603
    if sys.platform == "win32":  # No sessions to clear.
        try:
            return child.wait(timeout=step.get("timeout")), False
        except subprocess.TimeoutExpired:
            kill_tree(child.pid)
            child.wait()
            return TIMED_OUT, True
    try:
        timed_out = not exited(child.pid, step.get("timeout"))
    except LeaderGone as exc:
        return _lost(exc), False
    except WorldError as exc:
        return _unwatched(child, exc), False
    cleared = True
    if timed_out:
        try:
            kill_tree(child.pid)
        except WorldError as exc:
            _cannot_clear(exc)
            cleared = False
        # The leader leads its group; this ends it even without ps. macOS answers EPERM, not
        # ESRCH, for a group whose only member is a zombie, as after kill_tree.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, 9)
        try:
            gone = exited(child.pid, REAP_SECONDS)
        except LeaderGone as exc:
            _lost(exc)
            return TIMED_OUT, True
        except WorldError as exc:
            _unwatched(child, exc)
            return TIMED_OUT, True
        if not gone:  # A real EPERM, such as a setuid leader: leave it rather than hang.
            _outlived(child.pid)
            return TIMED_OUT, True
    # Whatever the step left behind dies with it, however its leader ended: a leader killed by
    # a signal otherwise leaves its tree running in the slot the lane hands on (#4255). The
    # leader is not reaped yet, so its pid, and the session id, cannot name another process.
    try:
        kill_session(child.pid)
    except WorldError as exc:
        _cannot_clear(exc)
        cleared = False
    code = child.wait()  # Reaps the leader.
    if timed_out:
        return TIMED_OUT, True
    return (code if code or cleared else UNCLEARED), False


class LeaderGone(WorldError):
    """The step's leader was reaped by something other than this job (#4266)."""


def _cannot_clear(exc: WorldError) -> None:
    print(f"botcore-factory-job: cannot clear the step's processes: {exc}", flush=True)


def _outlived(pid: int) -> None:
    print(f"botcore-factory-job: the step's leader {pid} outlived its kill", flush=True)


def _lost(exc: LeaderGone) -> int:
    """A leader reaped elsewhere took its exit status with it, and its pid and session id are
    free to name other processes, so nothing is killed by them and the step is never a pass."""
    print(f"botcore-factory-job: {exc}", flush=True)
    return UNCLEARED


def _unwatched(child: subprocess.Popen[bytes], exc: WorldError) -> int:
    """The step's code once ``ps`` could not tell whether its leader exited (#4266).

    The leader's group and then its session are killed while the leader is unreaped, so neither
    id can name another process, and the leader is reaped within ``REAP_SECONDS``. The step is
    never a pass. A leader that outlives its group's kill (EPERM) is a member ``kill_session``
    cannot kill, so it spends its whole ``SESSION_SECONDS`` and gives up."""
    if sys.platform == "win32":  # POSIX only: Windows has no sessions (job.run_step)
        raise WorldError("process sessions exist only on POSIX")
    _cannot_clear(exc)
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(child.pid, 9)
    with contextlib.suppress(WorldError):  # It needs ps too, which may answer again.
        kill_session(child.pid)
    try:
        return child.wait(timeout=REAP_SECONDS) or UNCLEARED
    except subprocess.TimeoutExpired:
        _outlived(child.pid)
        return UNCLEARED


def exited(pid: int, timeout: float | None) -> bool:
    """Wait for ``pid`` to exit without reaping it; False if ``timeout`` seconds pass first.

    ``os.waitid`` leaves the child a zombie; macOS's Python has none, so there ``ps`` reads its
    state instead, polled less often the longer the step runs. Raises ``LeaderGone`` when the
    leader was reaped elsewhere, and ``WorldError`` when ``ps`` cannot answer.
    """
    if sys.platform == "win32":  # POSIX only: Windows has no sessions (job.run_step)
        raise WorldError("process sessions exist only on POSIX")
    waitid = hasattr(os, "waitid")
    if timeout is None and hasattr(os, "waitid"):  # Spelled out: mypy narrows only this form.
        try:
            os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
        except ChildProcessError as exc:
            raise _gone(pid) from exc
        return True
    deadline = None if timeout is None else time.monotonic() + timeout
    delay = 0.1 if waitid else 0.05
    while True:
        left = None if deadline is None else deadline - time.monotonic()
        try:
            if _zombie(pid, PS_SECONDS if left is None else min(PS_SECONDS, max(left, 1.0))):
                return True
        except LeaderGone:
            raise
        except WorldError:
            # A probe cut short by the deadline is the step's timeout, not a broken ps.
            if deadline is not None and time.monotonic() >= deadline:
                return False
            raise
        left = None if deadline is None else deadline - time.monotonic()
        if left is not None and left <= 0:
            return False
        time.sleep(delay if left is None else min(delay, left))
        if not waitid:  # waitid's poll costs nothing; each ps forks.
            delay = min(delay * 2, POLL_SECONDS)


def _zombie(pid: int, probe: float) -> bool:
    if sys.platform == "win32":  # POSIX only: Windows has no sessions (job.run_step)
        raise WorldError("process sessions exist only on POSIX")
    if hasattr(os, "waitid"):
        try:
            return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None
        except ChildProcessError as exc:
            raise _gone(pid) from exc
    done = run_process(["ps", "-o", "stat=", "-p", str(pid)], timeout=probe)
    state = done.stdout.strip()
    if state:
        return state.startswith("Z")
    # ps's answer for no such process is 1 and silence; with SIGCHLD ignored, as only then can
    # the leader be reaped elsewhere, every child's code reads as 0, so a ps killed by a signal
    # then reads as this too. That leaves the step's processes alive, but never a pass.
    if done.returncode in (0, 1) and not done.stderr.strip():
        raise _gone(pid)
    raise WorldError(f"ps -p {pid} failed with {done.returncode}: {done.stderr.strip()}")


def _gone(pid: int) -> LeaderGone:
    return LeaderGone(f"the step's leader {pid} was reaped elsewhere; its exit status is lost")


def main(argv: list[str] | None = None) -> int:
    spec = json.loads((argv if argv is not None else sys.argv[1:])[0])
    for step in spec["steps"]:
        code, timed_out = run_step(step)
        if code != 0:
            failure = {"failed": step["label"], "code": code, "timedOut": timed_out}
            print(MARKER + json.dumps(failure), flush=True)
            return code
    return 0


def failure(tail: str) -> dict[str, Any] | None:
    """The failed step a job's log names, if any."""
    for line in reversed(tail.splitlines()):
        if line.startswith(MARKER):
            try:
                parsed = json.loads(line[len(MARKER) :])
                return parsed if isinstance(parsed, dict) else None
            except ValueError:
                return None
    return None


def flaky(output: str) -> list[str]:
    """The suites a job's log says passed only on their single retry, in order, each once."""
    steps: list[str] = []
    for line in output.splitlines():
        if not line.startswith(FLAKY_MARKER):
            continue
        try:
            parsed = json.loads(line[len(FLAKY_MARKER) :])
        except ValueError:
            continue
        step = parsed.get("step") if isinstance(parsed, dict) else None
        if isinstance(step, str) and step and step not in steps:
            steps.append(step)
    return steps


def final_attempts(output: str) -> str:
    """What a job's log holds after its last retries line, or all of it when it has none. The
    validate command prints that line once, after every first attempt, so the last one is its
    own: a line a test printed earlier cannot hide the failures that follow it."""
    lines = output.splitlines(keepends=True)
    for index in range(len(lines) - 1, -1, -1):
        if lines[index].startswith(RETRIES_MARKER):
            return "".join(lines[index + 1 :])
    return output


if __name__ == "__main__":
    raise SystemExit(main())
