"""GitHub Actions workflow re-run mixin for ``GhGitHub``.

Handles single-retry recovery when a pull-request body edit races with ``synchronize`` and cancels
either the required check itself (#3292) or a sibling ``pull_request`` workflow (#3501).
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from botcore_factory.gateway.service_workflow import (
    _timestamp_at_or_after,
    actions_run_id_from_url,
)
from botcore_factory.real_run import Run
from botcore_factory.world import WorldError

if TYPE_CHECKING:
    from botcore_factory.real_gateway import GatewayBridge

_REAL_CHECK_FAILURES = frozenset({"failure", "timed_out", "action_required", "startup_failure"})
_PASSING_WORKFLOW_CONCLUSIONS = frozenset({"success", "neutral", "skipped"})
_MAX_RERUN_BATCH = 50


def _positive_int(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _check_suite_id(run: dict[str, Any]) -> int | None:
    suite = run.get("check_suite")
    return _positive_int(suite.get("id")) if isinstance(suite, dict) else None


def _latest_check_run(runs: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Newest check run of one name: a queued run with ``started_at: None`` is never shadowed by
    an older completed run."""
    return max(
        runs,
        key=lambda run: (
            run.get("status") != "completed" and not run.get("started_at"),
            run.get("started_at") or "",
            int(run.get("id") or 0),
        ),
    )


def _actions_run_ids(run: dict[str, Any]) -> list[int]:
    ids: list[int] = []
    for key in ("details_url", "html_url"):
        raw = run.get(key)
        if not raw:
            continue
        parsed = actions_run_id_from_url(str(raw))
        if parsed is not None and parsed not in ids:
            ids.append(parsed)
    return ids


def _actions_run_id(run: dict[str, Any]) -> int | None:
    ids = _actions_run_ids(run)
    return ids[0] if ids else None


def _check_scope(run: dict[str, Any]) -> tuple[str, Any]:
    suite_id = _check_suite_id(run)
    if suite_id is not None:
        return ("suite", suite_id)
    run_id = _actions_run_id(run)
    if run_id is not None:
        return ("run", run_id)
    return ("check", run.get("id"))


def _has_other_failed_check(
    check_runs: Sequence[dict[str, Any]], latest: dict[str, Any], name: str
) -> bool:
    """Whether any check group other than ``latest``'s own ``(scope, name)`` had a real failure."""
    target_group_key = (_check_scope(latest), name)
    by_scope_name: dict[tuple[tuple[str, Any], str], list[dict[str, Any]]] = {}
    for run in check_runs:
        run_name = str(run.get("name") or "")
        if not run_name:
            continue
        by_scope_name.setdefault((_check_scope(run), run_name), []).append(run)
    for group_key, group in by_scope_name.items():
        if group_key == target_group_key:
            continue
        other_latest = _latest_check_run(group)
        if (
            other_latest.get("status") == "completed"
            and other_latest.get("conclusion") in _REAL_CHECK_FAILURES
        ):
            return True
    return False


def _cancelled_or_retried_siblings(
    latest_by_workflow: dict[Any, dict[str, Any]],
    target_key: Any,
    target_run_id: int,
    target_started: str,
) -> tuple[list[int], bool] | None:
    """Collect cancelled sibling workflow IDs and whether a sibling already retried freshly.

    Returns ``None`` if any other sibling workflow concluded with a real failure.
    """
    other_cancelled: list[int] = []
    already_reran_sibling = False
    for key, wf_run in latest_by_workflow.items():
        if int(wf_run["id"]) == target_run_id or key == target_key:
            continue
        wf_status = wf_run.get("status")
        attempt = int(wf_run.get("run_attempt") or 1)
        if wf_status != "completed":
            if attempt > 1:
                already_reran_sibling = True
            continue
        conclusion = wf_run.get("conclusion")
        if conclusion == "cancelled":
            other_cancelled.append(int(wf_run["id"]))
        elif conclusion not in _PASSING_WORKFLOW_CONCLUSIONS:
            return None
        elif attempt > 1:
            wf_ts = str(wf_run.get("updated_at") or wf_run.get("run_started_at") or "")
            if _timestamp_at_or_after(wf_ts, target_started):
                already_reran_sibling = True
    return other_cancelled, already_reran_sibling


