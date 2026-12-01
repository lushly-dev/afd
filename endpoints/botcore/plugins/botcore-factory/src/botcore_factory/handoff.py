"""Remote-machine cell hand-off: ``lane-handoff``, ``lane-handoff-status``,
``lane-handoff-watch`` and ``lane-handoff-sync``.

A cell running on a machine that is not the lane host communicates with the lane through
``refs/factory/*`` on ``origin`` (no SSH server required on Windows or macOS):

- ``refs/factory/queue/<branch>`` holds the handed-off commit;
- ``refs/factory/inbox/<id>`` holds the hand-off request metadata (``request.json``, including the
  bounded PR body text and review record so the lane host never needs local access to the remote
  worktree);
- ``refs/factory/handoff/status`` holds the lane host's compact public-safe status snapshot
  (``status.json``: queue, active cell count, cells without thread/worktree/plan/session secrets,
  and redacted open events belonging strictly to remote cells);
- ``refs/factory/handoff/ejected/<branch>`` and ``refs/factory/handoff/branches/<branch>`` hold a
  remote ejection's metadata, redacted bounded attempt log and lane commit for
  ``lane-handoff-sync``, deleted when the branch merges or is dropped.

When no published status snapshot exists on ``origin`` (for example in single-process scenario
fixtures), the commands fall back to the shared state store while still exercising the git inbox
transport.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import re
import time
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

from botcore_factory import change_report, queue, records
from botcore_factory.adapter import matches
from botcore_factory.cells import seated
from botcore_factory.claims import format_time
from botcore_factory.events import POLL_SECONDS, answer, emit, is_open, view
from botcore_factory.gateway.secrets import BUILT_IN_RULES as GATEWAY_SECRET_RULES
from botcore_factory.lane_base import MERGE_QUEUED, first_lines, log_path
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input, paginate
from botcore_factory.status import _cell_view
from botcore_factory.world import LANE_HOST_VARIABLE, GatewayUnavailable, WorldError

#: Bound embedded PR body text, review records and synced attempt logs on origin.
MAX_HANDOFF_BODY_BYTES = 256 * 1024
MAX_HANDOFF_REVIEW_BYTES = 64 * 1024
MAX_HANDOFF_LOG_BYTES = 256 * 1024
REVIEW_RECORD_FILE = "afd-review-record.json"
#: Bounded history of already-ingested inbox request ids to guarantee idempotency on delete retry.
MAX_INGESTED_IDS = 200
#: Snapshot-mode watch cadence: never poll GitHub faster than the lane's 5 s step loop.
REMOTE_POLL_SECONDS = 5.0
MAX_REMOTE_POLL_SECONDS = 15.0

_SAFE_SLUG = re.compile(r"[^A-Za-z0-9._-]+")
_COMMIT_SHA = re.compile(r"^[0-9a-fA-F]{7,64}$")
_SECRET_PATTERNS = (
    # Redact full multiline PEM private-key blocks (including truncated blocks to EOF) before
    # single-line rules so key material never survives after stripping the BEGIN header.
    re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)"
    ),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9_]{12,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{12,}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"(?i)\b(Bearer\s+)\S+"),
    re.compile(r"(?i)\b(Authorization:\s*)\S+(?:\s+\S+)?"),
    re.compile(r"(?i)\b(X-Factory-Signature:\s*)\S+"),
    *(re.compile(pattern) for pattern in GATEWAY_SECRET_RULES.values()),
)
_PUBLIC_CELL_FIELDS = (
    "branch",
    "issues",
    "relatedBecause",
    "state",
    "route",
    "machine",
    "ejections",
    "excused",
    "countedEjections",
    "lastEjection",
    "title",
    "bodyFile",
    "gateAllowed",
    "checkFailed",
    "improvement",
    "gateChangeApproved",
)


def _truncate_utf8(text: str, limit: int, *, tail: bool = False) -> str:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= limit:
        return text
    sliced = raw[-limit:] if tail else raw[:limit]
    return sliced.decode("utf-8", errors="ignore")


def _safe_int(value: Any, default: int = 1, *, minimum: int = 1) -> int:
    if isinstance(value, bool):
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed >= minimum else default


def _request_id(branch: str, head: str, at: str) -> str:
    """Lexicographically time-ordered ref id: timestamp precedes head so newer wins."""
    slug = _SAFE_SLUG.sub("-", branch).strip("-.") or "branch"
    stamp = _SAFE_SLUG.sub("", at.replace(":", "").replace("-", ""))[:15] or "0"
    digest = hashlib.sha256(f"{branch}:{head}:{at}".encode()).hexdigest()[:8]
    return f"{slug[:40]}-{stamp}-{head[:10]}-{digest}".strip("-.")


def _safe_attempt_log_path(root: Path, raw: str | None, branch: str, attempt: int) -> str:
    fallback = log_path(branch, max(1, attempt))
    if not raw or "\x00" in raw or "\\" in raw or ":" in raw:
        return fallback
    posix = PurePosixPath(raw)
    if posix.is_absolute() or ".." in posix.parts or not posix.parts:
        return fallback
    if posix.parts[0] != "attempts" or len(posix.parts) < 2:
        return fallback
    try:
        attempts_root = (root / "attempts").resolve()
        candidate = (root / Path(*posix.parts)).resolve()
    except (ValueError, OSError):
        return fallback
    if not candidate.is_relative_to(attempts_root):
        return fallback
    return posix.as_posix()


def _path_replacements(factory: Factory) -> list[tuple[str, str]]:
    """Absolute local paths to redact before publishing anything to public origin refs."""
    pairs: list[tuple[str, str]] = []
    candidates: list[tuple[str | None, str]] = []
    with contextlib.suppress(WorldError, OSError):
        candidates.append((factory.world.git.slots_dir(), "<slots>"))
    with contextlib.suppress(OSError):
        candidates.append((str(factory.store.root.resolve()), "<state>"))
        candidates.append((str(factory.store.root), "<state>"))
    with contextlib.suppress(OSError):
        candidates.append((str(factory.target.resolve()), "<repo>"))
        candidates.append((str(factory.target), "<repo>"))
    with contextlib.suppress(OSError, RuntimeError):
        home = Path.home()
        candidates.append((str(home.resolve()), "<home>"))
        candidates.append((str(home), "<home>"))
    seen: set[str] = set()
    for raw, placeholder in candidates:
        if not raw or len(raw) < 4:
            continue
        for variant in (raw, raw.replace("\\", "/")):
            if variant not in seen and len(variant) >= 4:
                seen.add(variant)
                pairs.append((variant, placeholder))
    # Longest paths first so `<repo>`/`<state>`/`<slots>` match before `<home>`.
    pairs.sort(key=lambda item: len(item[0]), reverse=True)
    return pairs


def redact_public(text: str, factory: Factory) -> str:
    """Strip host filesystem paths and common secret tokens before publishing to origin."""
    if not text:
        return text
    cleaned = text
    for needle, replacement in _path_replacements(factory):
        cleaned = cleaned.replace(needle, replacement)
    for pattern in _SECRET_PATTERNS:
        cleaned = pattern.sub(
            lambda m: f"{m.group(1)}<redacted>" if m.lastindex else "<redacted>", cleaned
        )
    return cleaned


def _machine_for_public(factory: Factory, machine: str | None) -> str | None:
    if not machine:
        return None
    if machine in factory.world.machine.names():
        return factory.world.machine.alias()
    return machine


def _is_remote_cell(factory: Factory, cell: dict[str, Any] | None) -> bool:
    if not isinstance(cell, dict):
        return False
    machine = cell.get("machine")
    return bool(machine) and str(machine) not in factory.world.machine.names()


def build_status_snapshot(
    factory: Factory, state: dict[str, Any], at: str, *, lane_host: str | None = None
) -> dict[str, Any]:
    """Public-repo-safe compact lane snapshot for ``refs/factory/handoff/status``."""
    lane = state["lane"]
    my_names = factory.world.machine.names()
    resolved_host = lane_host or factory.world.machine.alias()
    if resolved_host in my_names:
        resolved_host = factory.world.machine.alias()
    queue_rows = [
        {
            "branch": entry.get("branch"),
            "head": entry.get("head"),
            "state": entry.get("state", "queued"),
            "attempt": entry.get("attempt", 1),
            "position": index,
        }
        for index, entry in enumerate(state["queue"], 1)
    ]
    held_rows = [
        {
            "branch": entry.get("branch"),
            "head": entry.get("head"),
            "attempt": entry.get("attempt", 1),
            "holdReason": entry.get("holdReason"),
        }
        for entry in state["held"]
    ]
    cells_rows = []
    for cell in state["cells"]:
        if cell.get("state") == "parked":
            continue
        merged = {**_cell_view(cell), **cell}
        row = {k: merged[k] for k in _PUBLIC_CELL_FIELDS if k in merged and merged[k] is not None}
        if "machine" in row:
            row["machine"] = _machine_for_public(factory, str(row["machine"]))
        row["issue"] = (cell.get("issues") or [None])[0]
        cells_rows.append(row)
    # Publish only events belonging to remote cells, never the lane host's own local events.
    remote_branches = {
        cell["branch"]: str(cell["machine"])
        for cell in state["cells"]
        if cell.get("branch") and _is_remote_cell(factory, cell)
    }
    event_rows = []
    for event in state["events"]:
        if not is_open(event):
            continue
        ev_machine = event.get("machine") or remote_branches.get(event.get("branch", ""))
        if not ev_machine or str(ev_machine) in my_names:
            continue
        row = view(event)
        row["machine"] = str(ev_machine)
        if isinstance(row.get("detail"), str):
            row["detail"] = redact_public(row["detail"], factory)
        if isinstance(row.get("lines"), list):
            row["lines"] = [redact_public(str(line), factory) for line in row["lines"]]
        event_rows.append(row)
    return {
        "laneHost": resolved_host,
        "running": bool(lane.get("running")),
        "paused": bool(lane.get("paused")),
        "pauseReason": redact_public(str(lane["pauseReason"]), factory)
        if lane.get("pauseReason")
        else None,
        "draining": bool(lane.get("draining")),
        "cellsActive": len(seated(state)),
        "queue": queue_rows,
        "held": held_rows,
        "cells": cells_rows,
        "events": event_rows,
        "publishedAt": at,
    }


def _snapshot_digest(snapshot: dict[str, Any]) -> str:
    stable = {k: v for k, v in snapshot.items() if k != "publishedAt"}
    raw = json.dumps(stable, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def maybe_publish_status(
    factory: Factory, state: dict[str, Any], at: str, *, force: bool = False
) -> bool:
    """Publish ``refs/factory/handoff/status`` from the lane host whenever its digest changes."""
    lane = state["lane"]
    if not force:
        has_content = bool(
            state["queue"]
            or state["held"]
            or state["cells"]
            or lane.get("handoffStatusDigest")
            or any(event.get("machine") for event in state["events"])
        )
        if not has_content:
            return False
    # Check the digest before calling GitHub so unchanged 5 s ticks make zero gh API calls.
    snapshot = build_status_snapshot(factory, state, at, lane_host=factory.world.machine.alias())
    digest = _snapshot_digest(snapshot)
    if lane.get("handoffStatusDigest") == digest:
        return False
    if not force:
        try:
            lane_host = factory.world.github.get_variable(LANE_HOST_VARIABLE)
        except WorldError:
            return False
        if lane_host not in factory.world.machine.names():
            return False
    try:
        factory.world.git.publish_handoff_status(snapshot)
    except WorldError:
        return False
    lane["handoffStatusDigest"] = digest
    return True


def publish_remote_ejection(  # noqa: PLR0913 - keyword-only ejection metadata fields
    factory: Factory,
    entry: dict[str, Any],
    cell: dict[str, Any] | None,
    *,
    cause: str,
    detail: str,
    log_rel: str | None,
    at: str,
    fallback_text: str = "",
    diagnostic: str | None = None,
) -> None:
    """Publish a remote cell's redacted ejection metadata, bounded attempt log and lane commit."""
    if not _is_remote_cell(factory, cell):
        return
    branch = str(entry["branch"])
    attempt = _safe_int(entry.get("attempt"), 1)
    rel = log_rel or log_path(branch, attempt)
    raw_log = ""
    if log_rel:
        candidate = factory.store.root / log_rel
        with contextlib.suppress(OSError):
            raw_log = candidate.read_text(encoding="utf-8", errors="replace")
    if not raw_log and fallback_text:
        raw_log = fallback_text
    redacted_log = redact_public(raw_log, factory)
    log_text = _truncate_utf8(redacted_log, MAX_HANDOFF_LOG_BYTES, tail=True)
    if diagnostic:
        diag_lines = first_lines(redact_public(diagnostic, factory))
        public_detail = diag_lines[0] if diag_lines else cause
    elif raw_log:
        redacted_lines = first_lines(redacted_log)
        public_detail = redacted_lines[0] if redacted_lines else cause
    else:
        public_detail = redact_public(detail, factory)
    head = str(entry.get("validatedHead") or entry.get("head") or "")
    payload = {
        "branch": branch,
        "head": str(entry.get("head") or head),
        "attempt": attempt,
        "cause": cause,
        "detail": public_detail,
        "logPath": rel,
        "at": at,
    }
    with contextlib.suppress(WorldError):
        factory.world.git.publish_handoff_ejection(
            branch, head, payload, log_text, slot_path=entry.get("path")
        )


