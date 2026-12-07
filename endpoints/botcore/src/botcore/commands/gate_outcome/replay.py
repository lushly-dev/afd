"""`gate-outcome-replay`: replay a proposed workflow path filter, event change, or working-tree
workflow diff over collected CI and local history before deciding (Phase 4B, lushly-dev/afd#3491).

Reads the gate outcome record and working-tree workflow YAML, runs git, and with `decision_out`
drafts a format-2 gate decision JSON file holding the replay's inputs and figures (by running
`scripts/gate-decisions.mjs` when present in the repository, or sealed identically with
`decisions.digest_of` otherwise).
"""

from __future__ import annotations

import difflib
import re
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import yaml
from afd import CommandResult, error, success

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.disk.settings import SettingsError
from botcore.commands.disk.steps import run_blocking
from botcore.commands.gate_outcome import record as record_module
from botcore.commands.gate_outcome.checks import (
    WORKFLOWS,
    Job,
    Known,
    default_ref,
    path_matches,
    read_known,
)
from botcore.commands.gate_outcome.collect import (
    MAX_DAYS,
    NOT_RUN,
    no_workspace,
    record_unavailable,
    workspace_repo,
)
from botcore.commands.gate_outcome.pairs import held_since, held_unpaired
from botcore.commands.gate_outcome.pairs_diff import PAIR_LABELS
from botcore.commands.gate_outcome.pairs_schema import dedupe_pairs
from botcore.commands.gate_outcome.record import (
    Record,
    day_of,
    load_record,
    parse_time,
    repo_folder,
    state_dir,
)
from botcore.commands.gate_outcome.replay_draft import (
    standing_decisions as _standing_decisions,
)
from botcore.commands.gate_outcome.replay_draft import (
    write_decision_draft as _write_decision_draft,
)
from botcore.commands.gate_outcome.report import (
    EVENTS,
    MIN_RATE,
    WALL_CAP,
    _file,
    _known_workflows,
    by_run,
    verdict_workflows,
)
from botcore.commands.gate_outcome.report_checks import observed_jobs, verify_outcomes
from botcore.commands.gate_outcome.report_evidence import source_status
from botcore.commands.gate_outcome.report_pairs import CATCH_LABELS
from botcore.commands.gate_outcome.workflow_expr import allowed_events_for_expr
from botcore.commands.skill_usage.collect import settings_refused
from botcore.commands.skill_usage.store import InvalidMachine, local

# Pattern syntax `scripts/merge-group-contract.mjs` refuses because the queue job does not read it.
UNSUPPORTED_GLOB = re.compile(r"[?+\[\]{}\\]")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_WORKFLOW_FILE = re.compile(r"[A-Za-z0-9._-]+\.ya?ml")
_GIT_SECONDS = 30.0
_PATH_EVENTS = frozenset({"pull_request", "merge_group"})
_FAILED_CONCLUSIONS = frozenset({"failure", "timed_out", "startup_failure"})


@dataclass(frozen=True)
class WorkflowTrigger:
    """Trigger events, schedule crons, pull_request paths, and job metadata from one YAML file."""

    events: frozenset[str]
    schedules: tuple[str, ...]
    paths: list[str] | None
    paths_ignore: list[str] | None
    jobs: dict[str, tuple[str, str | None]]  # job_id -> (display_name, if_expr)


def parse_workflow_trigger(text: str | None) -> WorkflowTrigger | None:
    """Parse one workflow YAML's trigger events, schedules, pull_request paths, and job `if:`."""
    if text is None:
        return None
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return None
    if not isinstance(data, dict):
        return None
    raw_on = data.get("on", data.get(True))
    events: set[str] = set()
    schedules: list[str] = []
    paths: list[str] | None = None
    paths_ignore: list[str] | None = None
    if isinstance(raw_on, str):
        events.add(raw_on)
    elif isinstance(raw_on, list):
        events.update(str(item) for item in raw_on)
    elif isinstance(raw_on, dict):
        for ev, cfg in raw_on.items():
            ev_name = str(ev)
            events.add(ev_name)
            if ev_name == "schedule" and isinstance(cfg, list):
                for entry in cfg:
                    if isinstance(entry, dict) and isinstance(entry.get("cron"), str):
                        cron = entry["cron"].strip()
                        if cron:
                            schedules.append(cron)
            elif ev_name == "pull_request" and isinstance(cfg, dict):
                raw_paths = cfg.get("paths")
                if isinstance(raw_paths, list):
                    paths = [str(p) for p in raw_paths]
                raw_ign = cfg.get("paths-ignore")
                if isinstance(raw_ign, list):
                    paths_ignore = [str(p) for p in raw_ign]
    jobs: dict[str, tuple[str, str | None]] = {}
    raw_jobs = data.get("jobs")
    if isinstance(raw_jobs, dict):
        for jid, spec in raw_jobs.items():
            if not isinstance(spec, dict):
                continue
            jname = spec.get("name")
            display = jname.strip() if isinstance(jname, str) and jname.strip() else str(jid)
            raw_if = spec.get("if")
            cond = str(raw_if).strip() if raw_if is not None else None
            jobs[str(jid)] = (display, cond)
    return WorkflowTrigger(
        events=frozenset(events & set(EVENTS)),
        schedules=tuple(schedules),
        paths=paths,
        paths_ignore=paths_ignore,
        jobs=jobs,
    )


