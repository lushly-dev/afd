"""The lane host's judgement of a hand-off it takes from its inbox (#4149, #4164, #4166): the
author rule, by the base's trusted-author list, admits the request, drops it (outside work,
or an issue GitHub does not have, once its head is secured), or leaves it waiting on a read
that may pass, listed in ``handoffsWaiting``. Split from ``handoff`` by size."""

from __future__ import annotations

import contextlib
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast

from botcore_factory import queue
from botcore_factory.adapter import matches
from botcore_factory.events import answer, emit, is_open
from botcore_factory.gateway.secrets import ref_is_well_formed
from botcore_factory.runtime import Factory, Refusal
from botcore_factory.world import IssueNotFound, WorldError

if TYPE_CHECKING:
    from botcore_factory.labels import Trust

#: Bounded history of already-ingested inbox request ids to guarantee idempotency on delete retry.
MAX_INGESTED_IDS = 200
#: Lane ticks a hand-off may wait on an issue read that might pass before the lane raises one
#: ``handoff-waiting`` event for it (a tick is about 5 s, so about a minute). Never one per tick.
HANDOFF_WAIT_EVENT_TICKS = 12
#: The longest failure text kept for a waiting hand-off.
MAX_WAIT_REASON_CHARS = 300


def _drop_inbox_ref(factory: Factory, req_id: str) -> None:
    if req_id:
        with contextlib.suppress(WorldError):
            factory.world.git.delete_handoff_inbox(req_id)


def _record_ingested_id(state: dict[str, Any], req_id: str) -> None:
    seen = state["lane"].setdefault("ingestedHandoffs", [])
    if req_id not in seen:
        seen.append(req_id)
        if len(seen) > MAX_INGESTED_IDS:
            del seen[:-MAX_INGESTED_IDS]


def _waiting_map(state: dict[str, Any]) -> dict[str, dict[str, Any]]:
    waiting = state["lane"].get("handoffsWaiting")
    if not isinstance(waiting, dict):
        waiting = state["lane"]["handoffsWaiting"] = {}
    return cast("dict[str, dict[str, Any]]", waiting)


def waiting_branches(state: dict[str, Any]) -> set[str]:
    """Branches with a hand-off waiting on a failed read: their queued entries wait too."""
    waiting = state["lane"].get("handoffsWaiting")
    if not isinstance(waiting, dict):
        return set()
    return {
        str(row["branch"])
        for row in waiting.values()
        if isinstance(row, dict) and isinstance(row.get("branch"), str)
    }


def _forget_waiting(state: dict[str, Any], req_id: str, at: str, by: str) -> None:
    """Clear a request's wait, and close the ``handoff-waiting`` event it raised, if any."""
    entry = _waiting_map(state).pop(req_id, None)
    if not isinstance(entry, dict) or not entry.get("event"):
        return
    for event in state["events"]:
        if event.get("id") == entry["event"] and is_open(event):
            event["open"] = False
            event["resolution"] = {"by": by, "at": at}


def _note_waiting(
    state: dict[str, Any],
    req: dict[str, Any],
    issue: int | None,
    reason: str,
    at: str,
    actions: list[str],
) -> None:
    """Record that ``req`` stays in the inbox because reading ``issue`` (``None``: the base's
    trusted-author list) failed this tick, and raise one ``handoff-waiting`` event once it has
    waited ``HANDOFF_WAIT_EVENT_TICKS`` ticks."""
    what = f"#{issue}" if issue is not None else "the base's trusted-author list"
    req_id = str(req["id"])
    branch = str(req["branch"])
    machine = str(req.get("machine") or "remote")
    reason = reason[:MAX_WAIT_REASON_CHARS]
    waiting = _waiting_map(state)
    entry = waiting.get(req_id)
    if not isinstance(entry, dict):
        entry = {"id": req_id, "branch": branch, "machine": machine, "since": at, "ticks": 0}
        waiting[req_id] = entry
        actions.append(f"handoff {req_id} waits on reading {what}: {reason}")
    entry.update(issue=issue, reason=reason, lastAt=at, ticks=_ticks(entry.get("ticks")) + 1)
    if entry["ticks"] >= HANDOFF_WAIT_EVENT_TICKS and not entry.get("event"):
        event = emit(
            state,
            at,
            "handoff-waiting",
            branch=branch,
            machine=machine,
            reason="issue-read-failed" if issue is not None else "base-read-failed",
            detail=(
                f"The lane has not taken in hand-off {req_id} of {branch}: reading "
                f"{'issue ' if issue is not None else ''}{what} "
                f"has failed on {entry['ticks']} ticks since {entry['since']} "
                f"({reason}). It stays in the inbox and is taken in once the read passes; "
                + (
                    "check that the factory gateway is reachable from the lane host"
                    if issue is not None
                    else "check that the lane host can fetch origin's default branch, and that "
                    "the trusted-author list there is valid"
                )
            ),
        )
        entry["event"] = event["id"]
        actions.append(f"handoff {req_id} still waits on reading {what}")


