"""The gateway's port to GitHub, and the fake that the jobs and tests run against.

``GitHub`` is everything the gateway's commands need from GitHub, in GitHub's own shapes:
REST-style states (``open``/``closed`` plus ``merged``), ``mergeable`` as GitHub computes it
(``MERGEABLE``, ``CONFLICTING``, ``BLOCKED``, ``UNKNOWN``), check runs per head. The gateway
normalises them; the port does not. Every method may raise ``GitHubUnavailable``.

``FakeGitHub`` keeps one repository's state in a JSON file (a scenario fixture's GitHub part,
normalised by ``fake_world``), so each scenario step, a separate process, sees the last one's
writes. It is not a GitHub simulator: it models what the jobs exercise and no more.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

#: Items read from the repository-wide event and comment feeds (``issue_events``,
#: ``comment_feed``): each port gives at most this many, the latest first.
FEED_SIZE = 100


class GitHubUnavailable(Exception):
    """GitHub did not answer, or answered 5xx; the same call may be retried.

    ``sent`` is False when GitHub cannot have made the write: the request never reached it (a
    connection that failed, no installation token) or GitHub refused it unread (a rate limit).
    It is True, the safe side, whenever that is not known (#2850)."""

    def __init__(self, message: str, *, sent: bool = True) -> None:
        super().__init__(message)
        self.sent = sent


class GitHubRefused(Exception):
    """GitHub refused the call (a 4xx other than a rate limit); repeating it will not help."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"{status}: {message}" if status else message)
        self.status = status
        self.message = message


class UnusableFile(ValueError):
    """GitHub has the file, but its content cannot be read as text: not a file, over the size
    GitHub returns content for, or not UTF-8. Unlike an outage, retrying will not help."""


class AlreadyMergeable(Exception):
    """GitHub refused auto-merge because the pull request can merge now ("clean status")."""


class HeadMoved(Exception):
    """GitHub refused a merge because the pull request's head is no longer the given sha."""

    def __init__(self, head: str) -> None:
        super().__init__(head)
        self.head = head


class MergeMethodNotAllowed(Exception):
    """GitHub refused a merge because the repository does not allow the method (405)."""

    def __init__(self, method: str) -> None:
        super().__init__(method)
        self.method = method


class GitHub(Protocol):
    def issue(self, repo: str, number: int) -> dict[str, Any] | None:
        """One issue; only this read carries ``closedBy``, the numbers of the repository's pull
        requests, open or closed, that close it (GitHub's closing references), and ``type``
        (the type's name or None), ``parent`` (the parent's number in this repository,
        ``owner/name#number`` in another, or None) and ``subIssues`` (how many it has)."""
        ...

    def issues(self, repo: str) -> list[dict[str, Any]]: ...
    def issues_since(self, repo: str, since: str) -> list[dict[str, Any]]:
        """Every issue (open or closed) GitHub reports as updated at or after ``since``
        (ISO 8601 UTC timestamp)."""
        ...

    def pull(self, repo: str, number: int) -> dict[str, Any] | None: ...
    def pull_rest(self, repo: str, number: int) -> dict[str, Any] | None:
        """Conditional REST poll of one pull request (``ETag`` / ``If-None-Match``) for G3."""
        ...

    def pulls(self, repo: str) -> list[dict[str, Any]]: ...
    def branch_pulls(self, repo: str, branch: str) -> list[dict[str, Any]]:
        """Every pull request whose head is ``branch`` of this repository, open, closed or
        merged, however long ago; never a fork's branch of the same name."""
        ...

    def pull_artifacts(self, repo: str, number: int) -> list[dict[str, Any]]:
        """The pull request's artifacts (number, name, creator, updatedBy, head, body), whatever
        commit each names. GitHubRefused, status 0, for a list that cannot be read whole."""
        ...

    def repo_labels(self, repo: str) -> list[str]: ...
    def file(self, repo: str, path: str) -> str | None:
        """A file's text on the repository's default branch, or None when it has no such file
        (or the App cannot read it). UnusableFile for content that cannot be read as text."""
        ...

    def set_labels(self, repo: str, number: int, labels: list[str]) -> None: ...
    # One label at a time, so a label changed on GitHub since the last read is left as it is.
    def add_labels(self, repo: str, number: int, labels: list[str]) -> None: ...
    def remove_label(self, repo: str, number: int, label: str) -> None: ...
    def set_assignees(self, repo: str, number: int, assignees: list[str]) -> None: ...
    def add_assignees(self, repo: str, number: int, assignees: list[str]) -> list[str]: ...
    def comments(self, repo: str, number: int) -> list[dict[str, Any]]: ...
    def add_comment(self, repo: str, number: int, body: str) -> dict[str, Any]: ...
    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]: ...
    def delete_comment(self, repo: str, comment_id: int) -> None: ...
    def create_issue(
        self, repo: str, title: str, body: str, labels: list[str], type: str | None = None
    ) -> int:
        """File an issue, with the issue type named ``type`` when one is given."""
        ...

    def issue_types(self, repo: str) -> list[str]:
        """The names of the issue types the repository's organization offers it."""
        ...

    def set_issue_type(self, repo: str, number: int, type: str | None) -> None:
        """Set the issue's type by name, or clear it with None."""
        ...

    def set_issue_state(self, repo: str, number: int, state: str, reason: str | None) -> None:
        """Close the issue with ``reason`` (completed, not_planned, duplicate) or reopen it."""
        ...

    def add_sub_issue(self, repo: str, parent: int, child: int) -> None:
        """Make ``child`` a sub-issue of ``parent``, replacing any parent it has."""
        ...

    def remove_sub_issue(self, repo: str, parent: int, child: int) -> None:
        """Detach ``child`` from ``parent``."""
        ...

    def ref(self, repo: str, ref: str) -> str | None: ...
    def has_commit(self, repo: str, sha: str) -> bool:
        """Whether ``sha`` is a head this repository has shown: a ref tip, a pull request's
        head or a commit with check runs. verification-record records only such heads."""
        ...

    def on_main(self, repo: str, sha: str) -> bool:
        """Whether ``sha`` is reachable from the default branch (the compare API's
        ``identical`` or ``behind``), so a push does not add it. A commit on another branch,
        a queue ref or a fork is not on main."""
        ...

    def update_ref(self, repo: str, ref: str, head: str, expected: str | None = None) -> None:
        """Point ``ref`` at ``head`` only if it is still at ``expected`` (None: absent);
        ``HeadMoved`` with its current head otherwise."""
        ...

    def delete_ref(self, repo: str, ref: str, expected: str) -> None:
        """Delete ``ref`` only if GitHub still has ``expected`` there; ``HeadMoved`` otherwise."""
        ...

    def write_ref_files(self, repo: str, ref: str, files: dict[str, str], message: str) -> str:
        """Create an orphan root commit containing ``files``, force-update ``ref`` to it, and
        return the created commit SHA."""
        ...

    def create_pull(
        self,
        repo: str,
        branch: str,
        title: str,
        body: str,
        *,
        base: str = "main",
        draft: bool = False,
    ) -> int:
        """Open a pull request; GitHub links the issues its body's closing lines name."""
        ...

    def update_pull(self, repo: str, number: int, *, title: str, body: str) -> None: ...
    def mark_ready(self, repo: str, number: int) -> None: ...
    def merge_pull(self, repo: str, number: int, head: str, method: str) -> str:
        """Merge at ``head`` by ``method`` (GitHub's sha guard); returns the merged-at time."""
        ...

    def enable_auto_merge(self, repo: str, number: int, head: str, method: str) -> None:
        """Auto-merge by ``method``, bound to ``head`` (GraphQL expectedHeadOid);
        ``AlreadyMergeable`` when there is nothing left to wait for."""
        ...

    def disable_auto_merge(self, repo: str, number: int) -> None: ...
    def enqueue_pull(self, repo: str, number: int, head: str) -> dict[str, Any]:
        """Add the pull request to its base's merge queue, bound to ``head`` (GraphQL
        enqueuePullRequest with expectedHeadOid), and return the entry GitHub made
        (``state``, ``position``); ``HeadMoved`` when the head is another, ``GitHubRefused``
        when GitHub made no entry. A pull request says whether its base has a queue
        (``mergeQueue.required``) and, once a queue let it go, when and why
        (``mergeQueue.removed {at, reason}``: ``failed_checks``, ``merged``, ...)."""
        ...

    def dequeue_pull(self, repo: str, number: int) -> None:
        """Take the pull request out of the merge queue (GraphQL dequeuePullRequest)."""
        ...

    def create_revert(self, repo: str, number: int, title: str, body: str) -> int:
        """A pull request reverting a merged one (GraphQL revertPullRequest)."""
        ...

    def check_runs(self, repo: str, head: str) -> list[dict[str, Any]]: ...
    def commit_statuses(self, repo: str, head: str) -> list[dict[str, Any]]: ...
    def create_check_run(self, repo: str, head: str, run: dict[str, Any]) -> None: ...
    def workflow_runs(self, repo: str, head: str) -> list[dict[str, Any]]: ...
    def rerun_workflow(self, repo: str, run_id: int) -> None: ...
    def variable(self, repo: str, name: str) -> str | None: ...
    def set_variable(self, repo: str, name: str, value: str) -> None: ...
    def issue_events(self, repo: str) -> list[dict[str, Any]]: ...
    def comment_feed(self, repo: str) -> list[dict[str, Any]]: ...
    def actions_status(self) -> dict[str, Any] | None: ...
    def rate_limit(self) -> dict[str, Any]: ...
    def ages(self) -> dict[str, int | None]:
        """Credential ages in seconds for gateway-status: ``appKey`` (seconds since the key file
        was modified), ``token`` (seconds left on the current installation token), and optionally
        ``readOnlyToken`` (seconds since the cells' read-only token file was modified)."""
        ...

    def now(self) -> str | None: ...


