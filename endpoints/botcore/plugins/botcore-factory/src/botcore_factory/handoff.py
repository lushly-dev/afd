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

When no published status snapshot exists on ``origin`` (the lane has published nothing yet),
``lane-handoff`` leaves its inbox request for the lane host to ingest and ``lane-handoff-status``
says no status is published: this machine's store is not the lane's (#3966).
"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Any

from botcore_factory import change_report, queue, records, scope_hold
from botcore_factory.adapter import matches
from botcore_factory.cells import seated
from botcore_factory.claims import format_time, parse_time
from botcore_factory.events import POLL_SECONDS, answer, emit, is_open, view
from botcore_factory.gateway.secrets import (
    BUILT_IN_RULES as GATEWAY_SECRET_RULES,
)
from botcore_factory.gateway.secrets import (
    STATELESS_GITHUB_TOKEN,
    ref_is_well_formed,
)
from botcore_factory.handoff_intake import (
    _admits_its_issues,
    _drop_inbox_ref,
    _forget_waiting,
    _record_ingested_id,
    _settle_same_head,
    _waiting_map,
)
from botcore_factory.lane_base import MERGE_QUEUED, first_lines, log_path
from botcore_factory.lane_host import read_lane_host
from botcore_factory.review_parts import validate_part_file_paths
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input, paginate
from botcore_factory.status import _cell_view, waiting_handoffs
from botcore_factory.world import LANE_HOST_VARIABLE, GatewayUnavailable, WorldError

#: Bound embedded PR body text, review records and synced attempt logs on origin.
MAX_HANDOFF_BODY_BYTES = 256 * 1024
MAX_HANDOFF_REVIEW_BYTES = 64 * 1024
MAX_HANDOFF_LOG_BYTES = 256 * 1024
REVIEW_RECORD_FILE = "afd-review-record.json"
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
    re.compile(rf"\b(?:{STATELESS_GITHUB_TOKEN}|gh[pousr]_[A-Za-z0-9_]{{12,}}\b)"),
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
    "session",
    "machine",
    "ejections",
    "excused",
    "countedEjections",
    "lastEjection",
    "title",
    "bodyFile",
    "partFiles",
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
        pf = row.get("partFiles")
        if pf is not None and (
            not isinstance(pf, list) or not pf or validate_part_file_paths(pf) is not None
        ):
            row.pop("partFiles", None)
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
        # Without ticks or the failure text, so a wait that goes on does not republish each tick.
        "handoffsWaiting": [
            {key: row[key] for key in ("id", "branch", "machine", "issue", "since") if key in row}
            for row in waiting_handoffs(state["lane"])
            if row.get("machine") and str(row["machine"]) not in my_names
        ],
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
    session: bool = False
    issues: tuple[int, ...] = ()
    part_files: tuple[str, ...] = ()
    body_parts: tuple[str, ...] | None = None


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
    if item.body_parts is not None:
        resolved_body_parts: list[str] = list(item.body_parts)
    elif item.body_text is not None:
        resolved_body_parts = []
    else:
        prior_parts = cell.get("bodyParts")
        resolved_body_parts = [str(p) for p in prior_parts] if isinstance(prior_parts, list) else []
    resolved_part_files = (
        list(item.part_files)
        if item.part_files
        else (
            []
            if item.body_text is not None or item.body_parts is not None
            else list(cell.get("partFiles") or [])
        )
    )
    entry: dict[str, Any] = {
        "branch": item.branch,
        "head": item.head,
        "state": "queued",
        "attempt": attempt,
        "enqueuedAt": item.now,
        "title": resolved_title,
        "bodyFile": resolved_body_file,
        **({"partFiles": resolved_part_files} if resolved_part_files else {}),
        "issues": cell.get("issues", []),
        **({"session": True} if item.session or cell.get("session") else {}),
        "machine": item.machine,
        "handoff": True,
        **({"bodyText": resolved_body_text} if resolved_body_text is not None else {}),
        **({"bodyParts": resolved_body_parts} if resolved_body_parts else {}),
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
    if resolved_body_parts:
        cell_update["bodyParts"] = resolved_body_parts
    else:
        cell.pop("bodyParts", None)
    if resolved_part_files:
        cell_update["partFiles"] = resolved_part_files
    else:
        cell.pop("partFiles", None)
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


def _select_eligible_inbox_requests(
    factory: Factory,
    state: dict[str, Any],
    requests: list[dict[str, Any]],
    seen_ids: set[str],
    actions: list[str],
) -> list[tuple[dict[str, Any], list[int] | None]]:
    """Drop malformed, seen, or ineligible requests first; only then supersede older eligible
    requests for the same branch so an ineligible session request never deletes a fleet handoff."""
    eligible: list[tuple[dict[str, Any], list[int] | None]] = []
    for req in requests:
        if not isinstance(req, dict):
            continue
        if any(scope_hold.protected(c) and scope_hold.overlaps(c, req) for c in state["cells"]):
            continue  # Keep the pending ref intact for exact-owner reconciliation.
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
        if req_id in seen_ids:
            _drop_inbox_ref(factory, req_id)
            continue
        reason, req_issues = _inbox_rejection_reason(factory, state, req)
        if reason is not None:
            _drop_inbox_ref(factory, req_id)
            actions.append(f"dropped handoff {req_id} ({reason})")
            continue
        eligible.append((req, req_issues))
    eligible.sort(key=lambda pair: (str(pair[0].get("requestedAt") or ""), str(pair[0]["id"])))
    by_branch: dict[str, tuple[dict[str, Any], list[int] | None]] = {}
    sessions: list[tuple[dict[str, Any], list[int] | None]] = []
    for pair in eligible:
        if pair[0].get("session") is True:
            # Ordered by its queue ref in ingest, not by the sender's clock (#4673): a request
            # whose ref names another head is stale there, whenever it was sent.
            sessions.append(pair)
            continue
        branch = str(pair[0]["branch"])
        previous = by_branch.get(branch)
        if previous is not None:
            _drop_inbox_ref(factory, str(previous[0]["id"]))
            actions.append(f"superseded handoff {previous[0]['id']} for {branch}")
        by_branch[branch] = pair
    return [*by_branch.values(), *sessions]


def ingest_inbox(factory: Factory, state: dict[str, Any], at: str, actions: list[str]) -> int:
    """Ingest pending ``refs/factory/inbox/*`` requests into the lane host's queue."""
    try:
        requests = factory.world.git.handoff_inbox()
    except WorldError:
        return 0
    ingested = 0
    seen_ids = set(state["lane"].get("ingestedHandoffs", []))
    eligible = _select_eligible_inbox_requests(factory, state, requests, seen_ids, actions)
    # A request that left the inbox (superseded, dropped, taken in) waits on nothing now.
    live_ids = {str(req["id"]) for req, _ in eligible}
    for req_id in [rid for rid in _waiting_map(state) if rid not in live_ids]:
        _forget_waiting(state, req_id, at, "inbox")
    # One read of the base's list per tick, not one fetch per request, made only if needed.
    trust_once = functools.cache(factory.base_trust)
    # Read once, after the inbox: a request is pushed after its ref, so every ref read here
    # is as new as the requests (#4673). Unread, session requests wait for the next tick.
    queue_heads = (
        _queue_heads(factory, actions) if any(r.get("session") is True for r, _ in eligible) else {}
    )
    blocked_heads: set[tuple[str, str]] = set()
    for req, req_issues in eligible:
        req_id = str(req["id"])
        branch = str(req["branch"])
        head = str(req["head"])
        machine = str(req.get("machine") or "remote")
        is_session = req.get("session") is True
        waiting = next(
            (e for e in [*state["queue"], *state["held"]] if e.get("branch") == branch), None
        )
        if _kept_or_blocked(state, waiting, blocked_heads, req_id, branch, head, actions):
            continue
        cell = next((c for c in state["cells"] if c.get("branch") == branch), None)
        if is_session and queue_heads is None:
            continue
        if _drop_if_stale(factory, state, req, cell, queue_heads or {}, at, actions):
            continue
        if waiting is not None and waiting.get("head") == head:
            if _settle_same_head(
                factory,
                state,
                waiting,
                cell,
                req_issues if is_session else None,
                req,
                actions,
                at,
                trust_once,
            ):
                if cell is not None and isinstance(req.get("requestedAt"), str):
                    cell["handoffAt"] = req["requestedAt"]
            else:
                _note_unadmitted_head(state, queue_heads, blocked_heads, branch, head, req_id)
            continue
        judged = req_issues if is_session and req_issues is not None else None
        if judged is None:
            judged = list((cell or {}).get("issues", []))
        if not _admits_its_issues(factory, req, head, judged, state, at, actions, trust_once):
            _note_unadmitted_head(state, queue_heads, blocked_heads, branch, head, req_id)
            continue
        if is_session:
            req_title = req.get("title") if isinstance(req.get("title"), str) else None
            req_body_file = req.get("bodyFile") if isinstance(req.get("bodyFile"), str) else None
            if cell is None:
                cell = queue.make_session_cell(
                    branch,
                    machine=machine,
                    issues=req_issues or [],
                    at=at,
                    title=req_title,
                    body_file=req_body_file,
                )
                state["cells"].append(cell)
            elif req_issues is not None:
                cell["issues"] = req_issues
        elif cell is None:
            _drop_inbox_ref(factory, req_id)
            _forget_waiting(state, req_id, at, "dropped")
            actions.append(f"dropped handoff {req_id} (no cell for {branch})")
            continue
        profile = str(req.get("profile") or "unknown")
        report = req.get("testChanges") if isinstance(req.get("testChanges"), dict) else None
        raw_holds = req.get("holdReasons")
        hold_reasons = [str(r) for r in raw_holds] if isinstance(raw_holds, list) else []
        body_text = req.get("body") if isinstance(req.get("body"), str) else None
        if body_text is not None:
            body_text = _truncate_utf8(body_text, MAX_HANDOFF_BODY_BYTES)
        raw_parts = req.get("bodyParts")
        if raw_parts is not None and (
            not isinstance(raw_parts, list) or any(not isinstance(p, str) for p in raw_parts)
        ):
            _drop_inbox_ref(factory, req_id)
            _forget_waiting(state, req_id, at, "dropped")
            actions.append(f"dropped handoff {req_id} (malformed bodyParts)")
            continue
        body_parts = tuple(raw_parts) if isinstance(raw_parts, list) else None
        raw_part_files = req.get("partFiles")
        part_files = (
            tuple(str(p) for p in raw_part_files if isinstance(p, str))
            if isinstance(raw_part_files, list)
            else ()
        )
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
                session=is_session,
                issues=tuple(cell.get("issues", [])),
                part_files=part_files,
                body_parts=body_parts,
            ),
        )
        if isinstance(req.get("requestedAt"), str):
            cell["handoffAt"] = req["requestedAt"]
        _record_ingested_id(state, req_id)
        seen_ids.add(req_id)
        _drop_inbox_ref(factory, req_id)
        _forget_waiting(state, req_id, at, "lane-handoff")
        actions.append(f"ingested handoff {branch} from {machine}")
        ingested += 1
    return ingested


