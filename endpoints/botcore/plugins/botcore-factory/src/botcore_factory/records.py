"""The lane's measurement records: the facts every number of the proposal's "Measurement" is
computed from.

The plugin writes them, never an agent, to ``records.jsonl`` beside the lane state: append-only,
one fact per line, never rewritten. ``lane-report`` and the improvement loop read them through
``attempts`` and ``merges``; nothing reads the state or the change log for a number.

Every record has ``schema``, ``kind``, ``at`` (UTC), ``runId`` (the lane run, or null) and the
fields its kind requires below. Facts about one attempt share ``branch`` and ``attempt`` (1 for a
branch's first enqueue, counting up with each re-enqueue), so a reader folds them into one row.

======================  ==================================================  =====================
kind                    required fields                                     written by
======================  ==================================================  =====================
``cell-registered``     branch, issues, plan, route, profile; optional      cell-register
                        relatedBecause (why a package of issues shares
                        the cell)
``enqueued``            branch, attempt, head, issues, plan, route,         lane-enqueue
                        profile, state (queued | held), firstEnqueuedAt;
                        optional testChanges (from the adapter's
                        test_changes report, advisory at enqueue)
``queued``              branch, attempt (a held attempt joins the queue)    the lane loop
``held``                branch, attempt, holdReason (the lane held an       the lane loop
                        attempt for a person, e.g. ``gate-change``);
                        optional detail, testChanges (authoritative report
                        run from the base's clean checkout)
``provenance-rerecorded`` branch, attempt, base, names, paths: the lane   the lane loop
                        resolved generated-file conflicts (provenance
                        records, generated tables, etc.) with the
                        adapter's ``regenerate`` commands instead of
                        ejecting (lushly-dev/afd#1472, #3084)
``validation-started``  branch, attempt, head, base, slot; optional         the lane loop
                        regenerated (the ``regenerate`` entries that wrote
                        a merge's conflicting generated files again),
                        carryFrom and moved (a rerun that carries steps
                        from the full pass of that head, and how many
                        files differ from it, lushly-dev/afd#4789)
``validated``           branch, attempt, outcome (passed | failed), head,   the lane loop
                        base, tree, command, minutes: the lane's own record
                        of a validation, for every repository; optional
                        checksRun, testsRun (when the adapter reports
                        them), flaky (the suites that passed only on
                        their single retry, from the validate command's
                        ``botcore-factory-flaky:`` lines), logPath,
                        peakMemoryGb (solo validation host memory drop, GiB;
                        in machine mode, the machine's ``memory.peak``,
                        which counts the page cache), peakAnonGb and
                        oomKills (machine mode: the most memory the kernel
                        cannot give back, GB, sampled so a lower bound,
                        and the kernel's kills at the machine's limit),
                        availableMemoryGb (host free memory when solo validation
                        started, GiB; in machine mode too), memoryLimitGb
                        and hostMemoryDropGb (machine mode: the machine's
                        memory limit, and how far host free memory fell
                        while it ran alone, lushly-dev/afd#4716),
                        testChanges (authoritative,
                        run from the base's clean checkout on the folded
                        commit, lushly-dev/afd#1387)
``rerun``               branch, attempt, reason (main-moved | restart |     the lane loop
                        slot-needed | disk-full | memory); optional detail (why
                        main's move needs a new validation); with memory,
                        the machine's peakMemoryGb, peakAnonGb and oomKills
``base-advanced``       branch, attempt, previous, base: main moved under   the lane loop
                        a validated branch and nothing it changed can touch
                        what was validated; optional head; with reason
                        ``rerun-limit`` it may touch it, but the attempt
                        reached ``lane.maxBaseReruns`` and the PR's
                        required check stands in (detail: why it would
                        have been validated again; checkBase when the PR
                        was already pushed: its check ran onto a base no
                        older than that)
``ejected``             branch, attempt, cause (conflict | entry-invalid |  the lane loop
                        final-failed | push-failed | pr-failed | ci-failed
                        | merge-failed | coverage-failed | pr-closed |
                        review-unverified | node-missing | body-invalid;
                        a pull request that left a merge queue unmerged
                        is ci-failed when the required check failed on
                        the queue's commit and merge-failed otherwise);
                        optional head, logPath, counted (false: not the
                        branch's own failure, so it does not count
                        toward cells.maxEjections), excuse (why not),
                        failures and failureCount (every failing test
                        the job's log names, lushly-dev/afd#1607),
                        testChanges
``ejection-excused``    branch, attempt, cause, reason: the foreman found   ejection-excuse
                        the latest ejection was not the branch's fault
``slot-released``       branch, attempt, slot, path: a validated branch     the lane loop
                        gave its slot to the front of the queue and keeps
                        its validation in the checkout moved to path
``merged``              branch, attempt, pr; optional checksRun,            the lane loop
                        withoutCheck, headMoved with mergedHead (it
                        merged at a head the lane did not validate;
                        withoutCheck is then true), mergedPast (branches
                        ahead of it in the queue when it moved into the
                        merge step, lushly-dev/afd#4817), advanced (merged
                        after a base-advanced, without a new validation),
                        checkStoodIn (after a rerun-limit advance, with
                        checkBase, the base at the push, which its check
                        ran onto or past, and base), mergeQueue (true:
                        it merged through GitHub's merge queue) with
                        queueMinutes (how long it waited there),
                        testChanges
``dropped``             branch, reason                                      lane-drop
``prioritized``         branch, by (the foreman's session, or ``owner``),   lane-prioritize
                        reason, from, to (1-based positions), fromList,
                        toList (``queue`` or ``held``: a held branch is
                        admitted, or goes first among the held)
``parked``              branch, question; optional issues, leaseUntil       cell-park
``reverted``            pr, revertPr, reason                                lane-revert
``coverage``            main, outcome (passed | failed), minutes;           the lane loop
                        optional logPath, after (the PRs since the last)
``run-started``         host                                                lane-start, lane-run
``run-stopped``         reason (stopped | forced | died)                    the lane, lane-stop
``wake``                consumer, events (a lane-wait that returned some)   lane-wait
``queue-attribution``   branch, attempt, pr, group, outcome (named | none):  the lane loop
                        the adapter's ``attribution`` hook on a failed
                        merge-queue final (``lane_attribution.py``);
                        optional culprit, evidence, matched, dequeued,
                        detail (why no one was named)
======================  ==================================================  =====================

Optional on any record: ``holdReason`` (``queue-full``; time held for the owner is told apart
by ``owner``), ``position``, ``detail``. A writer may add fields; a reader ignores what it does
not know. A new kind or a new required field raises ``SCHEMA`` by one.
"""