@dataclass(frozen=True)
class _Admission:
    """Validated hand-off metadata ready to admit into the lane host's state."""

    branch: str
    head: str
    machine: str
    title: str | None
    body_file: str | None
    body_text: str | None
    worktree: str | None
    report: dict[str, Any] | None
    hold_reasons: list[str]
    profile: str
    now: str
    review_record: str | None = None
    clear_worktree: bool = False


def _admit_handoff_into_state(
    factory: Factory,
    state: dict[str, Any],
    cell: dict[str, Any],
    item: _Admission,
) -> dict[str, Any]:
    waiting = next((e for e in state["queue"] if e.get("branch") == item.branch), None)
    if waiting is not None and waiting.get("state") == MERGE_QUEUED:
        raise Refusal(
            "MERGE_QUEUED",
            f"{item.branch} is in GitHub's merge queue as PR {waiting.get('pr')}, which locks "
            "the branch: nothing can be pushed to it",
            "Wait: the lane lands it when it merges, and ejects it when it leaves the queue, "
            "after which lane-handoff takes the new head",
            recovery=EXTERNAL,
        )
    hold_reasons = list(item.hold_reasons)
    if hold_reasons and change_report.is_gate_change_approved(cell, item.head):
        hold_reasons = []
    attempt = factory.store.next_attempt(item.branch)
    first_enqueued_at = factory.store.first_enqueued(item.branch) or item.now
    repaired = cell.get("state") == "ejected"
    resolved_title = item.title or cell.get("title")
    resolved_body_file = item.body_file or cell.get("bodyFile")
    resolved_body_text = item.body_text if item.body_text is not None else cell.get("bodyText")
    entry: dict[str, Any] = {
        "branch": item.branch,
        "head": item.head,
        "state": "queued",
        "attempt": attempt,
        "enqueuedAt": item.now,
        "title": resolved_title,
        "bodyFile": resolved_body_file,
        "issues": cell.get("issues", []),
        "machine": item.machine,
        "handoff": True,
        **({"bodyText": resolved_body_text} if resolved_body_text is not None else {}),
        **({"reviewRecord": item.review_record} if item.review_record is not None else {}),
        **({"testChanges": item.report} if item.report is not None else {}),
    }
    gate_hold = change_report.GATE_CHANGE_HOLD if hold_reasons else None
    placed, position, hold_reason = queue._admit(
        state, entry, repaired, hold_reason=gate_hold, hold_reasons=hold_reasons
    )
    if placed == "held" and state["held"]:
        state["held"][-1]["state"] = "held"
    cell_update: dict[str, Any] = {
        "state": placed,
        "head": item.head,
        "title": resolved_title,
        "bodyFile": resolved_body_file,
        "machine": item.machine,
        "handoff": True,
    }
    if item.clear_worktree:
        cell.pop("worktree", None)
    elif item.worktree:
        cell_update["worktree"] = item.worktree
    if resolved_body_text is not None:
        cell_update["bodyText"] = resolved_body_text
    if item.review_record is not None:
        cell_update["reviewRecord"] = item.review_record
    else:
        cell.pop("reviewRecord", None)
    if item.report is not None:
        cell_update["testChanges"] = item.report
    cell.update(cell_update)
    answered = answer(state, "lane-handoff", item.now, branch=item.branch)
    if gate_hold:
        detail, lines = change_report.summarize_hold(hold_reasons)
        emit(
            state,
            item.now,
            "gate-change-held",
            branch=item.branch,
            machine=item.machine,
            reason=gate_hold,
            detail=detail,
            lines=lines,
            needsOwner=gate_hold,
        )
    record = records.make(
        "enqueued",
        item.now,
        state["lane"].get("runId"),
        branch=item.branch,
        attempt=attempt,
        head=item.head,
        issues=cell.get("issues", []),
        plan=cell.get("plan"),
        route=cell.get("route"),
        profile=item.profile,
        state=placed,
        firstEnqueuedAt=first_enqueued_at,
        position=position,
        holdReason=hold_reason,
        repair=repaired,
        handoff=True,
        machine=item.machine,
        **({"testChanges": item.report} if item.report is not None else {}),
    )
    factory.store.append_record(record)
    return {
        "state": placed,
        "position": position,
        "attempt": attempt,
        "answered": answered,
        "holdReason": hold_reason,
        "holdReasons": hold_reasons,
    }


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


