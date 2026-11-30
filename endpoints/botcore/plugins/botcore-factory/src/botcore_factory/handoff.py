"""Phase 3 remote handoff: cells on machines other than the lane host.

Four commands are served on both ``factory`` and ``factory-cell``:
- ``lane-handoff-status``: reads the lane's queue, active cell count, and this machine's cells.
- ``lane-handoff``: runs pre-queue checks on a non-lane host and hands the branch to the lane.
- ``lane-handoff-watch``: delivers open events for this machine's cells.
- ``lane-handoff-sync``: fetches the lane's copy of the branch and resolves its ejection log.

Across separate physical machines with no shared state directory, the lane host publishes a
public-safe status snapshot (machine aliases only; never raw hostnames, local paths, thread IDs,
secrets, or free-form diagnostics) to ``refs/factory/handoff/status``, and remote cells push
handoff requests to ``refs/factory/inbox/<branch>`` on ``origin``, which ``Step.run`` ingests.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import time
from collections.abc import Callable
from pathlib import PurePosixPath
from typing import Any

from botcore_factory import queue, records
from botcore_factory.cells import seated
from botcore_factory.claims import format_time
from botcore_factory.events import POLL_SECONDS, answer, is_open, open_events, view
from botcore_factory.lane_base import MERGE_QUEUED
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input, paginate
from botcore_factory.status import _cell_view
from botcore_factory.world import LANE_HOST_VARIABLE, WorldError

#: Poll interval (seconds) when watching ``refs/factory/handoff/status`` on ``origin``.
REMOTE_POLL_SECONDS = 5.0

#: Event types eligible for publication to ``refs/factory/handoff/status`` (remote cells only).
PUBLIC_EVENT_TYPES = frozenset({"ejected", "ejection-limit", "merged", "gate-change-held"})

#: Strict allowlist of event fields published to ``origin`` (never detail, lines, or suspects).
PUBLIC_EVENT_FIELDS = (
    "id",
    "type",
    "branch",
    "machine",
    "reason",
    "logPath",
    "at",
    "open",
    "needsOwner",
    "excused",
)

#: Header prepended when ``lane-handoff-sync`` materializes a short excerpt instead of a full log.
EXCERPT_HEADER = "# Excerpt materialized by lane-handoff-sync (not the full lane log)"


def _safe_attempts_log(log_path: str | None) -> PurePosixPath | None:
    """Validate a relative ``attempts/<name>.log`` path so remote events never escape it."""
    if not log_path or "\x00" in log_path or ":" in log_path:
        return None
    posix = PurePosixPath(log_path.replace("\\", "/"))
    if posix.is_absolute() or ".." in posix.parts:
        return None
    if len(posix.parts) < 2 or posix.parts[0] != "attempts":
        return None
    return posix


def _has_local_lane_state(state: dict[str, Any]) -> bool:
    return bool(
        state.get("queue")
        or state.get("held")
        or state.get("cells")
        or (state.get("lane") or {}).get("runId")
    )


def _public_machine(machine: str | None, my_names: frozenset[str], my_alias: str) -> str | None:
    """Never publish this machine's raw hostname to origin: map local names to its public alias."""
    if not machine:
        return None
    return my_alias if machine in my_names else machine


def _event_machine(event: dict[str, Any], cells_list: list[dict[str, Any]]) -> str | None:
    machine = event.get("machine")
    if isinstance(machine, str) and machine:
        return machine
    branch = event.get("branch")
    if not branch:
        return None
    cell = next(
        (c for c in cells_list if isinstance(c, dict) and c.get("branch") == branch),
        None,
    )
    resolved = cell.get("machine") if cell else None
    return resolved if isinstance(resolved, str) and resolved else None


