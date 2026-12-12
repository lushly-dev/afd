"""The parts of a fixture world: GitHub, git, the clock, the machine, plans and processes,
each answering from the fixture's data and writing back to it (``FixtureWorld.save``)."""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import TYPE_CHECKING, Any

from botcore.failures import disk_full, failing_tests

from botcore_factory.claims import parse_time
from botcore_factory.fixture_lock import FixtureValidationLock as FixtureValidationLock
from botcore_factory.fixture_previews import preview_run, screens_run
from botcore_factory.fixture_writers import FixtureWriters
from botcore_factory.gateway.reviews import lane_name, lane_refusal
from botcore_factory.job import final_attempts, flaky
from botcore_factory.labels import ACCEPTED, acceptance_from, author_identity
from botcore_factory.world import (
    LANE_HOST_VARIABLE,
    TAIL_LINES,
    Comment,
    Completed,
    FoldOutcome,
    GatewayError,
    HostRecord,
    Issue,
    MergeOutcome,
    MergeProgress,
    Plan,
    PrChange,
    PullRequest,
    QueueEntry,
    WorldError,
)

if TYPE_CHECKING:
    from botcore_factory.fixture_world import FixtureWorld

DEFAULT_NOW = "2030-01-01T00:00:00Z"


def _issue(data: dict[str, Any], *, one: bool = False) -> Issue:
    """An issue as a list read gives it, or, with ``one``, as the gateway's one-issue read does,
    which dates ``intake:accepted`` from the fixture's ``accepted: {at, editedAt}``."""
    return Issue(
        number=data["number"],
        title=data.get("title", f"Issue {data['number']}"),
        labels=tuple(data.get("labels", [])),
        assignees=tuple(data.get("assignees", [])),
        created_at=data.get("createdAt", ""),
        state=data.get("state", "OPEN"),
        author=author_identity(data.get("author")),
        acceptance=(
            acceptance_from(data.get("accepted"))
            if one and ACCEPTED in data.get("labels", [])
            else None
        ),
        parent=data.get("parent"),
    )