def _select_latest_inbox_requests(
    factory: Factory, requests: list[dict[str, Any]], actions: list[str]
) -> list[dict[str, Any]]:
    """Drop malformed/invalid requests and keep only the newest request per branch."""
    valid: list[dict[str, Any]] = []
    for req in requests:
        if not isinstance(req, dict):
            continue
        req_id = str(req.get("id") or "")
        if req.get("_malformed"):
            _drop_inbox_ref(factory, req_id)
            actions.append(f"dropped malformed handoff {req_id}")
            continue
        branch = str(req.get("branch") or "")
        head = str(req.get("head") or "")
        if not req_id or not branch or not _COMMIT_SHA.fullmatch(head):
            _drop_inbox_ref(factory, req_id)
            if req_id:
                actions.append(f"dropped invalid handoff {req_id}")
            continue
        valid.append(req)
    valid.sort(key=lambda r: (str(r.get("requestedAt") or ""), str(r.get("id") or "")))
    by_branch: dict[str, dict[str, Any]] = {}
    for req in valid:
        branch = str(req["branch"])
        previous = by_branch.get(branch)
        if previous is not None:
            _drop_inbox_ref(factory, str(previous["id"]))
            actions.append(f"superseded handoff {previous['id']} for {branch}")
        by_branch[branch] = req
    return list(by_branch.values())