def public_status_snapshot(factory: Factory, state: dict[str, Any]) -> dict[str, Any]:
    """Build the public-safe handoff snapshot published to ``refs/factory/handoff/status``.

    Only remote-cell events (never ``lane-error`` or local-machine events) are included, and only
    allowlisted metadata fields (never ``detail``, ``lines``, or ``suspects``) leave the host.
    """
    my_names = factory.world.machine.names()
    my_alias = factory.world.machine.alias()
    cells_list = state.get("cells", [])
    queue_rows = [
        {key: entry[key] for key in ("branch", "head", "state", "attempt", "pr") if key in entry}
        for entry in state.get("queue", [])
    ]
    held_rows = [
        {key: entry[key] for key in ("branch", "head", "holdReason", "attempt") if key in entry}
        for entry in state.get("held", [])
    ]
    cell_rows = [
        {
            "branch": cell.get("branch"),
            "issues": list(cell.get("issues", [])),
            "state": cell.get("state"),
            "machine": _public_machine(cell.get("machine"), my_names, my_alias),
            "ejections": int(cell.get("ejections", 0)),
            **({"title": cell["title"]} if cell.get("title") else {}),
            **({"bodyFile": cell["bodyFile"]} if cell.get("bodyFile") else {}),
            **(
                {"checkFailed": dict(cell["checkFailed"])}
                if isinstance(cell.get("checkFailed"), dict)
                else {}
            ),
            **(
                {"gateAllowed": {"head": cell["gateAllowed"]["head"]}}
                if isinstance(cell.get("gateAllowed"), dict) and cell["gateAllowed"].get("head")
                else {}
            ),
        }
        for cell in cells_list
        if cell.get("state") != "parked"
    ]
    event_rows: list[dict[str, Any]] = []
    for event in open_events(state):
        if event.get("type") not in PUBLIC_EVENT_TYPES:
            continue
        machine = _event_machine(event, cells_list)
        if not machine or machine in my_names:
            continue
        safe_row: dict[str, Any] = {}
        for key in PUBLIC_EVENT_FIELDS:
            if key not in event or event[key] is None:
                continue
            if key == "logPath":
                safe_log = _safe_attempts_log(str(event[key]))
                if safe_log is not None:
                    safe_row["logPath"] = str(safe_log)
            else:
                safe_row[key] = event[key]
        safe_row["machine"] = _public_machine(machine, my_names, my_alias)
        event_rows.append(safe_row)
    return {
        "updatedAt": format_time(factory.world.clock.now()),
        "laneHost": my_alias,
        "cellsActive": len(seated(state)),
        "queue": queue_rows,
        "held": held_rows,
        "cells": cell_rows,
        "events": event_rows,
    }


