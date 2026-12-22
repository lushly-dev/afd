"""The factory's only door to the outside.

Six protocols name everything the plugin reads or changes outside its own state: GitHub, git,
the clock, the machine, plans and processes. Commands receive a ``World`` holding one of each;
nothing else in the plugin imports ``subprocess`` or calls ``gh``. ``real_world`` implements
them against the machine and ``fixture_world`` against a scenario fixture.

A failed outside read or write raises ``WorldError``. Commands turn it into ``READ_FAILED`` or
``WRITE_FAILED``; a failed read is never reported as an empty, clean answer.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol, runtime_checkable

from botcore_factory.labels import Acceptance, Identity

#: The repository variable naming the lane host, so every machine reads the same answer.
LANE_HOST_VARIABLE = "FACTORY_LANE_HOST"


class WorldError(Exception):
    """An outside read or write failed, or returned something that cannot be trusted."""


class GatewayError(WorldError):
    """The factory gateway refused a call with a structured AFD error."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        suggestion: str = "",
        details: dict[str, Any] | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.error_message = message
        self.suggestion = suggestion
        self.details = details or {}
        self.retryable = retryable


class GatewayUnavailable(GatewayError):
    """The factory gateway cannot be reached or is not configured; never fall back to gh."""

    def __init__(
        self,
        message: str,
        *,
        suggestion: str = (
            "Start or verify the factory gateway and check FACTORY_GATEWAY_URL, "
            "FACTORY_GATEWAY_ROUTE and FACTORY_GATEWAY_TOKEN_FILE "
            "(docs/operations/factory-gateway.md); do not write through gh"
        ),
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            "GATEWAY_UNAVAILABLE",
            message,
            suggestion=suggestion,
            details=details,
            retryable=True,
        )


class IssueNotFound(WorldError):
    """The issue does not exist, or was deleted: a read of it will not pass on a later try."""

    def __init__(self, number: int, message: str | None = None) -> None:
        super().__init__(message or f"Issue #{number} does not exist or was deleted")
        self.number = number


@dataclass(frozen=True)
class Issue:
    """An issue as GitHub reports it."""

    number: int
    title: str = ""
    labels: tuple[str, ...] = ()
    assignees: tuple[str, ...] = ()
    created_at: str = ""
    state: str = "OPEN"
    #: Who filed it (``labels.author_identity``); None when it could not be read.
    author: Identity | None = None
    #: When ``intake:accepted`` was added and the issue last edited; only the gateway's
    #: one-issue read gives it (``labels.Acceptance``), and only when the label is on.
    acceptance: Acceptance | None = None
    #: The issue's parent (a sub-issue's epic), or None.
    parent: int | None = None

    @property
    def assigned(self) -> bool:
        return bool(self.assignees)


@dataclass(frozen=True)
class Comment:
    """One issue comment, oldest first in every list."""

    id: str
    body: str
    author: str = ""
    created_at: str = ""


@dataclass(frozen=True)
class PullRequest:
    """An open pull request and the issues it would close."""

    number: int
    branch: str = ""
    closes: tuple[int, ...] = ()
    #: The branch it would merge into, and whether its head is in another repository (a fork).
    base: str = ""
    cross_repository: bool = False
    #: Whether a bot (the factory gateway's App) opened it, not a person.
    by_bot: bool = False
    #: Closing references to issues in another repository, as ``owner/name#number``: never one
    #: of this repository's issues, whatever their number (#4673).
    foreign_closes: tuple[str, ...] = ()


@dataclass(frozen=True)
class HostRecord:
    """A machine's readiness record, as `lane-host-probe` publishes it to refs/factory/hosts."""

    id: str
    name: str = ""
    cores: int | None = None
    memory_gb: float | None = None
    free_disk_gb: float | None = None
    missing: tuple[str, ...] = ()
    measured: bool = False
    suggested_slots: int = 1
    probed_at: str | None = None
    extra: dict[str, Any] = field(default_factory=dict, compare=False)

    def describe(self) -> dict[str, Any]:
        """The record as published (``host.json``) and as lane-host-list shows it."""
        return {
            "id": self.id,
            "name": self.name or self.id,
            "cores": self.cores,
            "memoryGb": self.memory_gb,
            "freeDiskGb": self.free_disk_gb,
            "missing": list(self.missing),
            "measured": self.measured,
            "suggestedSlots": self.suggested_slots,
            "probedAt": self.probed_at,
            **self.extra,
        }

    @classmethod
    def read(cls, raw: dict[str, Any], fallback_id: str = "") -> HostRecord:
        known = {
            "id",
            "name",
            "cores",
            "memoryGb",
            "freeDiskGb",
            "missing",
            "measured",
            "suggestedSlots",
            "probedAt",
            "reachable",
        }
        return cls(
            id=raw.get("id") or fallback_id,
            name=raw.get("name", ""),
            cores=raw.get("cores"),
            memory_gb=raw.get("memoryGb"),
            free_disk_gb=raw.get("freeDiskGb"),
            missing=tuple(raw.get("missing", [])),
            measured=bool(raw.get("measured", False)),
            suggested_slots=int(raw.get("suggestedSlots", 1)),
            probed_at=raw.get("probedAt"),
            extra={key: value for key, value in raw.items() if key not in known},
        )


@dataclass(frozen=True)
class Plan:
    """One plan's weekly window: shares of the window used and elapsed, in percent."""

    id: str
    provider: str
    used: float
    elapsed: float
    resets_at: str | None = None
    #: Why the window's figures are out of date (its cache was not refreshed in time), or None.
    #: A stale plan is listed but never assigned.
    stale: str | None = None
    #: Shared plan identifier when ordinary and restricted instances draw on one allowance (#4012).
    plan_group: str | None = None
    #: T3 Code provider instance identifier that produced this cache, when known.
    instance_id: str | None = None
    #: Sibling instance ids expected to share ``plan_group``; missing caches fail closed.
    expected_partners: tuple[str, ...] = ()

    @property
    def room(self) -> float:
        return self.elapsed - self.used