def ingest_inbox(factory: Factory, state: dict[str, Any], at: str, actions: list[str]) -> int:
    """Ingest pending ``refs/factory/inbox/*`` requests into the lane host's queue."""
    try:
        requests = factory.world.git.handoff_inbox()
    except WorldError:
        return 0
    ingested = 0
    seen_ids = set(state["lane"].get("ingestedHandoffs", []))
    for req in _select_latest_inbox_requests(factory, requests, actions):
        req_id = str(req["id"])
        branch = str(req["branch"])
        head = str(req["head"])
        machine = str(req.get("machine") or "remote")
        if req_id in seen_ids:
            _drop_inbox_ref(factory, req_id)
            continue
        cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
        if cell is None:
            _drop_inbox_ref(factory, req_id)
            actions.append(f"dropped handoff {req_id} (no cell for {branch})")
            continue
        waiting = next(
            (e for e in [*state["queue"], *state["held"]] if e.get("branch") == branch), None
        )
        if waiting is not None and waiting.get("state") == MERGE_QUEUED:
            continue
        if waiting is not None and waiting.get("head") == head:
            _record_ingested_id(state, req_id)
            _drop_inbox_ref(factory, req_id)
            continue
        profile = str(req.get("profile") or "unknown")
        report = req.get("testChanges") if isinstance(req.get("testChanges"), dict) else None
        raw_holds = req.get("holdReasons")
        hold_reasons = [str(r) for r in raw_holds] if isinstance(raw_holds, list) else []
        body_text = req.get("body") if isinstance(req.get("body"), str) else None
        if body_text is not None:
            body_text = _truncate_utf8(body_text, MAX_HANDOFF_BODY_BYTES)
        review_record = (
            req.get("reviewRecord") if isinstance(req.get("reviewRecord"), str) else None
        )
        if review_record is not None:
            review_record = _truncate_utf8(review_record, MAX_HANDOFF_REVIEW_BYTES)
        _admit_handoff_into_state(
            factory,
            state,
            cell,
            _Admission(
                branch=branch,
                head=head,
                machine=machine,
                title=req.get("title") if isinstance(req.get("title"), str) else None,
                body_file=req.get("bodyFile") if isinstance(req.get("bodyFile"), str) else None,
                body_text=body_text,
                worktree=None,
                report=report,
                hold_reasons=hold_reasons,
                profile=profile,
                now=at,
                review_record=review_record,
                clear_worktree=True,
            ),
        )
        _record_ingested_id(state, req_id)
        seen_ids.add(req_id)
        _drop_inbox_ref(factory, req_id)
        actions.append(f"ingested handoff {branch} from {machine}")
        ingested += 1
    return ingested