def _effective_job_events(trigger: WorkflowTrigger, job_key: str) -> frozenset[str] | None:
    """Effective CI events a job runs on, via boolean AST evaluation over `if:` clauses.

    Returns None when the job's `if:` expression cannot be statically evaluated into CI events.
    """
    info = trigger.jobs.get(job_key)
    if info is None:
        return frozenset()
    if not info[1]:
        return frozenset(trigger.events)
    allowed = allowed_events_for_expr(info[1], trigger.events, trigger.schedules)
    if allowed is None:
        return None
    return frozenset(ev for ev in allowed if ev in EVENTS)


def is_queue_job(job_name: str, trigger: WorkflowTrigger | None = None) -> bool:
    """Whether `job_name` is the merge-queue path-gate job defined by merge-group-contract.mjs."""
    norm = job_name.strip().lower()
    if norm in ("queue", "merge queue paths"):
        return True
    if norm.startswith(("queue /", "merge queue paths /")):
        return True
    if trigger is not None and "queue" in trigger.jobs:
        display = trigger.jobs["queue"][0].strip().lower()
        if norm == display or norm.startswith(f"{display} /"):
            return True
    return False


def merge_group_gated_ran(
    run: dict, record: Record, trigger: WorkflowTrigger | None = None
) -> bool | None:
    """For a `merge_group` run, whether any non-`queue` gated job actually ran.

    Returns True when the workflow has no queue job (ordinary merge_group run) or when at least
    one non-queue job ran; False when a queue job ran and every gated job was skipped; None when
    the workflow is queue-gated but this run has no collected steps/shape.
    """
    has_queue_yaml = trigger is not None and "queue" in trigger.jobs
    steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
    shape = record.shapes.get(steps["shape"]) if steps and steps.get("shape") else None
    if steps is None or shape is None:
        return None if has_queue_yaml else True
    jobs = shape.get("jobs") or []
    has_queue_shape = any(is_queue_job(jname, trigger) for jname, _ in jobs)
    if not has_queue_yaml and not has_queue_shape:
        return True
    for place, (jname, _step_names) in enumerate(jobs):
        if is_queue_job(jname, trigger):
            continue
        if _job_ran_in_attempt(steps, shape, place):
            return True
    return False


def _validate_paths(paths: object) -> CommandResult[dict] | None:
    if not isinstance(paths, list) or not paths or not all(isinstance(p, str) for p in paths):
        return error(
            "VALIDATION_ERROR",
            "paths must be a non-empty list of path filter strings",
            suggestion="Pass paths as a list of patterns, for example "
            "['endpoints/shed/**', '!endpoints/shed/**/*.md']",
        )
    for pattern in paths:
        if not pattern or pattern == "!" or _CONTROL.search(pattern):
            return error(
                "INVALID_INPUT",
                f"Invalid path filter {pattern!r}",
                suggestion="Use non-empty path patterns with *, ** and an optional leading !, "
                "such as 'packages/beds/**'",
            )
        body = pattern[1:] if pattern.startswith("!") else pattern
        if UNSUPPORTED_GLOB.search(body):
            return error(
                "INVALID_INPUT",
                f"The path filter {pattern!r} uses pattern syntax the merge queue job cannot read",
                suggestion="The merge queue job supports only *, ** and a leading ! "
                "(no ?, +, [], {} or \\); expand brace patterns into separate entries such as "
                "'packages/beds/**'",
            )
    return None


def _check_inputs(  # noqa: PLR0911, PLR0913 - one refusal per input
    workflow: object,
    days: object,
    job: object,
    paths: object,
    events: object,
    from_branch: object,
    decision_out: object,
) -> CommandResult[dict] | None:
    if type(days) is not int or not 1 <= days <= MAX_DAYS:
        return error(
            "VALIDATION_ERROR",
            f"days must be a whole number from 1 to {MAX_DAYS}",
            suggestion="Pass days from 1 to 365, for example 60",
        )
    if not isinstance(workflow, str) or not workflow.strip():
        return error(
            "VALIDATION_ERROR",
            "workflow must be a non-empty workflow file or name",
            suggestion="Pass workflow as its file (such as shed.yml) or display name",
        )
    if job is not None and (not isinstance(job, str) or not job.strip()):
        return error(
            "VALIDATION_ERROR",
            "job must be a non-empty job id or name",
            suggestion="Pass job as its id or name in the workflow, or leave it out",
        )
    if type(from_branch) is not bool:
        return error(
            "VALIDATION_ERROR",
            "from_branch must be true or false",
            suggestion="Pass from_branch: true to replay the working tree's workflow diff",
        )
    if decision_out is not None and (not isinstance(decision_out, str) or not decision_out.strip()):
        return error(
            "VALIDATION_ERROR",
            "decision_out must be a non-empty path inside the repository",
            suggestion="Pass decision_out such as "
            "'scripts/policy/gate-decisions/shed-documents-trigger.json'",
        )
    given = int(paths is not None) + int(events is not None) + int(from_branch)
    if given == 0:
        return error(
            "INVALID_INPUT",
            "No proposal was given to replay",
            suggestion="Pass one of paths, events, or from_branch: true",
        )
    if given > 1:
        return error(
            "INVALID_INPUT",
            "Only one proposal can be replayed in one call (paths, events, or from_branch)",
            suggestion="Pass only one of paths, events, or from_branch "
            "(use from_branch to replay the branch's combined workflow diff)",
        )
    if paths is not None:
        if job is not None:
            return error(
                "INVALID_INPUT",
                "Cannot combine job with paths: a pull_request.paths filter skips the whole "
                "workflow, not a single job",
                suggestion="Drop job when replaying paths (a path filter skips every job in the "
                "workflow), or pass events instead for a job-level event change",
            )
        refused = _validate_paths(paths)
        if refused is not None:
            return refused
    if events is not None:
        if (
            not isinstance(events, list)
            or not events
            or not all(isinstance(e, str) and e in EVENTS for e in events)
        ):
            return error(
                "VALIDATION_ERROR",
                f"events must be a non-empty list drawn from {', '.join(EVENTS)}",
                suggestion=f"Pass events from: {', '.join(EVENTS)}, for example ['schedule']",
            )
    return None


