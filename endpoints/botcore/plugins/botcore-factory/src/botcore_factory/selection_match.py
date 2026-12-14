"""Offline selection match: one reassessment when selection and eligibility first match (#5057).

While capacity stays healthy, no capacity recovery signal comes (that path is #5010's), so a newly
selected issue can meet an unchanged eligible head with nothing to wake the lane. This evaluator
watches four inputs (capacity, coverage, eligibility and the current selection) and, on the first
exact current match of the selection to the first eligible uncovered issue, persists one logical
record keyed by the selection's identity and its immutable scope revision. It does not rank (#5038).

A different selection id is a different selection and always replaces the stored one: ordering
selections across ids is the selection source's job. It is offline only: nothing in the factory
imports it, and its inputs, receiver and registry are
whatever the caller passes. The record moves pending -> sent -> acknowledged -> admitting ->
consumed, or ends failed (closed, with a reason) or held (an ambiguous registration, for
reconciliation). Acknowledgment alone never consumes a selection; only a registration does.

Durability: one JSON file, replaced atomically (temp file, fsync, replace, directory fsync) under an
exclusively created lock file. The lock is not broken when its holder dies: offline, every holder
releases it as it unwinds, and whoever wires this evaluator in owns stale-lock recovery. An input
change is persisted before it is evaluated, and every load evaluates again, so a change whose
evaluation was cut short is recovered on reload. Each key produces at most one record, ever: a
covered, expired or failed key never revives, and a repeat of a pending key coalesces onto it.
"""

from __future__ import annotations

import contextlib
import dataclasses
import hashlib
import json
import os
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from botcore_factory.lock import atomic_write_text, unlink_if_unchanged, write_exclusive_lock

TRIGGER = "selection-match"
SCHEMA = 1
#: Fields a record binds from its selection; a mismatch with the current selection is a conflict.
BOUND = ("repository", "lane", "run", "issue", "head", "action", "generation", "expires_at")
#: Record states that can still reach the receiver.
UNDELIVERED = ("pending", "sent")
#: Selection states other than "active"; each fails a record for that selection closed.
CLOSED_SELECTION_STATES = ("withdrawn", "superseded", "consumed")
LOCK_TIMEOUT = 10.0

Clock = Callable[[], float]
CrashHook = Callable[[str], None]
#: Delivers a record; returns the record's id as its receipt, or raises if the reply is lost.
Receiver = Callable[[dict[str, Any]], str]
#: Registers a record under (repository, selection id, scope revision) for a trigger, serially.
#: Returns (outcome, holder): outcome "registered", "rejected" or "ambiguous" (raising counts as
#: ambiguous), and holder the trigger the registry holds the key for, or None if it holds none.
Registry = Callable[[tuple[str, str, int], str, dict[str, Any]], tuple[str, str | None]]
#: Record states that stop any other record of the same selection being made or admitted.
SELECTION_LOCKED = ("admitting", "held", "consumed")


@dataclass(frozen=True)
class Capacity:
    healthy: bool
    #: Capacity signals not yet delivered. While any is, the recovery path owns the wake.
    undelivered_signals: int = 0


@dataclass(frozen=True)
class Coverage:
    revision: int
    covered: frozenset[int]
    complete: bool = True


@dataclass(frozen=True)
class Eligibility:
    revision: int
    repository: str
    lane: str
    #: Eligible issues in order, each with its eligible head.
    issues: tuple[tuple[int, str], ...]


@dataclass(frozen=True)
class Selection:
    selection_id: str
    #: Immutable: a changed scope is a new revision, never an edit of this one.
    scope_revision: int
    repository: str
    lane: str
    run: str
    issue: int
    head: str
    action: str
    generation: int
    expires_at: float
    state: str = "active"


class SimulatedCrash(Exception):
    """Raised by a test's crash hook to stop the evaluator at a named boundary."""


def record_id(selection_id: str, scope_revision: int) -> str:
    """The record's key: the selection's identity and its immutable scope revision, nothing else."""
    key = json.dumps([TRIGGER, selection_id, scope_revision])
    return "sm-" + hashlib.sha256(key.encode()).hexdigest()[:24]