def _read_snapshot_or_none(factory: Factory) -> dict[str, Any] | None:
    try:
        return factory.world.git.handoff_status()
    except WorldError as exc:
        raise Refusal(
            "READ_FAILED",
            f"Could not read the lane's handoff status from origin: {exc}",
            "Check that origin is reachable, then call lane-handoff-status again",
            recovery=EXTERNAL,
        ) from exc


def lane_handoff_status(
    factory: Factory, limit: int | None = None, cursor: str | None = None
) -> dict[str, Any]:
    """Read the lane's queue, active cell count and this machine's cells."""
    world = factory.world
    lane_host = world.github.get_variable(LANE_HOST_VARIABLE)
    me = world.machine.alias()
    my_names = world.machine.names()
    is_lane_host = lane_host in my_names
    snap = None if is_lane_host else _read_snapshot_or_none(factory)
    if snap is not None:
        queue_list = list(snap.get("queue", []))
        all_cells = list(snap.get("cells", []))
        cells_active = _safe_int(snap.get("cellsActive"), len(all_cells), minimum=0)
        my_cells = [cell for cell in all_cells if cell.get("machine") in my_names]
        lane_meta = {
            "running": bool(snap.get("running")),
            "paused": bool(snap.get("paused")),
            "pauseReason": snap.get("pauseReason"),
            "draining": bool(snap.get("draining")),
        }
    else:
        state = factory.store.read()
        lane = state["lane"]
        queue_list = list(state["queue"])
        cells_active = len(seated(state))
        my_cells = [
            _cell_view(cell)
            for cell in state["cells"]
            if cell.get("state") != "parked" and cell.get("machine") in my_names
        ]
        lane_meta = {
            "running": bool(lane.get("running")),
            "paused": bool(lane.get("paused")),
            "pauseReason": lane.get("pauseReason"),
            "draining": bool(lane.get("draining")),
        }
    return {
        "host": {"id": me, "isLaneHost": is_lane_host, "laneHost": lane_host},
        **lane_meta,
        "cellsActive": cells_active,
        **paginate({"queue": queue_list, "cells": my_cells}, limit, cursor),
    }


def _find_cell_in_view(state_or_snap: dict[str, Any], branch: str) -> dict[str, Any]:
    cell = next((c for c in state_or_snap.get("cells", []) if c.get("branch") == branch), None)
    if cell is None:
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "The foreman registers a cell with cell-register before starting it; a branch "
            "without one cannot be handed off",
            recovery=EXTERNAL,
        )
    cell_dict: dict[str, Any] = cell
    return cell_dict