@dataclass
class JobMatcher:
    """Matches a user-supplied `job` against YAML job ids, known jobs, shape names, and checks."""

    query: str
    yaml_id: str | None
    known_jobs: list[Job]
    display_names: set[str]
    exact_leg: bool = False

    def matches_job_name(self, name: str) -> bool:
        if name == self.query or name in self.display_names:
            return True
        if self.exact_leg:
            return False
        if self.yaml_id is not None and (
            name == self.yaml_id or name.startswith(f"{self.yaml_id} (")
        ):
            return True
        for display in self.display_names:
            if name.startswith(f"{display} ("):
                return True
        return any(known_job.fits(name) for known_job in self.known_jobs)

    def matches_check_id(self, wf_file: str, cid: str) -> bool:
        prefix = f"{wf_file} / "
        if not cid.startswith(prefix):
            return False
        rest = cid[len(prefix) :]
        parts = rest.split(" / ")
        if len(parts) < 2:  # noqa: PLR2004
            return self.matches_job_name(rest)
        return any(self.matches_job_name(" / ".join(parts[:k])) for k in range(1, len(parts)))


def _resolve_workflow(
    workflow: str, record: Record, known: Known | None
) -> tuple[str | None, CommandResult[dict] | None]:
    wf_map = _known_workflows(record, known)
    matched = wf_map.get(workflow.lower())
    if matched:
        files = sorted({_file(p) for p in matched})
        return files[0], None
    candidates: set[str] = set()
    if known:
        candidates.update(known.files)
    for line in record.runs.values():
        candidates.add(_file(line["workflow"]))
        candidates.add(line["name"])
    for line in record.folds.values():
        if line["kind"] == "folded-workflow":
            candidates.add(_file(line["workflow"]))
            candidates.add(line["name"])
    close = difflib.get_close_matches(workflow, sorted(candidates), n=5, cutoff=0.4)
    count = len(
        (known.files if known else set())
        | {_file(line["workflow"]) for line in record.runs.values()}
    )
    return None, error(
        "INVALID_INPUT",
        f"No workflow '{workflow}' is known or on record",
        suggestion=(f"Closest: {', '.join(close)}. " if close else "")
        + f"{count} workflows are known; pass one by its file (such as shed.yml) or name",
    )


def _resolve_job(  # noqa: C901, PLR0912 - job id, display, and concrete matrix-leg matching
    wf_file: str,
    job_query: str,
    trigger: WorkflowTrigger | None,
    known: Known | None,
    record: Record,
) -> tuple[JobMatcher | None, CommandResult[dict] | None]:
    yaml_id: str | None = None
    display_names: set[str] = set()
    candidates: set[str] = set()
    exact_leg = False
    if trigger is not None:
        for jid, (display, _cond) in trigger.jobs.items():
            candidates.add(jid)
            candidates.add(display)
            if job_query in (jid, display):
                yaml_id = jid
                display_names.add(jid)
                display_names.add(display)
    matched_known: list[Job] = []
    if known is not None:
        for kj in known.jobs:
            if kj.file != wf_file:
                continue
            candidates.add(kj.template)
            candidates.update(kj.legs)
            if yaml_id is None and job_query != kj.template and kj.fits(job_query):
                exact_leg = True
                display_names.add(job_query)
                if trigger is not None:
                    for jid, (display, _cond) in trigger.jobs.items():
                        if kj.template in (jid, display):
                            yaml_id = jid
                            break
            elif (
                kj.template == job_query
                or kj.template in display_names
                or any(leg in display_names for leg in kj.legs)
            ):
                matched_known.append(kj)
                display_names.add(kj.template)
                display_names.update(kj.legs)
    seen_shape_jobs: set[str] = set()
    for shape in record.shapes.values():
        if _file(shape["workflow"]) == wf_file:
            for jname, _ in shape["jobs"]:
                seen_shape_jobs.add(jname)
                candidates.add(jname)
    if not display_names and not matched_known and job_query in seen_shape_jobs:
        display_names.add(job_query)
        exact_leg = True
    if not display_names and not matched_known:
        close = difflib.get_close_matches(job_query, sorted(candidates), n=5, cutoff=0.4)
        return None, error(
            "INVALID_INPUT",
            f"No job '{job_query}' is known in {wf_file}",
            suggestion=(f"Closest: {', '.join(close)}. " if close else "")
            + f"{wf_file} has {len(candidates)} known job names",
        )
    return JobMatcher(job_query, yaml_id, matched_known, display_names, exact_leg=exact_leg), None


def _show_default_workflow(
    root: Path, wf_file: str, *, use_merge_base: bool = False
) -> tuple[str | None, str | None]:
    found = default_ref(root)
    if found is None:
        return None, None
    ref, commit = found
    target_commit = commit
    if use_merge_base:
        try:
            mb = git_out(root, "merge-base", "HEAD", commit, timeout=_GIT_SECONDS).strip()
            if mb:
                target_commit = mb
        except GitError:
            pass
    try:
        text = git_out(root, "show", f"{target_commit}:{WORKFLOWS}{wf_file}", timeout=_GIT_SECONDS)
    except GitError:
        return ref, None
    return ref, text