def _kept_or_blocked(
    state: dict[str, Any],
    waiting: dict[str, Any] | None,
    blocked_heads: set[tuple[str, str]],
    req_id: str,
    branch: str,
    head: str,
    actions: list[str],
) -> bool:
    if (branch, head.lower()) in blocked_heads:
        return True
    if waiting is not None and waiting.get("state") == MERGE_QUEUED:
        return True
    if _kept_refused(state, branch, head):
        # A recovery refused this head and could not take its ref out: the request waits
        # with it for lane-host-set recover to retry (#4673).
        actions.append(
            f"held handoff {req_id}: a recovery refused {branch} at {head} and kept its ref; "
            "lane-host-set recover on this host judges it again"
        )
        return True
    return False


def _drop_if_stale(
    factory: Factory,
    state: dict[str, Any],
    req: dict[str, Any],
    cell: dict[str, Any] | None,
    heads: dict[str, str],
    at: str,
    actions: list[str],
) -> bool:
    stale = _stale(req, cell, heads)
    if stale is None:
        return False
    req_id = str(req["id"])
    _record_ingested_id(state, req_id)
    _drop_inbox_ref(factory, req_id)
    _forget_waiting(state, req_id, at, "inbox")
    actions.append(f"dropped handoff {req_id} ({stale})")
    return True