class JsonStore:
    """One JSON document, replaced atomically, guarded by an exclusively created lock file."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.lock_path = self.path.with_name(self.path.name + ".lock")

    @contextlib.contextmanager
    def locked(self) -> Iterator[None]:
        deadline = time.monotonic() + LOCK_TIMEOUT
        self.path.parent.mkdir(parents=True, exist_ok=True)
        raw = f"{os.getpid()}:{threading.get_ident()}".encode()
        while True:
            try:
                mine = write_exclusive_lock(self.lock_path, raw)
                break
            except FileExistsError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"{self.lock_path} is held") from None
                time.sleep(0.001)
        try:
            yield
        finally:
            unlink_if_unchanged(self.lock_path, mine)

    def load(self) -> dict[str, Any]:
        try:
            state: dict[str, Any] = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"schema": SCHEMA, "inputs": {}, "records": {}}
        if state.get("schema") != SCHEMA:
            raise ValueError(f"{self.path}: unknown schema {state.get('schema')!r}")
        return state

    def save(self, state: dict[str, Any]) -> None:
        atomic_write_text(self.path, json.dumps(state, sort_keys=True))


def _first_eligible_uncovered(inputs: dict[str, Any]) -> tuple[int, str] | None:
    covered = set(inputs["coverage"]["covered"])
    for issue, head in inputs["eligibility"]["issues"]:
        if issue not in covered:
            return (issue, head)
    return None


def _merge(name: str, old: dict[str, Any] | None, new: dict[str, Any]) -> dict[str, Any]:
    """The stored input after ``new`` arrives: never older, never silently rewritten."""
    if old is None:
        return new
    if name == "selection":
        if old["selection_id"] != new["selection_id"]:
            return new  # a different selection replaces this one
        rank_old, rank_new = old["scope_revision"], new["scope_revision"]
    elif name in ("coverage", "eligibility"):
        rank_old, rank_new = old["revision"], new["revision"]
    else:
        return new
    if rank_new < rank_old:
        return old  # a late, older revision never rolls the inputs back
    if rank_new > rank_old:
        return new
    content = {k: v for k, v in new.items() if k != "state"}
    if {k: v for k, v in old.items() if k not in ("state", "conflicting")} != content:
        return {**old, "conflicting": True}  # one revision, two contents: fail closed
    if name == "selection" and old["state"] != "active" and new["state"] == "active":
        return old  # a withdrawn, superseded or consumed scope never revives
    return {**new, "conflicting": True} if old.get("conflicting") else new


def _blocker(inputs: dict[str, Any], now: float) -> str | None:
    """Why the current inputs cannot carry a record, or None when they can."""
    if any(name not in inputs for name in ("capacity", "coverage", "eligibility", "selection")):
        return "incomplete"
    capacity, coverage = inputs["capacity"], inputs["coverage"]
    selection, eligibility = inputs["selection"], inputs["eligibility"]
    if any(inputs[name].get("conflicting") for name in ("coverage", "eligibility", "selection")):
        return "conflicting"
    texts = ("selection_id", "repository", "lane", "run", "head", "action")
    counts = ("scope_revision", "generation", "issue")
    if not all(isinstance(selection[k], str) and selection[k] for k in texts) or not all(
        isinstance(selection[k], int) and selection[k] >= 1 for k in counts
    ):
        return "incomplete"
    if selection["state"] != "active":
        return (
            selection["state"] if selection["state"] in CLOSED_SELECTION_STATES else "conflicting"
        )
    if now >= selection["expires_at"]:
        return "expired"
    if (selection["repository"], selection["lane"]) != (
        eligibility["repository"],
        eligibility["lane"],
    ):
        return "conflicting"
    # What an incomplete coverage report already shows still counts: it never hides a closure.
    if selection["issue"] in set(coverage["covered"]):
        return "covered"
    if [selection["issue"], selection["head"]] not in [list(i) for i in eligibility["issues"]]:
        return "stale"
    if not coverage["complete"]:
        return "incomplete"
    if _first_eligible_uncovered(inputs) != (selection["issue"], selection["head"]):
        return "stale"
    # Last, so a scope reason is never hidden behind it: capacity only ever holds a record back.
    if not capacity["healthy"] or capacity["undelivered_signals"]:
        return "capacity"
    return None


def _stale_reason(record: dict[str, Any], inputs: dict[str, Any], now: float) -> str | None:
    """Why a record is no longer current, or None while it is."""
    selection = inputs.get("selection")
    if selection is None:
        return "incomplete"
    if selection["selection_id"] != record["selection_id"]:
        return "superseded"
    if selection["scope_revision"] != record["scope_revision"]:
        return "superseded" if selection["scope_revision"] > record["scope_revision"] else "stale"
    if any(selection[name] != record[name] for name in BOUND):
        return "conflicting"
    return _blocker(inputs, now)


class SelectionMatchEvaluator:
    def __init__(
        self, store: JsonStore, clock: Clock, *, crash_at: CrashHook | None = None
    ) -> None:
        self.store = store
        self.clock = clock
        self._crash = crash_at or (lambda point: None)
        # Every load evaluates again: an input persisted before a crash is not lost.
        with self.store.locked():
            state = self.store.load()
            closed, created = self._evaluate(state)
            if closed or created is not None:
                self.store.save(state)

    def records(self) -> list[dict[str, Any]]:
        return list(self.store.load()["records"].values())

    def record(self, rid: str) -> dict[str, Any]:
        return dict(self.store.load()["records"][rid])

    def observe(
        self,
        *,
        capacity: Capacity | None = None,
        coverage: Coverage | None = None,
        eligibility: Eligibility | None = None,
        selection: Selection | None = None,
    ) -> dict[str, Any] | None:
        """Persist the inputs given, then evaluate; returns a record only when this call made it."""
        with self.store.locked():
            state = self.store.load()
            inputs = state["inputs"]
            for name, value in (
                ("capacity", capacity),
                ("coverage", coverage),
                ("eligibility", eligibility),
                ("selection", selection),
            ):
                if value is None:
                    continue
                new = json.loads(json.dumps(dataclasses.asdict(value), default=sorted))
                inputs[name] = _merge(name, inputs.get(name), new)
            self.store.save(state)
            self._crash("input-persisted")
            closed, created = self._evaluate(state)
            if closed or created is not None:
                self.store.save(state)
            if created is not None:
                self._crash("record-persisted")
            return created

    def _evaluate(self, state: dict[str, Any]) -> tuple[bool, dict[str, Any] | None]:
        """Close open records the inputs no longer carry, then add the record they call for.

        Returns whether any record was closed and the record added, if any. Unhealthy capacity
        only holds a record back, and missing inputs wait for delivery, which fails it closed;
        every other loss of currency closes it at once, so a scope that comes back (coverage
        ending, a replayed selection) finds its key closed and never revives it.
        """
        inputs, records = state["inputs"], state["records"]
        now = self.clock()
        closed = False
        for open_record in records.values():
            if open_record["state"] not in (*UNDELIVERED, "acknowledged"):
                continue
            reason = _stale_reason(open_record, inputs, now)
            if reason is not None and reason not in ("capacity", "incomplete"):
                open_record.update(state="failed", reason=f"{reason}-at-observe", closed_at=now)
                closed = True
        if _blocker(inputs, now) is not None:
            return closed, None
        selection = inputs["selection"]
        if any(
            r["selection_id"] == selection["selection_id"] and r["state"] in SELECTION_LOCKED
            for r in records.values()
        ):
            return closed, None  # consumed, or a registration whose outcome is not yet known
        rid = record_id(selection["selection_id"], selection["scope_revision"])
        if rid in records:
            # One record per key, ever: an open one coalesces this match, and a closed key never
            # revives (inputs that disagree with a record are marked conflicting on arrival).
            return closed, None
        record = {
            "id": rid,
            "trigger": TRIGGER,
            "selection_id": selection["selection_id"],
            "scope_revision": selection["scope_revision"],
            **{name: selection[name] for name in BOUND},
            "eligibility_revision": inputs["eligibility"]["revision"],
            "coverage_revision": inputs["coverage"]["revision"],
            "created_at": now,
            "state": "pending",
            "reason": None,
            "attempts": 0,
        }
        records[rid] = record
        return closed, record

    def _currency(self, state: dict[str, Any], record: dict[str, Any], at: str) -> str:
        """ "current", "wait" (capacity is unhealthy: hold the record) or "closed" (failed now)."""
        now = self.clock()
        reason = _stale_reason(record, state["inputs"], now)
        if reason is None:
            return "current"
        if reason == "capacity":
            return "wait"
        record.update(state="failed", reason=f"{reason}-at-{at}", closed_at=now)
        return "closed"

    def deliver(self, receiver: Receiver) -> list[str]:
        """Send each undelivered, still-current record; returns the ids acknowledged.

        The store is unlocked while the receiver runs, so inputs can change in flight; the receipt
        is checked against the inputs as they stand when it arrives. Delivery is at least once
        (a lost reply resends), and the receiver applies each record id's effect once.
        """
        acknowledged: list[str] = []
        with self.store.locked():
            ids = [r["id"] for r in self.store.load()["records"].values()]
        for rid in ids:
            with self.store.locked():
                state = self.store.load()
                record = state["records"][rid]
                if record["state"] not in UNDELIVERED:
                    continue
                currency = self._currency(state, record, "delivery")
                if currency != "current":
                    if currency == "closed":
                        self.store.save(state)
                    continue
                record["state"] = "sent"
                record["attempts"] += 1
                self.store.save(state)
                payload = dict(record)
            self._crash("sent-persisted")
            try:
                receipt = receiver(payload)
            except Exception:  # noqa: BLE001 - a lost reply leaves the record to resend
                continue
            self._crash("reply-received")
            if receipt != rid:
                continue
            with self.store.locked():
                state = self.store.load()
                record = state["records"][rid]
                if record["state"] != "sent":
                    continue  # closed while in flight
                # Received while capacity was down still counts: the receiver has it, and
                # admission checks capacity again.
                if self._currency(state, record, "receipt") != "closed":
                    record["state"] = "acknowledged"
                    acknowledged.append(rid)
                self.store.save(state)
            self._crash("receipt-persisted")
        return acknowledged

    def admit(self, rid: str, registry: Registry) -> str:
        """Simulated admission of an acknowledged record through a serialized registry."""
        with self.store.locked():
            state = self.store.load()
            record = state["records"][rid]
            if record["state"] == "admitting":
                # A restart cut the last attempt short: its outcome is unknown, so hold it.
                record.update(state="held", reason="ambiguous-registration")
                self.store.save(state)
                return str(record["state"])
            if record["state"] != "acknowledged":
                return str(record["state"])
            if any(
                other is not record
                and other["selection_id"] == record["selection_id"]
                and other["state"] in SELECTION_LOCKED
                for other in state["records"].values()
            ):
                return str(record["state"])  # wait for that registration to settle
            currency = self._currency(state, record, "admission")
            if currency != "current":
                if currency == "closed":
                    self.store.save(state)
                return str(record["state"])
            record["state"] = "admitting"
            self.store.save(state)
            self._crash("admitting-persisted")
            key = (record["repository"], record["selection_id"], record["scope_revision"])
            try:
                outcome, holder = registry(key, TRIGGER, dict(record))
            except Exception:  # noqa: BLE001 - an unknown outcome is held, never retried blind
                outcome, holder = "ambiguous", None
            if holder is not None and holder != TRIGGER:
                outcome = "reused"  # the key belongs to another trigger: never take it over
            self._settle(state, record, outcome)
            self.store.save(state)
            return str(record["state"])

    def reconcile(self, rid: str, holder: str | None) -> str:
        """Settle a held record from the trigger the registry holds its key for (None: none).

        Only a key held for this trigger consumes the record; one held for another trigger is
        never taken over.
        """
        with self.store.locked():
            state = self.store.load()
            record = state["records"][rid]
            if record["state"] in ("held", "admitting"):
                if holder is None:
                    outcome = "rejected"
                else:
                    outcome = "registered" if holder == TRIGGER else "reused"
                self._settle(state, record, outcome)
                self._evaluate(state)  # a settled registration may release the selection
                self.store.save(state)
            return str(record["state"])

    def _settle(self, state: dict[str, Any], record: dict[str, Any], outcome: str) -> None:
        now = self.clock()
        if outcome == "registered":
            record.update(state="consumed", reason=None, closed_at=now)
            for other in state["records"].values():
                same = other["selection_id"] == record["selection_id"]
                settled = ("consumed", "failed", "held", "admitting")
                if same and other is not record and other["state"] not in settled:
                    other.update(state="failed", reason="consumed", closed_at=now)
        elif outcome in ("rejected", "reused"):
            record.update(state="failed", reason=f"registration-{outcome}", closed_at=now)
        else:
            record.update(state="held", reason="ambiguous-registration")