def _read_from_branch(  # noqa: PLR0911 - clear refusal per validation branch
    root: Path,
    wf_file: str,
    job_matcher: JobMatcher | None,
    base_trigger: WorkflowTrigger | None,
    base_ref: str | None,
) -> tuple[list[str] | None, list[str] | None, WorkflowTrigger | None, CommandResult[dict] | None]:
    if not _WORKFLOW_FILE.fullmatch(wf_file):
        return (
            None,
            None,
            None,
            error(
                "INVALID_INPUT",
                f"Workflow {wf_file!r} is not a valid workflow file name under {WORKFLOWS}",
                suggestion="Pass a workflow file name such as 'shed.yml'",
            ),
        )
    wf_root = (root / WORKFLOWS).resolve()
    branch_path = (wf_root / wf_file).resolve()
    try:
        branch_path.relative_to(wf_root)
    except ValueError:
        return (
            None,
            None,
            None,
            error(
                "INVALID_INPUT",
                f"Workflow {wf_file!r} escapes {WORKFLOWS}",
                suggestion="Pass a workflow file name inside .github/workflows/",
            ),
        )
    if not branch_path.is_file():
        return (
            None,
            None,
            None,
            error(
                "INVALID_INPUT",
                f"Working tree has no {WORKFLOWS}{wf_file} to replay with from_branch",
                suggestion="Run from a branch whose working tree holds the modified workflow file",
            ),
        )
    try:
        branch_text = branch_path.read_text(encoding="utf-8")
    except OSError as exc:
        return (
            None,
            None,
            None,
            error(
                "INVALID_INPUT",
                f"Could not read {WORKFLOWS}{wf_file}: {exc}",
                suggestion="Check that the workflow file in the working tree is readable",
            ),
        )
    branch_trigger = parse_workflow_trigger(branch_text)
    if branch_trigger is None:
        return (
            None,
            None,
            None,
            error(
                "INVALID_INPUT",
                f"{WORKFLOWS}{wf_file} in the working tree is not valid workflow YAML",
                suggestion="Fix the YAML syntax in the workflow file before replaying",
            ),
        )
    proposed_paths: list[str] | None = None
    proposed_events: list[str] | None = None
    base_paths = base_trigger.paths if base_trigger else None
    if branch_trigger.paths != base_paths and branch_trigger.paths is not None:
        if job_matcher is not None:
            return (
                None,
                None,
                branch_trigger,
                error(
                    "INVALID_INPUT",
                    f"Cannot combine job with a pull_request.paths change in {WORKFLOWS}{wf_file}: "
                    "a path filter skips the whole workflow, not a single job",
                    suggestion="Drop job when replaying a workflow path filter change with "
                    "from_branch, or revert the pull_request.paths edit to replay only the job",
                ),
            )
        refused = _validate_paths(branch_trigger.paths)
        if refused is not None:
            return None, None, branch_trigger, refused
        proposed_paths = list(branch_trigger.paths)
    if job_matcher is not None and job_matcher.yaml_id is not None:
        if job_matcher.yaml_id not in branch_trigger.jobs:
            return (
                None,
                None,
                branch_trigger,
                error(
                    "INVALID_INPUT",
                    f"Job {job_matcher.yaml_id!r} is not in the branch's {WORKFLOWS}{wf_file} "
                    "(it may have been removed or renamed)",
                    suggestion="Pass `events` explicitly to replay retiring the job, or keep the "
                    "job key in the branch workflow when using from_branch",
                ),
            )
        base_ev = (
            _effective_job_events(base_trigger, job_matcher.yaml_id)
            if base_trigger
            else frozenset()
        )
        branch_ev = _effective_job_events(branch_trigger, job_matcher.yaml_id)
        if base_ev is None or branch_ev is None:
            return (
                None,
                None,
                branch_trigger,
                error(
                    "INVALID_INPUT",
                    f"Job {job_matcher.yaml_id!r} in {WORKFLOWS}{wf_file} has an `if:` "
                    "expression whose events cannot be statically evaluated",
                    suggestion="Pass `events` explicitly (for example ['schedule']) to replay "
                    "this job's event change",
                ),
            )
        if branch_ev != base_ev:
            proposed_events = sorted(branch_ev)
    else:
        base_ev = base_trigger.events if base_trigger else frozenset()
        if branch_trigger.events != base_ev:
            proposed_events = sorted(branch_trigger.events)
    if proposed_paths is None and proposed_events is None:
        base_ignore = base_trigger.paths_ignore if base_trigger else None
        if branch_trigger.paths_ignore != base_ignore:
            return (
                None,
                None,
                branch_trigger,
                error(
                    "INVALID_INPUT",
                    f"{WORKFLOWS}{wf_file} changed pull_request.paths-ignore, which the merge "
                    "queue contract and replay do not evaluate directly",
                    suggestion="Express the filter with pull_request.paths (using leading '!' "
                    "negations) or pass `paths` directly to gate-outcome-replay",
                ),
            )
        if job_matcher is None and base_trigger is not None:
            changed_if_jobs = sorted(
                jid
                for jid, (_jname, cond) in branch_trigger.jobs.items()
                if base_trigger.jobs.get(jid, (None, None))[1] != cond
            )
            if changed_if_jobs:
                listed = ", ".join(changed_if_jobs)
                return (
                    None,
                    None,
                    branch_trigger,
                    error(
                        "INVALID_INPUT",
                        f"{WORKFLOWS}{wf_file} changed job `if:` condition(s) ({listed}) but no "
                        "workflow-level trigger paths or events",
                        suggestion=f"Pass job (for example job={changed_if_jobs[0]!r}) with "
                        "from_branch=True to replay a job-level event change",
                    ),
                )
        return (
            None,
            None,
            branch_trigger,
            error(
                "INVALID_INPUT",
                f"{WORKFLOWS}{wf_file} in the working tree has no trigger path or event change "
                f"compared with {base_ref or 'the default branch'}",
                suggestion="Edit the workflow trigger in the working tree first, or pass "
                "paths or events directly",
            ),
        )
    return proposed_paths, proposed_events, branch_trigger, None