def _push_remote_handoff(
    factory: Factory,
    snap: dict[str, Any],
    cell: dict[str, Any],
    item: _Admission,
    *,
    req_id: str,
    lane_host: str,
    stages: list[dict[str, Any]],
    payload: dict[str, Any],
) -> dict[str, Any]:
    waiting = next((e for e in snap.get("queue", []) if e.get("branch") == item.branch), None)
    if waiting is not None and waiting.get("state") == MERGE_QUEUED:
        raise Refusal(
            "MERGE_QUEUED",
            f"{item.branch} is in GitHub's merge queue, which locks the branch: nothing can be "
            "pushed to it",
            "Wait: the lane lands it when it merges, and ejects it when it leaves the queue, "
            "after which lane-handoff takes the new head",
            recovery=EXTERNAL,
        )
    try:
        factory.world.git.push_handoff_inbox(
            item.worktree or "", req_id, item.branch, item.head, payload
        )
    except GatewayUnavailable:
        raise
    except WorldError as exc:
        raise Refusal(
            "WRITE_FAILED",
            f"Handing off {item.branch} ({item.head}) to origin failed: {exc}",
            "Nothing was handed off. Check the network and origin, then lane-handoff again",
            recovery=EXTERNAL,
        ) from exc
    gate_hold = (
        change_report.GATE_CHANGE_HOLD
        if item.hold_reasons and not change_report.is_gate_change_approved(cell, item.head)
        else None
    )
    placed = "held" if gate_hold else "queued"
    repaired = cell.get("state") == "ejected"
    queue_len = len([e for e in snap.get("queue", []) if e.get("branch") != item.branch])
    position = 1 if repaired and not gate_hold else queue_len + 1
    result: dict[str, Any] = {
        "state": placed,
        "position": position,
        "head": item.head,
        "branch": item.branch,
        "requestId": req_id,
        "handedOff": True,
        "machine": item.machine,
        "laneHost": lane_host,
        "prequeue": {"stages": stages},
    }
    if gate_hold is not None:
        detail, lines = change_report.summarize_hold(item.hold_reasons)
        result.update(holdReason=gate_hold, holdReasons=lines, holdDetail=detail)
    if item.report is not None:
        result["testChanges"] = item.report
    return result


def _push_shared_handoff(
    factory: Factory,
    item: _Admission,
    *,
    req_id: str,
    lane_host: str,
    stages: list[dict[str, Any]],
    payload: dict[str, Any],
) -> dict[str, Any]:
    worktree = item.worktree or ""
    world = factory.world
    with factory.store.update(f"lane-handoff {item.branch}") as state:
        cell = queue._find_cell(state, item.branch)
        if world.git.head(worktree) != item.head or world.git.uncommitted(worktree):
            raise Refusal(
                "HEAD_MOVED",
                f"{worktree} changed while its checks ran (they checked {item.head})",
                "Commit everything, then lane-handoff again: the checks run on the new head",
                recovery=EXTERNAL,
            )
        waiting = next((e for e in state["queue"] if e.get("branch") == item.branch), None)
        if waiting is not None and waiting.get("state") == MERGE_QUEUED:
            raise Refusal(
                "MERGE_QUEUED",
                f"{item.branch} is in GitHub's merge queue as PR {waiting.get('pr')}, which locks "
                "the branch: nothing can be pushed to it",
                "Wait: the lane lands it when it merges, and ejects it when it leaves the queue, "
                "after which lane-handoff takes the new head",
                recovery=EXTERNAL,
            )
        try:
            world.git.push_handoff_inbox(worktree, req_id, item.branch, item.head, payload)
        except GatewayUnavailable:
            raise
        except WorldError as exc:
            raise Refusal(
                "WRITE_FAILED",
                f"Handing off {item.branch} ({item.head}) to origin failed: {exc}",
                "Nothing was handed off. Check the network and origin, then lane-handoff again",
                recovery=EXTERNAL,
            ) from exc
        admitted = _admit_handoff_into_state(factory, state, cell, item)
        _drop_inbox_ref(factory, req_id)
    result: dict[str, Any] = {
        "state": admitted["state"],
        "position": admitted["position"],
        "head": item.head,
        "branch": item.branch,
        "attempt": admitted["attempt"],
        "handedOff": True,
        "machine": item.machine,
        "laneHost": lane_host,
        "prequeue": {"stages": stages},
        "answered": admitted["answered"],
    }
    if admitted["holdReason"] is not None:
        result["holdReason"] = admitted["holdReason"]
    if admitted["holdReasons"]:
        detail, lines = change_report.summarize_hold(admitted["holdReasons"])
        result["holdReasons"] = lines
        result["holdDetail"] = detail
    if item.report is not None:
        result["testChanges"] = item.report
    return result