def marker(kind: str, payload: dict[str, Any] | str) -> str:
    """A hidden comment marker: ``<!-- kind {...} -->`` (or a bare value)."""
    value = payload if isinstance(payload, str) else json.dumps(payload, sort_keys=True)
    return f"<!-- {kind} {value} -->"


#: The fixture's GitHub part: everything a GitHub read could return, plus the clock.
GITHUB_KEYS = {
    "now",
    "labels",
    "issues",
    "branches",
    "refs",
    "mainHistory",
    "allowedMergeMethods",
    "pullRequests",
    "claimComments",
    "checkRuns",
    "commitStatuses",
    "workflowRuns",
    "variables",
    "issueEvents",
    "issueComments",
    "actionsStatus",
    "rateLimit",
    "ages",
    "issueTypes",
    "githubUnavailable",
    "files",
}


def _parse_int_id(raw_id: Any) -> int | None:
    if isinstance(raw_id, int) and not isinstance(raw_id, bool):
        return raw_id
    if isinstance(raw_id, str) and raw_id.isascii() and raw_id.isdigit():
        return int(raw_id)
    return None


def _max_comment_id(data: dict[str, Any]) -> int:
    """Largest numeric comment id present anywhere in a fake GitHub fixture."""
    highest = 0
    comments = (
        [c for i in data.get("issues", []) for c in i.get("comments", [])]
        + [c for p in data.get("pullRequests", []) for c in p.get("comments", [])]
        + list(data.get("issueComments", []))
    )
    for comment in comments:
        parsed = _parse_int_id(comment.get("id"))
        if parsed is not None:
            highest = max(highest, parsed)
    return highest