def _run_job_places(
    run: dict, record: Record, job_matcher: JobMatcher
) -> tuple[list[int], dict | None, dict | None]:
    """Matching job indices in `shape["jobs"]` for `run`, plus `(steps, shape)`."""
    steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
    if steps is None or not steps.get("shape"):
        return [], steps, None
    shape = record.shapes.get(steps["shape"])
    if shape is None:
        return [], steps, None
    places = [
        place
        for place, (jname, _steps) in enumerate(shape["jobs"])
        if job_matcher.matches_job_name(jname)
    ]
    return places, steps, shape


def _job_ran_in_attempt(steps: dict, shape: dict, place: int) -> bool:
    from botcore.commands.gate_outcome.checks import housekeeping

    ends = steps.get("conclusions")
    if ends is None:
        return True
    if place >= len(ends):
        return False
    job_end, step_ends = ends[place]
    if job_end == "skipped":
        return False
    if job_end is not None:
        return True
    step_names = shape["jobs"][place][1] if place < len(shape["jobs"]) else []
    for idx, end in enumerate(step_ends):
        sname = step_names[idx] if idx < len(step_names) else ""
        if sname and housekeeping(sname, step_names):
            continue
        if end not in ("skipped", None):
            return True
    return False


def _job_failed_in_attempt(steps: dict, place: int) -> bool:
    ends = steps.get("conclusions")
    if ends is None or place >= len(ends):
        return False
    job_end, step_ends = ends[place]
    return job_end in ("failure", "timed_out") or any(
        end in ("failure", "timed_out") for end in step_ends
    )


def _run_seconds(
    run: dict,
    record: Record,
    job_matcher: JobMatcher | None,
    *,
    exclude_queue: bool = False,
    trigger: WorkflowTrigger | None = None,
) -> float:
    """Duration in seconds of `run` (or only matching/non-queue jobs)."""
    steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
    shape = record.shapes.get(steps["shape"]) if steps and steps.get("shape") else None
    if steps is not None and shape is not None:
        seconds_list = steps.get("seconds") or []
        total = 0.0
        matched_any = False
        for place, (jname, _step_names) in enumerate(shape["jobs"]):
            if job_matcher is not None and not job_matcher.matches_job_name(jname):
                continue
            if exclude_queue and job_matcher is None and is_queue_job(jname, trigger):
                continue
            if (
                exclude_queue
                and job_matcher is None
                and not _job_ran_in_attempt(steps, shape, place)
            ):
                continue
            if place >= len(seconds_list):
                continue
            matched_any = True
            job_sec, step_secs = seconds_list[place]
            if isinstance(job_sec, (int, float)):
                total += float(job_sec)
            else:
                total += sum(float(s) for s in step_secs if isinstance(s, (int, float)))
        if matched_any or exclude_queue:
            return total
    if job_matcher is not None or exclude_queue:
        return 0.0
    created = parse_time(run.get("created"))
    updated = parse_time(run.get("updated"))
    if created is None or updated is None:
        return 0.0
    return min(max(updated - created, timedelta(0)), WALL_CAP).total_seconds()


def _other_check_failed_on_head(
    head: str,
    wf_file: str,
    job_matcher: JobMatcher | None,
    runs_by_head: dict[str, list[dict]],
    record: Record,
    verdicts: set[str],
) -> bool:
    """Whether any other non-verdict check/workflow failed on the exact same `head` SHA."""
    for run in runs_by_head.get(head, ()):
        if run["workflow"] in verdicts:
            continue
        other_wf = _file(run["workflow"])
        if other_wf != wf_file:
            if run.get("conclusion") in _FAILED_CONCLUSIONS:
                return True
            continue
        if job_matcher is None:
            continue
        # Same workflow, different job (not skipped by this job-level proposal).
        steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
        shape = record.shapes.get(steps["shape"]) if steps and steps.get("shape") else None
        if steps is None or shape is None:
            continue
        for place, (jname, _step_names) in enumerate(shape["jobs"]):
            if not job_matcher.matches_job_name(jname) and _job_failed_in_attempt(steps, place):
                return True
    return False


def _local_stats(
    record: Record,
    known: Known | None,
    wf_file: str,
    job_matcher: JobMatcher | None,
    since: datetime,
    until: datetime,
    now: datetime,
) -> tuple[dict | str, int, int]:
    """Local `pnpm verify` runs and failures matching `(wf_file, job_matcher)` in window."""
    seen = observed_jobs(record)
    runs = 0
    failed = 0
    for line in record.verifies.values():
        if line.get("status") is None:
            continue
        started = parse_time(line.get("started"))
        if started is None or not since <= started < until:
            continue
        outcomes = verify_outcomes(line, known, seen)
        matched_ran = False
        matched_failed = False
        for cid, (end, _secs, workflow, job_name, _step, _cmd) in outcomes.items():
            if _file(workflow) != wf_file:
                continue
            if job_matcher is not None and not (
                job_matcher.matches_job_name(job_name) or job_matcher.matches_check_id(wf_file, cid)
            ):
                continue
            if end in ("passed", "failed", "cancelled"):
                matched_ran = True
            if end == "failed":
                matched_failed = True
        if matched_ran:
            runs += 1
        if matched_failed:
            failed += 1
    status = source_status(record, "runs", since, until, now)
    if status == "absent" and runs == 0:
        return "absent", 0, 0
    return {"runs": runs, "failed": failed}, runs, failed