@dataclass(frozen=True)
class MergeOutcome:
    """Merging the default branch into a slot: the merged head, or the conflicting paths."""

    clean: bool
    head: str = ""
    conflicts: tuple[str, ...] = ()
    #: The conflicts are left for the lane to regenerate: the merge is still in progress.
    open: bool = False


@dataclass(frozen=True)
class FoldOutcome:
    """Folding a slot's merged head into one commit on the base: the commit, or why not."""

    head: str = ""
    #: Why the branch cannot be folded, which is its own to fix: it has no commit of its own,
    #: its own commits have more than one author, or its message is a fix that does not say how
    #: its bug was found (``squash.found_by_refusal``).
    refused: str = ""


@dataclass(frozen=True)
class CandidateOutcome:
    """Building a folded candidate commit on top of a base in a bare trunk repository."""

    clean: bool
    commit: str = ""
    tree: str = ""
    base: str = ""
    conflicts: tuple[str, ...] = ()
    refused: str = ""


@dataclass(frozen=True)
class CasOutcome:
    """Result of an atomic compare-and-swap on a trunk ref (``git update-ref``)."""

    landed: bool
    #: The ref's commit after the attempt: the new commit when ``landed`` is True, or the commit
    #: that beat this attempt when ``landed`` is False.
    current: str = ""


@dataclass(frozen=True)
class QueueEntry:
    """A pull request in GitHub's merge queue on the base, whoever queued it."""

    pr: int
    position: int | None = None
    enqueued_at: str = ""
    head: str = ""


@dataclass(frozen=True)
class PrChange:
    """A pull request's own change: the files it touches and its diff."""

    files: tuple[str, ...] = ()
    diff: str = ""


@dataclass(frozen=True)
class MergeProgress:
    """Where a pull request stands, read after the lane asked GitHub to merge it.

    A base that takes merges only through a merge queue answers the request by queueing the pull
    request: it is still ``OPEN``, and merges minutes later when the queue's own run of the
    required check passes, or leaves the queue unmerged. Everything here is GitHub's answer,
    never configuration, so one lane is right before and after a queue is turned on.
    """

    #: ``OPEN``, ``MERGED`` or ``CLOSED``.
    state: str = "OPEN"
    #: The pull request's head commit now (empty when the read does not say).
    head: str = ""
    #: Its base takes merges only through a merge queue.
    queue_required: bool = False
    #: It is in the merge queue now.
    queued: bool = False
    #: Auto-merge is set on it: GitHub queues or merges it once its requirements pass.
    waiting: bool = False
    #: The queue's word for the entry (``QUEUED``, ``AWAITING_CHECKS``, ``MERGEABLE``,
    #: ``UNMERGEABLE``, ``LOCKED``), and its place in the queue.
    queue_state: str = ""
    position: int | None = None
    #: The queue entry's head commit, as GitHub names it while the entry is there.
    group_head: str = ""
    #: When GitHub last took it out of a merge queue (GitHub's clock; empty: never), and why:
    #: ``merged`` for a merge, which is logged as a removal too, ``failed_checks`` when the
    #: required check failed on the queue's commit, or another word of GitHub's.
    removed_at: str = ""
    removal_reason: str = ""
    #: The commit the queue had built for it when it let it go: the pull request rebased or
    #: squashed, by the queue's method, onto the base and whatever was queued ahead (the removal
    #: event's ``beforeCommit``; read on lushly-dev/afd#1621, whose squash carried the
    #: ``Co-authored-by:`` line its group failed for).
    removed_commit: str = ""
    #: Same-repository issues GitHub says merging this pull request will close (body or sidebar).
    closes: tuple[int, ...] = ()
    #: Cross-repository closing references linked on the pull request (``owner/repo#N``).
    foreign_closes: tuple[str, ...] = ()
    #: True when ``closingIssuesReferences`` was paginated past the read cap; fail closed.
    closes_truncated: bool = False

    @property
    def pending(self) -> bool:
        """GitHub holds the request: nothing more is asked of the lane but to wait."""
        return self.state == "OPEN" and (self.queued or self.waiting)


#: How many of a job log's last lines a finished job's ``stdout`` holds.
TAIL_LINES = 200


@dataclass(frozen=True)
class Completed:
    """A finished process run."""

    args: tuple[str, ...]
    returncode: int
    stdout: str = ""
    stderr: str = ""
    step: str | None = None  # The job step that failed (``install``, ``validate``), if any.
    #: A failed job's failing tests, read from its whole log where ``stdout`` is only the tail
    #: (``failures.failing_tests``); None when not read.
    failures: tuple[str, ...] | None = None
    #: A failed job's line saying the disk is full, read from its whole log
    #: (``failures.disk_full``); None when it says nothing of the kind.
    disk_full: str | None = None
    #: The suites that passed only on their single retry, read from the job's whole log
    #: (``job.flaky``), so a long run cannot push them out of the tail (lushly-dev/afd#2997).
    flaky: tuple[str, ...] = ()
    #: Failing tests grouped by failed ``pnpm verify`` step name, read from the final attempts
    #: of the job's whole log (``verify_runs.failures_by_step``); empty when none.
    step_failures: tuple[tuple[str, tuple[str, ...]], ...] = ()


