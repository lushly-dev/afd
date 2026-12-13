"""Scoped GitHub Actions workflow re-run orchestration (``workflow-rerun``) for Gateway.

Restricted to the ``lane`` and ``owner`` routes on open, bot-authored pull requests at their
exact current head SHA, and only for the latest ``pull_request`` workflow runs positively
associated with that PR that were cancelled (or a first-attempt failed required-check run
verified by GitHub-issued ``check_suite_id``, accompanied by a cancelled or freshly retried
sibling workflow with no real check-run failures in any other suite, #3501).
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from afd import CommandResult, success

from botcore_factory.gateway.claims import parse_time

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

_REAL_FAILURES = frozenset({"failure", "timed_out", "action_required", "startup_failure"})
_PASSING_CONCLUSIONS = frozenset({"success", "neutral", "skipped"})
_RUN_URL_RE = re.compile(r"/actions/runs/(\d+)(?:/|$)")


def actions_run_id_from_url(url: str) -> int | None:
    """Extract a GitHub Actions workflow run ID from the URL path (ignoring query/fragment)."""
    path = urlsplit(url.strip()).path
    matched = _RUN_URL_RE.search(path)
    return int(matched.group(1)) if matched else None


def _positive_int(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _workflow_key(run: dict[str, Any]) -> Any:
    return run.get("workflowId") or run.get("path") or run["id"]


def _check_started_at(run: dict[str, Any]) -> str:
    return str(run.get("queuedAt") or run.get("startedAt") or run.get("started_at") or "")


def _check_suite_id(run: dict[str, Any]) -> int | None:
    direct = _positive_int(run.get("checkSuiteId"))
    if direct is not None:
        return direct
    suite = run.get("check_suite")
    return _positive_int(suite.get("id")) if isinstance(suite, dict) else None


def _check_workflow_run_ids(run: dict[str, Any]) -> list[int]:
    ids: list[int] = []
    raw_id = _positive_int(run.get("workflowRunId"))
    if raw_id is not None:
        ids.append(raw_id)
    for key in ("detailsUrl", "details_url", "htmlUrl", "html_url"):
        raw_url = run.get(key)
        if not raw_url:
            continue
        parsed = actions_run_id_from_url(str(raw_url))
        if parsed is not None and parsed not in ids:
            ids.append(parsed)
    return ids


def _check_workflow_run_id(run: dict[str, Any]) -> int | None:
    ids = _check_workflow_run_ids(run)
    return ids[0] if ids else None


def _check_scope(run: dict[str, Any]) -> tuple[str, Any]:
    suite_id = _check_suite_id(run)
    if suite_id is not None:
        return ("suite", suite_id)
    wf_id = _check_workflow_run_id(run)
    if wf_id is not None:
        return ("run", wf_id)
    return ("check", run.get("id"))


def _latest_check_run(runs: Sequence[dict[str, Any]]) -> dict[str, Any]:
    return max(
        runs,
        key=lambda run: (
            run.get("status") != "completed" and not _check_started_at(run),
            _check_started_at(run),
            int(run.get("id") or 0),
        ),
    )


def _timestamp_at_or_after(wf_ts: str, target_started: str) -> bool:
    """Fail-closed freshness comparison requiring two valid timezone-aware ISO 8601 timestamps."""
    if not wf_ts or not target_started:
        return False
    try:
        wf_dt = parse_time(wf_ts)
        target_dt = parse_time(target_started)
    except ValueError:
        return False
    if wf_dt is None or target_dt is None or wf_dt.tzinfo is None or target_dt.tzinfo is None:
        return False
    return wf_dt >= target_dt


def _required_check_allows_failure_rerun(
    check_runs: Sequence[dict[str, Any]],
    required_name: str,
    target_run: dict[str, Any],
) -> tuple[bool, str]:
    """Verify ``target_run`` owns the failed required check via GitHub-issued ``checkSuiteId``
    (never trusting publisher-supplied ``details_url`` alone) and that no other check group
    (including another suite's same-named check or a fail-fast job inside a cancelled workflow)
    had a real failure."""
    target_run_id = int(target_run["id"])
    target_suite_id = _positive_int(target_run.get("checkSuiteId"))
    if target_suite_id is None:
        return False, ""
    target_group_key = (("suite", target_suite_id), required_name)

    by_scope_name: dict[tuple[tuple[str, Any], str], list[dict[str, Any]]] = {}
    for run in check_runs:
        name = str(run.get("name") or "")
        if not name:
            continue
        by_scope_name.setdefault((_check_scope(run), name), []).append(run)

    target_group = by_scope_name.get(target_group_key)
    if not target_group:
        return False, ""
    latest_required = _latest_check_run(target_group)
    if (
        latest_required.get("status") != "completed"
        or latest_required.get("conclusion") != "failure"
    ):
        return False, ""
    if any(url_run_id != target_run_id for url_run_id in _check_workflow_run_ids(latest_required)):
        return False, ""

    for group_key, group in by_scope_name.items():
        if group_key == target_group_key:
            continue
        other_latest = _latest_check_run(group)
        if (
            other_latest.get("status") == "completed"
            and other_latest.get("conclusion") in _REAL_FAILURES
        ):
            return False, ""
    return True, _check_started_at(latest_required)


def _has_cancelled_or_retried_sibling(
    latest_by_workflow: dict[Any, dict[str, Any]],
    target_key: Any,
    target_id: int,
    target_started: str,
) -> bool:
    """Whether ``#3501`` cancelled-sibling recovery applies for a failed required-check run.

    Requires at least one other workflow positively bound to this PR to be cancelled (or freshly
    retried with valid timestamps at or after ``target_started`` without failing) and no other
    workflow on the PR to have a completed real failure.
    """
    found_sibling = False
    for key, wf_run in latest_by_workflow.items():
        if key == target_key or int(wf_run["id"]) == target_id:
            continue
        status = wf_run.get("status")
        conclusion = wf_run.get("conclusion")
        attempt = int(wf_run.get("runAttempt") or 1)
        if status == "completed":
            if conclusion in _REAL_FAILURES:
                return False
            if conclusion == "cancelled":
                found_sibling = True
            elif attempt > 1 and conclusion in _PASSING_CONCLUSIONS:
                wf_ts = str(wf_run.get("updatedAt") or wf_run.get("runStartedAt") or "")
                if _timestamp_at_or_after(wf_ts, target_started):
                    found_sibling = True
        elif attempt > 1:
            found_sibling = True
    return found_sibling


def _plan_reruns(
    gw: Gateway,
    repo: str,
    number: int,
    head: str,
    ordered_ids: list[int],
    runs: list[dict[str, Any]],
) -> tuple[list[int], list[int]]:
    """Validate every requested workflow run before spending budget or posting any re-run."""
    from botcore_factory.gateway.service import refuse

    pr_runs = [
        run for run in runs if run.get("headSha") == head and run.get("event") == "pull_request"
    ]
    by_id: dict[int, dict[str, Any]] = {int(run["id"]): run for run in pr_runs}
    latest_by_workflow: dict[Any, dict[str, Any]] = {}
    for run in pr_runs:
        prs = run.get("pullRequests") or []
        if number not in prs:
            continue
        key = _workflow_key(run)
        prev = latest_by_workflow.get(key)
        if prev is None or int(run["id"]) > int(prev["id"]):
            latest_by_workflow[key] = run

    check_runs_cache: list[dict[str, Any]] | None = None
    to_rerun: list[int] = []
    skipped: list[int] = []
    for run_id in ordered_ids:
        found = by_id.get(run_id)
        if found is None:
            raise refuse(
                "WORKFLOW_RUN_NOT_FOUND",
                f"Workflow run {run_id} is not a pull_request run on {head}",
                "Pass pull_request workflow run IDs belonging to the PR's current head",
                runId=run_id,
                head=head,
            )
        prs = found.get("pullRequests") or []
        if number not in prs:
            raise refuse(
                "WORKFLOW_RUN_MISMATCH",
                f"Workflow run {run_id} is not positively associated with pull request {number}",
                "Pass pull_request workflow run IDs explicitly linked to the target bot PR",
                runId=run_id,
                number=number,
            )
        key = _workflow_key(found)
        latest = latest_by_workflow.get(key)
        if latest is not None and int(latest["id"]) != run_id:
            raise refuse(
                "WORKFLOW_RUN_SUPERSEDED",
                f"Workflow run {run_id} is superseded by newer run {latest['id']} "
                f"({latest.get('conclusion') or latest.get('status')})",
                "Re-read the head's workflow runs and target only the latest run per workflow",
                runId=run_id,
                latestRunId=int(latest["id"]),
            )
        if found.get("status") != "completed":
            skipped.append(run_id)
            continue
        conclusion = found.get("conclusion")
        if conclusion == "cancelled":
            to_rerun.append(run_id)
            continue
        if conclusion == "failure" and int(found.get("runAttempt") or 1) <= 1:
            if check_runs_cache is None:
                check_runs_cache = gw.github.check_runs(repo, head)
            allowed, target_started = _required_check_allows_failure_rerun(
                check_runs_cache, gw.config.required_check.name, found
            )
            if allowed and _has_cancelled_or_retried_sibling(
                latest_by_workflow, key, run_id, target_started
            ):
                to_rerun.append(run_id)
                continue
        raise refuse(
            "WORKFLOW_RUN_NOT_RERUNNABLE",
            f"Workflow run {run_id} on PR {number} concluded {conclusion!r} and is not eligible "
            "for cancelled-workflow re-run",
            "Only cancelled pull_request workflows (or a first-attempt failed required check with "
            "a cancelled/freshly-retried sibling and no failing jobs) can be re-run",
            runId=run_id,
            conclusion=conclusion,
        )
    return to_rerun, skipped


def workflow_rerun(
    gw: Gateway,
    repo: str,
    number: int,
    head: str,
    run_ids: list[int],
) -> CommandResult[Any]:
    """Re-run cancelled (or sibling-cancelled) ``pull_request`` workflow runs on an open
    bot-authored PR's exact current head."""
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    from botcore_factory.gateway.retained_scope import require_pull

    pull = gw.pull_or_refuse(repo, number)
    require_pull(gw.state, repo, pull)
    state = gw.pull_state(pull)
    if state != "open":
        raise refuse(
            "PR_CLOSED",
            f"Pull request {number} is {state}, not open",
            "Workflow re-runs are allowed only on open bot-authored pull requests",
            number=number,
            state=state,
        )
    if pull.get("author") != gw.config.bot:
        raise refuse(
            "NOT_GATEWAY_PR",
            f"Pull request {number} was not opened by the gateway ({gw.config.bot})",
            "Workflow re-runs through the gateway are restricted to bot-authored pull requests",
            number=number,
        )
    if pull["head"] != head:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head is {pull['head']}, not {head}",
            "The branch moved: inspect workflow runs on the current head before retrying",
            head=pull["head"],
        )
    ordered_ids = list(dict.fromkeys(run_ids))
    runs = gw.github.workflow_runs(repo, head)
    to_rerun, skipped = _plan_reruns(gw, repo, number, head, ordered_ids, runs)
    if not to_rerun:
        return success(
            {
                "number": number,
                "head": head,
                "rerun": [],
                "skipped": skipped,
                "changed": False,
            },
            reasoning=f"All requested workflow runs on PR {number} are already in progress",
        )
    gw.spend("workflow-rerun", len(to_rerun))
    for run_id in to_rerun:
        gw.github.rerun_workflow(repo, run_id)
    return success(
        {
            "number": number,
            "head": head,
            "rerun": to_rerun,
            "skipped": skipped,
            "changed": True,
        },
        reasoning=f"Requested re-run of {len(to_rerun)} workflow run(s) on PR {number}",
    )