def _snapshot_digest(snapshot: dict[str, Any]) -> str:
    """Stable content hash of a status snapshot, ignoring the ticking ``updatedAt`` field."""
    stable = {k: v for k, v in snapshot.items() if k != "updatedAt"}
    raw = json.dumps(stable, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def has_remote_activity(factory: Factory, state: dict[str, Any]) -> bool:
    """True when any active cell or eligible open event belongs to another machine."""
    my_names = factory.world.machine.names()
    cells_list = state.get("cells", [])
    for cell in cells_list:
        machine = cell.get("machine")
        if machine and machine not in my_names:
            return True
    for event in open_events(state):
        if event.get("type") not in PUBLIC_EVENT_TYPES:
            continue
        machine = _event_machine(event, cells_list)
        if machine and machine not in my_names:
            return True
    return False


def prepare_status_publish(
    factory: Factory, state: dict[str, Any]
) -> tuple[dict[str, Any], str, bool] | None:
    """Decide (purely in memory, under the state lock) whether to publish a new status snapshot.

    Returns ``(snapshot, digest, remote_active)`` when a publish is needed, or ``None`` when
    nothing remote is active/published or when the content digest has not changed.
    """
    remote_active = has_remote_activity(factory, state)
    lane = state.get("lane") or {}
    was_published = bool(lane.get("handoffPublished"))
    if not remote_active and not was_published:
        return None
    snapshot = public_status_snapshot(factory, state)
    digest = _snapshot_digest(snapshot)
    if was_published == remote_active and lane.get("handoffDigest") == digest:
        return None
    return snapshot, digest, remote_active


def commit_status_publish(
    factory: Factory, pending: tuple[dict[str, Any], str, bool] | None
) -> bool:
    """Push a prepared status snapshot outside the state lock, recording its digest on success."""
    if pending is None:
        return False
    snapshot, digest, remote_active = pending
    try:
        factory.world.git.publish_handoff_status(snapshot)
    except WorldError:
        return False
    with factory.store.update("handoff-status-published") as state:
        lane = state.setdefault("lane", {})
        lane["handoffPublished"] = remote_active
        lane["handoffDigest"] = digest if remote_active else None
    return True


def flush_inbox_deletes(factory: Factory, deletes: list[tuple[str, str | None]]) -> None:
    """Delete ingested or invalid inbox refs on ``origin`` after the state commit."""
    for branch, expected_head in deletes:
        with contextlib.suppress(WorldError):
            factory.world.git.delete_inbox(branch, expected_head=expected_head)


def handoff_status(
    factory: Factory, limit: int | None = None, cursor: str | None = None
) -> dict[str, Any]:
    """Read the lane's queue, total active cells, and this machine's cells from any machine."""
    world = factory.world
    host_id = world.machine.alias()
    my_names = world.machine.names()
    lane_host = world.github.get_variable(LANE_HOST_VARIABLE)
    is_lane_host = lane_host in my_names
    state = factory.store.read()

    use_local = is_lane_host
    remote: dict[str, Any] | None = None
    if not is_lane_host:
        try:
            remote = world.git.read_handoff_status()
        except WorldError as exc:
            raise Refusal(
                "READ_FAILED",
                f"Could not read handoff status from origin: {exc}",
                "Check the network and origin, then run lane-handoff-status again",
                recovery=EXTERNAL,
            ) from exc
        if remote is None and _has_local_lane_state(state):
            use_local = True

    if use_local:
        queue_list = list(state.get("queue", []))
        held_list = list(state.get("held", []))
        cells_active = len(seated(state))
        my_cells = [
            _cell_view(cell)
            for cell in state.get("cells", [])
            if cell.get("state") != "parked" and cell.get("machine") in my_names
        ]
    else:
        snapshot = remote or {}
        queue_list = list(snapshot.get("queue", []))
        held_list = list(snapshot.get("held", []))
        cells_active = int(snapshot.get("cellsActive", 0))
        my_cells = [
            cell
            for cell in snapshot.get("cells", [])
            if isinstance(cell, dict)
            and cell.get("state") != "parked"
            and cell.get("machine") in my_names
        ]

    return {
        "host": {"id": host_id, "isLaneHost": is_lane_host, "laneHost": lane_host},
        "cellsActive": cells_active,
        **paginate({"queue": queue_list, "held": held_list, "cells": my_cells}, limit, cursor),
    }


def handoff(
    factory: Factory,
    worktree: str,
    title: str | None = None,
    body_file: str | None = None,
) -> dict[str, Any]:
    """Hand a reviewed, committed branch to the lane from a machine that is not the lane host."""
    branch, head = queue._worktree(factory, worktree)
    queue._check_inputs(factory, branch, body_file)
    world = factory.world
    my_names = world.machine.names()
    lane_host = world.github.get_variable(LANE_HOST_VARIABLE)
    if not lane_host:
        raise Refusal(
            "HOST_NOT_SET",
            "No lane host is set",
            "Stop and tell the foreman, who chooses the lane host with lane-host-set",
            recovery=EXTERNAL,
        )
    is_lane_host = lane_host in my_names
    if is_lane_host:
        return queue.enqueue(factory, worktree, title, body_file, allow_remote=True)

    # On a non-lane host, always consult origin's handoff status first so a former lane host with
    # stale local state does not write into an abandoned local store.
    try:
        remote = world.git.read_handoff_status()
    except WorldError as exc:
        raise Refusal(
            "READ_FAILED",
            f"Could not read handoff status from origin: {exc}",
            "Check the network and origin, then run lane-handoff again",
            recovery=EXTERNAL,
        ) from exc

    if remote is None:
        state = factory.store.read()
        if any(c.get("branch") == branch for c in state.get("cells", [])):
            return queue.enqueue(factory, worktree, title, body_file, allow_remote=True)
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "The foreman registers a cell with cell-register before starting it; "
            "check lane-handoff-status",
            recovery=call("lane-handoff-status"),
        )

    remote_cells = remote.get("cells", [])
    remote_cell = next(
        (c for c in remote_cells if isinstance(c, dict) and c.get("branch") == branch),
        None,
    )
    if remote_cell is None:
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "The foreman registers a cell with cell-register before starting it; "
            "check lane-handoff-status",
            recovery=call("lane-handoff-status"),
        )

    cell_machine = remote_cell.get("machine")
    if cell_machine and cell_machine not in my_names:
        raise Refusal(
            "WRONG_MACHINE",
            f"{branch} is registered to {cell_machine}, not this machine ({world.machine.alias()})",
            "Run lane-handoff from the machine the cell is registered to, or check "
            "lane-handoff-status",
            recovery=call("lane-handoff-status"),
        )

    remote_queue = remote.get("queue", [])
    mq_entry = next(
        (
            e
            for e in remote_queue
            if isinstance(e, dict) and e.get("branch") == branch and e.get("state") == MERGE_QUEUED
        ),
        None,
    )
    if mq_entry is not None:
        raise Refusal(
            "MERGE_QUEUED",
            f"{branch} is in GitHub's merge queue (PR {mq_entry.get('pr')}); it cannot be "
            "handed off again while queued",
            "Wait for GitHub's merge queue to land or eject it, then repair if ejected",
            recovery=EXTERNAL,
        )

    queue._check_clean(factory, worktree)
    queue._check_review(factory, worktree, head)
    resolved_body_file = body_file or remote_cell.get("bodyFile")
    queue._check_body(factory, worktree, resolved_body_file)
    synthetic_state = {"events": remote.get("events", [])}
    queue._check_gate(factory, worktree, branch, head, remote_cell, synthetic_state)
    stages = queue._prequeue(factory, worktree)
    queue._read_test_changes(factory, worktree, branch, head)

    if world.git.head(worktree) != head or world.git.uncommitted(worktree):
        raise Refusal(
            "HEAD_MOVED",
            f"{worktree} changed while its checks ran (they checked {head})",
            "Commit everything, then run lane-handoff again so the checks cover the new head",
            recovery=EXTERNAL,
        )

    inline_body = world.git.read_file(worktree, resolved_body_file) if resolved_body_file else None
    review_record = world.git.read_review_record(worktree)
    now = format_time(world.clock.now())
    payload: dict[str, Any] = {
        "branch": branch,
        "head": head,
        "title": title or remote_cell.get("title"),
        "bodyFile": resolved_body_file,
        "machine": world.machine.alias(),
        "enqueuedAt": now,
    }
    if inline_body:
        payload["body"] = inline_body
    if review_record:
        payload["reviewRecord"] = review_record

    try:
        world.git.push_queue_ref(worktree, branch, head)
        world.git.publish_inbox(branch, payload)
    except WorldError as exc:
        raise Refusal(
            "WRITE_FAILED",
            f"Handing off {branch} at {head} to origin failed: {exc}",
            "Nothing was handed off. Check the network and origin, then run lane-handoff again",
            recovery=EXTERNAL,
        ) from exc

    return {
        "state": "queued",
        "position": len(remote_queue) + 1,
        "head": head,
        "branch": branch,
        "handedOff": True,
        "prequeue": {"stages": stages},
    }