@runtime_checkable
class GitHub(Protocol):
    """Issues with labels, assignees and comments; open PRs; repository variables."""

    def on_lane_route(self) -> bool:
        """Whether the lane itself is calling the gateway."""
        ...

    def repository(self) -> str:
        """The repository as ``owner/name``."""
        ...

    def list_issues(self) -> list[Issue]:
        """Every open issue. Raises WorldError on a failed or possibly truncated read."""
        ...

    def get_issue(self, number: int) -> Issue:
        """One issue by number. Raises IssueNotFound when it does not exist or was deleted, and
        WorldError on any other failed read."""
        ...

    def comments(self, number: int) -> list[Comment]: ...

    def list_claims(self, stale: bool | None = None) -> dict[int, Any] | None:
        """All claims from gateway ``claim-list`` keyed by issue number, or None when the
        port does not serve ``claim-list`` (fixture world falls back to comment scanning)."""
        ...

    def claim_issues(
        self,
        numbers: Sequence[int],
        branch: str,
        machine: str,
        lease_hours: float | None = None,
    ) -> bool:
        """Claim ``numbers`` together through gateway ``issue-claim``; returns True when
        handled atomically, or False when the caller should fall back to fixture primitives."""
        ...

    def release_issue(self, number: int, branch: str, machine: str, reason: str) -> bool:
        """Release ``number`` through gateway ``issue-release``; returns True when handled,
        or False when the caller should fall back to fixture primitives."""
        ...

    def edit_labels(
        self, number: int, add: Sequence[str] = (), remove: Sequence[str] = ()
    ) -> None: ...

    def assign_issue(self, number: int, assignee: str = "@me") -> None: ...

    def add_comment(self, number: int, body: str) -> Comment: ...

    def open_pull_requests(self) -> list[PullRequest]: ...

    def get_variable(self, name: str) -> str | None:
        """A repository variable's value, or None when it is not set."""
        ...

    def set_variable(self, name: str, value: str) -> None: ...

    def signed_in(self) -> bool:
        """Whether ``gh`` is signed in on this machine."""
        ...

    def required_checks(self, branch: str) -> list[str]:
        """The status checks required on ``branch`` (branch protection and rulesets)."""
        ...

    def open_pr_number(self, branch: str, base: str = "main") -> int | None:
        """The number of an open non-fork PR from ``branch`` to ``base``, or None."""
        ...

    def set_open_pr_body(
        self,
        branch: str,
        body: str,
        base: str = "main",
        *,
        title: str | None = None,
        closes: Sequence[int] = (),
        ready: bool = False,
    ) -> int | None:
        """Give the open PR from ``branch`` to ``base`` (never a fork's) ``body``, its title
        unchanged unless ``title`` is passed; its number, or None when there is none. The lane
        calls it before pushing a repair, so the run the edit starts is on the older head and
        the push's supersedes it."""
        ...

    def open_pr(
        self,
        branch: str,
        title: str,
        body: str,
        base: str = "main",
        closes: Sequence[int] | None = None,
        *,
        draft: bool | None = None,
    ) -> int:
        """Open a PR from ``branch`` to ``base``, or return an open one's number on that base."""
        ...

    def gateway_ready(self) -> bool:
        """True when the factory gateway is configured and reachable (always True in fixtures)."""
        ...

    def finalize_merged_pr(self, pr: int, head: str) -> None:
        """Idempotent post-merge gateway cleanup (releases claims and ``status:in-progress`` for
        a PR that merged asynchronously in a merge queue)."""
        ...

    def record_verification(self, head: str, passed: bool, summary: str) -> None:
        """Record the lane's validation of ``head`` as ``factory/verification``."""
        ...

    def comment_pr(self, pr: int, body: str) -> None:
        """Comment ``body`` on the pull request."""
        ...

    def sync_pr_review_parts(self, pr: int, parts: Sequence[str]) -> dict[str, Any]:
        """Reconcile bot-authored ``afd-findings-part`` comments on ``pr`` to ``parts``."""
        ...

    def missing_review_parts_capabilities(self) -> tuple[str, ...]:
        """Capabilities required for multipart review delivery missing on the gateway
        (any of ``"draft"``, ``"pr-review-parts"``), or ``()`` when both are supported."""
        ...

    def record_review(self, branch: str, head: str, lanes: list[dict[str, Any]]) -> dict[str, Any]:
        """Record review lanes' verdicts on exact ``head`` through the gateway's
        ``review-record`` (``head``, ``verdict``, ``lanes``); its refusals are ``GatewayError``."""
        ...

    def review_get(self, head: str) -> dict[str, Any] | None:
        """The review recorded for exact ``head`` through the gateway's ``review-record``
        (``head``, ``verdict``, ``lanes``, ``recordedAt``), or None when none is recorded."""
        ...

    def check_status(self, pr: int, name: str, head: str) -> str:
        """Check ``name`` on commit ``head`` (never another head of the PR): ``success``,
        ``failure``, ``cancelled``, ``stalled``, ``pending`` or ``missing``."""
        ...

    def rerun_check(self, pr: int, name: str, head: str) -> None:
        """Re-run cancelled required check ``name`` on ``head`` (and any other cancelled
        ``pull_request`` workflow runs on ``head`` for ``pr``, before ``name``'s own workflow
        run), raising WorldError if ``name`` has no cancelled workflow run to re-run or the
        request fails."""
        ...

    def rerun_check_if_cancelled_siblings(self, pr: int, name: str, head: str) -> bool:
        """When required check ``name`` failed on ``head`` after a body edit, check whether at
        least one sibling ``pull_request`` workflow run on ``head`` for ``pr`` concluded
        ``cancelled`` and no sibling workflow or non-target check run had a real failure. If so,
        re-run the cancelled sibling workflows followed by ``name``'s workflow run and return
        True; otherwise re-run nothing and return False. Raises WorldError on API failure."""
        ...

    def merge_pr(self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None) -> None:
        """Ask GitHub to squash-merge the PR, only if its head is still ``head``. Returning
        does not mean it merged: a base behind a merge queue queues it instead, and a failure
        may still have merged or queued it. Read ``merge_progress`` before deciding."""
        ...

    def enqueue_pr(
        self, pr: int, head: str, *, allowed_closes: Sequence[int] | None = None
    ) -> None:
        """Add the PR to its base's merge queue, only if its head is still ``head`` (GraphQL
        ``enqueuePullRequest`` with ``expectedHeadOid``). It never sets auto-merge, which the
        CLI's merge does there when a required check has not finished. GitHub then locks
        the head branch: nothing can be pushed to it until it merged or left the queue. A
        failure may still have queued it: read ``merge_progress`` before deciding."""
        ...

    def merge_progress(self, pr: int) -> MergeProgress:
        """Where the PR stands: merged, closed, in a merge queue, waiting to join one, or
        open with nothing pending."""
        ...

    def commit_message(self, commit: str) -> str:
        """The full message of ``commit`` (the commit a merge queue built)."""
        ...

    def queue_entries(self, base: str) -> list[QueueEntry]:
        """Every pull request in ``base``'s merge queue now, in queue order. Raises WorldError
        when the queue cannot be read."""
        ...

    def pr_change(self, pr: int) -> PrChange:
        """The files ``pr`` changes and its diff against its base."""
        ...

    def failed_runs(self, commit: str) -> list[dict[str, Any]]:
        """The workflow runs on ``commit`` that failed: ``{id, name, url, conclusion, jobs}``,
        each job ``{id, name, conclusion, steps}`` with the names of its failed steps."""
        ...

    def job_log(self, job: int) -> str:
        """A workflow job's log as text."""
        ...

    def issue_writer(self, branch: str) -> dict[str, Any]:
        """Issue a writer token bound to ``branch`` (gateway ``writer-issue``, #4365): ``id``,
        ``token`` (shown once), ``expiresAt``. Its refusals are ``GatewayError``."""
        ...

    def use_session_writer(self, worktree: str, branch: str) -> None:
        """On the gateway's ``session`` route, make this process's review record, queue push and
        inbox hand-off of ``branch`` write with the session's own writer token, issued lazily
        and kept in ``worktree`` (#4365); on any other route, nothing."""
        ...

    def revoke_writers(self, branch: str) -> list[str]:
        """Revoke every active writer token bound to ``branch`` (gateway ``writer-list`` then
        ``writer-revoke``): the ids revoked. A gateway that serves no ``writer-*`` revokes none."""
        ...

    def dequeue_pr(self, pr: int, head: str) -> bool:
        """Take ``pr`` out of the merge queue at ``head`` (gateway ``pr-dequeue``): it stays
        open and is never merged by this. False when GitHub found it out of the queue already
        (merged, or removed). Raises WorldError when GitHub refuses."""
        ...

    def lane_heartbeat(
        self,
        host: str,
        running: bool,
        queued: int,
        last_merge_at: str | None = None,
    ) -> bool:
        """Report the lane's health to the gateway's ``/heartbeat`` route.

        Returns True when reported, False when heartbeat reporting is not configured on this host,
        and raises WorldError when configured but delivery failed.
        """
        ...

    def pr_state(self, pr: int) -> str:
        """``OPEN``, ``MERGED`` or ``CLOSED``."""
        ...

    def merge_commit(self, pr: int) -> str | None:
        """The commit a merged PR made on its base, or None while GitHub does not name one."""
        ...

    def commit_checks(self, commit: str) -> dict[str, str]:
        """Every check run (and commit status) on ``commit`` by name, the latest of each:
        ``success``, ``failure``, ``cancelled``, ``skipped`` or ``pending``. Raises WorldError
        on a failed or possibly truncated read."""
        ...

    def create_issue(self, title: str, body: str, labels: Sequence[str] = ()) -> int:
        """File a new issue and return its number."""
        ...

    def close_issue(
        self,
        number: int,
        *,
        commit: str,
        change: str,
        branch: str,
        machine: str,
        reason: str = "",
    ) -> None:
        """Close ``number`` through the gateway's ``issue-close`` once the full suite has passed
        its change at ``commit``."""
        ...

    def revert_pr(self, pr: int, note: str, base: str = "main") -> int:
        """Open a revert PR against ``base`` for merged ``pr`` carrying ``note``; its number."""
        ...