def _replay_sync(  # noqa: C901, PLR0911, PLR0912, PLR0913, PLR0915 - single replay pass
    workflow: str,
    days: int,
    job: str | None,
    paths: list[str] | None,
    events: list[str] | None,
    from_branch: bool,
    decision_out: str | None,
    now: datetime,
) -> CommandResult[dict]:
    found = workspace_repo()
    if found is None:
        return no_workspace()
    root, repo = found
    base = state_dir()
    try:
        here = local()
        record = load_record(base, repo, here)
    except (SettingsError, InvalidMachine) as exc:
        return settings_refused(exc)
    except OSError as exc:
        return record_unavailable(repo_folder(base, repo), exc)

    known = read_known(root)
    wf_file, wf_err = _resolve_workflow(workflow, record, known)
    if wf_err is not None or wf_file is None:
        return wf_err  # type: ignore[return-value]
    if record.empty:
        return error(
            "NOT_COLLECTED",
            f"No machine's gate outcome record holds {repo} yet",
            suggestion="Run gate-outcome-collect with sources: [ci, runs] first",
        )

    base_ref, base_text = _show_default_workflow(root, wf_file, use_merge_base=from_branch)
    base_trigger = parse_workflow_trigger(base_text)

    job_matcher: JobMatcher | None = None
    if job is not None:
        job_matcher, job_err = _resolve_job(wf_file, job, base_trigger, known, record)
        if job_err is not None:
            return job_err

    proposed_paths: list[str] | None = list(paths) if paths is not None else None
    proposed_events: list[str] | None = list(dict.fromkeys(events)) if events is not None else None
    branch_trigger: WorkflowTrigger | None = None
    if from_branch:
        proposed_paths, proposed_events, branch_trigger, br_err = _read_from_branch(
            root, wf_file, job_matcher, base_trigger, base_ref
        )
        if br_err is not None:
            return br_err

    proposed: dict = {}
    if proposed_paths is not None:
        proposed["paths"] = proposed_paths
    if proposed_events is not None:
        proposed["events"] = proposed_events

    verdicts, warnings = verdict_workflows(root, record)
    if proposed_events is not None and "schedule" in proposed_events:
        active_trigger = branch_trigger or base_trigger
        if active_trigger is not None and not active_trigger.schedules:
            warnings.append(
                f"{wf_file} has no on.schedule trigger yet; add a schedule before moving a job "
                "to daily"
            )

    last = now.date()
    first = last - timedelta(days=days - 1)
    since = datetime(first.year, first.month, first.day, tzinfo=UTC)
    until = since + timedelta(days=days)

    head_bases: dict[str, set[str]] = {}
    for line in record.runs.values():
        if line.get("head") and line.get("base"):
            head_bases.setdefault(line["head"], set()).add(line["base"])
    inferred_base = {h: next(iter(bs)) for h, bs in head_bases.items() if len(bs) == 1}

    all_runs_by_id = by_run(record)
    all_latest: list[dict] = []
    runs_by_head: dict[str, list[dict]] = {}
    runs_by_event_head: dict[tuple[str, str], list[dict]] = {}
    for held in all_runs_by_id.values():
        latest = held[max(held)]
        created = parse_time(latest.get("created"))
        if created is None or not since <= created < until:
            continue
        if latest["status"] != "completed" or latest["event"] not in EVENTS:
            continue
        if latest["conclusion"] in NOT_RUN:
            continue
        all_latest.append(latest)
        if latest.get("head"):
            runs_by_head.setdefault(latest["head"], []).append(latest)
            runs_by_event_head.setdefault((latest["event"], latest["head"]), []).append(latest)

    active_trigger = branch_trigger or base_trigger
    has_queue = (branch_trigger is not None and "queue" in branch_trigger.jobs) or (
        base_trigger is not None and "queue" in base_trigger.jobs
    )
    path_only = proposed_paths is not None and proposed_events is None
    runs_considered = 0
    not_replayed = 0
    skipped_runs: list[dict] = []
    folded_skipped = 0
    saved_seconds = 0.0
    ci_failures_in_scope = 0

    for run in all_latest:
        if _file(run["workflow"]) != wf_file:
            continue
        if path_only and run["event"] not in _PATH_EVENTS:
            continue
        if job_matcher is not None:
            places, steps, shape = _run_job_places(run, record, job_matcher)
            if steps is None or shape is None:
                runs_considered += 1
                not_replayed += 1
                continue
            ran_places = [p for p in places if _job_ran_in_attempt(steps, shape, p)]
            if not ran_places:
                continue
            held_attempts = all_runs_by_id.get(run["run"], {})
            if any(
                (att_steps := record.steps.get(f"steps:{att['run']}:{att['attempt']}")) is not None
                and (
                    att_shape := record.shapes.get(att_steps["shape"])
                    if att_steps.get("shape")
                    else None
                )
                is not None
                and any(
                    _job_failed_in_attempt(att_steps, p)
                    for p, (jn, _) in enumerate(att_shape["jobs"])
                    if job_matcher.matches_job_name(jn)
                )
                for att in held_attempts.values()
            ):
                ci_failures_in_scope += 1
        else:
            if run["event"] == "merge_group":
                gated = merge_group_gated_ran(run, record, active_trigger)
                if gated is False:
                    continue
                if gated is None:
                    runs_considered += 1
                    not_replayed += 1
                    continue
            held_attempts = all_runs_by_id.get(run["run"], {})
            if any(att.get("conclusion") in _FAILED_CONCLUSIONS for att in held_attempts.values()):
                ci_failures_in_scope += 1

        runs_considered += 1
        would_skip = False
        if proposed_events is not None and run["event"] not in proposed_events:
            would_skip = True
        elif proposed_paths is not None and run["event"] in _PATH_EVENTS:
            head = run.get("head")
            base_sha = run.get("base") or (inferred_base.get(head) if head else None)
            paths_line = record.paths.get(f"paths:{base_sha}:{head}") if base_sha and head else None
            if paths_line is None or paths_line.get("status") != "read":
                not_replayed += 1
                continue
            files = paths_line.get("files") or []
            if any(path_matches(p, proposed_paths) for p in files):
                would_skip = False
            elif paths_line.get("truncated"):
                not_replayed += 1
                continue
            else:
                would_skip = True
        if would_skip:
            skipped_runs.append(run)
            keep_queue = (
                run["event"] == "merge_group"
                and has_queue
                and job_matcher is None
                and (proposed_events is None or "merge_group" in proposed_events)
            )
            saved_seconds += _run_seconds(
                run,
                record,
                job_matcher,
                exclude_queue=keep_queue,
                trigger=active_trigger,
            )

    # Folded days carry per-event counts and wall seconds: replayable for whole-workflow
    # events-only proposals, but not for path or job-level proposals.
    can_replay_folded = (
        job_matcher is None and proposed_paths is None and proposed_events is not None
    )
    first_s, last_s = first.isoformat(), last.isoformat()
    folded_skipped_slots: set[tuple[str, str]] = set()
    folded_other_failed_heads: set[str] = set()
    for line in record.folds.values():
        if line["kind"] != "folded-workflow" or not first_s <= line["day"] <= last_s:
            continue
        if _file(line["workflow"]) != wf_file:
            if line["workflow"] not in verdicts:
                folded_other_failed_heads.update(line.get("failed_heads") or ())
            continue
        if path_only and line["event"] not in _PATH_EVENTS:
            continue
        if line["event"] not in EVENTS:
            continue
        folded_count = sum(line["counts"].get(k, 0) for k in ("passed", "failed", "cancelled"))
        if folded_count <= 0:
            continue
        runs_considered += folded_count
        if can_replay_folded and proposed_events is not None:
            if line["counts"].get("failed", 0) > 0:
                ci_failures_in_scope += line["counts"]["failed"]
            if line["event"] not in proposed_events:
                folded_skipped += folded_count
                saved_seconds += float(line.get("wall", 0.0))
                folded_skipped_slots.add((line["day"], line["event"]))
        else:
            not_replayed += folded_count

    too_many_unreplayed = runs_considered > 0 and not_replayed * 10 > runs_considered
    skipped_run_ids = {run["run"] for run in skipped_runs}

    # Failures delayed (grouped by failure-to-pass pair label, with also_failed_elsewhere).
    failures_out: list[dict] | None
    still_ran_out: list[dict] | None
    runs_skipped_out: int | None
    minutes_out: int | None
    total_delayed_failures = 0

    if too_many_unreplayed:
        runs_skipped_out = None
        minutes_out = None
        failures_out = None
        still_ran_out = None
        rates = "too-few"
        skipped_rate = None
        warnings.append(
            f"{not_replayed} of {runs_considered} runs could not be replayed (more than 10%), "
            "so totals are omitted; run gate-outcome-collect for missing head paths"
        )
    else:
        runs_skipped_out = len(skipped_runs) + folded_skipped
        minutes_out = round(saved_seconds / 60)
        label_counts: Counter = Counter()
        elsewhere_counts: Counter = Counter()
        held_from = held_since(record)
        held_pairs = held_unpaired(record, held_from) if held_from is not None else set()
        for pair in dedupe_pairs(record.pairs).values():
            if pair.get("source") != "ci" or pair.get("id") in held_pairs:
                continue  # a held pair is not counted until its later run is read (#4527)
            if _file(pair.get("workflow", "")) != wf_file:
                continue
            in_skipped_run = pair.get("failed_run") in skipped_run_ids
            in_folded_slot = False
            if not in_skipped_run and folded_skipped_slots:
                fday = day_of(pair.get("failed_at"))
                fevent = pair.get("where")
                if fday is not None and isinstance(fevent, str):
                    in_folded_slot = (fday, fevent) in folded_skipped_slots
            if not (in_skipped_run or in_folded_slot):
                continue
            if job_matcher is not None and not job_matcher.matches_check_id(
                wf_file, pair.get("check", "")
            ):
                continue
            lbl = pair.get("label")
            if not isinstance(lbl, str):
                continue
            label_counts[lbl] += 1
            head = pair.get("failed_head")
            if head and (
                _other_check_failed_on_head(
                    head, wf_file, job_matcher, runs_by_head, record, verdicts
                )
                or head in folded_other_failed_heads
            ):
                elsewhere_counts[lbl] += 1
        failures_out = []
        for lbl in PAIR_LABELS:
            cnt = label_counts[lbl]
            if cnt <= 0:
                continue
            item: dict = {"label": lbl, "count": cnt}
            if lbl in CATCH_LABELS or elsewhere_counts[lbl] > 0:
                item["also_failed_elsewhere"] = elsewhere_counts[lbl]
            failures_out.append(item)
            total_delayed_failures += cnt

        still_counts: Counter = Counter()
        for run in skipped_runs:
            head = run.get("head")
            if not head:
                continue
            others = {
                _file(other["workflow"])
                for other in runs_by_event_head.get((run["event"], head), ())
                if other["workflow"] not in verdicts
                and _file(other["workflow"]) != wf_file
                and (
                    other["event"] != "merge_group"
                    or merge_group_gated_ran(other, record) is not False
                )
            }
            for other_wf in others:
                still_counts[other_wf] += 1
        still_ran_out = [
            {"workflow": wf, "runs": cnt}
            for wf, cnt in sorted(still_counts.items(), key=lambda item: (-item[1], item[0]))
        ]
        replayed = runs_considered - not_replayed
        if replayed < MIN_RATE:
            rates = "too-few"
            skipped_rate = None
        else:
            rates = "given"
            skipped_rate = round(100 * runs_skipped_out / replayed, 1)

    local_info, local_runs, local_failed = _local_stats(
        record, known, wf_file, job_matcher, since, until, now
    )
    if local_info == "absent":
        warnings.append(
            "Local pnpm verify runs are absent for this window: run gate-outcome-collect with "
            "sources: [runs] to see local failures"
        )
    elif local_failed > 0 and ci_failures_in_scope == 0 and total_delayed_failures == 0:
        target_label = f"{wf_file} / {job}" if job else wf_file
        warnings.append(
            f"{target_label} never failed in CI in this window but failed {local_failed} of "
            f"{local_runs} runs locally in pnpm verify; agents may be fixing catches before push"
        )

    decisions_out = _standing_decisions(root, wf_file, job_matcher)

    written: str | None = None
    if decision_out is not None:
        if too_many_unreplayed or runs_skipped_out is None or minutes_out is None:
            return error(
                "INVALID_INPUT",
                f"Cannot draft {decision_out} when more than 10% of runs could not be replayed "
                f"({not_replayed} of {runs_considered})",
                suggestion="Run gate-outcome-collect to collect the missing head paths, then "
                "replay again",
            )
        written, write_err = _write_decision_draft(
            root,
            decision_out,
            wf_file,
            job,
            proposed,
            days,
            runs_considered,
            runs_skipped_out,
            minutes_out,
            total_delayed_failures,
            not_replayed,
            branch_trigger,
            base_trigger,
            now,
        )
        if write_err is not None:
            return write_err
        if written is not None:
            warnings.append(
                f"Drafted {written} with placeholder approval (pending-owner); confirm with the "
                "owner and record real approval before merging (gate-decisions.mjs check refuses "
                "pending-owner)"
            )

    data: dict = {
        "repository": repo,
        "workflow": wf_file,
        "window": {
            "days": days,
            "first_day": first_s,
            "last_day": last_s,
            "since": since.isoformat(),
            "until": until.isoformat(),
        },
        "proposed": proposed,
        "runs_considered": runs_considered,
        "runs_skipped": runs_skipped_out,
        "minutes": minutes_out,
        "failures": failures_out,
        "still_ran": still_ran_out,
        "not_replayed": not_replayed,
        "local": local_info,
        "decisions": decisions_out,
        "warnings": warnings,
        "rates": rates,
    }
    if job is not None:
        data["job"] = job
    if skipped_rate is not None:
        data["skipped_per_100_runs"] = skipped_rate
    if written is not None:
        data["written"] = written

    target_desc = f"{wf_file} / {job}" if job else wf_file
    if too_many_unreplayed:
        reasoning = (
            f"Replay of {target_desc} over {days}d could not replay {not_replayed} of "
            f"{runs_considered} runs (>10%); totals omitted"
        )
    else:
        reasoning = (
            f"Replay of {target_desc} over {days}d: {runs_skipped_out} of {runs_considered} runs "
            f"skipped ({minutes_out} min), {total_delayed_failures} delayed failures, "
            f"{not_replayed} not replayed"
        )
    return success(data, reasoning=reasoning)


