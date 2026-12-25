"""What every phase of a lane step uses: records, events, ejection, the lane's own trouble, the
base branch's head, and where a branch that must be validated again goes in the queue.

A failure ejects a branch only when the branch must change to get past it: a conflict, a
validation that failed, a real check failure, a push refused after the lease, a head that changed
under a merge, a PR GitHub refuses, that was closed or that left a merge queue unmerged.
Anything else that failed outside (the
network, GitHub, a registry, a timeout) is the lane's trouble: it pauses and ejects nothing. Of
the ejections, only the branch's own failures count toward ``cells.maxEjections``: a conflict
with a moved main and the push, PR and merge plumbing (``EXCUSED_CAUSES``) do not, nor one the
foreman excused (``ejection-excuse``).
"""

from __future__ import annotations

import contextlib
import os
import re
from typing import Any

from botcore.failures import failing_tests

from botcore_factory import capacity, dials, records
from botcore_factory.claims import format_time, parse_time
from botcore_factory.events import emit
from botcore_factory.runtime import Factory
from botcore_factory.world import GatewayError, WorldError, nvmrc_version

FIRST_LINES = 10
#: The lane slot the base's own checks run from (the review verifier, the test-change report and
#: the body check), checked out at the base being merged onto.
REVIEW_SLOT = "review"
#: At most this many failing tests go into an ejection event's lines, and at most
#: ``FAILURES_KEPT`` into its record (``failureCount`` keeps the total), so a broken shared helper
#: does not write one huge record line.
FAILURES_SHOWN = 50
FAILURES_KEPT = 5000
_FAILURE = re.compile(r"(FAIL|Error|ERR!|error|✗|×|failed|Failed)")
#: ``pnpm -r``'s prefix on a package's output: its directory, then the script (``packages/x
#: test: ``).
_PREFIX = r"^(?:\S*/\S* [\w:.-]+: )?"
#: A runner's own mark that one test failed: the line a reader looks for first.
_FAILED_MARK = re.compile(_PREFIX + r"\s*(?:[✖✗×]|FAIL\b|not ok\b|FAILED\b)|\bAssertionError\b")
#: Other failure marks, read after the summary: an exception line, pytest's ``E`` lines.
_ERROR_MARK = re.compile(_PREFIX + r"\s*(?:\S*Error\b[^:]*:|E\s{2,})")
#: ``pnpm verify``'s summary row for a suite that failed: ``  FAIL  612s  hosted-fixtures``.
_SUMMARY_FAIL = re.compile(r"^\s*FAIL\s+\d+s\s+\S")
#: A runner's mark that a test passed. Its name may say "failed" ("a failed restart remains a
#: failure"), so it is never taken for the failure (lushly-dev/afd#1373).
_PASSED_MARK = re.compile(_PREFIX + r"\s*(?:[✔✓√]|ok\b|PASS\b|pass\b|PASSED\b)")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
NON_FAST_FORWARD = re.compile(
    r"rejected|non-fast-forward|stale info|fetch first|NOT_FAST_FORWARD|HEAD_MOVED|"
    r"COMMIT_AUTHOR_NOT_OWNER|PROTECTED_REF|REF_NOT_ALLOWED",
    re.I,
)
HEAD_MISMATCH = re.compile(
    r"head branch was modified|head commit|match-head|expected head|HEAD_MOVED", re.I
)
PR_REFUSED = re.compile(
    r"No commits between|Validation Failed|\b422\b|NO_BRANCH|CLOSING_KEYWORD_IN_BODY|"
    r"SECRET_IN_BODY|BODY_TOO_LARGE|NOT_GATEWAY_PR|CLAIM_LOST",
    re.I,
)
NOT_MERGEABLE = re.compile(r"not mergeable|merge conflict|NOT_MERGEABLE", re.I)
BAD_REVISION = re.compile(
    r"unknown revision|not a valid object|couldn't find remote ref|bad object|invalid reference",
    re.I,
)
INFRASTRUCTURE = re.compile(
    r"timed? ?out|timeout|could not resolve|connection|network|unreachable|temporar|"
    r"HTTP 5\d\d|\b50[0234]\b|TLS|SSL|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|unable to access|"
    r"rate limit|socket",
    re.I,
)
#: The state of a queue entry whose pull request GitHub was asked to merge and has not merged
#: yet: it waits in GitHub's merge queue (``lane_merge``).
MERGE_QUEUED = "merge-queued"
#: The states of an entry whose pull request is open: it stays ahead of every other entry.
AT_THE_FRONT = ("merging", MERGE_QUEUED)
#: The fields a validation adds to a queue entry; cleared when it must be validated again.
VALIDATION_FIELDS = (
    "run",
    "slot",
    "base",
    "startedAt",
    "validatedHead",
    "tree",
    "path",
    "changed",
    "checkSince",
    "mainMoved",
    "baseSeen",
    "units",
    "advanced",
    "validatedBase",
    "checkStandsIn",
    "checkBase",
    "mergeQueue",
    "testChanges",
    "isUi",
    "screenPairs",
    "screensError",
    "screensHead",
    "flaky",
    "verifyRunId",
    "baselineFreeMemoryGb",
    "minFreeMemoryGb",
    "validationConcurrent",
    "machineHostSample",
    "machineRun",
    "carryFrom",
    "carryRun",
    "recordCheck",
    "lastMachinePollAt",
    "machineHoldSince",
    "machineLogHoldSince",
    "machineDestroyHoldSince",
)