@dataclass(frozen=True, slots=True)
class _Admitted:
    """Issues passed the author rule (or there is no rule or no issues)."""


@dataclass(frozen=True, slots=True)
class _Wait:
    """A transient read failure (``issue`` is ``None`` when the base's list failed)."""

    issue: int | None
    reason: str


@dataclass(frozen=True, slots=True)
class _MissingIssue:
    """An issue does not exist on GitHub (``IssueNotFound``): no later read will pass."""

    number: int
    why: str


@dataclass(frozen=True, slots=True)
class _Refused:
    """The author rule refused the issues as unaccepted outside work."""

    refusal: Refusal


_Judgement = _Admitted | _Wait | _MissingIssue | _Refused


def _dequeue_same_head(
    state: dict[str, Any],
    waiting: dict[str, Any],
    cell: dict[str, Any] | None,
    req_id: str,
    why: str,
    at: str,
    actions: list[str],
) -> bool:
    """Remove a queued or held entry whose same-head request failed judgement; returns ``False``
    when the lane has already started it, leaving the request for a later tick."""
    branch, head = str(waiting["branch"]), str(waiting["head"])
    if waiting.get("state") not in ("queued", "held"):
        _forget_waiting(state, req_id, at, "refused")
        actions.append(f"kept the refused hand-off {req_id} while {branch} runs")
        return False
    for key in ("queue", "held"):
        state[key] = [e for e in state[key] if e is not waiting]
    if cell is not None and cell.get("state") in ("queued", "held"):
        cell["state"] = "working"
    # A gate-change hold on the attempt now gone waits for no one.
    answer(state, "lane-drop", at, branch=branch)
    actions.append(f"dequeued {branch} at {head}: {why}")
    return True


def _settle_same_head(  # noqa: PLR0913 - the ingest tick's state, read once per tick
    factory: Factory,
    state: dict[str, Any],
    waiting: dict[str, Any],
    cell: dict[str, Any] | None,
    issues: list[int] | None,
    req: dict[str, Any],
    actions: list[str],
    at: str,
    base_trust: Callable[[], Trust | None],
) -> bool:
    """A request for the head already waiting (#4673): a recovery between the sender's ref and
    its request queued the head without the request's issues. Those it adds are judged with
    the entry's: accepted, they join the entry and its cell; refused or closing a missing
    issue, the hand-off is dropped as ingest drops any, the entry going if the lane has not
    started it. A failed read (recorded as waiting, #4865), or an entry the lane has started,
    leaves the request for a later tick; returns whether the request was taken in."""
    req_id = str(req["id"])
    branch, head = str(waiting["branch"]), str(waiting["head"])
    have = _int_issues(waiting.get("issues"))
    added = [n for n in issues or [] if n not in have]
    if added:
        union = [*have, *added]
        verdict = _judge_issues(factory, branch, union, base_trust)
        if isinstance(verdict, _Wait):
            _note_waiting(state, req, verdict.issue, verdict.reason, at, actions)
            return False
        if isinstance(verdict, _MissingIssue):
            if _dequeue_same_head(
                state, waiting, cell, req_id, f"issue #{verdict.number} not found", at, actions
            ):
                _drop_for_missing_issue(
                    factory, req, head, verdict.number, verdict.why, state, at, actions
                )
            return False
        if isinstance(verdict, _Refused):
            if _dequeue_same_head(
                state, waiting, cell, req_id, verdict.refusal.message, at, actions
            ):
                _drop_for_refusal(factory, req, head, verdict.refusal, state, at, actions)
            return False
        waiting["issues"] = union
        if cell is not None:
            cell["issues"] = sorted({*_int_issues(cell.get("issues")), *added})
        actions.append(f"added issues {added} to {branch} from hand-off {req_id}")
    if waiting.get("bodyText") is None and isinstance(req.get("body"), str):
        waiting["bodyText"] = req["body"]
        if cell is not None:
            cell["bodyText"] = req["body"]
        raw_parts = req.get("bodyParts")
        if isinstance(raw_parts, list) and raw_parts and all(isinstance(p, str) for p in raw_parts):
            waiting["bodyParts"] = list(raw_parts)
            if cell is not None:
                cell["bodyParts"] = list(raw_parts)
        raw_part_files = req.get("partFiles")
        if (
            isinstance(raw_part_files, list)
            and raw_part_files
            and all(isinstance(p, str) for p in raw_part_files)
        ):
            waiting["partFiles"] = list(raw_part_files)
            if cell is not None:
                cell["partFiles"] = list(raw_part_files)
    _record_ingested_id(state, req_id)
    _drop_inbox_ref(factory, req_id)
    _forget_waiting(state, req_id, at, "lane-handoff")
    return True