def _delivery_key(remote_host: str, event: dict[str, Any]) -> str:
    return f"{remote_host}:{event['id']}:{event.get('at') or ''}"


def _belongs_to_machine(
    event: dict[str, Any], cells_list: list[dict[str, Any]], my_names: frozenset[str]
) -> bool:
    resolved = _event_machine(event, cells_list)
    return bool(resolved and resolved in my_names)


def handoff_watch(factory: Factory, consumer: str, timeout_ms: int | None = None) -> dict[str, Any]:
    """Wait for open events belonging to this machine's cells not yet given to ``consumer``."""
    if not consumer.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "consumer is empty",
            "Name the consumer, e.g. the machine alias",
            recovery=fix_input("consumer"),
        )
    if timeout_ms is not None and timeout_ms < 0:
        raise Refusal(
            "VALIDATION_ERROR",
            f"timeout_ms must not be negative; got {timeout_ms}",
            "Pass a timeout in milliseconds, or leave it out to wait until an event arrives",
            recovery=fix_input("timeout_ms"),
        )

    my_names = factory.world.machine.names()
    lane_host = factory.world.github.get_variable(LANE_HOST_VARIABLE)
    is_lane_host = lane_host in my_names
    deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000

    def local_pending(event: dict[str, Any], state: dict[str, Any]) -> bool:
        return (
            is_open(event)
            and consumer not in event.get("deliveredTo", [])
            and _belongs_to_machine(event, state.get("cells", []), my_names)
        )

    while True:
        used_remote = False
        remote_failed = False
        if not is_lane_host:
            remote: dict[str, Any] | None = None
            try:
                remote = factory.world.git.read_handoff_status()
            except WorldError:
                remote_failed = True
            if remote is not None:
                used_remote = True
                remote_host = str(remote.get("laneHost") or "")
                remote_cells = remote.get("cells", [])
                remote_events = [e for e in remote.get("events", []) if isinstance(e, dict)]

                live_keys = {
                    _delivery_key(remote_host, e)
                    for e in remote_events
                    if is_open(e) and str(e.get("id") or "").strip()
                }
                snap = factory.store.read()
                seen_list = list((snap.get("handoffDelivered") or {}).get(consumer, []))
                seen_keys = set(seen_list)
                remote_pending = [
                    event
                    for event in remote_events
                    if is_open(event)
                    and str(event.get("id") or "").strip()
                    and _belongs_to_machine(event, remote_cells, my_names)
                    and _delivery_key(remote_host, event) not in seen_keys
                ]
                stale_present = any(k not in live_keys for k in seen_keys)
                if remote_pending or stale_present:
                    with factory.store.update(f"lane-handoff-watch {consumer}") as state:
                        delivered_map = state.setdefault("handoffDelivered", {})
                        pruned = [k for k in delivered_map.get(consumer, []) if k in live_keys]
                        seen_set = set(pruned)
                        fresh = [
                            event
                            for event in remote_pending
                            if _delivery_key(remote_host, event) not in seen_set
                        ]
                        for event in fresh:
                            key = _delivery_key(remote_host, event)
                            pruned.append(key)
                            seen_set.add(key)
                        delivered_map[consumer] = pruned
                    if fresh:
                        return {"events": [view(event) for event in fresh]}

        if not used_remote and not remote_failed:
            snap = factory.store.read()
            if any(local_pending(e, snap) for e in snap.get("events", [])):
                with factory.store.update(f"lane-handoff-watch {consumer}") as state:
                    pending = [e for e in state.get("events", []) if local_pending(e, state)]
                    for event in pending:
                        event.setdefault("deliveredTo", []).append(consumer)
                    delivered = [view(event) for event in pending]
                if delivered:
                    return {"events": delivered}

        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            return {"events": [], "timedOut": True}
        interval = REMOTE_POLL_SECONDS if not is_lane_host else POLL_SECONDS
        time.sleep(interval if remaining is None else min(interval, remaining))


