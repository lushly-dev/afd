"""The gateway's shared cache of GitHub's repository scans.

``claim-list``, ``gateway-audit`` and ``gateway-wait`` read every open issue or pull request in a
repository (and the most recently closed ones): many GraphQL pages and seconds per call. Through
``CachedGitHub`` callers within ``cache.graphqlSeconds`` of one another share one scan, and
callers that arrive while it runs wait for it instead of starting their own.

Only the scans read through ``cached_issues`` and ``cached_pulls`` are cached; every other read,
and the plain ``issues`` and ``pulls`` that writes rely on (de-duplication, an open pull request
for a branch), goes to GitHub as before, and a plain scan refreshes the cache with what it read.
The gateway never serves its own write's past, whether the write succeeded or not. A write to
one issue or pull request (a label, an assignee, a comment, a claim) marks that number, and the
next cached read re-reads only the marked numbers (``issue`` or ``pull``) into the scan: a burst
of claims or label writes no longer sends every caller behind fresh full scans (#4844). Any other
write drops its repository's scans. Callers that waited behind a scan take what it read even
when the scan outlasted the window, so a slow scan is not repeated once per caller. A write made
outside the gateway shows up when the entry expires.
"""

from __future__ import annotations

import copy
import threading
import time
from collections.abc import Callable
from typing import Any

from botcore_factory.gateway.github import GitHub

#: The port's methods that change GitHub; each drops its repository's cached scans unless
#: ``NUMBERED`` says which numbers it changes.
WRITES = frozenset(
    {
        "set_labels",
        "add_labels",
        "remove_label",
        "set_assignees",
        "add_assignees",
        "add_comment",
        "update_comment",
        "delete_comment",
        "create_issue",
        "set_issue_type",
        "set_issue_state",
        "add_sub_issue",
        "remove_sub_issue",
        "update_ref",
        "delete_ref",
        "write_ref_files",
        "create_pull",
        "update_pull",
        "mark_ready",
        "merge_pull",
        "enable_auto_merge",
        "disable_auto_merge",
        "enqueue_pull",
        "dequeue_pull",
        "create_revert",
        "create_check_run",
        "rerun_workflow",
        "set_variable",
    }
)


#: Writes that change only the issues or pull requests they name (``dequeue_pull`` is not one:
#: it moves the pull requests queued behind), and the scans each can change:
#: a pull request carries labels and its state, an issue everything an issue write sets. The
#: numbers are the positional arguments after the repository, or what the write returns.
NUMBERED: dict[str, tuple[tuple[str, ...], tuple[int, ...] | None]] = {
    "set_labels": (("issues", "pulls"), (0,)),
    "add_labels": (("issues", "pulls"), (0,)),
    "remove_label": (("issues", "pulls"), (0,)),
    "set_assignees": (("issues",), (0,)),
    "add_assignees": (("issues",), (0,)),
    "add_comment": (("issues",), (0,)),
    "set_issue_type": (("issues",), (0,)),
    "set_issue_state": (("issues", "pulls"), (0,)),
    "add_sub_issue": (("issues",), (0, 1)),
    "remove_sub_issue": (("issues",), (0, 1)),
    "create_issue": (("issues",), None),
    "update_pull": (("pulls",), (0,)),
    "mark_ready": (("pulls",), (0,)),
    "enable_auto_merge": (("pulls",), (0,)),
    "disable_auto_merge": (("pulls",), (0,)),
    "enqueue_pull": (("pulls",), (0,)),
    "create_pull": (("pulls",), None),
}

#: Keys only the one-issue read carries; a patched row keeps a scan row's shape.
_ISSUE_ONLY = (
    "closedBy",
    "closedByTruncated",
    "deletedComments",
    "type",
    "parent",
    "subIssues",
    "acceptedAt",
    "editedAt",
)
_ONE = {"issues": "issue", "pulls": "pull"}