class GitHubRerunMixin:
    """Mixin supplying Actions workflow re-run recovery for ``GhGitHub``."""

    if TYPE_CHECKING:
        run: Run
        _gateway: GatewayBridge

        def repository(self) -> str: ...
        def _pages(self, path: str, key: str) -> list[dict[str, Any]]: ...

    def _latest_pr_workflows(
        self, repository: str, pr: int, head: str, target_run_id: int
    ) -> tuple[dict[Any, dict[str, Any]], Any]:
        """Latest ``pull_request`` workflow run per workflow on ``head`` for ``pr``."""
        workflow_runs = self._pages(
            f"repos/{repository}/actions/runs?head_sha={head}&event=pull_request",
            "workflow_runs",
        )
        latest_by_workflow: dict[Any, dict[str, Any]] = {}
        target_key: Any = None
        for wf_run in workflow_runs:
            prs_on_run = wf_run.get("pull_requests") or []
            if not any(item.get("number") == pr for item in prs_on_run):
                continue
            key = wf_run.get("workflow_id") or wf_run.get("path") or wf_run.get("id")
            if int(wf_run["id"]) == target_run_id:
                target_key = key
            prev = latest_by_workflow.get(key)
            if prev is None or int(wf_run["id"]) > int(prev["id"]):
                latest_by_workflow[key] = wf_run
        return latest_by_workflow, target_key

    def _resolve_target_rerun(
        self,
        pr: int,
        name: str,
        head: str,
        target_run_id: int,
        latest_by_workflow: dict[Any, dict[str, Any]],
        target_key: Any,
        allowed_conclusions: tuple[str, ...],
    ) -> int | None:
        if target_key is None or target_key not in latest_by_workflow:
            raise WorldError(
                f"{name} workflow run {target_run_id} on PR {pr} at {head} "
                f"is not positively associated with PR {pr}"
            )
        latest_target = latest_by_workflow[target_key]
        if latest_target.get("status") != "completed":
            # A newer run of this workflow (or this run's retry) is already live; never
            # cancel it by re-running an older run in the same concurrency group.
            return None
        if latest_target.get("conclusion") in allowed_conclusions:
            return int(latest_target["id"])
        raise WorldError(
            f"{name} workflow on PR {pr} at {head} already completed as "
            f"{latest_target.get('conclusion')}"
        )

    def _post_reruns(
        self,
        repository: str,
        pr: int,
        head: str,
        other_cancelled: Sequence[int],
        target_to_rerun: int | None,
    ) -> None:
        run_ids = list(
            dict.fromkeys(
                [
                    *sorted(other_cancelled),
                    *([target_to_rerun] if target_to_rerun is not None else []),
                ]
            )
        )
        if not run_ids:
            return
        for offset in range(0, len(run_ids), _MAX_RERUN_BATCH):
            batch = run_ids[offset : offset + _MAX_RERUN_BATCH]
            self._gateway.call(
                "workflow-rerun",
                {"repo": repository, "number": pr, "head": head, "run_ids": batch},
            )

    def rerun_check(self, pr: int, name: str, head: str) -> None:
        """Re-run a cancelled GitHub Actions required check on ``head`` (lushly-dev/afd#3292).

        Both ``ci.yml`` and ``ci-ok.yml`` trigger on pull-request body edits, so an ``edited``
        event arriving after ``synchronize`` can cancel both on ``head``. Re-running other
        cancelled ``pull_request`` workflow runs on ``head`` before ``name``'s workflow run keeps
        ``ci-ok`` from failing on a still-cancelled sibling workflow.
        """
        repository = self.repository()
        check_runs = self._pages(f"repos/{repository}/commits/{head}/check-runs", "check_runs")
        mine = [run for run in check_runs if run.get("name") == name]
        if not mine:
            raise WorldError(f"No cancelled check run named {name} on PR {pr} at {head}")
        latest = _latest_check_run(mine)
        if latest.get("status") != "completed" or latest.get("conclusion") != "cancelled":
            state = latest.get("conclusion") or latest.get("status")
            raise WorldError(f"{name} on PR {pr} at {head} is {state}, not cancelled")
        target_run_id = _actions_run_id(latest)
        if target_run_id is None:
            raise WorldError(
                f"Check run {name} on PR {pr} at {head} has no GitHub Actions workflow run"
            )
        latest_by_workflow, target_key = self._latest_pr_workflows(
            repository, pr, head, target_run_id
        )
        other_cancelled = [
            int(wf_run["id"])
            for key, wf_run in latest_by_workflow.items()
            if wf_run.get("status") == "completed"
            and wf_run.get("conclusion") == "cancelled"
            and int(wf_run["id"]) != target_run_id
            and (target_key is None or key != target_key)
        ]
        target_to_rerun = self._resolve_target_rerun(
            pr, name, head, target_run_id, latest_by_workflow, target_key, ("cancelled",)
        )
        self._post_reruns(repository, pr, head, other_cancelled, target_to_rerun)

    def rerun_check_if_cancelled_siblings(self, pr: int, name: str, head: str) -> bool:
        """Re-run cancelled sibling workflows and failed ``name`` on ``head`` when a body edit
        cancelled a sibling while ``name`` survived and concluded ``failure`` (#3501)."""
        repository = self.repository()
        check_runs = self._pages(f"repos/{repository}/commits/{head}/check-runs", "check_runs")
        mine = [run for run in check_runs if run.get("name") == name]
        if not mine:
            return False
        latest = _latest_check_run(mine)
        if latest.get("status") != "completed":
            raise WorldError(f"{name} on PR {pr} at {head} is {latest.get('status')}, not failed")
        if latest.get("conclusion") != "failure":
            if latest.get("conclusion") in ("success", "skipped", "cancelled", "stale"):
                raise WorldError(
                    f"{name} on PR {pr} at {head} is {latest.get('conclusion')}, not failed"
                )
            return False
        target_run_id = _actions_run_id(latest)
        if target_run_id is None:
            return False
        if _has_other_failed_check(check_runs, latest, name):
            return False
        latest_by_workflow, target_key = self._latest_pr_workflows(
            repository, pr, head, target_run_id
        )
        if target_key is None or target_key not in latest_by_workflow:
            return False
        latest_target = latest_by_workflow[target_key]
        siblings = _cancelled_or_retried_siblings(
            latest_by_workflow, target_key, target_run_id, str(latest.get("started_at") or "")
        )
        if siblings is None:
            return False
        other_cancelled, already_reran_sibling = siblings
        if not other_cancelled and not already_reran_sibling:
            return False
        target_to_rerun = self._resolve_target_rerun(
            pr,
            name,
            head,
            target_run_id,
            latest_by_workflow,
            target_key,
            ("failure", "cancelled"),
        )
        if target_to_rerun is not None and latest_target.get("conclusion") == "failure":
            target_suite_id = _positive_int(latest_target.get("check_suite_id"))
            if (
                int(latest_target.get("run_attempt") or 1) > 1
                or target_suite_id is None
                or _check_suite_id(latest) != target_suite_id
                or any(rid != target_to_rerun for rid in _actions_run_ids(latest))
            ):
                return False
        self._post_reruns(repository, pr, head, other_cancelled, target_to_rerun)
        return True