class FixtureGitHub(FixtureWriters):
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def repository(self) -> str:
        return self.store.data.get("repository") or "example-org/example-repo"

    def list_issues(self) -> list[Issue]:
        return [
            _issue(issue)
            for issue in self.store.data.get("issues", [])
            if issue.get("state", "OPEN") == "OPEN"
        ]

    def get_issue(self, number: int) -> Issue:
        """``outcomes.getIssue`` (per issue number) ``fail: ...`` fails the read as an outage
        would; a number the fixture has no issue for raises IssueNotFound."""
        _fail(self.store, "getIssue", str(number))
        return _issue(self.store.issue_data(number), one=True)

    def comments(self, number: int) -> list[Comment]:
        return [
            Comment(c["id"], c["body"], c.get("author", ""), c.get("createdAt", ""))
            for c in self.store.issue_data(number).get("comments", [])
        ]

    def list_claims(self, stale: bool | None = None) -> dict[int, Any] | None:
        return None

    def claim_issues(
        self,
        numbers: Sequence[int],
        branch: str,
        machine: str,
        lease_hours: float | None = None,
    ) -> bool:
        return False

    def release_issue(self, number: int, branch: str, machine: str, reason: str) -> bool:
        return False

    def gateway_ready(self) -> bool:
        return True

    def finalize_merged_pr(self, pr: int, head: str) -> None:
        return None

    def edit_labels(self, number: int, add: Sequence[str] = (), remove: Sequence[str] = ()) -> None:
        issue = self.store.issue_data(number)
        labels = [label for label in issue.get("labels", []) if label not in set(remove)]
        labels += [label for label in add if label not in labels]
        issue["labels"] = labels
        self.store.save()

    def assign_issue(self, number: int, assignee: str = "@me") -> None:
        _fail(self.store, "assignIssue", str(number))
        issue = self.store.issue_data(number)
        resolved = "owner" if assignee == "@me" else assignee
        assignees = list(issue.get("assignees", []))
        if resolved and resolved not in assignees:
            assignees.append(resolved)
        issue["assignees"] = assignees
        self.store.save()

    def add_comment(self, number: int, body: str) -> Comment:
        issue = self.store.issue_data(number)
        comments = issue.setdefault("comments", [])
        comment = {
            "id": f"{number}-{len(comments) + 1}",
            "body": body,
            "author": "factory",
            "createdAt": FixtureClock(self.store).stamp(),
        }
        comments.append(comment)
        self.store.save()
        return Comment(comment["id"], body, "factory", comment["createdAt"])

    def open_pull_requests(self) -> list[PullRequest]:
        closes: dict[int, set[int]] = {}
        for issue in self.store.data.get("issues", []):
            for pr in issue.get("openPrs", []):
                number = pr if isinstance(pr, int) else pr["number"]
                closes.setdefault(number, set()).add(issue["number"])
        listed = {pr["number"]: pr for pr in self.store.data.get("pullRequests", [])}
        for number, pr in listed.items():
            closes.setdefault(number, set()).update(pr.get("closes", []))
        return [
            PullRequest(
                number,
                listed.get(number, {}).get("branch", ""),
                tuple(sorted(issues)),
                base=listed.get(number, {}).get("base", "main"),
                cross_repository=bool(listed.get(number, {}).get("crossRepository", False)),
                by_bot=bool(listed.get(number, {}).get("byBot", True)),  # The gateway's PRs.
                foreign_closes=tuple(listed.get(number, {}).get("foreignCloses", ())),
            )
            for number, issues in sorted(closes.items())
        ]

    def get_variable(self, name: str) -> str | None:
        variables = self.store.data.get("variables", {})
        val = self.store.data.get("laneHost") if name == LANE_HOST_VARIABLE else variables.get(name)
        return str(val) if val is not None else None

    def signed_in(self) -> bool:
        return "gh sign-in" not in self.store.this_machine().get("missing", [])

    def required_checks(self, branch: str) -> list[str]:
        """``requiredChecks``, or the example repository's ``ci-ok`` when
        ``requiredCheckOnMain`` is true."""
        data = self.store.data
        if "requiredChecks" in data:
            return list(data["requiredChecks"])
        return ["ci-ok"] if data.get("requiredCheckOnMain") else []

    def _prs(self) -> dict[str, Any]:
        prs: dict[str, Any] = self.store.data.setdefault("prs", {})
        return prs

    def comment_pr(self, pr: int, body: str) -> None:
        """Kept in the PR's ``comments``; ``outcomes.commentPr`` ``fail: ...`` refuses it."""
        _fail(self.store, "commentPr")
        found = self._prs()[str(pr)]
        found.setdefault("comments", []).append({"body": body})
        self.store.save()

    def set_open_pr_body(
        self,
        branch: str,
        body: str,
        base: str = "main",
        *,
        title: str | None = None,
        closes: Sequence[int] = (),
    ) -> int | None:
        _fail(self.store, "prBody", branch)
        for number, pr in self._prs().items():
            if pr["branch"] == branch and pr["state"] == "OPEN" and pr.get("base", "main") == base:
                pr["body"] = body
                # The head pushed when the body was given: the lane gives it before the push.
                pr["bodyAtHead"] = self.store.data.get("pushed", {}).get(branch, "")
                self.store.save()
                return int(number)
        return None

    def open_pr(
        self,
        branch: str,
        title: str,
        body: str,
        base: str = "main",
        closes: Sequence[int] | None = None,
    ) -> int:
        _fail(self.store, "pr", branch)
        for number, pr in self._prs().items():
            if pr["branch"] == branch and pr["state"] == "OPEN" and pr.get("base", "main") == base:
                return int(number)
        next_num = int(self.store.data.get("nextPr", 600))
        self.store.data["nextPr"] = next_num + 1
        head = self.store.data.get("pushed", {}).get(branch, "")
        self._prs()[str(next_num)] = {
            "branch": branch,
            "base": base,
            "title": title,
            "body": body,
            "head": head,
            "state": "OPEN",
        }
        self.store.save()
        return next_num

    def record_verification(self, head: str, passed: bool, summary: str) -> None:
        _fail(self.store, "verification", head)
        self.store.data.setdefault("verifications", {})[head] = {
            "passed": passed,
            "summary": summary,
        }
        self.store.save()

    def record_review(self, branch: str, head: str, lanes: list[dict[str, Any]]) -> dict[str, Any]:
        """Kept in ``reviews[head]`` by the gateway's rules (``LANE_REPEATED``,
        ``REVIEW_NOT_INDEPENDENT``); ``outcomes.reviewRecord`` ``fail: why`` makes the gateway
        unable to record it."""
        _fail(self.store, "reviewRecord", head)
        names = [lane_name(str(lane.get("lane", ""))) for lane in lanes]
        if not all(names):  # A lane blank once trimmed as the review script trims it.
            raise GatewayError("VALIDATION_ERROR", "A review lane needs a name")
        if len(set(names)) != len(names):
            raise GatewayError("LANE_REPEATED", "Each review lane may appear once")
        passed = bool(lanes) and all(lane.get("verdict") == "pass" for lane in lanes)
        if passed and lane_refusal(lanes) is not None:
            raise GatewayError(
                "REVIEW_NOT_INDEPENDENT", "A self-review alone is not a passing review"
            )
        verdict = "pass" if passed else "fail"
        record = {"head": head, "branch": branch, "verdict": verdict, "lanes": lanes}
        self.store.data.setdefault("reviews", {})[head] = record
        self.store.save()
        return {key: record[key] for key in ("head", "verdict", "lanes")}

    def review_get(self, head: str) -> dict[str, Any] | None:
        """``reviews[head]``, the gateway's records; ``outcomes.reviewGet`` ``fail: why`` makes
        the gateway unable to answer."""
        _fail(self.store, "reviewGet", head)
        record = self.store.data.get("reviews", {}).get(head)
        return dict(record) if record is not None else None

    def check_status(self, pr: int, name: str, head: str) -> str:
        """Bound to ``head``: a check reported for another head of the PR is not this one's.
        ``outcomes.checksByHead[head]`` wins over ``outcomes.checks[branch]``; a list value
        yields one status per read and sticks on its last element."""
        found = self._prs()[str(pr)]
        outcomes = self.store.data.get("outcomes")
        by_head = outcomes.get("checksByHead", {}) if isinstance(outcomes, dict) else {}
        if head in by_head:  # Also a merge queue's commit, which is no head of the PR.
            value = by_head[head]
            if isinstance(value, list):
                if not value:
                    return "success"
                current = str(value[0])
                if len(value) > 1:
                    by_head[head] = value[1:]
                    self.store.save()
                return current
            return str(value)
        if found.get("head") and found["head"] != head:
            return "missing"
        return _outcome(self.store, "checks", found["branch"], "success")

    def rerun_check(self, pr: int, name: str, head: str) -> None:
        """Record the re-run in ``reranChecks`` and advance the head's check outcome to
        ``outcomes.checksAfterRerun[branch]`` (a status or list of statuses, default ``success``);
        ``outcomes.rerunCheck`` ``fail: ...`` refuses."""
        found = self._prs()[str(pr)]
        branch = found["branch"]
        _fail(self.store, "rerunCheck", branch)
        self.store.data.setdefault("reranChecks", []).append({"pr": pr, "name": name, "head": head})
        outcomes = self.store.data.setdefault("outcomes", {})
        raw = outcomes.get("checksAfterRerun")
        if isinstance(raw, dict):
            after: Any = raw.get(branch, "success")
        elif raw is not None:
            after = raw
        else:
            after = "success"
        outcomes.setdefault("checksByHead", {})[head] = (
            list(after) if isinstance(after, list) else str(after)
        )
        self.store.save()

    def rerun_check_if_cancelled_siblings(self, pr: int, name: str, head: str) -> bool:
        """When ``outcomes.cancelledSiblings[branch]`` is truthy (and not ``fail: ...``),
        delegate to ``rerun_check`` and return True; otherwise return False."""
        found = self._prs()[str(pr)]
        branch = found["branch"]
        _fail(self.store, "cancelledSiblings", branch)
        outcomes = self.store.data.get("outcomes")
        raw = outcomes.get("cancelledSiblings") if isinstance(outcomes, dict) else None
        has_cancelled = bool(raw.get(branch, False)) if isinstance(raw, dict) else bool(raw)
        if not has_cancelled:
            return False
        self.rerun_check(pr, name, head)
        return True

    def merge_pr(self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None) -> None:
        """``outcomes.mergePr[branch]``: ``fail: ...`` refuses; ``lands-then-fail: ...`` merges
        and still reports a failure, as a timed-out API call can.

        With ``mergeQueue.required`` the request queues the pull request instead, as GitHub
        does behind a required merge queue: it stays ``OPEN`` in the queue, with the commit the
        queue built for it (``group@<pr>``), until ``mergeQueue.outcomes[branch]`` settles it
        (``merge_progress``)."""
        found = self._prs()[str(pr)]
        result = _outcome(self.store, "mergePr", found["branch"], "ok")
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "merge failed")
        if found.get("head") and found["head"] != head:
            raise WorldError(f"Head branch was modified: PR {pr}'s head is {found['head']}")
        if (self.store.data.get("mergeQueue") or {}).get("required"):
            # What ``gh pr merge`` does there: into the queue, the pull request being ready.
            self._queue(pr, found, head)
        else:
            self._merge(pr, found, head, f"main@{pr}")
        self.store.save()
        if result.startswith("lands-then-fail"):
            raise WorldError(result.split(":", 1)[1].strip() if ":" in result else "timed out")

    def enqueue_pr(
        self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None
    ) -> None:
        """Into the merge queue, bound to ``head``; ``outcomes.mergePr[branch]`` scripts a
        refusal or a lost answer as for ``merge_pr``. A base without a queue refuses."""
        found = self._prs()[str(pr)]
        result = _outcome(self.store, "mergePr", found["branch"], "ok")
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "enqueue failed")
        if not (self.store.data.get("mergeQueue") or {}).get("required"):
            raise WorldError("Merge queue is not enabled for the base branch")
        if found.get("head") and found["head"] != head:
            raise WorldError(
                f"Failed to add PR #{pr}: expected head oid does not match the current head oid"
            )
        self._queue(pr, found, head)
        self.store.save()
        if result.startswith("lands-then-fail"):
            raise WorldError(result.split(":", 1)[1].strip() if ":" in result else "timed out")

    def lane_heartbeat(
        self,
        host: str,
        running: bool,
        queued: int,
        last_merge_at: str | None = None,
    ) -> bool:
        _fail(self.store, "laneHeartbeat")
        if self.store.data.get("heartbeatConfigured") is False:
            return False
        beats = self.store.data.setdefault("heartbeats", [])
        beats.append(
            {
                "host": host,
                "running": running,
                "queued": int(queued),
                **({"lastMergeAt": last_merge_at} if last_merge_at is not None else {}),
            }
        )
        self.store.save()
        return True

    def _queue(self, pr: int, found: dict[str, Any], head: str) -> None:
        found["queuedHead"] = head
        position = (self.store.data.get("mergeQueue") or {}).get("position", 1)
        found.setdefault(
            "queue", {"state": "QUEUED", "position": position, "groupHead": f"group@{pr}"}
        )

    def _merge(self, pr: int, found: dict[str, Any], head: str, commit: str) -> None:
        found["state"] = "MERGED"
        found["mergedHead"] = head
        found["mergeCommit"] = commit
        self.store.data.setdefault("main", {})["head"] = commit

    def pr_state(self, pr: int) -> str:
        return str(self._prs()[str(pr)]["state"])

    def merge_progress(self, pr: int) -> MergeProgress:
        """A queued pull request is settled here, on a read, once the fixture says how:
        ``mergeQueue.outcomes[branch]`` is ``merge`` (the queue's commit becomes the base's
        head) or ``remove`` / ``remove: <reason>`` (it leaves the queue, still open). Without
        one it stays queued. ``outcomes.mergeProgress`` scripts a failed read."""
        _fail(self.store, "mergeProgress")
        found = self._prs()[str(pr)]
        queue = self.store.data.get("mergeQueue") or {}
        entry = found.get("queue")
        outcome = str((queue.get("outcomes") or {}).get(found["branch"], "wait"))
        if entry and found["state"] == "OPEN" and outcome != "wait":
            found.pop("queue")
            found["removedAt"] = FixtureClock(self.store).stamp()
            found["removedCommit"] = entry["groupHead"]
            if outcome.startswith("remove"):
                found["removalReason"] = outcome.removeprefix("remove").lstrip(": ")
            else:
                found["removalReason"] = "merged"
                self._merge(pr, found, found.get("queuedHead", ""), entry["groupHead"])
            self.store.save()
            entry = None
        entry = entry or {}
        return MergeProgress(
            state=found["state"],
            head=found.get("head", ""),
            queue_required=bool(queue.get("required")),
            queued=bool(entry),
            waiting=bool(found.get("autoMerge")) and found["state"] == "OPEN",
            queue_state=entry.get("state", ""),
            position=entry.get("position"),
            group_head=entry.get("groupHead", ""),
            removed_at=found.get("removedAt", ""),
            removal_reason=found.get("removalReason", ""),
            removed_commit=found.get("removedCommit", ""),
            closes=tuple(n for n in (found.get("closes") or ()) if type(n) is int),
            foreign_closes=tuple(str(ref) for ref in (found.get("foreignCloses") or ())),
            closes_truncated=bool(found.get("closesTruncated")),
        )

    def commit_message(self, commit: str) -> str:
        """``commitMessages[commit]``: a commit's message (the commit a merge queue built)."""
        return str(self.store.data.get("commitMessages", {}).get(commit, ""))

    def queue_entries(self, base: str) -> list[QueueEntry]:
        """``mergeQueue.entries``: ``{pr, position, enqueuedAt, head}`` each, the pull
        requests others queued, then the lane's own queued ones as GitHub shows them;
        ``outcomes.queueEntries`` ``fail: ...`` refuses the read."""
        _fail(self.store, "queueEntries")
        rows = (self.store.data.get("mergeQueue") or {}).get("entries") or []
        found = [
            QueueEntry(
                pr=int(row["pr"]),
                position=row.get("position"),
                enqueued_at=str(row.get("enqueuedAt") or ""),
                head=str(row.get("head") or ""),
            )
            for row in rows
        ]
        listed = {q.pr for q in found}
        for number, pull in self._prs().items():
            queue = pull.get("queue")
            if queue and pull.get("state") == "OPEN" and int(number) not in listed:
                found.append(
                    QueueEntry(
                        pr=int(number),
                        position=queue.get("position"),
                        enqueued_at="",
                        head=str(pull.get("queuedHead") or ""),
                    )
                )
        return found

    def pr_change(self, pr: int) -> PrChange:
        """``prChanges[pr]``: ``{files, diff}``; ``outcomes.prChange`` ``fail: ...``."""
        _fail(self.store, "prChange")
        found = self.store.data.get("prChanges", {}).get(str(pr)) or {}
        return PrChange(tuple(found.get("files") or ()), str(found.get("diff") or ""))

    def failed_runs(self, commit: str) -> list[dict[str, Any]]:
        """``failedRuns[commit]``; ``outcomes.failedRuns`` ``fail: ...`` refuses the read."""
        _fail(self.store, "failedRuns")
        return [dict(run) for run in self.store.data.get("failedRuns", {}).get(commit, [])]

    def job_log(self, job: int) -> str:
        """``jobLogs[job]``; ``outcomes.jobLog`` ``fail: ...`` refuses the read."""
        _fail(self.store, "jobLog")
        return str(self.store.data.get("jobLogs", {}).get(str(job), ""))

    def dequeue_pr(self, pr: int, head: str) -> bool:
        """Out of ``mergeQueue.entries`` and into ``dequeued``; False when it was not there.
        ``outcomes.dequeuePr`` ``fail: ...`` refuses; ``gone`` answers False as GitHub does for
        a pull request that left the queue between the read and the write."""
        _fail(self.store, "dequeuePr")
        if _outcome(self.store, "dequeuePr", None, "ok") == "gone":
            return False
        queue = self.store.data.setdefault("mergeQueue", {})
        rows = queue.get("entries") or []
        queue["entries"] = [row for row in rows if int(row["pr"]) != pr]
        pr_row = self._prs().get(str(pr)) or {}
        had_pr = (pr_row.pop("queue", None) is not None) or bool(pr_row.pop("autoMerge", None))
        if len(queue["entries"]) == len(rows) and not had_pr:
            return False
        self.store.data.setdefault("dequeued", []).append({"pr": pr, "head": head})
        self.store.save()
        return True

    def merge_commit(self, pr: int) -> str | None:
        val = self._prs()[str(pr)].get("mergeCommit")
        return str(val) if val is not None else None

    def commit_checks(self, commit: str) -> dict[str, str]:
        """``mainChecks[commit]``: each check run's state on a commit of main."""
        _fail(self.store, "mainChecks")
        return dict(self.store.data.get("mainChecks", {}).get(commit, {}))

    def set_variable(self, name: str, value: str) -> None:
        _fail(self.store, "setVariable", name)
        if name == LANE_HOST_VARIABLE:
            self.store.data["laneHost"] = value
        else:
            self.store.data.setdefault("variables", {})[name] = value
        self.store.save()

    def create_issue(self, title: str, body: str, labels: Sequence[str] = ()) -> int:
        issues = self.store.data.setdefault("issues", [])
        next_num = max((int(i.get("number", 0)) for i in issues), default=900) + 1
        issues.append(
            {
                "number": next_num,
                "title": title,
                "body": body,
                "labels": list(labels),
                "assignees": [],
                "createdAt": FixtureClock(self.store).stamp(),
                "state": "OPEN",
                "comments": [],
            }
        )
        self.store.save()
        return next_num

    def revert_pr(self, pr: int, note: str, base: str = "main") -> int:
        _fail(self.store, "revertPr", str(pr))
        next_num = int(self.store.data.get("nextPr", 600))
        self.store.data["nextPr"] = next_num + 1
        self._prs()[str(next_num)] = {
            "branch": f"revert/pr-{pr}",
            "base": base,
            "title": f"Revert PR #{pr}",
            "body": f"Reverts #{pr}\n\n{note}",
            "head": f"revert@{pr}",
            "state": "OPEN",
            "reverts": pr,
        }
        self.store.save()
        return next_num


