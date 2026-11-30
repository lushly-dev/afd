"""The `runs` source of `gate-outcome-collect`: the local `pnpm verify` runs this machine
recorded (scripts/verify-runs.mjs in lushly-dev/afd), each into a `verify` line.

The record is `runs.jsonl` in `<state>/afd/verify-runs/<owner>/<name>/`, where `<state>` is
AFD_VERIFY_RUNS_STATE when set, else `%LOCALAPPDATA%` on Windows, else `$XDG_STATE_HOME`, else
`~/.local/state`: one file for each repository on the machine, appended to by every run. A run
is its `plan` line, a `step` line for each step that ended and an `end` line once it ended. A
run is in the window by when its plan says it started. A failed step's `retry` line, where
`--retry-failed` ran one, gives its result: one whose retry passed passed. A step with no `step`
line did not run;
in a run with no `end` line it may still be going, and the run's `status` is null until a later
collection reads its end.

What a step stood in for is its `origin` (`job`, `leg`, `step`): the CI check it is, whose id
is `<workflow> / <leg> / <step>`, and for a hook group step, each of its commands as the group's
summary gave it (`<workflow> / <leg> / <step> / <command>`). A step with none is a check of its
own, `local / <name>`. A step's folder (`cwd`) is kept, to tell which files it is for.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.disk.steps import doing
from botcore.commands.gate_outcome.evidence import (
    VERIFY_RULES,
    checked_evidence,
    resolve_verify_step_name,
)
from botcore.commands.gate_outcome.record import Record, parse_time, repo_parts

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.checks import Known

RUNS_ENV = "AFD_VERIFY_RUNS_STATE"
RUNS_FILE = "runs.jsonl"
RUNS_VERSION = 1  # the verify record's version this botcore reads


def runs_dir(repo: str) -> Path | None:
    parts = repo_parts(repo)
    if parts is None:
        return None
    state = os.environ.get(RUNS_ENV)
    if not state:
        home = Path.home()
        if sys.platform == "win32":
            state = os.environ.get("LOCALAPPDATA") or str(home / "AppData" / "Local")
        else:
            state = os.environ.get("XDG_STATE_HOME") or str(home / ".local" / "state")
    return Path(state, "afd", "verify-runs", *parts)


@dataclass
class RunsRead:
    status: str  # read or absent
    why: str | None = None
    found: int = 0
    lines: list[dict] = field(default_factory=list)
    unreadable: int = 0


def _origin(step: dict) -> tuple[str | None, str | None, str | None]:
    origin = step.get("origin")
    if not isinstance(origin, dict) or not isinstance(origin.get("job"), str):
        return None, None, None
    leg = origin.get("leg") if isinstance(origin.get("leg"), str) else None
    named = origin.get("step") if isinstance(origin.get("step"), str) else None
    return (origin["job"], leg, named) if named else (None, None, None)


def verify_line(run: str, lines: list[dict], at: str, known: Known | None = None) -> dict | None:
    """One run's line from its plan, step and end lines, or None when it has no usable plan."""
    plan = next((line for line in lines if line.get("kind") == "plan"), None)
    if plan is None or not isinstance(plan.get("steps"), list):
        return None
    ended: dict[int, str] = {}
    groups: dict[int, list] = {}
    durations: dict[int, float] = {}
    # A failed step's retry (`--retry-failed`) is its result: one that passed passed, a flake
    ordered = [*(x for x in lines if x.get("kind") == "step"),
               *(x for x in lines if x.get("kind") == "retry")]  # fmt: skip
    for line in ordered:
        index = line.get("index")
        result = line.get("result")
        if type(index) is int and isinstance(result, str):
            ended[index] = result
            took = line.get("seconds")
            if isinstance(took, (int, float)) and not isinstance(took, bool) and 0 <= took < 10**6:  # noqa: PLR2004
                durations[index] = round(durations.get(index, 0.0) + float(took), 2)
            group = line.get("group")
            commands = group.get("commands") if isinstance(group, dict) else None
            if isinstance(commands, list):
                groups[index] = [
                    [command[0], command[1]] for command in commands
                    if isinstance(command, list) and len(command) >= 2  # noqa: PLR2004
                ]  # fmt: skip
    end: dict = next((line for line in lines if line.get("kind") == "end"), {})
    steps = []
    step_seconds: list[float | None] = []
    for index, step in enumerate(plan["steps"]):
        if not isinstance(step, dict):
            return None
        job, leg, named = _origin(step)
        workflow, name, cwd = step.get("workflow"), step.get("name"), step.get("cwd")
        kept_name = (
            resolve_verify_step_name(workflow, job, name[:300], known)
            if isinstance(workflow, str) and isinstance(name, str)
            else name
        )
        steps.append([workflow, job, leg, named, kept_name, ended.get(index),
                      cwd if isinstance(cwd, str) and cwd not in ("", ".") else None,
                      groups.get(index)])  # fmt: skip
        step_seconds.append(durations.get(index))
    runtime: dict = plan["runtime"] if isinstance(plan.get("runtime"), dict) else {}
    payload: dict = {
        "id": f"verify:{run}", "kind": "verify", "v": VERIFY_RULES, "at": at, "run": run,
        "started": plan.get("started"), "tree": plan.get("tree"),
        "tree_at_end": end.get("tree_at_end"), "head": plan.get("head"),
        "clean": plan.get("clean") is True, "node": runtime.get("node"),
        "status": end.get("status"), "steps": steps,
    }  # fmt: skip
    if any(value is not None for value in step_seconds):
        payload["seconds"] = step_seconds
    return checked_evidence(payload)


def _same(line: dict, held: dict | None) -> bool:
    if held is None:
        return False
    keys = ("started", "tree", "tree_at_end", "head", "clean", "node", "status", "steps")
    return all(line[key] == held[key] for key in keys) and line.get("seconds") == held.get(
        "seconds"
    )


def read_runs(
    repo: str,
    record: Record,
    start: datetime,
    now: datetime,
    at: str,
    known: Known | None = None,
) -> RunsRead:
    """The verify runs this machine recorded that started in the window, each as a line where
    the record does not hold it as it is now."""
    folder = runs_dir(repo)
    if folder is None:
        return RunsRead("absent", f"{repo} cannot name a folder")
    path = folder / RUNS_FILE
    doing("reading the verify runs in", folder)
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return RunsRead("absent", f"no pnpm verify run is recorded on this machine ({path})")
    by_run: dict[str, list[dict]] = {}
    out = RunsRead("read")
    for text in data.decode("utf-8", errors="replace").splitlines():
        if not text.strip():
            continue
        try:
            line = json.loads(text)
        except ValueError:
            out.unreadable += 1
            continue
        if (
            not isinstance(line, dict)
            or line.get("v") != RUNS_VERSION
            or not isinstance(line.get("run"), str)
        ):
            out.unreadable += 1
            continue
        by_run.setdefault(line["run"], []).append(line)
    for run, lines in by_run.items():
        made = verify_line(run, lines, at, known)
        if made is None:
            out.unreadable += 1
            continue
        begun = parse_time(made["started"])
        if begun is None or not start <= begun <= now:
            continue
        out.found += 1
        if not _same(made, record.verifies.get(made["id"])):
            out.lines.append(made)
    return out