def _latest_ejection_event(events_list: list[dict[str, Any]], branch: str) -> dict[str, Any] | None:
    matching = [e for e in events_list if e.get("type") == "ejected" and e.get("branch") == branch]
    return matching[-1] if matching else None


def handoff_sync(factory: Factory, worktree: str) -> dict[str, Any]:
    """Fetch the lane's copy of ``worktree``'s branch and resolve the latest ejection's log."""
    branch, _ = queue._worktree(factory, worktree)
    world = factory.world
    is_lane_host = world.github.get_variable(LANE_HOST_VARIABLE) in world.machine.names()
    state = factory.store.read()

    remote: dict[str, Any] | None = None
    if not is_lane_host:
        with contextlib.suppress(WorldError):
            remote = world.git.read_handoff_status()

    if remote is not None:
        event = _latest_ejection_event(remote.get("events", []), branch)
        local_cell = next(
            (
                c
                for c in remote.get("cells", [])
                if isinstance(c, dict) and c.get("branch") == branch
            ),
            None,
        )
        rec = None
    else:
        local_cell = next((c for c in state.get("cells", []) if c.get("branch") == branch), None)
        event = _latest_ejection_event(state.get("events", []), branch)
        rec = factory.store.last_ejection(branch)

    queue_ref = None
    if local_cell is None and event is None and rec is None:
        with contextlib.suppress(WorldError):
            queue_ref = next(
                (r for r in world.git.queue_refs() if r.get("branch") == branch),
                None,
            )
    if local_cell is None and event is None and rec is None and queue_ref is None:
        raise Refusal(
            "NOT_FOUND",
            f"No lane handoff or ejection found for {branch}",
            "Check lane-handoff-status or lane-status for the branch's state",
            recovery=call("lane-handoff-status"),
        )

    try:
        synced = world.git.sync_worktree(worktree, branch)
    except WorldError as exc:
        raise Refusal(
            "SYNC_FAILED",
            f"Could not sync {branch} from origin into {worktree}: {exc}",
            "Check the network and origin, then run lane-handoff-sync again",
            recovery=EXTERNAL,
        ) from exc

    raw_log_path = (event or {}).get("logPath") or (rec or {}).get("logPath")
    safe_log = _safe_attempts_log(raw_log_path)
    excerpt_written = False
    if safe_log is not None and event is not None:
        attempts_root = (factory.store.root / "attempts").resolve()
        target_log = (factory.store.root / safe_log).resolve()
        if target_log.is_relative_to(attempts_root) and not target_log.exists():
            lines = event.get("lines") or ([event["detail"]] if event.get("detail") else [])
            if lines:
                with contextlib.suppress(OSError):
                    target_log.parent.mkdir(parents=True, exist_ok=True)
                    body = "\n".join([EXCERPT_HEADER, *(str(line) for line in lines)]) + "\n"
                    target_log.write_text(body, encoding="utf-8")
                    excerpt_written = True

    result: dict[str, Any] = {
        "branch": branch,
        "head": synced.head,
        "worktreeHead": synced.worktree_head,
        "fastForwarded": synced.fast_forwarded,
        "laneRef": synced.lane_ref,
        "logPath": str(safe_log) if safe_log is not None else None,
    }
    if excerpt_written:
        result["excerpt"] = True
    if event and event.get("reason"):
        result["reason"] = event["reason"]
    if event and event.get("detail"):
        result["detail"] = event["detail"]
    return result