def _note_unadmitted_head(
    state: dict[str, Any],
    queue_heads: dict[str, str] | None,
    blocked_heads: set[tuple[str, str]],
    branch: str,
    head: str,
    req_id: str,
) -> None:
    """After a request is refused, dropped or left waiting, keep later same-tick requests for the
    same branch/head from bypassing it: drop the cached ref when deleted, else block this head."""
    if req_id in state["lane"].get("ingestedHandoffs", []):
        if queue_heads:
            queue_heads.pop(branch, None)
    else:
        blocked_heads.add((branch, head.lower()))


def _queue_heads(factory: Factory, actions: list[str]) -> dict[str, str] | None:
    """Each queue ref's head by branch, read once a tick; ``None`` when it cannot be read,
    which leaves session requests for the next tick."""
    try:
        return {str(r["branch"]): str(r["head"]).lower() for r in factory.world.git.queue_refs()}
    except WorldError:
        actions.append("left session hand-offs for the next tick: the queue refs were unread")
        return None


def _stale(req: dict[str, Any], cell: dict[str, Any] | None, heads: dict[str, str]) -> str | None:
    """Why ``req`` is older than a hand-off already taken, or ``None`` (#4673). A session's is
    stale once its branch's queue ref names another head, or none: a newer hand-off replaced
    the ref, or a lane host deleted it on refusing the head, maybe another host, whose record
    of the refusal this one cannot read. A fleet request is ordered by its sending time."""
    branch, head = str(req["branch"]), str(req["head"])
    if req.get("session") is not True:
        return _superseded(req, cell)
    if heads.get(branch) != head.lower():
        return f"the queue ref for {branch} no longer names {head}"
    return None


