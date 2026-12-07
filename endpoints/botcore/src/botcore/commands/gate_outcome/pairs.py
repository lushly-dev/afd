"""Failure-to-pass streak pairing and `pair` collection for CI and local `pnpm verify` runs
(Phase 3B of the test-effectiveness plan, lushly-dev/afd#3488).

Schema validation, log extraction, and test-identity hygiene live in `pairs_schema.py` and are
re-exported here for callers.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from botcore.commands.disk.steps import working
from botcore.commands.gate_outcome.checks import HOUSEKEEPING, Known, check_id
from botcore.commands.gate_outcome.github import (
    GitHub,
    NotFound,
    ServiceUnavailable,
    SourceUnreadable,
)
from botcore.commands.gate_outcome.pairs_diff import (
    classify_pair,
    compute_diff_facts,
    git_has_object,
    git_is_ancestor,
    git_tree_of,
    head_ancestry,
)
from botcore.commands.gate_outcome.pairs_schema import (
    BASE_STATES,
    CONTEXT_STATES,
    DIFF_STATUS,
    MAX_FAILING_TESTS,
    MAX_TEST_NAME,
    PAIR_RULES,
    TEST_LOG_STATUS,
    UNREADABLE_REASONS,
    base_state,
    check_tests_in_passing_log,
    checked_pair,
    checked_tests,
    ci_context_state,
    ci_group_cmd_outcome,
    ci_step_outcome,
    dedupe_pairs,
    extract_ci_failing_tests,
    extract_runner_image_digest,
    extract_tested_base,
    is_kept_test_name,
    job_id_for_place,
    local_context_state,
    pair_id,
    pair_rank,
    runner_digest,
    same_pair,
    sanitize_test_name,
    sanitize_test_names,
    step_conclusion,
    strip_actions_timestamps,
    tests_rank,
    verify_cwds_by_check,
    verify_tests_by_check,
)
from botcore.commands.gate_outcome.record import Record, day_of, parse_time, save_state

if TYPE_CHECKING:
    from collections.abc import Callable

    from botcore.commands.gate_outcome.collect import Collection, Rebuild

UNRESOLVED_AFTER = timedelta(days=14)
PR_STATE_FRESH = timedelta(hours=1)
DIFF_RETRY_AFTER = timedelta(hours=1)

__all__ = [
    "BASE_STATES",
    "CONTEXT_STATES",
    "DIFF_STATUS",
    "MAX_FAILING_TESTS",
    "MAX_TEST_NAME",
    "PAIR_RULES",
    "TEST_LOG_STATUS",
    "UNREADABLE_REASONS",
    "PairCollectOutcome",
    "build_ci_pairs",
    "build_local_pairs",
    "check_tests_in_passing_log",
    "checked_pair",
    "checked_tests",
    "collect_pairs",
    "dedupe_pairs",
    "extract_ci_failing_tests",
    "extract_runner_image_digest",
    "extract_tested_base",
    "held_since",
    "held_unpaired",
    "is_kept_test_name",
    "pair_id",
    "pair_rank",
    "runner_digest",
    "sanitize_test_name",
    "sanitize_test_names",
    "strip_actions_timestamps",
    "tests_rank",
]


@dataclass
class _Obs:
    """One check outcome in one CI attempt or local verify run."""

    source: str  # "ci" or "local"
    check: str
    workflow: str
    where: str
    pr: int | None
    run_id: int | str
    attempt: int | None
    at: datetime
    at_iso: str
    end: str  # "failed", "passed", "skipped"
    head: str | None
    base: str | None
    tree: str | None
    context: str | None  # requested runner labels digest (CI) or machine name (local)
    image_digest: str | None = None  # observed CI runner OS/image digest from job log
    job_id: int | None = None  # GitHub job ID (CI)
    created_day: str | None = None  # run's `created` UTC day (matches fold.py)
    scope_id: str | None = None  # opaque local worktree/branch digest
    clean: bool = True
    cwd: str | None = None
    tests_failed: list[str] = field(default_factory=list)
    # The base GitHub gave the run (CI): the base branch's tip when it was fetched. Not the base
    # it tested (#4470), but a three-dot compare from it still finds the branch's own changes
    diff_base: str | None = None


@dataclass
class _Streak:
    first: _Obs
    last: _Obs
    attempts: int = 1
    tests_failed: list[str] = field(default_factory=list)
    pending_skip: _Obs | None = None

    def extend(self, obs: _Obs) -> None:
        self.last = obs
        self.attempts += 1
        seen = set(self.tests_failed)
        for name in obs.tests_failed:
            if name not in seen and len(self.tests_failed) < MAX_FAILING_TESTS:
                seen.add(name)
                self.tests_failed.append(name)


def _wf_file(workflow: str) -> str:
    return workflow.rsplit("/", 1)[-1]


def _ci_observations(record: Record, known: Known | None) -> list[_Obs]:  # noqa: C901, PLR0912, PLR0915
    """Extract per-check observations from completed CI runs (including runs whose PR is null so
    multi-attempt runs still pair cleanly)."""
    from botcore.commands.gate_outcome.report_checks import housekeeping, label_of

    run_pr: dict[int, int] = {
        run["run"]: run["pr"] for run in record.runs.values() if run.get("pr") is not None
    }
    obs: list[_Obs] = []
    for run in record.runs.values():
        working("reading the checks of CI runs")
        if run.get("status") != "completed":
            continue
        at_iso = run.get("started") or run.get("created")
        moment = parse_time(at_iso)
        if moment is None or not isinstance(at_iso, str):
            continue
        pr = run.get("pr") if run.get("pr") is not None else run_pr.get(run["run"])
        steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
        if steps is None or not steps.get("shape"):
            continue
        shape = record.shapes.get(steps["shape"])
        if shape is None:
            continue
        wf_file = _wf_file(run["workflow"])
        created_day = day_of(run.get("created"))
        group_line = record.groups.get(f"group:{run['run']}:{run['attempt']}")
        group_map = {(e[0], e[1]): e for e in group_line["steps"]} if group_line else {}
        tests_line = record.tests.get(f"tests:{run['run']}:{run['attempt']}")
        tests_by_job: dict[str, list[str]] = {}
        image_by_job: dict[str, str | None] = {}
        if tests_line:
            images = tests_line.get("images")
            for idx_j, entry in enumerate(tests_line["jobs"]):
                if entry[1] == "read" and entry[3]:
                    tests_by_job[entry[0]] = list(entry[3])
                if isinstance(images, list) and idx_j < len(images):
                    image_by_job[entry[0]] = images[idx_j]
        runners = steps.get("runners") if isinstance(steps.get("runners"), list) else None
        # A pull request run's base is the one its checkout printed: the run API gives the base
        # branch's tip when asked, not the base the run tested (#4470)
        run_base = run.get("tested_base") if run["event"] == "pull_request" else run.get("base")

        for place, (job_name, step_names) in enumerate(shape["jobs"]):
            job = known.job(wf_file, job_name) if known and not known.error else None
            runner = runners[place] if runners and place < len(runners) else None
            job_tests = tests_by_job.get(job_name, [])
            job_image = image_by_job.get(job_name)
            jid = job_id_for_place(steps, place)

            job_outcomes: list[tuple[str, str]] = []
            for idx, step_name in enumerate(step_names):
                if step_name in HOUSEKEEPING or housekeeping(step_name, step_names):
                    continue
                step = job.step(step_name) if job else None
                label = label_of(step, step_name)
                step_end = step_conclusion(steps, place, idx)
                group_entry = group_map.get((job_name, step_name))
                if step and step.group and step.commands:
                    for cmd in step.commands:
                        cid = check_id(wf_file, job_name, label, cmd)
                        end = ci_group_cmd_outcome(step_end, group_entry, cmd, run["conclusion"])
                        if end is not None:
                            job_outcomes.append((cid, end))
                    continue
                end = ci_step_outcome(step_end, run.get("conclusion"))
                if end is not None:
                    job_outcomes.append((check_id(wf_file, job_name, label), end))

            failed_in_job = sum(end == "failed" for _cid, end in job_outcomes)
            for cid, end in job_outcomes:
                obs.append(
                    _Obs(
                        source="ci",
                        check=cid,
                        workflow=wf_file,
                        where=run["event"],
                        pr=pr,
                        run_id=run["run"],
                        attempt=run["attempt"],
                        at=moment,
                        at_iso=at_iso,
                        end=end,
                        head=run.get("head"),
                        base=run_base,
                        diff_base=run.get("base"),
                        tree=None,
                        context=runner,
                        image_digest=job_image,
                        job_id=jid,
                        created_day=created_day,
                        tests_failed=list(job_tests)
                        if end == "failed" and failed_in_job == 1
                        else [],
                    )
                )
    obs.sort(key=lambda o: (o.at, int(o.run_id), o.attempt or 0))
    return obs


def _local_observations(record: Record, known: Known | None) -> list[_Obs]:
    """Extract per-check observations from finished local `verify` runs."""
    from botcore.commands.gate_outcome.report_checks import observed_jobs, verify_outcomes

    seen = observed_jobs(record)
    obs: list[_Obs] = []
    for ident, line in record.verifies.items():
        working("reading the checks of local runs")
        if line.get("status") is None:
            continue
        started = parse_time(line.get("started"))
        if started is None:
            continue
        outcomes = verify_outcomes(line, known, seen)
        tests_map = verify_tests_by_check(line, known, seen, outcomes)
        cwds = verify_cwds_by_check(line, known, seen)
        machine = record.verify_machines.get(ident)
        scope_id = line.get("scope_id")
        for cid, (end, _secs, workflow, _job, _step, _cmd) in outcomes.items():
            if end in ("failed", "passed"):
                mapped = end
            elif end in ("skipped", "not-run") and line.get("status") == "passed":
                mapped = "skipped"
            else:
                continue
            obs.append(
                _Obs(
                    source="local",
                    check=cid,
                    workflow=_wf_file(workflow),
                    where="local",
                    pr=None,
                    run_id=line["run"],
                    attempt=None,
                    at=started,
                    at_iso=line["started"],
                    end=mapped,
                    head=line.get("head"),
                    base=line.get("base"),
                    tree=line.get("tree"),
                    context=machine,
                    scope_id=scope_id if isinstance(scope_id, str) else None,
                    clean=bool(line.get("clean")),
                    cwd=cwds.get(cid),
                    tests_failed=tests_map.get(cid, []) if mapped == "failed" else [],
                )
            )
    obs.sort(key=lambda o: (o.at, str(o.run_id)))
    return obs


def _make_resolved_pair(  # noqa: C901, PLR0912, PLR0913 - structured pair builder
    streak: _Streak,
    later: _Obs,
    *,
    root: Path | None,
    gh: GitHub | None,
    known: Known | None,
    at: str,
    compare_cache: dict[tuple[str, str], dict | None],
    later_skipped: bool,
    log_reader=None,  # noqa: ANN001
) -> dict | None:
    first = streak.first
    if first.source == "local":
        failed_ref = first.tree or (first.head if first.clean else None)
        passed_ref = later.tree or (later.head if later.clean else None)
        failed_tree, passed_tree = first.tree, later.tree
    else:
        failed_ref, passed_ref = first.head, later.head
        failed_tree = git_tree_of(root, first.head) if root else None
        passed_tree = git_tree_of(root, later.head) if root else None

    diff = compute_diff_facts(
        root,
        gh if first.source == "ci" else None,
        failed_ref,
        passed_ref,
        later.base or first.base or later.diff_base or first.diff_base,
        first.workflow,
        known,
        streak.tests_failed,
        compare_cache=compare_cache,
        cwd=first.cwd,
    )

    later_image = later.image_digest
    later_base = later.base
    ci_pass_outcome: str | None = None
    if (
        first.source == "ci"
        and not later_skipped
        and log_reader is not None
        and later.job_id is not None
    ):
        need_log = (
            bool(streak.tests_failed)
            or (first.image_digest is not None and later_image is None)
            or (first.where == "pull_request" and first.base is not None and later.base is None)
        )
        if need_log:
            # the collection keeps a pull request run's tested base from the log it reads
            pass_log, _err = log_reader(later.job_id)
            if pass_log is not None:
                if later_base is None and first.where == "pull_request":
                    later_base = extract_tested_base(pass_log, later.head)
                if later_image is None:
                    later_image = extract_runner_image_digest(pass_log)
                if streak.tests_failed:
                    ci_pass_outcome = check_tests_in_passing_log(pass_log, streak.tests_failed)

    ctx_state = (
        ci_context_state(first.context, first.image_digest, later.context, later_image)
        if first.source == "ci"
        else local_context_state(first.context, later.context)
    )
    facts: dict[str, object] = {
        "source": diff.source,
        "tests": diff.tests,
        "new_tests": diff.new_tests,
        "dependencies": diff.dependencies,
        "other": diff.other,
        "base": base_state(first.base, later_base),
        "context": ctx_state,
    }

    effective_skipped = later_skipped
    tests_passed_later: bool | None
    if not streak.tests_failed:
        tests_passed_later = None
    elif later_skipped:
        tests_passed_later = False
    elif first.source == "ci":
        if ci_pass_outcome == "skipped":
            effective_skipped = True
            tests_passed_later = False
        elif ci_pass_outcome == "passed":
            tests_passed_later = True
        else:
            tests_passed_later = None
    elif diff.diff_status == "unavailable" or diff.failed_tests_untouched is None:
        tests_passed_later = None
    else:
        tests_passed_later = diff.failed_tests_untouched and not diff.test_changes

    label = classify_pair(
        facts,
        streak.tests_failed,
        tests_passed_later,
        diff.test_changes,
        diff.covered_source_changed,
        diff.failed_tests_untouched,
        diff.diff_status,
        later_skipped=effective_skipped,
    )
    first_key = f"{first.run_id}:{first.attempt}" if first.source == "ci" else str(first.run_id)
    ident = pair_id(first.source, first.check, first.where, first_key)
    base_fields = {"id": ident, "kind": "pair", "v": PAIR_RULES, "at": at}
    return checked_pair(
        {
            **base_fields,
            "source": first.source,
            "check": first.check,
            "workflow": first.workflow,
            "where": first.where,
            "pr": first.pr,
            "failed_run": first.run_id,
            "failed_attempt": first.attempt,
            "failed_at": first.at_iso,
            "attempts": streak.attempts,
            "failed_head": first.head,
            "failed_tree": failed_tree,
            "passed_run": later.run_id,
            "passed_attempt": later.attempt,
            "passed_at": later.at_iso,
            "passed_head": later.head,
            "passed_tree": passed_tree,
            "label": label,
            "facts": facts,
            "tests_failed": streak.tests_failed,
            "tests_passed_later": tests_passed_later,
            "test_changes": diff.test_changes,
            "changed_files": diff.changed_files,
            "diff_status": diff.diff_status,
        },
        base_fields,
    )


def _make_unpaired_line(streak: _Streak, label: str, *, root: Path | None, at: str) -> dict | None:
    first = streak.first
    failed_tree = (
        first.tree if first.source == "local" else (git_tree_of(root, first.head) if root else None)
    )
    first_key = f"{first.run_id}:{first.attempt}" if first.source == "ci" else str(first.run_id)
    ident = pair_id(first.source, first.check, first.where, first_key)
    base_fields = {"id": ident, "kind": "pair", "v": PAIR_RULES, "at": at}
    return checked_pair(
        {
            **base_fields,
            "source": first.source,
            "check": first.check,
            "workflow": first.workflow,
            "where": first.where,
            "pr": first.pr,
            "failed_run": first.run_id,
            "failed_attempt": first.attempt,
            "failed_at": first.at_iso,
            "attempts": streak.attempts,
            "failed_head": first.head,
            "failed_tree": failed_tree,
            "passed_run": None,
            "passed_attempt": None,
            "passed_at": None,
            "passed_head": None,
            "passed_tree": None,
            "label": label,
            "facts": None,
            "tests_failed": streak.tests_failed,
            "tests_passed_later": None,
            "test_changes": [],
            "changed_files": [],
            "diff_status": "none",
        },
        base_fields,
    )


def _pr_is_closed(  # noqa: PLR0913 - persistent time-bounded PR state lookup
    pr: int,
    record: Record,
    gh: GitHub | None,
    pr_cache: dict[int, bool | None],
    pr_states: dict[str, dict] | None,
    now: datetime,
    at: str,
    *,
    rebuild: bool,
    ci_rebuild: Rebuild | None = None,
) -> bool:
    if f"review:{pr}" in record.reviews or any(c.get("pr") == pr for c in record.commits.values()):
        if pr_states is not None:
            pr_states[str(pr)] = {"closed": True, "at": at}
        return True
    if pr in pr_cache:
        return pr_cache[pr] is True
    if pr_states is not None:
        entry = pr_states.get(str(pr))
        if isinstance(entry, dict):
            closed, checked_at = entry.get("closed"), parse_time(entry.get("at"))
            if closed is True:
                pr_cache[pr] = True
                return True
            stale_rebuild = (rebuild and ci_rebuild is None) or (
                ci_rebuild is not None and ci_rebuild.stale(checked_at, None)
            )
            if (
                closed is False
                and not stale_rebuild
                and checked_at is not None
                and now - checked_at < PR_STATE_FRESH
            ):
                pr_cache[pr] = False
                return False
    if gh is None:
        pr_cache[pr] = None
        return False
    try:
        body = gh.get(f"pulls/{pr}")
        is_closed = body.get("state") == "closed"
        pr_cache[pr] = is_closed
        if pr_states is not None:
            pr_states[str(pr)] = {"closed": is_closed, "at": at}
    except (NotFound, SourceUnreadable):
        pr_cache[pr] = None
    return pr_cache[pr] is True


def _last_checked_at(
    held: dict, pair_retries: dict[str, str] | None, ident: str
) -> datetime | None:
    held_at = parse_time(held.get("at"))
    retry_at = parse_time(pair_retries.get(ident)) if pair_retries is not None else None
    if held_at is None:
        return retry_at
    if retry_at is None:
        return held_at
    return max(held_at, retry_at)


def _pair_already_current(  # noqa: PLR0911, PLR0913 - freshness check
    record: Record,
    ident: str,
    streak: _Streak,
    later: _Obs | None,
    *,
    root: Path | None,
    now: datetime,
    rebuild: bool,
    ci_rebuild: Rebuild | None = None,
    pair_retries: dict[str, str] | None = None,
    later_skipped: bool = False,
) -> bool:
    """Whether `record.pairs[ident]` already reflects this streak outcome without needing GitHub."""
    held = record.pairs.get(ident)
    if held is None or (rebuild and ci_rebuild is None):
        return False
    last_checked = _last_checked_at(held, pair_retries, ident)
    if ci_rebuild is not None and ci_rebuild.stale(last_checked, parse_time(held.get("failed_at"))):
        return False
    if (
        held["attempts"] != streak.attempts
        or held["tests_failed"] != streak.tests_failed
        or held.get("failed_head") != streak.first.head
    ):
        return False
    if later is None:
        return held["label"] == "superseded"
    if (
        held["passed_run"] != later.run_id
        or held["passed_attempt"] != later.attempt
        or held.get("passed_head") != later.head
    ):
        return False
    if later_skipped and held["label"] != "skipped":
        return False
    if (
        not later_skipped
        and held["label"] == "skipped"
        and held.get("tests_passed_later") is not False
    ):
        return False
    held_facts = held.get("facts")
    if not isinstance(held_facts, dict):
        return False
    if held_facts.get("base") != base_state(streak.first.base, later.base):
        return False
    if (
        held_facts.get("base") == "unknown"
        and streak.first.where == "pull_request"
        and streak.first.base is not None
        and later.base is None
        and later.job_id is not None
        and (last_checked is None or now - last_checked >= DIFF_RETRY_AFTER)
    ):
        return False  # the passing run's log may give the base it tested (#4470)
    if held["diff_status"] == "unavailable":
        if (
            root is not None
            and streak.first.head
            and later.head
            and git_has_object(root, streak.first.head)
            and git_has_object(root, later.head)
        ):
            return False
        if last_checked is None or now - last_checked >= DIFF_RETRY_AFTER:
            return False
    if held_facts.get("context") == "unknown":
        if (
            streak.first.image_digest is not None
            and (
                later.image_digest is not None
                or (
                    later.job_id is not None
                    and (last_checked is None or now - last_checked >= DIFF_RETRY_AFTER)
                )
            )
        ) or (
            streak.first.context is not None
            and later.context is not None
            and streak.first.context != later.context
        ):
            return False
    return held["diff_status"] in ("same", "read", "unavailable")


def _finalize_open_ci_streak(  # noqa: PLR0913 - finalize one open CI streak
    streak: _Streak,
    pr: int | None,
    record: Record,
    known: Known | None,
    root: Path | None,
    gh: GitHub | None,
    now: datetime,
    at: str,
    compare_cache: dict[tuple[str, str], dict | None],
    pr_cache: dict[int, bool | None],
    pr_states: dict[str, dict] | None,
    pair_retries: dict[str, str] | None,
    *,
    rebuild: bool,
    ci_rebuild: Rebuild | None = None,
    log_reader=None,  # noqa: ANN001
    unread: dict[tuple[str, str, int], list[tuple[datetime, int, int]]] | None = None,
) -> dict | None:
    first = streak.first
    ident = pair_id("ci", first.check, first.where, f"{first.run_id}:{first.attempt}")
    if streak.pending_skip is not None:
        if _pair_already_current(
            record,
            ident,
            streak,
            streak.pending_skip,
            root=root,
            now=now,
            rebuild=rebuild,
            ci_rebuild=ci_rebuild,
            pair_retries=pair_retries,
            later_skipped=True,
        ):
            return None
        line = _make_resolved_pair(
            streak,
            streak.pending_skip,
            root=root,
            gh=gh,
            known=known,
            at=at,
            compare_cache=compare_cache,
            later_skipped=True,
            log_reader=log_reader,
        )
        if pair_retries is not None and ident in record.pairs:
            pair_retries[ident] = at
        return line
    if _pair_already_current(
        record,
        ident,
        streak,
        None,
        root=root,
        now=now,
        rebuild=rebuild,
        ci_rebuild=ci_rebuild,
        pair_retries=pair_retries,
    ):
        return None
    if pr is not None and _later_unread(streak, pr, unread):
        return None  # its pass may be in the run still to read: neither superseded nor unresolved
    if pr is not None and _pr_is_closed(
        pr, record, gh, pr_cache, pr_states, now, at, rebuild=rebuild, ci_rebuild=ci_rebuild
    ):
        return _make_unpaired_line(streak, "superseded", root=root, at=at)
    if now - streak.last.at >= UNRESOLVED_AFTER:
        return _make_unpaired_line(streak, "unresolved", root=root, at=at)
    return None


def _unread_runs(
    record: Record, window_start: datetime | None
) -> dict[tuple[str, str, int], list[tuple[datetime, int, int]]]:
    """Each completed pull request or queue run whose jobs are not on record, as (began, run,
    attempt), by (workflow file, event, pull request): a check's failure is not `superseded`
    while a later run of its workflow on that pull request is still to be read (#4471). Only a
    run created in the collection's window counts: one that left it unread is never read, and
    holding a failure behind it would keep the failure from any label for good. A steps line
    with no shape (GitHub no longer gave the jobs) says nothing of the run's checks either."""
    run_pr: dict[int, int] = {
        run["run"]: run["pr"] for run in record.runs.values() if run.get("pr") is not None
    }
    unread: dict[tuple[str, str, int], list[tuple[datetime, int, int]]] = {}
    for run in record.runs.values():
        if run.get("status") != "completed" or run.get("conclusion") in (
            "action_required", "skipped"  # they run no step
        ):  # fmt: skip
            continue
        pr = run.get("pr") if run.get("pr") is not None else run_pr.get(run["run"])
        steps = record.steps.get(f"steps:{run['run']}:{run['attempt']}")
        created = parse_time(run.get("created"))
        if (
            pr is None
            or (steps is not None and steps.get("shape"))
            or created is None
            or (window_start is not None and created < window_start)
        ):
            continue
        moment = parse_time(run.get("started") or run.get("created"))
        if moment is not None:
            key = (_wf_file(run["workflow"]), run["event"], pr)
            unread.setdefault(key, []).append((moment, run["run"], run["attempt"]))
    return unread


def _later_unread(
    streak: _Streak,
    pr: int,
    unread: dict[tuple[str, str, int], list[tuple[datetime, int, int]]] | None,
) -> bool:
    """Whether a run still to be read follows the streak's first failure, in the order the
    observations are taken in, so it may hold the pass that ends it."""
    if unread is None:
        return False
    first = streak.first
    after = (first.at, int(first.run_id), first.attempt or 0)
    key = (first.workflow, first.where, pr)
    return any(item > after for item in unread.get(key, ()))


def held_since(record: Record) -> datetime | None:
    """The latest start of the CI window a machine's last collection read (`state["ci"]
    ["start"]`), among machines whose last one read GitHub. A run created before it may never
    be read again (a machine may stop collecting), so it holds no pair in a report or a replay:
    at worst a pair another machine's wider window will still pair counts until then, as it
    did before #4527. While some machine still collects, the start moves on and every hold
    ends; if all stop, holds stay until one collects again. None when no collection wrote
    one: nothing is held."""
    starts = [
        moment
        for state in record.states.values()
        if isinstance(ci := state.get("ci"), dict)
        and ci.get("status") != "absent"
        and (moment := parse_time(ci.get("start"))) is not None
    ]
    return max(starts) if starts else None


def held_unpaired(record: Record, window_start: datetime | None) -> set[str]:
    """The ids of CI `superseded` and `unresolved` pair lines a later run of their workflow on
    their pull request may still end: one created in the window whose jobs are not on record
    (`_unread_runs`). A line written before that run was listed stays, since no line withdraws
    a pair, so the collection's counts and the report leave it out until the run is read and
    the pair is made again (#4527), as a failure with no line is held (#4471)."""
    unread = _unread_runs(record, window_start)
    if not unread:
        return set()
    run_pr: dict[int, int] = {
        run["run"]: run["pr"] for run in record.runs.values() if run.get("pr") is not None
    }
    held: set[str] = set()
    for ident, line in record.pairs.items():
        if line.get("source") != "ci" or line.get("label") not in ("superseded", "unresolved"):
            continue
        failed_at = parse_time(line.get("failed_at"))
        try:
            run = int(line["failed_run"])
        except (KeyError, TypeError, ValueError):
            continue
        pr = line.get("pr") if line.get("pr") is not None else run_pr.get(run)
        workflow, where = line.get("workflow"), line.get("where")
        if failed_at is None or pr is None or not isinstance(workflow, str):
            continue
        if not isinstance(where, str):
            continue
        after = (failed_at, run, line.get("failed_attempt") or 0)
        key = (_wf_file(workflow), where, pr)
        if any(item > after for item in unread.get(key, ())):
            held.add(ident)
    return held


def _group_days(items: list[_Obs]) -> set[str]:
    days: set[str] = set()
    for obs in items:
        for d in (day_of(obs.at_iso), obs.created_day):
            if d is not None:
                days.add(d)
    return days


def build_ci_pairs(  # noqa: C901, PLR0912, PLR0913 - CI streak pairing entry point
    record: Record,
    known: Known | None,
    root: Path | None,
    gh: GitHub | None,
    now: datetime,
    at: str,
    *,
    rebuild: bool = False,
    ci_rebuild: Rebuild | None = None,
    out: list[dict] | None = None,
    pr_states: dict[str, dict] | None = None,
    pair_retries: dict[str, str] | None = None,
    log_reader=None,  # noqa: ANN001
    progress: dict[str, object] | None = None,
    window_start: datetime | None = None,
) -> list[dict]:
    """Build finalized CI `pair` lines from the record, newest groups first. `window_start` is
    the collection's: a run created before it is not read again."""
    grouped: dict[tuple, list[_Obs]] = {}
    for obs in _ci_observations(record, known):
        key: tuple = (
            ("pr", obs.check, obs.where, obs.pr)
            if obs.pr is not None
            else ("run", obs.check, obs.where, int(obs.run_id))
        )
        grouped.setdefault(key, []).append(obs)

    ordered_groups = sorted(
        grouped.items(),
        key=lambda kv: (max(o.at for o in kv[1]), kv[0][3], kv[0][1], kv[0][2]),
        reverse=True,
    )
    compare_cache: dict[tuple[str, str], dict | None] = {}
    pr_cache: dict[int, bool | None] = {}
    unread = _unread_runs(record, window_start)
    made: list[dict] = out if out is not None else []
    done = 0
    if progress is not None:
        progress["groups_total"] = len(ordered_groups)
        progress["groups_done"] = 0
        progress["pending_days"] = set()

    try:
        for idx_g, (gkey, items) in enumerate(ordered_groups):
            working("pairing the failures and passes of CI runs")
            pr: int | None = gkey[3] if gkey[0] == "pr" else None
            streak: _Streak | None = None
            for obs in items:
                if obs.end == "failed":
                    if streak is None:
                        streak = _Streak(first=obs, last=obs, tests_failed=list(obs.tests_failed))
                    else:
                        streak.pending_skip = None
                        streak.extend(obs)
                elif obs.end == "passed" and streak is not None:
                    first = streak.first
                    ident = pair_id(
                        "ci", first.check, first.where, f"{first.run_id}:{first.attempt}"
                    )
                    if not _pair_already_current(
                        record,
                        ident,
                        streak,
                        obs,
                        root=root,
                        now=now,
                        rebuild=rebuild,
                        ci_rebuild=ci_rebuild,
                        pair_retries=pair_retries,
                    ):
                        line = _make_resolved_pair(
                            streak,
                            obs,
                            root=root,
                            gh=gh,
                            known=known,
                            at=at,
                            compare_cache=compare_cache,
                            later_skipped=False,
                            log_reader=log_reader,
                        )
                        if pair_retries is not None and ident in record.pairs:
                            pair_retries[ident] = at
                        if line is not None:
                            made.append(line)
                    streak = None
                elif obs.end == "skipped" and streak is not None:
                    streak.pending_skip = obs

            if streak is not None:
                line = _finalize_open_ci_streak(
                    streak,
                    pr,
                    record,
                    known,
                    root,
                    gh,
                    now,
                    at,
                    compare_cache,
                    pr_cache,
                    pr_states,
                    pair_retries,
                    rebuild=rebuild,
                    ci_rebuild=ci_rebuild,
                    log_reader=log_reader,
                    unread=unread,
                )
                if line is not None:
                    made.append(line)
            done = idx_g + 1
            if progress is not None:
                progress["groups_done"] = done
    finally:
        if progress is not None:
            if done < len(ordered_groups):
                pending: set[str] = set()
                for _, rem_items in ordered_groups[done:]:
                    pending.update(_group_days(rem_items))
                progress["pending_days"] = pending
            else:
                progress["pending_days"] = set()
    return made


def _same_local_lineage(
    root: Path | None,
    streak: _Streak,
    obs: _Obs,
    is_ancestor: Callable[[str, str], bool | None] | None = None,
) -> bool:
    """Whether `obs` continues `streak`'s branch lineage without mixing unrelated worktrees or
    ambiguous null-head observations. `is_ancestor` answers for a pass over many runs (see
    `_local_ancestry`); without it git is asked for this pair alone."""
    prev_scope, next_scope = streak.last.scope_id, obs.scope_id
    if prev_scope is not None and next_scope is not None and prev_scope != next_scope:
        return False
    prev_head, next_head = streak.last.head, obs.head
    if not prev_head or not next_head:
        return False
    if prev_head == next_head:
        if prev_scope is not None or next_scope is not None:
            return prev_scope == next_scope
        return streak.last.context == obs.context
    if root is None:
        return False
    if is_ancestor is not None:
        return is_ancestor(prev_head, next_head) is True
    return git_is_ancestor(root, prev_head, next_head) is True


def _local_ancestry(
    root: Path | None, observations: list[_Obs]
) -> Callable[[str, str], bool | None] | None:
    """One answer to `git_is_ancestor` for the whole pass. Each verify run is compared with
    every open streak of its check, so asking git pair by pair started tens of thousands of
    processes on a week of three machines' runs. The heads are read once (`head_ancestry`);
    where git cannot give that, each pair is asked once and kept."""
    if root is None:
        return None
    batched = head_ancestry(root, (obs.head for obs in observations if obs.head))
    if batched is not None:
        return batched
    asked: dict[tuple[str, str], bool | None] = {}

    def one_by_one(earlier: str, later: str) -> bool | None:
        if (earlier, later) not in asked:
            asked[(earlier, later)] = git_is_ancestor(root, earlier, later)
        return asked[(earlier, later)]

    return one_by_one


def build_local_pairs(
    record: Record, known: Known | None, root: Path | None, now: datetime, at: str
) -> list[dict]:
    """Build finalized local `pair` lines from `record.verifies`."""
    observations = _local_observations(record, known)
    grouped: dict[str, list[_Obs]] = {}
    for obs in observations:
        grouped.setdefault(obs.check, []).append(obs)
    is_ancestor = _local_ancestry(root, observations)
    compare_cache: dict[tuple[str, str], dict | None] = {}
    made: list[dict] = []

    for _check, items in sorted(grouped.items()):
        open_streaks: list[_Streak] = []
        for obs in items:
            working("pairing the failures and passes of local runs")
            matched_idx: int | None = None
            for idx in range(len(open_streaks) - 1, -1, -1):
                if _same_local_lineage(root, open_streaks[idx], obs, is_ancestor):
                    matched_idx = idx
                    break
            if obs.end == "failed":
                if matched_idx is not None:
                    open_streaks[matched_idx].pending_skip = None
                    open_streaks[matched_idx].extend(obs)
                else:
                    open_streaks.append(
                        _Streak(first=obs, last=obs, tests_failed=list(obs.tests_failed))
                    )
            elif obs.end == "passed" and matched_idx is not None:
                streak = open_streaks.pop(matched_idx)
                line = _make_resolved_pair(
                    streak,
                    obs,
                    root=root,
                    gh=None,
                    known=known,
                    at=at,
                    compare_cache=compare_cache,
                    later_skipped=False,
                )
                if line is not None:
                    made.append(line)
            elif obs.end == "skipped" and matched_idx is not None:
                open_streaks[matched_idx].pending_skip = obs

        for streak in open_streaks:
            if streak.pending_skip is not None:
                line = _make_resolved_pair(
                    streak,
                    streak.pending_skip,
                    root=root,
                    gh=None,
                    known=known,
                    at=at,
                    compare_cache=compare_cache,
                    later_skipped=True,
                )
            elif now - streak.last.at >= UNRESOLVED_AFTER:
                line = _make_unpaired_line(streak, "unresolved", root=root, at=at)
            else:
                line = None
            if line is not None:
                made.append(line)
    return made


@dataclass
class PairCollectOutcome:
    pairs: int
    unresolved: int
    superseded: int
    stop_kind: str | None = None  # "requests" | "allowance" | "service" | "source" | None
    stop_detail: str | None = None
    pairs_left: int = 0
    pending_days: set[str] = field(default_factory=set)


def collect_pairs(  # noqa: C901 - pair collection orchestration
    collection: Collection,
    root: Path | None,
    sources: list[str],
    *,
    rebuild: bool = False,
    ci_rebuild: Rebuild | None = None,
) -> PairCollectOutcome:
    """Compute and persist new/updated `pair` lines for collected sources, returning counts,
    interruption status, and any UTC days whose pending pair work must hold back folding."""
    from botcore.commands.gate_outcome.github import Stop

    at = collection._at()  # noqa: SLF001 - collection's own timestamp
    candidates: list[dict] = []
    want_sources: set[str] = set()
    stop_kind: str | None = None
    stop_detail: str | None = None
    progress: dict[str, object] = {}
    if "runs" in sources:
        want_sources.add("local")
        candidates.extend(
            build_local_pairs(collection.record, collection.known, root, collection.now, at)
        )
    if "ci" in sources:
        want_sources.add("ci")
        pr_states = collection.state.setdefault("pr_states", {})
        if not isinstance(pr_states, dict):
            pr_states = collection.state["pr_states"] = {}
        pair_retries = collection.state.setdefault("pair_retries", {})
        if not isinstance(pair_retries, dict):
            pair_retries = collection.state["pair_retries"] = {}
        try:
            build_ci_pairs(
                collection.record,
                collection.known,
                root,
                collection.gh,
                collection.now,
                at,
                rebuild=rebuild,
                ci_rebuild=ci_rebuild,
                out=candidates,
                pr_states=pr_states,
                pair_retries=pair_retries,
                log_reader=collection.get_job_log,
                progress=progress,
                window_start=collection.start,
            )
        except Stop as exc:
            stop_kind = exc.why
        except ServiceUnavailable as exc:
            stop_kind = "service"
            stop_detail = str(exc)
        except SourceUnreadable as exc:
            stop_kind = "source"
            stop_detail = str(exc)
        finally:
            save_state(collection.folder, collection.state)

    fresh = [
        line
        for line in candidates
        if not same_pair(line, collection.record.pairs.get(line["id"]))
        and (
            collection.record.pairs.get(line["id"]) is None
            or pair_rank(line) >= pair_rank(collection.record.pairs[line["id"]])
        )
    ]
    collection._write(fresh)  # noqa: SLF001 - collection's own writer

    pairs_count = 0
    unresolved_count = 0
    superseded_count = 0
    held = held_unpaired(collection.record, collection.start) if "ci" in want_sources else set()
    for line in dedupe_pairs(collection.record.pairs).values():
        if line["source"] not in want_sources or line["id"] in held:
            continue
        failed_at = parse_time(line["failed_at"])
        if failed_at is None or not (collection.start <= failed_at <= collection.now):
            continue
        if line["label"] == "unresolved":
            unresolved_count += 1
        elif line["label"] == "superseded":
            superseded_count += 1
        else:
            pairs_count += 1

    raw_total = progress.get("groups_total")
    raw_done = progress.get("groups_done")
    total_g = raw_total if isinstance(raw_total, int) else 0
    done_g = raw_done if isinstance(raw_done, int) else 0
    pending_days = progress.get("pending_days")
    return PairCollectOutcome(
        pairs=pairs_count,
        unresolved=unresolved_count,
        superseded=superseded_count,
        stop_kind=stop_kind,
        stop_detail=stop_detail,
        pairs_left=max(0, total_g - done_g) if stop_kind is not None else 0,
        pending_days=set(pending_days)
        if isinstance(pending_days, set) and stop_kind is not None
        else set(),
    )