#: Ejections that are not the branch's own failure, and so never count toward
#: ``cells.maxEjections``: main moved under it, or pushing, opening or merging its PR failed on
#: GitHub's side of the plumbing. Each still ejects, so the cell repairs and enqueues again.
EXCUSED_CAUSES = {
    "conflict": "main moved under it",
    "push-failed": "the push was refused",
    "pr-failed": "GitHub refused the pull request",
    "merge-failed": "GitHub refused the merge",  # Or let it go from a merge queue.
}


def counted_ejections(cell: dict[str, Any]) -> int:
    """The ejections that count toward ``cells.maxEjections``: all but the excused ones."""
    return max(0, int(cell.get("ejections", 0)) - int(cell.get("excused", 0)))


def count_ejection(cell: dict[str, Any], attempt: int, cause: str, at: str) -> None:
    """Count one ejection on the cell; one whose cause is excused is counted as excused."""
    excuse = EXCUSED_CAUSES.get(cause)
    cell["ejections"] = int(cell.get("ejections", 0)) + 1
    cell.setdefault("excused", 0)
    if excuse:
        cell["excused"] += 1
    cell["lastEjection"] = {"attempt": attempt, "cause": cause, "at": at, "excused": excuse}


def ejection_detail(cell: dict[str, Any], limit: int) -> str:
    return (
        f"{counted_ejections(cell)} ejections count ({cell.get('excused', 0)} of "
        f"{cell.get('ejections', 0)} excused); cells.maxEjections is {limit}"
    )


class LaneTrouble(Exception):
    """The lane's own trouble: pause, eject nothing."""


class NodeUnavailable(LaneTrouble):
    """The Node a checkout's ``.nvmrc`` names is not installed, or ``.nvmrc`` is an alias. As
    the lane's trouble it pauses the lane (main's own ``.nvmrc``); ``for_branch`` says it to a
    branch whose own change to ``.nvmrc`` it is, which is ejected as ``node-missing``."""

    def __init__(self, spec: str, cwd: str) -> None:
        self.spec = spec
        self.alias = nvmrc_version(spec) is None
        if self.alias:
            message = (
                f".nvmrc in {cwd} names {spec!r}, an alias the lane does not resolve: pin a "
                "version number there (such as 26), then lane-resume"
            )
        else:
            message = (
                f"Node {spec}, which .nvmrc in {cwd} names, is not installed on this machine: "
                f"install it (`fnm install {spec}` or `nvm install {spec}`), then lane-resume"
            )
        super().__init__(message)

    def for_branch(self) -> str:
        """NODE_MISSING for the cell: what to change, or who installs the Node."""
        if self.alias:
            return (
                f"NODE_MISSING: the branch's .nvmrc names {self.spec!r}, an alias the lane does "
                "not resolve: pin a version number, or keep the base's .nvmrc"
            )
        return (
            f"NODE_MISSING: the branch's .nvmrc names Node {self.spec}, which the lane host has "
            f"not installed: keep the base's .nvmrc, or have the owner install it on the lane "
            f"host (`fnm install {self.spec}` or `nvm install {self.spec}`) before enqueueing "
            "again"
        )