class _Entry:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.value: list[dict[str, Any]] | None = None
        #: When the scan that read ``value`` started: its data is at least that old.
        self.at = 0.0
        #: The mark sequence when that scan started: of two scans that started at the same
        #: clock reading, the one that saw more marks is the newer.
        self.at_marks = 0
        #: Bumped by every write to the repository; a scan it overtook is not kept.
        self.generation = 0
        #: Bumped by every scan ``_cached`` finishes, and that scan's failure, if it failed,
        #: so the callers that queued behind it share its outcome instead of each retrying.
        self.round = 0
        self.failure: Exception | None = None
        #: Numbers a write changed since the scan in ``value`` started, each with its mark's
        #: sequence; a mark stays until a scan that started after it is stored.
        self.marked: dict[int, int] = {}
        #: The marks whose re-read ``value`` already holds, so it is not read again; a scan
        #: stored over it holds none of them.
        self.applied: dict[int, int] = {}


class CachedGitHub:
    """A ``GitHub`` port whose repository scans are shared for ``seconds``; 0 turns it off."""

    def __init__(
        self, inner: GitHub, seconds: float, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self.inner = inner
        self.seconds = seconds
        self._clock = clock
        self._entries: dict[tuple[str, str], _Entry] = {}
        self._lock = threading.Lock()
        self._marks = 0

    def __getattr__(self, name: str) -> Any:
        found = getattr(self.inner, name)
        if name not in WRITES or not callable(found):
            return found
        kinds, positions = NUMBERED.get(name, ((), None))

        def write(repo: str, *args: Any, **kwargs: Any) -> Any:
            result: Any = None
            try:
                result = found(repo, *args, **kwargs)
                return result
            finally:
                if positions is not None:
                    numbers = [args[i] for i in positions if i < len(args)]
                else:
                    numbers = [result] if isinstance(result, int) else []
                if kinds and numbers and all(isinstance(n, int) for n in numbers):
                    self._mark(repo, kinds, numbers)
                else:
                    self.forget(repo)

        return write

    # ── scans ─────────────────────────────────────────────────────────────

    def issues(self, repo: str) -> list[dict[str, Any]]:
        return self._fresh("issues", repo)

    def pulls(self, repo: str) -> list[dict[str, Any]]:
        return self._fresh("pulls", repo)

    def cached_issues(self, repo: str) -> list[dict[str, Any]]:
        """Every issue ``issues`` returns, as read at most ``seconds`` ago."""
        return self._cached("issues", repo)

    def cached_pulls(self, repo: str) -> list[dict[str, Any]]:
        """Every pull request ``pulls`` returns, as read at most ``seconds`` ago."""
        return self._cached("pulls", repo)

    def forget(self, repo: str | None = None) -> None:
        """Drop the cached scans of ``repo``, or of every repository."""
        with self._lock:
            for (_kind, cached_repo), entry in self._entries.items():
                if repo is None or cached_repo == repo:
                    entry.generation += 1
                    entry.value = None

    def _mark(self, repo: str, kinds: tuple[str, ...], numbers: list[int]) -> None:
        """Have the next cached read of ``repo``'s ``kinds`` re-read ``numbers`` alone."""
        with self._lock:
            for kind in kinds:
                entry = self._entries.get((kind, repo))
                if entry is None:
                    continue
                for number in numbers:
                    self._marks += 1
                    entry.marked[number] = self._marks

    def refresh(self, repo: str | None = None) -> None:
        """Read ``repo`` (every repository, without one) from GitHub on its next scan, as a
        poll that waited must (``gateway-wait``). Waiters that refresh before one scan starts
        share it; a scan already running when a waiter refreshes may predate what it waits
        for, so it is not kept."""
        self.forget(repo)
        inner = getattr(self.inner, "refresh", None)
        if callable(inner):
            inner()

    def _entry(self, kind: str, repo: str) -> _Entry:
        with self._lock:
            return self._entries.setdefault((kind, repo), _Entry())

    def _read(self, kind: str, repo: str) -> list[dict[str, Any]]:
        scan: Callable[[str], list[dict[str, Any]]] = getattr(self.inner, kind)
        return scan(repo)

    def _fresh(self, kind: str, repo: str) -> list[dict[str, Any]]:
        entry = self._entry(kind, repo)
        with self._lock:
            generation, started, marks = entry.generation, self._clock(), self._marks
        value = self._read(kind, repo)
        self._store(entry, generation, started, value, marks)
        return _copy(value)

    def _cached(self, kind: str, repo: str) -> list[dict[str, Any]]:
        if self.seconds <= 0:
            return self._read(kind, repo)
        entry = self._entry(kind, repo)
        with self._lock:
            arrived = entry.round
        with entry.lock:  # One scan at a time per repository and kind; the rest wait for it.
            with self._lock:
                value, at, generation = entry.value, entry.at, entry.generation
                waited = entry.round != arrived
                failure = entry.failure if waited else None
                started, marks = self._clock(), self._marks
                # Taken with the value: a plain scan stored after this may clear these marks.
                pending = {
                    number: seq
                    for number, seq in entry.marked.items()
                    if entry.applied.get(number) != seq
                }
            # A caller that waited behind a scan that succeeded takes what it read, however
            # long it ran, rather than each scanning again in turn.
            shared = waited and failure is None
            if value is not None and (shared or started - at < self.seconds):
                return _copy(self._patched(kind, repo, entry, value, pending))
            if failure is not None:
                raise failure  # The scan this caller waited for failed; it would again.
            try:
                value = self._read(kind, repo)
            except Exception as exc:
                with self._lock:
                    entry.round, entry.failure = entry.round + 1, exc
                raise
            with self._lock:
                entry.round, entry.failure = entry.round + 1, None
            pending = self._store(entry, generation, started, value, marks)
            return _copy(self._patched(kind, repo, entry, value, pending))

    def _patched(
        self,
        kind: str,
        repo: str,
        entry: _Entry,
        value: list[dict[str, Any]],
        marked: dict[int, int],
    ) -> list[dict[str, Any]]:
        """``value`` with each number in ``marked``, the marks it does not hold, taken under the
        same lock as ``value``, read again on its own. Called holding ``entry.lock``, so one
        caller re-reads them and the rest wait for it. A ``value`` the entry no longer holds is
        patched for this caller alone."""
        if not marked:
            return value
        read_one: Callable[[str, int], dict[str, Any] | None] = getattr(self.inner, _ONE[kind])
        rows = {number: _row(kind, read_one(repo, number)) for number in sorted(marked)}
        by_number = {item["number"]: item for item in value}
        for number, row in rows.items():
            if row is None:
                by_number.pop(number, None)  # Not of this kind, or gone.
            else:
                by_number[number] = row
        patched = [by_number[number] for number in sorted(by_number)]
        with self._lock:
            # A write that dropped the scan, or a plain scan that replaced it, while these were
            # read leaves the entry as it is; this caller still gets its own patched read.
            if entry.value is value:
                entry.value = patched
                entry.applied.update(marked)  # A later write's new mark differs: read again.
        return patched

    def _store(
        self,
        entry: _Entry,
        generation: int,
        started: float,
        value: list[dict[str, Any]],
        marks: int,
    ) -> dict[int, int]:
        """Keep ``value`` when nothing newer is held, and return the marks made since its scan
        started, which it does not hold, whether or not it was kept."""
        with self._lock:
            since = {n: seq for n, seq in entry.marked.items() if seq > marks}
            # A write that landed while the scan ran makes the scan older than the write, and a
            # scan that started before the one stored is older than it. A number marked before
            # the scan started is in what it read; one marked since is read again.
            if entry.generation == generation and (started, marks) >= (entry.at, entry.at_marks):
                entry.value, entry.at, entry.at_marks = value, started, marks
                entry.marked, entry.applied = dict(since), {}
            return since


def _row(kind: str, item: dict[str, Any] | None) -> dict[str, Any] | None:
    if item is None or kind != "issues":
        return item
    return {key: found for key, found in item.items() if key not in _ISSUE_ONLY}


def _copy(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A copy each caller may change: the commands add keys to what they read."""
    return copy.deepcopy(items)