def fake_world(data: dict[str, Any], repo: str) -> dict[str, Any]:
    """Normalise a fixture's GitHub part: branches become refs, claim comments become
    comments on their issues with the marker their author wrote. Idempotent."""
    world = copy.deepcopy({key: value for key, value in data.items() if key in GITHUB_KEYS})
    world["repo"] = repo
    refs = world.setdefault("refs", {})
    for branch, head in world.pop("branches", {}).items():
        refs[f"refs/heads/{branch}"] = head
    issues = {issue["number"]: issue for issue in world.setdefault("issues", [])}
    for issue in issues.values():
        issue.setdefault("comments", [])
        issue.setdefault("labels", [])
    world.setdefault("pullRequests", [])
    next_id = max(80_000, _max_comment_id(world))
    for claim in world.pop("claimComments", []):
        issue = issues.get(claim["number"])
        if issue is None:
            raise ValueError(f"Claim comment on #{claim['number']}, which the fixture lacks")
        next_id += 1
        issue["comments"].append(
            {
                "id": next_id,
                "author": claim["author"],
                "at": claim["at"],
                "body": marker(claim["marker"], claim["claim"]),
            }
        )
    world.setdefault("checkRuns", {})
    world.setdefault("commitStatuses", {})
    world.setdefault("workflowRuns", [])
    world.setdefault("variables", {})
    world["nextCommentId"] = max(next_id, _max_comment_id(world), 90_000)
    return world


def fake_head(seed: str) -> str:
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()  # noqa: S324 - an id, not security