@runtime_checkable
class Git(Protocol):
    """The checkout and the factory's refs on origin."""

    def host_records(self) -> list[HostRecord]:
        """The readiness records published to ``refs/factory/hosts/*`` on origin."""
        ...

    def head(self, worktree: str) -> str: ...

    def branch(self, worktree: str) -> str | None: ...

    def uncommitted(self, worktree: str) -> list[str]:
        """The paths with uncommitted changes (tracked or untracked); empty when clean."""
        ...

    def changed_files(self, worktree: str, since: str | None = None) -> list[str]:
        """The paths the worktree's HEAD changed since ``since`` (a commit), or since it left
        origin's default branch when ``since`` is None."""
        ...

    def repair_edits(
        self, worktree: str, base: str, since: str | None, keep: Callable[[str], bool]
    ) -> list[str]:
        """The paths ``keep`` selects whose change by the branch itself differs from its change
        at ``since`` (the ejected head). Each side is the branch's own diff from where it left
        ``base``, a commit the lane fetched (never a ref the worktree controls), so what main
        changed, brought in by a rebase or a merge of the base, is not counted. With ``since``
        None, every selected path the branch changes."""
        ...

    def branch_commit(self, branch: str, head: str, base: str) -> str | None:
        """The full id of the commit ``head`` names, when ``branch`` (here or on origin) holds
        it and origin's ``base`` does not: the tip or a commit behind it. None when ``head``
        is no commit id, names no object or several, or is not the branch's. Raises WorldError
        when git or origin cannot say."""
        ...

    def push_queue_ref(self, worktree: str, branch: str, head: str) -> None:
        """Push ``head`` to ``refs/factory/queue/<branch>`` on origin, so a replacement host can
        rebuild the queue."""
        ...

    def queue_refs(self) -> list[dict[str, Any]]:
        """``{branch, head}`` for every ``refs/factory/queue/*`` on origin."""
        ...

    def delete_queue_ref(self, branch: str, head: str) -> None:
        """Delete the queue ref only if it still names ``head``; absent is already done."""
        ...

    def publish_host_record(self, record: HostRecord) -> None:
        """Publish this machine's readiness record to ``refs/factory/hosts/<id>`` on origin."""
        ...

    def delete_host_record(self, host_id: str) -> None:
        """Delete ``refs/factory/hosts/<host_id>`` on origin; absent is already done."""
        ...

    def origin_reachable(self) -> bool: ...

    def read_file(self, worktree: str, path: str) -> str | None:
        """A file in a worktree (a PR body), or None when it is not there."""
        ...

    def read_git_file(self, worktree: str, name: str) -> str | None:
        """A file in ``worktree``'s git directory (such as ``afd-review-record.json``), or None."""
        ...

    def write_git_file(self, worktree: str, name: str, content: str) -> None:
        """Write ``content`` to ``name`` in ``worktree``'s git directory."""
        ...

    def fetch_base(self, base: str) -> str:
        """Fetch origin and return the head of its ``base`` branch. Failing is the lane's
        trouble."""
        ...

    def default_branch(self) -> str:
        """The branch origin's ``HEAD`` names (GitHub's default branch), read from origin, not
        from this checkout's configuration. Raises WorldError when origin cannot say."""
        ...

    def file_at(self, commit: str, path: str) -> str | None:
        """``path`` as ``commit`` holds it (``fetch_base``'s head), or None when it holds no
        such file. Raises WorldError when the commit cannot be read."""
        ...

    def slots_dir(self) -> str:
        """The directory that holds the lane's slot checkouts and their build output (it may
        not exist yet); free disk is measured there."""
        ...

    def prepare_slot(self, slot: str, branch: str, head: str) -> str:
        """Check ``head`` out, detached and clean, in the lane's worktree for ``slot``; its path.

        Raises WorldError when the head cannot be checked out (the entry is invalid).
        """
        ...

    def park_slot(self, slot: str, name: str) -> str:
        """Move the checkout of ``slot`` to the lane checkout ``name``, keeping its git
        directory (a validation record lives there), and return the new path. The slot's own
        path is then free: the next ``prepare_slot`` checks it out afresh."""
        ...

    def remove_checkout(self, path: str) -> None:
        """Forget the lane checkout at ``path`` (one ``park_slot`` made); absent is done."""
        ...

    def remove_build(self, path: str) -> None:
        """Remove a slot's build directory (its ``CARGO_TARGET_DIR``) without waiting on the
        deletion: it is moved aside at once and deleted in the background; absent is done."""
        ...

    def clean_slot_paths(self, slot: str, paths: Sequence[str]) -> list[str]:
        """Remove configured ignored build directories inside ``slot``'s checkout (such as a
        tool that overrides ``CARGO_TARGET_DIR``, lushly-dev/afd#1659) without waiting on
        deletion.

        Each entry in ``paths`` is a literal relative path inside the slot checkout; symlinks
        and paths escaping the slot root are never followed or removed. Returns the relative
        paths that existed and were moved aside for background deletion; missing paths are
        skipped.
        """
        ...

    def merge_main(
        self, path: str, main: str, keep_open: Callable[[tuple[str, ...]], bool] | None = None
    ) -> MergeOutcome:
        """Merge ``main`` into the slot's head. A conflict is aborted and reported, never
        resolved, unless ``keep_open`` accepts its paths: then the merge stays in progress
        (``open``) for ``finish_merge`` or ``abort_merge``. A merge that failed otherwise raises
        WorldError (never reported clean)."""
        ...

    def finish_merge(self, path: str) -> MergeOutcome:
        """Commit the open merge once nothing is unmerged; with paths still unmerged, abort it
        and report them."""
        ...

    def abort_merge(self, path: str) -> None:
        """Abort the open merge, if any."""
        ...

    def fold(self, path: str, base: str, sessions: Sequence[str] = ()) -> FoldOutcome:
        """Make the slot's head, which has merged ``base``, one commit whose parent is ``base``
        and whose tree is the head's: authored and committed as the branch's own commits were,
        with their messages folded (``squash.fold_message``) and a ``Factory-session:`` trailer
        for each of ``sessions``, the cell's threads (``squash.with_sessions``). A rebase merge
        drops a branch's merges and lands each of its own commits, so the lane hands it one
        (lushly-dev/afd#1809); a squash of one commit is that commit. A head that already is
        such a commit is kept. A refusal (``refused``) leaves the head as it was; a fold that
        failed otherwise raises WorldError, and the head is as it was."""
        ...

    def tree(self, path: str) -> str: ...

    def diff_names(self, old: str, new: str) -> list[str]:
        """The paths that differ between commits ``old`` and ``new`` (both sides of a rename)."""
        ...

    def merges_cleanly(self, head: str, base: str) -> MergeOutcome:
        """Whether ``head`` merges onto ``base`` without a conflict, computed without a checkout
        (``git merge-tree``); ``head`` of the outcome is the merged tree. Raises WorldError when
        git cannot say."""
        ...

    def push_head(
        self, path: str, branch: str, head: str, lease: str | None, *, no_verify: bool = False
    ) -> None:
        """Push commit ``head`` from its validated checkout ``path`` to ``branch`` on origin.
        Refuse if the checkout no longer holds it. With ``lease`` (the head the lane last
        pushed there), a forced push that refuses if origin moved from it; without, a fast
        forward. With ``no_verify=True``, pass ``--no-verify`` after the lane's two-part
        machine verification check so the branch's own pre-push hook never runs on the lane
        host. A refusal's message says ``rejected``."""
        ...

    def push_handoff_inbox(
        self,
        worktree: str,
        request_id: str,
        branch: str,
        head: str,
        payload: dict[str, Any],
        *,
        body_parts: Sequence[str] = (),
    ) -> None:
        """Push ``head`` to ``refs/factory/queue/<branch>`` and the hand-off request JSON
        ``payload`` (with optional ordered ``body_parts``) to ``refs/factory/inbox/<id>``."""
        ...

    def handoff_inbox(self) -> list[dict[str, Any]]:
        """Pending hand-off request payloads published under ``refs/factory/inbox/*`` on origin."""
        ...

    def delete_handoff_inbox(self, request_id: str) -> None:
        """Delete ``refs/factory/inbox/<request_id>`` on origin; absent is already done."""
        ...

    def publish_handoff_status(self, snapshot: dict[str, Any]) -> None:
        """Publish the lane's compact status snapshot to ``refs/factory/handoff/status`` on
        origin so remote machines can inspect the queue and their own cells without SSH."""
        ...

    def handoff_status(self) -> dict[str, Any] | None:
        """Read ``refs/factory/handoff/status`` from origin, or None when none is published."""
        ...

    def publish_handoff_ejection(
        self,
        branch: str,
        head: str,
        payload: dict[str, Any],
        log_text: str,
        slot_path: str | None = None,
    ) -> None:
        """Publish an ejected remote branch's metadata and bounded attempt log to
        ``refs/factory/handoff/ejected/<branch>`` on origin (and its lane commit to
        ``refs/factory/handoff/branches/<branch>`` when ``slot_path`` holds ``head``)."""
        ...

    def fetch_handoff_sync(self, worktree: str, branch: str) -> dict[str, Any] | None:
        """Fetch the lane's copy of ``branch`` (if published) into ``worktree`` and read its
        ejection metadata and attempt log from ``refs/factory/handoff/ejected/<branch>``, or
        None when no hand-off ejection is published on origin."""
        ...

    def delete_handoff_ejection(self, branch: str) -> None:
        """Delete ``refs/factory/handoff/ejected/<branch>`` and
        ``refs/factory/handoff/branches/<branch>`` on origin; absent is already done."""
        ...