def _ingest_one(
    factory: Factory,
    state: dict[str, Any],
    item: dict[str, Any],
    queue_heads: dict[str, str],
    now: str,
    release_slot_lock: Callable[[str], None] | None,
) -> tuple[str | None, tuple[str, str | None] | None]:
    """Validate and ingest one inbox item; returns ``(action, pending_delete)``."""
    ref_branch = str(item.get("_refBranch") or item.get("branch") or "").strip()
    if not ref_branch:
        return None, None
    if item.get("_corrupt"):
        return f"discarded corrupt inbox {ref_branch}", (ref_branch, None)
    payload_branch = str(item.get("branch") or "").strip()
    head = str(item.get("head") or "").strip()
    if not head or (payload_branch and payload_branch != ref_branch):
        return f"discarded malformed inbox {ref_branch}", (ref_branch, None)
    branch = ref_branch
    raw_body_file = item.get("bodyFile")
    body_file_arg = str(raw_body_file) if raw_body_file is not None else None
    try:
        queue._check_inputs(factory, branch, body_file_arg)
    except Refusal:
        return f"rejected invalid inbox {branch}", (branch, head)

    cell = next((c for c in state.get("cells", []) if c.get("branch") == branch), None)
    if cell is None:
        return None, (branch, head)

    # Never let an untrusted inbox payload hijack (or omit machine on) another machine's cell.
    registered_machine = cell.get("machine")
    item_machine = str(item.get("machine") or "").strip()
    if registered_machine and item_machine != registered_machine:
        return f"rejected mismatched-machine inbox {branch}", (branch, head)

    # Bind the inbox head to the actual commit pushed to refs/factory/queue/<branch>.
    if queue_heads.get(branch) != head:
        return None, (branch, head) if branch not in queue_heads else None

    existing = next(
        (e for e in [*state["queue"], *state["held"]] if e.get("branch") == branch),
        None,
    )
    if existing is not None and (
        existing.get("state") == MERGE_QUEUED or existing.get("head") == head
    ):
        return None, (branch, head)
    if existing is not None and existing.get("state") == "validating":
        if existing.get("run"):
            with contextlib.suppress(WorldError):
                factory.world.processes.kill(existing["run"])
        if existing.get("slot") and release_slot_lock is not None:
            with contextlib.suppress(WorldError):
                release_slot_lock(str(existing["slot"]))

    attempt = factory.store.next_attempt(branch)
    first_enqueued_at = factory.store.first_enqueued(branch) or now
    repaired = cell.get("state") == "ejected"
    title = item.get("title") or cell.get("title")
    body_file = body_file_arg or cell.get("bodyFile")
    entry: dict[str, Any] = {
        "branch": branch,
        "head": head,
        "state": "queued",
        "attempt": attempt,
        "enqueuedAt": str(item.get("enqueuedAt") or now),
        "title": title,
        "bodyFile": body_file,
        "issues": cell.get("issues", []),
        "machine": registered_machine or item_machine or None,
    }
    if item.get("body"):
        entry["inlineBody"] = str(item["body"])
    if item.get("reviewRecord"):
        entry["reviewRecord"] = str(item["reviewRecord"])
    placed, position, hold_reason = queue._admit(state, entry, repaired)
    cell.update(state=placed, head=head, title=title, bodyFile=body_file)
    cell.pop("question", None)
    cell.pop("parkedAt", None)
    answer(state, "lane-enqueue", now, branch=branch)
    issues = []
    for number in cell.get("issues", []):
        with contextlib.suppress(WorldError):
            issues.append(factory.world.github.get_issue(int(number)))
    profile = queue._profile_from_issues(issues)
    factory.store.append_record(
        records.make(
            "enqueued",
            now,
            state["lane"].get("runId"),
            branch=branch,
            attempt=attempt,
            head=head,
            issues=cell.get("issues", []),
            plan=cell.get("plan"),
            route=cell.get("route"),
            profile=profile,
            state=placed,
            firstEnqueuedAt=first_enqueued_at,
            position=position,
            holdReason=hold_reason,
            repair=repaired,
        )
    )
    return f"ingested {branch} ({placed})", (branch, head)


