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

import hashlib
import json
import os
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime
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


def _parse_one_failures_line(line: dict, step_by_name: dict[str, list[int]]) -> dict | None:
    """Validate and sanitize a single `kind == "failures"` line, or None if it holds no names."""
    from botcore.commands.gate_outcome.pairs import sanitize_test_names

    tests, unique_total = sanitize_test_names(line.get("tests"))
    raw_total = line.get("total")
    total = raw_total if type(raw_total) is int and raw_total >= unique_total else unique_total
    raw_by_step = line.get("by_step")
    by_step_items: list[tuple[int, list[str]]] = []
    if isinstance(raw_by_step, dict):
        mapped: dict[int, list[str]] = {}
        for step_name, raw_names in raw_by_step.items():
            if not isinstance(step_name, str) or step_name not in step_by_name:
                continue
            cleaned, _ = sanitize_test_names(raw_names)
            if not cleaned:
                continue
            for idx in step_by_name[step_name]:
                mapped.setdefault(idx, []).extend(cleaned)
        for idx in sorted(mapped):
            deduped, _ = sanitize_test_names(mapped[idx])
            if deduped:
                by_step_items.append((idx, deduped))
    if not tests and not by_step_items:
        return None
    if not tests and by_step_items:
        merged = [name for _idx, names in by_step_items for name in names]
        tests, total_from_steps = sanitize_test_names(merged)
        total = max(total, total_from_steps)
    return {
        "tests": tests,
        "total": total,
        "by_step": [[idx, names] for idx, names in by_step_items],
    }


def _failures_payload(lines: list[dict], plan_steps: list[dict]) -> dict | None:
    """Sanitized `failures` payload from the latest valid `kind == "failures"` line for a run."""
    step_by_name: dict[str, list[int]] = {}
    for index, step in enumerate(plan_steps):
        if isinstance(step, dict) and isinstance(step.get("name"), str):
            step_by_name.setdefault(step["name"], []).append(index)
    epoch = datetime.min.replace(tzinfo=UTC)
    valid_candidates: list[tuple[tuple[datetime, int], dict]] = []
    for pos, line in enumerate(lines):
        if line.get("kind") != "failures":
            continue
        parsed = _parse_one_failures_line(line, step_by_name)
        if parsed is None:
            continue
        when = parse_time(line.get("at")) or epoch
        valid_candidates.append(((when, pos), parsed))
    if not valid_candidates:
        return None
    valid_candidates.sort(key=lambda item: item[0])
    return valid_candidates[-1][1]


def _scope_digest(plan: dict) -> str | None:
    """Opaque 16-hex digest of optional worktree/branch identity in `plan` (never raw names)."""
    parts = [
        value.strip()
        for value in (plan.get("worktree"), plan.get("branch"))
        if isinstance(value, str) and value.strip()
    ]
    if not parts:
        return None
    return hashlib.sha256("\0".join(parts).encode("utf-8")).hexdigest()[:16]


def verify_line(run: str, lines: list[dict], at: str, known: Known | None = None) -> dict | None:
    """One run's line from its plan, step, end and failures lines, or None without a plan."""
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
    if isinstance(plan.get("base"), str):
        payload["base"] = plan["base"]
    scope_id = _scope_digest(plan)
    if scope_id is not None:
        payload["scope_id"] = scope_id
    if any(value is not None for value in step_seconds):
        payload["seconds"] = step_seconds
    failures = _failures_payload(lines, plan["steps"])
    if failures is not None:
        payload["failures"] = failures
    return checked_evidence(payload)


def _same(line: dict, held: dict | None) -> bool:
    if held is None or held.get("v", 0) < line["v"]:
        return False
    keys = ("started", "tree", "tree_at_end", "head", "clean", "node", "status", "steps")
    return (
        all(line[key] == held[key] for key in keys)
        and line.get("base") == held.get("base")
        and line.get("scope_id") == held.get("scope_id")
        and line.get("seconds") == held.get("seconds")
        and line.get("failures") == held.get("failures")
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
        # A `failures`-only run (e.g., verify failed before startRun or another command ran)
        # is ignored silently rather than counted as unreadable.
        if all(line.get("kind") == "failures" for line in lines):
            continue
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