def lane_handoff(
    factory: Factory,
    worktree: str,
    title: str | None = None,
    body_file: str | None = None,
) -> dict[str, Any]:
    """Hand a reviewed, committed branch from a non-lane machine to the lane host."""
    world = factory.world
    lane_host = world.github.get_variable(LANE_HOST_VARIABLE)
    if not lane_host:
        raise Refusal(
            "HOST_NOT_SET",
            "No lane host is set (FACTORY_LANE_HOST is empty)",
            "Stop and tell the foreman, who chooses the lane host with lane-host-set",
            recovery=EXTERNAL,
        )
    if lane_host in world.machine.names():
        return queue.enqueue(factory, worktree, title, body_file)
    branch, head = queue._worktree(factory, worktree)
    queue._check_inputs(factory, branch, body_file)
    snap = _read_snapshot_or_none(factory)
    cell = _find_cell_in_view(snap if snap is not None else factory.store.read(), branch)
    queue._check_clean(factory, worktree)
    queue._check_review(factory, worktree, head)
    resolved_body_file = body_file or cell.get("bodyFile")
    queue._check_body(factory, worktree, resolved_body_file)
    gate_state = {"events": snap.get("events", [])} if snap is not None else factory.store.read()
    queue._check_gate(factory, worktree, branch, head, cell, gate_state)
    stages = queue._prequeue(factory, worktree)
    issues = [world.github.get_issue(number) for number in cell.get("issues", [])]
    profile = queue._profile_from_issues(issues)
    report, base = queue._read_test_changes(factory, worktree, branch, head)
    hold_reasons: list[str] = []
    if base is None:
        try:
            base = world.git.fetch_base(factory.config.base_branch)
        except WorldError as exc:
            raise Refusal(
                "GATE_CHECK_FAILED",
                f"{branch}'s gate changes could not be read against "
                f"{factory.config.base_branch}: {exc}",
                "Check the network and origin, then lane-handoff again",
                recovery=EXTERNAL,
            ) from exc
    try:
        changed_paths = world.git.changed_files(worktree, base)
    except WorldError as exc:
        raise Refusal(
            "GATE_CHECK_FAILED",
            f"{branch}'s changed files could not be read against "
            f"{factory.config.base_branch}: {exc}",
            "Check the worktree and base ref, then lane-handoff again",
            recovery=EXTERNAL,
        ) from exc
    if change_report.is_factory_branch(issues, cell):
        changed_gate = [path for path in changed_paths if matches(path, factory.config.gate_paths)]
        hold_reasons = change_report.check_less_reasons(report, gate_paths=changed_gate)
    narrowing = change_report.narrowing_decision_reasons(
        changed_paths, lambda rel: world.git.read_file(worktree, rel)
    )
    for reason in narrowing:
        if reason not in hold_reasons:
            hold_reasons.append(reason)
    if world.git.head(worktree) != head or world.git.uncommitted(worktree):
        raise Refusal(
            "HEAD_MOVED",
            f"{worktree} changed while its checks ran (they checked {head})",
            "Commit everything, then lane-handoff again: the checks run on the new head",
            recovery=EXTERNAL,
        )
    me = world.machine.alias()
    now = format_time(world.clock.now())
    req_id = _request_id(branch, head, now)
    body_text = world.git.read_file(worktree, resolved_body_file) if resolved_body_file else None
    if body_text is not None:
        body_text = _truncate_utf8(body_text, MAX_HANDOFF_BODY_BYTES)
    review_record = world.git.read_git_file(worktree, REVIEW_RECORD_FILE)
    if review_record is not None:
        review_record = _truncate_utf8(review_record, MAX_HANDOFF_REVIEW_BYTES)
    resolved_title = title or cell.get("title")
    payload: dict[str, Any] = {
        "id": req_id,
        "branch": branch,
        "head": head,
        "machine": me,
        "title": resolved_title,
        "bodyFile": resolved_body_file,
        "profile": profile,
        "prequeue": {"stages": stages},
        "requestedAt": now,
        **({"body": body_text} if body_text is not None else {}),
        **({"reviewRecord": review_record} if review_record is not None else {}),
        **({"testChanges": report} if report is not None else {}),
        **({"holdReasons": hold_reasons} if hold_reasons else {}),
    }
    item = _Admission(
        branch=branch,
        head=head,
        machine=me,
        title=resolved_title,
        body_file=resolved_body_file,
        body_text=body_text,
        worktree=worktree,
        report=report,
        hold_reasons=hold_reasons,
        profile=profile,
        now=now,
        review_record=review_record,
    )
    if snap is not None:
        return _push_remote_handoff(
            factory,
            snap,
            cell,
            item,
            req_id=req_id,
            lane_host=lane_host,
            stages=stages,
            payload=payload,
        )
    return _push_shared_handoff(
        factory,
        item,
        req_id=req_id,
        lane_host=lane_host,
        stages=stages,
        payload=payload,
    )


def _event_matches_machine(
    event: dict[str, Any], my_names: frozenset[str], my_branches: set[str]
) -> bool:
    return event.get("machine") in my_names or event.get("branch") in my_branches


def _deliver_remote_events(
    factory: Factory, snap: dict[str, Any], consumer: str, my_names: frozenset[str]
) -> dict[str, Any] | None:
    my_branches = {
        str(c["branch"])
        for c in snap.get("cells", [])
        if c.get("branch") and c.get("machine") in my_names
    }
    matching = [
        e
        for e in snap.get("events", [])
        if is_open(e) and _event_matches_machine(e, my_names, my_branches)
    ]
    if not matching:
        return None
    # Lock-free pre-check so waiting on already-delivered open events never takes state.lock.
    cached_seen = set(factory.store.read().get("handoffDelivered", {}).get(consumer, []))
    if not any(str(e.get("id")) not in cached_seen for e in matching):
        return None
    open_ids = {str(e.get("id")) for e in matching if e.get("id")}
    with factory.store.update(f"lane-handoff-watch {consumer}") as state:
        delivered_map = state.setdefault("handoffDelivered", {})
        seen = [eid for eid in delivered_map.get(consumer, []) if eid in open_ids]
        seen_set = set(seen)
        pending = [e for e in matching if str(e.get("id")) not in seen_set]
        if not pending:
            return None
        delivered_map[consumer] = [*seen, *(str(e["id"]) for e in pending)]
        compact = {
            "queueLength": len(snap.get("queue", [])),
            "cellsActive": _safe_int(snap.get("cellsActive"), 0, minimum=0),
        }
        return {"events": [{**view(e), "status": compact} for e in pending]}