def queue_ref_moved(exc: WorldError) -> bool:
    """Whether ``delete_queue_ref`` refused only because a newer head already replaced the ref."""
    if isinstance(exc, GatewayError):
        return exc.code == "HEAD_MOVED"
    text = str(exc)
    return bool(HEAD_MISMATCH.search(text)) or (
        "Queue ref for " in text and " changed; expected " in text
    )


def first_lines(text: str) -> list[str]:
    """The lines a reader needs first, most telling first, else the last ones.

    In order: the first test a runner marked failed (``✖``, ``FAIL``, ``not ok``, an
    ``AssertionError``), ``pnpm verify``'s summary rows that name the failed suites, the runner's
    other failed tests, exception lines (``Error:``, pytest's ``E``), then any other line that
    mentions a failure. A line a runner marked passed is never one of them, whatever its test is
    called.
    """
    lines = [_ANSI.sub("", line).rstrip() for line in text.splitlines() if line.strip()]
    lines = [line for line in lines if line.strip()]
    candidates = [
        line
        for line in lines
        if not _PASSED_MARK.match(line) or _FAILED_MARK.search(line) or _ERROR_MARK.match(line)
    ]
    summary = [line for line in candidates if _SUMMARY_FAIL.match(line)]
    marked = [line for line in candidates if _FAILED_MARK.search(line) and line not in summary]
    errors = [
        line
        for line in candidates
        if _ERROR_MARK.search(line) and line not in summary and line not in marked
    ]
    taken = {*summary, *marked, *errors}
    loose = [line for line in candidates if _FAILURE.search(line) and line not in taken]
    ordered = [*marked[:1], *summary, *marked[1:], *errors, *loose]
    return (ordered or lines[-FIRST_LINES:])[:FIRST_LINES]


def failure_lines(text: str, tests: list[str] | None = None) -> tuple[list[str], list[str]]:
    """An ejection's lines (``first_lines``, then each failing test under a count) and the
    failing tests themselves: ``tests`` when the world read them from the whole log (``text`` is
    its tail), else those in ``text`` (lushly-dev/afd#1607)."""
    lines = first_lines(text)
    tests = failing_tests(text) if tests is None else list(tests)
    if not tests:
        return lines, tests
    shown = tests[:FAILURES_SHOWN]
    more = len(tests) - len(shown)
    return [
        *lines,
        f"{len(tests)} failing test{'s' if len(tests) != 1 else ''}:",
        *(f"  {test}" for test in shown),
        *([f"  … and {more} more: the ejected record's failures"] if more else []),
    ], tests


def log_path(branch: str, attempt: int, kind: str = "") -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", branch).strip("-")
    return f"attempts/{safe}-{attempt}{'-' + kind if kind else ''}.log"


def open_index(queue: list[dict[str, Any]], exclude: dict[str, Any] | None = None) -> int:
    """Where a branch may join at the front: after any branch already merging, never ahead."""
    index = 0
    for entry in queue:
        if entry is exclude:
            continue
        if entry.get("state") not in AT_THE_FRONT:
            break
        index += 1
    return index


def under_way(entry: dict[str, Any]) -> bool:
    """Whether a queue entry is past waiting its turn: validating, validated, merging or in
    GitHub's merge queue, or queued again with its pull request open (a repair, or a rerun
    after the base moved, which ``requeue`` and ``_admit`` already sent to the front)."""
    return entry.get("state", "queued") != "queued" or bool(entry.get("pr"))