def nvmrc_version(spec: str) -> str | None:
    """An ``.nvmrc``'s version numbers (``26``, ``26.13``, ``26.13.0``, without a ``v``), or
    None for an alias (``lts/*``, ``node``) the lane does not resolve."""
    wanted = spec.strip().removeprefix("v")
    return wanted if re.fullmatch(r"\d+(\.\d+){0,2}", wanted) else None


@runtime_checkable
class Clock(Protocol):
    def now(self) -> datetime:
        """The current time, timezone-aware (UTC)."""
        ...


@runtime_checkable
class Machine(Protocol):
    """The machine this process runs on."""

    def id(self) -> str:
        """The machine's own name: COMPUTERNAME on Windows, LocalHostName on macOS."""
        ...

    def alias(self) -> str:
        """The name the machine goes by on GitHub and origin (``claims.machine_alias``): in claim
        comments, its readiness record and ``FACTORY_LANE_HOST``. The repository is public."""
        ...

    def names(self) -> frozenset[str]:
        """Every name this machine answers to: its alias, the aliases it went by before (kept
        beside its alias file) and its own name, which readiness records and
        ``FACTORY_LANE_HOST`` held before aliases. ``lane-host-probe`` moves them to the alias."""
        ...

    def forget_previous_aliases(self) -> None:
        """Stop answering to the aliases this machine went by before (``lane-host-probe``, once
        it has moved them over), so another machine may take one."""
        ...

    def cores(self) -> int: ...

    def memory_gb(self) -> float: ...

    def free_memory_gb(self) -> float: ...

    def runner_jobs(self) -> int:
        """How many GitHub Actions runner jobs run on this machine now (``Runner.Worker``
        processes), such as another repository's merge-queue finals: work outside the lane that a
        host memory reading would count (lushly-dev/afd#4804). 0 where it cannot tell."""
        ...

    def free_disk_gb(self, path: str) -> float: ...

    def is_dir(self, path: str) -> bool:
        """Whether ``path`` is an existing directory (a mounted volume's, for ``host.buildDir``)."""
        ...

    def has_program(self, name: str) -> bool: ...

    def disk_warnings(self) -> list[str]:
        """What botcore's disk hygiene found worth the owner's attention on this machine
        (repositories with too many idle worktrees, Cargo output nothing removes); empty when
        it is not set up here. Shown to the foreman, never a reason to refuse work."""
        ...

    def symlinks(self) -> bool:
        """Whether this user can create symlinks (Windows needs Developer Mode)."""
        ...

    def owner_token_files(self) -> list[str]:
        """Files in ``~/.config/factory-gateway`` that hold, or once held, the gateway owner's
        token (``owner.token`` and its copies ``owner.token.*``), as ``~/...`` names, sorted;
        the directory itself when it cannot be listed. The owner keeps that token in a password
        manager, never on a host (#4169)."""
        ...

    def tool_version(self, tool: str, path: Sequence[str] = ()) -> str | None:
        """The installed version of ``tool`` (node, pnpm, ...), or None when it is missing.
        ``path`` (directories) is searched before ``PATH`` and put first on the ``PATH`` the
        tool runs with, as a lane job step's is: the ``.nvmrc`` Node's bin directory."""
        ...

    def node_bin(self, spec: str) -> str | None:
        """The directory holding the ``node`` a version manager (fnm, nvm, nvm-windows)
        installed for ``spec`` (an ``.nvmrc``: ``26``, ``26.13`` or ``v26.13.0``; the newest
        match), or None when no installed Node matches it."""
        ...