from __future__ import annotations

from typing import Any

SCHEMA = 8
REQUIRED: dict[str, tuple[str, ...]] = {
    "cell-registered": ("branch", "issues", "plan", "route", "profile"),
    "enqueued": (
        "branch",
        "attempt",
        "head",
        "issues",
        "plan",
        "route",
        "profile",
        "state",
        "firstEnqueuedAt",
    ),
    "queued": ("branch", "attempt"),
    "held": ("branch", "attempt", "holdReason"),
    "provenance-rerecorded": ("branch", "attempt", "base", "names", "paths"),
    "validation-started": ("branch", "attempt", "head", "base", "slot"),
    "validated": (
        "branch",
        "attempt",
        "outcome",
        "head",
        "base",
        "tree",
        "command",
        "minutes",
    ),
    "rerun": ("branch", "attempt", "reason"),
    "base-advanced": ("branch", "attempt", "previous", "base"),
    "ejected": ("branch", "attempt", "cause"),
    "ejection-excused": ("branch", "attempt", "cause", "reason"),
    "slot-released": ("branch", "attempt", "slot", "path"),
    "merged": ("branch", "attempt", "pr"),
    "dropped": ("branch", "reason"),
    "prioritized": ("branch", "by", "reason", "from", "to", "fromList", "toList"),
    "parked": ("branch", "question"),
    "reverted": ("pr", "revertPr", "reason"),
    "coverage": ("main", "outcome", "minutes"),
    "run-started": ("host",),
    "run-stopped": ("reason",),
    "wake": ("consumer", "events"),
    "queue-attribution": ("branch", "attempt", "pr", "group", "outcome"),
}
#: Why the lane ejects a branch (the proposal's list).
EJECT_CAUSES = (
    "conflict",
    "check-failed",
    "slow-check-failed",
    "entry-invalid",
    "final-failed",
    "push-failed",
    "pr-failed",
    "ci-failed",
    "merge-failed",
    "coverage-failed",
    "pr-closed",
    "review-unverified",
    "node-missing",
    "body-invalid",
)
#: Ejection causes that mean a check failed; a repair after one may not edit a gate.
FAILING_CHECK_CAUSES = frozenset(
    {
        "check-failed",
        "slow-check-failed",
        "entry-invalid",
        "final-failed",
        "ci-failed",
        "coverage-failed",
    }
)
#: Kinds an attempt row counts, as the field it counts them in.
_COUNTS = {
    "rerun": "reruns",
    "base-advanced": "advances",
    "provenance-rerecorded": "provenanceRerecorded",
}
#: When each kind happened, as the field an attempt row carries it in.
_TIMES = {
    "enqueued": "enqueuedAt",
    "queued": "queuedAt",
    "held": "heldAt",
    "validation-started": "validationStartedAt",
    "validated": "validatedAt",
    "ejected": "ejectedAt",
    "merged": "mergedAt",
}


class RecordError(ValueError):
    """A record that does not follow the schema; nothing is written."""


def make(kind: str, at: str, run_id: str | None, **fields: Any) -> dict[str, Any]:
    """A record of ``kind``, checked against the schema."""
    if kind not in REQUIRED:
        raise RecordError(f"Unknown record kind {kind!r}")
    missing = [name for name in REQUIRED[kind] if fields.get(name) is None]
    if missing:
        raise RecordError(f"A {kind} record needs {', '.join(missing)}")
    return {"schema": SCHEMA, "kind": kind, "at": at, "runId": run_id, **fields}