def priority_index(queue: list[dict[str, Any]], entry: dict[str, Any] | None = None) -> int:
    """Where ``lane-prioritize`` puts a branch: ahead of every branch still waiting its turn,
    behind every branch ahead of it that is under way (``open_index`` and then some), so no
    validation is disturbed and no validated branch waits behind it to merge. An ``entry``
    already in the queue only moves forward, so it never passes a branch behind it; the caller
    refuses an entry that is itself under way (``lane-prioritize``'s ``ENTRY_UNDER_WAY``), since
    the lane's own rules placed it."""
    position = next((i for i, item in enumerate(queue) if item is entry), len(queue))
    ahead = queue[:position]
    index = open_index(ahead)
    for i, item in enumerate(ahead):
        if under_way(item):
            index = max(index, i + 1)
    return index


class StepBase:
    """One step over the lane's state, under the state lock."""

    def __init__(self, factory: Factory, state: dict[str, Any]) -> None:
        self.factory = factory
        self.world = factory.world
        self.config = factory.config
        self.state = state
        self.lane = state["lane"]
        self.now = factory.world.clock.now()
        self.at = format_time(self.now)
        self.actions: list[str] = []
        self._base: str | None = None
        self._slots_ceiling: int | None = None
        self._blocked_on_host_lock: dict[str, Any] | None = None
        self._cleaned_slots: set[str] = set()
        for entry in [*state["queue"], *state["held"]]:  # Entries a fixture or recovery wrote.
            entry.setdefault("attempt", 1)
            entry.setdefault("state", "queued" if entry in state["queue"] else "held")
            entry.setdefault("issues", (self.cell(entry["branch"]) or {}).get("issues", []))

    def node_bin(self, cwd: str) -> str | None:
        """The bin directory of the Node the checkout's ``.nvmrc`` names; None without one.
        That Node missing raises ``NodeUnavailable``: never validate on another one."""
        spec = (self.world.git.read_file(cwd, ".nvmrc") or "").strip()
        if not spec:
            return None
        found = self.world.machine.node_bin(spec) if nvmrc_version(spec) else None
        if found is None:
            raise NodeUnavailable(spec, cwd)
        return found

    def base_node_path(self, checkout: str, doing: str) -> list[str]:
        """The ``PATH`` head for a command the lane runs itself in a clean checkout of the base:
        the bin directory of the Node its ``.nvmrc`` names, as a job step gets, never the lane
        process's own ``PATH`` (lushly-dev/afd#4009). Empty without an ``.nvmrc``. That Node
        missing is the lane's ``NODE_MISSING`` trouble: the base's pin, so no branch is to
        blame."""
        try:
            node = self.node_bin(checkout)
        except NodeUnavailable as unavailable:
            raise LaneTrouble(f"NODE_MISSING: {doing} needs {unavailable}") from unavailable
        return [node] if node else []

    def record(self, kind: str, **fields: Any) -> None:
        self.factory.store.append_record(
            records.make(kind, self.at, self.lane.get("runId"), **fields)
        )

    def event(self, kind: str, **fields: Any) -> dict[str, Any]:
        self.actions.append(f"event {kind} {fields.get('branch', '')}".rstrip())
        return emit(self.state, self.at, kind, **fields)

    def flaky_event(self, entry: dict[str, Any], flaky: list[str], log_path: str | None) -> None:
        """Wake the foreman: a suite that passed only on its single retry while validating
        ``entry`` may flake on the next branch too (lushly-dev/afd#2997, #3313). The slot and the
        machine paths both send it."""
        self.event(
            "flaky",
            branch=entry["branch"],
            steps=flaky,
            detail=(
                f"Validating {entry['validatedHead']}: {', '.join(flaky)} passed only "
                + ("on their single retries" if len(flaky) > 1 else "on its single retry")
            ),
            logPath=log_path,
        )

    def dial(self, key: str) -> Any:
        return dials.value(self.state["dials"], key)

    def effective_slots(self) -> int:
        """Effective validation slot cap: ``min(lane.slots, this host's suggestedSlots)``
        (lushly-dev/afd#3595), cached once a step."""
        configured = max(1, int(self.dial("lane.slots")))
        if configured <= 1:
            return 1
        if self._slots_ceiling is None:
            self._slots_ceiling = capacity.local_host_ceiling(self.factory, self.state)
        return max(1, min(configured, self._slots_ceiling))

    def cell(self, branch: str) -> dict[str, Any] | None:
        return next((c for c in self.state["cells"] if c.get("branch") == branch), None)

    def minutes(self, since: str | None) -> float:
        if not since:
            return 0.0
        return round((self.now - parse_time(since)).total_seconds() / 60, 1)

    def absolute(self, relative: str) -> str:
        return str(self.factory.store.root / relative)

    def base_head(self, fresh: bool = False) -> str:
        """The base branch's head on origin, fetched once a step (again when ``fresh``)."""
        if self._base is None or fresh:
            try:
                self._base = self.world.git.fetch_base(self.config.base_branch)
            except WorldError as exc:
                raise LaneTrouble(f"Fetching origin failed: {exc}") from exc
        return self._base

    def current_run(self) -> dict[str, Any] | None:
        run_id = self.lane.get("runId")
        return next((run for run in self.state["runs"] if run.get("id") == run_id), None)

    def host_lock_pid(self) -> int:
        """The lane daemon's PID recorded in state, falling back to this process."""
        pid = self.lane.get("pid")
        return int(pid) if isinstance(pid, int) and not isinstance(pid, bool) else os.getpid()

    def release_host_hold(self, hold_id: str) -> None:
        lock = self.world.validation_lock
        if lock is not None:
            lock.release(hold_id, self.world.github.repository(), self.host_lock_pid())

    def requeue(
        self,
        entry: dict[str, Any],
        reason: str,
        *,
        front: bool = True,
        detail: str | None = None,
        measures: dict[str, float | int] | None = None,
    ) -> None:
        """Validate it again: its validation was lost, or the base moved since it started.

        It keeps its open PR and goes to the front, behind any branch already merging.
        With ``front=False`` it keeps its position while giving up a reserved slot.
        ``measures`` (a machine's ``peakMemoryGb``, ``peakAnonGb`` and ``oomKills``) go on the
        ``rerun`` record, so a held memory stop's demand reaches the records (#4524).
        """
        was_validating = entry.get("state") == "validating"
        slot = entry.get("slot")
        if was_validating and entry.get("machineRun") and self.world.loam_os is not None:
            with contextlib.suppress(WorldError):
                self.world.loam_os.run_stop(str(entry["machineRun"]), reason=f"rerun:{reason}")
        elif entry.get("run") and not str(entry["run"]).startswith("loam-os:"):
            with contextlib.suppress(WorldError):
                self.world.processes.kill(entry["run"])
        if was_validating and slot:
            with contextlib.suppress(WorldError):
                self.release_host_hold(f"slot:{slot}")
        # Keep the warm machine ONLY across slot-held main-moved reruns; any other requeue
        # frees the slot without guaranteed immediate reuse, so destroy its machine (#2923).
        if reason != "main-moved":
            from botcore_factory.lane_machine import destroy_machine

            destroy_machine(self.world, entry, reason=reason, force=True)
        self.record(
            "rerun",
            branch=entry["branch"],
            attempt=entry["attempt"],
            reason=reason,
            detail=detail,
            **(measures or {}),
        )
        for key in VALIDATION_FIELDS:
            entry.pop(key, None)
        entry["state"] = "queued"
        if front:
            queue = self.state["queue"]
            queue.remove(entry)
            queue.insert(open_index(queue), entry)
        self.actions.append(f"rerun {entry['branch']} ({reason})")

    def _delete_queue_ref_if_unchanged(self, branch: str, head: str) -> None:
        """Delete ``refs/factory/queue/<branch>`` only while it still names ``head``; if a newer
        head already moved the ref (a held hand-off or a re-enqueue whose old stop could not be
        confirmed), keep the newer ref and continue without pausing the lane."""
        try:
            self.world.git.delete_queue_ref(branch, head)
        except WorldError as exc:
            if not queue_ref_moved(exc):
                raise

    def eject(
        self,
        entry: dict[str, Any],
        cause: str,
        text: str,
        log: str | None = None,
        failures: tuple[str, ...] | None = None,
        *,
        machine_run: str | None = None,
        diagnostic: str | None = None,
        unit: str | None = None,
    ) -> None:
        self._delete_queue_ref_if_unchanged(entry["branch"], entry["head"])
        was_validating = entry.get("state") == "validating"
        slot = entry.get("slot")
        run_ref = machine_run or entry.get("machineRun")
        if entry.get("machineId") and self.world.loam_os is not None:
            from botcore_factory.lane_machine import destroy_machine

            destroy_machine(self.world, entry, reason=f"ejected:{cause}", force=True)
        elif entry.get("run") and not str(entry["run"]).startswith("loam-os:"):
            with contextlib.suppress(WorldError):  # Already gone.
                self.world.processes.kill(entry["run"])
        if was_validating and slot:
            with contextlib.suppress(WorldError):
                self.release_host_hold(f"slot:{slot}")
        self.state["queue"].remove(entry)
        lines, tests = failure_lines(text, list(failures) if failures is not None else None)
        lines = lines or [cause]
        branch = entry["branch"]
        excuse = EXCUSED_CAUSES.get(cause)
        self.record(
            "ejected",
            branch=branch,
            attempt=entry["attempt"],
            cause=cause,
            head=entry.get("head"),
            logPath=log,
            detail=lines[0],
            counted=excuse is None,
            **({"unit": unit} if unit else {}),
            **({"excuse": excuse} if excuse else {}),
            **({"machineRun": run_ref} if run_ref else {}),
            **({"failures": tests[:FAILURES_KEPT], "failureCount": len(tests)} if tests else {}),
            **(
                {"testChanges": entry["testChanges"]}
                if entry.get("testChanges") is not None
                else {}
            ),
        )
        cell = self.cell(branch)
        change_id = entry.get("change")
        if change_id:
            self.factory.changes.record_ejection(
                str(change_id),
                attempt=entry["attempt"],
                cause=cause,
                detail=lines[0],
                at=self.at,
                log=log,
                excused=excuse,
                unit=unit,
            )
        ev_machine = (cell or {}).get("machine") or entry.get("machine")
        self.event(
            "ejected",
            change=change_id,
            branch=branch,
            machine=ev_machine,
            reason=cause,
            unit=unit,
            detail=lines[0],
            lines=lines,
            logPath=log,
            excused=excuse,
            **({"machineRun": run_ref} if run_ref else {}),
        )
        if cell is not None:
            from botcore_factory.cells import holding_seats  # cells imports this module.

            full = len(holding_seats(self.state)) >= self.dial("cells.max")
            cell["state"] = "ejected"
            count_ejection(cell, entry["attempt"], cause, self.at)
            if cause in records.FAILING_CHECK_CAUSES:
                # Kept until the cell is forgotten: a later ejection for another cause (a
                # conflict, an unverified review) must not start its repair's gate check over.
                cell["checkFailed"] = {
                    "head": entry.get("head"),
                    "cause": cause,
                    "attempt": entry["attempt"],
                }
            if not cell.get("session"):
                limit = self.dial("cells.maxEjections")
                if excuse is None and counted_ejections(cell) >= limit:
                    self.event(
                        "ejection-limit",
                        change=change_id,
                        branch=branch,
                        machine=ev_machine,
                        detail=ejection_detail(cell, limit),
                    )
                    # It waits on the owner now, and frees its seat (lushly-dev/afd#1593).
                    if full and len(holding_seats(self.state)) < self.dial("cells.max"):
                        self.event(
                            "queue-room", detail=f"A seat is free: {branch} waits on the owner"
                        )
            from botcore_factory import handoff  # handoff imports this module.

            handoff.publish_remote_ejection(
                self.factory,
                entry,
                cell,
                cause=cause,
                detail=lines[0],
                log_rel=log,
                at=self.at,
                fallback_text=text,
                diagnostic=diagnostic,
            )
        self.actions.append(f"ejected {branch} ({cause})")

    def trouble(self, detail: str) -> None:
        self.lane["paused"] = True
        self.lane["pauseReason"] = detail
        self.lane.pop("waitingOnHostLock", None)
        needs = "sign-in" if re.search(r"auth|sign.?in|401|credential", detail, re.I) else None
        self.event("lane-error", detail=detail, needsOwner=needs)