async def gate_outcome_replay(  # noqa: PLR0913 - command inputs
    workflow: str,
    days: int = 60,
    job: str | None = None,
    paths: list[str] | None = None,
    events: list[str] | None = None,
    from_branch: bool = False,
    decision_out: str | None = None,
) -> CommandResult[dict]:
    """Replay a proposed workflow path filter, event change, or branch workflow diff over the
    collected CI and local history before deciding.

    Args:
        workflow: Workflow file (such as `shed.yml`) or display name.
        days: Whole UTC days to replay, ending today: 1 to 365 (default 60).
        job: Optional job id or name in the workflow to narrow the replay to.
        paths: Proposed `pull_request.paths` glob filters (only `*`, `**`, and leading `!`).
        events: Proposed trigger events (`pull_request`, `merge_group`, `schedule`, `push`,
            `workflow_dispatch`).
        from_branch: Read the proposed trigger/event change from the working tree's workflow file
            compared with the default branch's tip.
        decision_out: Optional path inside the repository to draft a format-2 gate decision JSON
            file with the replay's inputs and figures.
    """
    refused = _check_inputs(workflow, days, job, paths, events, from_branch, decision_out)
    if refused is not None:
        return refused
    return await run_blocking(
        _replay_sync,
        workflow,
        days,
        job,
        paths,
        events,
        from_branch,
        decision_out,
        record_module.now(),
    )