def ingest_inbox(
    factory: Factory,
    state: dict[str, Any],
    *,
    release_slot_lock: Callable[[str], None] | None = None,
) -> tuple[list[str], list[tuple[str, str | None]]]:
    """Ingest pending ``refs/factory/inbox/*`` handoffs into the lane's queue/held state.

    Returns ``(actions, pending_deletes)``; callers flush ``pending_deletes`` on ``origin`` only
    after the state transaction commits so a failed state write never loses a handoff.
    """
    try:
        items = factory.world.git.inbox_items()
    except WorldError as exc:
        return [f"inbox read skipped ({exc})"], []
    if not items:
        return [], []
    try:
        queue_heads = {
            str(ref.get("branch")): str(ref.get("head"))
            for ref in factory.world.git.queue_refs()
            if ref.get("branch") and ref.get("head")
        }
    except WorldError as exc:
        return [f"inbox queue-ref check skipped ({exc})"], []

    actions: list[str] = []
    pending_deletes: list[tuple[str, str | None]] = []
    now = format_time(factory.world.clock.now())
    for item in items:
        action, delete_req = _ingest_one(factory, state, item, queue_heads, now, release_slot_lock)
        if action:
            actions.append(action)
        if delete_req:
            pending_deletes.append(delete_req)
    return actions, pending_deletes
