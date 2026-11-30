"""GitHub Actions workflow re-run mixin for ``GhGitHub``.

Handles single-retry recovery when a pull-request body edit races with ``synchronize`` and cancels
either the required check itself (#3292) or a sibling ``pull_request`` workflow (#3501).
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from botcore_factory.real_run import Run
from botcore_factory.world import WorldError

_REAL_CHECK_FAILURES = frozenset({"failure", "timed_out", "action_required", "startup_failure"})
_PASSING_WORKFLOW_CONCLUSIONS = frozenset({"success", "neutral", "skipped"})
_RUN_URL_RE = re.compile(r"/actions/runs/(\d+)(?:/|$)")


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


def _actions_run_id(run: dict[str, Any]) -> int | None:
    url = str(run.get("details_url") or run.get("html_url") or "")
    matched = _RUN_URL_RE.search(url)
    return int(matched.group(1)) if matched else None


class GitHubRerunMixin:
    """Mixin supplying Actions workflow re-run recovery for ``GhGitHub``."""

    if TYPE_CHECKING:
        run: Run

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
            if prs_on_run and not any(item.get("number") == pr for item in prs_on_run):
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
            return target_run_id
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
        self, repository: str, other_cancelled: Sequence[int], target_to_rerun: int | None
    ) -> None:
        run_ids = [
            *sorted(other_cancelled),
            *([target_to_rerun] if target_to_rerun is not None else []),
        ]
        for run_id in run_ids:
            self.run(
                ["gh", "api", "--method", "POST", f"repos/{repository}/actions/runs/{run_id}/rerun"]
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
        self._post_reruns(repository, other_cancelled, target_to_rerun)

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
        # Refuse if any other check run on head has a real failure, including a fail-fast job
        # inside a cancelled workflow or an external failing check. Group by (workflow run or
        # check suite, job name) so same-named jobs across workflows never shadow each other.
        by_scope_name: dict[tuple[Any, str], list[dict[str, Any]]] = {}
        for run in check_runs:
            run_name = str(run.get("name") or "")
            if not run_name or run_name == name:
                continue
            run_id = _actions_run_id(run)
            scope: Any = (
                ("run", run_id)
                if run_id is not None
                else ("suite", (run.get("check_suite") or {}).get("id"))
            )
            by_scope_name.setdefault((scope, run_name), []).append(run)
        for group in by_scope_name.values():
            other_latest = _latest_check_run(group)
            if (
                other_latest.get("status") == "completed"
                and other_latest.get("conclusion") in _REAL_CHECK_FAILURES
            ):
                return False
        latest_by_workflow, target_key = self._latest_pr_workflows(
            repository, pr, head, target_run_id
        )
        target_started = str(latest.get("started_at") or "")
        other_cancelled: list[int] = []
        already_reran_sibling = False
        for key, wf_run in latest_by_workflow.items():
            if int(wf_run["id"]) == target_run_id or (target_key is not None and key == target_key):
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
                return False
            elif attempt > 1:
                wf_ts = str(wf_run.get("updated_at") or wf_run.get("run_started_at") or "")
                if not wf_ts or not target_started or wf_ts >= target_started:
                    already_reran_sibling = True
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
        self._post_reruns(repository, other_cancelled, target_to_rerun)
        return True