class FixtureGit:
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store
        #: A checkout whose files stand for the base's when the fixture gives no ``baseFiles``.
        self.checkout: str | None = None

    def host_records(self) -> list[HostRecord]:
        return [HostRecord.read(raw) for raw in self.store.data.get("machines", [])]

    def _worktree(self, worktree: str) -> dict[str, Any]:
        found = self.store.data.get("worktrees", {}).get(worktree)
        if not isinstance(found, dict):
            raise WorldError(f"No worktree {worktree}")
        return found

    def head(self, worktree: str) -> str:
        target = self._slot(worktree) if worktree.startswith("slots/") else self._worktree(worktree)
        return str(target.get("head", ""))

    def branch(self, worktree: str) -> str | None:
        return self._worktree(worktree).get("branch")

    def uncommitted(self, worktree: str) -> list[str]:
        found = self._worktree(worktree)
        if found.get("uncommitted"):
            return list(found["uncommitted"])
        clean = found.get("clean", not found.get("dirty", False))
        return [] if clean else ["(uncommitted changes)"]

    def changed_files(self, worktree: str, since: str | None = None) -> list[str]:
        """The fixture names the gate paths a branch changed (``gatePathsChanged``) and, when it
        matters, the rest (``changed``); ``since`` is not modelled."""
        if worktree.startswith("slots/"):  # A lane slot: what its branch's merge changed.
            branch = self._slot(worktree)["branch"]
            outcomes = self.store.data.get("outcomes")
            changed = outcomes.get("changed", {}) if isinstance(outcomes, dict) else {}
            return list(changed.get(branch, []))
        found = self._worktree(worktree)
        return [*found.get("gatePathsChanged", []), *found.get("changed", [])]

    def repair_edits(
        self, worktree: str, base: str, since: str | None, keep: Callable[[str], bool]
    ) -> list[str]:
        """The branch's own changes the fixture names that ``keep`` selects; ``base`` and
        ``since`` are not modelled (``test_lane_git`` runs the real comparison).
        ``outcomes.repairEdits`` ``fail: ...`` refuses the read in a lane slot."""
        if worktree.startswith("slots/"):
            _fail(self.store, "repairEdits", self._slot(worktree)["branch"])
        return [path for path in self.changed_files(worktree) if keep(path)]

    def push_queue_ref(self, worktree: str, branch: str, head: str) -> None:
        self._worktree(worktree)
        refs = [
            ref for ref in self.store.data.get("originQueueRefs", []) if ref["branch"] != branch
        ]
        self.store.data["originQueueRefs"] = [*refs, {"branch": branch, "head": head}]
        self.store.save()

    def queue_refs(self) -> list[dict[str, Any]]:
        return [dict(ref) for ref in self.store.data.get("originQueueRefs", [])]

    def delete_queue_ref(self, branch: str, head: str) -> None:
        _fail(self.store, "deleteQueue", branch)
        refs = self.store.data.get("originQueueRefs", [])
        matching = next((ref for ref in refs if ref["branch"] == branch), None)
        if matching is not None and matching["head"] != head:
            raise WorldError(f"Queue ref for {branch} changed; expected {head}")
        self.store.data["originQueueRefs"] = [ref for ref in refs if ref["branch"] != branch]
        self.store.save()

    def publish_host_record(self, record: HostRecord) -> None:
        machines = self.store.data.setdefault("machines", [])
        index = next((i for i, m in enumerate(machines) if m.get("id") == record.id), None)
        if index is None:
            machines.append(record.describe())
        else:  # A ref updated in place keeps its place.
            machines[index] = record.describe()
        self.store.save()

    def delete_host_record(self, host_id: str) -> None:
        _fail(self.store, "deleteHostRecord", host_id)
        machines = self.store.data.get("machines", [])
        self.store.data["machines"] = [m for m in machines if m.get("id") != host_id]
        self.store.save()

    def origin_reachable(self) -> bool:
        return "origin" not in self.store.this_machine().get("missing", [])

    def read_file(self, worktree: str, path: str) -> str | None:
        if worktree.startswith("slots/"):  # Every lane checkout holds ``slotFiles``; a
            # branch's own (``branchSlotFiles.<branch>``) take their place in its slot.
            branch = self._slots().get(worktree.removeprefix("slots/"), {}).get("branch")
            own = self.store.data.get("branchSlotFiles", {}).get(branch, {})
            val = own.get(path, self.store.data.get("slotFiles", {}).get(path))
            return str(val) if val is not None else None
        val = self._worktree(worktree).get("files", {}).get(path)
        return str(val) if val is not None else None

    def read_git_file(self, worktree: str, name: str) -> str | None:
        target = self._slot(worktree) if worktree.startswith("slots/") else self._worktree(worktree)
        raw = target.get("gitFiles", {}).get(name)
        if raw is not None:
            return str(raw)
        if name == "afd-review-record.json" and isinstance(target.get("review"), dict):
            return json.dumps(target["review"])
        return None

    def write_git_file(self, worktree: str, name: str, content: str) -> None:
        target = self._slot(worktree) if worktree.startswith("slots/") else self._worktree(worktree)
        target.setdefault("gitFiles", {})[name] = content
        if name == "afd-review-record.json":
            try:
                parsed = json.loads(content)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                target["review"] = parsed
        self.store.save()

    def fetch_base(self, base: str) -> str:
        _fail(self.store, "fetch")
        trunk = self.store.data.get("trunk")
        if isinstance(trunk, dict) and trunk.get("main"):
            return str(trunk["main"])
        return str(self.store.data.setdefault("main", {}).get("head", "main-0"))

    def default_branch(self) -> str:
        """The fixture's ``defaultBranch``, else ``main``."""
        _fail(self.store, "fetch")
        return str(self.store.data.get("defaultBranch") or "main")

    def file_at(self, commit: str, path: str) -> str | None:
        """The fixture's ``baseFiles``: the files the base's head holds, whatever the head.
        Without that key, ``checkout``'s files, as when the base and the checkout agree."""
        _fail(self.store, "fetch")
        files = self.store.data.get("baseFiles")
        if files is None and self.checkout is not None:
            candidate = os.path.join(self.checkout, path)
            if not os.path.isfile(candidate):
                return None
            with open(candidate, encoding="utf-8") as handle:
                return handle.read()
        found = (files or {}).get(path)
        return found if isinstance(found, str) else None

    def _slots(self) -> dict[str, Any]:
        slots: dict[str, Any] = self.store.data.setdefault("checkouts", {})
        return slots

    def slots_dir(self) -> str:
        return "slots"

    def prepare_slot(self, slot: str, branch: str, head: str) -> str:
        _fail(self.store, "prepare", branch)
        self._slots()[slot] = {"branch": branch, "head": head}
        self.store.save()
        return f"slots/{slot}"

    def _slot(self, path: str) -> dict[str, Any]:
        slot: dict[str, Any] = self._slots()[path.removeprefix("slots/")]
        return slot

    def park_slot(self, slot: str, name: str) -> str:
        """``outcomes.park``: ``fail: ...`` refuses the move."""
        _fail(self.store, "park", self._slots().get(slot, {}).get("branch"))
        self._slots()[name] = self._slots().pop(slot)
        self.store.save()
        return f"slots/{name}"

    def remove_checkout(self, path: str) -> None:
        """Removed checkouts are listed in ``removedCheckouts``; ``outcomes.remove`` fails it."""
        _fail(self.store, "remove")
        self._slots().pop(path.removeprefix("slots/"), None)
        self.store.data.setdefault("removedCheckouts", []).append(path)
        self.store.save()

    def remove_build(self, path: str) -> None:
        """Removed build directories are listed in ``removedBuilds``; ``outcomes.removeBuild``
        fails it."""
        _fail(self.store, "removeBuild")
        self.store.data.setdefault("removedBuilds", []).append(path)
        self.store.save()

    def clean_slot_paths(self, slot: str, paths: Sequence[str]) -> list[str]:
        """Cleaned in-slot build paths are recorded in ``cleanedSlotPaths``;
        ``outcomes.cleanSlotPaths`` fails it. When ``slotOutputs`` lists existing relative paths
        for ``slot``, only those are popped and returned."""
        if not paths:
            return []
        _fail(self.store, "cleanSlotPaths")
        log = self.store.data.setdefault("cleanedSlotPaths", [])
        outputs = self.store.data.get("slotOutputs")
        slot_items = outputs.get(slot) if isinstance(outputs, dict) else None
        removed: list[str] = []
        for rel in paths:
            log.append({"slot": slot, "path": rel})
            if isinstance(slot_items, list) and rel in slot_items:
                slot_items.remove(rel)
                removed.append(rel)
        self.store.save()
        return removed

    def merge_main(
        self,
        path: str,
        main: str,
        keep_open: Callable[[tuple[str, ...]], bool] | None = None,
    ) -> MergeOutcome:
        slot = self._slot(path)
        result = _outcome(self.store, "merge", slot["branch"], "clean")
        if result.startswith("conflict"):
            files = result.split(":", 1)[1] if ":" in result else ""
            names = tuple(name.strip() for name in files.split(",") if name.strip())
            if keep_open is not None and keep_open(names):
                slot["merging"] = main
                self.store.save()
                return MergeOutcome(False, conflicts=names, open=True)
            return MergeOutcome(False, conflicts=names)
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "merge did not happen")
        slot["head"] = f"{slot['head']}+{main}"
        self.store.save()
        return MergeOutcome(True, head=slot["head"])

    def finish_merge(self, path: str) -> MergeOutcome:
        """``outcomes.finish[branch]``: ``clean`` (the default) commits the open merge, or
        ``conflict: a, b`` names paths still unmerged."""
        slot = self._slot(path)
        main = slot.pop("merging")
        result = _outcome(self.store, "finish", slot["branch"], "clean")
        if result.startswith("conflict"):
            files = result.split(":", 1)[1] if ":" in result else ""
            self.store.save()
            return MergeOutcome(False, conflicts=tuple(f.strip() for f in files.split(",") if f))
        slot["head"] = f"{slot['head']}+{main}"
        self.store.save()
        return MergeOutcome(True, head=slot["head"])

    def abort_merge(self, path: str) -> None:
        self._slot(path).pop("merging", None)
        self.store.save()

    def fold(self, path: str, base: str, sessions: Sequence[str] = ()) -> FoldOutcome:
        """``outcomes.fold[branch]``: ``keep`` (the default: the merged head is taken as one
        commit of its own already), ``folded`` (a new head, ``<head>=1``, with the same tree),
        ``refuse: why`` or ``fail: ...``. The sessions it was given are kept on the slot
        (``foldSessions``)."""
        slot = self._slot(path)
        slot["foldSessions"] = list(sessions)
        self.store.save()
        result = _outcome(self.store, "fold", slot["branch"], "keep")
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "fold failed")
        if result.startswith("refuse"):
            return FoldOutcome(refused=result.removeprefix("refuse").lstrip(": ") or "refused")
        if result == "folded":
            slot["tree"] = f"tree-{slot['head']}"
            slot["head"] = f"{slot['head']}=1"
            self.store.save()
        return FoldOutcome(head=slot["head"])

    def tree(self, path: str) -> str:
        slot = self._slot(path)
        return slot.get("tree") or f"tree-{slot['head']}"

    def diff_names(self, old: str, new: str) -> list[str]:
        """``main.changes[new]``: what changed up to ``new`` (since any ``old``): main's move, or,
        keyed by a validated head, the branch's changes."""
        _fail(self.store, "diff")
        return list(self.store.data.get("main", {}).get("changes", {}).get(new, []))

    def merges_cleanly(self, head: str, base: str) -> MergeOutcome:
        """``outcomes.mergeTree[head]``: ``clean`` (the default), ``conflict: a, b`` or
        ``fail: ...``."""
        result = _outcome(self.store, "mergeTree", head, "clean")
        if result.startswith("conflict"):
            files = result.split(":", 1)[1] if ":" in result else ""
            return MergeOutcome(False, conflicts=tuple(f.strip() for f in files.split(",") if f))
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "merge-tree failed")
        return MergeOutcome(True, head=f"tree-{head}+{base}")

    def push_head(
        self, path: str, branch: str, head: str, lease: str | None, *, no_verify: bool = False
    ) -> None:
        """origin's branches (``pushed``): a lease must match origin's head; without one, a
        push over a different head is not a fast forward (the lane's merge commits never
        are). ``outcomes.push[branch]`` scripts a failure."""
        if self._slot(path)["head"] != head:
            raise WorldError(f"Validation checkout {path} no longer holds {head}; validate again")
        _fail(self.store, "push", branch)
        pushed = self.store.data.setdefault("pushed", {})
        remote = pushed.get(branch)
        if any(
            pr["branch"] == branch and pr["state"] == "OPEN" and pr.get("queue")
            for pr in self.store.data.get("prs", {}).values()
        ):  # GitHub locks the head branch of a pull request in a merge queue.
            raise WorldError(f"! [remote rejected] {branch} (protected branch hook declined)")
        if lease and remote != lease:
            raise WorldError(
                f"! [rejected] {branch} (stale info): origin has {remote or 'nothing'}"
            )
        if no_verify:
            self.store.data.setdefault("pushedNoVerify", []).append(
                {"branch": branch, "head": head, "path": path}
            )
        if not lease and remote not in (None, head):
            raise WorldError(f"! [rejected] {branch} (non-fast-forward)")
        pushed[branch] = head
        for pr in self.store.data.get("prs", {}).values():
            if pr["branch"] == branch and pr["state"] == "OPEN":
                pr["head"] = head
        self.store.save()

    def push_handoff_inbox(
        self,
        worktree: str,
        request_id: str,
        branch: str,
        head: str,
        payload: dict[str, Any],
    ) -> None:
        _fail(self.store, "handoffInbox", branch)
        self.push_queue_ref(worktree, branch, head)
        inbox = self.store.data.setdefault("handoffInbox", {})
        inbox[request_id] = {
            **payload,
            "gatewayRoute": payload.get("gatewayRoute")
            or ("session" if payload.get("session") else "cell"),
        }
        self.store.save()

    def handoff_inbox(self) -> list[dict[str, Any]]:
        _fail(self.store, "handoffInboxRead")
        inbox = self.store.data.get("handoffInbox", {})
        return [dict(item) for _, item in sorted(inbox.items())]

    def delete_handoff_inbox(self, request_id: str) -> None:
        _fail(self.store, "handoffInboxDelete", request_id)
        inbox = self.store.data.get("handoffInbox", {})
        if request_id in inbox:
            del inbox[request_id]
            self.store.save()

    def publish_handoff_status(self, snapshot: dict[str, Any]) -> None:
        _fail(self.store, "handoffStatus")
        # Reload disk first so out-of-band test rewrites on world.json are never clobbered.
        if self.store.path.exists():
            self.store.data = json.loads(self.store.path.read_text(encoding="utf-8"))
        self.store.data["handoffStatus"] = dict(snapshot)
        self.store.save()

    def handoff_status(self) -> dict[str, Any] | None:
        _fail(self.store, "handoffStatusRead")
        raw = self.store.data.get("handoffStatus")
        return dict(raw) if isinstance(raw, dict) else None

    def publish_handoff_ejection(
        self,
        branch: str,
        head: str,
        payload: dict[str, Any],
        log_text: str,
        slot_path: str | None = None,
    ) -> None:
        _fail(self.store, "handoffEjection", branch)
        ejected = self.store.data.setdefault("handoffEjected", {})
        ejected[branch] = {
            **payload,
            "laneHead": head,
            "logText": log_text,
            **({"laneRef": f"refs/factory/lane/{branch}"} if slot_path else {}),
        }
        self.store.save()

    def delete_handoff_ejection(self, branch: str) -> None:
        _fail(self.store, "handoffEjectionDelete", branch)
        ejected = self.store.data.get("handoffEjected", {})
        if branch in ejected:
            del ejected[branch]
            self.store.save()

    def fetch_handoff_sync(self, worktree: str, branch: str) -> dict[str, Any] | None:
        self._worktree(worktree)
        _fail(self.store, "handoffSync", branch)
        raw = self.store.data.get("handoffEjected", {}).get(branch)
        if not isinstance(raw, dict):
            return None
        wt = self._worktree(worktree)
        if raw.get("laneHead"):
            wt["laneHead"] = raw["laneHead"]
            self.store.save()
        return dict(raw)