def _kept_refused(state: dict[str, Any], branch: str, head: str) -> bool:
    return any(
        k.get("branch") == branch and str(k.get("head") or "").lower() == head.lower()
        for k in state["lane"].get("keptRefs", [])
    )


def _superseded(req: dict[str, Any], cell: dict[str, Any] | None) -> str | None:
    """Why a fleet ``req`` is older than the hand-off its cell last took, or ``None`` (#4673).
    One delayed past a newer head's ingest would otherwise replace that head on a later tick.
    Its queue ref cannot order it, since a session may overwrite that ref (the hardening ingest
    keeps for fleet hand-offs). One cell sends from one machine, so its clock orders its own
    requests; a time that does not parse orders nothing."""
    sent_at, last_at = req.get("requestedAt"), (cell or {}).get("handoffAt")
    sent, last = _parsed(sent_at), _parsed(last_at)
    if sent is not None and last is not None and sent < last:
        return f"sent at {sent_at}, before the hand-off taken at {last_at}"
    return None


def _parsed(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return parse_time(value)
    except ValueError:
        return None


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
    lane_host = read_lane_host(factory)
    me = world.machine.alias()
    my_names = world.machine.names()
    is_lane_host = lane_host in my_names
    snap = None if is_lane_host else _read_snapshot_or_none(factory)
    if snap is None and not is_lane_host:
        # This machine's store is not the lane's (#3966): report that nothing is published
        # rather than showing local state as the lane's.
        return {
            "host": {"id": me, "isLaneHost": False, "laneHost": lane_host},
            "statusPublished": False,
            "running": None,
            "paused": None,
            "pauseReason": None,
            "draining": None,
            "cellsActive": None,
            "handoffsWaiting": [],
            **paginate({"queue": [], "cells": []}, limit, cursor),
        }
    if snap is not None:
        queue_list = list(snap.get("queue", []))
        all_cells = list(snap.get("cells", []))
        cells_active = _safe_int(snap.get("cellsActive"), len(all_cells), minimum=0)
        my_cells = [cell for cell in all_cells if cell.get("machine") in my_names]
        raw_waiting = snap.get("handoffsWaiting")
        waiting_rows = list(raw_waiting) if isinstance(raw_waiting, list) else []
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
        waiting_rows = waiting_handoffs(state["lane"])
        lane_meta = {
            "running": bool(lane.get("running")),
            "paused": bool(lane.get("paused")),
            "pauseReason": lane.get("pauseReason"),
            "draining": bool(lane.get("draining")),
        }
    return {
        "host": {"id": me, "isLaneHost": is_lane_host, "laneHost": lane_host},
        "statusPublished": True,
        **lane_meta,
        "cellsActive": cells_active,
        # This machine's requests the lane has not taken in while an issue read fails (#4166).
        "handoffsWaiting": [
            {key: row[key] for key in ("id", "branch", "issue", "since") if key in row}
            for row in waiting_rows
            if isinstance(row, dict) and row.get("machine") in my_names
        ],
        **paginate({"queue": queue_list, "cells": my_cells}, limit, cursor),
    }


def _find_cell_in_view(state_or_snap: dict[str, Any], branch: str) -> dict[str, Any]:
    cell = next((c for c in state_or_snap.get("cells", []) if c.get("branch") == branch), None)
    if cell is None or cell.get("session"):
        raise Refusal(
            "NOT_FOUND",
            f"No cell is registered for {branch}",
            "The foreman registers a cell with cell-register before starting it; a branch "
            "without one cannot be handed off (interactive sessions pass session=True)",
            recovery=EXTERNAL,
        )
    scope_hold.require_active(cell)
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
    if item.worktree:
        factory.world.github.use_session_writer(item.worktree, item.branch)
    try:
        kwargs: dict[str, Any] = {"body_parts": item.body_parts} if item.body_parts else {}
        factory.world.git.push_handoff_inbox(
            item.worktree or "", req_id, item.branch, item.head, payload, **kwargs
        )
    except GatewayUnavailable:
        raise
    except WorldError as exc:
        suggestion = (
            "The factory gateway rejected multipart inbox files; upgrade the factory gateway "
            "before remote multipart lane-handoff, or deliver via full mode"
            if item.body_parts and "VALIDATION_ERROR" in str(exc)
            else "Nothing was handed off. Check the network and origin, then lane-handoff again"
        )
        raise Refusal(
            "WRITE_FAILED",
            f"Handing off {item.branch} ({item.head}) to origin failed: {exc}",
            suggestion,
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
        **({"session": True} if item.session else {}),
    }
    if gate_hold is not None:
        detail, lines = change_report.summarize_hold(item.hold_reasons)
        result.update(holdReason=gate_hold, holdReasons=lines, holdDetail=detail)
    if item.report is not None:
        result["testChanges"] = item.report
    return result


def lane_handoff(
    factory: Factory,
    worktree: str,
    title: str | None = None,
    body_file: str | None = None,
    *,
    session: bool = False,
    issues: list[int] | None = None,
    part_files: list[str] | None = None,
) -> dict[str, Any]:
    """Hand a reviewed, committed branch from a non-lane machine (or interactive ``/session``)
    to the lane host."""
    world = factory.world
    lane_host = read_lane_host(factory)
    if not lane_host:
        raise Refusal(
            "HOST_NOT_SET",
            "No lane host is set (FACTORY_LANE_HOST is empty)",
            "Stop and tell the foreman, who chooses the lane host with lane-host-set",
            recovery=EXTERNAL,
        )
    if lane_host in world.machine.names():
        return queue.enqueue(
            factory,
            worktree,
            title,
            body_file,
            session=session,
            issues=issues,
            part_files=part_files,
        )
    branch, head = queue._worktree(factory, worktree)
    queue._check_inputs(factory, branch, body_file, part_files)
    snap = _read_snapshot_or_none(factory)
    if snap is None and not session:
        # A fleet cell is registered on the lane host, and this machine's store is not the
        # lane's (#3966): with nothing published there is no cell to check the branch against.
        raise Refusal(
            "STATUS_NOT_PUBLISHED",
            f"The lane on {lane_host} has published no status (refs/factory/handoff/status), "
            f"so {branch}'s cell cannot be read from here",
            f"Wait until lane-handoff-status shows statusPublished true (the lane on {lane_host} "
            "publishes once it runs), then lane-handoff again",
            recovery=EXTERNAL,
        )
    # Nothing published: the lane holds no cells or events this machine can read (#3966).
    view_state = snap if snap is not None else {"cells": [], "events": []}
    me = world.machine.alias()
    session_issues: list[int] = []
    send_session_issues = False
    if session:
        existing = next((c for c in view_state.get("cells", []) if c.get("branch") == branch), None)
        queue.check_session_branch(factory, branch, existing)
        resolved_body_file = body_file or (existing or {}).get("bodyFile")
        preview_body = queue._read_body_text_quiet(factory, worktree, resolved_body_file)
        body_issues = (
            queue.resolve_session_issues(None, preview_body, None) if issues is None else []
        )
        session_issues = queue.resolve_session_issues(
            issues, preview_body, (existing or {}).get("issues") if existing else None
        )
        scope_hold.check_target(view_state, None, None, session_issues)
        # Only transmit ``issues`` in the inbox request when the caller supplied explicit input
        # (including ``[]`` to clear) or the body declared closing lines; never copy stale
        # snapshot issues back over a lane's newer issue list when the caller omitted them.
        send_session_issues = issues is not None or bool(body_issues)
        cell = (
            {**existing, "issues": session_issues}
            if existing is not None
            else queue.make_session_cell(
                branch,
                machine=me,
                issues=session_issues,
                at=format_time(world.clock.now()),
                title=title,
                body_file=resolved_body_file,
            )
        )
    else:
        cell = _find_cell_in_view(view_state, branch)
    queue._check_clean(factory, worktree)
    queue._check_review(factory, worktree, head, branch, session=bool(cell.get("session")))
    resolved_body_file = body_file or cell.get("bodyFile")
    resolved_part_files = queue._resolve_part_files(body_file, part_files, cell)
    checked_body, body_parts = queue._check_body(
        factory, worktree, resolved_body_file, list(cell.get("issues") or []), resolved_part_files
    )
    gate_state = {"events": view_state.get("events", [])}
    queue._check_gate(factory, worktree, branch, head, cell, gate_state)
    stages = queue._prequeue(factory, worktree)
    issue_rows = [world.github.get_issue(number) for number in cell.get("issues", [])]
    profile = queue._profile_from_issues(issue_rows)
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
    # After the gate's own read of the base, as lane-enqueue does (#4164).
    queue._check_outside_work(factory, branch, cell, issue_rows)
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
    if change_report.is_factory_branch(issue_rows, cell):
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
    now = format_time(world.clock.now())
    req_id = _request_id(branch, head, now)
    body_text = (
        _truncate_utf8(checked_body, MAX_HANDOFF_BODY_BYTES) if checked_body is not None else None
    )
    # The gateway keeps the review in its mode, so the worktree's record is neither read nor sent.
    review_record = (
        None
        if factory.config.review_source == "gateway"
        else world.git.read_git_file(worktree, REVIEW_RECORD_FILE)
    )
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
        **(
            {"partFiles": resolved_part_files, "reviewPartsCount": len(body_parts)}
            if body_parts
            else {}
        ),
        "profile": profile,
        "prequeue": {"stages": stages},
        "requestedAt": now,
        **(
            {
                "session": True,
                **({"issues": session_issues} if send_session_issues else {}),
            }
            if session
            else {}
        ),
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
        session=session,
        issues=tuple(session_issues if session else cell.get("issues", [])),
        part_files=tuple(resolved_part_files),
        body_parts=tuple(body_parts) if body_parts else None,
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
    # No published status (#3966): this machine's store is not the lane's, so admitting the
    # branch here and dropping the inbox ref would lose it. Leave the request on origin for
    # the lane host to ingest; its queue position is unknown until it publishes a status.
    result = _push_remote_handoff(
        factory,
        {"queue": [], "cells": []},
        cell,
        item,
        req_id=req_id,
        lane_host=lane_host,
        stages=stages,
        payload=payload,
    )
    result.update(state="sent", position=None, statusPublished=False)
    return result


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
    try:
        lane_host = read_lane_host(factory)
    except WorldError:
        lane_host = None
    is_lane_host = bool(lane_host) and lane_host in my_names
    deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000
    remote_interval = REMOTE_POLL_SECONDS
    while True:
        snap = None if is_lane_host else _read_snapshot_or_none(factory)
        if snap is not None:
            found = _deliver_remote_events(factory, snap, consumer, my_names)
        elif is_lane_host:
            found = _deliver_shared_events(factory, consumer, my_names)
        else:
            # Nothing published yet: this machine's store is not the lane's (#3966), so its
            # events are not the lane's either. Wait for the lane to publish.
            found = None
        if found is not None:
            return found
        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            return {"events": [], "timedOut": True}
        # Off the lane host every poll reads origin, published or not: back off.
        interval = remote_interval if not is_lane_host else POLL_SECONDS
        time.sleep(interval if remaining is None else min(interval, remaining))
        if not is_lane_host:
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
