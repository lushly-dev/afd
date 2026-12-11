"""The lane host's judgement of a hand-off it takes from its inbox (#4149, #4164, #4166): the
author rule, by the base's trusted-author list, admits the request, drops it (outside work,
or an issue GitHub does not have, once its head is secured), or leaves it waiting on a read
that may pass, listed in ``handoffsWaiting``. Split from ``handoff`` by size."""

from __future__ import annotations

import contextlib
from collections.abc import Callable
from typing import TYPE_CHECKING, Any, cast

from botcore_factory import queue
from botcore_factory.events import answer, emit, is_open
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


def _settle_same_head(  # noqa: PLR0913 - the ingest tick's state, read once per tick
    factory: Factory,
    state: dict[str, Any],
    waiting: dict[str, Any],
    cell: dict[str, Any] | None,
    issues: list[int] | None,
    req_id: str,
    actions: list[str],
    at: str,
    base_trust: Callable[[], Trust | None],
) -> bool:
    """A request for the head already waiting (#4673): a recovery between the sender's ref and
    its request queued the head without the request's issues. Those it adds are judged with
    the entry's: accepted, they join the entry and its cell; refused, the hand-off is refused
    as ingest refuses any, the entry going if the lane has not started it. A failed read, or
    an entry the lane has started, leaves the request for a later tick; whether it was taken."""
    branch, head = str(waiting["branch"]), str(waiting["head"])
    have = _int_issues(waiting.get("issues"))
    added = [n for n in issues or [] if n not in have]
    if added:
        union = [*have, *added]
        refusal = _judge_issues(factory, branch, union, base_trust)
        if refusal is None:
            return False
        if refusal:
            if waiting.get("state") not in ("queued", "held"):
                actions.append(f"kept the refused hand-off {req_id} while {branch} runs")
                return False
            for key in ("queue", "held"):
                state[key] = [e for e in state[key] if e is not waiting]
            if cell is not None and cell.get("state") in ("queued", "held"):
                cell["state"] = "working"
            # A gate-change hold on the attempt now gone waits for no one.
            answer(state, "lane-drop", at, branch=branch)
            actions.append(f"dequeued {branch} at {head}: {refusal}")
            if not _forget_refused_head(factory, state, branch, head, actions):
                return False
            actions.append(f"dropped handoff {req_id}: {refusal}")
        else:
            waiting["issues"] = union
            if cell is not None:
                cell["issues"] = sorted({*_int_issues(cell.get("issues")), *added})
            actions.append(f"added issues {added} to {branch} from hand-off {req_id}")
    _record_ingested_id(state, req_id)
    _drop_inbox_ref(factory, req_id)
    return True


def _int_issues(value: Any) -> list[int]:
    return [n for n in value if type(n) is int] if isinstance(value, list) else []


def _judge_issues(
    factory: Factory, branch: str, issues: list[int], base_trust: Callable[[], Trust | None]
) -> str | None:
    """The author rule's refusal of ``issues`` for ``branch``, ``""`` when it admits them, or
    ``None`` when they cannot be read, or when the base's trusted-author list cannot: judged by
    it, the owner's own work would be refused."""
    if not issues:
        return ""
    trust = base_trust()  # The base's list, not this checkout's (#4164).
    if trust is None:
        return ""
    if trust.problem:
        return None
    try:
        rows = [factory.world.github.get_issue(number) for number in issues]
    except WorldError:
        return None
    try:
        queue._check_outside_work(factory, branch, {"issues": issues}, rows, trust)
    except Refusal as refused:
        return refused.message
    return ""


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
    if not issues:
        return True
    trust = base_trust()  # The base's list, not this checkout's (#4164).
    if trust is None:
        return True
    if trust.problem:
        _note_waiting(state, req, None, trust.problem, at, actions)
        return False
    req_id = str(req["id"])
    branch = str(req["branch"])
    rows = []
    failed: tuple[int, str] | None = None
    for number in issues:
        try:
            rows.append(factory.world.github.get_issue(number))
        except IssueNotFound as gone:
            _drop_for_missing_issue(factory, req, head, number, str(gone), state, at, actions)
            return False
        except WorldError as exc:
            # Read the rest: a missing issue among them drops the request now.
            failed = failed or (number, str(exc) or type(exc).__name__)
    if failed is not None:
        _note_waiting(state, req, failed[0], failed[1], at, actions)
        return False
    try:
        queue._check_outside_work(factory, branch, {"issues": issues}, rows, trust)
    except Refusal as refused:
        # The request goes only once its head is secured (#4673): else it waits for the next tick.
        if _forget_refused_head(factory, state, branch, head, actions):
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
                detail=(
                    f"The lane dropped hand-off {req_id}: {refused.message}. {refused.suggestion}"
                ),
            )
            actions.append(f"dropped handoff {req_id}: {refused.message}")
        return False
    return True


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


def _ticks(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return 0
    return max(parsed, 0)