class FixtureWebhook:
    """Records each post in ``webhookPosts`` (its headers and decoded body); the fixture's
    ``outcomes.webhook`` scripts the answer: ``ok`` (200, the default), ``status: <code>`` or
    ``fail: <why>`` (nothing answered)."""

    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def post(self, url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        posts = self.store.data.setdefault("webhookPosts", [])
        posts.append({"url": url, "headers": dict(headers), "body": json.loads(body)})
        self.store.save()
        result = _outcome(self.store, "webhook", None, "ok")
        if result.startswith("fail"):
            raise WorldError(result.removeprefix("fail").lstrip(": ") or "webhook failed")
        if result.startswith("status"):
            return int(result.removeprefix("status").lstrip(": "))
        return 200


class FixtureClock:
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def now(self) -> datetime:
        return parse_time(self.store.data.get("now") or DEFAULT_NOW)

    def stamp(self) -> str:
        return self.now().isoformat().replace("+00:00", "Z")


class FixtureMachine:
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def id(self) -> str:
        return self.store.data.get("thisMachine") or "workstation"

    def alias(self) -> str:
        # A fixture's machine ids stand for aliases unless it gives the machine a separate one.
        return str(self.store.data.get("machineAlias") or self.id())

    def names(self) -> frozenset[str]:
        previous = self.store.data.get("previousAliases", [])
        return frozenset({self.alias(), *previous, self.id()})

    def forget_previous_aliases(self) -> None:
        self.store.data.pop("previousAliases", None)
        self.store.save()

    def cores(self) -> int:
        return int(self.store.this_machine().get("cores", 1))

    def memory_gb(self) -> float:
        return float(self.store.this_machine().get("memoryGb", 0))

    def free_memory_gb(self) -> float:
        host = self.store.data.get("host", {})
        if "freeMemoryGb" not in host:
            raise WorldError("The fixture does not say how much memory is free (host.freeMemoryGb)")
        return float(host["freeMemoryGb"])

    def runner_jobs(self) -> int:  # ``host.runnerJobs``, else 0.
        return int(self.store.data.get("host", {}).get("runnerJobs", 0))

    def is_dir(self, path: str) -> bool:
        """True unless ``host.missingDirs`` lists ``path``."""
        return path not in self.store.data.get("host", {}).get("missingDirs", [])

    def free_disk_gb(self, path: str) -> float:
        """``host.freeDiskGbAt[path]``, else ``host.freeDiskGb``, else this machine's record's
        ``freeDiskGb``."""
        host = self.store.data.get("host", {})
        if path in host.get("freeDiskGbAt", {}):
            return float(host["freeDiskGbAt"][path])
        if "freeDiskGb" in host:
            return float(host["freeDiskGb"])
        record = self.store.this_machine()
        if "freeDiskGb" not in record:
            raise WorldError(
                "The fixture does not say how much disk is free (host.freeDiskGb, or this "
                "machine's freeDiskGb)"
            )
        return float(record["freeDiskGb"])

    def has_program(self, name: str) -> bool:
        return name not in self.store.this_machine().get("missing", [])

    def disk_warnings(self) -> list[str]:
        """``host.diskWarnings``, else none."""
        return list(self.store.data.get("host", {}).get("diskWarnings", []))

    def symlinks(self) -> bool:
        return "symlinks" not in self.store.this_machine().get("missing", [])

    def owner_token_files(self) -> list[str]:
        """``host.ownerTokenFiles``, else none."""
        return sorted(self.store.data.get("host", {}).get("ownerTokenFiles", []))

    def tool_version(self, tool: str, path: Sequence[str] = ()) -> str | None:
        """``nodeToolchains.<bin>.<tool>`` for the first directory of ``path`` that has the
        tool, else ``toolchains.<tool>`` (the host's PATH)."""
        on_path = self.store.data.get("nodeToolchains", {})
        for directory in path:
            if tool in on_path.get(directory, {}):
                val = on_path[directory][tool]
                return str(val) if val is not None else None
        val = self.store.data.get("toolchains", {}).get(tool)
        return str(val) if val is not None else None

    def node_bin(self, spec: str) -> str | None:
        """``nodes.<spec>``: the installed Node's bin directory, or absent when it is not."""
        val = self.store.data.get("nodes", {}).get(spec.strip().removeprefix("v"))
        return str(val) if val is not None else None


class FixturePlans:
    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def read(self) -> list[Plan]:
        if self.store.data.get("plansUnreadable"):
            raise WorldError("The fixture's plans are unreadable")
        return [
            Plan(
                raw["id"],
                raw.get("provider", ""),
                float(raw["used"]),
                float(raw["elapsed"]),
                raw.get("resetsAt"),
                raw.get("stale"),
            )
            for raw in self.store.data.get("plans", [])
        ]


class FixtureProcesses:
    """Only this process, and pids the fixture lists as alive, are running."""

    def __init__(self, store: FixtureWorld) -> None:
        self.store = store

    def alive(self, pid: int, started_at: float | None = None) -> bool:
        if pid == os.getpid():
            return True
        if pid not in self._processes().get("alive", []):
            return False
        known = self.start_time(pid)
        return started_at is None or known is None or abs(known - started_at) < 2

    def start_time(self, pid: int) -> float | None:
        known = self._processes().get("startTimes", {}).get(str(pid))
        return None if known is None else float(known)

    def _processes(self) -> dict[str, Any]:
        procs: dict[str, Any] = self.store.data.setdefault("processes", {})
        return procs

    def start_job(self, steps: Sequence[dict[str, Any]], cwd: str, log: str, *, label: str) -> str:
        """A scripted job: each step's ``outcomes.<step label>[branch]`` (``pass`` by default,
        ``pass: <log tail>``, ``running``, or ``fail: ...``), in order; the coverage slot's branch
        is empty."""
        _fail(self.store, f"start-{label}")
        processes = self._processes()
        number = int(processes.get("started", 0)) + 1
        processes["started"] = number
        handle = f"run-{number}"
        slot = self.store.data.get("checkouts", {}).get(cwd.removeprefix("slots/"), {})
        processes.setdefault("running", {})[handle] = {
            "steps": [dict(step) for step in steps],
            "label": label,
            "branch": slot.get("branch"),
            "head": slot.get("head"),  # What the slot held when the job started.
            "log": log,
        }
        self.store.save()
        return handle

    def poll(self, handle: str) -> Completed | None:
        run = self._processes().get("running", {}).get(handle)
        if run is None:
            raise WorldError(f"No running process {handle}")
        for step in run["steps"]:
            result = _outcome(self.store, step["label"], run["branch"], "pass")
            if result == "running":
                return None
            if result.startswith("fail"):
                del self._processes()["running"][handle]
                self.store.save()
                output = result.removeprefix("fail").lstrip(": ")
                # As the real world does: the log's tail, every failing test in all of it after
                # any retries, and the suites that passed only on their retry.
                tail = "\n".join(output.splitlines()[-TAIL_LINES:])
                final = final_attempts(output)
                tests = tuple(failing_tests(final))
                from botcore_factory.verify_runs import failures_by_step

                step_tests = tuple(failures_by_step(final).items())
                full = disk_full(final)
                flakes = tuple(flaky(output))
                args = tuple(step["args"])
                return Completed(args, 1, tail, "", step["label"], tests, full, flakes, step_tests)
        del self._processes()["running"][handle]
        self.store.save()
        # ``pass: <output>`` on the last step scripts a passing job's log: its tail, as the real
        # world gives it, and the suites that passed only on their retry, from all of it.
        last = _outcome(self.store, run["steps"][-1]["label"], run["branch"], "pass")
        output = last.removeprefix("pass").lstrip(": ") or "ok"
        tail = "\n".join(output.splitlines()[-TAIL_LINES:])
        args = tuple(run["steps"][-1]["args"])
        return Completed(args, 0, tail, "", flaky=tuple(flaky(output)))

    def kill(self, handle: str) -> None:
        self._processes().get("running", {}).pop(handle, None)
        self.store.save()

    def start_detached(self, args: Sequence[str], cwd: str, log: str) -> int:
        processes = self._processes()
        pid = int(processes.get("nextPid", 4_100_000))
        processes["nextPid"] = pid + 1
        processes.setdefault("alive", []).append(pid)
        processes.setdefault("startTimes", {})[str(pid)] = float(pid)
        processes.setdefault("detached", {})[str(pid)] = list(args)
        self.store.save()
        return pid

    def terminate(self, pid: int, started_at: float | None, *, grace: float = 0.0) -> bool:
        known = self.start_time(pid)
        alive = self._processes().get("alive", [])
        if started_at is None or known is None or abs(known - started_at) >= 2 or pid not in alive:
            return False
        alive.remove(pid)
        self._processes().setdefault("killed" if grace <= 0 else "terminated", []).append(pid)
        self.store.save()
        return True

    def record_verify_failures(
        self,
        repository: str,
        run_id: str,
        tests: Sequence[str],
        step_failures: Sequence[tuple[str, Sequence[str]]],
        at: str,
    ) -> None:
        from botcore_factory.verify_runs import build_failures_line

        line = build_failures_line(
            run_id, tests, by_step=dict(step_failures) if step_failures else None, at=at
        )
        if line is None:
            return
        self.store.data.setdefault("verifyFailures", []).append({"repository": repository, **line})
        self.store.save()

    def run(
        self,
        args: Sequence[str],
        cwd: str,
        timeout: float | None = None,
        *,
        label: str | None = None,
        path: Sequence[str] = (),
    ) -> Completed:
        if path and label:  # What each labelled run found first on PATH, for tests to read.
            self._processes().setdefault("paths", {})[label] = list(path)
            self.store.save()
        if label == "units":
            return _units_run(self.store, tuple(args))
        if label == "test-changes":
            return _test_changes_run(self.store, tuple(args), cwd)
        if label == "screens":
            return screens_run(self.store, tuple(args))
        if label in ("preview:before", "preview:after"):
            return preview_run(self.store, tuple(args), label.split(":", 1)[1])
        if label == "body-check":
            return _body_check_run(self.store, tuple(args), cwd)
        if label == "attribution":
            return _attribution_run(self.store, tuple(args), cwd)
        if label == "verify-record-check":
            scripted = _outcome(self.store, "verifyRecord", None, "ok")
            if scripted.startswith("refuse:"):
                reason = scripted.removeprefix("refuse:").strip() or "refused"
                return Completed(
                    tuple(args), 3, json.dumps({"accepted": False, "reason": reason}), ""
                )
            if scripted.startswith("fail:"):
                reason = scripted.removeprefix("fail:").strip() or "checker error"
                return Completed(tuple(args), 1, "", reason)
            return Completed(
                tuple(args), 0, json.dumps({"accepted": True, "reason": "accepted"}), ""
            )
        if label and label.startswith("regenerate:"):
            # ``outcomes.regenerate[name]``: ``pass`` (the default), ``fail: why`` (exits 1) or
            # ``error: why`` (cannot run).
            name = label.split(":", 1)[1]
            result = _outcome(self.store, "regenerate", name, "pass")
            if result.startswith("error"):
                raise WorldError(result.removeprefix("error").lstrip(": ") or "cannot run")
            if result.startswith("fail"):
                return Completed(tuple(args), 1, "", result.removeprefix("fail").lstrip(": "))
            return Completed(tuple(args), 0, "regenerated", "")
        worktrees = self.store.data.get("worktrees", {})
        worktree = worktrees.get(cwd)
        if worktree is None and label == "review-evidence":
            # The lane's own run, from its review slot: the worktree is named in the arguments,
            # and ``outcomes.review`` scripts a verifier that cannot run (``fail: ...``) or one
            # that exits with another code (``exit N``).
            scripted = _outcome(self.store, "review", None, "ok")
            if scripted.startswith("exit "):
                return Completed(tuple(args), int(scripted.split()[1]), "", scripted)
            _fail(self.store, "review")
            slots = self.store.data.get("checkouts", {})
            named = [worktrees[arg] for arg in args if arg in worktrees] + [
                slots[arg.removeprefix("slots/")]
                for arg in args
                if arg.startswith("slots/") and arg.removeprefix("slots/") in slots
            ]
            if not named:
                return Completed(tuple(args), 3, "", "review-record: no such worktree")
            worktree = named[0]
        if worktree is not None and label:
            return _worktree_run(
                tuple(args),
                worktree,
                label,
                trunk_mode=isinstance(self.store.data.get("trunk"), dict),
            )
        commands = self.store.data.get("processes", {}).get("results", {})
        key = " ".join(args)
        if key not in commands:
            raise WorldError(f"The fixture has no result for: {key}")
        result = commands[key]
        return Completed(
            tuple(args),
            result.get("returncode", 0),
            result.get("stdout", ""),
            result.get("stderr", ""),
        )


def _outcome(store: FixtureWorld, kind: str, key: str | None = None, default: str = "pass") -> str:
    """The fixture's scripted outcome (``outcomes``): per key (a branch), or one for all."""
    outcomes = store.data.get("outcomes")
    if not isinstance(outcomes, dict):
        return default
    found = outcomes.get(kind)
    if isinstance(found, dict):
        return str(found.get(key, default))
    return default if found is None else str(found)


def _fail(store: FixtureWorld, kind: str, key: str | None = None) -> None:
    result = _outcome(store, kind, key, "ok")
    if result.startswith("fail"):
        raise WorldError(result.removeprefix("fail").lstrip(": ") or f"{kind} failed")


def _attribution_run(store: FixtureWorld, args: tuple[str, ...], cwd: str) -> Completed:
    """The adapter's ``attribution`` hook: records what it was handed (``attributions``: the
    report, the entries and each log file's name, read from the files the lane wrote) and
    answers ``outcomes.attribution``: a JSON verdict (the default ``{"action": "none"}``),
    ``exit N: output``, or ``error: why`` (cannot run)."""

    def after(flag: str) -> str | None:
        return args[args.index(flag) + 1] if flag in args else None

    seen: dict[str, Any] = {"args": list(args), "cwd": cwd}
    for flag, key in (("--report", "report"), ("--entries", "entries")):
        path = after(flag)
        if path:
            with open(path, encoding="utf-8") as file:
                seen[key] = json.load(file)
    logs = after("--logs")
    if logs:
        seen["logs"] = {}
        for name in sorted(os.listdir(logs)):
            with open(os.path.join(logs, name), encoding="utf-8") as file:
                seen["logs"][name] = file.read()
    store.data.setdefault("attributions", []).append(seen)
    store.save()
    scripted = _outcome(store, "attribution", None, '{"action": "none"}')
    if scripted.startswith("error"):
        raise WorldError(scripted.removeprefix("error").lstrip(": ") or "cannot run")
    if scripted.startswith("exit "):
        code, _, output = scripted.removeprefix("exit ").partition(":")
        return Completed(args, int(code), output.strip(), "")
    return Completed(args, 0, scripted, "")


def _body_check_run(store: FixtureWorld, args: tuple[str, ...], cwd: str) -> Completed:
    """The adapter's ``body_check``: records the body it was given (``bodyChecks``) and answers
    ``outcomes.bodyCheck``: ``ok`` (the default), ``refuse: why`` (exits 3), ``exit N`` or
    ``error: why`` (cannot run)."""
    body = ""
    for arg in args:
        if arg.endswith(".md") and os.path.isfile(arg):
            with open(arg, encoding="utf-8", newline="") as file:
                body = file.read()
    store.data.setdefault("bodyChecks", []).append({"cwd": cwd, "body": body})
    store.save()
    result = _outcome(store, "bodyCheck", None, "ok")
    if result.startswith("error"):
        raise WorldError(result.removeprefix("error").lstrip(": ") or "cannot run")
    if result.startswith("refuse"):
        return Completed(args, 3, "", result.removeprefix("refuse").lstrip(": "))
    if result.startswith("exit "):
        return Completed(args, int(result.split()[1]), "", result)
    return Completed(args, 0, "findings: the body has no Review section", "")


def _units_run(store: FixtureWorld, args: tuple[str, ...]) -> Completed:
    """The adapter's ``units`` command: ``units`` maps a path prefix to the units it affects;
    each argument takes those of its longest matching prefix (``fail`` makes the run fail)."""
    table = store.data.get("units")
    if table is None:
        raise WorldError("The fixture has no units table")
    if table == "fail":
        return Completed(args, 1, "", "units failed")
    found: list[str] = []
    for arg in args:
        prefixes = [prefix for prefix in table if arg.startswith(prefix)]
        if prefixes:
            found += table[max(prefixes, key=len)]
    return Completed(args, 0, json.dumps(sorted(set(found))), "")


def _test_changes_run(store: FixtureWorld, args: tuple[str, ...], cwd: str) -> Completed:
    """Answer the adapter's ``test_changes`` command in a fixture world.

    Checks ``outcomes.testChanges[branch]`` (or scalar ``outcomes.testChanges``), then the
    worktree's ``testChanges`` dict/string, then synthesizes ``skip-added`` findings from
    ``testsSkipped`` (the Phase 5 ``guardrails.json`` fixture shape), else returns a clean
    zero-findings report.
    """
    worktrees = store.data.get("worktrees", {})
    base = args[args.index("--base") + 1] if "--base" in args[:-1] else "main-0"
    head = args[args.index("--head") + 1] if "--head" in args[:-1] else "HEAD"
    root = args[args.index("--root") + 1] if "--root" in args[:-1] else cwd
    worktree = worktrees.get(root) or worktrees.get(cwd)
    branch = worktree.get("branch") if worktree else None
    if branch is None and root.startswith("slots/"):
        slot = root.split("/", 1)[1]
        checkout = store.data.get("checkouts", {}).get(slot, {})
        branch = checkout.get("branch") or None
        if branch is None:
            # The trusted review slot holds base, so identify the candidate branch by ``--head``.
            matched = next(
                (
                    item
                    for item in store.data.get("checkouts", {}).values()
                    if item.get("head") == head and item.get("branch")
                ),
                None,
            )
            if matched is not None:
                branch = matched["branch"]
        if branch:
            worktree = next(
                (wt for wt in worktrees.values() if wt.get("branch") == branch),
                None,
            )
    if branch is None:
        matched_wt = next((wt for wt in worktrees.values() if wt.get("head") == head), None)
        if matched_wt is not None:
            worktree = matched_wt
            branch = matched_wt.get("branch")
    outcomes = store.data.get("outcomes")
    scripted = outcomes.get("testChanges") if isinstance(outcomes, dict) else None
    if isinstance(scripted, dict) and branch in scripted:
        value = scripted[branch]
    elif scripted is not None and not isinstance(scripted, dict):
        value = scripted
    elif worktree and "testChanges" in worktree:
        value = worktree["testChanges"]
    else:
        value = None
    if isinstance(value, str):
        if value.startswith("error"):
            raise WorldError(value.removeprefix("error").lstrip(": ") or "test_changes error")
        if value.startswith("fail"):
            return Completed(args, 1, "", value.removeprefix("fail").lstrip(": "))
        return Completed(args, 0, value, "")
    if isinstance(value, dict):
        report = {
            "base": base,
            "mergeBase": base,
            "head": head,
            "testFiles": value.get("testFiles", len(value.get("findings", []))),
            "totals": value.get("totals", {}),
            "findings": value.get("findings", []),
            **{k: v for k, v in value.items() if k not in ("testFiles", "totals", "findings")},
        }
        return Completed(args, 0, json.dumps(report), "")
    skipped = (worktree or {}).get("testsSkipped") or []
    findings = [
        {
            "file": item.split(" > ", 1)[0],
            "kind": "skip-added",
            "detail": f"skips 0 -> 1 ({item})",
        }
        for item in skipped
    ]
    report = {
        "base": base,
        "mergeBase": base,
        "head": head,
        "testFiles": len(findings),
        "totals": {},
        "findings": findings,
    }
    return Completed(args, 0, json.dumps(report), "")


def _worktree_run(
    args: tuple[str, ...], worktree: dict[str, Any], label: str, *, trunk_mode: bool = False
) -> Completed:
    """Answer a labelled run in a fixture worktree: its review record or a prequeue stage."""
    if label == "review-evidence":
        review = worktree.get("review")
        asked = args[args.index("--head") + 1] if "--head" in args[:-1] else worktree.get("head")
        reviewed = (review == "passed" and worktree.get("head") == asked) or (
            isinstance(review, dict) and review.get("head") == worktree.get("head") == asked
        )
        # 3 is the verifier's refusal (``scripts/review-record.mjs``'s ``REFUSED``).
        return Completed(args, 0 if reviewed else 3, "", "" if reviewed else "no review record")
    if label.startswith("prequeue:"):
        stage = label.split(":", 1)[1]
        results = worktree.get("prequeue", {})
        if stage not in results:
            if trunk_mode and "prequeue" not in worktree:
                return Completed(args, 0, "", "")
            raise WorldError(f"The fixture worktree has no result for the {stage} stage")
        outcome = str(results[stage])
        if outcome == "pass":
            return Completed(args, 0, "", "")
        return Completed(args, 1, outcome.removeprefix("fail").lstrip(": ").strip(), "")
    raise WorldError(f"The fixture cannot answer a {label} run")