@runtime_checkable
class Plans(Protocol):
    def read(self) -> list[Plan]:
        """Each plan's weekly window. Raises WorldError when the plans cannot be read."""
        ...


@runtime_checkable
class Processes(Protocol):
    def alive(self, pid: int, started_at: float | None = None) -> bool:
        """Whether ``pid`` runs and, when ``started_at`` is given and the platform reports
        process start times, is the same process that started then (not a reused pid)."""
        ...

    def start_time(self, pid: int) -> float | None:
        """The process's start as epoch seconds, or None where the platform cannot say."""
        ...

    def run(
        self,
        args: Sequence[str],
        cwd: str,
        timeout: float | None = None,
        *,
        label: str | None = None,
        path: Sequence[str] = (),
    ) -> Completed:
        """Run an argument list (never a shell string) and wait for it.

        ``label`` says what the run is for (``prequeue:lint``, ``review-evidence``), so a fixture
        world can answer it; the real world ignores it. ``path`` (directories) goes before this
        process's ``PATH``, and the program is found on that ``PATH``, as a job step's ``path``
        is (lushly-dev/afd#4009).
        """
        ...

    def start_job(self, steps: Sequence[dict[str, Any]], cwd: str, log: str, *, label: str) -> str:
        """Start a background job: ``steps`` (``{label, args, timeout?}``) run in order until
        one fails, their output appended to ``log``. A handle to poll."""
        ...

    def poll(self, handle: str) -> Completed | None:
        """The finished job (``stdout`` its log's tail, ``step`` the step that failed, ``failures``
        the failing tests in all it wrote to the log), or None
        while it runs. Raises WorldError for a handle this process did not start."""
        ...

    def kill(self, handle: str) -> None:
        """Kill a job and every process it started, if it is still the one started."""
        ...

    def start_detached(self, args: Sequence[str], cwd: str, log: str) -> int:
        """Start a process that outlives this one (the lane); its pid.

        Windows: DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP. POSIX: a new session.
        """
        ...

    def terminate(self, pid: int, started_at: float | None, *, grace: float = 0.0) -> bool:
        """Kill ``pid`` and its children, only when it is still the process that started at
        ``started_at`` (never a reused pid); whether it did. With ``grace``, ask ``pid`` to end
        first (POSIX: SIGTERM) and kill what is left after that many seconds."""
        ...

    def record_verify_failures(
        self,
        repository: str,
        run_id: str,
        tests: Sequence[str],
        step_failures: Sequence[tuple[str, Sequence[str]]],
        at: str,
    ) -> None:
        """Append bounded failing test names for a lane validation run to ``runs.jsonl``.
        Never raises on write errors: recording is advisory and must not block ejection."""
        ...


