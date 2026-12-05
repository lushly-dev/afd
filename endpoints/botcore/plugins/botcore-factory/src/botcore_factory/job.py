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
    timed_out = not exited(child.pid, step.get("timeout"))
    cleared = True
    try:
        if timed_out:
            kill_tree(child.pid)
    except WorldError as exc:
        print(f"botcore-factory-job: cannot clear the step's processes: {exc}", flush=True)
        cleared = False
    if timed_out:
        # The leader leads its group; this ends it even without ps. macOS answers EPERM, not
        # ESRCH, for a group whose only member is a zombie, as after kill_tree.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, 9)
        exited(child.pid, None)
    # Whatever the step left behind dies with it, however its leader ended: a leader killed by
    # a signal otherwise leaves its tree running in the slot the lane hands on (#4255). The
    # leader is not reaped yet, so its pid, and the session id, cannot name another process.
    try:
        kill_session(child.pid)
    except WorldError as exc:
        print(f"botcore-factory-job: cannot clear the step's processes: {exc}", flush=True)
        cleared = False
    code = child.wait()  # Reaps the leader.
    if timed_out:
        return TIMED_OUT, True
    return (code if code or cleared else UNCLEARED), False


def exited(pid: int, timeout: float | None) -> bool:
    """Wait for ``pid`` to exit without reaping it; False if ``timeout`` seconds pass first.

    ``os.waitid`` leaves the child a zombie; macOS's Python has none, so there ``ps`` reads its
    state instead.
    """
    deadline = None if timeout is None else time.monotonic() + timeout
    while not _zombie(pid):
        if deadline is not None and time.monotonic() >= deadline:
            return False
        time.sleep(0.1)
    return True


def _zombie(pid: int) -> bool:
    if hasattr(os, "waitid"):
        return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None
    state = run_process(["ps", "-o", "stat=", "-p", str(pid)]).stdout.strip()
    return state.startswith("Z")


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
