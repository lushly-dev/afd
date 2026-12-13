"""The webhook wake: the lane posts each open event to a T3 Code webhook (lushly-dev/afd#3277).

A model must not poll. With the ``foreman.webhook`` dial on, the lane process posts each open
event it has not posted yet, after each step and outside the state lock, to the webhook of a T3
Code scheduled task, which starts a fresh foreman session for it. The dial is off by default:
until the webhook is proven on the lane host, the foreman leaves a background ``lane-wait``
instead (``run-fleet``).

Configuration is the deployment's, never the repository's (lushly-dev/afd#2472): the URL and
the signing secret are in ``webhook.json`` in the lane's own state directory (``{"url": ...,
"secret": ...}``), written by the owner and readable by no one else. Nothing here writes either
one to the state, the log, the lane's output or ``lane-status``; a failed post records only an
HTTP status or the kind of failure.

The body is compact, because it leaves the host: the event's id, type, branch, reason,
``needsOwner`` and time, the count of open events and the counts and flags of the compact status
``lane-wait`` carries (``bounded``). Details, reasons, log lines and paths stay on the host, in
``lane-status``. It is signed with
HMAC-SHA256 over its exact bytes, in ``X-Factory-Signature: sha256=<hex>``.

Delivery is at least once. An event is posted until the webhook answers 2xx, then marked
``posted``; a failure is tried again on a later step, after 30 seconds, doubling up to 30
minutes, for as long as the event is open. ``eventId`` in the body is the task's
``dedupe.replayKey`` (``{{body.eventId}}``), so a resend after a lost answer starts no second
session. The task sets no ``coalesceKey``: an event folded into a session that had already read
``lane-status`` would be marked posted and seen by no one, so each event wakes its own session,
which costs one or two calls when an earlier one already answered it. Posting answers nothing and
delivers nothing to ``lane-wait``'s consumers: the event stays open until the action that
answers it. An unreachable webhook never pauses,
blocks or ejects anything; ``lane-status`` shows it as ``webhook.failing``.

The woken session is an ordinary foreman (``foreman``): its session is its T3 Code thread id. It
reads ``lane-status``, then takes the lane with ``lane-wait(consumer="foreman", timeout_ms=0,
session)`` before anything else it does, which is refused ``FOREMAN_BUSY`` or ``FOREMAN_STALE``
when another session holds the lane or took it from this one, so a superseded wake acts on
nothing (``lane-resume`` and the messages to cells name no session). That ``lane-wait`` records
a wake when it hands over events not yet given to a foreman; posting records none, since a post
T3 Code drops as a replay starts no session.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
from collections.abc import Callable
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from botcore_factory import dials
from botcore_factory.claims import format_time, parse_time
from botcore_factory.events import is_open, open_events
from botcore_factory.runtime import Factory
from botcore_factory.state import StateLocked
from botcore_factory.world import WorldError

DIAL = "foreman.webhook"
CONFIG_FILE = "webhook.json"
SIGNATURE_HEADER = "X-Factory-Signature"
EVENT_HEADER = "X-Factory-Event"
KIND = "factory-lane-event"
#: The event fields the body carries; the rest stays on the host.
BODY_FIELDS = ("id", "type", "branch", "reason", "needsOwner", "at")
#: The compact status fields the body carries (``bounded``); lane-status has the rest.
STATUS_FIELDS = ("queueLength", "held", "canStartCell", "nextIssue", "waitingOnOwner")
#: Seconds one post may take; a step posts at most ``PER_STEP`` events.
TIMEOUT = 10.0
PER_STEP = 5
FIRST_RETRY = 30
LAST_RETRY = 30 * 60
MIN_SECRET = 16


@dataclass(frozen=True)
class Config:
    url: str
    secret: str

    def __repr__(self) -> str:  # Never the URL (it carries T3's token) or the secret.
        return "Config(<redacted>)"


def config_path(root: Path) -> Path:
    return root / CONFIG_FILE


def read_config(root: Path) -> Config | str:
    """The webhook's configuration in the lane's state directory ``root``, or why there is
    none usable. The reason names neither the URL nor the secret."""
    path = config_path(root)
    try:
        raw = path.read_text(encoding="utf-8")
        shared = os.name != "nt" and bool(path.stat().st_mode & 0o077)
    except FileNotFoundError:
        return f"{CONFIG_FILE} is not in the lane's state directory"
    except (OSError, UnicodeDecodeError) as exc:
        return f"{CONFIG_FILE} cannot be read ({type(exc).__name__})"
    if shared:
        return f"{CONFIG_FILE} is readable by others: make it readable by its owner only (0600)"
    try:
        data = json.loads(raw)
    except ValueError:
        return f"{CONFIG_FILE} is not JSON"
    if not isinstance(data, dict):
        return f"{CONFIG_FILE} is not an object with url and secret"
    url, secret = data.get("url"), data.get("secret")
    if not isinstance(url, str) or not url.startswith(("https://", "http://")):
        return f"{CONFIG_FILE} has no http(s) url"
    if not isinstance(secret, str) or len(secret.strip()) < MIN_SECRET:
        return f"{CONFIG_FILE} has no secret of at least {MIN_SECRET} characters"
    return Config(url, secret.strip())


def sign(secret: str, body: bytes) -> str:
    """The signature header's value for ``body``."""
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def bounded(status: dict[str, Any]) -> dict[str, Any]:
    """The compact status as the body carries it: counts and flags, never a reason's text,
    which can name a path on the host (a short disk's slot directory)."""
    kept = {key: status[key] for key in STATUS_FIELDS if key in status}
    if "unavailable" in status:
        kept["unavailable"] = True
    return kept