@runtime_checkable
class ValidationLockProtocol(Protocol):
    """Host-wide validation lock shared across merge lanes on one machine."""

    def check_available(
        self,
        repository: str,
        pid: int,
        *,
        register_waiter: bool = True,
        lane: str = "botcore-factory",
    ) -> dict[str, Any] | None:
        """None when this lane may take a new hold; otherwise a deterministic blocker summary."""
        ...

    def try_acquire(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        *,
        lane: str = "botcore-factory",
    ) -> dict[str, Any] | None:
        """Acquire ``hold_id``; returns None on success or a deterministic blocker summary."""
        ...

    def set_job(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        job_pid: int | None,
        job_started_at: float | None,
        *,
        lane: str = "botcore-factory",
    ) -> None:
        """Record the spawned validation child's PID and start time on an active hold."""
        ...

    def release(
        self,
        hold_id: str,
        repository: str,
        pid: int,
        *,
        lane: str = "botcore-factory",
    ) -> None:
        """Release ``hold_id`` if owned by this lane; clears ``owner`` when its last hold ends."""
        ...

    def reconcile(
        self,
        repository: str,
        pid: int,
        active_hold_ids: Sequence[str],
        *,
        lane: str = "botcore-factory",
    ) -> None:
        """Drop any holds of this lane not in ``active_hold_ids``."""
        ...

    def withdraw_waiter(
        self,
        repository: str,
        pid: int,
        *,
        lane: str = "botcore-factory",
    ) -> None:
        """Remove this lane from ``waiters`` when it is no longer waiting to start work."""
        ...

    def status(self) -> dict[str, Any]:
        """Pruned snapshot of the shared host validation lock."""
        ...