def _int_issues(value: Any) -> list[int]:
    return [n for n in value if type(n) is int] if isinstance(value, list) else []


def _judge_issues(
    factory: Factory, branch: str, issues: list[int], base_trust: Callable[[], Trust | None]
) -> _Judgement:
    """Judge ``issues`` for ``branch`` by the base's trusted-author list (#4164, #4166, #4865).

    Returns ``_Admitted`` when admitted, ``_Wait`` when the base's list or an issue read failed
    in a way that may pass, ``_MissingIssue`` when an issue does not exist on GitHub (reading
    the rest after a transient error so a missing issue drops the request now), or ``_Refused``
    when the author rule refuses them as unaccepted outside work."""
    if not issues:
        return _Admitted()
    trust = base_trust()  # The base's list, not this checkout's (#4164).
    if trust is None:
        return _Admitted()
    if trust.problem:
        return _Wait(None, trust.problem)
    rows = []
    failed: tuple[int, str] | None = None
    for number in issues:
        try:
            rows.append(factory.world.github.get_issue(number))
        except IssueNotFound as gone:
            return _MissingIssue(number, str(gone))
        except WorldError as exc:
            # Read the rest: a missing issue among them drops the request now.
            failed = failed or (number, str(exc) or type(exc).__name__)
    if failed is not None:
        return _Wait(failed[0], failed[1])
    try:
        queue._check_outside_work(factory, branch, {"issues": issues}, rows, trust)
    except Refusal as refused:
        return _Refused(refused)
    return _Admitted()


def _admits_its_issues(
    factory: Factory,
    req: dict[str, Any],
    head: str,
    issues: list[int],
    state: dict[str, Any],
    at: str,
    actions: list[str],
    base_trust: Callable[[], Trust | None],
) -> bool:
    """Judge a request's issues by the author rule again, on the lane host, with its own list:
    the sending machine's check ran on that machine's tree (#4149). A read that failed in a way
    that may pass leaves the request in the inbox, recorded as waiting, for the next tick; an
    issue that does not exist, or outside work the owner has not accepted, drops it (#4166), once
    its head is secured. A list that cannot be read or used trusts no one, so it judges nothing:
    the request waits, as a failed read's does, rather than lose the owner's own work (#4813)."""
    verdict = _judge_issues(factory, str(req["branch"]), issues, base_trust)
    if isinstance(verdict, _Admitted):
        return True
    if isinstance(verdict, _Wait):
        _note_waiting(state, req, verdict.issue, verdict.reason, at, actions)
        return False
    if isinstance(verdict, _MissingIssue):
        _drop_for_missing_issue(factory, req, head, verdict.number, verdict.why, state, at, actions)
        return False
    _drop_for_refusal(factory, req, head, verdict.refusal, state, at, actions)
    return False


def _drop_for_refusal(
    factory: Factory,
    req: dict[str, Any],
    head: str,
    refused: Refusal,
    state: dict[str, Any],
    at: str,
    actions: list[str],
) -> None:
    """Drop a request whose issues the author rule refused, once its head is secured (#4673)."""
    req_id = str(req["id"])
    branch = str(req["branch"])
    if not _forget_refused_head(factory, state, branch, head, actions):
        _forget_waiting(state, req_id, at, "refused")
        return
    _record_ingested_id(state, req_id)
    _drop_inbox_ref(factory, req_id)
    _forget_waiting(state, req_id, at, "dropped")
    # The sender learns why, as for a missing issue: a silent drop looks lost.
    emit(
        state,
        at,
        "handoff-dropped",
        branch=branch,
        machine=str(req.get("machine") or "remote"),
        reason="not-dispatchable",
        detail=f"The lane dropped hand-off {req_id}: {refused.message}. {refused.suggestion}",
    )
    actions.append(f"dropped handoff {req_id}: {refused.message}")


