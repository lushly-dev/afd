"""Decision lookup and draft-file writer for `gate-outcome-replay` (lushly-dev/afd#3491).

Reads standing format-2 workflow decisions on a replay target, and with `decision_out` drafts a
sealed format-2 decision entry under `scripts/policy/gate-decisions/` (through
`scripts/gate-decisions.mjs` when present in the repository, or sealed identically with
`decisions.digest_of` otherwise).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from afd import CommandResult, error

from botcore.commands.gate_outcome.checks import WORKFLOWS
from botcore.commands.gate_outcome.decisions import (
    FOLDER as DECISIONS_FOLDER,
)
from botcore.commands.gate_outcome.decisions import (
    FORMAT as DECISIONS_FORMAT,
)
from botcore.commands.gate_outcome.decisions import (
    WORKFLOW_KINDS,
    digest_of,
    problem,
    read_decisions,
)

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.replay import JobMatcher, WorkflowTrigger

_DECISION_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_NODE_SECONDS = 30.0
_DEFAULT_LOOK_AGAIN_DAYS = 90

_COMMON_HEAD = ("format", "id", "kind", "date", "target")
_COMMON_TAIL = ("files", "evidence", "expected", "look_again", "replaces", "digest")
_OWN_FIELDS: dict[str, tuple[str, ...]] = {
    "trigger-narrowed": ("approved", "replay"),
    "moved-to-daily": ("schedule", "approved", "replay"),
}


def standing_decisions(root: Path, wf_file: str, job_matcher: JobMatcher | None) -> list[dict]:
    """Standing format-2 decisions covering `wf_file` (and `job_matcher`, when set)."""
    decisions = read_decisions(root)
    out: list[dict] = []
    entries = sorted(decisions.entries, key=lambda e: (e.data["date"], e.id), reverse=True)
    for entry in entries:
        if not entry.standing or entry.kind not in WORKFLOW_KINDS:
            continue
        target = entry.data.get("target")
        if not isinstance(target, dict) or target.get("workflow") != wf_file:
            continue
        target_job = target.get("job")
        if job_matcher is None:
            if target_job is not None:
                continue
        elif target_job is not None and not (
            job_matcher.matches_job_name(target_job)
            or (
                job_matcher.exact_leg
                and (
                    target_job == job_matcher.yaml_id
                    or job_matcher.query.startswith(f"{target_job} (")
                )
            )
        ):
            continue
        out.append(
            {
                "decision": entry.id,
                "kind": entry.kind,
                "date": entry.data["date"],
                "look_again": entry.data["look_again"],
                "expected": entry.data["expected"],
            }
        )
    return out


def _seal_entry(entry: dict) -> dict:
    ordered: dict = {}
    kind = entry["kind"]
    for key in (*_COMMON_HEAD, *_OWN_FIELDS[kind], *_COMMON_TAIL):
        if key != "digest" and key in entry:
            ordered[key] = entry[key]
    ordered["digest"] = digest_of(ordered)
    return ordered


def write_decision_draft(  # noqa: C901, PLR0911, PLR0912, PLR0913 - structured draft writer
    root: Path,
    decision_out: str,
    wf_file: str,
    job: str | None,
    proposed: dict,
    days: int,
    runs_considered: int,
    runs_skipped: int,
    minutes: int,
    failure_count: int,
    not_replayed: int,
    branch_trigger: WorkflowTrigger | None,
    base_trigger: WorkflowTrigger | None,
    now: datetime,
) -> tuple[str | None, CommandResult[dict] | None]:
    """Validate `decision_out` and write a draft format-2 decision entry."""
    root_real = root.resolve()
    raw_path = Path(decision_out)
    candidate = raw_path if raw_path.is_absolute() else root_real / raw_path
    if candidate.is_symlink():
        return None, error(
            "INVALID_INPUT",
            f"decision_out {decision_out!r} is a symbolic link; decision files must be regular "
            "files",
            suggestion="Pass a regular file path under scripts/policy/gate-decisions/<id>.json",
        )
    target = candidate.resolve()
    try:
        rel = target.relative_to(root_real).as_posix()
    except ValueError:
        return None, error(
            "INVALID_INPUT",
            f"decision_out {decision_out!r} is outside the repository root",
            suggestion="Pass a path inside scripts/policy/gate-decisions/<id>.json",
        )
    cur_dir = root_real
    for part in Path(DECISIONS_FOLDER).parts:
        cur_dir = cur_dir / part
        if cur_dir.is_symlink():
            return None, error(
                "INVALID_INPUT",
                f"{DECISIONS_FOLDER} contains symbolic link {part!r}; decision files must live "
                "in a real directory",
                suggestion=f"Replace symbolic link {part!r} with a real directory under "
                f"{DECISIONS_FOLDER}",
            )
    default_dir = (root_real / DECISIONS_FOLDER).resolve()
    if target.parent != default_dir:
        return None, error(
            "INVALID_INPUT",
            f"decision_out {rel!r} must live directly inside {DECISIONS_FOLDER}/",
            suggestion=f"Pass a path under {DECISIONS_FOLDER}/<id>.json",
        )
    if not target.name.endswith(".json"):
        return None, error(
            "INVALID_INPUT",
            f"decision_out {rel!r} must end with .json",
            suggestion="Name the decision file '<id>.json' under scripts/policy/gate-decisions/",
        )
    ident = target.stem
    if not _DECISION_ID.fullmatch(ident) or len(ident) > 80:  # noqa: PLR2004
        return None, error(
            "INVALID_INPUT",
            f"decision_out file stem {ident!r} is not a valid decision id",
            suggestion="Use lowercase letters and digits joined by hyphens, for example "
            "'shed-documents-trigger.json'",
        )
    if target.exists():
        return None, error(
            "INVALID_INPUT",
            f"{rel} already exists; a decision is replaced by a new file, never overwritten",
            suggestion="Choose a new decision file name (and pass --replaces when replacing)",
        )
    if (
        "events" in proposed
        and "paths" not in proposed
        and "schedule" in proposed["events"]
        and "pull_request" not in proposed["events"]
        and "merge_group" not in proposed["events"]
    ):
        kind = "moved-to-daily"
    else:
        kind = "trigger-narrowed"
    replay_obj: dict = {
        "days": days,
        "runs_considered": runs_considered,
        "runs_skipped": runs_skipped,
        "minutes": minutes,
        "failures": failure_count,
        "not_replayed": not_replayed,
    }
    if "paths" in proposed:
        replay_obj["paths"] = list(proposed["paths"])
    if "events" in proposed:
        replay_obj["events"] = list(proposed["events"])
    today_str = now.date().isoformat()
    look_again_str = (now.date() + timedelta(days=_DEFAULT_LOOK_AGAIN_DAYS)).isoformat()
    evidence = [
        f"gate-outcome-replay over {days} days: {runs_skipped}/{runs_considered} runs skipped, "
        f"{minutes} minutes, {failure_count} failures delayed, {not_replayed} not replayed"
    ]
    expected = (
        f"Skip about {runs_skipped} runs ({minutes} min) per {days}d without delaying catches"
    )
    schedule: str | None = None
    if kind == "moved-to-daily":
        scheds = (branch_trigger.schedules if branch_trigger else ()) or (
            base_trigger.schedules if base_trigger else ()
        )
        if not scheds:
            return None, error(
                "INVALID_INPUT",
                f"Cannot draft a moved-to-daily decision because {wf_file} has no on.schedule "
                "trigger",
                suggestion=f"Add an on.schedule cron trigger to {WORKFLOWS}{wf_file} before "
                "drafting a moved-to-daily decision",
            )
        schedule = scheds[0]

    draft_job = None if "paths" in proposed else job
    # Use scripts/gate-decisions.mjs directly when present in the repository.
    script = root_real / "scripts" / "gate-decisions.mjs"
    node = shutil.which("node")
    if script.is_file() and node and default_dir.is_dir():
        args = [
            node,
            str(script),
            "add",
            kind,
            "--id",
            ident,
            "--workflow",
            wf_file,
            "--evidence",
            evidence[0],
            "--expected",
            expected,
            "--look-again",
            f"{_DEFAULT_LOOK_AGAIN_DAYS}d",
            "--approved-by",
            "pending-owner",
            "--approved-at",
            today_str,
            "--approved-how",
            "drafted by gate-outcome-replay; confirm with owner before merge",
            "--replay",
            json.dumps(replay_obj, separators=(",", ":")),
        ]
        if draft_job is not None:
            args.extend(["--job", draft_job])
        if schedule is not None:
            args.extend(["--schedule", schedule])
        try:
            done = subprocess.run(  # noqa: S603 - fixed script path and argument list
                args,
                cwd=root_real,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=_NODE_SECONDS,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return None, error(
                "INVALID_INPUT",
                f"scripts/gate-decisions.mjs could not draft {rel}: {exc}",
                suggestion="Check Node and scripts/gate-decisions.mjs, then run replay again",
            )
        if done.returncode != 0:
            msg = (done.stderr or done.stdout or "unknown error").strip()
            return None, error(
                "INVALID_INPUT",
                f"scripts/gate-decisions.mjs refused {rel}: {msg}",
                suggestion="Fix the workflow or replay inputs reported above and run replay again",
            )
        return rel, None

    # Python fallback when scripts/gate-decisions.mjs is absent (matches checkEntries rules).
    for standing in read_decisions(root_real).entries:
        if not standing.standing or standing.kind not in WORKFLOW_KINDS:
            continue
        starget = standing.data.get("target")
        if (
            isinstance(starget, dict)
            and starget.get("workflow") == wf_file
            and starget.get("job") == draft_job
            and starget.get("check") is None
        ):
            return None, error(
                "INVALID_INPUT",
                f"Standing decision {standing.id!r} already covers this target; replace it "
                f"with --replaces {standing.id}",
                suggestion="Use scripts/gate-decisions.mjs add --replaces "
                f"{standing.id} to supersede the standing decision",
            )

    target_obj: dict = {"workflow": wf_file}
    if draft_job is not None:
        target_obj["job"] = draft_job
    raw_entry: dict = {
        "format": DECISIONS_FORMAT,
        "id": ident,
        "kind": kind,
        "date": today_str,
        "target": target_obj,
        "approved": {
            "by": "pending-owner",
            "at": today_str,
            "how": "drafted by gate-outcome-replay; confirm with owner before merge",
        },
        "replay": replay_obj,
        "files": [f"{WORKFLOWS}{wf_file}"],
        "evidence": evidence,
        "expected": expected,
        "look_again": look_again_str,
        "replaces": None,
    }
    if schedule is not None:
        raw_entry["schedule"] = schedule
    sealed = _seal_entry(raw_entry)
    why = problem(target.name, sealed)
    if why is not None:
        return None, error(
            "INVALID_INPUT",
            f"Draft decision {rel} failed validation: {why}",
            suggestion="Check the workflow name and replay parameters",
        )
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(sealed, indent="\t") + "\n", encoding="utf-8")
    os.replace(tmp, target)
    return rel, None