class Webhook(Protocol):
    """Where the lane posts its events to wake a foreman (``wake``): T3 Code's webhook."""

    def post(self, url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        """POST ``body`` to ``url``; the HTTP status. Raises WorldError when nothing answered,
        with a message that names neither the URL nor a header's value."""
        ...


@dataclass(frozen=True)
class HostCallResult:
    """One AFD CommandResult returned by a Loam OS host call."""

    success: bool
    data: dict[str, Any] = field(default_factory=dict)
    error_code: str | None = None
    error_message: str = ""
    error_suggestion: str = ""
    error_details: dict[str, Any] = field(default_factory=dict)
    retryable: bool = False
    #: The codes of a success's warnings, such as ``run-log``'s ``LOG_EXPIRED``.
    warnings: tuple[str, ...] = ()


@runtime_checkable
class LoamOsHost(Protocol):
    """The Loam OS host over loopback MCP (Loam OS M1 step 11, lushly-dev/afd#2923)."""

    def host_status(self) -> HostCallResult: ...

    def checkpoint_list(self, repository: str) -> HostCallResult: ...

    def checkpoint_create(self, machine: str) -> HostCallResult: ...

    def machine_create(
        self,
        *,
        repository: str,
        branch: str,
        image: str | None = None,
        size: str | None = None,
        ttl_minutes: int | None = None,
        checkpoint: str | None = None,
    ) -> HostCallResult: ...

    def machine_get(self, machine_id: str) -> HostCallResult: ...

    def machine_list(
        self,
        *,
        repository: str | None = None,
        branch: str | None = None,
        state: str | None = None,
    ) -> HostCallResult: ...

    def machine_destroy(
        self, machine_id: str, *, reason: str | None = None, force: bool = False
    ) -> HostCallResult: ...

    def run_start(
        self,
        *,
        machine: str,
        head: str,
        base: str,
        steps: Sequence[dict[str, Any]],
        outputs: Sequence[dict[str, str]] = (),
    ) -> HostCallResult: ...

    def run_get(self, run_id: str) -> HostCallResult: ...

    def run_stop(self, run_id: str, *, reason: str | None = None) -> HostCallResult: ...

    def run_log(
        self,
        run_id: str,
        *,
        step: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> HostCallResult: ...


@runtime_checkable
class Trunk(Protocol):
    """The bare trunk repository on the trunk host: tip reads, bare candidate fold and CAS.

    Present on ``World`` only for repositories that choose trunk landing (``landing = "trunk"``
    or a trunk scenario fixture). Repositories on GitHub's merge queue leave ``World.trunk``
    as ``None``.
    """

    def tip(self, ref: str = "refs/heads/main") -> str:
        """The commit SHA ``ref`` currently points to in the bare trunk repository."""
        ...

    def green(self) -> str | None:
        """The last commit of ``main`` the full suite passed, or None when not yet set."""
        ...

    def set_green(self, commit: str) -> None:
        """Advance ``green`` to ``commit`` after the full suite passed at ``commit``."""
        ...

    def commits_between(self, base: str | None, tip: str) -> list[str]:
        """First-parent commits strictly after ``base`` up to ``tip``, oldest first.

        Returns ``[]`` when ``base == tip``. When ``base`` is None, returns ``[tip]``.
        """
        ...

    def check_merge(self, head: str, base: str, *, worktree: str | None = None) -> MergeOutcome:
        """Read-only check whether ``head`` merges cleanly onto ``base`` without modifying any
        ref in the bare repository."""
        ...

    def changed_files(self, worktree: str, base: str) -> list[str]:
        """Paths changed in ``worktree`` since ``base`` (reading ``base`` from the bare trunk
        even when ``worktree`` has not yet fetched the latest trunk tip)."""
        ...

    def build_candidate(
        self,
        head: str,
        base: str,
        *,
        change: str,
        issues: Sequence[int] = (),
        sessions: Sequence[str] = (),
        worktree: str | None = None,
    ) -> CandidateOutcome:
        """Fold ``head`` into one commit authored by the owner on top of ``base`` using
        ``git merge-tree`` in the bare repository, with no checkout."""
        ...

    def build_revert_candidate(
        self,
        target_commit: str,
        base: str,
        *,
        change: str,
        reverts: str,
        reason: str = "",
    ) -> CandidateOutcome:
        """Build an owner-authored revert commit for ``target_commit`` on top of ``base`` in the
        bare repository, with no checkout."""
        ...

    def compare_and_swap(self, ref: str, new_sha: str, old_sha: str) -> CasOutcome:
        """Atomically move ``ref`` from ``old_sha`` to ``new_sha`` (``git update-ref``).

        Returns ``CasOutcome(landed=False, current=<actual>)`` when ``ref`` moved first.
        """
        ...

    def object_id(self, ref: str, path: str, *, worktree: str | None = None) -> str | None:
        """Read the git object id of ``path`` at commit or tree ``ref`` (no checkout).

        Returns ``None`` when ``path`` does not exist in ``ref``'s tree; raises ``WorldError``
        when ``ref`` itself cannot be read.
        """
        ...

    def list_tree(self, ref: str, *, worktree: str | None = None) -> list[tuple[str, str]]:
        """List ``(path, blob_oid)`` entries in ``ref``'s tree without a checkout."""
        ...

    def prepare_slot(self, slot: str, commit: str) -> str:
        """Check ``commit`` out detached and clean into a lane slot worktree; return its path."""
        ...

    def with_slot(self, slot: str, commit: str) -> AbstractContextManager[str]:
        """Acquire a cross-process lock on ``slot``, check ``commit`` out cleanly, and yield its
        path until the caller finishes reading or running commands inside it."""
        ...


@runtime_checkable
class InstanceInspector(Protocol):
    """Reads live host restricted-instance bindings, T3 Code settings, and thread instance id."""

    def bindings(self) -> tuple[Any, ...]:
        """Current host restricted-instance bindings (fails closed when unreadable)."""
        ...

    def provider_instances(self) -> Any:
        """Current T3 Code ``providerInstances`` mapping (fails closed when unreadable)."""
        ...

    def thread_instance(self, thread: str) -> str | None:
        """Actual ``providerInstanceId`` bound to ``thread``, or None when unverifiable."""
        ...


@dataclass(frozen=True)
class World:
    """Everything outside the plugin's own state, injected into every command."""

    github: GitHub
    git: Git
    clock: Clock
    machine: Machine
    plans: Plans
    processes: Processes
    validation_lock: ValidationLockProtocol | None = None
    webhook: Webhook | None = None
    loam_os: LoamOsHost | None = None
    trunk: Trunk | None = None
    instance_inspector: InstanceInspector | None = None
