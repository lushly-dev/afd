"""Offline attachment journal. No launcher, command, real reader or writer is installed.

The caller supplies an independently retained registration and trusted parent receipt.
StateStore is the trusted local persistence boundary. Checksums detect inconsistent
records, not a malicious replacement or rollback of the entire store.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Any

from botcore_factory.state import StateStore

_ROW = "attachmentReceipt"
_INDEX = "attachmentJournal"
Record = dict[str, Any]


class Conflict(ValueError):
    """No unique matching evidence. A new attachment is unsafe."""


@dataclass(frozen=True)
class Launch:
    environment: str
    thread: str
    run: str


@dataclass(frozen=True)
class Observation:
    """Synthetic normalized observation from an independent current-attempt reader."""

    launch: Launch
    attempt: str
    instance: str
    revision: str
    observed: datetime
    expires: datetime
    running: bool
    restricted: bool


@dataclass(frozen=True)
class Ticket:
    registration: str
    launch: Launch
    operation: str
    attempt: str
    instance: str
    revision: str
    observed: str
    expires: str


@dataclass(frozen=True)
class Outcome:
    operation: str
    marker: str
    writer: str


Reader = Callable[[], Observation | None]


def _name(value: object) -> str:
    if not isinstance(value, str) or not value or value != value.strip():
        raise Conflict("Missing or ambiguous identity")
    return value


def _digest(data: Record) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _launch(environment: str, receipt: Record) -> Launch:
    remote = "remoteChild" in receipt
    if remote and ("childThreadId" in receipt or "childRunId" in receipt):
        raise Conflict("Ambiguous launch source")
    parent = receipt.get("remoteChild") if remote else receipt
    if not isinstance(parent, dict):
        raise Conflict("Missing parent receipt")
    return Launch(
        _name(environment),
        _name(parent.get("threadId" if remote else "childThreadId")),
        _name(parent.get("runId" if remote else "childRunId")),
    )


def _instant(value: str) -> datetime:
    try:
        instant = datetime.fromisoformat(_name(value))
    except ValueError as exc:
        raise Conflict("Invalid timestamp") from exc
    if instant.utcoffset() is None:
        raise Conflict("Missing time zone")
    return instant


def _registration(state: Record, expected: Record) -> tuple[Record, str]:
    for key in (
        "branch",
        "registeredAt",
        "leaseUntil",
        "machine",
        "claimMachine",
        "plan",
        "route",
        "planProvider",
        "providerInstance",
        "configRevision",
    ):
        _name(expected.get(key))
    if _instant(expected["registeredAt"]) >= _instant(expected["leaseUntil"]):
        raise Conflict("Invalid registration interval")
    issues = expected.get("issues")
    if (
        expected.get("state") != "registered"
        or expected.get("thread") is not None
        or expected.get("threads") != []
        or _ROW in expected
        or not isinstance(issues, list)
        or not issues
        or any(type(n) is not int or n < 1 for n in issues)
        or len(set(issues)) != len(issues)
    ):
        raise Conflict("Expected an unattached registration")
    matches = [row for row in state["cells"] if row.get("branch") == expected["branch"]]
    key = _digest(expected)
    if len(matches) != 1 or _digest({k: v for k, v in matches[0].items() if k != _ROW}) != key:
        raise Conflict("Registration changed")
    return matches[0], key


def _save(state: Record, cell: Record, row: Record) -> None:
    key = row["registration"]
    cell[_ROW] = _digest(row)
    state.setdefault(_INDEX, {})[key] = row


def _load(state: Record, cell: Record, key: str) -> tuple[Record, Launch]:
    entries = state.get(_INDEX)
    row = entries.get(key) if isinstance(entries, dict) else None
    if (
        not isinstance(row, dict)
        or row.get("registration") != key
        or cell.get(_ROW) != _digest(row)
        or row.get("version") != 1
    ):
        raise Conflict("Incomplete attachment record")
    return row, Launch(**row["launch"])


def _check_bindings(state: Record, entries: Record, key: str, launch: Launch) -> None:
    """Neither half of a previously stored pair may vanish and free a child thread."""
    seen: set[str] = set()
    for cell in state["cells"]:
        if _ROW not in cell:
            continue
        registration = _digest({k: v for k, v in cell.items() if k != _ROW})
        _, previous = _load(state, cell, registration)
        if registration in seen:
            raise Conflict("Ambiguous attachment registration")
        seen.add(registration)
        if registration != key and (previous.environment, previous.thread) == (
            launch.environment,
            launch.thread,
        ):
            raise Conflict("Launch belongs to another registration")
    if seen != entries.keys():
        raise Conflict("Unpaired attachment journal")


def retain(store: StateStore, expected: Record, environment: str, receipt: Record) -> Launch:
    launch = _launch(environment, receipt)
    with store.update("retain initial launch") as state:
        cell, key = _registration(state, expected)
        entries = state.get(_INDEX, {})
        if not isinstance(entries, dict):
            raise Conflict("Invalid attachment journal")
        _check_bindings(state, entries, key, launch)
        if key in entries or _ROW in cell:
            if _load(state, cell, key)[1] != launch:
                raise Conflict("Launch already bound")
        else:
            _save(
                state,
                cell,
                {
                    "version": 1,
                    "registration": key,
                    "launch": asdict(launch),
                    "phase": "retained",
                    "operations": [],
                },
            )
    return launch


def recall(store: StateStore, expected: Record) -> Launch:
    state = store.read()
    return _load(state, *_registration(state, expected))[1]


def _current(store: StateStore, cell: Record, launch: Launch, read: Reader) -> Observation:
    started = store.clock.now()
    observation = read()
    now = store.clock.now()
    if (
        observation is None
        or observation.launch != launch
        or observation.running is not True
        or observation.restricted is not True
        or observation.instance != cell["providerInstance"]
        or observation.revision != cell["configRevision"]
        or not all(
            isinstance(t, datetime) and t.utcoffset() is not None
            for t in (started, observation.observed, now, observation.expires)
        )
        or not started <= observation.observed <= now < observation.expires
        or not _instant(cell["registeredAt"]) <= observation.observed
        or not now < _instant(cell["leaseUntil"])
    ):
        raise Conflict("No fresh restricted attempt")
    _name(observation.attempt)
    return observation


def recover_ticket(store: StateStore, expected: Record, operation: str) -> Ticket:
    """Recover the exact operation after losing all volatile state, without acting."""
    state = store.read()
    cell, key = _registration(state, expected)
    row, launch = _load(state, cell, key)
    saved = row.get("ticket")
    if not isinstance(saved, dict) or saved.get("operation") != _name(operation):
        raise Conflict("Unknown attachment operation")
    return Ticket(**{**saved, "launch": launch})


def prepare(store: StateStore, expected: Record, operation: str, read: Reader) -> Ticket:
    _name(operation)
    with store.update("prepare attachment") as state:
        cell, key = _registration(state, expected)
        row, launch = _load(state, cell, key)
        if row["phase"] not in ("retained", "rejected") or operation in row["operations"]:
            raise Conflict("Already prepared or consumed")
        current = _current(store, cell, launch, read)
        ticket = Ticket(
            key,
            launch,
            operation,
            current.attempt,
            current.instance,
            current.revision,
            current.observed.isoformat(),
            current.expires.isoformat(),
        )
        row["operations"].append(operation)
        row.update(phase="prepared", ticket=asdict(ticket))
        _save(state, cell, row)
    return ticket


def _bound(state: Record, expected: Record, ticket: Ticket) -> tuple[Record, Record]:
    cell, key = _registration(state, expected)
    row, launch = _load(state, cell, key)
    if ticket.launch != launch or row.get("ticket") != asdict(ticket):
        raise Conflict("Different attachment operation")
    return cell, row


def attach(
    store: StateStore,
    expected: Record,
    ticket: Ticket,
    read: Reader,
    effect: Callable[[Ticket], Outcome],
) -> Outcome | None:
    """Only the caller that persisted intent may act. None means pending, never retry.

    The synthetic attempt is stable through the effect. The store lock serializes
    consumers here, but cannot prevent independent provider rotation. Any real
    authority would have to hold that binding through use or check it atomically.
    """
    with store.update("record attachment intent") as state:
        cell, row = _bound(state, expected, ticket)
        if row["phase"] == "committed":
            return Outcome(**row["outcome"])
        if row["phase"] == "pending":
            return None
        if row["phase"] != "prepared":
            raise Conflict("Not prepared")
        row["phase"] = "pending"
        _save(state, cell, row)

    # The second lock covers revalidation, all inert effects and outcome publication.
    # An interruption anywhere after intent leaves a durable pending operation.
    with store.update("finish attachment") as state:
        cell, row = _bound(state, expected, ticket)
        if row["phase"] != "pending":
            raise Conflict("Missing intent")
        try:
            current = _current(store, cell, ticket.launch, read)
            if (
                current.attempt != ticket.attempt
                or current.observed < _instant(ticket.observed)
                or not current.observed
                <= store.clock.now()
                < min(_instant(ticket.expires), current.expires, _instant(cell["leaseUntil"]))
            ):
                raise Conflict("Prepared attempt expired or changed")
        except Conflict:
            row["phase"] = "rejected"
            _save(state, cell, row)
        else:
            result = effect(ticket)
            if type(result) is not Outcome or result.operation != ticket.operation:
                raise Conflict("Wrong outcome")
            _name(result.marker)
            _name(result.writer)
            row.update(phase="committed", outcome=asdict(result))
            _save(state, cell, row)
            return result
    raise Conflict("Fresh preparation required")