def _forget_refused_head(
    factory: Factory,
    state: dict[str, Any],
    branch: str,
    head: str,
    actions: list[str],
) -> bool:
    """Leave no trace of a refused head that lane-host recovery could queue (#4343), and say
    whether the request may go. The sender pushed it to the branch's queue ref before its
    request: with nothing of the branch waiting, the ref is deleted (only while it still names
    ``head``). With an older entry waiting on that ref, the request stays on origin, where a
    recovery reads its issues, until that entry has gone and the ref can be deleted."""
    if any(e.get("branch") == branch for e in [*state["queue"], *state["held"]]):
        actions.append(f"kept the refused hand-off for {branch} while an older entry waits")
        return False
    try:
        factory.world.git.delete_queue_ref(branch, head)
    except WorldError as exc:
        actions.append(f"kept the refused hand-off for {branch} until its queue ref goes: {exc}")
        return False
    return True


def _drop_for_missing_issue(
    factory: Factory,
    req: dict[str, Any],
    head: str,
    number: int,
    why: str,
    state: dict[str, Any],
    at: str,
    actions: list[str],
) -> None:
    """Drop a request that closes an issue GitHub does not have (never filed, or deleted): no
    later read will pass, so it would wait for good. The event tells the sending machine. As
    for a refusal, it goes only once its head is secured, else it waits for the next tick."""
    req_id = str(req["id"])
    branch = str(req["branch"])
    if not _forget_refused_head(factory, state, branch, head, actions):
        _forget_waiting(state, req_id, at, "refused")
        return
    _record_ingested_id(state, req_id)
    _drop_inbox_ref(factory, req_id)
    _forget_waiting(state, req_id, at, "dropped")
    emit(
        state,
        at,
        "handoff-dropped",
        branch=branch,
        machine=str(req.get("machine") or "remote"),
        reason="issue-not-found",
        detail=(
            f"The lane dropped hand-off {req_id} of {branch}: issue #{number} does not exist "
            f"or was deleted ({why}). Take #{number} out of the hand-off's issues (or its "
            "Closes line), then call lane-handoff again"
        ),
    )
    actions.append(f"dropped handoff {req_id}: issue #{number} not found")


def _validate_inbox_issues(req: dict[str, Any]) -> tuple[bool, list[int] | None]:
    """Validate untrusted inbox ``issues`` before deduplication so non-hashable elements never
    raise TypeError. Returns ``None`` when ``issues`` is omitted or null so callers can distinguish
    an omitted field (preserve prior issues) from an explicit empty list ``[]`` (clear)."""
    if "issues" not in req or req["issues"] is None:
        return True, None
    raw = req["issues"]
    if not isinstance(raw, list):
        return False, None
    seen: set[int] = set()
    cleaned: list[int] = []
    for item in raw:
        if not isinstance(item, int) or isinstance(item, bool) or item < 1:
            return False, None
        if item not in seen:
            seen.add(item)
            cleaned.append(item)
    if len(cleaned) > queue.MAX_SESSION_ISSUES:
        return False, None
    return True, cleaned


def _inbox_rejection_reason(
    factory: Factory, state: dict[str, Any], req: dict[str, Any]
) -> tuple[str | None, list[int] | None]:
    """Check request eligibility against current state BEFORE superseding any older inbox entry."""
    branch = str(req["branch"])
    is_session = req.get("session") is True
    cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
    if is_session:
        if req.get("gatewayRoute") not in ("session", "owner"):
            return f"unauthenticated session route {req.get('gatewayRoute')!r}", None
        if (
            branch == factory.config.base_branch
            or not ref_is_well_formed(f"refs/heads/{branch}")
            or matches(branch, factory.config.ignore_branches)
        ):
            return f"disallowed session branch {branch}", None
        if cell is not None and not cell.get("session"):
            return f"{branch} belongs to a fleet cell", None
        issues_ok, req_issues = _validate_inbox_issues(req)
        if not issues_ok:
            return f"malformed issues on {branch}", None
        return None, req_issues
    if cell is None or cell.get("session"):
        return f"no cell for {branch}", None
    return None, None


def _ticks(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return 0
    return max(parsed, 0)