class FakeGitHub:
    """One repository's GitHub in a JSON file, written back after each change."""

    def __init__(
        self,
        path: Path,
        *,
        bot: str,
        app_id: int | None = None,
        read_only_token_mtime: float | None = None,
        read_only_token_path: Path | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.path = path
        self.bot = bot
        self.app_id = app_id
        self._read_only_token_mtime = read_only_token_mtime
        self._read_only_token_path = read_only_token_path
        self._clock = clock
        self._data = json.loads(path.read_text(encoding="utf-8"))
        self._write_lock = threading.RLock()

    def refresh(self) -> None:
        """Read the file again, as a poll of GitHub would."""
        self._data = json.loads(self.path.read_text(encoding="utf-8"))

    # ── plumbing ──────────────────────────────────────────────────────────

    def _check(self, repo: str) -> dict[str, Any]:
        if self._data.get("githubUnavailable"):
            # Raised before any write: the fake writes nothing while GitHub is down.
            raise GitHubUnavailable("GitHub answered 503", sent=False)
        if repo != self._data["repo"]:
            return {}
        data: dict[str, Any] = self._data
        return data

    @contextmanager
    def _write(self, repo: str) -> Iterator[dict[str, Any]]:
        # One change and its file write at a time: overlapping writes (#5373) share this fake.
        with self._write_lock:
            data = self._check(repo)
            yield data
            self.path.write_text(json.dumps(self._data, indent=2), encoding="utf-8")

    def _issue(self, data: dict[str, Any], number: int) -> dict[str, Any] | None:
        return next((i for i in data.get("issues", []) if i["number"] == number), None)

    def _pull(self, data: dict[str, Any], number: int) -> dict[str, Any] | None:
        return next((p for p in data.get("pullRequests", []) if p["number"] == number), None)

    def _next_number(self, data: dict[str, Any]) -> int:
        numbers = [i["number"] for i in data.get("issues", [])]
        numbers += [p["number"] for p in data.get("pullRequests", [])]
        return max(numbers, default=0) + 1

    # ── reads ─────────────────────────────────────────────────────────────

    def now(self) -> str | None:
        val = self._data.get("now")
        return str(val) if val is not None else None

    def issue(self, repo: str, number: int) -> dict[str, Any] | None:
        data = self._check(repo)
        issue = copy.deepcopy(self._issue(data, number))
        if issue is not None:
            pulls = data.get("pullRequests", [])
            issue["closedBy"] = sorted(p["number"] for p in pulls if number in p.get("closes", []))
            issue.setdefault("deletedComments", [])
            issue.setdefault("type", None)
            issue.setdefault("parent", None)
            issue["subIssues"] = sum(
                1 for other in data.get("issues", []) if other.get("parent") == number
            )
        return issue

    def issues(self, repo: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = copy.deepcopy(self._check(repo).get("issues", []))
        return items

    def issues_since(self, repo: str, since: str) -> list[dict[str, Any]]:
        cutoff = _parse_iso(since)
        if cutoff is None:
            raise ValueError(f"invalid since timestamp: {since!r}")
        found: list[dict[str, Any]] = []
        for issue in self._check(repo).get("issues", []):
            updated = _parse_iso(issue.get("updatedAt"))
            if updated is not None and updated >= cutoff:
                found.append(copy.deepcopy(issue))
        return sorted(found, key=lambda item: item["number"])

    def pull(self, repo: str, number: int) -> dict[str, Any] | None:
        return copy.deepcopy(self._pull(self._check(repo), number))

    def pull_rest(self, repo: str, number: int) -> dict[str, Any] | None:
        row = self._pull(self._check(repo), number)
        if row is None:
            return None
        merged = row.get("state") == "merged" or bool(row.get("mergedAt"))
        return {
            "number": int(row["number"]),
            "state": "merged" if merged else str(row.get("state") or "").lower(),
            "merged": merged,
            "mergedAt": row.get("mergedAt"),
            "head": str(row.get("head") or ""),
            "branch": str(row.get("branch") or ""),
            "draft": bool(row.get("draft")),
        }

    def pulls(self, repo: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = copy.deepcopy(self._check(repo).get("pullRequests", []))
        return items

    def branch_pulls(self, repo: str, branch: str) -> list[dict[str, Any]]:
        return [p for p in self.pulls(repo) if p.get("branch") == branch]

    def pull_artifacts(self, repo: str, number: int) -> list[dict[str, Any]]:
        row = self._pull(self._check(repo), number)
        if row is None or row.get("artifactsRefused"):
            raise GitHubRefused(404 if row is None else row["artifactsRefused"], "no artifacts")
        rows: list[dict[str, Any]] = copy.deepcopy(row.get("artifacts", []))
        return rows

    def repo_labels(self, repo: str) -> list[str]:
        return list(self._check(repo).get("labels", []))

    def file(self, repo: str, path: str) -> str | None:
        text = (self._check(repo).get("files") or {}).get(path)
        if text is None or isinstance(text, str):
            return text
        raise UnusableFile(f"{path} is not UTF-8 text")  # A fixture's stand-in for bad bytes.

    def comments(self, repo: str, number: int) -> list[dict[str, Any]]:
        data = self._check(repo)
        target = self._issue(data, number) or self._pull(data, number)
        items: list[dict[str, Any]] = copy.deepcopy(target.get("comments", [])) if target else []
        return items

    def ref(self, repo: str, ref: str) -> str | None:
        val = self._check(repo).get("refs", {}).get(ref)
        return str(val) if val is not None else None

    def has_commit(self, repo: str, sha: str) -> bool:
        data = self._check(repo)
        heads = set(data.get("refs", {}).values()) | set(data.get("checkRuns", {}))
        heads |= {pull.get("head") for pull in data.get("pullRequests", [])}
        return sha in heads

    def on_main(self, repo: str, sha: str) -> bool:
        data = self._check(repo)
        return sha == data.get("refs", {}).get("refs/heads/main") or sha in data.get(
            "mainHistory", []
        )

    def _merge_method(self, data: dict[str, Any], method: str) -> None:
        allowed = data.get("allowedMergeMethods")
        if allowed is not None and method not in allowed:
            raise MergeMethodNotAllowed(method)

    def check_runs(self, repo: str, head: str) -> list[dict[str, Any]]:
        data = self._check(repo)
        runs: list[dict[str, Any]] = []
        for pull in data.get("pullRequests", []):
            if pull.get("head") == head:
                runs += copy.deepcopy(pull.get("checks", []))
        extra: list[dict[str, Any]] = copy.deepcopy(data.get("checkRuns", {}).get(head, []))
        return runs + extra

    def commit_statuses(self, repo: str, head: str) -> list[dict[str, Any]]:
        data = self._check(repo)
        statuses: list[dict[str, Any]] = copy.deepcopy(data.get("commitStatuses", {}).get(head, []))
        return statuses

    def variable(self, repo: str, name: str) -> str | None:
        val = self._check(repo).get("variables", {}).get(name)
        return str(val) if val is not None else None

    def issue_events(self, repo: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = copy.deepcopy(self._check(repo).get("issueEvents", []))
        return items

    def comment_feed(self, repo: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = copy.deepcopy(self._check(repo).get("issueComments", []))
        return items

    def actions_status(self) -> dict[str, Any] | None:
        val: dict[str, Any] | None = copy.deepcopy(self._data.get("actionsStatus"))
        return val

    def rate_limit(self) -> dict[str, Any]:
        val: dict[str, Any] = copy.deepcopy(
            self._data.get("rateLimit")
            or {
                "remaining": 5000,
                "limit": 5000,
                "graphql": {"remaining": 5000, "limit": 5000},
            }
        )
        return val

    def ages(self) -> dict[str, Any]:
        val: dict[str, Any] = copy.deepcopy(self._data.get("ages") or {"appKey": 0, "token": 3600})
        if "readOnlyToken" not in val:
            mtime = self._read_only_token_mtime
            if self._read_only_token_path is not None:
                from botcore_factory.private_files import read_private_file_mtime

                try:
                    mtime = read_private_file_mtime(self._read_only_token_path)
                except (OSError, ValueError):
                    mtime = None
            if mtime is not None:
                val["readOnlyToken"] = max(0, int(self._clock() - mtime))
        return val

    # ── writes, all as the App's bot ──────────────────────────────────────

    def _require_issue(self, data: dict[str, Any], number: int) -> dict[str, Any]:
        issue = self._issue(data, number)
        if issue is None:
            raise KeyError(f"unknown issue #{number}")
        return issue

    def _require_pull(self, data: dict[str, Any], number: int) -> dict[str, Any]:
        pull = self._pull(data, number)
        if pull is None:
            raise KeyError(f"unknown pull request #{number}")
        return pull

    def _touch_issue(self, data: dict[str, Any], target: dict[str, Any]) -> None:
        """Record ``updatedAt`` on an issue mutation, matching GitHub's ``filterBy.since``.

        ``delete_comment`` deliberately does not call this: deleting a comment on GitHub does
        not reliably advance the parent issue's ``updatedAt`` (#6096).
        """
        stamp = data.get("now")
        if stamp and target in data.get("issues", []):
            target["updatedAt"] = stamp

    def set_labels(self, repo: str, number: int, labels: list[str]) -> None:
        with self._write(repo) as data:
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            target["labels"] = list(labels)
            self._touch_issue(data, target)

    def add_labels(self, repo: str, number: int, labels: list[str]) -> None:
        with self._write(repo) as data:
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            current = target.setdefault("labels", [])
            current.extend(label for label in labels if label not in current)
            self._touch_issue(data, target)

    def remove_label(self, repo: str, number: int, label: str) -> None:
        with self._write(repo) as data:
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            target["labels"] = [lbl for lbl in target.get("labels", []) if lbl != label]
            self._touch_issue(data, target)

    def set_assignees(self, repo: str, number: int, assignees: list[str]) -> None:
        with self._write(repo) as data:
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            target["assignees"] = list(assignees)
            self._touch_issue(data, target)

    def add_assignees(self, repo: str, number: int, assignees: list[str]) -> list[str]:
        with self._write(repo) as data:
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            current = list(target.get("assignees", []))
            seen = {login.lower() for login in current}
            for login in assignees:
                if login.lower() not in seen:
                    current.append(login)
                    seen.add(login.lower())
            target["assignees"] = current
            self._touch_issue(data, target)
            return list(current)

    def add_comment(self, repo: str, number: int, body: str) -> dict[str, Any]:
        with self._write(repo) as data:
            base_id = max(int(data.get("nextCommentId", 90_000)), _max_comment_id(data))
            data["nextCommentId"] = base_id + 1
            comment = {
                "id": data["nextCommentId"],
                "author": self.bot,
                "at": data.get("now"),
                "body": body,
            }
            target = self._issue(data, number) or self._pull(data, number)
            if target is None:
                raise KeyError(f"unknown issue or pull request #{number}")
            target.setdefault("comments", []).append(comment)
            self._touch_issue(data, target)
            return copy.deepcopy(comment)

    def update_comment(self, repo: str, comment_id: int, body: str) -> dict[str, Any]:
        with self._write(repo) as data:
            for collection in (data.get("issues", []), data.get("pullRequests", [])):
                for target in collection:
                    for comment in target.get("comments", []):
                        if comment.get("id") == comment_id:
                            comment["body"] = body
                            self._touch_issue(data, target)
                            return copy.deepcopy(comment)
            raise GitHubRefused(404, f"unknown comment {comment_id}")

    def delete_comment(self, repo: str, comment_id: int) -> None:
        with self._write(repo) as data:
            for collection in (data.get("issues", []), data.get("pullRequests", [])):
                for target in collection:
                    comments = target.get("comments", [])
                    kept = [c for c in comments if c.get("id") != comment_id]
                    if len(kept) != len(comments):
                        target["comments"] = kept
                        return

    def create_issue(
        self, repo: str, title: str, body: str, labels: list[str], type: str | None = None
    ) -> int:
        with self._write(repo) as data:
            self._type_offered(data, type)
            number = self._next_number(data)
            issue: dict[str, Any] = {
                "number": number,
                "state": "open",
                "title": title,
                "body": body,
                "labels": list(labels),
                "author": {"login": self.bot, "association": "NONE"},
                "comments": [],
                "type": type,
                "parent": None,
            }
            if data.get("now"):
                issue["updatedAt"] = data.get("now")
            data["issues"].append(issue)
            return number

    def issue_types(self, repo: str) -> list[str]:
        return list(self._check(repo).get("issueTypes", []))

    @staticmethod
    def _type_offered(data: dict[str, Any], type: str | None) -> None:
        if type is not None and type not in data.get("issueTypes", []):
            raise GitHubRefused(422, f"Issue type {type} does not exist")

    def set_issue_type(self, repo: str, number: int, type: str | None) -> None:
        with self._write(repo) as data:
            self._type_offered(data, type)
            issue = self._require_issue(data, number)
            issue["type"] = type
            self._touch_issue(data, issue)

    def set_issue_state(self, repo: str, number: int, state: str, reason: str | None) -> None:
        with self._write(repo) as data:
            issue = self._require_issue(data, number)
            issue["state"] = state
            issue["stateReason"] = reason if state == "closed" else "reopened"
            if state == "closed":
                issue["lastClosedAt"] = data.get("now")
            self._touch_issue(data, issue)

    def add_sub_issue(self, repo: str, parent: int, child: int) -> None:
        """As GitHub does: an issue cannot be its own parent or its ancestor's; 100 at most."""
        with self._write(repo) as data:
            issue = self._require_issue(data, child)
            parent_issue = self._require_issue(data, parent)
            above: int | None = parent
            while above is not None:
                if above == child:
                    raise GitHubRefused(422, "An issue cannot be a sub-issue of itself")
                above = (self._issue(data, above) or {}).get("parent")
            siblings = [i for i in data["issues"] if i.get("parent") == parent]
            if len(siblings) >= 100:
                raise GitHubRefused(422, "Parent cannot have more than 100 sub-issues")
            issue["parent"] = parent
            self._touch_issue(data, issue)
            self._touch_issue(data, parent_issue)

    def remove_sub_issue(self, repo: str, parent: int, child: int) -> None:
        with self._write(repo) as data:
            issue = self._require_issue(data, child)
            parent_issue = self._issue(data, parent)
            if issue.get("parent") != parent:
                raise GitHubRefused(404, f"#{child} is not a sub-issue of #{parent}")
            issue["parent"] = None
            self._touch_issue(data, issue)
            if parent_issue is not None:
                self._touch_issue(data, parent_issue)

    def update_ref(self, repo: str, ref: str, head: str, expected: str | None = None) -> None:
        with self._write(repo) as data:
            refs = data.setdefault("refs", {})
            if refs.get(ref) != expected:
                raise HeadMoved(refs.get(ref) or "")
            refs[ref] = head

    def delete_ref(self, repo: str, ref: str, expected: str) -> None:
        with self._write(repo) as data:
            refs = data.setdefault("refs", {})
            if refs.get(ref) != expected:
                raise HeadMoved(refs.get(ref) or "")
            refs.pop(ref, None)
            data.setdefault("refFiles", {}).pop(ref, None)

    def write_ref_files(self, repo: str, ref: str, files: dict[str, str], message: str) -> str:
        with self._write(repo) as data:
            sha = fake_head(f"files:{ref}:{message}:{json.dumps(files, sort_keys=True)}")
            data.setdefault("refs", {})[ref] = sha
            data.setdefault("refFiles", {})[ref] = dict(files)
            return sha

    def create_pull(
        self,
        repo: str,
        branch: str,
        title: str,
        body: str,
        *,
        base: str = "main",
        draft: bool = False,
        **extra: Any,
    ) -> int:
        with self._write(repo) as data:
            number = self._next_number(data)
            data["pullRequests"].append(
                {
                    "number": number,
                    "state": "open",
                    "branch": branch,
                    "base": base,
                    "head": data.get("refs", {}).get(f"refs/heads/{branch}")
                    or fake_head(f"{branch}:{number}"),
                    "title": title,
                    "body": body,
                    "author": self.bot,
                    "draft": bool(draft),
                    "mergeable": "UNKNOWN",
                    "checks": [],
                    "autoMerge": False,
                    "closes": _closes(body),
                    **extra,
                }
            )
            return number

    def update_pull(self, repo: str, number: int, *, title: str, body: str) -> None:
        with self._write(repo) as data:
            pull = self._require_pull(data, number)
            pull.update(title=title, body=body, closes=_closes(body))

    def mark_ready(self, repo: str, number: int) -> None:
        with self._write(repo) as data:
            self._require_pull(data, number)["draft"] = False

    def merge_pull(self, repo: str, number: int, head: str, method: str) -> str:
        with self._write(repo) as data:
            pull = self._require_pull(data, number)
            if pull.get("draft"):
                raise GitHubRefused(405, "Pull request is still a draft")
            if pull["head"] != head:
                raise HeadMoved(pull["head"])  # GitHub answers 409 to a stale sha.
            self._merge_method(data, method)
            pull.update(
                state="merged", mergedAt=data.get("now"), autoMerge=False, mergeMethod=method
            )
            for issue_number in pull.get("closes", []):
                issue = self._issue(data, issue_number)
                if issue is not None:
                    issue["state"] = "closed"
                    self._touch_issue(data, issue)
            merged_at = pull["mergedAt"]
            return str(merged_at) if merged_at is not None else ""

    def enable_auto_merge(self, repo: str, number: int, head: str, method: str) -> None:
        """Behind a merge queue (the pull request's ``mergeQueue.required``) GitHub takes a
        pull request that is clean and whose checks all passed into the queue at once; any
        other waits with auto-merge set, as without a queue."""
        with self._write(repo) as data:
            self._merge_method(data, method)
            pull = self._require_pull(data, number)
            if pull.get("draft"):
                raise GitHubRefused(200, "Pull request is still a draft")
            pull.update(autoMerge=True, autoMergeHead=head, autoMergeMethod=method)
            queue = pull.get("mergeQueue") or {}
            green = pull.get("mergeable") == "MERGEABLE" and all(
                run.get("conclusion") == "success" for run in pull.get("checks", [])
            )
            if queue.get("required") and green:
                self._enqueue(pull, head)

    def disable_auto_merge(self, repo: str, number: int) -> None:
        """GitHub refuses to turn off auto-merge that is not set."""
        with self._write(repo) as data:
            pull = self._require_pull(data, number)
            if not pull.get("autoMerge"):
                raise GitHubRefused(200, "Can't disable auto-merge for this pull request")
            pull.update(autoMerge=False, autoMergeHead=None)

    def _enqueue(self, pull: dict[str, Any], head: str) -> None:
        pull["mergeQueue"] = {
            **(pull.get("mergeQueue") or {}),
            "queued": True,
            "state": "QUEUED",
            "position": 1,
            "head": head,
        }

    def enqueue_pull(self, repo: str, number: int, head: str) -> dict[str, Any]:
        with self._write(repo) as data:
            pull = self._require_pull(data, number)
            if pull.get("draft"):
                raise GitHubRefused(200, "Pull request is still a draft")
            if pull["head"] != head:
                raise HeadMoved(pull["head"])
            if not (pull.get("mergeQueue") or {}).get("required"):
                raise GitHubRefused(200, "Merge queue is not enabled for the base branch")
            self._enqueue(pull, head)
            return {"state": "QUEUED", "position": 1}

    def dequeue_pull(self, repo: str, number: int) -> None:
        with self._write(repo) as data:
            pull = self._require_pull(data, number)
            pull["mergeQueue"] = {"required": bool((pull.get("mergeQueue") or {}).get("required"))}

    def create_revert(self, repo: str, number: int, title: str, body: str) -> int:
        original = self.pull(repo, number)
        if original is None:
            raise KeyError(f"unknown pull request #{number}")
        branch = f"revert-{number}"
        head = fake_head(f"revert:{number}:{original['head']}")
        self.update_ref(repo, f"refs/heads/{branch}", head, self.ref(repo, f"refs/heads/{branch}"))
        return self.create_pull(repo, branch, title, body, revertOf=number)

    def create_check_run(self, repo: str, head: str, run: dict[str, Any]) -> None:
        with self._write(repo) as data:
            next_id = int(data.get("nextCheckRunId", 1000)) + 1
            data["nextCheckRunId"] = next_id
            entry: dict[str, Any] = {
                **run,
                "id": next_id,
                "app": self.bot,
                "status": "completed",
                "completedAt": data.get("now"),
            }
            if self.app_id is not None:
                entry["appId"] = self.app_id
            data.setdefault("checkRuns", {}).setdefault(head, []).append(entry)

    def workflow_runs(self, repo: str, head: str) -> list[dict[str, Any]]:
        data = self._check(repo)
        found: list[dict[str, Any]] = []
        for raw in data.get("workflowRuns", []):
            row_head = raw.get("headSha") or raw.get("head_sha")
            event = raw.get("event", "pull_request")
            if row_head != head or event != "pull_request":
                continue
            raw_prs = raw.get("pullRequests")
            if raw_prs is None:
                raw_prs = raw.get("pull_requests") or []
            prs = [
                int(item["number"]) if isinstance(item, dict) else int(item)
                for item in raw_prs
                if (isinstance(item, dict) and isinstance(item.get("number"), int))
                or (isinstance(item, int) and not isinstance(item, bool))
            ]
            updated_at = raw.get("updatedAt") or raw.get("updated_at")
            run_started_at = raw.get("runStartedAt") or raw.get("run_started_at")
            raw_suite = raw.get("checkSuiteId")
            if raw_suite is None:
                raw_suite = raw.get("check_suite_id")
            suite_id = (
                raw_suite
                if isinstance(raw_suite, int) and not isinstance(raw_suite, bool)
                else None
            )
            found.append(
                {
                    "id": int(raw["id"]),
                    "workflowId": raw.get("workflowId") or raw.get("workflow_id"),
                    "path": raw.get("path"),
                    "headSha": str(row_head),
                    "event": str(event),
                    "status": str(raw.get("status") or ""),
                    "conclusion": raw.get("conclusion"),
                    "runAttempt": int(raw.get("runAttempt") or raw.get("run_attempt") or 1),
                    "pullRequests": prs,
                    **({"checkSuiteId": suite_id} if suite_id is not None else {}),
                    **({"updatedAt": str(updated_at)} if updated_at else {}),
                    **({"runStartedAt": str(run_started_at)} if run_started_at else {}),
                }
            )
        return found

    def rerun_workflow(self, repo: str, run_id: int) -> None:
        with self._write(repo) as data:
            match = next(
                (r for r in data.get("workflowRuns", []) if int(r["id"]) == run_id),
                None,
            )
            if match is None:
                raise GitHubRefused(404, f"Workflow run {run_id} not found")
            attempt = int(match.get("runAttempt") or match.get("run_attempt") or 1) + 1
            match["runAttempt"] = attempt
            if "run_attempt" in match:
                match["run_attempt"] = attempt
            match["status"] = "queued"
            match["conclusion"] = None
            data.setdefault("reranWorkflows", []).append(run_id)

    def set_variable(self, repo: str, name: str, value: str) -> None:
        with self._write(repo) as data:
            data.setdefault("variables", {})[name] = value


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _closes(body: str) -> list[int]:
    return [int(n) for n in re.findall(r"(?im)^closes #(\d+)$", body or "")]


def comment_url(repo: str, number: int, comment_id: Any, *, kind: str = "issues") -> str:
    return f"https://github.com/{repo}/{kind}/{number}#issuecomment-{comment_id}"
