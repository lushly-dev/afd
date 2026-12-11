"""``lane-prioritize``: move one branch to the front of the lane's queue.

The lane validates queued branches in queue order and merges them serially
(``lane``, ``lane_merge``), so the front is where a branch waits least. The foreman (or the
owner) moves one there when a decision needs it validated next, without dropping anyone else.

Where it goes (``lane_base.priority_index``): ahead of every branch still waiting its turn, and
behind every branch ahead of it that is under way: validating, validated, merging, in GitHub's
merge queue, or queued again with its pull request open (a repair, or a rerun after the base
moved, which the lane's own rules already sent to the front). Nothing under way moves, is
stopped or loses its slot, and no validated branch waits behind it to merge.

A branch held ``queue-full`` (or with no reason) never exceeds ``lane.queueMax``:

- with room in the queue, it is admitted now, at that place, and recorded ``queued`` as the
  lane's own admission is;
- with the queue full, it goes to the head of the held list, marked ``prioritized``, so the
  lane's ``queue_held`` admits it first when room opens and puts it at that place rather than
  at the back, also in the step whose merge freed the room, before that step starts a
  validation. It is then the next branch validated without any other branch being held back.

A branch held for the owner (``gate-change``, ``measure-change``, an experience review) is
refused: the owner's decision releases it, not its order. Every move is recorded
(``prioritized``: who, the branch, from and to positions, the reason).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from botcore_factory import dials, records
from botcore_factory.claims import format_time
from botcore_factory.lane_base import AT_THE_FRONT, priority_index, under_way
from botcore_factory.runtime import Factory, Refusal, call, fix_input

COMMAND = "lane-prioritize"
#: Hold reasons a priority may move: the queue being full, or none recorded.
MOVABLE_HOLDS = (None, "queue-full")


def prioritize(
    factory: Factory,
    branch: str,
    reason: str,
    by: str,
    guard: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Move ``branch`` to the front of the queue (or of the held list) and record it.

    Positions are 1-based, in ``fromList`` and ``toList`` (``queue`` or ``held``)."""
    if not reason.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "reason is empty",
            "Say why this branch goes first, e.g. the decision it serves",
            recovery=fix_input("reason"),
        )
    with factory.store.update(f"{COMMAND} {branch}") as state:
        if guard is not None:
            guard(state)
        queue, held = state["queue"], state["held"]
        entry = next((e for e in queue if e.get("branch") == branch), None)
        if entry is not None:
            moved = _in_queue(queue, entry, branch)
        else:
            entry = next((e for e in held if e.get("branch") == branch), None)
            if entry is None:
                raise Refusal(
                    "NOT_FOUND",
                    f"{branch} is neither queued nor held in the lane",
                    "lane-status lists the queue and the held branches; check the branch name, "
                    "or enqueue it first with lane-enqueue",
                    recovery=call("lane-status"),
                )
            moved = _from_held(factory, state, entry, branch)
        now = format_time(factory.world.clock.now())
        factory.store.append_record(
            records.make(
                "prioritized",
                now,
                state["lane"].get("runId"),
                branch=branch,
                by=by,
                reason=reason.strip(),
                **moved,
            )
        )
    return {"prioritized": True, "branch": branch, "by": by, **moved}


def _in_queue(queue: list[dict[str, Any]], entry: dict[str, Any], branch: str) -> dict[str, Any]:
    state = entry.get("state", "queued")  # As the lane reads an entry a fixture wrote.
    if state in AT_THE_FRONT:
        raise Refusal(
            "ENTRY_MERGING",
            f"{branch} is already {state} as PR {entry.get('pr')}: nothing goes ahead of it",
            "Nothing to do: the lane merges it next. lane-status shows its progress",
            recovery=call("lane-status"),
            state=state,
        )
    if under_way(entry):
        raise Refusal(
            "ENTRY_UNDER_WAY",
            f"{branch} is already under way ({state}"
            f"{', its pull request open' if entry.get('pr') else ''}): the lane's own rules "
            "placed it, and moving it would change the order of branches under way",
            "Nothing to do: it keeps its slot priority and merges once validated and current on "
            "main. lane-status shows its progress",
            recovery=call("lane-status"),
            state=state,
        )
    start = queue.index(entry)
    index = priority_index(queue, entry)
    if index >= start:
        raise Refusal(
            "ALREADY_AT_FRONT",
            f"{branch} is already at the front of the queue (position {start + 1}): only "
            "branches under way are ahead of it",
            "Nothing to do: it is the next branch validated when a slot frees. lane-status "
            "shows the queue",
            recovery=call("lane-status"),
            position=start + 1,
        )
    queue.remove(entry)
    queue.insert(index, entry)
    return {"from": start + 1, "to": index + 1, "toList": "queue", "fromList": "queue"}


def _from_held(
    factory: Factory, state: dict[str, Any], entry: dict[str, Any], branch: str
) -> dict[str, Any]:
    queue, held = state["queue"], state["held"]
    hold = entry.get("holdReason")
    if hold not in MOVABLE_HOLDS:
        raise Refusal(
            "HELD_FOR_OWNER",
            f"{branch} is held for the owner ({hold}), not for room in the queue",
            "The owner's decision releases it (measure-approve, or experience-accept for a UI "
            "review), not its order: lane-status shows its holdReason; prioritize it after that",
            recovery=call("lane-status"),
            holdReason=hold,
        )
    start = held.index(entry)
    if len(queue) < dials.value(state["dials"], "lane.queueMax"):
        held.remove(entry)
        entry.pop("holdReason", None)
        entry.pop("prioritized", None)
        entry["state"] = "queued"
        index = priority_index(queue)
        queue.insert(index, entry)
        cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
        if cell is not None:
            cell["state"] = "queued"
        at = format_time(factory.world.clock.now())
        if factory.trunk_mode and entry.get("change"):
            factory.changes.set_state(str(entry["change"]), "queued", at=at)
        factory.store.append_record(
            records.make(
                "queued",
                at,
                state["lane"].get("runId"),
                branch=branch,
                attempt=entry.get("attempt", 1),
            )
        )
        return {"from": start + 1, "to": index + 1, "toList": "queue", "fromList": "held"}
    if start == 0 and entry.get("prioritized"):
        raise Refusal(
            "ALREADY_AT_FRONT",
            f"{branch} is already first among the held branches and the queue is full: the "
            "lane admits it first when room opens",
            "Nothing to do: lane-status shows the queue and the held branches",
            recovery=call("lane-status"),
            position=1,
        )
    held.remove(entry)
    entry["prioritized"] = True
    held.insert(0, entry)
    return {"from": start + 1, "to": 1, "toList": "held", "fromList": "held"}