def _deliver_shared_events(
    factory: Factory, consumer: str, my_names: frozenset[str]
) -> dict[str, Any] | None:
    current = factory.store.read()
    my_branches = {
        str(c["branch"])
        for c in current["cells"]
        if c.get("branch") and c.get("machine") in my_names
    }
    has_pending = any(
        is_open(e)
        and consumer not in e.get("deliveredTo", [])
        and _event_matches_machine(e, my_names, my_branches)
        for e in current["events"]
    )
    if not has_pending:
        return None
    with factory.store.update(f"lane-handoff-watch {consumer}") as state:
        my_branches = {
            str(c["branch"])
            for c in state["cells"]
            if c.get("branch") and c.get("machine") in my_names
        }
        pending = [
            e
            for e in state["events"]
            if is_open(e)
            and consumer not in e.get("deliveredTo", [])
            and _event_matches_machine(e, my_names, my_branches)
        ]
        if not pending:
            return None
        for event in pending:
            event.setdefault("deliveredTo", []).append(consumer)
        delivered = [view(event) for event in pending]
        compact = {"queueLength": len(state["queue"]), "cellsActive": len(seated(state))}
    return {"events": [{**event, "status": compact} for event in delivered]}


def lane_handoff_watch(
    factory: Factory, consumer: str, timeout_ms: int | None = None
) -> dict[str, Any]:
    """Wait for open events for this machine's cells that ``consumer`` has not yet received."""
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
    deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000
    remote_interval = REMOTE_POLL_SECONDS
    while True:
        snap = _read_snapshot_or_none(factory)
        found = (
            _deliver_remote_events(factory, snap, consumer, my_names)
            if snap is not None
            else _deliver_shared_events(factory, consumer, my_names)
        )
        if found is not None:
            return found
        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            return {"events": [], "timedOut": True}
        interval = remote_interval if snap is not None else POLL_SECONDS
        time.sleep(interval if remaining is None else min(interval, remaining))
        if snap is not None:
            remote_interval = min(MAX_REMOTE_POLL_SECONDS, remote_interval * 1.5)


def lane_handoff_sync(factory: Factory, worktree: str) -> dict[str, Any]:
    """Fetch the lane's copy of an ejected branch and its attempt log into this machine."""
    branch, local_head = queue._worktree(factory, worktree)
    try:
        remote = factory.world.git.fetch_handoff_sync(worktree, branch)
    except WorldError as exc:
        raise Refusal(
            "READ_FAILED",
            f"Could not sync {branch} from origin: {exc}",
            "Check that origin is reachable, then call lane-handoff-sync again",
            recovery=EXTERNAL,
        ) from exc
    if remote is not None:
        attempt = _safe_int(remote.get("attempt"), 1)
        rel_log = _safe_attempt_log_path(
            factory.store.root,
            remote.get("logPath") if isinstance(remote.get("logPath"), str) else None,
            branch,
            attempt,
        )
        log_text = remote.get("logText")
        if isinstance(log_text, str):
            bounded = _truncate_utf8(log_text, MAX_HANDOFF_LOG_BYTES, tail=True)
            dest = factory.store.root / Path(*PurePosixPath(rel_log).parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(bounded, encoding="utf-8")
        synced_head = str(remote.get("laneHead") or remote.get("head") or local_head)
        result: dict[str, Any] = {
            "branch": branch,
            "head": synced_head,
            "logPath": rel_log,
            **({"laneRef": remote["laneRef"]} if remote.get("laneRef") else {}),
            **({"cause": remote["cause"]} if remote.get("cause") else {}),
            **({"detail": remote["detail"]} if remote.get("detail") else {}),
        }
        return result

    state = factory.store.read()
    ejected_event = next(
        (
            e
            for e in reversed(state["events"])
            if e.get("type") == "ejected" and e.get("branch") == branch
        ),
        None,
    )
    ejected_record = factory.store.last_ejection(branch)
    if ejected_event is None and ejected_record is None:
        raise Refusal(
            "NOT_FOUND",
            f"No ejected handoff artifact or event found for {branch}",
            "Call lane-handoff-watch or lane-handoff-status to see which branches were ejected",
            recovery=call("lane-handoff-status"),
        )
    cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
    attempt = _safe_int((ejected_record or {}).get("attempt"), 1)
    raw_log = (ejected_event or {}).get("logPath") or (ejected_record or {}).get("logPath")
    rel_log = _safe_attempt_log_path(
        factory.store.root,
        raw_log if isinstance(raw_log, str) else None,
        branch,
        attempt,
    )
    synced_head = str((ejected_record or {}).get("head") or (cell or {}).get("head") or local_head)
    cause = (ejected_event or {}).get("reason") or (ejected_record or {}).get("cause")
    detail = (ejected_event or {}).get("detail") or (ejected_record or {}).get("detail")
    return {
        "branch": branch,
        "head": synced_head,
        "logPath": rel_log,
        **({"cause": cause} if cause else {}),
        **({"detail": detail} if detail else {}),
    }