def body(factory: Factory, event: dict[str, Any], open_count: int, status: dict[str, Any]) -> bytes:
    payload = {
        "kind": KIND,
        "eventId": event["id"],
        "repository": factory.world.github.repository(),
        "host": factory.world.machine.alias(),
        "event": {key: event[key] for key in BODY_FIELDS if event.get(key) is not None},
        "openEvents": open_count,
        "status": bounded(status),
    }
    return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()


def _due(event: dict[str, Any], now: datetime) -> bool:
    record = event.get("webhook") or {}
    if not is_open(event) or record.get("postedAt") or event.get("gatewayWakes"):
        return False
    next_at = record.get("nextAt")
    return next_at is None or parse_time(next_at) <= now


def _retry_after(attempts: int) -> int:
    delay: int = FIRST_RETRY * 2 ** min(max(attempts - 1, 0), 10)
    return min(delay, LAST_RETRY)


def enabled(state: dict[str, Any]) -> bool:
    return dials.value(state["dials"], DIAL) is True


def deliver(factory: Factory, status: Callable[[], dict[str, Any]]) -> list[str]:
    """Post the open events not posted yet; what happened, one line each. Never raises for the
    webhook's sake: a failure is recorded on the event and tried again later. ``status`` is
    the compact status, computed once for the posts of this call."""
    world = factory.world
    state = factory.store.read()
    if world.webhook is None or not enabled(state):
        return []
    now = world.clock.now()
    due = [event for event in open_events(state) if _due(event, now)][:PER_STEP]
    if not due:
        return []
    config = read_config(factory.store.root)
    if isinstance(config, str):  # The events stay open for lane-wait.
        # A fixed line, never the reason: the value that carries it can also carry the secret,
        # and the lane writes these lines out. lane-status's webhook.problem names the reason.
        return ["webhook not configured: lane-status names the problem"]
    compact = status()
    count = len(open_events(state))
    outcomes: dict[str, str | None] = {}
    untried: set[str] = set()
    for index, event in enumerate(due):
        sent = body(factory, event, count, compact)
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "botcore-factory",
            EVENT_HEADER: str(event.get("type", "")),
            SIGNATURE_HEADER: sign(config.secret, sent),
        }
        try:
            code = world.webhook.post(config.url, sent, headers, TIMEOUT)
            outcomes[event["id"]] = None if 200 <= code < 300 else f"HTTP {code}"
        except Exception as exc:  # noqa: BLE001 - any transport failure is recorded, by kind
            failure = (str(exc) if isinstance(exc, WorldError) else "") or type(exc).__name__
            # Nothing answered: the rest of the batch waits out the same backoff rather than
            # each holding the lane for its own timeout.
            outcomes[event["id"]] = failure
            for rest in due[index + 1 :]:
                outcomes[rest["id"]] = failure
                untried.add(rest["id"])
            break
    return _record(factory, outcomes, untried)


def _record(
    factory: Factory, outcomes: dict[str, str | None], untried: AbstractSet[str] = frozenset()
) -> list[str]:
    """Write each post's outcome; an ``untried`` event (behind one nothing answered) gets the
    same backoff without an attempt counted."""
    at = format_time(factory.world.clock.now())
    lines: list[str] = []
    try:
        with factory.store.update("webhook posts") as state:
            for event in state["events"]:
                if event.get("id") not in outcomes:
                    continue
                failure = outcomes[event["id"]]
                record = event.setdefault("webhook", {})
                tried = event["id"] not in untried
                record["attempts"] = int(record.get("attempts", 0)) + (1 if tried else 0)
                if failure is None:
                    record.pop("nextAt", None)
                    record.pop("lastError", None)
                    record["postedAt"] = at
                    lines.append(f"webhook posted {event['id']}")
                else:
                    wait = timedelta(seconds=_retry_after(max(record["attempts"], 1)))
                    record["lastError"] = failure
                    record["nextAt"] = format_time(factory.world.clock.now() + wait)
                    verb = "failed" if tried else "not tried"
                    lines.append(f"webhook {verb} {event['id']}: {failure}")
            lane = state["lane"].setdefault("webhook", {})
            failures = [f for f in outcomes.values() if f is not None]
            if len(failures) < len(outcomes):
                lane["lastPostedAt"] = at
            if failures:
                lane.update(lastError=failures[-1], lastErrorAt=at)
            else:  # A round with no failure clears the lane's last one.
                lane.pop("lastError", None)
                lane.pop("lastErrorAt", None)
    except StateLocked:
        # A command holds the state: the posts are not recorded, so they go again next step,
        # and the task's replay key keeps a resend from starting a second session.
        return ["webhook posts not recorded: the state is locked"]
    # No ``wake`` record here: a post T3 Code drops as a replay starts no session; the woken
    # session's lane-wait records one when it hands over events.
    return lines


def summary(factory: Factory, state: dict[str, Any]) -> dict[str, Any]:
    """``lane-status``'s ``webhook``: whether the lane posts, and how that goes. Never the URL
    or the secret."""
    lane = state["lane"].get("webhook") or {}
    config = read_config(factory.store.root)
    opened = open_events(state)
    failing = [e["id"] for e in opened if (e.get("webhook") or {}).get("lastError")]
    view: dict[str, Any] = {
        "enabled": enabled(state),
        "configured": not isinstance(config, str),
        "pending": sum(
            1
            for e in opened
            if not (e.get("webhook") or {}).get("postedAt") and not e.get("gatewayWakes")
        ),
        "failing": failing,
    }
    if isinstance(config, str):
        view["problem"] = config
    for key in ("lastPostedAt", "lastError", "lastErrorAt"):
        if lane.get(key):
            view[key] = lane[key]
    return view