def for_branch(records: list[dict[str, Any]], branch: str) -> list[dict[str, Any]]:
    return [record for record in records if record.get("branch") == branch]


def next_attempt(records: list[dict[str, Any]], branch: str) -> int:
    attempts = [r["attempt"] for r in for_branch(records, branch) if r.get("kind") == "enqueued"]
    return max(attempts, default=0) + 1


def first_enqueued(records: list[dict[str, Any]], branch: str) -> str | None:
    """When the branch was first enqueued: queue wait counts from here, across repairs."""
    times = [r["at"] for r in for_branch(records, branch) if r.get("kind") == "enqueued"]
    return min(times) if times else None


def last_ejection(records: list[dict[str, Any]], branch: str) -> dict[str, Any] | None:
    ejections = [r for r in for_branch(records, branch) if r.get("kind") == "ejected"]
    return ejections[-1] if ejections else None


def flaky_reruns(record: dict[str, Any]) -> int:
    """The suites a ``validated`` record names as passing only on their single retry."""
    flaky = record.get("flaky")
    return len(flaky) if isinstance(flaky, list) else 0


def attempts(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per attempt: its times, outcome and cause, plan, route, profile and checks.

    ``state`` is the furthest the attempt got (``held``, ``queued``, ``validating``,
    ``validated``); ``outcome`` is ``merged``, ``ejected`` or ``dropped`` once it ended.
    """
    rows: dict[tuple[str, int], dict[str, Any]] = {}
    last: dict[str, tuple[str, int]] = {}
    for record in records:
        kind, branch = record.get("kind"), record.get("branch")
        if kind == "dropped" and isinstance(branch, str) and branch in last:
            row = rows[last[branch]]
            row.setdefault("outcome", "dropped")
            row["droppedAt"] = record["at"]
            continue
        attempt = record.get("attempt")
        if not isinstance(branch, str) or not isinstance(attempt, int):
            continue
        if kind in _COUNTS and (branch, attempt) in rows:
            row = rows[(branch, attempt)]
            row[_COUNTS[kind]] = row.get(_COUNTS[kind], 0) + 1
            continue
        if kind not in _TIMES:
            continue
        key = (branch, attempt)
        last[branch] = key
        row = rows.setdefault(key, {"branch": branch, "attempt": attempt})
        row[_TIMES[kind]] = record["at"]
        _fold(row, kind, record)
    return list(rows.values())


def _fold(row: dict[str, Any], kind: str, record: dict[str, Any]) -> None:
    if kind == "enqueued":
        for name in ("head", "issues", "plan", "route", "profile", "firstEnqueuedAt", "runId"):
            row[name] = record.get(name)
        row["state"] = record["state"]
        if record["state"] == "held":
            row["heldAt"] = record["at"]
            row["holdReason"] = record.get("holdReason")
        if record.get("testChanges") is not None:
            row["testChanges"] = record["testChanges"]
    elif kind == "queued":
        row["state"] = "queued"
        row.pop("holdReason", None)
    elif kind == "held":
        row["state"] = "held"
        row["holdReason"] = record["holdReason"]
        if record.get("testChanges") is not None:
            row["testChanges"] = record["testChanges"]
    elif kind == "validation-started":
        row["state"] = "validating"
    elif kind == "validated":
        row["state"] = "validated"
        for name in (
            "checksRun",
            "testsRun",
            "minutes",
            "logPath",
            "tree",
            "base",
        ):
            if name in record:
                row[name] = record[name]
        # The latest validation's flakes alone: a clean one after a flaky one has none.
        row.pop("flaky", None)
        if record.get("flaky"):
            row["flaky"] = record["flaky"]
        if record.get("testChanges") is not None:
            row["testChanges"] = record["testChanges"]
        row["validation"] = record["outcome"]
    elif kind in ("ejected", "merged"):
        row["outcome"] = kind
        if record.get("testChanges") is not None:
            row["testChanges"] = record["testChanges"]
        if kind == "ejected":
            row["cause"] = record["cause"]
            row["logPath"] = record.get("logPath", row.get("logPath"))
        else:
            row["pr"] = record["pr"]
            row["withoutCheck"] = bool(record.get("withoutCheck"))
            row["advanced"] = bool(record.get("advanced"))
            row["checkStoodIn"] = bool(record.get("checkStoodIn"))
    row.setdefault("state", None)


def test_changes_for(
    records: list[dict[str, Any]], branch: str, attempt: int | None = None
) -> dict[str, Any] | None:
    """The latest test-change report attached to ``branch`` (or its specific ``attempt``)."""
    rows = [
        row
        for row in attempts(records)
        if row["branch"] == branch
        and (attempt is None or row["attempt"] == attempt)
        and "testChanges" in row
    ]
    return rows[-1]["testChanges"] if rows else None


def merges(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The attempts that merged, each with what Measurement computes per merge."""
    return [row for row in attempts(records) if row.get("outcome") == "merged"]
